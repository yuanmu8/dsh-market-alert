/**
 * dsh-market-alert — 告警评估引擎（Host 侧核心，docs/contract.md §4）。
 *
 * 语义：
 * 1. 穿越判定而非状态判定：阈值类规则只在 prev→now 跨越阈值的一刻触发；
 * 2. 指标类规则只在「新收盘 bar」出现时评估一次（state.lastBarT 防重放）；
 *    条件组（rule.extra）里的各条件共享同一份 bars，指标参数取自 rule.rsiPeriod / maFast / maSlow；
 * 3. once 触发后挂起 TRIGGERED 等确认（重新武装），every 触发后进 COOLING 冷却自动恢复；
 * 4. 休市休眠：标的不在交易时段则跳过，不拉行情、不更新 prev 值（N-05 防过期误触发）；
 * 5. 数据源失败：跳过该标的并记录原因，恢复后自动继续。
 */

import { randomBytes } from 'node:crypto'
import { evaluateRule, phaseAfterTrigger, coolingElapsed, ruleSummary, sma } from './shared.js'
import { MarketDataProvider, normalizeSymbol } from './datasource.js'
import { evaluateExpression } from './factors.js'

const newId = () => randomBytes(6).toString('hex')

const DEFAULT_PERIOD = '15m'
/** 价格 / 涨跌幅 / 换手率 / 量比类条件吃 quote；其余（MACD / KDJ / RSI / BOLL / 均线 …）吃 bars。 */
const isQuoteKind = (kind) => kind === 'price_above' || kind === 'price_below'
  || String(kind).startsWith('pct_')
  || kind === 'turnover_above' || kind === 'volume_ratio_above'

/** 规则的全部条件（主条件 + extra），统一成 { kind, period } 便于取数判断。 */
function conditionsOf(rule) {
  const period = rule.period || DEFAULT_PERIOD
  const main = { kind: rule.kind, period }
  const extra = Array.isArray(rule.extra) ? rule.extra : []
  return [main, ...extra.map((cond) => ({ kind: cond?.kind, period: cond?.period || period }))]
}

const ruleNeedsQuote = (rule) => conditionsOf(rule).some((cond) => isQuoteKind(cond.kind))
const ruleNeedsBars = (rule) => conditionsOf(rule).some((cond) => !isQuoteKind(cond.kind))

const ruleHasVolumeRatio = (rule) => conditionsOf(rule).some((cond) => cond.kind === 'volume_ratio_above')

/** 规则里引用的因子名（factor_above / factor_below 条件的 cond.factor），去重。 */
const ruleFactorNames = (rule) => [...new Set(conditionsOf(rule)
  .filter((c) => c.kind === 'factor_above' || c.kind === 'factor_below')
  .map((c) => c.factor)
  .filter(Boolean))]

const positiveIntOr = (value, fallback) => (Number.isInteger(value) && value > 0 ? value : fallback)

/**
 * 规则所需 K 线数量：max(240, 最慢指标所需 + 60)。
 * 与 shared.js evaluateSingle 的参数解析保持一致（cond 优先，rule 级 opts 兜底），
 * 否则 MA 慢线 > 240 根时序列尾部全为 null，规则会静默失效。
 */
function barsNeededForRule(rule) {
  let need = 0
  for (const cond of conditionsOf(rule)) {
    const kind = cond.kind
    if (isQuoteKind(kind)) continue
    let n
    if (kind.startsWith('macd')) n = kind.endsWith('_div') ? 60 : 26 + 9 // 背离双窗口 2×20，交叉 EMA 慢线 + signal
    else if (kind.startsWith('kdj')) n = 9
    else if (kind.startsWith('rsi')) n = positiveIntOr(rule.rsiPeriod, 14)
    else if (kind.startsWith('boll')) {
      n = Number.isInteger(cond.period) && cond.period > 0
        ? cond.period
        : positiveIntOr(rule.bollPeriod, 20)
    } else if (kind === 'ma_cross_up' || kind === 'ma_cross_down') {
      n = positiveIntOr(cond.slow, positiveIntOr(rule.maSlow, 20))
    } else if (kind === 'price_cross_ma_up' || kind === 'price_cross_ma_down') {
      n = positiveIntOr(cond.threshold, positiveIntOr(rule.maSlow, 20))
    } else n = 40 // 未知指标类兜底（evaluateSingle 的最低门槛）
    need = Math.max(need, n)
  }
  return Math.max(240, need + 60)
}

/** 北京时间当天的分钟数（0-1439）。 */
const bjMinutes = (now = Date.now()) => {
  const bj = new Date(now + 8 * 3_600_000)
  return bj.getUTCHours() * 60 + bj.getUTCMinutes()
}

/** A 股开盘 15 分钟内（09:30–09:45，北京时间）量比噪音窗口。 */
function inOpenNoiseWindow(symbol, now = Date.now()) {
  try {
    const norm = normalizeSymbol(symbol)
    if (!norm || norm.kind !== 'A') return false
  } catch { return false }
  const m = bjMinutes(now)
  return m >= 570 && m < 585
}

/** 告警方向：above / 看涨穿越类为多头，below / 看跌穿越类为空头，其余中性。 */
function alertDirection(kind) {
  const k = String(kind || '')
  if (k === 'macd_top_div') return 'bear' // 顶背离是转跌预警
  if (k === 'macd_bottom_div') return 'bull' // 底背离是转涨预警
  if (k.includes('break_low') || k.includes('below') || k.includes('dead') || k.includes('cross_down')) return 'bear'
  if (k.includes('break_upper') || k.includes('above') || k.includes('golden') || k.includes('cross_up')) return 'bull'
  return 'neutral'
}

export class AlertEngine {
  constructor({ store, logger = console, intervalMs = 5_000 } = {}) {
    this.store = store
    this.logger = logger
    this.intervalMs = intervalMs
    this.provider = new MarketDataProvider({ logger })
    this.subscribers = new Set() // SSE 客户端
    this.timer = null
    this.cycle = 0
    this.running = false // 重入锁：上一轮未结束时跳过本轮
    this.lastError = ''
    this.lastRunAt = 0
  }

  start() {
    if (this.timer) return
    this.timer = setInterval(() => {
      this.runCycle().catch((error) => {
        this.lastError = String(error?.message ?? error)
        this.logger.warn?.(`[market-alert] cycle failed: ${this.lastError}`)
      })
    }, this.intervalMs)
    if (this.timer.unref) this.timer.unref()
    this.logger.info?.(`[market-alert] engine started (interval ${this.intervalMs}ms)`)
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null }
    for (const send of this.subscribers) { try { send(null, true) } catch { /* 已断开 */ } }
    this.subscribers.clear()
  }

  /** SSE 订阅（告警流独立于行情广播，面板隐藏时保持连接）。 */
  subscribe(send) {
    this.subscribers.add(send)
    return () => this.subscribers.delete(send)
  }

  broadcast(event) {
    for (const send of this.subscribers) {
      try { send(event) } catch { this.subscribers.delete(send) }
    }
  }

  /** 某标本轮取数失败：记录原因并跳过，不中断其他标的。 */
  skipSymbol(symbol, error) {
    this.lastError = `${symbol}: ${error?.message ?? error}`
    this.logger.warn?.(`[market-alert] skip ${symbol} this cycle: ${this.lastError}`)
  }

  /** 单轮评估：只处理 ARMED 规则；休市/无数据静默跳过。 */
  async runCycle() {
    if (this.running) return // 上一轮还没跑完（慢数据源），本轮直接放弃
    this.running = true
    try {
      await this.runCycleInner()
    } finally {
      this.running = false
    }
  }

  async runCycleInner() {
    this.lastRunAt = Date.now()
    this.cycle += 1
    const snapshot = this.store.snapshot
    const armed = snapshot.rules.filter((rule) => {
      if (!rule.enabled) return false
      const st = this.store.stateOf(rule.id)
      return st && (st.phase === 'ARMED' || coolingElapsed(st))
    })
    if (!armed.length) return

    // 冷却到期的规则先恢复为 ARMED
    for (const rule of armed) {
      if (coolingElapsed(this.store.stateOf(rule.id))) {
        this.store.mutateState(rule.id, (s) => { s.phase = 'ARMED' })
      }
    }

    // 按标的分组，每标的只取一次快照；K 线按（标的, 周期）各取一次
    const bySymbol = new Map()
    for (const rule of armed) {
      if (!bySymbol.has(rule.symbol)) bySymbol.set(rule.symbol, [])
      bySymbol.get(rule.symbol).push(rule)
    }

    for (const [symbol, rules] of bySymbol) {
      if (!this.provider.inSession(symbol)) continue // 休市休眠（§4.3）
      let quote = null
      if (rules.some(ruleNeedsQuote)) {
        try {
          quote = await this.provider.quote(symbol)
        } catch (error) {
          this.skipSymbol(symbol, error)
          continue
        }
      }
      const barsByPeriod = new Map()
      // 动态 bars 数量：同一周期取该组规则里最大的需求量（最慢指标 + 60，下限 240）
      const counts = new Map()
      for (const rule of rules) {
        if (!ruleNeedsBars(rule)) continue
        const period = rule.period || DEFAULT_PERIOD
        counts.set(period, Math.max(counts.get(period) || 0, barsNeededForRule(rule)))
      }
      const periods = [...counts.keys()]
      for (const period of periods) {
        try {
          barsByPeriod.set(period, await this.provider.bars(symbol, period, counts.get(period)))
        } catch (error) {
          // K 线失败只跳过依赖 K 线的规则，价格类规则照常评估
          barsByPeriod.set(period, null)
          this.skipSymbol(symbol, error)
        }
      }
      for (const rule of rules) {
        // A 股开盘 15 分钟量比噪音大：含量比条件的规则整个窗口内不评估（不触发也不滚动基线）
        if (ruleHasVolumeRatio(rule) && inOpenNoiseWindow(rule.symbol)) continue
        await this.evaluateOne(rule, quote, barsByPeriod.get(rule.period || DEFAULT_PERIOD) ?? null)
      }
    }
  }

  /**
   * 评估单条规则。quote / bars 由 runCycle 按（标的, 周期）取好后传入，
   * 条件组里的各条件共享同一份 bars；mixed periods 由 evaluateRule 返回 no，这里不报错。
   */
  async evaluateOne(rule, quote, bars) {
    const st = this.store.stateOf(rule.id)
    if (!st || st.phase !== 'ARMED') return
    const needsQuote = ruleNeedsQuote(rule)
    const needsBars = ruleNeedsBars(rule)
    const input = {}
    if (needsQuote) {
      input.price = quote?.price
      input.changePercent = quote?.changePercent
      // 换手率 / 量比：A 股行情才带，缺失时为 null，evaluateSingle 返回 no('data unavailable')
      input.turnoverRate = quote?.turnoverRate ?? null
      input.volumeRatio = quote?.volumeRatio ?? null
    }
    if (needsBars) input.bars = bars
    // 因子条件：按因子库定义把表达式算成与 bars 对齐的序列，供 evaluateSingle 取 prev→now 穿越
    const factorNames = ruleFactorNames(rule)
    if (factorNames.length && Array.isArray(bars)) {
      const defs = new Map((this.store.snapshot.factors ?? []).map((fd) => [fd.name, fd]))
      input.factorSeries = {}
      for (const name of factorNames) {
        const def = defs.get(name)
        if (!def?.expression) continue
        try { input.factorSeries[name] = evaluateExpression(def.expression, bars) } catch { /* 缺失 → factor series unavailable */ }
      }
    }
    const result = evaluateRule(rule, st, input, {
      rsiPeriod: rule.rsiPeriod,
      maFast: rule.maFast,
      maSlow: rule.maSlow,
    })

    // 无论是否触发都滚动基线：prev 值 / lastBarT（穿越判定的基准必须更新）
    const hasQuote = needsQuote && quote && Number.isFinite(quote.price)
    const lastBar = needsBars && Array.isArray(bars) && bars.length ? bars[bars.length - 1] : null
    if (hasQuote || lastBar) {
      this.store.mutateState(rule.id, (s) => {
        if (hasQuote) {
          s.lastPrice = quote.price
          s.lastPct = quote.changePercent
          // 换手率 / 量比的穿越基线同步滚动（缺失字段保持 null，恢复后自动继续）
          if (Number.isFinite(quote.turnoverRate)) s.lastTurnover = quote.turnoverRate
          if (Number.isFinite(quote.volumeRatio)) s.lastVolumeRatio = quote.volumeRatio
        }
        if (lastBar) s.lastBarT = lastBar.t
      })
    }

    if (!result.hit) return

    const now = Date.now()
    let detail = result.detail
    // 跳空标注：现价与开盘价差超 1% 时在 detail 追加说明
    if (quote && Number.isFinite(quote.price) && Number.isFinite(quote.open) && quote.open > 0) {
      const gapPct = ((quote.price - quote.open) / quote.open) * 100
      if (Math.abs(gapPct) > 1) detail += `（跳空开盘 ${gapPct.toFixed(1)}%）`
    }
    const resonance = await this.computeResonance(rule)

    const event = {
      id: newId(),
      ruleId: rule.id,
      symbol: rule.symbol,
      name: rule.name || quote?.name || rule.symbol,
      summary: ruleSummary(rule),
      detail,
      value: result.value,
      barT: needsBars ? (lastBar ? lastBar.t : null) : null,
      resonance, // { trendUp: true|false|null, text }；旧客户端会忽略未知字段
      at: now,
      acked: false,
    }
    this.store.mutateState(rule.id, (s) => {
      s.phase = phaseAfterTrigger(rule.mode)
      s.lastTriggeredAt = now
    })
    this.store.pushEvent(event)
    this.broadcast({ t: 'alert', ...event })
    this.logger.info?.(`[market-alert] ALERT ${event.summary} — ${detail}`)
  }

  /**
   * 多周期共振标注：取日线 60 根算 sma5 vs sma20 的方向，
   * 与告警方向（above/break/golden/cross_up 类看多，below/dead/cross_down 类看空，其余中性）比对。
   * 数据不足时 trendUp 为 null，text 说明无法判断；取数失败返回 null（事件缺该字段，向后兼容）。
   */
  async computeResonance(rule) {
    let trendUp = null
    try {
      const daily = await this.provider.bars(rule.symbol, '1d', 60)
      const closes = (Array.isArray(daily) ? daily : []).map((b) => b.c)
      const s5 = sma(closes, 5)
      const s20 = sma(closes, 20)
      const m5 = s5[s5.length - 1]
      const m20 = s20[s20.length - 1]
      if (Number.isFinite(m5) && Number.isFinite(m20)) trendUp = m5 > m20
    } catch { /* 日线不可用时降级为 null */ }
    const trendText = trendUp === true ? '日线多头 ↑' : trendUp === false ? '日线空头 ↓' : '日线趋势未知'
    const dir = alertDirection(rule.kind)
    let text
    if (dir === 'bull') {
      text = trendUp === true ? `${trendText}，与告警方向一致`
        : trendUp === false ? `${trendText}，与告警方向相反`
          : `${trendText}，无法判断共振`
    } else if (dir === 'bear') {
      text = trendUp === false ? `${trendText}，与告警方向一致`
        : trendUp === true ? `${trendText}，与告警方向相反`
          : `${trendText}，无法判断共振`
    } else {
      text = `${trendText}，告警方向中性`
    }
    return { trendUp, text }
  }

  /** 拉取自选快照并广播（W-04；面板轮询与 SSE 共用）。 */
  async snapshotFor(symbols) {
    try {
      const quotes = await this.provider.quotes(symbols)
      const degraded = quotes.some((q) => q.degraded)
      this.broadcast({ t: 'quotes', quotes, degraded })
      return quotes
    } catch (error) {
      this.lastError = String(error?.message ?? error)
      return []
    }
  }
}
