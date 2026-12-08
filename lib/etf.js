/**
 * dsh-market-alert — 事件驱动数据层：ETF 名册 / 关键词匹配 / 东财资金流。
 *
 * ETF_ROSTER：主流行业 / 主题 ETF 名册，每项 { symbol, name, sector, keywords[] }。
 * matchEtfs(text)：按关键词命中（大小写不敏感，hits 去重），命中多 keyword 排前。
 * EtfFlowProvider.flow(symbol)：ETF 日 K 资金流，TTL 60s 进程内缓存；东财主源（重试 1 次），
 *   失败切新浪 MoneyFlow.ssl_qsfx_zjlrqs 备源（返回 source:'sina', degraded:true，口径不同）。
 *   东财实测对 fflow/daykline 路径有连接级限频（连续请求后 ECONNRESET），故必须带备源。
 *   GET https://push2.eastmoney.com/api/qt/stock/fflow/daykline/get
 *       ?secid=${market}.${symbol}&fields1=f1,f2,f3,f7&fields2=f51..f65&klt=101&lmt=5
 *   klines[] 每行逗号分隔，顺序与 fields2 一致（实测 2026-12-08 以腾讯行情对照核实）：
 *     f51 日期 | f52 主力净流入 | f53 小单 | f54 中单 | f55 大单 | f56 超大单
 *     f57 主力净占比 | f58 小单占比 | f59 中单占比 | f60 大单占比 | f61 超大单占比
 *     f62 收盘价 | f63 涨跌幅 | f64/f65 保留（返回 0）
 *   market 前缀：51/56/58 开头 → 1（沪），15/16 开头 → 0（深）。
 */

const EM_FLOW = 'https://push2.eastmoney.com/api/qt/stock/fflow/daykline/get'
const SINA_FLOW = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_qsfx_zjlrqs'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
const FLOW_TTL_MS = 60_000
const FLOW_DAYS = 5

const FIELDS1 = 'f1,f2,f3,f7'
const FIELDS2 = ['f51', 'f52', 'f53', 'f54', 'f55', 'f56', 'f57', 'f58', 'f59', 'f60', 'f61', 'f62', 'f63', 'f64', 'f65']

// ---------------------------------------------------------------------------
// 名册
// ---------------------------------------------------------------------------

/** 主流行业 / 主题 ETF 名册（6 位代码）。keywords 用于对快讯正文做主题匹配。 */
export const ETF_ROSTER = Object.freeze([
  { symbol: '512660', name: '军工ETF', sector: '军工', keywords: ['军工', '国防', '航展', '导弹', '武器', '战机'] },
  { symbol: '512480', name: '半导体ETF', sector: '半导体', keywords: ['芯片', '半导体', '晶圆', '光刻'] },
  { symbol: '512010', name: '医药ETF', sector: '医药', keywords: ['医药', '创新药', '医保', '集采'] },
  { symbol: '515030', name: '新能源车ETF', sector: '新能源车', keywords: ['新能源车', '电动车', '锂电池', '动力电池'] },
  { symbol: '515790', name: '光伏ETF', sector: '光伏', keywords: ['光伏', '硅料', '组件', '逆变器'] },
  { symbol: '512690', name: '白酒ETF', sector: '白酒', keywords: ['白酒', '酿酒', '茅台', '五粮液'] },
  { symbol: '512800', name: '银行ETF', sector: '银行', keywords: ['银行', '信贷', '存款利率', '净息差'] },
  { symbol: '512880', name: '证券ETF', sector: '证券', keywords: ['证券', '券商', 'IPO', '两融'] },
  { symbol: '515230', name: '软件ETF', sector: '软件', keywords: ['软件', '操作系统', '信创', '国产化'] },
  { symbol: '512980', name: '传媒ETF', sector: '传媒', keywords: ['传媒', '影视', '广告', '出版'] },
  { symbol: '159869', name: '游戏ETF', sector: '游戏', keywords: ['游戏', '版号', '手游'] },
  { symbol: '512400', name: '有色ETF', sector: '有色金属', keywords: ['黄金', '铜', '铝', '稀土', '有色金属', '锂矿'] },
  { symbol: '515220', name: '煤炭ETF', sector: '煤炭', keywords: ['煤炭', '焦煤', '动力煤'] },
  { symbol: '159870', name: '化工ETF', sector: '化工', keywords: ['化工', '化纤', '钛白粉', '农药'] },
  { symbol: '512200', name: '房地产ETF', sector: '房地产', keywords: ['房地产', '楼市', '限购', '保交楼'] },
  { symbol: '159928', name: '消费ETF', sector: '消费', keywords: ['消费', '家电', '零售', '以旧换新'] },
  { symbol: '159825', name: '农业ETF', sector: '农业', keywords: ['农业', '种业', '粮食', '转基因', '生猪'] },
  { symbol: '159770', name: '机器人ETF', sector: '机器人', keywords: ['机器人', '人形机器人', '减速器', '伺服'] },
  { symbol: '159819', name: '人工智能ETF', sector: '人工智能', keywords: ['人工智能', 'AI', '大模型', '算力', '智算'] },
  { symbol: '159611', name: '电力ETF', sector: '电力', keywords: ['电力', '电网', '特高压', '电价'] },
  { symbol: '515210', name: '钢铁ETF', sector: '钢铁', keywords: ['钢铁', '粗钢', '螺纹钢'] },
  { symbol: '516950', name: '基建ETF', sector: '基建', keywords: ['基建', '基建投资', '水利'] },
  { symbol: '159766', name: '旅游ETF', sector: '旅游', keywords: ['旅游', '免税', '出行', '酒店'] },
  { symbol: '515880', name: '通信ETF', sector: '通信', keywords: ['通信', '5G', '6G', '光模块', '算力网络'] },
  { symbol: '159865', name: '畜牧ETF', sector: '畜牧养殖', keywords: ['畜牧', '养殖', '猪价', '鸡价', '饲料'] },
])

// ---------------------------------------------------------------------------
// 匹配
// ---------------------------------------------------------------------------

/**
 * 文本 → 命中的 ETF 列表：[{ symbol, name, sector, hits:[关键词] }]。
 * 大小写不敏感；hits 去重；无命中的 ETF 不返回；按 hits 数降序、再按名册顺序。
 * 单字关键词（铜/铝）按子串命中，调用方可按 hits 数加权。
 */
export function matchEtfs(text) {
  const lower = String(text ?? '').toLowerCase()
  if (!lower.trim()) return []
  const out = []
  for (const etf of ETF_ROSTER) {
    const hits = []
    for (const kw of etf.keywords) {
      const k = kw.toLowerCase()
      if (!k) continue
      if (lower.includes(k) && !hits.includes(kw)) hits.push(kw)
    }
    if (hits.length) out.push({ symbol: etf.symbol, name: etf.name, sector: etf.sector, hits })
  }
  return out.sort((a, b) => b.hits.length - a.hits.length)
}

/** 名册查询：symbol → 条目（去前缀，大小写不敏感）；未收录返回 null。 */
export function findEtf(symbol) {
  const digits = String(symbol ?? '').toUpperCase().replace(/^(SH|SZ)\.?/, '').replace(/\.(SH|SZ)$/i, '')
  return ETF_ROSTER.find((e) => e.symbol === digits) ?? null
}

/** 东财 secid 前缀：51/56/58 → 1（沪），15/16 → 0（深）；其他按首 digit 5→1，1→0 兜底。 */
export function eastmoneyMarket(symbol) {
  const digits = String(symbol ?? '').replace(/\D/g, '').padStart(6, '0')
  if (/^(51|56|58)/.test(digits)) return 1
  if (/^(15|16)/.test(digits)) return 0
  return digits.startsWith('5') ? 1 : 0
}

// ---------------------------------------------------------------------------
// 资金流
// ---------------------------------------------------------------------------

const num = (v) => {
  const n = Number(String(v ?? '').replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}

/**
 * 纯函数：东财 fflow/daykline 响应 → { symbol, name, days:[{ date, mainNet, pct, close }], todayMainNet }。
 * 行字段按 fields2 顺序映射（默认 FIELDS2）；klines 为空 / data 缺失时 days=[]、todayMainNet=null。
 */
export function parseEtfFlow(json, roster = ETF_ROSTER, fields2 = FIELDS2) {
  const data = json?.data ?? json?.result?.data
  const symbol = data?.code ?? json?.symbol ?? null
  const entry = symbol ? roster.find((e) => e.symbol === String(symbol)) : null
  const klines = Array.isArray(data?.klines) ? data.klines : []
  const idx = Object.fromEntries(fields2.map((f, i) => [f, i]))
  const pick = (row, f) => row[idx[f]]

  const days = klines.map((line) => {
    const row = String(line).split(',')
    return {
      date: pick(row, 'f51') ?? null,
      mainNet: num(pick(row, 'f52')),
      smallNet: num(pick(row, 'f53')),
      midNet: num(pick(row, 'f54')),
      bigNet: num(pick(row, 'f55')),
      superNet: num(pick(row, 'f56')),
      mainPct: num(pick(row, 'f57')),
      close: num(pick(row, 'f62')),
      pct: num(pick(row, 'f63')),
    }
  })
  const last = days[days.length - 1] ?? null
  return {
    symbol: symbol ? String(symbol) : null,
    name: entry?.name ?? data?.name ?? null,
    sector: entry?.sector ?? null,
    days,
    todayMainNet: last?.mainNet ?? null,
    todayPct: last?.pct ?? null,
  }
}

/**
 * 纯函数：新浪 MoneyFlow.ssl_qsfx_zjlrqs（个股/ETF 资金流向日序列）→ 同 parseEtfFlow 形状。
 * 字段：opendate 日期 | trade 收盘价 | changeratio 涨跌幅(小数) | netamount 主力净流入 | ratioamount 主力净占比(小数)
 *       r0_net 超大单净额。新浪「主力」口径与东财不同，调用方据 source 区分。
 * 接口返回新→旧（sort=opendate&asc=0），本函数翻成旧→新与东财一致，days 最新一行在末尾。
 */
export function parseSinaFlow(json, roster = ETF_ROSTER, { symbol = null } = {}) {
  const list = Array.isArray(json) ? json : Array.isArray(json?.result?.data) ? json.result.data : []
  const sym = symbol ? String(symbol) : null
  const entry = sym ? roster.find((e) => e.symbol === sym) ?? null : null
  const days = list
    .filter((r) => r && typeof r === 'object')
    .map((r) => ({
      date: r.opendate ?? null,
      mainNet: num(r.netamount),
      superNet: num(r.r0_net),
      mainPct: num(r.ratioamount) === null ? null : Math.round(num(r.ratioamount) * 10_000) / 100,
      close: num(r.trade),
      pct: num(r.changeratio) === null ? null : Math.round(num(r.changeratio) * 10_000) / 100,
    }))
    .reverse()
  const last = days[days.length - 1] ?? null
  return {
    symbol: sym,
    name: entry?.name ?? null,
    sector: entry?.sector ?? null,
    days,
    todayMainNet: last?.mainNet ?? null,
    todayPct: last?.pct ?? null,
  }
}

// ---------------------------------------------------------------------------
// Provider：东财主源 → 新浪备源，TTL 60s 进程内缓存
// ---------------------------------------------------------------------------

async function fetchJsonWithTimeout(fetchImpl, url, headers, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { headers, signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

export class EtfFlowProvider {
  constructor({ logger = console, fetchImpl = fetch } = {}) {
    this.logger = logger
    this.fetchImpl = fetchImpl
    this.cache = new Map() // symbol → { at, value }
  }

  #cached(symbol) {
    const hit = this.cache.get(symbol)
    if (!hit) return null
    if (Date.now() - hit.at > FLOW_TTL_MS) {
      this.cache.delete(symbol)
      return null
    }
    return hit.value
  }

  /** 东财主源：失败重试 1 次（间隔 300ms）。 */
  async #fromEastmoney(digits) {
    const url = `${EM_FLOW}?secid=${eastmoneyMarket(digits)}.${digits}&fields1=${FIELDS1}&fields2=${FIELDS2.join(',')}&klt=101&lmt=${FLOW_DAYS}`
    const headers = { 'user-agent': UA, referer: 'https://data.eastmoney.com/' }
    let lastError
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt) await new Promise((r) => setTimeout(r, 300))
      try {
        const json = await fetchJsonWithTimeout(this.fetchImpl, url, headers, 8_000)
        if (!json || json.rc !== 0 || !json.data || !Array.isArray(json.data.klines)) {
          throw new Error(`响应异常 rc=${json?.rc} data=${json?.data ? 'ok' : 'null'}`)
        }
        return { ...parseEtfFlow(json), source: 'eastmoney', degraded: false }
      } catch (error) {
        lastError = error
      }
    }
    throw new Error(`eastmoney fflow：${lastError?.cause?.code ?? lastError?.message ?? lastError}`)
  }

  /** 新浪备源：口径不同（见 parseSinaFlow），标记 source:'sina', degraded:true。 */
  async #fromSina(digits) {
    const code = `${eastmoneyMarket(digits) === 1 ? 'sh' : 'sz'}${digits}`
    const url = `${SINA_FLOW}?page=1&num=${FLOW_DAYS}&sort=opendate&asc=0&daima=${code}`
    const json = await fetchJsonWithTimeout(this.fetchImpl, url, { 'user-agent': UA, referer: 'https://finance.sina.com.cn/' }, 8_000)
    const value = parseSinaFlow(json, ETF_ROSTER, { symbol: digits })
    if (value.days.length === 0) throw new Error('新浪资金流返回空序列')
    return { ...value, source: 'sina', degraded: true }
  }

  /**
   * 返回 { symbol, name, sector, days:[{ date, mainNet, pct, close, ... }], todayMainNet, todayPct, source, degraded, cached }。
   * 东财失败自动切新浪备源（degraded=true）；两者都失败抛错由调用方处理。
   */
  async flow(symbol) {
    const digits = String(symbol ?? '').replace(/\D/g, '')
    if (!/^\d{6}$/.test(digits)) throw new Error(`ETF 代码无效：${symbol}`)
    const hit = this.#cached(digits)
    if (hit) return { ...hit, cached: true }

    let value
    try {
      value = await this.#fromEastmoney(digits)
    } catch (error) {
      this.logger.warn?.(`[market-alert] eastmoney fflow 失败，切新浪备源 ${digits}：${error.message ?? error}`)
      value = await this.#fromSina(digits)
    }
    this.cache.set(digits, { at: Date.now(), value })
    return { ...value, cached: false }
  }
}

export { FLOW_TTL_MS, FLOW_DAYS, FIELDS2 }
