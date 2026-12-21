/**
 * dsh-market-alert — 因子库引擎（借鉴 Hyper-Alpha-Arena factor 系统）。
 *
 * 三部分：
 * 1. FUNCS   — 69 个沙箱函数的 JS 实现（输入输出均为数值数组，NaN 表示无效）
 * 2. compile — 表达式白名单编译：标识符只允许 K 线字段与已注册函数，
 *              二元运算经广播辅助函数逐元素执行（JS 数组原生不支持算术），
 *              禁止赋值/分号/花括号等，编译为纯表达式 Function
 * 3. BUILTIN — 内置因子库（17 个注册表因子改写为表达式 + 64 个表达式因子，
 *              抄自 Hyper-Alpha-Arena migrations/insert_builtin_expression_factors.py）
 */

// ── 数组工具 ─────────────────────────────────────────────

const nan = (n) => new Array(n).fill(NaN)

function asSeries(x, n) {
  if (Array.isArray(x)) return x
  const out = new Array(n).fill(x)
  return out
}

/** 滚动窗口：out[i] = fn(x[i-n+1..i])，窗口未满为 NaN */
function rolling(x, n, fn) {
  const out = new Array(x.length).fill(NaN)
  const w = n | 0
  if (!(w >= 1)) return out
  for (let i = w - 1; i < x.length; i += 1) out[i] = fn(x, i - w + 1, i)
  return out
}

function shift(x, k = 1) {
  const out = nan(x.length)
  for (let i = 0; i < x.length; i += 1) {
    const j = i - k
    if (j >= 0) out[i] = x[j]
  }
  return out
}

const mean = (x, a = 0, b = x.length - 1) => {
  let s = 0
  let c = 0
  for (let i = a; i <= b; i += 1) { const v = x[i]; if (Number.isFinite(v)) { s += v; c += 1 } }
  return c ? s / c : NaN
}
const stdevOf = (x, a = 0, b = x.length - 1, m = mean(x, a, b)) => {
  let s = 0
  let c = 0
  for (let i = a; i <= b; i += 1) { const v = x[i]; if (Number.isFinite(v)) { s += (v - m) ** 2; c += 1 } }
  return c > 1 ? Math.sqrt(s / (c - 1)) : NaN
}

function rollingCorr(a, b, n) {
  return rolling(a, n, (x, lo, hi) => {
    const ma = mean(a, lo, hi)
    const mb = mean(b, lo, hi)
    let sab = 0; let sa2 = 0; let sb2 = 0; let c = 0
    for (let i = lo; i <= hi; i += 1) {
      const va = a[i]; const vb = b[i]
      if (Number.isFinite(va) && Number.isFinite(vb)) {
        sab += (va - ma) * (vb - mb); sa2 += (va - ma) ** 2; sb2 += (vb - mb) ** 2; c += 1
      }
    }
    if (c < 2) return NaN
    const den = Math.sqrt(sa2 * sb2)
    return den === 0 ? NaN : sab / den
  })
}

function rollingCov(a, b, n) {
  return rolling(a, n, (x, lo, hi) => {
    const ma = mean(a, lo, hi)
    const mb = mean(b, lo, hi)
    let s = 0; let c = 0
    for (let i = lo; i <= hi; i += 1) {
      const va = a[i]; const vb = b[i]
      if (Number.isFinite(va) && Number.isFinite(vb)) { s += (va - ma) * (vb - mb); c += 1 }
    }
    return c > 1 ? s / (c - 1) : NaN
  })
}

// ── 指标实现 ─────────────────────────────────────────────

function smaArr(x, n) { return rolling(x, n, (_, lo, hi) => mean(x, lo, hi)) }

function emaArr(x, n) {
  const out = nan(x.length)
  const k = 2 / (n + 1)
  let prev = NaN
  for (let i = 0; i < x.length; i += 1) {
    const v = x[i]
    if (!Number.isFinite(v)) continue
    prev = Number.isFinite(prev) ? v * k + prev * (1 - k) : v
    out[i] = prev
  }
  return out
}

function wmaArr(x, n) {
  let wsum = 0
  for (let i = 1; i <= n; i += 1) wsum += i
  return rolling(x, n, (xx, lo, hi) => {
    let s = 0
    for (let i = lo; i <= hi; i += 1) s += xx[i] * (i - lo + 1)
    return s / wsum
  })
}

function demaArr(x, n) {
  const e1 = emaArr(x, n)
  const e2 = emaArr(e1, n)
  return x.map((_, i) => 2 * e1[i] - e2[i])
}

function temaArr(x, n) {
  const e1 = emaArr(x, n)
  const e2 = emaArr(e1, n)
  const e3 = emaArr(e2, n)
  return x.map((_, i) => 3 * e1[i] - 3 * e2[i] + e3[i])
}

function hmaArr(x, n) {
  const half = wmaArr(x, Math.max(1, Math.round(n / 2)))
  const full = wmaArr(x, n)
  const diff = half.map((v, i) => 2 * v - full[i])
  return wmaArr(diff, Math.max(1, Math.round(Math.sqrt(n))))
}

function kamaArr(x, n) {
  const out = nan(x.length)
  let prev = NaN
  for (let i = 0; i < x.length; i += 1) {
    if (i < n) { if (Number.isFinite(x[i])) prev = i === n - 1 ? mean(x, 0, i) : prev; continue }
    const change = Math.abs(x[i] - x[i - n])
    let vol = 0
    for (let j = i - n + 1; j <= i; j += 1) vol += Math.abs(x[j] - x[j - 1])
    const er = vol === 0 ? 0 : change / vol
    const sc = (er * (2 / 3 - 2 / (n + 1)) + 2 / (n + 1)) ** 2
    prev = Number.isFinite(prev) ? prev + sc * (x[i] - prev) : x[i]
    out[i] = prev
  }
  return out
}

/**
 * Ehlers MAMA/FAMA（简化实现）：希尔伯特变换估计主导周期 → 相位变化率 →
 * 自适应 alpha 指数平滑。趋势市 alpha 趋近 fastLimit（跟得紧），震荡市趋近
 * slowLimit（自然滤噪）。无 ta-lib 的动态相位校正项，作筛选因子足够、不用于定价。
 * 返回 { mama, fama } 两条序列；预热期（约前 32 根）为 NaN。
 */
function mamaArr(x, fast = 0.5, slow = 0.05) {
  const n = x.length
  const mama = nan(n), fama = nan(n)
  const smooth = nan(n), detrender = nan(n), i1 = nan(n), q1 = nan(n), i2 = nan(n), q2 = nan(n)
  const phase = nan(n)
  let re = 0, im = 0, period = 0, smoothPeriod = 0
  let pm = NaN, pf = NaN
  for (let i = 0; i < n; i += 1) {
    if (!Number.isFinite(x[i])) continue
    smooth[i] = i >= 3 ? (4 * x[i] + 3 * x[i - 1] + 2 * x[i - 2] + x[i - 3]) / 10 : x[i]
  }
  const quad = (arr, i) => (0.0962 * arr[i] + 0.5769 * arr[i - 2] - 0.5769 * arr[i - 4] - 0.0962 * arr[i - 6])
  for (let i = 0; i < n; i += 1) {
    if (!Number.isFinite(smooth[i]) || i < 6 || !Number.isFinite(smooth[i - 6])) continue
    detrender[i] = quad(smooth, i)
    if (i < 12 || !Number.isFinite(detrender[i - 6])) continue
    i1[i] = detrender[i - 3]
    q1[i] = quad(detrender, i)
    i2[i] = 0.2 * (i1[i] - q1[i - 1]) + 0.8 * (Number.isFinite(i2[i - 1]) ? i2[i - 1] : i1[i] - q1[i - 1])
    q2[i] = 0.2 * (q1[i] + i1[i - 1]) + 0.8 * (Number.isFinite(q2[i - 1]) ? q2[i - 1] : q1[i] + i1[i - 1])
    const pi = Number.isFinite(i2[i - 1]) ? i2[i - 1] : i2[i]
    const pq = Number.isFinite(q2[i - 1]) ? q2[i - 1] : q2[i]
    re = 0.2 * (i2[i] * pi + q2[i] * pq) + 0.8 * re
    im = 0.2 * (i2[i] * pq - q2[i] * pi) + 0.8 * im
    let dp = 0
    if (Number.isFinite(phase[i - 1]) && pi !== 0) {
      phase[i] = Math.atan(q2[i] / pi) * (180 / Math.PI)
      dp = phase[i - 1] - phase[i]
      if (dp < 1) dp = 1
    } else {
      phase[i] = Number.isFinite(phase[i - 1]) ? phase[i - 1] : 0
    }
    if (dp > 0) {
      const p1 = dp > 0 ? 360 / dp : 0
      period = Number.isFinite(p1) ? 0.2 * Math.min(50, Math.max(6, p1)) + 0.8 * period : period
      smoothPeriod = 0.1 * period + 0.9 * smoothPeriod
    }
    const alpha = Math.min(fast, Math.max(slow, fast / dp))
    pm = Number.isFinite(pm) ? alpha * x[i] + (1 - alpha) * pm : x[i]
    pf = Number.isFinite(pf) ? 0.5 * alpha * pm + (1 - 0.5 * alpha) * pf : pm
    mama[i] = pm
    fama[i] = pf
  }
  return { mama, fama }
}

function rsiArr(x, n) {
  const out = nan(x.length)
  let ag = 0; let al = 0
  for (let i = 1; i < x.length; i += 1) {
    const ch = x[i] - x[i - 1]
    const up = Math.max(ch, 0)
    const dn = Math.max(-ch, 0)
    if (i <= n) {
      ag += up / n; al += dn / n
      if (i === n) out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al)
    } else {
      ag = (ag * (n - 1) + up) / n
      al = (al * (n - 1) + dn) / n
      out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al)
    }
  }
  return out
}

function rocArr(x, n) { return x.map((v, i) => (i >= n && x[i - n] !== 0 ? ((v - x[i - n]) / x[i - n]) * 100 : NaN)) }

function trueRangeArr(h, l, c) {
  return h.map((hv, i) => {
    if (i === 0) return hv - l[i]
    const pc = c[i - 1]
    return Math.max(hv - l[i], Math.abs(hv - pc), Math.abs(l[i] - pc))
  })
}

function atrArr(h, l, c, n) {
  const tr = trueRangeArr(h, l, c)
  const out = nan(tr.length)
  let prev = NaN
  for (let i = 0; i < tr.length; i += 1) {
    if (i < n) { if (i === n - 1) { prev = mean(tr, 0, i); out[i] = prev } continue }
    prev = (prev * (n - 1) + tr[i]) / n
    out[i] = prev
  }
  return out
}

function macdCols(x, fast, slow, signal) {
  const ef = emaArr(x, fast)
  const es = emaArr(x, slow)
  const dif = x.map((_, i) => ef[i] - es[i])
  const dea = emaArr(dif.map((v) => (Number.isFinite(v) ? v : 0)), signal)
  const hist = dif.map((v, i) => v - dea[i])
  return [dif, dea, hist]
}

function stochCols(h, l, c, n) {
  const k = rolling(c, n, (_, lo, hi) => {
    let hh = -Infinity; let ll = Infinity
    for (let i = lo; i <= hi; i += 1) { if (h[i] > hh) hh = h[i]; if (l[i] < ll) ll = l[i] }
    return hh === ll ? 50 : ((c[hi] - ll) / (hh - ll)) * 100
  })
  const d = smaArr(k, 3)
  return [k, d]
}

function cciArr(h, l, c, n) {
  const tp = c.map((v, i) => (h[i] + l[i] + v) / 3)
  return rolling(tp, n, (_, lo, hi) => {
    const m = mean(tp, lo, hi)
    let s = 0
    for (let i = lo; i <= hi; i += 1) s += Math.abs(tp[i] - m)
    const md = s / n
    return md === 0 ? 0 : (tp[hi] - m) / (0.015 * md)
  })
}

function willrArr(h, l, c, n) {
  return rolling(c, n, (_, lo, hi) => {
    let hh = -Infinity; let ll = Infinity
    for (let i = lo; i <= hi; i += 1) { if (h[i] > hh) hh = h[i]; if (l[i] < ll) ll = l[i] }
    return hh === ll ? -50 : ((hh - c[hi]) / (hh - ll)) * -100
  })
}

function ppoArr(x, fast, slow) {
  const ef = emaArr(x, fast)
  const es = emaArr(x, slow)
  return x.map((_, i) => (es[i] === 0 ? NaN : ((ef[i] - es[i]) / es[i]) * 100))
}

function trixArr(x, n) {
  const e1 = emaArr(x, n)
  const e2 = emaArr(e1, n)
  const e3 = emaArr(e2, n)
  return rocArr(e3, 1)
}

function adxCols(h, l, c, n) {
  const len = c.length
  const plusDM = nan(len)
  const minusDM = nan(len)
  for (let i = 1; i < len; i += 1) {
    const up = h[i] - h[i - 1]
    const dn = l[i - 1] - l[i]
    plusDM[i] = up > dn && up > 0 ? up : 0
    minusDM[i] = dn > up && dn > 0 ? dn : 0
  }
  const tr = trueRangeArr(h, l, c)
  const smooth = (arr) => {
    const out = nan(len)
    let prev = NaN
    for (let i = 1; i < len; i += 1) {
      if (i <= n) {
        prev = Number.isFinite(prev) ? prev + arr[i] : (i === n ? arr.slice(1, n + 1).reduce((s2, v) => s2 + v, 0) : NaN)
        if (i === n) out[i] = prev
      } else {
        prev = prev - prev / n + arr[i]
        out[i] = prev
      }
    }
    return out
  }
  const sTR = smooth(tr); const sP = smooth(plusDM); const sM = smooth(minusDM)
  const pdi = nan(len); const mdi = nan(len); const dx = nan(len)
  for (let i = 0; i < len; i += 1) {
    if (sTR[i] > 0) {
      pdi[i] = (sP[i] / sTR[i]) * 100
      mdi[i] = (sM[i] / sTR[i]) * 100
      const sum = pdi[i] + mdi[i]
      dx[i] = sum === 0 ? 0 : (Math.abs(pdi[i] - mdi[i]) / sum) * 100
    }
  }
  const adx = nan(len)
  let prevAdx = NaN
  let started = false
  for (let i = 2 * n - 1; i < len; i += 1) {
    if (!started) {
      if (Number.isFinite(dx[i])) {
        let s = 0; let cn = 0
        for (let j = i - n + 1; j <= i; j += 1) { if (Number.isFinite(dx[j])) { s += dx[j]; cn += 1 } }
        if (cn === n) { prevAdx = s / n; adx[i] = prevAdx; started = true }
      }
      continue
    }
    prevAdx = (prevAdx * (n - 1) + dx[i]) / n
    adx[i] = prevAdx
  }
  return [adx, pdi, mdi]
}

function aroonCols(h, l, n) {
  const up = rolling(h, n + 1, (x, lo, hi) => {
    let mi = lo
    for (let i = lo; i <= hi; i += 1) if (x[i] >= x[mi]) mi = i
    return ((hi - mi) / n) * 100
  })
  const dn = rolling(l, n + 1, (x, lo, hi) => {
    let mi = lo
    for (let i = lo; i <= hi; i += 1) if (x[i] <= x[mi]) mi = i
    return ((hi - mi) / n) * 100
  })
  return [up, dn]
}

function obvArr(c, v) {
  const out = nan(c.length)
  let acc = 0
  out[0] = 0
  for (let i = 1; i < c.length; i += 1) {
    if (c[i] > c[i - 1]) acc += v[i]
    else if (c[i] < c[i - 1]) acc -= v[i]
    out[i] = acc
  }
  return out
}

function vwapArr(h, l, c, v) {
  const out = nan(c.length)
  let pv = 0; let vv = 0
  for (let i = 0; i < c.length; i += 1) {
    const tp = (h[i] + l[i] + c[i]) / 3
    pv += tp * v[i]; vv += v[i]
    out[i] = vv === 0 ? NaN : pv / vv
  }
  return out
}

function adArr(h, l, c, v) {
  const out = nan(c.length)
  let acc = 0
  for (let i = 0; i < c.length; i += 1) {
    const range = h[i] - l[i]
    const mfm = range === 0 ? 0 : ((c[i] - l[i]) - (h[i] - c[i])) / range
    acc += mfm * v[i]
    out[i] = acc
  }
  return out
}

function cmfArr(h, l, c, v, n) {
  return rolling(c, n, (_, lo, hi) => {
    let mfv = 0; let vv = 0
    for (let i = lo; i <= hi; i += 1) {
      const range = h[i] - l[i]
      const mfm = range === 0 ? 0 : ((c[i] - l[i]) - (h[i] - c[i])) / range
      mfv += mfm * v[i]; vv += v[i]
    }
    return vv === 0 ? NaN : mfv / vv
  })
}

function mfiArr(h, l, c, v, n) {
  const out = nan(c.length)
  for (let i = n; i < c.length; i += 1) {
    let pos = 0; let neg = 0
    for (let j = i - n + 1; j <= i; j += 1) {
      const tp = (h[j] + l[j] + c[j]) / 3
      const ptp = (h[j - 1] + l[j - 1] + c[j - 1]) / 3
      const flow = tp * v[j]
      if (tp > ptp) pos += flow
      else if (tp < ptp) neg += flow
    }
    out[i] = neg === 0 ? 100 : 100 - 100 / (1 + pos / neg)
  }
  return out
}

function rankArr(x) {
  const idx = x.map((v, i) => ({ v, i })).filter((p) => Number.isFinite(p.v)).sort((p, q) => p.v - q.v)
  const out = nan(x.length)
  let i = 0
  while (i < idx.length) {
    let j = i
    while (j + 1 < idx.length && idx[j + 1].v === idx[i].v) j += 1
    const pct = ((i + j) / 2 + 1) / idx.length
    for (let t = i; t <= j; t += 1) out[idx[t].i] = pct
    i = j + 1
  }
  return out
}

function zscoreArr(x) {
  const m = mean(x)
  const s = stdevOf(x, 0, x.length - 1, m)
  return x.map((v) => (v - m) / (s + 1e-10))
}

function normalizeArr(x, n) {
  return rolling(x, n, (xx, lo, hi) => {
    const m = mean(xx, lo, hi)
    const s = stdevOf(xx, lo, hi, m)
    return (xx[hi] - m) / (s + 1e-10)
  })
}

function tsSkewArr(x, n) {
  return rolling(x, n, (xx, lo, hi) => {
    const m = mean(xx, lo, hi)
    const s = stdevOf(xx, lo, hi, m)
    if (!Number.isFinite(s) || s === 0) return NaN
    let acc = 0; let c = 0
    for (let i = lo; i <= hi; i += 1) { if (Number.isFinite(xx[i])) { acc += ((xx[i] - m) / s) ** 3; c += 1 } }
    return c ? acc / c : NaN
  })
}

function tsKurtArr(x, n) {
  return rolling(x, n, (xx, lo, hi) => {
    const m = mean(xx, lo, hi)
    const s = stdevOf(xx, lo, hi, m)
    if (!Number.isFinite(s) || s === 0) return NaN
    let acc = 0; let c = 0
    for (let i = lo; i <= hi; i += 1) { if (Number.isFinite(xx[i])) { acc += ((xx[i] - m) / s) ** 4; c += 1 } }
    return c ? acc / c : NaN
  })
}

function decaylinearArr(x, n) {
  const w = Array.from({ length: n }, (_, i) => i + 1)
  const wsum = w.reduce((s2, v) => s2 + v, 0)
  return rolling(x, n, (xx, lo, hi) => {
    let s = 0
    for (let i = lo; i <= hi; i += 1) s += xx[i] * w[i - lo]
    return s / wsum
  })
}

// ── 函数注册表（含元数据，借鉴 FUNCTION_REGISTRY） ────────

const REG = []
const reg = (name, cat, sig, desc, example) => { REG.push({ name, cat, sig, desc, example }) }

reg('SMA', 'moving_average', 'SMA(series, period)', '简单移动平均', 'SMA(close, 20)')
reg('EMA', 'moving_average', 'EMA(series, period)', '指数移动平均', 'EMA(close, 12)')
reg('WMA', 'moving_average', 'WMA(series, period)', '加权移动平均', 'WMA(close, 20)')
reg('DEMA', 'moving_average', 'DEMA(series, period)', '双重指数移动平均', 'DEMA(close, 20)')
reg('TEMA', 'moving_average', 'TEMA(series, period)', '三重指数移动平均', 'TEMA(close, 20)')
reg('HMA', 'moving_average', 'HMA(series, period)', 'Hull移动平均(低延迟)', 'HMA(close, 20)')
reg('KAMA', 'moving_average', 'KAMA(series, period)', '考夫曼自适应移动平均', 'KAMA(close, 20)')
reg('MAMA', 'moving_average', 'MAMA(series, fastLimit, slowLimit)', 'MESA自适应均线(快线)，Ehlers希尔伯特变换', 'MAMA(close, 0.5, 0.05)')
reg('FAMA', 'moving_average', 'FAMA(series, fastLimit, slowLimit)', 'MESA自适应均线(慢线)', 'FAMA(close, 0.5, 0.05)')
reg('RSI', 'momentum', 'RSI(series, period)', '相对强弱指数 (0-100)', 'RSI(close, 14)')
reg('ROC', 'momentum', 'ROC(series, period)', '变化率 (%)', 'ROC(close, 10)')
reg('MOM', 'momentum', 'MOM(series, period)', '动量(价差)', 'MOM(close, 10)')
reg('MACD', 'momentum', 'MACD(series, fast, slow, signal)', 'MACD线', 'MACD(close, 12, 26, 9)')
reg('MACD_SIGNAL', 'momentum', 'MACD_SIGNAL(series, fast, slow, signal)', 'MACD信号线', 'MACD_SIGNAL(close, 12, 26, 9)')
reg('MACD_HIST', 'momentum', 'MACD_HIST(series, fast, slow, signal)', 'MACD柱状图', 'MACD_HIST(close, 12, 26, 9)')
reg('STOCH_K', 'momentum', 'STOCH_K(high, low, close, period)', '随机指标%K', 'STOCH_K(high, low, close, 14)')
reg('STOCH_D', 'momentum', 'STOCH_D(high, low, close, period)', '随机指标%D', 'STOCH_D(high, low, close, 14)')
reg('CCI', 'momentum', 'CCI(high, low, close, period)', '顺势指标', 'CCI(high, low, close, 20)')
reg('WILLR', 'momentum', 'WILLR(high, low, close, period)', '威廉指标 (-100~0)', 'WILLR(high, low, close, 14)')
reg('PPO', 'momentum', 'PPO(series, fast, slow)', '百分比价格振荡器', 'PPO(close, 12, 26)')
reg('TRIX', 'momentum', 'TRIX(series, period)', '三重EMA变化率', 'TRIX(close, 15)')
reg('ADX', 'trend', 'ADX(high, low, close, period)', '平均趋向指数(趋势强度)', 'ADX(high, low, close, 14)')
reg('PLUS_DI', 'trend', 'PLUS_DI(high, low, close, period)', '正方向指标', 'PLUS_DI(high, low, close, 14)')
reg('MINUS_DI', 'trend', 'MINUS_DI(high, low, close, period)', '负方向指标', 'MINUS_DI(high, low, close, 14)')
reg('AROON_UP', 'trend', 'AROON_UP(high, low, period)', '阿隆上升线 (0-100)', 'AROON_UP(high, low, 25)')
reg('AROON_DOWN', 'trend', 'AROON_DOWN(high, low, period)', '阿隆下降线 (0-100)', 'AROON_DOWN(high, low, 25)')
reg('ATR', 'volatility', 'ATR(high, low, close, period)', '平均真实波幅', 'ATR(high, low, close, 14)')
reg('NATR', 'volatility', 'NATR(high, low, close, period)', '标准化ATR(收盘价百分比)', 'NATR(high, low, close, 14)')
reg('TRUE_RANGE', 'volatility', 'TRUE_RANGE(high, low, close)', '真实波幅(单根)', 'TRUE_RANGE(high, low, close)')
reg('STDDEV', 'volatility', 'STDDEV(series, period)', '滚动标准差', 'STDDEV(close, 20)')
reg('BBANDS_UPPER', 'volatility', 'BBANDS_UPPER(series, period)', '布林带上轨', 'BBANDS_UPPER(close, 20)')
reg('BBANDS_MID', 'volatility', 'BBANDS_MID(series, period)', '布林带中轨', 'BBANDS_MID(close, 20)')
reg('BBANDS_LOWER', 'volatility', 'BBANDS_LOWER(series, period)', '布林带下轨', 'BBANDS_LOWER(close, 20)')
reg('OBV', 'volume', 'OBV(close, volume)', '能量潮', 'OBV(close, volume)')
reg('VWAP', 'volume', 'VWAP(high, low, close, volume)', '成交量加权均价', 'VWAP(high, low, close, volume)')
reg('AD', 'volume', 'AD(high, low, close, volume)', '累积/派发线', 'AD(high, low, close, volume)')
reg('CMF', 'volume', 'CMF(high, low, close, volume, period)', '蔡金资金流', 'CMF(high, low, close, volume, 20)')
reg('MFI', 'volume', 'MFI(high, low, close, volume, period)', '资金流量指数 (0-100)', 'MFI(high, low, close, volume, 14)')
reg('DELAY', 'time_series', 'DELAY(series, period)', 'N根K线前的值', 'DELAY(close, 5)')
reg('DELTA', 'time_series', 'DELTA(series, period)', '与N根前的差值', 'DELTA(close, 5)')
reg('TS_SUM', 'time_series', 'TS_SUM(series, period)', 'N根滚动求和', 'TS_SUM(volume, 20)')
reg('TS_MEAN', 'time_series', 'TS_MEAN(series, period)', 'N根滚动均值', 'TS_MEAN(close, 20)')
reg('TS_STD', 'time_series', 'TS_STD(series, period)', '滚动标准差', 'TS_STD(close, 20)')
reg('TS_MAX', 'time_series', 'TS_MAX(series, period)', '滚动最大值', 'TS_MAX(high, 20)')
reg('TS_MIN', 'time_series', 'TS_MIN(series, period)', '滚动最小值', 'TS_MIN(low, 20)')
reg('TS_RANK', 'time_series', 'TS_RANK(series, period)', '滚动百分位排名 (0-1)', 'TS_RANK(close, 20)')
reg('TS_ARGMAX', 'time_series', 'TS_ARGMAX(series, period)', '距最高点的K线数', 'TS_ARGMAX(high, 20)')
reg('TS_ARGMIN', 'time_series', 'TS_ARGMIN(series, period)', '距最低点的K线数', 'TS_ARGMIN(low, 20)')
reg('TS_CORR', 'time_series', 'TS_CORR(a, b, period)', '滚动相关系数', 'TS_CORR(close, volume, 20)')
reg('TS_COV', 'time_series', 'TS_COV(a, b, period)', '滚动协方差', 'TS_COV(close, volume, 20)')
reg('TS_SKEW', 'time_series', 'TS_SKEW(series, period)', '滚动偏度', 'TS_SKEW(close, 20)')
reg('TS_KURT', 'time_series', 'TS_KURT(series, period)', '滚动峰度', 'TS_KURT(close, 20)')
reg('DECAYLINEAR', 'time_series', 'DECAYLINEAR(series, period)', '线性衰减加权平均', 'DECAYLINEAR(close, 10)')
reg('LOG_RETURN', 'time_series', 'LOG_RETURN(series, period)', '对数收益率', 'LOG_RETURN(close, 1)')
reg('TS_PCT_CHANGE', 'time_series', 'TS_PCT_CHANGE(series, period)', '百分比变化', 'TS_PCT_CHANGE(close, 1)')
reg('RANK', 'cross_section', 'RANK(series)', '全序列百分位排名 (0-1)', 'RANK(close)')
reg('ZSCORE', 'cross_section', 'ZSCORE(series)', 'Z分数标准化', 'ZSCORE(RSI(close, 14))')
reg('NORMALIZE', 'cross_section', 'NORMALIZE(series, period)', '滚动Z分数标准化', 'NORMALIZE(close, 20)')
reg('ABS', 'math', 'ABS(x)', '绝对值', 'ABS(DELTA(close, 5))')
reg('LOG', 'math', 'LOG(x)', '自然对数', 'LOG(volume)')
reg('SIGN', 'math', 'SIGN(x)', '符号函数', 'SIGN(ROC(close, 5))')
reg('SQRT', 'math', 'SQRT(x)', '平方根', 'SQRT(ATR(high,low,close,14))')
reg('EXP', 'math', 'EXP(x)', '指数函数 e^x', 'EXP(-RSI(close,14)/100)')
reg('POW', 'math', 'POW(x, n)', '幂运算 x^n', 'POW(ROC(close,10), 2)')
reg('MAX', 'math', 'MAX(a, b)', '逐元素取最大', 'MAX(SMA(close,10), SMA(close,20))')
reg('MIN', 'math', 'MIN(a, b)', '逐元素取最小', 'MIN(low, DELAY(low,1))')
reg('CLAMP', 'math', 'CLAMP(x, lo, hi)', '截断到范围', 'CLAMP(RSI(close,14), 30, 70)')
reg('IF', 'conditional', 'IF(cond, then_val, else_val)', '条件选择', 'IF(ROC(close,5) > 0, 1, -1)')
reg('AND', 'conditional', 'AND(a, b)', '逻辑与', 'AND(RSI(close,14) > 30, RSI(close,14) < 70)')
reg('OR', 'conditional', 'OR(a, b)', '逻辑或', 'OR(RSI(close,14) < 30, RSI(close,14) > 70)')
reg('NOT', 'conditional', 'NOT(x)', '逻辑非', 'NOT(ROC(close,5) > 0)')

const FUNC_NAMES = new Set(REG.map((f) => f.name))
const FIELD_NAMES = new Set(['open', 'high', 'low', 'close', 'volume'])

const CAT_ZH = {
  moving_average: '移动平均', momentum: '动量', trend: '趋势', volatility: '波动率', slope: '斜率',
  volume: '成交量', time_series: '时间序列算子', cross_section: '截面', math: '数学', conditional: '条件/逻辑',
}

const FUNCS = {
  SMA: (x, n = 20) => smaArr(asSeries(x, x?.length ?? 0), n),
  EMA: (x, n = 20) => emaArr(asSeries(x, x?.length ?? 0), n),
  WMA: (x, n = 20) => wmaArr(asSeries(x, x?.length ?? 0), n),
  DEMA: (x, n = 20) => demaArr(asSeries(x, x?.length ?? 0), n),
  TEMA: (x, n = 20) => temaArr(asSeries(x, x?.length ?? 0), n),
  HMA: (x, n = 20) => hmaArr(asSeries(x, x?.length ?? 0), n),
  KAMA: (x, n = 20) => kamaArr(asSeries(x, x?.length ?? 0), n),
  MAMA: (x, fast = 0.5, slow = 0.05) => mamaArr(asSeries(x, x?.length ?? 0), fast, slow).mama,
  FAMA: (x, fast = 0.5, slow = 0.05) => mamaArr(asSeries(x, x?.length ?? 0), fast, slow).fama,
  RSI: (x, n = 14) => rsiArr(asSeries(x, x?.length ?? 0), n),
  ROC: (x, n = 10) => rocArr(asSeries(x, x?.length ?? 0), n),
  MOM: (x, n = 10) => { const s = asSeries(x, x?.length ?? 0); return s.map((v, i) => (i >= n ? v - s[i - n] : NaN)) },
  MACD: (x, f = 12, s2 = 26, sg = 9) => macdCols(asSeries(x, x?.length ?? 0), f, s2, sg)[0],
  MACD_SIGNAL: (x, f = 12, s2 = 26, sg = 9) => macdCols(asSeries(x, x?.length ?? 0), f, s2, sg)[1],
  MACD_HIST: (x, f = 12, s2 = 26, sg = 9) => macdCols(asSeries(x, x?.length ?? 0), f, s2, sg)[2],
  STOCH_K: (h, l, c, n = 14) => stochCols(h, l, c, n)[0],
  STOCH_D: (h, l, c, n = 14) => stochCols(h, l, c, n)[1],
  CCI: (h, l, c, n = 20) => cciArr(h, l, c, n),
  WILLR: (h, l, c, n = 14) => willrArr(h, l, c, n),
  PPO: (x, f = 12, s2 = 26) => ppoArr(asSeries(x, x?.length ?? 0), f, s2),
  TRIX: (x, n = 15) => trixArr(asSeries(x, x?.length ?? 0), n),
  ADX: (h, l, c, n = 14) => adxCols(h, l, c, n)[0],
  PLUS_DI: (h, l, c, n = 14) => adxCols(h, l, c, n)[1],
  MINUS_DI: (h, l, c, n = 14) => adxCols(h, l, c, n)[2],
  AROON_UP: (h, l, n = 25) => aroonCols(h, l, n)[0],
  AROON_DOWN: (h, l, n = 25) => aroonCols(h, l, n)[1],
  ATR: (h, l, c, n = 14) => atrArr(h, l, c, n),
  NATR: (h, l, c, n = 14) => { const a = atrArr(h, l, c, n); return c.map((v, i) => (a[i] / v) * 100) },
  TRUE_RANGE: (h, l, c) => trueRangeArr(h, l, c),
  STDDEV: (x, n = 20) => rolling(asSeries(x, x?.length ?? 0), n, (xx, lo, hi) => stdevOf(xx, lo, hi)),
  BBANDS_UPPER: (x, n = 20) => { const s = asSeries(x, x?.length ?? 0); const m = smaArr(s, n); const sd = rolling(s, n, (xx, lo, hi) => stdevOf(xx, lo, hi)); return m.map((v, i) => v + 2 * sd[i]) },
  BBANDS_MID: (x, n = 20) => smaArr(asSeries(x, x?.length ?? 0), n),
  BBANDS_LOWER: (x, n = 20) => { const s = asSeries(x, x?.length ?? 0); const m = smaArr(s, n); const sd = rolling(s, n, (xx, lo, hi) => stdevOf(xx, lo, hi)); return m.map((v, i) => v - 2 * sd[i]) },
  OBV: (c, v) => obvArr(c, v),
  VWAP: (h, l, c, v) => vwapArr(h, l, c, v),
  AD: (h, l, c, v) => adArr(h, l, c, v),
  CMF: (h, l, c, v, n = 20) => cmfArr(h, l, c, v, n),
  MFI: (h, l, c, v, n = 14) => mfiArr(h, l, c, v, n),
  DELAY: (x, n = 1) => shift(asSeries(x, x?.length ?? 0), n),
  DELTA: (x, n = 1) => { const s = asSeries(x, x?.length ?? 0); return s.map((v, i) => (i >= n ? v - s[i - n] : NaN)) },
  TS_SUM: (x, n = 20) => rolling(asSeries(x, x?.length ?? 0), n, (xx, lo, hi) => { let s = 0; for (let i = lo; i <= hi; i += 1) s += xx[i]; return s }),
  TS_MEAN: (x, n = 20) => rolling(asSeries(x, x?.length ?? 0), n, (xx, lo, hi) => mean(xx, lo, hi)),
  TS_STD: (x, n = 20) => rolling(asSeries(x, x?.length ?? 0), n, (xx, lo, hi) => stdevOf(xx, lo, hi)),
  TS_MAX: (x, n = 20) => rolling(asSeries(x, x?.length ?? 0), n, (xx, lo, hi) => { let m = -Infinity; for (let i = lo; i <= hi; i += 1) if (xx[i] > m) m = xx[i]; return m }),
  TS_MIN: (x, n = 20) => rolling(asSeries(x, x?.length ?? 0), n, (xx, lo, hi) => { let m = Infinity; for (let i = lo; i <= hi; i += 1) if (xx[i] < m) m = xx[i]; return m }),
  TS_RANK: (x, n = 20) => rolling(asSeries(x, x?.length ?? 0), n, (xx, lo, hi) => {
    const v = xx[hi]; if (!Number.isFinite(v)) return NaN
    let below = 0; let c = 0
    for (let i = lo; i <= hi; i += 1) { if (Number.isFinite(xx[i])) { if (xx[i] < v) below += 1; c += 1 } }
    return c ? below / c : NaN
  }),
  TS_ARGMAX: (x, n = 20) => rolling(asSeries(x, x?.length ?? 0), n, (xx, lo, hi) => { let mi = lo; for (let i = lo; i <= hi; i += 1) if (xx[i] >= xx[mi]) mi = i; return hi - mi }),
  TS_ARGMIN: (x, n = 20) => rolling(asSeries(x, x?.length ?? 0), n, (xx, lo, hi) => { let mi = lo; for (let i = lo; i <= hi; i += 1) if (xx[i] <= xx[mi]) mi = i; return hi - mi }),
  TS_CORR: (a, b, n = 20) => rollingCorr(a, b, n),
  TS_COV: (a, b, n = 20) => rollingCov(a, b, n),
  TS_SKEW: (x, n = 20) => tsSkewArr(asSeries(x, x?.length ?? 0), n),
  TS_KURT: (x, n = 20) => tsKurtArr(asSeries(x, x?.length ?? 0), n),
  DECAYLINEAR: (x, n = 10) => decaylinearArr(asSeries(x, x?.length ?? 0), n),
  LOG_RETURN: (x, n = 1) => { const s = asSeries(x, x?.length ?? 0); return s.map((v, i) => (i >= n && v > 0 && s[i - n] > 0 ? Math.log(v / s[i - n]) : NaN)) },
  TS_PCT_CHANGE: (x, n = 1) => { const s = asSeries(x, x?.length ?? 0); return s.map((v, i) => (i >= n && s[i - n] !== 0 ? ((v - s[i - n]) / s[i - n]) * 100 : NaN)) },
  RANK: (x) => rankArr(asSeries(x, x?.length ?? 0)),
  ZSCORE: (x) => zscoreArr(asSeries(x, x?.length ?? 0)),
  NORMALIZE: (x, n = 20) => normalizeArr(asSeries(x, x?.length ?? 0), n),
  ABS: (x) => asSeries(x, x?.length ?? 0).map((v) => Math.abs(v)),
  LOG: (x) => asSeries(x, x?.length ?? 0).map((v) => (v > 0 ? Math.log(Math.max(v, 1e-10)) : NaN)),
  SIGN: (x) => asSeries(x, x?.length ?? 0).map((v) => Math.sign(v)),
  SQRT: (x) => asSeries(x, x?.length ?? 0).map((v) => (v >= 0 ? Math.sqrt(v) : NaN)),
  EXP: (x) => asSeries(x, x?.length ?? 0).map((v) => Math.exp(Math.min(v, 500))),
  POW: (x, n) => asSeries(x, x?.length ?? 0).map((v) => Math.pow(v, n)),
  MAX: (a, b) => { const A = asSeries(a, Array.isArray(a) ? a.length : (Array.isArray(b) ? b.length : 1)); const B = asSeries(b, A.length); return A.map((v, i) => Math.max(v, B[i])) },
  MIN: (a, b) => { const A = asSeries(a, Array.isArray(a) ? a.length : (Array.isArray(b) ? b.length : 1)); const B = asSeries(b, A.length); return A.map((v, i) => Math.min(v, B[i])) },
  CLAMP: (x, lo, hi) => asSeries(x, x?.length ?? 0).map((v) => Math.min(Math.max(v, lo), hi)),
  IF: (cond, t, e) => { const C = asSeries(cond, Array.isArray(cond) ? cond.length : 1); const T = asSeries(t, C.length); const E = asSeries(e, C.length); return C.map((v, i) => (v !== 0 ? T[i] : E[i])) },
  AND: (a, b) => { const A = asSeries(a, Array.isArray(a) ? a.length : (Array.isArray(b) ? b.length : 1)); const B = asSeries(b, A.length); return A.map((v, i) => (v !== 0 && B[i] !== 0 ? 1 : 0)) },
  OR: (a, b) => { const A = asSeries(a, Array.isArray(a) ? a.length : (Array.isArray(b) ? b.length : 1)); const B = asSeries(b, A.length); return A.map((v, i) => (v !== 0 || B[i] !== 0 ? 1 : 0)) },
  NOT: (x) => asSeries(x, x?.length ?? 0).map((v) => (v === 0 ? 1 : 0)),
}

// ── 表达式编译（白名单沙箱 + 广播二元运算） ───────────────

const EXPR_ALLOWED = /^[0-9A-Za-z_ \t\r\n.,+\-*/%()<>=!]+$/

/** 广播二元运算：数组×数组 / 数组×标量 / 标量×标量 */
function b2(a, b, op) {
  const A = Array.isArray(a)
  const B = Array.isArray(b)
  if (!A && !B) return op(a, b)
  const n = A ? a.length : b.length
  const out = new Array(n).fill(NaN)
  for (let i = 0; i < n; i += 1) {
    const va = A ? a[i] : a
    const vb = B ? b[i] : b
    out[i] = op(va, vb)
  }
  return out
}

const BIN = {
  '+': (x, y) => x + y,
  '-': (x, y) => x - y,
  '*': (x, y) => x * y,
  '/': (x, y) => x / y,
  '%': (x, y) => x % y,
  '>': (x, y) => (x > y ? 1 : 0),
  '<': (x, y) => (x < y ? 1 : 0),
  '>=': (x, y) => (x >= y ? 1 : 0),
  '<=': (x, y) => (x <= y ? 1 : 0),
  '==': (x, y) => (x === y ? 1 : 0),
  '!=': (x, y) => (x !== y ? 1 : 0),
}

const PREC = { '==': 1, '!=': 1, '>': 2, '<': 2, '>=': 2, '<=': 2, '+': 3, '-': 3, '*': 4, '/': 4, '%': 4 }

/** 校验表达式：返回 {ok, error} */
export function validateExpression(expression) {
  const text = String(expression ?? '').trim()
  if (!text) return { ok: false, error: '表达式为空' }
  if (text.length > 500) return { ok: false, error: '表达式过长（>500 字符）' }
  if (!EXPR_ALLOWED.test(text)) return { ok: false, error: '包含不允许的字符（只允许数字/标识符/算术与比较运算符/括号/逗号）' }
  if (/;|\breturn\b|=>|\{|\}/.test(text)) return { ok: false, error: '只允许单条表达式（禁止分号/return/箭头函数/花括号）' }
  const idents = text.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []
  for (const id of idents) {
    const upper = id.toUpperCase()
    if (!FIELD_NAMES.has(id.toLowerCase()) && !FUNC_NAMES.has(upper)) {
      return { ok: false, error: `未知标识符：${id}（可用字段 open/high/low/close/volume，或函数 ${[...FUNC_NAMES].slice(0, 8).join('/')}…）` }
    }
  }
  let depth = 0
  for (const ch of text) {
    if (ch === '(') depth += 1
    if (ch === ')') depth -= 1
    if (depth < 0) return { ok: false, error: '括号不配对' }
  }
  if (depth !== 0) return { ok: false, error: '括号不配对' }
  try {
    compileExpression(text)
  } catch (error) {
    return { ok: false, error: String(error.message ?? error) }
  }
  return { ok: true }
}

// 递归下降解析：primary → unary → binary（优先级 climbing）
function tokenize(text) {
  const tokens = []
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (/[ \t\r\n]/.test(ch)) { i += 1; continue }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
      let j = i
      while (j < text.length && /[0-9.eE]/.test(text[j])) {
        if ((text[j] === 'e' || text[j] === 'E') && !/[0-9]/.test(text[j + 1] ?? '')) break
        j += 1
      }
      tokens.push({ t: 'num', v: Number(text.slice(i, j)) })
      i = j
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j += 1
      tokens.push({ t: 'ident', v: text.slice(i, j) })
      i = j
      continue
    }
    const two = text.slice(i, i + 2)
    if (two === '>=' || two === '<=' || two === '==' || two === '!=') {
      tokens.push({ t: 'op', v: two })
      i += 2
      continue
    }
    if ('+-*/%()<>,'.includes(ch)) {
      tokens.push({ t: 'op', v: ch })
      i += 1
      continue
    }
    throw new Error(`无法解析的字符：${ch}`)
  }
  return tokens
}

function parseExpr(tokens) {
  let pos = 0
  const peek = () => tokens[pos]
  const take = () => tokens[(pos += 1)]

  function mapIdent(id) {
    const upper = id.toUpperCase()
    if (FUNC_NAMES.has(upper)) return `_F.${upper}`
    if (FIELD_NAMES.has(id.toLowerCase())) return `_f.${id.toLowerCase()}`
    throw new Error(`未知标识符：${id}`)
  }

  function primary() {
    const tk = peek()
    if (!tk) throw new Error('表达式意外结束')
    if (tk.t === 'num') { take(); return String(tk.v) }
    if (tk.t === 'op' && tk.v === '(') {
      take()
      const inner = binary(0)
      if (!peek() || peek().v !== ')') throw new Error('括号不配对')
      take()
      return `(${inner})`
    }
    if (tk.t === 'ident') {
      take()
      if (peek() && peek().v === '(') {
        take()
        const args = []
        if (peek() && peek().v !== ')') {
          args.push(binary(0))
          while (peek() && peek().v === ',') { take(); args.push(binary(0)) }
        }
        if (!peek() || peek().v !== ')') throw new Error('括号不配对')
        take()
        return `${mapIdent(tk.v)}(${args.join(',')})`
      }
      return mapIdent(tk.v)
    }
    throw new Error(`意外的符号：${tk.v}`)
  }

  function unary() {
    const tk = peek()
    if (tk && tk.t === 'op' && tk.v === '-') { take(); return `_b(0,${unary()},BIN['-'])` }
    if (tk && tk.t === 'op' && tk.v === '+') { take(); return unary() }
    return primary()
  }

  function binary(minPrec) {
    let left = unary()
    for (;;) {
      const tk = peek()
      if (!tk || tk.t !== 'op' || !(tk.v in PREC) || PREC[tk.v] < minPrec) break
      take()
      const right = binary(PREC[tk.v] + 1)
      left = `_b(${left},${right},BIN['${tk.v}'])`
    }
    return left
  }

  const code = binary(0)
  if (pos < tokens.length) throw new Error(`表达式末尾有多余内容：${tokens[pos].v}`)
  // eslint-disable-next-line no-new-func
  return new Function('_F', '_f', '_b', 'BIN', `"use strict"; return (${code});`)
}

/** 编译：白名单标识符 + 广播二元运算，返回 (fields) => series */
export function compileExpression(expression) {
  const fn = parseExpr(tokenize(String(expression ?? '').trim()))
  return (fields) => {
    const out = fn(FUNCS, fields, b2, BIN)
    if (Array.isArray(out)) return out
    if (Number.isFinite(out)) return nan(1).fill(out)
    return nan(1)
  }
}

/** 对一份 bar 字段求值，返回数组（尾部对齐 bars） */
export function evaluateExpression(expression, bars) {
  const fn = compileExpression(expression)
  const fields = {
    open: bars.map((b) => b.o),
    high: bars.map((b) => b.h),
    low: bars.map((b) => b.l),
    close: bars.map((b) => b.c),
    volume: bars.map((b) => b.v ?? 0),
  }
  return fn(fields)
}

// ── 内置因子库（17 注册表改写 + 64 表达式因子） ───────────

/** Hyper-Alpha-Arena 注册表因子的表达式化（微观结构类无数据源，跳过） */
const REGISTRY_AS_EXPRESSIONS = [
  ['RSI14', 'momentum', 'RSI(close,14)', '相对强弱指数，14周期', '0-100'],
  ['RSI7', 'momentum', 'RSI(close,7)', '相对强弱指数，7周期', '0-100'],
  ['STOCH_K', 'momentum', 'STOCH_K(high,low,close,14)', '随机振荡器 %K 值', '0-100'],
  ['STOCH_D', 'momentum', 'STOCH_D(high,low,close,14)', '随机振荡器 %D 值', '0-100'],
  ['ROC10', 'momentum', 'ROC(close,10)', '价格变动率，10周期', '%'],
  ['ROC20', 'momentum', 'ROC(close,20)', '价格变动率，20周期', '%'],
  ['EMA20_DEV', 'trend', '(close-EMA(close,20))/close', '指数移动平均线，20周期价格偏离度', '-1~1'],
  ['EMA50_DEV', 'trend', '(close-EMA(close,50))/close', '指数移动平均线，50周期价格偏离度', '-1~1'],
  ['SMA20_DEV', 'trend', '(close-SMA(close,20))/close', '简单移动平均线，20周期价格偏离度', '-1~1'],
  ['MACD_HIST', 'trend', 'MACD_HIST(close,12,26,9)', 'MACD 柱状图值', ''],
  ['MACD_SIGNAL', 'trend', 'MACD_SIGNAL(close,12,26,9)', 'MACD 信号线值', ''],
  ['ATR14', 'volatility', 'ATR(high,low,close,14)', '平均真实波幅，14周期', 'price'],
  ['BOLL_WIDTH', 'volatility', '(BBANDS_UPPER(close,20)-BBANDS_LOWER(close,20))/BBANDS_MID(close,20)', '布林带宽度 (上轨-下轨)/中轨', ''],
  ['BOLL_POSITION', 'volatility', '(close-BBANDS_LOWER(close,20))/(BBANDS_UPPER(close,20)-BBANDS_LOWER(close,20)+0.0001)', '价格在布林带中的位置 (0-1)', '0-1'],
  ['OBV', 'volume', 'OBV(close,volume)', '能量潮指标', ''],
  ['VWAP_DEV', 'volume', '(close-VWAP(high,low,close,volume))/close', '价格相对 VWAP 的偏离度', '-1~1'],
  ['VOLUME_SMA_RATIO', 'volume', 'volume/SMA(volume,20)', '当前成交量与20周期均量的比率', 'x'],
]

/** 64 个内置表达式因子（抄自 insert_builtin_expression_factors.py） */
const BUILTIN_EXPRESSIONS = [
  ['EMA_CROSS_7_21', 'trend', 'EMA(close,7)/EMA(close,21)-1', '短期趋势：EMA7/EMA21 比值偏离'],
  ['EMA_CROSS_12_26', 'trend', 'EMA(close,12)/EMA(close,26)-1', '中期趋势：EMA12/EMA26 比值偏离'],
  ['SMA_CROSS_10_30', 'trend', 'SMA(close,10)/SMA(close,30)-1', '经典双均线交叉偏离'],
  ['DEMA20_DEV', 'trend', '(close-DEMA(close,20))/close', '双重EMA偏离（低滞后）'],
  ['HMA20_DEV', 'trend', '(close-HMA(close,20))/close', 'Hull MA 偏离（极低滞后）'],
  ['KAMA20_DEV', 'trend', '(close-KAMA(close,20))/close', '考夫曼自适应MA偏离（震荡市自动调节）'],
  ['MAMA_FAMA_SPREAD', 'trend', 'MAMA(close,0.5,0.05)-FAMA(close,0.5,0.05)', 'MESA自适应均线快慢差：正=多头排列（趋势市），负=空头排列'],
  ['MAMA_DEV', 'trend', '(close-MAMA(close,0.5,0.05))/close', '价格对MESA自适应均线的偏离：趋势市贴得近（低滞后），震荡市远离'],
  ['ADX14', 'trend', 'ADX(high,low,close,14)', '平均趋向指数：趋势强度 0-100（不分方向）'],
  ['DI_SPREAD', 'trend', 'PLUS_DI(high,low,close,14)-MINUS_DI(high,low,close,14)', '方向指标差：正=多头，负=空头'],
  ['AROON_OSC', 'trend', 'AROON_UP(high,low,25)-AROON_DOWN(high,low,25)', '阿隆振荡器 -100~100：趋势方向与强度'],
  ['TREND_INTENSITY', 'trend', 'ADX(high,low,close,14)*SIGN(PLUS_DI(high,low,close,14)-MINUS_DI(high,low,close,14))', '方向性趋势强度：ADX 带 DI 差的符号'],
  ['CCI20', 'momentum', 'CCI(high,low,close,20)', '顺势指标：均值回归信号，>100 超买，<-100 超卖'],
  ['WILLR14', 'momentum', 'WILLR(high,low,close,14)', '威廉指标：-100~0，<-80 超卖，>-20 超买'],
  ['PPO_12_26', 'momentum', 'PPO(close,12,26)', '百分比价格振荡器：百分比化 MACD'],
  ['TRIX15', 'momentum', 'TRIX(close,15)', '三重平滑 EMA 变化率：过滤噪音'],
  ['MOM10_NORM', 'momentum', 'MOM(close,10)/close', '归一化动量：10周期价差占价格比例'],
  ['ROC5', 'momentum', 'ROC(close,5)', '短期变化率：5周期百分比变化'],
  ['RSI21', 'momentum', 'RSI(close,21)', '长周期 RSI：更平滑，假信号更少'],
  ['MOM_ACCEL', 'momentum', 'ROC(close,3)-ROC(close,10)', '动量加速度：短 ROC 减长 ROC，正=加速'],
  ['RSI_CHANGE', 'momentum', 'RSI(close,14)-DELAY(RSI(close,14),5)', 'RSI 5 根变化：捕捉动量转折'],
  ['NATR14', 'volatility', 'NATR(high,low,close,14)', '标准化 ATR（收盘价%）：可跨标的比较'],
  ['ATR_RATIO', 'volatility', 'ATR(high,low,close,5)/ATR(high,low,close,20)', '波动扩张/收缩：>1 扩张，<1 收缩'],
  ['REALIZED_VOL', 'volatility', 'STDDEV(LOG_RETURN(close,1),20)', '20 根已实现波动率（学术标准）'],
  ['TR_PCT', 'volatility', 'TRUE_RANGE(high,low,close)/close', '单根真实波幅占价格比例'],
  ['CLOSE_RANGE', 'volatility', '(close-low)/(high-low+0.0001)', '收盘在 K 线区间内的位置：0=最低 1=最高'],
  ['VOL_EXPANSION', 'volatility', 'STDDEV(close,5)/STDDEV(close,20)', '短/长标准差比：>1 波动加剧'],
  ['BOLL_SQUEEZE', 'volatility', '(BBANDS_UPPER(close,20)-BBANDS_LOWER(close,20))/BBANDS_MID(close,20)', '布林带宽度：低值预示变盘'],
  ['HIGH_LOW_PCT', 'volatility', '(high-low)/close', 'K 线内区间占收盘价比'],
  ['CMF20', 'volume', 'CMF(high,low,close,volume,20)', '蔡金资金流 -1~1：正=买压'],
  ['MFI14', 'volume', 'MFI(high,low,close,volume,14)', '资金流量指数 0-100：量加权 RSI'],
  ['AD_LINE', 'volume', 'AD(high,low,close,volume)', '累积/派发线'],
  ['VOL_RATIO_5_20', 'volume', 'SMA(volume,5)/SMA(volume,20)', '短/长量比：>1 量能在放大'],
  ['PRICE_VOL_CORR', 'volume', 'TS_CORR(close,volume,20)', '价量相关：负=背离'],
  ['VOL_TREND', 'volume', 'EMA(volume,7)/EMA(volume,21)-1', '量能趋势：正=参与度上升'],
  ['NORM_PRICE', 'statistical', 'NORMALIZE(close,20)', '价格滚动 Z 分数：均值回归核心因子'],
  ['RETURN_SKEW', 'statistical', 'TS_SKEW(close,20)', '收益分布偏度：正=上行潜力'],
  ['RETURN_KURT', 'statistical', 'TS_KURT(close,20)', '收益分布峰度：高=肥尾，易出极端行情'],
  ['PRICE_POS_20', 'statistical', '(close-TS_MIN(low,20))/(TS_MAX(high,20)-TS_MIN(low,20)+0.0001)', '20 根高低通道位置：0=底部 1=顶部'],
  ['BARS_FROM_HIGH', 'statistical', 'TS_ARGMAX(high,20)', '距 20 周期高点的 K 线数：0=新高'],
  ['BARS_FROM_LOW', 'statistical', 'TS_ARGMIN(low,20)', '距 20 周期低点的 K 线数'],
  ['DECAY_MOM', 'statistical', 'DECAYLINEAR(ROC(close,1),10)', '线性衰减加权动量：近端权重更高'],
  ['LOG_RETURN_1', 'statistical', 'LOG_RETURN(close,1)', '单周期对数收益率'],
  ['NORM_VOLUME', 'statistical', 'NORMALIZE(volume,20)', '成交量 Z 分数：识别异常放量'],
  ['MOMENTUM_DECAY', 'statistical', 'DECAYLINEAR(close,20)/SMA(close,20)-1', '衰减加权价 vs SMA：偏向近端的趋势信号'],
  ['ICHIMOKU_CONV_DEV', 'composite', '(close-(TS_MAX(high,9)+TS_MIN(low,9))/2)/close', '一目均衡转换线偏离'],
  ['ICHIMOKU_BASE_DEV', 'composite', '(close-(TS_MAX(high,26)+TS_MIN(low,26))/2)/close', '一目均衡基准线偏离'],
  ['ICHIMOKU_SPAN', 'composite', '((TS_MAX(high,9)+TS_MIN(low,9))/2-(TS_MAX(high,26)+TS_MIN(low,26))/2)/close', '一目转换-基准差：正=多头'],
  ['DONCHIAN_POS', 'composite', '(close-TS_MIN(low,20))/(TS_MAX(high,20)-TS_MIN(low,20)+0.0001)', '唐奇安通道位置：0=底 1=顶'],
  ['KELTNER_POS', 'composite', '(close-EMA(close,20))/(ATR(high,low,close,14)*2+0.0001)', '肯特纳通道位置：>1 在上轨外'],
  ['PIVOT_DIST', 'composite', '(close-(high+low+close)/3)/close', '距枢轴点的价格比例'],
  ['EMA200_DEV', 'composite', '(close-EMA(close,200))/close', '长期趋势：200 周期 EMA 偏离'],
  ['SMA50_DEV', 'composite', '(close-SMA(close,50))/close', '中期：50 周期 SMA 偏离'],
  ['WMA14_DEV', 'composite', '(close-WMA(close,14))/close', '加权 MA 偏离'],
  ['TEMA20_DEV', 'composite', '(close-TEMA(close,20))/close', '三重 EMA 偏离：响应极快的趋势信号'],
  ['RSI_ZONE', 'composite', 'ABS(RSI(close,14)-50)', 'RSI 距中性距离：0=中性 50=极端'],
  ['CCI_NORM', 'composite', 'CCI(high,low,close,20)/100', '归一化 CCI：方便设阈值'],
  ['MFI_RSI_DIFF', 'composite', 'MFI(high,low,close,volume,14)-RSI(close,14)', '量加权 RSI 减价格 RSI：识别量价背离'],
  ['VOL_PRICE_DIV', 'composite', 'SIGN(ROC(close,5))*(-1)*ROC(volume,5)/100', '量价背离：价涨量缩为正'],
  ['UP_VOL_RATIO', 'composite', 'TS_SUM(IF(ROC(close,1)>0,volume,0),20)/TS_SUM(volume,20)', '上涨 K 线成交量占比：>0.5 多头参与'],
  ['EFFICIENCY_RATIO', 'composite', 'ABS(close-DELAY(close,10))/(TS_SUM(ABS(close-DELAY(close,1)),10)+0.0001)', '价格效率 0-1：1=单边趋势 0=震荡'],
  ['AMIHUD_ILLIQ', 'composite', 'ABS(ROC(close,1))/(volume+0.0001)', 'Amihud 非流动性：高=单位成交量价格冲击大'],
  // ── 斜率类（2026-12-17 增补）：都做了归一化，阈值可跨标的/跨周期复用，适合配 factor_above/below 上穿 0 ──
  ['EMA20_SLOPE', 'slope', 'DELTA(EMA(close,20),5)/close*100', 'EMA20 五根斜率（%价格）：中短期趋势方向'],
  ['EMA50_SLOPE', 'slope', 'DELTA(EMA(close,50),5)/close*100', 'EMA50 五根斜率（%价格）：中期趋势方向'],
  ['MACD_SLOPE', 'slope', 'DELTA(MACD(close,12,26,9),5)/(ATR(high,low,close,14)+0.0001)', 'DIF 五根变化 ÷ ATR：波动归一的 MACD 斜率，>0 加速'],
  ['OBV_SLOPE', 'slope', 'DELTA(OBV(close,volume),20)/(TS_SUM(volume,20)+0.0001)', '能量潮 20 根净流入占窗口总量：约 -1~1，正=资金流入'],
  ['AD_SLOPE', 'slope', 'DELTA(AD(high,low,close,volume),20)/(TS_SUM(volume,20)+0.0001)', '累积/派发线 20 根净变化占窗口总量：正=派发向上'],
  ['MFI_SLOPE', 'slope', 'DELTA(MFI(high,low,close,volume,14),5)', 'MFI 五根变化：资金流转强/转弱的拐点'],
  // ── KDJ 分解族（2026-12-17「多维特征扩展」讨论落地：J/K/D 的变换当因子筛，不当模型输入）──
  ['KD_SPREAD', 'slope', 'STOCH_K(high,low,close,9)-STOCH_D(high,low,close,9)', 'K-D 差：随机指标交叉强度，正=多头排列'],
  ['KDJ_SLOPE', 'slope', 'DELTA(3*STOCH_K(high,low,close,9)-2*STOCH_D(high,low,close,9),5)/10', 'J 值五根斜率（÷10 归一）：动量拐点'],
  ['OB_DURATION', 'statistical', 'TS_SUM(IF(STOCH_K(high,low,close,9)>80,1,0),20)', '20 根内 K>80 超买持续时长：越长越易均值回归'],
  ['OS_DURATION', 'statistical', 'TS_SUM(IF(STOCH_K(high,low,close,9)<20,1,0),20)', '20 根内 K<20 超卖持续时长'],
  ['RSI_FAST_SLOW', 'slope', 'RSI(close,6)-RSI(close,24)', '快慢 RSI 共振：多周期 KDJ 思路的单周期近似'],
  ['KDJ_VOL_CORR', 'statistical', 'TS_CORR(STOCH_K(high,low,close,9),volume,20)', 'KDJ 与成交量的 20 根相关性：正=量价配合'],
  ['INTRABAR_VOL', 'composite', '(high-low)/(ABS(close-open)+0.0001)', 'K 线内波动 vs 实体：高=犹豫/长影线'],
  ['SHADOW_UPPER', 'composite', '(high-MAX(open,close))/(high-low+0.0001)', '上影线比例 0-1：高=顶部抛压'],
  ['BODY_RATIO', 'composite', 'ABS(close-open)/(high-low+0.0001)', '实体比例 0-1：高=共识强'],
  ['SHADOW_LOWER', 'composite', '(MIN(open,close)-low)/(high-low+0.0001)', '下影线比例 0-1：高=底部承接'],
]

// ── 有效性验证（借鉴 factor_effectiveness_service：滑窗 IC / ICIR / 胜率 / 衰减） ──

/** 各周期的自适应前瞻窗口（bar 数）：5m→12(1h)、15m→8(2h)、60m→5、日→5 … */
export const ADAPTIVE_HORIZON = { '1m': 30, '5m': 12, '15m': 8, '30m': 6, '60m': 5, '1d': 5, '1w': 4, '1M': 3 }

const EFF_WINDOW = 120 // 滚动采样窗口（采样点数）

/** 窗口内百分位排名（0-1），与 pandas rolling rank(pct) 一致 */
function rollingRankPct(x, n) {
  return rolling(x, n, (xx, lo, hi) => {
    const v = xx[hi]
    if (!Number.isFinite(v)) return NaN
    let below = 0; let c = 0
    for (let i = lo; i <= hi; i += 1) { if (Number.isFinite(xx[i])) { if (xx[i] < v) below += 1; c += 1 } }
    return c > 1 ? below / (c - 1) : NaN
  })
}

/**
 * 因子有效性：因子值与未来 horizon 根 bar 收益的滚动秩相关（Spearman IC）。
 * series 因子值序列；close 收盘价序列；两者等长且尾部对齐。
 * 返回 { ic, icir, winRate, icTrend, icLag1, icLag5, horizon, samples }；样本不足各字段为 null。
 */
export function computeEffectiveness(series, close, horizon, window = EFF_WINDOW) {
  const n = Math.min(series.length, close.length)
  const H = horizon | 0
  const nullResult = { ic: null, icir: null, winRate: null, icTrend: [], icLag1: null, icLag5: null, horizon: H, samples: 0 }
  if (!(n >= window + H + 10)) return nullResult
  // 未来收益：ret[i] = close[i+H]/close[i]-1（与因子值 i 对齐）
  const fwd = new Array(n).fill(NaN)
  for (let i = 0; i + H < n; i += 1) {
    const base = close[i]
    if (Number.isFinite(base) && base > 0 && Number.isFinite(close[i + H])) fwd[i] = close[i + H] / base - 1
  }
  const fx = series.slice(0, n)
  // 滚动秩 → 滚动秩相关 = 滑窗 Spearman IC
  const rx = rollingRankPct(fx, window)
  const ry = rollingRankPct(fwd, window)
  // 滚动相关的首个有效样本在 2*window-2；末尾 ry 需要窗口内全部有未来收益 → n-H 之前
  const icSeries = rollingCorr(rx, ry, window).slice(2 * window - 2, n - H)
  const vals = icSeries.filter((v) => Number.isFinite(v))
  if (vals.length < 20) return { ...nullResult, samples: vals.length }
  const ic = mean(vals)
  const icStd = stdevOf(vals, 0, vals.length - 1, ic)
  const icir = icStd > 0 ? ic / icStd : null
  const winRate = vals.filter((v) => v > 0).length / vals.length
  // 衰减：horizon=1 与 horizon=5 的 IC 对比
  const icAt = (h) => {
    if (h === H) return ic
    const f2 = new Array(n).fill(NaN)
    for (let i = 0; i + h < n; i += 1) {
      const base = close[i]
      if (Number.isFinite(base) && base > 0 && Number.isFinite(close[i + h])) f2[i] = close[i + h] / base - 1
    }
    const ry2 = rollingRankPct(f2, window)
    const s2 = rollingCorr(rx, ry2, window).slice(window + h).filter((v) => Number.isFinite(v))
    return s2.length >= 20 ? mean(s2) : null
  }
  const icLag1 = icAt(1)
  const icLag5 = icAt(5)
  return {
    ic: Number(ic.toFixed(4)),
    icir: icir !== null ? Number(icir.toFixed(3)) : null,
    winRate: Number((winRate * 100).toFixed(1)),
    icTrend: icSeries.slice(-40).map((v) => (Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null)),
    icLag1: icLag1 !== null ? Number(icLag1.toFixed(4)) : null,
    icLag5: icLag5 !== null ? Number(icLag5.toFixed(4)) : null,
    horizon: H,
    samples: vals.length,
  }
}

/** 全部内置因子定义（source='builtin'） */export function builtinFactorDefs() {
  const defs = []
  for (const [name, category, expression, description, range] of REGISTRY_AS_EXPRESSIONS) {
    defs.push({ name, category, expression, description, range: range ?? '', source: 'builtin' })
  }
  for (const [name, category, expression, description] of BUILTIN_EXPRESSIONS) {
    defs.push({ name, category, expression, description, range: '', source: 'builtin' })
  }
  return defs
}

export { REG as FUNCTION_REGISTRY, CAT_ZH }
