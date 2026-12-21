/**
 * dsh-market-alert — Host 半。
 *
 * 职责：
 * 1. 装配 StateStore（~/.dsh/market-alert/state.json）与 AlertEngine 评估循环；
 * 2. POST /api/market-alert：面板 JSON-RPC
 *      state / search / watch.* / rule.* / group.* / event.* / bars / quotes
 *      / webhook.get / webhook.set / market.index
 *      / feed.latest / feed.arm / etf.roster / etf.flow / etf.heat（事件驱动，见 contract §7）；
 * 3. GET  /api/market-alert/stream：SSE 告警流 + 自选快照广播（页面隐藏保持连接）；
 * 4. 快讯轮询（60s，新浪财经快讯 → 命中 ETF → 入 store 事件池）、投递目录扫描
 *    （10s，~/.dsh/market-alert/enriched/*.json → enrichEvent → 改名 .done）、
 *    临时规则过期清理（expiresAt < now 的规则删除）。
 *
 * 告警评估全部在 Host 侧：浏览器关闭后规则照常触发，重开面板经 SSE 收到新告警。
 *
 * 输入校验约定：所有写接口先校验再落库，校验失败返回 400 + 中文错误；
 * 上限冲突 409；目标不存在 404；只有未预期的异常才是 500。
 */

import { readdirSync, readFileSync, renameSync, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AlertEngine } from './lib/engine.js'
import { normalizeSymbol } from './lib/datasource.js'
import { RULE_KINDS, QUOTE_KINDS, ruleSummary, sma, needsThresholdKind } from './lib/shared.js'
import { backtestRule } from './lib/backtest.js'
import { StateStore, DATA_DIR, MAX_RULES } from './lib/store.js'
import { Notifier } from './lib/webhook.js'
import { Recorder, localDay as localDayOf } from './lib/recorder.js'
import { NewsProvider } from './lib/news.js'
import { ETF_ROSTER, matchEtfs, findEtf, EtfFlowProvider } from './lib/etf.js'
import { builtinFactorDefs, validateExpression, evaluateExpression, computeEffectiveness, ADAPTIVE_HORIZON, FUNCTION_REGISTRY, CAT_ZH } from './lib/factors.js'

export const name = 'market-alert'

const ROUTE = '/api/market-alert'
const STREAM_ROUTE = '/api/market-alert/stream'

/** 快讯轮询间隔；首次启动只记 lastId 不灌历史。 */
const FEED_POLL_MS = 60_000
const FEED_FETCH_LIMIT = 30
/** 投递目录扫描间隔。 */
const ENRICH_SCAN_MS = 10_000
/** bar 录制间隔（盘中，分钟 bar）。 */
const BAR_RECORD_MS = 60_000
/** 外部投递目录（contract §7）：文件为数组或单对象，处理成功后改名 .done。 */
const ENRICH_DIR = join(homedir(), '.dsh', 'market-alert', 'enriched')
/** etf.heat 并发上限。 */
const HEAT_CONCURRENCY = 6
/** mentions 统计窗口：近 24h。 */
const MENTION_WINDOW_MS = 24 * 60 * 60_000
/** 事件临时规则存活期：3 天。 */
const ARM_TTL_MS = 3 * 24 * 60 * 60_000
const ARM_PREFIX = '事件·'

/** 面板可选周期（指标类条件用；价格 / 涨跌幅类忽略）。 */
const PERIODS_ALLOWED = new Set(['1m', '5m', '15m', '30m', '60m', '1d', '1w', '1M'])
const LOGICS = new Set(['AND', 'OR'])
const MAX_EXTRA = 4
const DEFAULT_PERIOD = '15m'
const DEFAULT_GROUP = '默认'
const SYMBOL_MAX = 32
const NAME_MAX = 32
const GROUP_MAX = 16
/** 指标参数的合法范围（RSI 周期 / MA 快慢线）。 */
const PARAM_MIN = 2
const PARAM_MAX = 250
const PARAM_LABELS = { rsiPeriod: 'RSI 周期', maFast: 'MA 快线', maSlow: 'MA 慢线' }

/** 多周期多空判断的结果缓存：按标的集合缓存 60s。 */
const trendCache = {
  map: new Map(),
  get(symbols) {
    return this.map.get(symbols.join('|'))
  },
  set(symbols, value) {
    const key = symbols.join('|')
    if (this.map.size > 50) this.map.clear()
    this.map.set(key, value)
  },
}

/** 带业务状态码的错误：catch 统一按 error.status 回给前端。 */
class RpcError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.name = 'RpcError'
    this.status = status
  }
}

/** 需要阈值的条件：统一走 shared.js 的 needsThresholdKind（价格/涨跌幅/换手率/量比/KDJ/RSI/价格穿越 MA）。 */
const needsThreshold = needsThresholdKind

/** 去控制字符 + trim + 截断。 */
function cleanText(value, max) {
  return String(value ?? '').replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, max)
}

function assertKind(kind) {
  if (!RULE_KINDS.includes(kind)) throw new RpcError(`不支持的规则类型：${kind || '（空）'}`)
}

function assertPeriod(period) {
  if (!PERIODS_ALLOWED.has(period)) {
    throw new RpcError(`不支持的周期：${period || '（空）'}，可选 ${[...PERIODS_ALLOWED].join(' / ')}`)
  }
}

function assertLogic(logic) {
  const value = String(logic ?? 'AND').toUpperCase()
  if (!LOGICS.has(value)) throw new RpcError('logic 只能是 AND 或 OR')
  return value
}

function toThreshold(value, label) {
  if (value === undefined || value === null || value === '' || !Number.isFinite(Number(value))) {
    throw new RpcError(`${label}阈值必须是数字`)
  }
  return Number(value)
}

function toParam(value, label) {
  const n = Math.floor(Number(value))
  if (!Number.isInteger(n) || n < PARAM_MIN || n > PARAM_MAX) {
    throw new RpcError(`${label}必须是 ${PARAM_MIN}–${PARAM_MAX} 的整数`)
  }
  return n
}

/** 最小穿越幅度（可选）：数字且 > 0 才写入；留空 / 0 / 非法 → 不写（不过滤）。 */
function normalizeMinCross(value, label = '最小穿越幅度') {
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) throw new RpcError(`${label}必须是不小于 0 的数字`)
  return n > 0 ? n : undefined
}

/**
 * 校验并归一化单个条件（主条件或附加条件）。
 * 输出只保留有意义的字段：{ kind, period, threshold?, fast?, slow? }
 */
function normalizeCondition(raw, basePeriod, label) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const kind = String(src.kind ?? '')
  assertKind(kind)
  const period = src.period === undefined || src.period === null || src.period === '' ? basePeriod : String(src.period)
  assertPeriod(period)
  const cond = { kind, period }
  if (kind === 'factor_above' || kind === 'factor_below') {
    const factorName = cleanText(src.factor, 64).toUpperCase()
    if (!factorName) throw new RpcError(`${label}因子条件需填写因子名（在因子库中已定义的）`)
    cond.factor = factorName
  }
  if (needsThreshold(kind)) {
    cond.threshold = toThreshold(src.threshold, label)
  } else if (src.threshold !== undefined && src.threshold !== null && Number.isFinite(Number(src.threshold))) {
    cond.threshold = Number(src.threshold)
  }
  for (const key of ['fast', 'slow']) {
    if (src[key] !== undefined && src[key] !== null && src[key] !== '') {
      cond[key] = toParam(src[key], `${label}${key === 'fast' ? '快线' : '慢线'}`)
    }
  }
  return cond
}

/**
 * 校验附加条件：数组、≤ 4 条、每条 kind 合法、周期与主条件一致。
 * 返回归一化后的数组（未传 → []）。
 */
function normalizeExtra(rawExtra, basePeriod) {
  if (rawExtra === undefined || rawExtra === null) return []
  if (!Array.isArray(rawExtra)) throw new RpcError('extra 必须是数组')
  if (rawExtra.length > MAX_EXTRA) throw new RpcError(`附加条件最多 ${MAX_EXTRA} 条（含主条件共 ${MAX_EXTRA + 1} 条）`)
  const extra = rawExtra.map((item, index) => normalizeCondition(item, basePeriod, `第 ${index + 1} 条附加条件`))
  const mixed = extra.find((cond) => cond.period !== basePeriod)
  if (mixed) {
    throw new RpcError(`条件组内周期必须一致：主条件 ${basePeriod}，附加条件 ${mixed.period}`)
  }
  return extra
}

/** 规则指标参数（rsiPeriod / maFast / maSlow），只在 payload 显式给出时校验并写入 patch。 */
function normalizeParams(payload) {
  const patch = {}
  for (const key of Object.keys(PARAM_LABELS)) {
    if (payload[key] !== undefined && payload[key] !== null && payload[key] !== '') {
      patch[key] = toParam(payload[key], PARAM_LABELS[key])
    }
  }
  if (patch.maFast !== undefined && patch.maSlow !== undefined && patch.maFast >= patch.maSlow) {
    throw new RpcError('MA 快线周期必须小于慢线周期')
  }
  return patch
}

const extraKey = (extra) => JSON.stringify(Array.isArray(extra) && extra.length ? extra : [])

/**
 * 分组统计（group.list / state.groups 共用）：
 * [{ group, symbols, rules, enabledRules }]，规则按其标的所在分组归属；
 * 标的不在自选里的规则归入「未分组」。
 */
export function groupList(store) {
  const { watchlist, rules } = store.snapshot
  const rows = new Map()
  const rowOf = (group) => {
    if (!rows.has(group)) rows.set(group, { group, symbols: 0, rules: 0, enabledRules: 0, symbolsSet: new Set() })
    return rows.get(group)
  }
  const groupOfSymbol = new Map()
  for (const w of watchlist) {
    const group = w.group || DEFAULT_GROUP
    groupOfSymbol.set(w.symbol, group)
    const row = rowOf(group)
    row.symbols += 1
    row.symbolsSet.add(w.symbol)
  }
  for (const rule of rules) {
    const group = groupOfSymbol.get(rule.symbol) || '未分组'
    const row = rowOf(group)
    if (!groupOfSymbol.has(rule.symbol) && !row.symbolsSet.has(rule.symbol)) {
      row.symbols += 1
      row.symbolsSet.add(rule.symbol)
    }
    row.rules += 1
    if (rule.enabled) row.enabledRules += 1
  }
  return [...rows.values()].map(({ symbolsSet, ...rest }) => rest)
}

export function apply(ctx, config) {
  const logger = {
    info: (msg) => { try { ctx.logger?.info?.(msg) } catch { console.log(msg) } },
    warn: (msg) => { try { ctx.logger?.warn?.(msg) } catch { console.warn(msg) } },
  }
  const intervalMs = Math.max(1_000, Number(config?.pollIntervalMs) || 5_000)
  const refreshMs = Math.max(2_000, Number(config?.quoteRefreshMs) || 4_000)

  const store = new StateStore({ logger })
  const engine = new AlertEngine({ store, logger, intervalMs })
  engine.start()
  ctx.effect(() => () => engine.stop())

  // 因子库：幂等播种内置因子（81 个），结果缓存避免面板轮询反复计算
  const seededFactors = store.seedFactors(builtinFactorDefs())
  if (seededFactors) logger.info(`[market-alert] factor library seeded ${seededFactors} builtin factors`)
  const factorValuesCache = { at: 0, key: '', value: null }

  // 事件驱动数据源（contract §7）：快讯 + ETF 资金流；构造位置跟随 engine/provider
  const newsProvider = new NewsProvider({ logger })
  const etfFlowProvider = new EtfFlowProvider({ logger })

  // 数据录制器（v0.8.0）：五档快照 / bar / 快讯全文 / 告警+标签 / ETF 资金流 → record/*.jsonl。
  // 严格旁路：录制失败只 warn，绝不影响引擎与 UI。
  const recorder = new Recorder({ logger })
  ctx.effect(() => () => recorder.stop())

  // Webhook 推送（task-5）：在 host 侧包装 store.pushEvent（引擎所有新事件唯一入口）。
  // 推送严格 fire-and-forget：配置未启用/URL 为空跳过，失败只 warn，绝不阻塞评估循环与 SSE。
  const notifier = new Notifier({ logger })
  const originalPushEvent = store.pushEvent.bind(store)
  store.pushEvent = (event) => {
    const result = originalPushEvent(event)
    try { recorder.alert(event, store.snapshot.rules.find((r) => r.id === event?.ruleId)) } catch { /* 录制旁路绝不抛 */ }
    const { webhookUrl = '', webhookEnabled = false } = store.snapshot.settings ?? {}
    if (webhookEnabled && webhookUrl) {
      notifier.send(webhookUrl, {
        symbol: event.symbol,
        name: event.name,
        title: event.summary,
        text: event.detail,
        at: event.at,
        ruleId: event.ruleId,
      }).catch(() => { /* Notifier 内部已 warn，这里兜底不抛 */ })
    }
    return result
  }

  // 自选快照广播节拍：有自选时定期向所有面板推 quotes（W-04）；同时喂给录制器（五档盘口去重后落盘）
  const quoteTimer = setInterval(() => {
    const symbols = store.snapshot.watchlist.map((w) => w.symbol)
    if (symbols.length) engine.snapshotFor(symbols).then((qs) => recorder.quotes(qs)).catch(() => {})
  }, refreshMs)
  if (quoteTimer.unref) quoteTimer.unref()
  ctx.effect(() => () => clearInterval(quoteTimer))

  const ruleWithState = (rule) => ({ ...rule, state: store.stateOf(rule.id), summary: ruleSummary(rule) })
  // 列表视图复用 ruleWithState：state 接口也必须带 summary（页面优先显示 Host 生成的条件组摘要）
  const rulesView = () => store.snapshot.rules.map(ruleWithState)
  const findRule = (id) => store.snapshot.rules.find((r) => r.id === id)
  const watchOf = (symbol) => store.snapshot.watchlist.find((w) => w.symbol === symbol)

  /** 批量启停：只处理存在的规则，返回实际改动的条数。 */
  const setRulesEnabled = (rules, enabled) => {
    let updated = 0
    for (const rule of rules) {
      if (Boolean(rule.enabled) === enabled) continue
      store.updateRule(rule.id, { enabled })
      updated += 1
    }
    return updated
  }

  /**
   * 规则唯一入口：校验 + 归一化 + 上限检查（rule.add 与 feed.arm 临时规则共用，不绕过）。
   * extraFields 直接并入规则对象（临时规则的 eventId / expiresAt）。
   * 校验失败抛 RpcError（400），上限 409；标的无法识别抛 400。
   */
  const buildRule = (p, extraFields = {}) => {
    const rawSymbol = cleanText(p.symbol, SYMBOL_MAX)
    const norm = normalizeSymbol(rawSymbol)
    if (!norm) throw new RpcError(`无法识别的标的：${rawSymbol}`, 400)
    const period = String(p.period ?? DEFAULT_PERIOD)
    assertPeriod(period)
    const main = normalizeCondition({ kind: p.kind, threshold: p.threshold, period, factor: p.factor }, period, '')
    const extra = normalizeExtra(p.extra, period)
    // 因子条件：引用的因子必须在因子库里（内置或自定义均可）
    for (const cond of [main, ...extra]) {
      if ((cond.kind === 'factor_above' || cond.kind === 'factor_below')
        && !store.snapshot.factors.some((fd) => fd.name === cond.factor)) {
        throw new RpcError(`因子不存在：${cond.factor}（请在因子库中先创建）`)
      }
    }
    const params = normalizeParams(p)
    const minCross = normalizeMinCross(p.minCross)
    if (store.snapshot.rules.length >= MAX_RULES) {
      throw new RpcError(`规则数已达上限 ${MAX_RULES} 条，请先清理失效规则`, 409)
    }
    const rule = {
      id: `rule_${Math.random().toString(16).slice(2, 10)}`,
      symbol: norm.symbol,
      name: cleanText(p.name, NAME_MAX) || norm.symbol,
      kind: main.kind,
      threshold: main.threshold ?? null,
      factor: main.factor ?? null,
      period: main.period,
      mode: p.mode === 'every' ? 'every' : 'once',
      cooldownMin: Math.max(1, Math.min(1440, Number(p.cooldownMin) || 5)),
      enabled: p.enabled !== false,
      group: cleanText(p.group, GROUP_MAX) || watchOf(norm.symbol)?.group || '',
      ...params,
      createdAt: Date.now(),
      ...extraFields,
    }
    if (minCross !== undefined) rule.minCross = minCross
    if (extra.length) {
      rule.logic = assertLogic(p.logic)
      rule.extra = extra
    } else if (p.logic !== undefined) {
      rule.logic = assertLogic(p.logic)
    }
    return rule
  }

  const addRuleOr409 = (rule) => {
    try { store.addRule(rule) } catch (error) { throw new RpcError(error?.message || String(error), 409) }
    return rule
  }

  // ---- 事件驱动：快讯 / 投递 / 临时规则 -----------------------------------

  /** store 的 feed 方法由 lib/store.js 提供；缺失时（旧版 store）降级为空，不让路由 500。 */
  const feedCall = (fn, fallback, ...args) => {
    if (typeof store[fn] !== 'function') return fallback
    try { return store[fn](...args) } catch (error) {
      logger.warn(`[market-alert] store.${fn} failed: ${error?.message ?? error}`)
      return fallback
    }
  }

  /** 事件池快照（供 state 摘要 / mentions 统计）。 */
  const allFeedEvents = () => {
    const list = feedCall('listEvents', [], { limit: 10_000 })
    return Array.isArray(list) ? list : []
  }

  const feedSummary = () => {
    const events = allFeedEvents()
    return { count: events.length, unenriched: events.filter((e) => !e.enriched).length }
  }

  /** 近 24h feed 事件命中各 ETF 的条数：Map<symbol, count>。 */
  const mentionCounts = () => {
    const since = Date.now() - MENTION_WINDOW_MS
    const counts = new Map()
    for (const e of allFeedEvents()) {
      // feed 条目自带 timeMs（ms）；兜底 at；都没有视为在窗口内
      const raw = e?.timeMs ?? e?.at
      if (raw !== undefined && raw !== null) {
        const at = Number(raw)
        if (Number.isFinite(at) && at > 0 && at < since) continue
      }
      for (const etf of Array.isArray(e.etfs) ? e.etfs : []) {
        const symbol = typeof etf === 'string' ? etf : etf?.symbol
        if (!symbol) continue
        counts.set(symbol, (counts.get(symbol) ?? 0) + 1)
      }
    }
    return counts
  }

  /** 快讯轮询：首次只记 lastId；之后新条目附 etfs 入库。失败只 warn。 */
  let lastFeedId = null
  let feedPrimed = false
  const pollFeed = async () => {
    try {
      const items = await newsProvider.latest({ limit: FEED_FETCH_LIMIT })
      const list = Array.isArray(items) ? items : []
      if (!list.length) return
      if (!feedPrimed) {
        lastFeedId = list[0]?.id ?? null
        feedPrimed = true
        logger.info(`[market-alert] feed primed, lastId=${lastFeedId}`)
        return
      }
      const cut = lastFeedId === null ? -1 : list.findIndex((e) => e?.id === lastFeedId)
      const fresh = cut === -1 ? list : list.slice(0, cut)
      if (!fresh.length) return
      recorder.feed(fresh) // 全文存档（store 只留 300 条，且 title 截 200）
      const enriched = fresh.map((e) => ({ ...e, etfs: matchEtfs(String(e?.title ?? e?.text ?? e?.summary ?? '')) }))
      feedCall('addFeedEvents', 0, enriched)
      lastFeedId = list[0]?.id ?? lastFeedId
      logger.info(`[market-alert] feed +${enriched.length} events (etf hits ${enriched.filter((e) => e.etfs?.length).length})`)
    } catch (error) {
      logger.warn(`[market-alert] feed poll failed: ${error?.message ?? error}`)
    }
  }

  /** 投递目录扫描：*.json（数组或单对象）→ enrichEvent → 成功改名 .done。目录不存在跳过。 */
  const scanEnriched = () => {
    if (typeof store.enrichEvent !== 'function') return
    try {
      if (!existsSync(ENRICH_DIR)) return
      const stat = statSync(ENRICH_DIR)
      if (!stat.isDirectory()) return
      for (const file of readdirSync(ENRICH_DIR)) {
        if (!file.toLowerCase().endsWith('.json')) continue
        const full = join(ENRICH_DIR, file)
        let items
        try {
          const parsed = JSON.parse(readFileSync(full, 'utf8'))
          items = Array.isArray(parsed) ? parsed : [parsed]
        } catch (error) {
          logger.warn(`[market-alert] enriched/${file} invalid JSON, skipped: ${error?.message ?? error}`)
          continue
        }
        let applied = 0
        const failed = []
        for (const item of items) {
          const id = String(item?.id ?? '')
          if (!id || !item?.enriched || typeof item.enriched !== 'object') { failed.push(id || '?'); continue }
          try {
            // store 契约：enrichEvent(id, patch) 读 patch.enriched 合并、其余字段并入事件；返回事件，id 不存在返回 null
            const result = store.enrichEvent(id, item)
            if (!result) failed.push(id)
            else applied += 1
          } catch (error) {
            failed.push(id)
            logger.warn(`[market-alert] enrichEvent(${id}) failed: ${error?.message ?? error}`)
          }
        }
        // 全部条目都处理过才改名 .done；部分失败则留下，下轮重试（已 enrich 的重复应用是幂等覆盖）
        if (failed.length) {
          logger.warn(`[market-alert] enriched/${file}: ${applied} applied, ${failed.length} failed (${failed.slice(0, 5).join(',')})`)
          continue
        }
        try {
          renameSync(full, `${full}.done`)
        } catch (error) {
          logger.warn(`[market-alert] enriched/${file} rename failed: ${error?.message ?? error}`)
        }
      }
    } catch (error) {
      logger.warn(`[market-alert] enriched scan failed: ${error?.message ?? error}`)
    }
  }

  /** 临时规则过期清理：expiresAt < now 的规则直接删除。返回删除条数。 */
  const purgeExpiredRules = () => {
    const now = Date.now()
    let removed = 0
    for (const rule of [...store.snapshot.rules]) {
      const exp = Number(rule.expiresAt)
      if (Number.isFinite(exp) && exp > 0 && exp < now) {
        store.deleteRule(rule.id)
        removed += 1
      }
    }
    if (removed) logger.info(`[market-alert] purged ${removed} expired event rules`)
    return removed
  }

  const feedTimer = setInterval(() => {
    pollFeed().catch(() => {})
    purgeExpiredRules()
  }, FEED_POLL_MS)
  if (feedTimer.unref) feedTimer.unref()
  ctx.effect(() => () => clearInterval(feedTimer))

  const enrichTimer = setInterval(scanEnriched, ENRICH_SCAN_MS)
  if (enrichTimer.unref) enrichTimer.unref()
  ctx.effect(() => () => clearInterval(enrichTimer))

  // ---- bar 录制（v0.8.0）：免费源分钟线只有 ~1970 根回看，落盘是唯一可回补资产 ----
  const INDEX_SYMBOLS = ['sh000001', 'sz399001', 'sz399006']
  // 盘中每 60s：自选+指数 的 5m/30m 最近 3 根已收盘 bar
  const barTimer = setInterval(async () => {
    const symbols = [...new Set([...store.snapshot.watchlist.map((w) => w.symbol), ...INDEX_SYMBOLS])]
    for (const sym of symbols.slice(0, 30)) {
      try {
        if (!engine.provider.inSession(sym)) continue
        for (const period of ['5m', '30m']) {
          const bars = await engine.provider.bars(sym, period, 3, { keepForming: false })
          if (Array.isArray(bars) && bars.length) recorder.bars(bars.map((b) => ({ ...b, symbol: sym })), period)
        }
      } catch { /* 单只失败跳过 */ }
    }
  }, BAR_RECORD_MS)
  if (barTimer.unref) barTimer.unref()
  ctx.effect(() => () => clearInterval(barTimer))
  // 每日收盘后一次：自选+ETF 名册+指数 的日线最近 3 根（15:10 后首个 tick 触发，按日去重）
  let dailyRecordedDay = null
  const dailyBarTimer = setInterval(async () => {
    try {
      const now = Date.now()
      const day = localDayOf(now)
      if (dailyRecordedDay === day) return
      const bjMin = (now / 60_000 + 480) % 1440 // 北京时间分钟数
      if (bjMin < 15 * 60 + 10) return
      dailyRecordedDay = day
      const symbols = [
        ...new Set([...store.snapshot.watchlist.map((w) => w.symbol),
          ...ETF_ROSTER.map((e) => e.symbol), ...INDEX_SYMBOLS]),
      ]
      for (const sym of symbols.slice(0, 60)) {
        try {
          const bars = await engine.provider.bars(sym, '1d', 3, { keepForming: false })
          if (Array.isArray(bars) && bars.length) recorder.bars(bars.map((b) => ({ ...b, symbol: sym })), '1d')
        } catch { /* 单只失败跳过 */ }
      }
      logger.info('[market-alert] recorder: daily 1d bars archived')
    } catch (error) {
      // 录制永不影响主流程（recorder 设计约束）；绝不向定时器外抛
      logger.warn?.(`[market-alert] recorder daily tick failed: ${error?.message ?? error}`)
    }
  }, 10 * 60_000)
  if (dailyBarTimer.unref) dailyBarTimer.unref()
  ctx.effect(() => () => clearInterval(dailyBarTimer))
  // 告警标签回填：每 30 分钟一轮，触发时刻 fwd 5/10/20 收益 + MAE/MFE
  const labelTimer = setInterval(() => {
    recorder.backfillLabels((sym, period, count) => engine.provider.bars(sym, period, count, { keepForming: false })).catch(() => {})
  }, 30 * 60_000)
  if (labelTimer.unref) labelTimer.unref()
  ctx.effect(() => () => clearInterval(labelTimer))

  // 启动即跑一轮：投递目录 / 过期规则清理不等到第一个 tick
  scanEnriched()
  purgeExpiredRules()
  pollFeed().catch(() => {})

  /**
   * etf.heat 结果级缓存：东财 fflow 接口有连接级限频（连续十余次即 ECONNRESET），
   * 而 UI 每 30s 轮询一次 × 25 只，仅靠 provider 的 60s TTL 必然触发封禁。
   * 这里整表缓存 5 分钟，并发请求共用同一次拉取（single-flight）。
   */
  const heatCache = { at: 0, rows: null, pending: null }
  const HEAT_TTL = 5 * 60_000
  const etfHeatCached = () => {
    if (heatCache.rows && Date.now() - heatCache.at < HEAT_TTL) return Promise.resolve(heatCache.rows)
    if (heatCache.pending) return heatCache.pending
    heatCache.pending = etfHeat()
      .then((rows) => { heatCache.rows = rows; heatCache.at = Date.now(); return rows })
      .finally(() => { heatCache.pending = null })
    return heatCache.pending
  }

  /** etf.heat：按并发上限分批拉 flow，mentions 来自近 24h feed 命中。 */
  const etfHeat = async () => {
    const roster = Array.isArray(ETF_ROSTER) ? ETF_ROSTER : []
    const mentions = mentionCounts()
    const rows = new Array(roster.length)
    let cursor = 0
    const worker = async () => {
      while (cursor < roster.length) {
        const index = cursor
        cursor += 1
        const etf = roster[index] ?? {}
        const symbol = String(etf.symbol ?? '')
        const base = {
          symbol,
          name: etf.name ?? symbol,
          sector: etf.sector ?? '',
          todayMainNet: null,
          pct: null,
          mentions: mentions.get(symbol) ?? mentions.get(String(etf.code ?? '')) ?? 0,
        }
        if (!symbol) { rows[index] = base; continue }
        try {
          const flow = await etfFlowProvider.flow(symbol)
          try { recorder.etfFlow([flow]) } catch { /* 录制旁路 */ }
          rows[index] = {
            ...base,
            todayMainNet: flow?.todayMainNet ?? null,
            pct: flow?.todayPct ?? flow?.pct ?? null,
            ...(flow?.days?.length ? { days: flow.days.length } : {}),
          }
        } catch (error) {
          rows[index] = { ...base, error: error?.message || String(error) }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(HEAT_CONCURRENCY, roster.length) }, worker))
    return rows
  }

  /** feed.arm：为事件关联的首只 ETF 建临时规则；同一事件重复 arm 返回已有规则。 */
  const armFeedEvent = (id) => {
    const event = typeof store.feedEvent === 'function' ? store.feedEvent(id) : allFeedEvents().find((e) => e?.id === id)
    if (!event) throw new RpcError(`事件不存在：${id}`, 404)
    const existing = store.snapshot.rules.find((r) => r.eventId === id && !(Number(r.expiresAt) > 0 && Number(r.expiresAt) < Date.now()))
    if (existing) return { rule: ruleWithState(existing), reused: true }
    const first = Array.isArray(event.etfs) ? event.etfs[0] : null
    if (!first) throw new RpcError('该事件未关联 ETF', 400)
    const rawSymbol = typeof first === 'string' ? first : first.symbol
    // ROSTER 的 symbol 是裸 6 位代码，matchEtfs 原样返回；51/58/56 → SH，15/16 → SZ，
    // 与 datasource.normalizeSymbol 的 ETF 前缀规则一致，统一走它（也兼容已带后缀的输入）
    const norm = normalizeSymbol(String(rawSymbol))
    if (!norm) throw new RpcError(`无法识别的标的：${rawSymbol}`, 400)
    const etf = findEtf(norm.symbol)
    const name = `${ARM_PREFIX}${cleanText(etf?.name ?? first?.name ?? norm.symbol, NAME_MAX)}`
    const rule = buildRule(
      {
        symbol: norm.symbol,
        name,
        kind: 'pct_above',
        threshold: 2,
        period: '15m',
        mode: 'every',
        cooldownMin: 30,
        group: etf?.sector ?? '',
      },
      { eventId: id, expiresAt: Date.now() + ARM_TTL_MS },
    )
    addRuleOr409(rule)
    logger.info(`[market-alert] armed event ${id} → ${rule.id} (${rule.symbol})`)
    return { rule: ruleWithState(rule), reused: false }
  }

  ctx.inject(['connection'], (connectionCtx) => {
    connectionCtx.connection.fetch.register({
      path: ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request) {
        const send = (value, status = 200) => new Response(JSON.stringify(value), {
          status,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })
        let body
        try { body = await request.json() } catch { return send({ ok: false, error: 'invalid JSON body' }, 400) }
        const method = String(body?.method ?? '')
        const p = body?.payload ?? {}
        try {
          if (method === 'state') {
            const snapshot = store.snapshot
            return send({
              ok: true,
              dataDir: DATA_DIR,
              maxRules: MAX_RULES,
              watchlist: snapshot.watchlist,
              rules: rulesView(),
              events: snapshot.events,
              settings: snapshot.settings ?? { webhookUrl: '', webhookEnabled: false },
              groups: groupList(store),
              feed: feedSummary(),
              engine: {
                running: engine.timer !== null,
                cycle: engine.cycle,
                lastRunAt: engine.lastRunAt,
                lastError: engine.lastError,
              },
            })
          }

          if (method === 'search') {
            const hits = await engine.provider.search(String(p.keyword ?? '').slice(0, 40))
            return send({ ok: true, hits })
          }

          // ---- 自选 ---------------------------------------------------------

          if (method === 'watch.add') {
            const symbol = cleanText(p.symbol, SYMBOL_MAX)
            const norm = normalizeSymbol(symbol)
            if (!norm) return send({ ok: false, error: `无法识别的标的：${symbol}` }, 400)
            let name = cleanText(p.name, NAME_MAX) || norm.symbol
            try { name = cleanText(await engine.provider.quote(norm.symbol).name, NAME_MAX) || name } catch { /* 搜索失败不阻塞 */ }
            const added = store.addWatch({
              symbol: norm.symbol,
              name,
              market: norm.kind,
              group: cleanText(p.group, GROUP_MAX) || DEFAULT_GROUP,
            })
            return send({ ok: true, added, watchlist: store.snapshot.watchlist, groups: groupList(store) })
          }

          if (method === 'watch.remove') {
            const symbol = String(p.symbol ?? '').trim()
            const enabled = store.watchEnabledRuleCount(symbol)
            if (enabled > 0 && p.confirm !== true) {
              return send({ ok: false, needConfirm: true, error: `该标的存在 ${enabled} 条启用中的告警规则，删除将一并失效` }, 409)
            }
            if (enabled > 0) {
              for (const rule of store.snapshot.rules.filter((r) => r.symbol === symbol)) store.deleteRule(rule.id)
            }
            store.removeWatch(symbol)
            return send({ ok: true, watchlist: store.snapshot.watchlist, groups: groupList(store) })
          }

          // payload { symbol, group }：改自选所属分组（空 → 默认），该标的下的规则分组同步
          if (method === 'watch.setGroup') {
            const symbol = String(p.symbol ?? '').trim()
            const entry = watchOf(symbol)
            if (!entry) throw new RpcError(`自选不存在：${symbol}`, 404)
            entry.group = cleanText(p.group, GROUP_MAX) || DEFAULT_GROUP
            for (const rule of store.snapshot.rules) {
              if (rule.symbol === symbol) rule.group = entry.group
            }
            store.save()
            return send({ ok: true, symbol, group: entry.group, watchlist: store.snapshot.watchlist, groups: groupList(store) })
          }

          // ---- 规则 ---------------------------------------------------------

          // payload { symbol, kind, threshold, period, name?, logic?, extra?, rsiPeriod?, maFast?, maSlow?, mode?, cooldownMin?, enabled?, group? }
          if (method === 'rule.add') {
            const rule = buildRule(p)
            try { store.addRule(rule) } catch (error) { throw new RpcError(error?.message || String(error), 409) }
            return send({ ok: true, rule: ruleWithState(rule) })
          }

          // payload { id, ...要改的字段 }，未给出的字段保持不变
          if (method === 'rule.update') {
            const id = String(p.id ?? '')
            const existing = findRule(id)
            if (!existing) throw new RpcError(`规则不存在：${id}`, 404)

            const patch = {}
            if (p.symbol !== undefined) {
              const norm = normalizeSymbol(cleanText(p.symbol, SYMBOL_MAX))
              if (!norm) throw new RpcError(`无法识别的标的：${String(p.symbol)}`)
              patch.symbol = norm.symbol
            }
            if (p.name !== undefined) patch.name = cleanText(p.name, NAME_MAX) || patch.symbol || existing.symbol
            if (p.kind !== undefined) { patch.kind = String(p.kind); assertKind(patch.kind) }
            if (p.factor !== undefined) {
              const factorName = cleanText(p.factor, 64).toUpperCase()
              if ((patch.kind ?? existing.kind).startsWith('factor_')) {
                if (!store.snapshot.factors.some((fd) => fd.name === factorName)) {
                  throw new RpcError(`因子不存在：${factorName}（请在因子库中先创建）`)
                }
                patch.factor = factorName
              }
            }
            if (p.period !== undefined) { patch.period = String(p.period); assertPeriod(patch.period) }
            if (p.threshold !== undefined) patch.threshold = toThreshold(p.threshold, '')
            if (p.logic !== undefined) patch.logic = assertLogic(p.logic)
            if (p.mode !== undefined) patch.mode = p.mode === 'every' ? 'every' : 'once'
            if (p.cooldownMin !== undefined) patch.cooldownMin = Math.max(1, Math.min(1440, Number(p.cooldownMin) || 5))
            if (p.enabled !== undefined) patch.enabled = Boolean(p.enabled)
            if (p.minCross !== undefined) {
              const mc = normalizeMinCross(p.minCross)
              if (mc !== undefined) patch.minCross = mc
            }
            Object.assign(patch, normalizeParams(p))

            // 改周期而未带 extra：附加条件整体跟随新周期（条件组共用一个周期）
            const basePeriod = patch.period ?? existing.period ?? DEFAULT_PERIOD
            if (p.extra !== undefined) {
              patch.extra = normalizeExtra(p.extra, basePeriod)
            } else if (patch.period !== undefined && Array.isArray(existing.extra) && existing.extra.length) {
              patch.extra = existing.extra.map((cond) => ({ ...cond, period: patch.period }))
            }

            const merged = { ...existing, ...patch }
            if (needsThreshold(merged.kind)
              && (merged.threshold === null || merged.threshold === undefined || merged.threshold === '' || !Number.isFinite(Number(merged.threshold)))) {
              throw new RpcError('该规则类型需要阈值，请填写数字')
            }
            const baselineChanged = merged.symbol !== existing.symbol
              || merged.kind !== existing.kind
              || merged.period !== existing.period
              || (merged.logic ?? 'AND') !== (existing.logic ?? 'AND')
              || extraKey(merged.extra) !== extraKey(existing.extra)

            const rule = store.updateRule(id, patch)
            // 条件变了就重置穿越基线，否则会用旧 kind / 旧周期的 prev 值误判
            if (baselineChanged) {
              store.mutateState(id, (s) => {
                s.lastPrice = null
                s.lastPct = null
                // 换手率 / 量比的穿越基线同样作废，避免用旧标的的值误判
                s.lastTurnover = null
                s.lastVolumeRatio = null
                s.lastBarT = null
                s.phase = rule.enabled ? 'ARMED' : 'DISABLED'
              })
            }
            return send({ ok: true, rule: ruleWithState(rule), baselineReset: baselineChanged })
          }

          // payload { id } → { rule, state, summary }，供编辑弹窗回填
          if (method === 'rule.get') {
            const rule = findRule(String(p.id ?? ''))
            if (!rule) throw new RpcError(`规则不存在：${String(p.id ?? '')}`, 404)
            return send({ ok: true, rule: ruleWithState(rule) })
          }

          // payload { ids: string[], enabled }：多选批量启停，忽略不存在的 id
          if (method === 'rule.toggleMany') {
            if (!Array.isArray(p.ids)) throw new RpcError('ids 必须是数组')
            const ids = new Set(p.ids.slice(0, MAX_RULES).map(String))
            if (p.enabled === undefined || p.enabled === null) throw new RpcError('缺少 enabled')
            const enabled = Boolean(p.enabled)
            const updated = setRulesEnabled(store.snapshot.rules.filter((r) => ids.has(r.id)), enabled)
            return send({ ok: true, updated, rules: rulesView(), groups: groupList(store) })
          }

          // payload { id, count? }：按 every + 冷却近似回放历史 K 线，返回命中统计
          if (method === 'rule.backtest') {
            const rule = findRule(String(p.id ?? ''))
            if (!rule) throw new RpcError(`规则不存在：${String(p.id ?? '')}`, 404)
            if (QUOTE_KINDS.includes(rule.kind)) {
              throw new RpcError('快照类规则暂不支持回测', 400)
            }
            if (String(rule.kind).startsWith('factor_')) {
              throw new RpcError('因子类规则暂不支持回测（因子序列需实时评估）', 400)
            }
            const count = Math.max(30, Math.min(2000, Number(p.count) || 600))
            let bars
            try {
              bars = await engine.provider.bars(rule.symbol, rule.period, count, { keepForming: false })
            } catch (error) {
              throw new RpcError(`拉取历史 K 线失败：${error?.message || String(error)}`, 502)
            }
            const stats = backtestRule(rule, Array.isArray(bars) ? bars : [])
            return send({
              ok: true,
              stats,
              note: '回测为 every+冷却语义的近似，历史命中率不代表未来',
            })
          }

          if (method === 'rule.delete') {
            store.deleteRule(String(p.id ?? ''))
            return send({ ok: true, groups: groupList(store) })
          }

          // ---- 分组 ---------------------------------------------------------

          // payload { group, enabled }：该分组下所有自选标的的规则批量启停
          if (method === 'group.toggle') {
            const group = cleanText(p.group, GROUP_MAX) || DEFAULT_GROUP
            if (p.enabled === undefined || p.enabled === null) throw new RpcError('缺少 enabled')
            const enabled = Boolean(p.enabled)
            const symbols = new Set(
              store.snapshot.watchlist.filter((w) => (w.group || DEFAULT_GROUP) === group).map((w) => w.symbol),
            )
            const updated = setRulesEnabled(store.snapshot.rules.filter((r) => symbols.has(r.symbol)), enabled)
            return send({ ok: true, group, symbols: symbols.size, updated, groups: groupList(store) })
          }

          // payload {} → [{ group, symbols, rules, enabledRules }]
          if (method === 'group.list') {
            return send({ ok: true, groups: groupList(store) })
          }

          // ---- 告警事件 -------------------------------------------------------

          if (method === 'event.ack') {
            const saved = store.ackEvent(String(p.id ?? ''))
            return send({ ok: true, events: store.snapshot.events })
          }

          if (method === 'event.clear') {
            store.clearEvents()
            return send({ ok: true, events: [] })
          }

          // ---- 全局设置（webhook 推送，task-5） ---------------------------------

          if (method === 'webhook.get') {
            const { webhookUrl = '', webhookEnabled = false } = store.snapshot.settings ?? {}
            return send({ ok: true, settings: { webhookUrl, webhookEnabled } })
          }

          // payload { url?, enabled? }：url 允许空串（清除）或 http(s):// 开头；enabled 可单独切换
          if (method === 'webhook.set') {
            const patch = {}
            if (p.url !== undefined && p.url !== null) {
              const url = String(p.url).trim()
              if (url && !/^https?:\/\//i.test(url)) {
                throw new RpcError('webhook 地址必须是 http(s):// 开头的 URL，或留空清除')
              }
              patch.webhookUrl = url
            }
            if (p.enabled !== undefined && p.enabled !== null) patch.webhookEnabled = Boolean(p.enabled)
            const settings = store.setSettings(patch)
            return send({
              ok: true,
              settings: { webhookUrl: settings.webhookUrl, webhookEnabled: settings.webhookEnabled },
            })
          }

          // ---- 行情 -----------------------------------------------------------

          // 三大指数快照（腾讯源原生支持 sh/sz 前缀代码，批量一次请求）：
          // payload {} → { indices: [{ symbol, name, price, changePercent }] }
          if (method === 'market.index') {
            const INDEX_SYMBOLS = ['sh000001', 'sz399001', 'sz399006']
            const quotes = await engine.provider.quotes(INDEX_SYMBOLS)
            const indices = quotes.map((q) => ({
              symbol: q.symbol,
              name: q.name,
              price: q.price,
              changePercent: q.changePercent,
            }))
            return send({ ok: true, indices })
          }

          if (method === 'trend') {
            // 多周期多空判断：收盘价在 MA5/MA10/MA20 上方的根数
            // score 3=多（全多头排列）、2=中性、0-1=空。结果缓存 60s，避免刷爆行情源。
            const symbols = (Array.isArray(p.symbols) ? p.symbols : []).map((s) => String(s).trim()).filter(Boolean).slice(0, 100)
            if (!symbols.length) return send({ ok: true, trend: {} })
            const PERIODS_TREND = ['5m', '15m', '30m', '60m', '1d', '1w', '1M']
            const nowMs = Date.now()
            const cached = trendCache.get(symbols)
            if (cached && nowMs - cached.at < 60_000) return send({ ok: true, trend: cached.value })
            const out = {}
            for (const symbol of symbols) {
              out[symbol] = {}
              for (const period of PERIODS_TREND) {
                try {
                  const bars = await engine.provider.bars(symbol, period, 80)
                  if (!Array.isArray(bars) || bars.length < 25) { out[symbol][period] = null; continue }
                  const closes = bars.map((b) => b.c)
                  const last = closes[closes.length - 1]
                  const ma5 = sma(closes, 5)
                  const ma10 = sma(closes, 10)
                  const ma20 = sma(closes, 20)
                  const lastOf = (arr) => arr[arr.length - 1]
                  let score = 0
                  for (const ma of [lastOf(ma5), lastOf(ma10), lastOf(ma20)]) {
                    if (Number.isFinite(ma) && last > ma) score += 1
                  }
                  out[symbol][period] = { score, dir: score >= 3 ? 'up' : score <= 1 ? 'down' : 'flat' }
                } catch { out[symbol][period] = null }
              }
            }
            trendCache.set(symbols, { at: nowMs, value: out })
            return send({ ok: true, trend: out })
          }

          // ---- 因子库 ---------------------------------------------------------

          // payload {} → { factors: FactorDef[] }
          if (method === 'factor.list') {
            return send({ ok: true, factors: store.snapshot.factors })
          }

          // payload {} → { categories: {cat: {label_zh, functions:[...]}} }
          if (method === 'factor.functions') {
            const categories = {}
            for (const f of FUNCTION_REGISTRY) {
              if (!categories[f.cat]) categories[f.cat] = { label_zh: CAT_ZH[f.cat] ?? f.cat, functions: [] }
              categories[f.cat].functions.push({ name: f.name, signature: f.sig, description: f.desc, example: f.example })
            }
            return send({ ok: true, categories })
          }

          // payload { expression } → { ok, error }
          if (method === 'factor.validate') {
            return send({ ok: true, ...validateExpression(String(p.expression ?? '')) })
          }

          // payload { name, expression, description?, category? } → { factor }
          if (method === 'factor.add') {
            const name = String(p.name ?? '').trim().toUpperCase()
            if (!/^[A-Z][A-Z0-9_]{1,31}$/.test(name)) {
              return send({ ok: false, error: '因子名需为 2-32 位大写字母/数字/下划线，字母开头' }, 400)
            }
            const expression = String(p.expression ?? '').trim()
            const check = validateExpression(expression)
            if (!check.ok) return send({ ok: false, error: `表达式无效：${check.error}` }, 400)
            const factor = store.addFactor({
              name,
              expression,
              description: String(p.description ?? '').trim().slice(0, 120) || '自定义因子',
              category: ['momentum', 'trend', 'volatility', 'volume', 'statistical', 'composite'].includes(p.category) ? p.category : 'composite',
              range: '',
              source: 'user',
            })
            return send({ ok: true, factor })
          }

          // payload { id } → {}
          if (method === 'factor.delete') {
            store.deleteFactor(String(p.id ?? ''))
            return send({ ok: true })
          }

          // payload { id, active } → {}
          if (method === 'factor.setActive') {
            store.setFactorActive(String(p.id ?? ''), Boolean(p.active))
            return send({ ok: true })
          }

          // payload { symbol, period? } → { values: {name: {last, series, factor}} }
          if (method === 'factor.values') {
            const symbol = String(p.symbol ?? '').trim()
            const period = String(p.period ?? '15m')
            if (!normalizeSymbol(symbol)) return send({ ok: false, error: `无法识别的标的：${symbol}` }, 400)
            const cacheKey = `${symbol}|${period}`
            if (factorValuesCache.key === cacheKey && Date.now() - factorValuesCache.at < 60_000) {
            return send({ ok: true, ...factorValuesCache.value })
          }
            const bars = await engine.provider.bars(symbol, period, 300)
            const fields = {
              open: bars.map((b) => b.o),
              high: bars.map((b) => b.h),
              low: bars.map((b) => b.l),
              close: bars.map((b) => b.c),
              volume: bars.map((b) => b.v ?? 0),
            }
            const values = {}
            const horizon = ADAPTIVE_HORIZON[period] ?? 5
            const close = bars.map((b) => b.c)
            for (const factor of store.snapshot.factors) {
              if (!factor.active) continue
              try {
                const series = evaluateExpression(factor.expression, bars)
                const last = series[series.length - 1]
                const eff = computeEffectiveness(series, close, horizon)
                values[factor.name] = {
                  last: Number.isFinite(last) ? last : null,
                  series: series.slice(-60).map((v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : null)),
                  full: series.map((v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : null)),
                  eff,
                  category: factor.category,
                  description: factor.description,
                  source: factor.source,
                  factorId: factor.id,
                }
              } catch (error) {
                values[factor.name] = { last: null, series: [], error: String(error.message ?? error), category: factor.category, source: factor.source, factorId: factor.id }
              }
            }
            const payload = { values, barCount: bars.length, lastBarT: bars[bars.length - 1]?.t ?? null, horizon }
            factorValuesCache.at = Date.now()
            factorValuesCache.key = cacheKey
            factorValuesCache.value = payload
            return send({ ok: true, ...payload })
          }

          // payload { symbols: [], period? } → 因子雷达矩阵：
          // rows: [{ symbol, values: { 因子名: { last, pct, dir, ic } } }]
          // pct = 当前值在自身序列里的分位（0-1）；dir = 该因子在该标的的 IC 方向（+1/-1）
          // score = dir × (pct×2−1) ∈ [-1,1]，>0 看多 <0 看空（按 IC 方向解释）
          if (method === 'factor.matrix') {
            const mPeriod = String(p.period ?? '60m')
            if (!PERIODS_ALLOWED.has(mPeriod)) return send({ ok: false, error: `不支持的周期：${mPeriod}` }, 400)
            const symbols = (Array.isArray(p.symbols) ? p.symbols : [])
              .map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 12)
            if (!symbols.length) return send({ ok: false, error: 'symbols 不能为空' }, 400)
            const cacheKey = `matrix|${mPeriod}|${symbols.join(',')}`
            if (factorValuesCache.key === cacheKey && Date.now() - factorValuesCache.at < 60_000) {
              return send({ ok: true, ...factorValuesCache.value })
            }
            const factors = store.snapshot.factors.filter((f) => f.active)
            const horizon = ADAPTIVE_HORIZON[mPeriod] ?? 5
            const rows = []
            for (const sym of symbols) {
              const norm = normalizeSymbol(sym)
              if (!norm) { rows.push({ symbol: sym, error: '代码无法识别' }); continue }
              let bars
              try {
                bars = await engine.provider.bars(norm.symbol, mPeriod, 300)
              } catch (e) { rows.push({ symbol: norm.symbol, error: String(e.message || e) }); continue }
              const fields = {
                open: bars.map((b) => b.o),
                high: bars.map((b) => b.h),
                low: bars.map((b) => b.l),
                close: bars.map((b) => b.c),
                volume: bars.map((b) => b.v ?? 0),
              }
              const close = bars.map((b) => b.c)
              const values = {}
              for (const factor of factors) {
                try {
                  const series = evaluateExpression(factor.expression, bars)
                  if (!Array.isArray(series)) continue
                  const finite = series.filter((v) => Number.isFinite(v))
                  if (finite.length < 60) continue
                  const last = series[series.length - 1]
                  if (!Number.isFinite(last)) continue
                  const below = finite.reduce((s, v) => s + (v < last ? 1 : 0), 0)
                  const pct = finite.length > 1 ? below / (finite.length - 1) : 0.5
                  let dir = 0
                  let ic = null
                  try {
                    const eff = computeEffectiveness(series, close, horizon)
                    if (eff && Number.isFinite(eff.ic)) { ic = eff.ic; dir = eff.ic >= 0 ? 1 : -1 }
                  } catch { /* 有效性缺失时 dir=0，格子只显示数值不判色 */ }
                  values[factor.name] = {
                    last: Math.round(last * 1e4) / 1e4,
                    pct: Math.round(pct * 100) / 100,
                    dir,
                    ic,
                  }
                } catch { /* 单因子失败跳过 */ }
              }
              rows.push({ symbol: norm.symbol, values })
            }
            const value = { period: mPeriod, factors: factors.map((f) => ({ name: f.name, category: f.category })), rows }
            factorValuesCache.key = cacheKey
            factorValuesCache.at = Date.now()
            factorValuesCache.value = value
            return send({ ok: true, ...value })
          }

          if (method === 'bars') {
            const symbol = String(p.symbol ?? '').trim()
            const period = String(p.period ?? '15m')
            const count = Math.max(30, Math.min(500, Number(p.count) || 180))
            if (!normalizeSymbol(symbol)) return send({ ok: false, error: `无法识别的标的：${symbol}` }, 400)
            const bars = await engine.provider.bars(symbol, period, count, { keepForming: true })
            let quote = null
            try { quote = await engine.provider.quote(symbol) } catch { /* 快照失败不影响 K 线 */ }
            return send({ ok: true, symbol, period, bars, quote })
          }

          if (method === 'quotes') {
            const quotes = await engine.snapshotFor((Array.isArray(p.symbols) ? p.symbols : []).slice(0, 100))
            return send({ ok: true, quotes })
          }

          // ---- 事件驱动（contract §7） ---------------------------------------

          // payload { limit?=50, enrichedOnly? } → { events, unenriched }
          if (method === 'feed.latest') {
            const limit = Math.max(1, Math.min(500, Number(p.limit) || 50))
            const enrichedOnly = Boolean(p.enrichedOnly)
            const events = feedCall('listEvents', [], { limit, enrichedOnly })
            return send({ ok: true, events, unenriched: feedSummary().unenriched })
          }

          // payload { id } → { rule, reused }；事件无 → 404；未关联 ETF → 400
          if (method === 'feed.arm') {
            const id = String(p.id ?? '')
            if (!id) throw new RpcError('缺少事件 id')
            const { rule, reused } = armFeedEvent(id)
            return send({ ok: true, rule, reused, groups: groupList(store) })
          }

          if (method === 'etf.roster') {
            return send({ ok: true, roster: ETF_ROSTER })
          }

          // payload { symbol } → flow（单只 ETF 资金流）
          if (method === 'etf.flow') {
            const symbol = String(p.symbol ?? '').trim()
            if (!symbol) throw new RpcError('缺少 symbol')
            let flow
            try {
              flow = await etfFlowProvider.flow(symbol)
            } catch (error) {
              throw new RpcError(`拉取 ETF 资金流失败：${error?.message || String(error)}`, 502)
            }
            return send({ ok: true, symbol, flow })
          }

          // payload {} → { heat: [{ symbol, name, sector, todayMainNet, pct, mentions }] }，并发 6
          if (method === 'etf.heat') {
            const heat = await etfHeatCached()
            return send({ ok: true, heat, at: Date.now() })
          }

          if (method === 'recorder.status') {
            return send({ ok: true, status: recorder.status() })
          }

          return send({ ok: false, error: `unknown method: ${method}` }, 404)
        } catch (error) {
          const status = error instanceof RpcError ? error.status : 500
          if (status === 500) logger.warn?.(`[market-alert] ${method} failed: ${error?.message ?? error}`)
          return send({ ok: false, error: error?.message || String(error) }, status)
        }
      },
    })

    connectionCtx.connection.fetch.register({
      path: STREAM_ROUTE,
      methods: ['GET'],
      async fetch() {
        const encoder = new TextEncoder()
        let closed = false
        const stream = new ReadableStream({
          start(controller) {
            const push = (event, closing = false) => {
              if (closed) return
              try {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
                if (closing) {
                  closed = true
                  controller.close()
                }
              } catch {
                closed = true
              }
            }
            push({ t: 'hello', at: Date.now() })
            const unsubscribe = engine.subscribe(push)
            // 保活：每 25 秒一个注释帧，防代理掐断空闲连接
            const keepAlive = setInterval(() => {
              if (closed) return
              try { controller.enqueue(encoder.encode(': keep-alive\n\n')) } catch { closed = true }
            }, 25_000)
            if (keepAlive.unref) keepAlive.unref()
            return () => {
              clearInterval(keepAlive)
              unsubscribe()
              closed = true
            }
          },
          cancel() { closed = true },
        })
        return new Response(stream, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
          },
        })
      },
    })
  })

  logger.info?.(`[market-alert] ready — state at ${DATA_DIR}, ${store.snapshot.rules.length} rules`)
}
