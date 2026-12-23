// 因子有效性实测：用插件自带的数据源拉真实 K 线 → 81 个内置因子逐个算
// 因子值序列 → computeEffectiveness（IC/ICIR/胜率/IC趋势）→ 汇总排名。
import { MarketDataProvider } from './lib/datasource.js'
import { builtinFactorDefs, evaluateExpression, computeEffectiveness, ADAPTIVE_HORIZON } from './lib/factors.js'

const SYMBOLS = process.argv[2]?.split(',') ?? ['SH000001', 'SZ000001', 'SH600519', 'SZ300750']
const PERIODS = process.argv[3]?.split(',') ?? ['1d', '60m']

const provider = new MarketDataProvider()
const defs = builtinFactorDefs()
console.log(`内置因子数: ${defs.length}`)
console.log(`标的: ${SYMBOLS.join(' ')}；周期: ${PERIODS.join(' ')}`)

const results = [] // {symbol, period, name, cat, ic, icir, winRate, ok}
for (const sym of SYMBOLS) {
  for (const period of PERIODS) {
    let bars
    try {
      bars = await provider.bars(sym, period, 300, { keepForming: false })
    } catch (e) {
      console.log(`!! ${sym} ${period} 拉取失败: ${e.message}`)
      continue
    }
    if (!Array.isArray(bars) || bars.length < 150) {
      console.log(`!! ${sym} ${period} bar 不足: ${bars?.length}`)
      continue
    }
    const horizon = ADAPTIVE_HORIZON[period] ?? 5
    const close = bars.map((b) => b.c)
    let evaluated = 0
    for (const f of defs) {
      let series
      try {
        series = evaluateExpression(f.expression, bars)
      } catch { continue }
      if (!Array.isArray(series)) continue
      const vals = series.filter((v) => Number.isFinite(v))
      if (vals.length < 60) continue
      evaluated += 1
      try {
        const eff = computeEffectiveness(series, close, horizon)
        if (!eff || !Number.isFinite(eff.ic)) continue
        results.push({ symbol: sym, period, name: f.name, cat: f.category, ic: eff.ic, icir: eff.icir, winRate: eff.winRate })
      } catch { /* skip */ }
    }
    console.log(`-- ${sym} ${period}: ${bars.length} 根 bar，成功评估 ${evaluated}/${defs.length} 个因子`)
  }
}

// 汇总：每因子跨标的取均值
const byName = new Map()
for (const r of results) {
  if (!byName.has(r.name)) byName.set(r.name, [])
  byName.get(r.name).push(r)
}
const ranked = [...byName.entries()].map(([name, list]) => {
  const n = list.length
  const ic = list.reduce((s, x) => s + x.ic, 0) / n
  const icir = list.reduce((s, x) => s + (x.icir ?? 0), 0) / n
  const wr = list.reduce((s, x) => s + (x.winRate ?? 0), 0) / n
  return { name, n, ic, icir, winRate: wr }
}).sort((a, b) => Math.abs(b.ic) - Math.abs(a.ic))

const fin = (x, d = 4) => (Number.isFinite(x) ? x.toFixed(d) : '—')
console.log(`\n=== |IC| 前 15（跨 ${[...new Set(results.map(r => r.symbol + r.period))].length} 个 标的×周期 均值） ===`)
console.log('因子          |IC|   IC      ICIR    IC>0胜率  样本')
for (const r of ranked.slice(0, 15)) {
  console.log(`${r.name.padEnd(14)} ${Math.abs(r.ic).toFixed(4)} ${fin(r.ic)}  ${fin(r.icir, 3)}  ${fin(r.winRate, 1)}%   ${r.n}`)
}
console.log(`\n=== |IC| 后 10 ===`)
for (const r of ranked.slice(-10)) {
  console.log(`${r.name.padEnd(14)} ${Math.abs(r.ic).toFixed(4)} ${fin(r.ic)}  ${fin(r.icir, 3)}  ${fin(r.winRate, 1)}%   ${r.n}`)
}
const strong = ranked.filter((r) => Math.abs(r.ic) >= 0.05 && r.n >= Math.max(2, results.length / ranked.length * 0.6))
const mid = ranked.filter((r) => Math.abs(r.ic) >= 0.02 && Math.abs(r.ic) < 0.05)
console.log(`\n=== 结论 ===`)
console.log(`共评估 ${ranked.length} 个因子；|IC|≥0.05（强）: ${strong.length} 个；0.02≤|IC|<0.05（弱）: ${mid.length} 个；其余 ${ranked.length - strong.length - mid.length} 个≈噪音`)
console.log('强因子:', strong.map((r) => `${r.name}(${r.ic > 0 ? '+' : ''}${r.ic.toFixed(3)})`).join(', '))
