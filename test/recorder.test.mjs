/**
 * dsh-market-alert — 录制器测试（lib/recorder.js + datasource 盘口字段）。
 * 运行：node --test test/recorder.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JsonlWriter, Recorder, localDay } from '../lib/recorder.js'
import { parseTencent } from '../lib/datasource.js'
import { normalizeSymbol } from '../lib/datasource.js'

function tmp() { return mkdtempSync(join(tmpdir(), 'rec-test-')) }

test('localDay：按北京时间 YYYYMMDD', () => {
  // 2026-12-09 23:30 +08 = UTC 15:30 同日；UTC 2026-12-09T17:00 = 北京 12-10 凌晨 1 点
  assert.equal(localDay(new Date('2026-12-09T15:30:00Z')), '20261209')
  assert.equal(localDay(new Date('2026-12-09T17:00:00Z')), '20261210')
})

test('JsonlWriter：缓冲满 batch 才落盘，按注入时间分日文件', () => {
  const dir = tmp()
  try {
    const w = new JsonlWriter(dir, 'quotes', { batch: 3 })
    const d1 = new Date('2026-12-08T06:00:00Z')
    const d2 = new Date('2026-12-09T06:00:00Z')
    w.line({ a: 1 }, d1)
    w.line({ a: 2 }, d1)
    assert.equal(readdirSync(dir).length, 0, '未满 batch 不落盘')
    w.line({ a: 3 }, d1) // 满 3 行 → flush 到 12-08 文件
    w.line({ a: 4 }, d2)
    w.flush() // 12-09 文件
    const files = readdirSync(dir).sort()
    assert.deepEqual(files, ['quotes-20261208.jsonl', 'quotes-20261209.jsonl'])
    const lines = readFileSync(join(dir, files[0]), 'utf8').trim().split('\n')
    assert.equal(lines.length, 3)
    assert.equal(JSON.parse(lines[0]).a, 1)
    assert.ok(JSON.parse(lines[0]).ts > 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Recorder.quotes：按 symbol+盘口时间去重，重复不落盘', () => {
  const dir = tmp()
  try {
    const rec = new Recorder({ dir, enabled: true })
    const q = { symbol: '300308.SZ', name: '中际旭创', price: 404.6, prevClose: 417, changePercent: -2.97, book: { time: '20261209145548', bids: [{ p: 404.51, v: 1 }], asks: [{ p: 404.62, v: 5 }] } }
    rec.quotes([q]); rec.quotes([q]); rec.quotes([q])
    rec.stop()
    const f = join(dir, 'quotes-' + localDay() + '.jsonl')
    assert.ok(existsSync(f))
    const lines = readFileSync(f, 'utf8').trim().split('\n')
    assert.equal(lines.length, 1, '重复盘口时间只记一条')
    const row = JSON.parse(lines[0])
    assert.equal(row.symbol, '300308.SZ')
    assert.equal(row.book.bids[0].p, 404.51)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Recorder.bars / feed：dedup 且字段齐全', () => {
  const dir = tmp()
  try {
    const rec = new Recorder({ dir })
    const bar = { symbol: 'sz300006', t: '2026-12-09 14:55:00', o: 9, h: 9.1, l: 8.9, c: 9.05, v: 100 }
    rec.bars([bar, { ...bar }], '5m')
    rec.feed([{ id: 'a', time: '2026-12-09 14:00:00', title: 't', text: '全文', tags: [], entities: [] }])
    rec.feed([{ id: 'a' }])
    rec.stop()
    assert.equal(readdirSync(dir).filter((f) => f.startsWith('bars-')).length, 1)
    const bars = readFileSync(join(dir, `bars-${localDay()}.jsonl`), 'utf8').trim().split('\n')
    assert.equal(bars.length, 1)
    const feeds = readFileSync(join(dir, `feed-${localDay()}.jsonl`), 'utf8').trim().split('\n')
    assert.equal(feeds.length, 1)
    assert.equal(JSON.parse(feeds[0]).text, '全文')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Recorder.alert 登记 + backfillLabels 计算 fwd/MAE/MFE', async () => {
  const dir = tmp()
  try {
    const rec = new Recorder({ dir })
    const barT = '2026-12-08 10:00:00'
    rec.alert({ id: 'al1', ruleId: 'r1', symbol: 'sz300006', barT, at: Date.parse('2026-12-08T02:00:00Z'), price: 10 }, { kind: 'kdj_j_below', period: '5m', threshold: 0 })
    assert.equal(rec.labelQueue.size, 1)
    // 合成 bars：触发 bar 之后 25 根，价格构造出 MAE/MFE 差异
    const bars = [{ t: barT, o: 10, h: 10.1, l: 9.9, c: 10, v: 1 }]
    for (let i = 1; i <= 25; i++) {
      const c = 10 * (1 + (i % 5 === 0 ? 0.02 : -0.01))
      bars.push({ t: `2026-12-08 10:${String(i).padStart(2, '0')}:00`.replace('10:60', '11:00'), o: c, h: c * 1.01, l: c * 0.99, c, v: 1 })
    }
    const n = await rec.backfillLabels(async () => bars, { maxPerCycle: 5 })
    assert.equal(n, 1)
    rec.stop()
    const labels = readFileSync(join(dir, `labels-${localDay()}.jsonl`), 'utf8').trim().split('\n')
    assert.equal(labels.length, 1)
    const row = JSON.parse(labels[0])
    assert.equal(row.alertId, 'al1')
    assert.ok(Number.isFinite(row.fwd5) && Number.isFinite(row.fwd10) && Number.isFinite(row.fwd20))
    assert.ok(row.mae < 0 && row.mfe > 0)
    // 已回填的不再重复
    const n2 = await rec.backfillLabels(async () => bars)
    assert.equal(n2, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('backfillLabels：fwd bar 未走完时跳过，下轮再补', async () => {
  const dir = tmp()
  try {
    const rec = new Recorder({ dir })
    const barT = '2026-12-08 10:00:00'
    rec.alert({ id: 'al2', symbol: 'x', barT, at: 1, price: 10 }, { period: '5m' })
    const short = [{ t: barT, o: 10, h: 10, l: 10, c: 10, v: 1 }, { t: '2026-12-08 10:01:00', o: 10, h: 10, l: 10, c: 10.1, v: 1 }]
    const n = await rec.backfillLabels(async () => short, { horizons: [5] })
    assert.equal(n, 0, 'horizon 未走完不回填')
    assert.equal(rec.labelQueue.size, 1, '留在队列')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Recorder.status：统计与文件清单', () => {
  const dir = tmp()
  try {
    const rec = new Recorder({ dir })
    rec.quotes([{ symbol: 's1', price: 1, book: { time: 't1' } }])
    rec.stop()
    const st = rec.status()
    assert.equal(st.enabled, true)
    assert.equal(st.counts.quotes, 1)
    assert.ok(st.totalBytes > 0)
    assert.ok(st.files.some((f) => f.file.startsWith('quotes-')))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('parseTencent：解析五档盘口/涨跌停/市值/均价/快照时间', () => {
  const f = Array.from({ length: 88 }, () => '')
  f[1] = '中际旭创'; f[3] = '404.60'; f[4] = '417.00'
  f[9] = '404.51'; f[10] = '1'; f[19] = '404.62'; f[20] = '5'
  f[30] = '20261209145548'; f[37] = '1217528'
  f[44] = '4467.93'; f[45] = '4742.95'; f[47] = '500.40'; f[48] = '333.60'; f[51] = '403.53'
  const q = parseTencent(`v_sz300308="${f.join('~')}";`, normalizeSymbol('sz300308'))
  assert.equal(q.price, 404.6)
  assert.equal(q.book.time, '20261209145548')
  assert.equal(q.book.bids[0].p, 404.51)
  assert.equal(q.book.asks[0].v, 5)
  assert.equal(q.book.amount, 1217528)
  assert.equal(q.book.limitUp, 500.4)
  assert.equal(q.book.limitDown, 333.6)
  assert.equal(q.book.avgPrice, 403.53)
  // 短 body（旧测试形态）：book 结构存在但值为 null，不抛
  const legacy = parseTencent('v_sh601688="1~华泰证券~601688~17.23~17.33~17.30~17.40~17.10~601688~...";', normalizeSymbol('601688'))
  assert.ok(legacy)
  assert.equal(legacy.book, null)
})
