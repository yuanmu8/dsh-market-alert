// ETF 轮动因子横截面测试：板块 ETF 池（24 只），日K 600 根，
// 每个因子按「截面 Spearman IC」评估：每个交易日横截面对 93 个因子排名，
// 与未来 5/10/20 日收益的截面秩相关，取均值 —— 轮动选哪个因子看这个表。
import { MarketDataProvider } from './lib/datasource.js'
import { ETF_ROSTER } from './lib/etf.js'
import { builtinFactorDefs, evaluateExpression } from './lib/factors.js'

const HORIZONS = [5, 10, 20]
const provider = new MarketDataProvider()
const defs = builtinFactorDefs()

// 1) 拉数据
const data = new Map() // sym -> {dates[], close[], high[], low[], volume[]}
for (const etf of ETF_ROSTER) {
  try {
    const bars = await provider.bars(etf.symbol, '1d', 600, { keepForming: false })
    if (bars.length < 300) { console.log(`[skip] ${etf.symbol} ${etf.name}: ${bars.length} bars`); continue }
    data.set(etf.symbol, { name: etf.name, bars })
  } catch (e) {
    console.log(`[skip] ${etf.symbol} ${etf.name}: ${e.message ?? e}`)
  }
}
const syms = [...data.keys()]
console.log(`ETF 池：${syms.length}/${ETF_ROSTER.length} 只`)

// 2) 日期交集
const dateSets = syms.map((s) => data.get(s).bars.map((b) => b.t))
const dates = dateSets.reduce((a, b) => a.filter((x) => new Set(b).has(x)))
console.log(`共同交易日：${dates.length}`)

// 3) 因子值矩阵（因子 × etf × dateIdx）
const dateIdx = new Map(dates.map((d, i) => [d, i]))
const factorValues = new Map() // fname -> Float64Array[syms.length * dates.length]
const closeMtx = syms.map((s) => {
  const bars = data.get(s).bars
  const m = new Float64Array(dates.length)
  for (let i = 0; i < dates.length; i += 1) {
    const b = bars.find((x) => x.t === dates[i])
    m[i] = b.c
  }
  return m
})
let evaluated = 0
for (const def of defs) {
  const mtx = new Float64Array(syms.length * dates.length).fill(NaN)
  let ok = 0
  for (let si = 0; si < syms.length; si += 1) {
    let series
    try { series = evaluateExpression(def.expression, data.get(syms[si]).bars) } catch { break }
    if (!Array.isArray(series)) break
    const bars = data.get(syms[si]).bars
    const bidx = new Map(bars.map((b, i) => [b.t, i]))
    let valid = 0
    for (let di = 0; di < dates.length; di += 1) {
      const bi = bidx.get(dates[di])
      const v = bi === undefined ? NaN : series[bi]
      mtx[si * dates.length + di] = v
      if (Number.isFinite(v)) valid += 1
    }
    if (valid > dates.length * 0.6) ok += 1
  }
  if (ok >= syms.length * 0.6) { factorValues.set(def.name, mtx); evaluated += 1 }
}
console.log(`可用因子：${evaluated}/${defs.length}`)

// 4) 截面 Spearman IC
function spearman(x, y) {
  const n = x.length
  if (n < 4) return NaN
  const rank = (arr) => {
    const idx = arr.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0])
    const r = new Array(n).fill(0)
    for (let i = 0; i < n; i += 1) r[idx[i][1]] = i + 1
    return r
  }
  const rx = rank(x)
  const ry = rank(y)
  const mx = rx.reduce((a, b) => a + b, 0) / n
  const my = ry.reduce((a, b) => a + b, 0) / n
  let sab = 0; let sa = 0; let sb = 0
  for (let i = 0; i < n; i += 1) {
    sab += (rx[i] - mx) * (ry[i] - my); sa += (rx[i] - mx) ** 2; sb += (ry[i] - my) ** 2
  }
  const den = Math.sqrt(sa * sb)
  return den === 0 ? NaN : sab / den
}

const results = []
for (const [fname, mtx] of factorValues) {
  for (const h of HORIZONS) {
    const ics = []
    for (let di = 0; di + h < dates.length; di += 1) {
      const fv = []
      const fr = []
      for (let si = 0; si < syms.length; si += 1) {
        const v = mtx[si * dates.length + di]
        const ret = (closeMtx[si][di + h] / closeMtx[si][di] - 1) * 1e4
        if (Number.isFinite(v) && Number.isFinite(ret)) { fv.push(v); fr.push(ret) }
      }
      const ic = spearman(fv, fr)
      if (Number.isFinite(ic)) ics.push(ic)
    }
    if (ics.length < 100) continue
    const mean = ics.reduce((a, b) => a + b, 0) / ics.length
    const sd = Math.sqrt(ics.reduce((s, v) => s + (v - mean) ** 2, 0) / (ics.length - 1))
    const icir = sd > 0 ? mean / sd * Math.sqrt(252 / h) : NaN // 年化 ICIR 便于跨 horizon 比较
    results.push({ fname, h, mean, icir, n: ics.length })
  }
}
const fmt = (x, d = 3) => (Number.isFinite(x) ? (x > 0 ? '+' : '') + x.toFixed(d) : '—')
for (const h of HORIZONS) {
  const rs = results.filter((r) => r.h === h).sort((a, b) => Math.abs(b.mean) - Math.abs(a.mean))
  console.log(`\n== 前瞻 ${h} 日 ==  Top 12（|截面IC| 排序）`)
  for (const r of rs.slice(0, 12)) {
    console.log(`${r.fname.padEnd(16)} IC ${fmt(r.mean)}  年化ICIR ${fmt(r.icir, 2)}  n=${r.n}`)
  }
}
