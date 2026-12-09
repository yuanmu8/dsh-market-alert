/**
 * dsh-market-alert — 事件驱动数据层：新浪财经 7x24 全球快讯。
 *
 * GET https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=N&zhibo_id=152
 * 需带 user-agent 与 referer https://finance.sina.com.cn/，否则 403。
 * 响应：result.data.feed.list[]，每项 { id, create_time, rich_text, tag:[{id,name}], ext:'<JSON 字符串>' }。
 *   注意：实测 id 字段名为 `id`（无 docid），解析时两者兼容。
 *   ext.stocks[] = { market, symbol, key, hot }，其中 key 为实体中文名（如「伊朗」「石油」），
 *   symbol 为新浪内部代码（如 fx_shsusdirr / hf_cl / sz300750），并非都是 A 股代码。
 */

const SINA_FEED = 'https://zhibo.sina.com.cn/api/zhibo/feed'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

const TITLE_MAX = 200

/** 去 html 标签 + 解码常见实体 + 压空白；超长截断（截 max=TITLE_MAX 字符；录制器传更大值取全文）。 */
export function stripHtml(html, max = TITLE_MAX) {
  const text = String(html ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > max ? text.slice(0, max) : text
}

/** 解析 ext（JSON 字符串或已解析对象）；损坏 / 非对象 → { entities: [] }。 */
export function parseSinaExt(ext) {
  if (!ext) return []
  let obj = ext
  if (typeof ext === 'string') {
    try {
      obj = JSON.parse(ext)
    } catch {
      return []
    }
  }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.stocks)) return []
  return obj.stocks
    .filter((s) => s && typeof s === 'object')
    .map((s) => ({ key: s.key ?? '', symbol: s.symbol ?? '', market: s.market ?? undefined }))
    .filter((s) => s.key || s.symbol)
}

function toTimeMs(time) {
  // create_time 为北京时间 'YYYY-MM-DD HH:mm:ss'，无时区标记；按本地时间解析后统一比较即可。
  const ms = new Date(String(time).replace(' ', 'T')).getTime()
  return Number.isFinite(ms) ? ms : 0
}

/**
 * 纯函数：新浪 feed 原始 JSON → 标准事件数组（新→旧）。
 * 每项：{ id, time, title, tags:string[], entities:[{ key, symbol }] }
 */
export function parseSinaFeed(json) {
  const list = json?.result?.data?.feed?.list
  if (!Array.isArray(list)) return []
  const events = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const rawId = item.docid ?? item.id
    if (rawId === undefined || rawId === null) continue
    const text = stripHtml(item.rich_text, 2000) // 全文（≤2000 字）供录制器存档
    const title = text.length > TITLE_MAX ? text.slice(0, TITLE_MAX) : text
    if (!title) continue
    const tags = Array.isArray(item.tag)
      ? item.tag.map((t) => (t && typeof t === 'object' ? t.name : t)).filter((n) => typeof n === 'string' && n)
      : []
    events.push({
      id: String(rawId),
      time: item.create_time ?? '',
      timeMs: toTimeMs(item.create_time),
      title,
      text,
      tags,
      entities: parseSinaExt(item.ext),
    })
  }
  return events.sort((a, b) => b.timeMs - a.timeMs)
}

export class NewsProvider {
  constructor({ logger = console } = {}) {
    this.logger = logger
  }

  /** 拉取最新 limit 条快讯（新→旧）。失败抛错由调用方处理。 */
  async latest({ limit = 30, fetchImpl = fetch } = {}) {
    const size = Math.min(Math.max(Number(limit) || 30, 1), 100)
    const url = `${SINA_FEED}?page=1&page_size=${size}&zhibo_id=152`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8_000)
    let res
    try {
      res = await fetchImpl(url, {
        headers: { 'user-agent': UA, referer: 'https://finance.sina.com.cn/', accept: 'application/json, text/plain, */*' },
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
    if (!res.ok) throw new Error(`sina 7x24 HTTP ${res.status}`)
    let json
    try {
      json = await res.json()
    } catch (error) {
      throw new Error(`sina 7x24 响应非 JSON：${error.message ?? error}`)
    }
    const events = parseSinaFeed(json)
    if (!Array.isArray(json?.result?.data?.feed?.list)) {
      throw new Error('sina 7x24 响应结构异常：缺少 result.data.feed.list')
    }
    return events.slice(0, size)
  }
}
