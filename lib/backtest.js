/**
 * dsh-market-alert — 规则历史回放（纯函数，回测组）。
 *
 * 输入一段升序已收盘 bar 序列，逐根用与 lib/engine.js evaluateOne 一致的
 * input 构造（quote 类字段：price = bar.c、changePercent 由前收盘推算；
 * 指标类字段：bars = 前缀切片）调用 lib/shared.js 的 evaluateRule，
 * 模拟「ARMED → 触发 → 冷却 → ARMED」状态机，统计触发后走势胜率。
 *
 * 纯函数：不碰网络 / 文件 / provider / 时钟，bars 由调用方传入。
 *
 * 冷却语义（重要简化，JSDoc 即约定）：
 *   - 真实引擎的 once 语义需要「反向穿越重新武装」，回测里太复杂；
 *   - 本实现统一为 every + cooldownMin 冷却：触发后连续 cooldownBars 根
 *     bar 内的命中只计入 total（不记录为独立触发），冷却期满自动重新武装；
 *   - rule.mode === 'once' 同样按冷却统计；
 *   - cooldownBars 由 cooldownMin 换算：ceil(cooldownMin / barMinutes)，
 *     cooldownMin 缺省取 rule.cooldownMin，再缺省 0（不冷却）。
 */

import { evaluateRule } from './shared.js'

/** 从第几根 bar 开始回放（保证 RSI/MACD/BOLL 等指标预热）。 */
export const BACKTEST_WARMUP = 60

/** 与 engine.js alertDirection 同口径的告警方向。 */
function dirOf(kind) {
  const k = String(kind || '')
  if (/break_low|below|dead|cross_down/.test(k)) return 'bear'
  if (/break_upper|above|golden|cross_up/.test(k)) return 'bull'
  return 'neutral'
}

const isQuoteRule = (rule) =>
  /^(price_|pct_|turnover_|volume_ratio_)/.test(String(rule?.kind))
  && !(Array.isArray(rule?.extra) && rule.extra.some((c) => !/^(price_|pct_|turnover_|volume_ratio_)/.test(String(c?.kind))))

/**
 * 规则历史回放。
 *
 * @param {object} rule - AlertRule（docs/contract.md §2），kind/threshold/period
 *   及可选 rsiPeriod / maFast / maSlow / bollPeriod / minCross / cooldownMin。
 * @param {Array<{t,o,h,l,c,v}>} bars - 升序已收盘 bar 序列，≥ 60 根才有意义。
 * @param {object} [opts]
 * @param {number} [opts.nextBars=5]     - 触发后取多少根 bar 判定涨跌。
 * @param {number} [opts.cooldownMin]    - 冷却分钟数；缺省取 rule.cooldownMin，再缺省 0。
 * @param {number} [opts.barMinutes=5]   - 单根 bar 的分钟数，用于 cooldownMin → 根数换算。
 * @returns {{
 *   total: number, unique: number, nextBars: number,
 *   up: number, down: number, alignedWinRate: number|null,
 *   triggers: Array<{t, price, index, dir}>
 * }}
 *   total         — 逐根评估的全部命中次数（含冷却期内的命中）；
 *   unique        — 冷却期外的独立触发数（up/down/alignedWinRate 的统计口径）；
 *   up / down     — 独立触发后第 nextBars 根收盘价相对触发 bar 收盘价上涨/下跌的次数
 *                   （历史不足 nextBars 根的触发不参与统计）；
 *   alignedWinRate— 与规则方向一致的胜率：bull = up/unique，bear = down/unique，
 *                   中性方向或 unique === 0 时为 null；
 *   triggers      — 独立触发明细（t / price=触发 bar 收盘价 / index / dir）。
 */
/** 周期 → 单根 bar 分钟数（cooldownMin 换算用；缺省 5）。 */
const PERIOD_BAR_MINUTES = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '60m': 60, '1d': 1440, '1w': 10_080, '1M': 43_200 }

export function backtestRule(rule, bars, opts = {}) {
  const list = Array.isArray(bars) ? bars : []
  const nextBars = Number.isInteger(opts.nextBars) && opts.nextBars > 0 ? opts.nextBars : 5
  const rawCooldown = Number.isFinite(opts.cooldownMin)
    ? opts.cooldownMin
    : (Number.isFinite(rule?.cooldownMin) ? rule.cooldownMin : 0)
  const barMinutes = Number.isFinite(opts.barMinutes) && opts.barMinutes > 0
    ? opts.barMinutes
    : (PERIOD_BAR_MINUTES[rule?.period] ?? 5)
  const cooldownBars = rawCooldown > 0 ? Math.max(1, Math.ceil(rawCooldown / barMinutes)) : 0

  const dir = dirOf(rule?.kind)
  // 状态机（字段与 shared.js AlertState 对齐）；
  // quote 与指标类字段同时滚动，evaluateSingle 各取所需，无需分支。
  const st = {
    lastPrice: null, lastPct: null, lastTurnover: null, lastVolumeRatio: null,
    lastBarT: null, phase: 'ARMED', lastTriggeredAt: null,
  }
  const ruleOpts = {
    rsiPeriod: rule?.rsiPeriod,
    maFast: rule?.maFast,
    maSlow: rule?.maSlow,
    bollPeriod: rule?.bollPeriod,
  }

  const triggers = []
  let total = 0
  let coolUntil = -1

  // 用预热段最后一根 bar 初始化穿越基线（与真实引擎「prev 值来自历史」一致，
  // 否则回放首根的 prev=null 会漏掉第一次上穿）
  if (list.length >= BACKTEST_WARMUP && Number.isFinite(list[BACKTEST_WARMUP - 1].c)) {
    const warm = list[BACKTEST_WARMUP - 1]
    const warmPrev = BACKTEST_WARMUP >= 2 ? list[BACKTEST_WARMUP - 2] : null
    st.lastPrice = warm.c
    st.lastPct = warmPrev && Number.isFinite(warmPrev.c) && warmPrev.c !== 0
      ? ((warm.c - warmPrev.c) / warmPrev.c) * 100
      : null
    st.lastBarT = warm.t
  }

  for (let i = BACKTEST_WARMUP; i < list.length; i += 1) {
    const bar = list[i]
    const prev = i > 0 ? list[i - 1] : null
    // input 构造与 engine.js evaluateOne 对齐：quote 类给 price/changePercent
    //（换手率 / 量比 bars 里没有，置 null，evaluateSingle 返回 no('data unavailable')），
    // 指标类给升序前缀切片（引擎传全量+lastBarT 防重放，这里切片等效且无状态泄漏）。
    const pct = prev && Number.isFinite(prev.c) && prev.c !== 0
      ? ((bar.c - prev.c) / prev.c) * 100
      : null
    const input = {
      price: bar.c,
      changePercent: pct,
      turnoverRate: null,
      volumeRatio: null,
      bars: list.slice(0, i + 1),
    }
    const result = evaluateRule(rule, st, input, ruleOpts)
    if (result.hit) total += 1
    if (result.hit && i >= coolUntil) {
      triggers.push({ t: bar.t, price: bar.c, index: i, dir })
      coolUntil = i + cooldownBars
    }
    // 无论是否触发都滚动基线（与引擎 evaluateOne 的滚动语义一致）
    st.lastPrice = bar.c
    st.lastPct = pct
    st.lastBarT = bar.t
  }

  let up = 0
  let down = 0
  for (const trig of triggers) {
    const after = trig.index + nextBars
    if (after >= list.length) continue
    const diff = list[after].c - trig.price
    if (diff > 0) up += 1
    else if (diff < 0) down += 1
  }
  const alignedWinRate = dir === 'bull'
    ? (triggers.length ? up / triggers.length : null)
    : dir === 'bear'
      ? (triggers.length ? down / triggers.length : null)
      : null

  return {
    total,
    unique: triggers.length,
    nextBars,
    up,
    down,
    alignedWinRate,
    triggers,
  }
}

export { isQuoteRule }
