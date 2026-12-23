// 玉米 c2701 × 全周期 × 全因子 IC 实测：每周期一张表，按 |IC| 排序，标出稳定可用因子。
import { MarketDataProvider } from './lib/datasource.js'
import { builtinFactorDefs, evaluateExpression, computeEffectiveness, ADAPTIVE_HORIZON } from './lib/factors.js'

const SYM = 'c2701'
const PERIODS = ['5m', '15m', '30m', '60m', '1d']
const provider = new MarketDataProvider()
const defs = builtinFactorDefs()

for (const period of PERIODS) {
  let bars
  try {
    bars = await provider.bars(SYM, period, 300, { keepForming: false })
  } catch (e) {
    console.log(`\n== ${period} == 拉取失败：${e.message ?? e}`)
    continue
  }
  const horizon = ADAPTIVE_HORIZON[period] ?? 5
  const close = bars.map((b) => b.c)
  console.log(`\n== ${SYM} ${period} ==  ${bars.length} 根 bar，前瞻 ${horizon} 根`)
  if (bars.length < 150) { console.log('   bar 数不足，跳过'); continue }
  const rows = []
  for (const f of defs) {
    let series
    try { series = evaluateExpression(f.expression, bars) } catch { continue }
    if (!Array.isArray(series)) continue
    try {
      const eff = computeEffectiveness(series, close, horizon)
      if (eff && Number.isFinite(eff.ic)) rows.push({ name: f.name, ic: eff.ic, icir: eff.icir, win: eff.winRate })
    } catch { /* skip */ }
  }
  rows.sort((a, b) => Math.abs(b.ic) - Math.abs(a.ic))
  const strong = rows.filter((r) => Math.abs(r.ic) >= 0.05 && Math.abs(r.icir ?? 0) >= 0.3)
  const mid = rows.filter((r) => Math.abs(r.ic) >= 0.02 && Math.abs(r.ic) < 0.05)
  const fmt = (v, d = 3) => (Number.isFinite(v) ? (v > 0 ? '+' : '') + v.toFixed(d) : '—')
  console.log('因子            |IC|    IC     ICIR   胜率')
  for (const r of rows.slice(0, 15)) {
    console.log(`${r.name.padEnd(16)}${Math.abs(r.ic).toFixed(3)}  ${fmt(r.ic)}  ${fmt(r.icir, 2)}  ${Number.isFinite(r.win) ? (r.win * 100).toFixed(0) + '%' : '—'}`)
  }
  console.log(`强因子（|IC|≥0.05 且 |ICIR|≥0.3）：${strong.length} 个${strong.length ? ' → ' + strong.map((r) => `${r.name}(${fmt(r.ic, 2)}, ICIR ${fmt(r.icir, 2)})`).join(', ') : ''}`)
  console.log(`弱信号（0.02≤|IC|<0.05）：${mid.length} 个；共评估 ${rows.length}/${defs.length} 个因子`)
}
