/**
 * dsh-market-alert — 数据录制器（v0.8.0）。
 *
 * 目标：把已在获取的行情/K线/快讯/告警数据以 append-only JSONL 落盘到
 *   ~/.dsh/market-alert/record/
 * 按「类型-日期」分文件（quotes-20261209.jsonl 等），缓冲批量刷写。
 * 这些数据源回看窗口有限（新浪分钟线 1970 根 ≈ 44 天），录制是唯一能
 * 随时间增值的资产；所有文件互为独立，可单独删除/压缩。
 *
 * 设计约束：
 *   - 永不抛错：录制失败只 warn，绝不影响告警引擎与 UI；
 *   - 写放大最小：内存缓冲，满 200 行或 flush() 时一次性 append；
 *   - 去重：quotes 按盘口时间戳去重（多路轮询共用），bars 按 (symbol,t) 去重；
 *   - 标签回填：告警触发后在内存登记，待未来 bar 可得时自动补 fwd 收益与 MAE/MFE。
 */

import { appendFileSync, mkdirSync, readdirSync, statSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const RECORD_DIR = join(homedir(), '.dsh', 'market-alert', 'record')

/** 北京时间 YYYYMMDD（录制按 A 股交易日分文件）。接受 Date / 时间戳数字 / ISO 字符串。 */
export function localDay(at = new Date()) {
  const d = at instanceof Date ? at : new Date(at)
  if (Number.isNaN(d.getTime())) d.setTime(Date.now())
  const bj = new Date(d.getTime() + 8 * 3_600_000)
  const p = (n) => String(n).padStart(2, '0')
  return `${bj.getUTCFullYear()}${p(bj.getUTCMonth() + 1)}${p(bj.getUTCDate())}`
}

/** 追加式 JSONL 写手：按日分文件 + 缓冲。dir 可注入（测试用）。 */
export class JsonlWriter {
  constructor(dir, kind, { batch = 200 } = {}) {
    this.dir = dir
    this.kind = kind
    this.batch = batch
    this.buf = []
    this.day = null
    this.lines = 0
    this.errors = 0
  }

  /** 写一行；at 可注入时间（测试用）。失败计数不抛。 */
  line(obj, at = new Date()) {
    const day = localDay(at)
    if (day !== this.day) this.flush()
    this.day = day
    try {
      this.buf.push(JSON.stringify({ ts: Date.now(), ...obj }))
      this.lines += 1
    } catch { this.errors += 1; return }
    if (this.buf.length >= this.batch) this.flush()
  }

  /** 把缓冲刷到当日文件。 */
  flush() {
    if (!this.buf.length) return
    const rows = this.buf
    this.buf = []
    try {
      mkdirSync(this.dir, { recursive: true })
      appendFileSync(join(this.dir, `${this.kind}-${this.day}.jsonl`), rows.join('\n') + '\n', 'utf8')
    } catch { this.errors += rows.length }
  }
}

/**
 * 数据录制器。构造可注入 dir（测试）与 now()（测试）。
 * 所有方法 fire-and-forget：内部 try/catch，绝不向调用方抛错。
 */
export class Recorder {
  constructor({ logger = console, dir = RECORD_DIR, enabled = true } = {}) {
    this.logger = logger
    this.dir = dir
    this.enabled = enabled !== false
    this.startedAt = Date.now()
    this.writers = {
      quotes: new JsonlWriter(dir, 'quotes'),
      bars: new JsonlWriter(dir, 'bars'),
      feed: new JsonlWriter(dir, 'feed'),
      alerts: new JsonlWriter(dir, 'alerts'),
      etfflow: new JsonlWriter(dir, 'etfflow'),
      labels: new JsonlWriter(dir, 'labels'),
    }
    this.dedup = { quoteKey: new Set(), barKey: new Set(), feedId: new Set() }
    this.counts = { quotes: 0, bars: 0, feed: 0, alerts: 0, etfflow: 0, labels: 0 }
    // 告警标签登记：alertId → { symbol, period, barT, price, at }；labelsDone 集合防重
    this.labelQueue = new Map()
    this.labelsDone = new Set()
    this.registryFile = join(dir, 'labels-registry.json')
    this.#loadRegistry()
  }

  #loadRegistry() {
    try {
      if (!existsSync(this.registryFile)) return
      const reg = JSON.parse(readFileSync(this.registryFile, 'utf8'))
      for (const [id, v] of Object.entries(reg.queue ?? {})) this.labelQueue.set(id, v)
      for (const id of reg.done ?? []) this.labelsDone.add(id)
    } catch { /* 注册表损坏则重建 */ }
  }

  #saveRegistry() {
    try {
      mkdirSync(this.dir, { recursive: true })
      writeFileSync(this.registryFile, JSON.stringify({
        queue: Object.fromEntries(this.labelQueue),
        done: [...this.labelsDone].slice(-2000),
      }), 'utf8')
    } catch { /* 非关键 */ }
  }

  #log(logger, msg) { try { logger?.warn?.(`[market-alert] recorder: ${msg}`) } catch { /* 忽略 */ } }

  /**
   * 记录行情快照（含五档盘口）。按 symbol+盘口时间戳 去重。
   * q 形如 parseTencent 输出 + book 字段（可选）。
   */
  quotes(list) {
    if (!this.enabled) return
    try {
      for (const q of Array.isArray(list) ? list : []) {
        if (!q?.symbol || !Number.isFinite(q.price)) continue
        const key = `${q.symbol}|${q.book?.time ?? q.at ?? ''}`
        if (this.dedup.quoteKey.has(key)) continue
        this.dedup.quoteKey.add(key)
        if (this.dedup.quoteKey.size > 5000) this.dedup.quoteKey.clear() // 防无界增长
        this.writers.quotes.line({
          symbol: q.symbol, name: q.name, price: q.price, prevClose: q.prevClose ?? null,
          changePercent: q.changePercent ?? null, volume: q.volume ?? null,
          turnoverRate: q.turnoverRate ?? null, volumeRatio: q.volumeRatio ?? null,
          book: q.book ?? null,
        })
        this.counts.quotes += 1
      }
    } catch (e) { this.#log(this.logger, `quotes: ${e?.message ?? e}`) }
  }

  /** 记录已收盘 bar。dedup：symbol|period|t。 */
  bars(rows, period) {
    if (!this.enabled) return
    try {
      for (const b of Array.isArray(rows) ? rows : []) {
        if (!b?.t || !Number.isFinite(b.c)) continue
        const sym = b.symbol ?? '?'
        const key = `${sym}|${period}|${b.t}`
        if (this.dedup.barKey.has(key)) continue
        this.dedup.barKey.add(key)
        if (this.dedup.barKey.size > 20000) this.dedup.barKey.clear()
        this.writers.bars.line({ symbol: sym, period, t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v })
        this.counts.bars += 1
      }
    } catch (e) { this.#log(this.logger, `bars: ${e?.message ?? e}`) }
  }

  /** 记录快讯全量原文（含 text；store 只留 300 条，这里留全文）。 */
  feed(events) {
    if (!this.enabled) return
    try {
      for (const ev of Array.isArray(events) ? events : []) {
        if (!ev?.id || this.dedup.feedId.has(String(ev.id))) continue
        this.dedup.feedId.add(String(ev.id))
        if (this.dedup.feedId.size > 20000) this.dedup.feedId.clear()
        this.writers.feed.line({
          id: String(ev.id), time: ev.time ?? '', timeMs: ev.timeMs ?? null,
          title: ev.title ?? '', text: ev.text ?? ev.title ?? '',
          tags: ev.tags ?? [], entities: ev.entities ?? [], etfs: ev.etfs ?? [],
        })
        this.counts.feed += 1
      }
    } catch (e) { this.#log(this.logger, `feed: ${e?.message ?? e}`) }
  }

  /** 记录告警触发 + 规则上下文，并登记标签回填队列。 */
  alert(event, rule) {
    if (!this.enabled) return
    try {
      const id = String(event?.id ?? `${event?.ruleId}|${event?.at ?? ''}`)
      this.writers.alerts.line({
        id, ruleId: event?.ruleId ?? null, symbol: event?.symbol ?? null, name: event?.name ?? null,
        summary: event?.summary ?? '', detail: event?.detail ?? '', value: event?.value ?? null,
        barT: event?.barT ?? null, at: event?.at ?? Date.now(),
        rule: rule ? { kind: rule.kind, period: rule.period, threshold: rule.threshold, mode: rule.mode, cooldownMin: rule.cooldownMin ?? null } : null,
      })
      this.counts.alerts += 1
      if (event?.symbol && event?.barT && Number.isFinite(event?.at)) {
        this.labelQueue.set(id, { symbol: event.symbol, period: rule?.period ?? '5m', barT: event.barT, price: event?.price ?? null, at: event.at })
        this.#saveRegistry()
      }
    } catch (e) { this.#log(this.logger, `alert: ${e?.message ?? e}`) }
  }

  /** 记录 ETF 资金流整表（每日价值高、体量小）。 */
  etfFlow(rows) {
    if (!this.enabled) return
    try {
      for (const r of Array.isArray(rows) ? rows : []) {
        if (!r?.symbol) continue
        this.writers.etfflow.line({
          symbol: r.symbol, name: r.name ?? null, sector: r.sector ?? null,
          todayMainNet: r.todayMainNet ?? null, todayPct: r.todayPct ?? null,
          source: r.source ?? null, degraded: r.degraded ?? null,
          days: Array.isArray(r.days) ? r.days.slice(-6) : undefined,
        })
        this.counts.etfflow += 1
      }
    } catch (e) { this.#log(this.logger, `etfFlow: ${e?.message ?? e}`) }
  }

  /**
   * 标签回填：对登记的告警，若触发时刻的 fwdHorizon 根 bar 已收盘，
   * 计算 fwd 5/10/20 收益与 20 根内 MAE/MFE（相对触发价，%），写 labels 文件。
   * fetchBars(symbol, period, count) 由调用方注入（provider.bars 的适配）。
   * 返回本轮回填条数。
   */
  async backfillLabels(fetchBars, { maxPerCycle = 10, horizons = [5, 10, 20] } = {}) {
    if (!this.enabled) return 0
    const maxH = Math.max(...horizons)
    let done = 0
    for (const [id, q] of [...this.labelQueue]) {
      if (done >= maxPerCycle) break
      if (this.labelsDone.has(id)) { this.labelQueue.delete(id); continue }
      try {
        const bars = await fetchBars(q.symbol, q.period, 400)
        if (!Array.isArray(bars) || !bars.length) continue
        const idx = bars.findIndex((b) => b.t === q.barT)
        if (idx === -1 || idx + maxH >= bars.length) continue // 还没走完，等下轮
        const base = q.price && Number.isFinite(q.price) ? q.price : bars[idx].c
        const window = bars.slice(idx + 1, idx + 1 + maxH)
        const fwd = {}
        for (const h of horizons) {
          if (idx + h < bars.length) fwd[`fwd${h}`] = +(((bars[idx + h].c / base) - 1) * 100).toFixed(4)
        }
        const mae = +((Math.min(...window.map((b) => b.l)) / base - 1) * 100).toFixed(4)
        const mfe = +((Math.max(...window.map((b) => b.h)) / base - 1) * 100).toFixed(4)
        this.writers.labels.line({ alertId: id, symbol: q.symbol, period: q.period, barT: q.barT, base, ...fwd, mae, mfe })
        this.counts.labels += 1
        this.labelsDone.add(id)
        this.labelQueue.delete(id)
        done += 1
      } catch (e) { this.#log(this.logger, `label ${id}: ${e?.message ?? e}`) }
    }
    if (done) this.#saveRegistry()
    return done
  }

  /** 状态：开关、目录文件清单（大小/行数近似）、内存计数。 */
  status() {
    const files = []
    try {
      if (existsSync(this.dir)) {
        for (const f of readdirSync(this.dir)) {
          const full = join(this.dir, f)
          const st = statSync(full)
          if (st.isFile()) files.push({ file: f, bytes: st.size })
        }
        files.sort((a, b) => (a.file < b.file ? -1 : 1))
      }
    } catch { /* 目录不可读时返回空清单 */ }
    return {
      enabled: this.enabled, dir: this.dir, startedAt: this.startedAt,
      counts: { ...this.counts }, pendingLabels: this.labelQueue.size,
      files: files.slice(-60), totalBytes: files.reduce((s, f) => s + f.bytes, 0),
    }
  }

  /** 停止：刷全部缓冲。 */
  stop() {
    for (const w of Object.values(this.writers)) w.flush()
  }
}
