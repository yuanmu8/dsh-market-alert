// 逐品种 IC 明细：看强因子的负 IC 是六品种一致，还是被 au/ru 等趋势品种拉出来的
import { MarketDataProvider } from './lib/datasource.js'
import { builtinFactorDefs, evaluateExpression, computeEffectiveness, ADAPTIVE_HORIZON } from './lib/factors.js'

const SYMS = ['NF_c2701', 'NF_m2605', 'NF_i2605', 'NF_au2702', 'NF_ru2605', 'NF_fg2605']
const FOCUS = ['OBV', 'EMA200_DEV', 'VWAP_DEV', 'TREND_INTENSITY', 'CCI20', 'AROON_OSC', 'NATR14', 'BOLL_POSITION']
const provider = new MarketDataProvider()
const defs = new Map(builtinFactorDefs().map((d) => [d.name, d]))

const cell = {} // name -> {sym -> {ic1d, ic60}}
for (const sym of SYMS) {
  for (const period of ['1d', '60m']) {
    const bars = await provider.bars(sym, period, 300, { keepForming: false })
    const horizon = ADAPTIVE_HORIZON[period] ?? 5
    const close = bars.map((b) => b.c)
    for (const name of FOCUS) {
      const f = defs.get(name)
      if (!f) continue
      let series
      try { series = evaluateExpression(f.expression, bars) } catch { continue }
      if (!Array.isArray(series)) continue
      try {
        const eff = computeEffectiveness(series, close, horizon)
        ;(cell[name] ??= {})[`${sym} ${period}`] = eff?.ic
      } catch { /* skip */ }
    }
  }
}
for (const name of FOCUS) {
  const m = cell[name] ?? {}
  const parts = SYMS.map((s) => {
    const d = m[`${s} 1d`], h = m[`${s} 60m`]
    const f = (x) => (Number.isFinite(x) ? (x > 0 ? '+' : '') + x.toFixed(2) : '—')
    return `${s.replace('NF_', '')}: 日${f(d)} 60m${f(h)}`
  })
  console.log(`${name.padEnd(16)} ${parts.join(' | ')}`)
}
