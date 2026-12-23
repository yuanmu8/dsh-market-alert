/**
 * dsh-market-alert — 状态持久化（N-03）。
 *
 * 规则定义、自选、告警历史与各规则运行态统一写入宿主文件系统：
 *   ~/.dsh/market-alert/state.json
 * 重启后加载即恢复；写入采用原子替换（tmp + rename）防止半截文件。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const DATA_DIR = join(homedir(), '.dsh', 'market-alert')
const STATE_FILE = join(DATA_DIR, 'state.json')
const MAX_EVENTS = 200
const MAX_RULES = 500
const MAX_FEED_EVENTS = 300

const SETTINGS_DEFAULTS = Object.freeze({
  webhookUrl: '',       // webhook 推送地址（空 = 不推送）
  webhookEnabled: false, // 推送开关
})

/** 快讯 feed 默认结构（旧 state.json 缺字段时补齐）。 */
function emptyFeed() {
  return { events: [], lastId: null } // events: NewsEvent[]（新→旧，环形上限 MAX_FEED_EVENTS）
}

function normalizeFeed(feed) {
  const base = emptyFeed()
  if (!feed || typeof feed !== 'object') return base
  return { ...base, ...feed, events: Array.isArray(feed.events) ? feed.events : [] }
}

function emptyState() {
  return {
    version: 1,
    watchlist: [],   // [{ symbol, name, market, group, addedAt }]
    rules: [],       // AlertRule[]
    factors: [],     // FactorDef[]（内置 + 用户自定义，见 lib/factors.js）
    states: {},      // ruleId → AlertState
    events: [],      // AlertEvent[]（新的在前，环形上限 MAX_EVENTS）
    feed: emptyFeed(), // 新浪 7x24 快讯（事件驱动）
    settings: { ...SETTINGS_DEFAULTS }, // 全局设置（旧 state.json 缺字段时按默认补齐）
    savedAt: 0,
  }
}

/** 向后兼容补齐：settings 缺失或部分字段缺失时，逐字段补默认值（不覆盖已有值）。 */
function normalizeSettings(settings) {
  return { ...SETTINGS_DEFAULTS, ...(settings && typeof settings === 'object' ? settings : {}) }
}

export class StateStore {
  /**
   * @param onEvent 可选回调：pushEvent 落库后触发（webhook 推送、录制等旁路逻辑由此挂入，
   *                调用方负责自兜底异常；回调抛错不影响落库结果）。
   */
  constructor({ logger = console, onEvent = null } = {}) {
    this.logger = logger
    this.onEvent = onEvent
    this.state = this.#load()
  }

  #load() {
    try {
      const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'))
      if (raw && typeof raw === 'object' && Array.isArray(raw.rules)) {
        const state = { ...emptyState(), ...raw, settings: normalizeSettings(raw.settings), feed: normalizeFeed(raw.feed) }
        // 重启后不信任旧的行情基线：lastPrice/lastPct/lastTurnover/lastVolumeRatio 置 null，
        // 首个 tick 重建基线，防止「重启前价格 → 重启后价格」被误判为穿越而误触发。
        // lastBarT 是 bar 时间戳，与现价无关，可安全保留。
        for (const id of Object.keys(state.states ?? {})) {
          const st = state.states[id]
          if (st && typeof st === 'object') {
            st.lastPrice = null
            st.lastPct = null
            st.lastTurnover = null
            st.lastVolumeRatio = null
          }
        }
        return state
      }
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.logger.warn?.(`[market-alert] state load failed, starting fresh: ${error.message ?? error}`)
      }
    }
    return emptyState()
  }

  /** 原子写入（N-03）。失败只告警，不打断评估循环。 */
  save() {
    try {
      mkdirSync(DATA_DIR, { recursive: true })
      const tmp = `${STATE_FILE}.tmp`
      writeFileSync(tmp, JSON.stringify({ ...this.state, savedAt: Date.now() }), 'utf8')
      renameSync(tmp, STATE_FILE)
      return true
    } catch (error) {
      this.logger.warn?.(`[market-alert] state save failed: ${error.message ?? error}`)
      return false
    }
  }

  get snapshot() {
    return this.state
  }

  // ---- 自选 ------------------------------------------------------------

  addWatch(entry) {
    if (this.state.watchlist.some((w) => w.symbol === entry.symbol)) return false
    this.state.watchlist.push({ ...entry, addedAt: Date.now() })
    return this.save()
  }

  removeWatch(symbol) {
    const before = this.state.watchlist.length
    this.state.watchlist = this.state.watchlist.filter((w) => w.symbol !== symbol)
    return this.state.watchlist.length !== before ? this.save() : false
  }

  watchEnabledRuleCount(symbol) {
    return this.state.rules.filter((r) => r.symbol === symbol && r.enabled).length
  }

  // ---- 规则 ------------------------------------------------------------

  addRule(rule) {
    if (this.state.rules.length >= MAX_RULES) {
      throw new Error(`规则数已达上限 ${MAX_RULES} 条，请先清理失效规则（N-02 上限保护）`)
    }
    this.state.rules.push(rule)
    this.state.states[rule.id] = {
      ruleId: rule.id,
      phase: rule.enabled ? 'ARMED' : 'DISABLED',
      lastPrice: null,
      lastPct: null,
      lastBarT: null,
      lastTriggeredAt: null,
      cooldownMin: rule.cooldownMin ?? 5,
      updatedAt: Date.now(),
    }
    this.save()
    return rule
  }

  updateRule(id, patch) {
    const rule = this.state.rules.find((r) => r.id === id)
    if (!rule) throw new Error(`规则不存在：${id}`)
    Object.assign(rule, patch)
    const st = this.state.states[id]
    if (st) {
      if (patch.enabled !== undefined) st.phase = patch.enabled ? 'ARMED' : 'DISABLED'
      if (patch.cooldownMin !== undefined) st.cooldownMin = patch.cooldownMin
      st.updatedAt = Date.now()
    }
    this.save()
    return rule
  }

  deleteRule(id) {
    this.state.rules = this.state.rules.filter((r) => r.id !== id)
    delete this.state.states[id]
    return this.save()
  }

  // ---- 因子库 -----------------------------------------------------------

  /** 幂等播种内置因子：按 name 去重，已有（含用户改过的）不覆盖。返回新插入数。 */
  seedFactors(defs) {
    let inserted = 0
    for (const def of defs) {
      if (this.state.factors.some((f) => f.name === def.name)) continue
      this.state.factors.push({ ...def, active: true, createdAt: Date.now() })
      inserted += 1
    }
    if (inserted) this.save()
    return inserted
  }

  addFactor(def) {
    if (this.state.factors.some((f) => f.name === def.name)) {
      throw new Error(`因子名已存在：${def.name}`)
    }
    const factor = { ...def, active: true, createdAt: Date.now() }
    this.state.factors.push(factor)
    this.save()
    return factor
  }

  deleteFactor(id) {
    const factor = this.state.factors.find((f) => f.id === id)
    if (!factor) throw new Error('因子不存在')
    if (factor.source === 'builtin') throw new Error('内置因子不可删除，可停用')
    this.state.factors = this.state.factors.filter((f) => f.id !== id)
    return this.save()
  }

  setFactorActive(id, active) {
    const factor = this.state.factors.find((f) => f.id === id)
    if (!factor) throw new Error('因子不存在')
    factor.active = Boolean(active)
    return this.save()
  }

  // ---- 运行态与告警事件 ---------------------------------------------------

  stateOf(ruleId) {
    return this.state.states[ruleId] ?? null
  }

  mutateState(ruleId, fn) {
    const st = this.state.states[ruleId]
    if (!st) return
    fn(st)
    st.updatedAt = Date.now()
  }

  // ---- 全局设置 ---------------------------------------------------------

  /** 增量更新 settings（只写入给出的字段），返回合并后的 settings。 */
  setSettings(patch) {
    this.state.settings = { ...normalizeSettings(this.state.settings), ...patch }
    this.save()
    return this.state.settings
  }

  pushEvent(event) {
    this.state.events.unshift(event)
    if (this.state.events.length > MAX_EVENTS) this.state.events.length = MAX_EVENTS
    const saved = this.save()
    if (typeof this.onEvent === 'function') {
      try { this.onEvent(event) } catch { /* 旁路回调绝不影响落库 */ }
    }
    return saved
  }

  ackEvent(id) {
    const event = this.state.events.find((e) => e.id === id)
    if (!event || event.acked) return null
    event.acked = true
    // 确认即重新武装（A-02）：该规则若处于 TRIGGERED 且为 once，回到 ARMED。
    const st = this.state.states[event.ruleId]
    const rule = this.state.rules.find((r) => r.id === event.ruleId)
    if (st && rule && st.phase === 'TRIGGERED' && rule.mode === 'once') {
      st.phase = 'ARMED'
      st.updatedAt = Date.now()
    }
    return this.save()
  }

  clearEvents() {
    this.state.events = []
    return this.save()
  }

  // ---- 快讯 feed（事件驱动） ------------------------------------------------

  #feedTimeMs(ev) {
    if (typeof ev.timeMs === 'number' && Number.isFinite(ev.timeMs)) return ev.timeMs
    const ms = new Date(String(ev.time ?? '').replace(' ', 'T')).getTime()
    return Number.isFinite(ms) ? ms : 0
  }

  /** 按 id 查快讯事件；未找到返回 null。 */
  feedEvent(id) {
    return this.state.feed.events.find((e) => e.id === String(id)) ?? null
  }

  /**
   * 追加快讯事件（按 id 去重），按 time 新→旧排序，裁到 MAX_FEED_EVENTS，并推进 lastId。
   * 返回 { added: 实际新增数, fresh: 新增事件数组（新→旧） }。
   */
  addFeedEvents(list) {
    if (!Array.isArray(list) || list.length === 0) return { added: 0, fresh: [] }
    const events = this.state.feed.events
    const known = new Set(events.map((e) => String(e.id)))
    const fresh = []
    for (const ev of list) {
      if (!ev || ev.id === undefined || ev.id === null) continue
      const item = { ...ev, id: String(ev.id) }
      if (known.has(item.id)) continue
      known.add(item.id)
      fresh.push(item)
    }
    if (fresh.length === 0) return { added: 0, fresh: [] }
    events.push(...fresh)
    events.sort((a, b) => this.#feedTimeMs(b) - this.#feedTimeMs(a))
    if (events.length > MAX_FEED_EVENTS) events.length = MAX_FEED_EVENTS
    const newest = events[0] ?? null
    this.state.feed.lastId = newest ? newest.id : null
    this.save()
    return { added: fresh.length, fresh: fresh.sort((a, b) => this.#feedTimeMs(b) - this.#feedTimeMs(a)) }
  }

  /**
   * 合并事件增强结果：patch.enriched 浅合并进 ev.enriched，写 enrichedAt。
   * 返回更新后的事件；id 不存在返回 null。
   */
  enrichEvent(id, patch) {
    const ev = this.feedEvent(id)
    if (!ev) return null
    const enriched = patch?.enriched && typeof patch.enriched === 'object' ? patch.enriched : null
    const extra = { ...patch }
    delete extra.enriched
    Object.assign(ev, extra)
    ev.enriched = { ...(ev.enriched ?? {}), ...(enriched ?? {}) }
    ev.enrichedAt = Date.now()
    this.save()
    return ev
  }

  /** 列出快讯事件（新→旧）。enrichedOnly=true 只返回已有 enriched 的事件。 */
  listEvents({ limit = 50, enrichedOnly = false } = {}) {
    let list = this.state.feed.events
    if (enrichedOnly) list = list.filter((e) => e.enriched && typeof e.enriched === 'object' && Object.keys(e.enriched).length > 0)
    return list.slice(0, Math.max(0, Number(limit) ?? 0))
  }
}

export { DATA_DIR, STATE_FILE, MAX_RULES, MAX_EVENTS, MAX_FEED_EVENTS }
