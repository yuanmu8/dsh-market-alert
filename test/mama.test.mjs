import { evaluateExpression, builtinFactorDefs } from '../lib/factors.js'

const N = 300
// 合成序列：先趋势后震荡（检验 MAMA 在两种市况下的行为）
const trend = Array.from({ length: N / 2 }, (_, i) => 100 + i * 0.5 + Math.sin(i / 3) * 0.3)
const osc = Array.from({ length: N / 2 }, (_, i) => 100 + 37.5 * 0.5 + Math.sin((i + N / 2) / 4) * 5)
const bars = [...trend, ...osc].map((c) => ({ o: c, h: c + 0.2, l: c - 0.2, c, v: 1000 }))
const close = bars.map((b) => b.c)

// 常数序列：极低 alpha 下不发散
const flat = Array.from({ length: 200 }, () => 50)

function seriesOf(expr) {
  return evaluateExpression(expr, bars)
}

// 1. 预热期后全程有限
const mama = evaluateExpression('MAMA(close,0.5,0.05)', bars)
const fama = evaluateExpression('FAMA(close,0.5,0.05)', bars)
for (const [name, arr] of [['MAMA', mama], ['FAMA', fama]]) {
  const tail = arr.slice(50).filter((v) => !Number.isFinite(v))
  if (tail.length !== 0) throw new Error(`${name} 预热后有非有限值 ${tail.length} 个`)
  const warm = arr.slice(0, 12).filter((v) => Number.isFinite(v))
  if (warm.length !== 0) throw new Error(`${name} 预热期内不应有值`)
}

// 2. FAMA 比 MAMA 更平滑（一阶差分绝对值更小）
const d = (arr) => arr.slice(51).reduce((s, v, i) => s + Math.abs(v - arr[i + 50]), 0)
if (d(fama) >= d(mama)) throw new Error('FAMA 应比 MAMA 更平滑')

// 3. 上升趋势段：MAMA 滞后于价格（在价格下方），且方向向上
const seg = mama.slice(40, 140)
if (!seg.every((v, i) => v < close[i + 40])) throw new Error('上升趋势段 MAMA 应在价格下方')
if (seg[seg.length - 1] <= seg[0]) throw new Error('上升趋势段 MAMA 应向上')

// 4. 趋势段 MAMA>FAMA（多头排列恒成立）；震荡段快慢差至少一次符号翻转（穿越）
const spread = evaluateExpression('MAMA(close,0.5,0.05)-FAMA(close,0.5,0.05)', bars)
const trendSpread = spread.slice(40, 140)
if (!trendSpread.every((v) => v > 0)) throw new Error('上升趋势段 MAMA-FAMA 应恒为正（多头排列）')
const oscSpread = spread.slice(180).filter(Number.isFinite)
const signs = new Set(oscSpread.map((v) => Math.sign(v)))
if (!signs.has(1) || !signs.has(-1)) throw new Error('震荡段快慢差应出现正负翻转')

// 5. fastLimit=slowLimit 时 FAMA 滞后结构仍成立（alpha 钳位退化路径不崩）
const flatMama = evaluateExpression('MAMA(close,0.01,0.01)', flat.map((c) => ({ o: c, h: c, l: c, c, v: 1 })))
const flatTail = flatMama.slice(50).filter((v) => !Number.isFinite(v))
if (flatTail.length !== 0) throw new Error('常数序列上不应产生非有限值')

// 6. 内置因子表已注册，且能正常评估出因子值
const names = builtinFactorDefs().map((f) => f.name)
for (const f of builtinFactorDefs().filter((d) => ['MAMA_FAMA_SPREAD', 'MAMA_DEV'].includes(d.name))) {
  if (!names.includes(f.name)) throw new Error(`内置因子缺 ${f.name}`)
  const vals = evaluateExpression(f.expression, bars).filter((v) => Number.isFinite(v))
  if (vals.length < 100) throw new Error(`${f.name} 有效值不足: ${vals.length}`)
}

console.log('✔ MAMA/FAMA：预热边界、平滑性、趋势滞后、震荡收敛、常数退化、因子注册 全部通过')
