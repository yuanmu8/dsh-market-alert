/**
 * dsh-market-alert — 行情数据层（MarketDataProvider 实现）。
 *
 * 多市场统一符号（docs/contract.md §1）：
 *   A 股  600519.SH / 000001.SZ / 899050.BJ
 *   港股  00700
 *   美股  AAPL
 *   国内期货  RB2601 / AU2606 / IF2601（商品 + 金融）
 *
 * 源策略：腾讯 qt.gtimg.cn 为主源，新浪 hq.sinajs.cn 为备源；
 * 备源命中时 quote.degraded = true（面板降级标识 W-06）。
 * K 线：新浪 CN_MarketDataService（分钟级）+ 腾讯前复权日线，主源失败自动切换。
 */

const TX_QUOTE = 'https://qt.gtimg.cn/q='
const SINA_QUOTE = 'https://hq.sinajs.cn/list='
const SINA_KLINE = [
  'https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData',
  'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketDataService.getKLineData',
  'https://quotes.sina.cn/cn/api/jsonp_v2.php/var/CN_MarketDataService.getKLineData',
]

/**
 * 新浪 K 线响应 → 数组。json_v2 返回纯 JSON；jsonp_v2 返回 `/*<script>…<script>*​/ var([…]);`
 * 包裹（实测 2026-12-09）。纯 JSON 解析失败时按「首个 ( 到末尾 )」提取再解析。
 */
function parseSinaKlineText(text) {
  try { return JSON.parse(text) } catch { /* 可能是 jsonp 包裹 */ }
  const start = text.indexOf('(')
  const end = text.lastIndexOf(')')
  if (start === -1 || end <= start) throw new Error('新浪 K 线响应异常')
  return JSON.parse(text.slice(start + 1, end))
}
const TX_DAY = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param='
const TX_DAY_RAW = 'https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param='
const SINA_SUGGEST = 'https://suggest3.sinajs.cn/suggest/type=11,12,13,14,15,21,22&key='

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

const SINA_MINUTE_SCALE = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '60m': 60 }

// ---------------------------------------------------------------------------
// 归一化
// ---------------------------------------------------------------------------

const A_PREFIX = [
  [/^6/, 'SH'],
  // 沪市基金/ETF：50 封基、51/56/58 ETF；深市 ETF/LOF：15/16（11/12 是沪深可转债，不属于 ETF，暂不纳入）
  [/^5/, 'SH'],
  [/^1[56]/, 'SZ'],
  [/^(0|3)/, 'SZ'],
  [/^(4|8|9)/, 'BJ'],
]

/** '600519.SH' / 'sh600519' / '600519' → { kind:'A', symbol:'600519.SH', sina:'sh600519', tx:'sh600519' } */
function normalizeA(raw) {
  const upper = raw.toUpperCase()
  let digits = null
  let market = null
  let m = /^(\d{6})\.(SH|SZ|BJ)$/.exec(upper)
  if (m) { digits = m[1]; market = m[2] }
  if (!m) {
    m = /^(SH|SZ|BJ)(\d{6})$/.exec(upper)
    if (m) { market = m[1]; digits = m[2] }
  }
  if (!m) {
    m = /^(\d{6})$/.exec(upper)
    if (m) {
      digits = m[1]
      for (const [re, mk] of A_PREFIX) if (re.test(digits)) { market = mk; break }
    }
  }
  if (!digits || !market) return null
  return { kind: 'A', symbol: `${digits}.${market}`, lower: `${market.toLowerCase()}${digits}`, tx: `${market.toLowerCase()}${digits}` }
}

/** '00700' / 'hk00700' → 港股（腾讯前缀 hk）。 */
function normalizeHK(raw) {
  const upper = raw.toUpperCase()
  const m = /^(?:HK)?(\d{4,5})$/.exec(upper)
  if (!m) return null
  return { kind: 'HK', symbol: m[1].padStart(5, '0'), tx: `hk${m[1].padStart(5, '0')}` }
}

/** 'AAPL' / 'usAAPL' → 美股（腾讯前缀 us，后缀交易所猜测）。 */
function normalizeUS(raw) {
  const m = /^(?:US:)?([A-Z.]{1,6})$/.exec(raw.toUpperCase())
  if (!m) return null
  return { kind: 'US', symbol: m[1], tx: `us${m[1]}` }
}

/** 'RB2601' / 'nf_RB2601' → 国内期货（新浪前缀 nf）。 */
function normalizeFutures(raw) {
  const upper = raw.toUpperCase()
  const m = /^(?:NF_)?([A-Z]{1,2})(\d{3,4})$/.exec(upper)
  if (!m) return null
  return { kind: 'CNF', symbol: `${m[1]}${m[2]}`, sina: `nf_${m[1]}${m[2]}` }
}

export function normalizeSymbol(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  return normalizeFutures(text) ?? normalizeA(text) ?? normalizeHK(text) ?? normalizeUS(text)
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function decodeGbk(buffer) {
  try {
    return new TextDecoder('gbk').decode(buffer)
  } catch {
    return Buffer.from(buffer).toString('utf8')
  }
}

async function httpText(url, { timeout = 10_000, headers = {}, retries = 1 } = {}) {
  let lastError = null
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    try {
      const res = await fetch(url, {
        headers: { 'user-agent': UA, accept: '*/*', ...headers },
        signal: controller.signal,
        redirect: 'follow',
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return decodeGbk(new Uint8Array(await res.arrayBuffer()))
    } catch (error) {
      lastError = error
      if (attempt < retries) await new Promise((r) => setTimeout(r, 300))
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastError
}

// ---------------------------------------------------------------------------
// 行情解析
// ---------------------------------------------------------------------------

function num(v) {
  if (v === '' || v === undefined || v === null) return null // 空串（停牌/无此字段）不是 0
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

const TENCNET_ENTRY_RE = /v_[a-z][a-z0-9_.]*="([^"]*)"/gi

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 解析腾讯行情响应。
 *
 * 批量请求（q=sh600519,sz000001,...）时响应里有多个 `v_xxx="..."` 段，
 * 必须按当前标的的 tx id 精确定位；只有响应恰好只有一个条目时才允许回退取首条
 * （美股后缀等 id 不完全匹配的场景）。此前"取第一个匹配"导致批量快照所有标的
 * 都显示第一只票的价格（v0.1.1 的 bug）。
 */
export function parseTencent(text, norm) {
  let body = null
  if (norm && norm.tx) {
    const exact = new RegExp(`v_${escapeRegex(norm.tx)}="([^"]*)"`, 'i').exec(text)
    if (exact) body = exact[1]
  }
  if (body === null) {
    const all = [...text.matchAll(TENCNET_ENTRY_RE)]
    if (all.length === 1) body = all[0][1]
  }
  if (body === null) return null
  const f = body.split('~')
  if (f.length < 6) return null
  const price = num(f[3])
  if (price === null) return null
  const prevClose = num(f[4])
  // 换手率 / 量比只有 A 股行情提供（f38/f49）；港股、美股、期货没有这些字段，置 null。
  const isA = norm.kind === 'A'
  // 五档盘口 + 快照扩展字段（v0.8.0 录制器用）：9-18 买一~买五价/量，19-28 卖一~卖五价/量，
  // 30 快照时间(YYYYMMDDHHmmss)，37 成交额(万)，44/45 流通/总市值(亿)，47/48 涨/跌停价，51 均价。
  // 指数与港美股这些字段为空/0，book 保持结构但值为 null，方便录制统一 schema。
  const book = f.length > 28 ? {
    time: String(f[30] ?? '') || null,
    bids: [[9, 10], [11, 12], [13, 14], [15, 16], [17, 18]].map(([pi, vi]) => ({ p: num(f[pi]), v: num(f[vi]) })),
    asks: [[19, 20], [21, 22], [23, 24], [25, 26], [27, 28]].map(([pi, vi]) => ({ p: num(f[pi]), v: num(f[vi]) })),
    amount: num(f[37]),
    floatCap: num(f[44]),
    totalCap: num(f[45]),
    limitUp: num(f[47]),
    limitDown: num(f[48]),
    avgPrice: num(f[51]),
  } : null
  return {
    symbol: norm.symbol,
    name: f[1] || norm.symbol,
    price,
    prevClose,
    changePercent: price !== null && prevClose ? ((price - prevClose) / prevClose) * 100 : null,
    volume: num(f[36]),
    turnoverRate: isA ? num(f[38]) : null,
    volumeRatio: isA ? num(f[49]) : null,
    openInterest: null,
    book,
    at: Date.now(),
    source: norm.kind === 'HK' ? 'tencent-hk' : norm.kind === 'US' ? 'tencent-us' : 'tencent',
    degraded: false,
  }
}

function parseSina(text, norm) {
  const m = /"([^"]*)"/.exec(text)
  if (!m) return null
  const f = m[1].split(',')
  if (norm.kind === 'CNF') {
    // 新浪国内期货：0 名称 1 开 2 高 3 低 4 昨收 5 买 6 卖 7 最新 8 持仓 9 成交 10 昨结 …
    if (f.length < 11) return null
    const price = num(f[7]) ?? num(f[5]) ?? num(f[6])
    if (price === null) return null
    const prevClose = num(f[10]) ?? num(f[4])
    return {
      symbol: norm.symbol,
      name: f[0] || norm.symbol,
      price,
      prevClose,
      changePercent: prevClose ? ((price - prevClose) / prevClose) * 100 : null,
      volume: num(f[9]),
      openInterest: num(f[8]),
      at: Date.now(),
      source: 'sina-futures',
      degraded: true,
    }
  }
  if (f.length < 32) return null
  const price = num(f[3])
  if (price === null) return null
  const prevClose = num(f[2])
  return {
    symbol: norm.symbol,
    name: f[0] || norm.symbol,
    price,
    prevClose,
    changePercent: prevClose ? ((price - prevClose) / prevClose) * 100 : null,
    volume: num(f[8]),
    openInterest: null,
    at: Date.now(),
    source: 'sina',
    degraded: true,
  }
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

const QUOTE_TTL = 2_500
const BARS_TTL = 20_000

export class MarketDataProvider {
  constructor({ logger = console } = {}) {
    this.logger = logger
    this.quoteCache = new Map()
    this.barsCache = new Map()
    this.batchCache = { at: 0, value: [] }
  }

  /** 搜索：精确归一化直查 + 新浪 suggest（代码/名称/拼音缩写）。 */
  async search(keyword) {
    const key = String(keyword ?? '').trim()
    if (!key) return []
    const direct = normalizeSymbol(key)
    const out = []
    if (direct) {
      // 精确代码直查：尝试用行情名回填（失败不影响结果）
      let name = direct.symbol
      try { name = (await this.quote(direct.symbol)).name || name } catch { /* 保底用代码 */ }
      out.push({ symbol: direct.symbol, name, market: direct.kind })
    }
    try {
      const text = await httpText(`${SINA_SUGGEST}${encodeURIComponent(key)}`, {
        headers: { referer: 'https://finance.sina.com.cn' },
        timeout: 8_000,
      })
      const body = /"([^"]*)"/.exec(text)?.[1] ?? ''
      for (const row of body.split(';')) {
        const parts = row.split(',').map((p) => p.trim())
        // suggest 行：名称,类型,代码,符号(如 sh600519 / of515310),…。股票/指数符号带交易所前缀；
        // 场内基金（类型 22）符号是 of+代码，需要按号段推断交易所。
        const digits = parts.find((p) => /^\d{6}$/.test(p))
        if (!digits) continue
        let market = null
        const txSymbol = parts.find((p) => /^(sh|sz|bj)\d{6}$/i.test(p))
        if (txSymbol) {
          market = txSymbol.slice(0, 2).toUpperCase()
        } else {
          for (const [re, mk] of A_PREFIX) if (re.test(digits)) { market = mk; break }
        }
        if (!market) continue
        const symbol = `${digits}.${market}`
        if (out.some((o) => o.symbol === symbol)) continue
        const name = parts.find((p) => p && !/^(sh|sz|bj|of)\d{6}$/i.test(p) && p !== digits) ?? symbol
        out.push({ symbol, name, market: market === 'BJ' ? 'BJ' : market })
        if (out.length >= 12) break
      }
    } catch (error) {
      this.logger.warn?.(`[market-alert] search failed: ${error.message ?? error}`)
    }
    return out
  }

  /** 单只快照：腾讯主源 → 新浪备源（degraded）。 */
  async quote(rawSymbol) {
    const norm = normalizeSymbol(rawSymbol)
    if (!norm) throw new Error(`无法识别的标的：${rawSymbol}`)
    const hit = this.quoteCache.get(norm.symbol)
    if (hit && Date.now() - hit.at < QUOTE_TTL) return hit.value

    let value = null
    if (norm.tx) {
      try {
        value = parseTencent(await httpText(`${TX_QUOTE}${norm.tx}`, { timeout: 8_000 }), norm)
      } catch (error) {
        this.logger.warn?.(`[market-alert] tencent quote failed ${norm.symbol}: ${error.message ?? error}`)
      }
    }
    if (!value && (norm.sina || norm.lower)) {
      const sinaSymbol = norm.sina ?? norm.lower
      try {
        value = parseSina(
          await httpText(`${SINA_QUOTE}${sinaSymbol}`, {
            timeout: 8_000,
            headers: { referer: 'https://finance.sina.com.cn' },
          }),
          norm,
        )
      } catch (error) {
        this.logger.warn?.(`[market-alert] sina quote failed ${norm.symbol}: ${error.message ?? error}`)
      }
    }
    if (!value) throw new Error(`${norm.symbol} 行情不可用`)
    this.quoteCache.set(norm.symbol, { at: Date.now(), value })
    return value
  }

  /** 批量快照（一次腾讯请求；期货走新浪逐只）。 */
  async quotes(rawSymbols) {
    const norms = rawSymbols.map((s) => normalizeSymbol(s)).filter(Boolean)
    const txList = norms.filter((n) => n.tx)
    const cnfList = norms.filter((n) => n.kind === 'CNF')
    const out = []
    if (txList.length) {
      try {
        const text = await httpText(`${TX_QUOTE}${txList.map((n) => n.tx).join(',')}`, { timeout: 9_000 })
        for (const norm of txList) {
          const parsed = parseTencent(text, norm)
          if (parsed) { out.push(parsed); this.quoteCache.set(norm.symbol, { at: Date.now(), value: parsed }) }
        }
      } catch (error) {
        this.logger.warn?.(`[market-alert] batch quote failed: ${error.message ?? error}`)
      }
    }
    for (const norm of cnfList) {
      try {
        out.push(await this.quote(norm.symbol))
      } catch { /* 单只失败不拖垮整批 */ }
    }
    // txList 中未命中的（如美股后缀不对）也逐只重试一次备源
    const got = new Set(out.map((q) => q.symbol))
    for (const norm of norms) {
      if (got.has(norm.symbol)) continue
      try { out.push(await this.quote(norm.symbol)) } catch { /* 保留缺口 */ }
    }
    return out
  }

  /**
   * K 线（升序、已收盘）。支持 1m–60m、1d，及由日线聚合的 1w / 1M；期货走新浪期货接口。
   *
   * 默认丢弃未收盘 bar（告警基线必须只落在已收盘 bar 上，否则穿越会在
   * 「盘中占位 → 真实收盘」之间被 lastBarT 吞掉——v0.2.1 之前正是这个 bug）。
   * K 线页传 { keepForming: true } 保留 forming bar 用于可视化。
   */
  async bars(rawSymbol, period, count = 240, { keepForming = false } = {}) {
    const norm = normalizeSymbol(rawSymbol)
    if (!norm) throw new Error(`无法识别的标的：${rawSymbol}`)
    const cacheKey = `${norm.symbol}|${period}|${count}|${keepForming ? 'live' : 'closed'}`
    const hit = this.barsCache.get(cacheKey)
    if (hit && Date.now() - hit.at < BARS_TTL) return hit.value

    let bars = null
    let source = ''

    // 周线 / 月线：先取日线再聚合（keepForming 时日线也带 forming，聚合后统一按周期末裁剪）
    if (period === '1w' || period === '1M') {
      const daily = await this.bars(norm.symbol, '1d', Math.min(800, count * (period === '1w' ? 5 : 22) + 40), { keepForming })
      bars = aggregateCalendar(daily, period)
      source = `1d→${period}`
    } else if (norm.kind === 'CNF') {
      // 国内期货：新浪期货专用接口（通用接口不覆盖 nf_ 符号）
      if (SINA_MINUTE_SCALE[period]) {
        for (const type of [period, '5m', '15m']) {
          try {
            const arr = await sinaFuturesJson('getFewMinLine', norm.symbol, `type=${type}`)
            if (Array.isArray(arr) && arr.length) {
              bars = arr.map(parseFuturesBar).filter(Boolean).slice(-count)
              source = `sina-futures:${type}`
              break
            }
          } catch { /* 尝试降级周期 */ }
        }
      } else if (period === '1d') {
        const arr = await sinaFuturesJson('getDailyKLine', norm.symbol)
        if (Array.isArray(arr) && arr.length) {
          bars = arr.slice(-count).map(parseFuturesBar).filter(Boolean)
          source = 'sina-futures:day'
        }
      }
    } else if (SINA_MINUTE_SCALE[period] && (norm.lower || norm.sina)) {
      const sinaScale = SINA_MINUTE_SCALE[period]
      for (const base of SINA_KLINE) {
        try {
          const text = await httpText(
            `${base}?symbol=${norm.lower ?? norm.sina}&scale=${sinaScale}&ma=no&datalen=${count}`,
            { timeout: 12_000, headers: { referer: 'https://finance.sina.com.cn' } },
          )
          const arr = parseSinaKlineText(text)
          if (Array.isArray(arr) && arr.length) {
            bars = arr.map(parseSinaBar).filter(Boolean)
            source = `sina:${period}`
            break
          }
        } catch { /* 尝试下一镜像 */ }
      }
    } else if (period === '1d' && norm.tx) {
      try {
        const text = await httpText(`${TX_DAY}${norm.tx},day,,,${count},qfq`, { timeout: 12_000 })
        const data = JSON.parse(text)?.data?.[norm.tx] ?? {}
        const rows = data.qfqday ?? data.day ?? []
        bars = rows.map((row) => ({
          t: `${row[0]} 15:00:00`,
          o: num(row[1]), h: num(row[3]), l: num(row[4]), c: num(row[2]), v: num(row[5]),
        })).filter((b) => b.c !== null)
        source = 'tencent:day'
      } catch { /* 落到腾讯不复权日线 */ }
      if (!bars) {
        // qfq 接口对次新股 / 限频时会回 HTML（实测 2026-12-09 sz301660 上市仅 41 天），
        // 不复权 kline 接口覆盖同一批标的，作为第一备源。
        try {
          const text = await httpText(`${TX_DAY_RAW}${norm.tx},day,,,${count}`, { timeout: 12_000 })
          const rows = JSON.parse(text)?.data?.[norm.tx]?.day ?? []
          bars = rows.map((row) => ({
            t: `${row[0]} 15:00:00`,
            o: num(row[1]), h: num(row[3]), l: num(row[4]), c: num(row[2]), v: num(row[5]),
          })).filter((b) => b.c !== null)
          source = 'tencent:day-raw'
        } catch { /* 落到新浪日线 */ }
      }
      if (!bars && norm.lower) {
        // 新浪限频时返回字面 null / {"__ERROR":..}（非数组），视为空，走完整镜像链。
        const text = await httpText(
          `${SINA_KLINE[0]}?symbol=${norm.lower}&scale=240&ma=no&datalen=${count * 4}`,
          { timeout: 12_000, headers: { referer: 'https://finance.sina.com.cn' } },
        )
        const arr = parseSinaKlineText(text)
        if (Array.isArray(arr)) {
          bars = aggregateDaily(arr.map(parseSinaBar).filter(Boolean))
          source = 'sina:240m→1d'
        }
      }
    }
    if (!bars || !bars.length) throw new Error(`${norm.symbol} ${period} K 线不可用`)
    if (!keepForming) bars = dropFormingBars(bars, period)
    this.barsCache.set(cacheKey, { at: Date.now(), value: bars })
    return bars
  }

  /**
   * 交易时段判断（周一至周五；A 股 9:30–11:30 / 13:00–15:00，
   * 港股 9:30–12:00 / 13:00–16:00，美股按北京时间 21:30–04:00（近似，含冬令时误差），
   * 期货 9:00–10:15 / 10:30–11:30 / 13:30–15:00 + 夜盘 21:00–02:30（跨午夜拆两段；
   * 23:00/01:00 收盘的品种会被多评估，穿越判定对无变化的数据不会误报）。
   * 法定节假日按 2026 年国办安排纳入 isTradingDay（调休补班周六开市）。
   */
  inSession(rawSymbol, at = new Date()) {
    const norm = normalizeSymbol(rawSymbol)
    if (!norm) return true
    const bj = new Date(at.getTime() + 8 * 3_600_000)
    const day = bj.getUTCDay()
    const minutes = bj.getUTCHours() * 60 + bj.getUTCMinutes()
    const mm = dateOfDay(bj)
    const inRanges = (ranges) => day >= 1 && day <= 5 && ranges.some(([a, b]) => minutes >= a && minutes < b)
    // A 股交易日历：WORKDAYS 补班周六开市、HOLIDAYS 休市（见 isTradingDay）。
    switch (norm.kind) {
      case 'A': return isTradingDay(mm) && [[570, 690], [780, 900]].some(([a, b]) => minutes >= a && minutes < b)
      case 'HK': return inRanges([[570, 720], [780, 960]])
      case 'US': return inRanges([[1290, 1440], [0, 240]])
      // CNF：日盘/晚盘（21:00-24:00）限周一至周五；夜盘跨午夜段（00:00-02:30）
      // 单独放行 day 2-6（周六凌晨属周五夜盘），避免周五夜盘跨午夜漏评。
      case 'CNF': {
        if (day >= 1 && day <= 5) {
          return [[540, 615], [630, 690], [810, 900], [1260, 1440], [0, 150]]
            .some(([a, b]) => minutes >= a && minutes < b)
        }
        return day === 6 && minutes >= 0 && minutes < 150
      }
      default: return true
    }
  }
}

function dateOfDay(bj) {
  const y = bj.getUTCFullYear()
  const mo = bj.getUTCMonth() + 1
  const d = bj.getUTCDate()
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

/**
 * 2026 年 A 股休市日（YYYYMMDD）：法定假日中落在工作日的休市日。
 * 来源：国办发明电〔2025〕7号（2026 年部分节假日安排，中国政府网）。
 * 春节按 2026 实际日期 2/15-2/23（旧代码 2/4 前的窗口是错的）。
 * 周末本就休市，不重复列入；交易所周末不开市，故周日补班（1/4、9/20）也不产生交易日。
 */
const HOLIDAYS = new Set([
  '20260101', '20260102',                       // 元旦
  '20260216', '20260217', '20260218', '20260219', '20260220', '20260223', // 春节
  '20260406',                                   // 清明
  '20260501', '20260504', '20260505',           // 劳动节
  '20260619',                                   // 端午
  '20260925',                                   // 中秋
  '20261001', '20261002', '20261005', '20261006', '20261007', // 国庆
])

/** 2026 年调休补班日（周六，交易所开市）：先查 WORKDAYS 再查周末/HOLIDAYS。 */
const WORKDAYS = new Set(['20260214', '20260228', '20260509', '20261010'])

/** 该日期（YYYY-MM-DD）是否为 A 股交易日：补班周六开市；周末与 HOLIDAYS 休市。 */
export function isTradingDay(date) {
  const compact = date.replaceAll('-', '')
  if (WORKDAYS.has(compact)) return true
  const [y, mo, d] = date.split('-').map(Number)
  const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay()
  if (dow === 0 || dow === 6) return false
  return !HOLIDAYS.has(compact)
}

/** 兼容旧调用：YYYY-MM-DD 是否休市日（非交易日）。 */
export function isHolidayDate(date) {
  return !isTradingDay(date)
}

function parseSinaBar(row) {
  const day = String(row.day ?? '')
  // 分钟接口把时间并进 day（'2026-11-23 14:30:00'）；scale=240 的日线只有日期
  // （实测 2026-12-09 sz301660），此时默认按 A 股收盘 15:00 处理。
  const time = String(row.time ?? (day.includes(' ') ? day.slice(11) : day ? '15:00' : ''))
  if (!day || !time) return null
  const bar = {
    t: `${day.slice(0, 10)} ${time.slice(0, 5)}:00`,
    o: num(row.open), h: num(row.high), l: num(row.low), c: num(row.close), v: num(row.volume),
  }
  return bar.o !== null && bar.c !== null && bar.c > 0 ? bar : null
}

const SINA_FUTURES_API = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_FMA=/InnerFuturesNewService.'

/** 新浪国内期货接口（jsonp 包裹的 JSON 数组）。 */
async function sinaFuturesJson(method, symbol, query = '') {
  const url = `${SINA_FUTURES_API}${method}?symbol=${symbol}${query ? `&${query}` : ''}`
  const text = await httpText(url, {
    timeout: 12_000,
    headers: { referer: 'https://finance.sina.com.cn' },
  })
  const m = /\[(?:[\s\S])*\]/.exec(text)
  if (!m) return null
  return JSON.parse(m[0])
}

/** 新浪期货 bar：{ d, o, h, l, c, v }；分钟接口 d 含时刻，日线只有日期。 */
function parseFuturesBar(row) {
  const d = String(row.d ?? '')
  if (!d) return null
  const t = d.length <= 10 ? `${d} 15:00:00` : d.slice(0, 19)
  const bar = { t, o: num(row.o), h: num(row.h), l: num(row.l), c: num(row.c), v: num(row.v) }
  return bar.o !== null && bar.c !== null && bar.c > 0 ? bar : null
}

/** ISO 周标签（周一为一周起点，跨年归属按 ISO 8601）。 */
function isoWeekKey(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`)
  const day = d.getUTCDay() || 7
  d.setUTCDate(d.getUTCDate() + 4 - day)
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7)
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
}

/** 日线聚合为周线 / 月线（mode: '1w' | '1M'）。 */
function aggregateCalendar(daily, mode) {
  const groups = new Map()
  for (const bar of daily) {
    const date = bar.t.slice(0, 10)
    const key = mode === '1w' ? isoWeekKey(date) : date.slice(0, 7)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(bar)
  }
  const out = []
  for (const group of groups.values()) {
    group.sort((a, b) => (a.t < b.t ? -1 : 1))
    out.push({
      t: `${group[group.length - 1].t.slice(0, 10)} 15:00:00`,
      o: group[0].o,
      h: Math.max(...group.map((b) => b.h)),
      l: Math.min(...group.map((b) => b.l)),
      c: group[group.length - 1].c,
      v: group.reduce((sum, b) => sum + (b.v ?? 0), 0),
    })
  }
  return out.sort((a, b) => (a.t < b.t ? -1 : 1))
}

// ---------------------------------------------------------------------------
// 未收盘 bar 裁剪（v0.2.2）：告警基线只允许落在已收盘 bar 上
// ---------------------------------------------------------------------------

/** 未收盘判定宽限：收盘时刻过后再多等一会儿，容忍数据源延迟。 */
export const FORMING_GRACE_MS = 10_000

/**
 * 一根 bar 所属周期的真实收盘时刻（北京时间 → Date）。
 * 分钟 / 日线：t 就是收盘时刻；周线：该 ISO 周的周五 15:00；月线：当月最后一天 15:00。
 */
export function barCloseTime(t, period) {
  const [dayPart, timePart = '15:00'] = String(t).split(' ')
  const [y, mo, da] = dayPart.split('-').map(Number)
  const [hh, mi] = timePart.split(':').map(Number)
  if (period === '1w') {
    const dt = new Date(Date.UTC(y, mo - 1, da))
    const day = dt.getUTCDay() || 7 // 1=周一 … 7=周日
    return new Date(Date.UTC(y, mo - 1, da + (5 - day), 7, 0)) // 周五 15:00 北京 = 07:00 UTC
  }
  if (period === '1M') return new Date(Date.UTC(y, mo, 0, 7, 0)) // 当月最后一天 15:00 北京
  return new Date(Date.UTC(y, mo - 1, da, hh - 8, mi))
}

/** 只保留已收盘的 bar（收盘时刻 + 宽限 ≤ now）。 */
export function dropFormingBars(bars, period, now = Date.now()) {
  return bars.filter((b) => barCloseTime(b.t, period).getTime() + FORMING_GRACE_MS <= now)
}

/** 240 分钟 bar 聚合成日线（按自然日分组）。 */
function aggregateDaily(bars) {
  const byDate = new Map()
  for (const bar of bars) {
    const date = bar.t.slice(0, 10)
    if (!byDate.has(date)) byDate.set(date, [])
    byDate.get(date).push(bar)
  }
  const out = []
  for (const [date, group] of byDate) {
    group.sort((a, b) => (a.t < b.t ? -1 : 1))
    out.push({
      t: `${date} 15:00:00`,
      o: group[0].o,
      h: Math.max(...group.map((g) => g.h)),
      l: Math.min(...group.map((g) => g.l)),
      c: group[group.length - 1].c,
      v: group.reduce((sum, g) => sum + (g.v ?? 0), 0),
    })
  }
  return out.sort((a, b) => (a.t < b.t ? -1 : 1))
}
