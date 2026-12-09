/**
 * news：parseSinaFeed 纯函数 + NewsProvider.latest（mock fetch）+ store feed 存储。
 * 样例取自 2026-12-08 实拉响应（脱敏：删去 creator 等内部字段）。
 * 运行：node --test test/news.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseSinaFeed, parseSinaExt, stripHtml, NewsProvider } from '../lib/news.js'

const SAMPLE = {
  result: {
    status: { code: 0 },
    data: {
      feed: {
        list: [
          {
            id: 5266260,
            zhibo_id: 152,
            type: 0,
            rich_text: '美国财长贝森特：伊朗没有在途石油。',
            create_time: '2026-12-08 22:41:39',
            update_time: '2026-12-08 22:41:39',
            tag: [{ id: '9', name: '焦点' }, { id: '102', name: '国际' }],
            ext: '{"stocks":[{"market":"foreign","symbol":"fx_shsusdirr","key":"伊朗","hot":23},{"market":"global","symbol":"hf_cl","key":"石油","hot":2995},{"market":"commodity","symbol":"nf_sc0","key":"石油","hot":170}],"needPushWB":false,"needCMSLink":true,"needCalender":false,"terms":[]}',
          },
          {
            id: 5266258,
            zhibo_id: 152,
            type: 0,
            rich_text: '【<b>财政部</b>：1-11月&nbsp;证券交易印花税 &amp; 收入增长】<a href="x">详情</a>',
            create_time: '2026-12-08 22:41:22',
            tag: [{ id: '9', name: '焦点' }],
            ext: '{broken json',
          },
          {
            id: 5266257,
            zhibo_id: 152,
            type: 0,
            rich_text: '<span></span>',
            create_time: '2026-12-08 22:40:00',
            tag: [],
            ext: '',
          },
          { id: null, rich_text: '无 id 的脏数据应被丢弃', create_time: '2026-12-08 22:39:00', tag: [], ext: '' },
        ],
      },
    },
  },
}

test('stripHtml：去标签、解实体、压空白、截 200', () => {
  assert.equal(stripHtml('<b>财政部</b>：1-11月&nbsp;印花税 &amp; 收入'), '财政部：1-11月 印花税 & 收入')
  assert.equal(stripHtml(`<a href="x">详情</a>`), '详情')
  assert.equal(stripHtml('x'.repeat(300)).length, 200)
  assert.equal(stripHtml(null), '')
})

test('parseSinaExt：JSON 字符串解析 / 损坏降级为 [] / 已解析对象', () => {
  const ents = parseSinaExt(SAMPLE.result.data.feed.list[0].ext)
  assert.deepEqual(ents.map((e) => e.key), ['伊朗', '石油', '石油'])
  assert.equal(ents[0].symbol, 'fx_shsusdirr')
  assert.deepEqual(parseSinaExt('{broken json'), [])
  assert.deepEqual(parseSinaExt(''), [])
  assert.deepEqual(parseSinaExt('{"stocks":"nope"}'), [])
  assert.deepEqual(parseSinaExt({ stocks: [{ key: '黄金', symbol: 'hf_gc' }] }), [{ key: '黄金', symbol: 'hf_gc', market: undefined }])
})

test('parseSinaFeed：字段映射、去 html、tags、entities、过滤脏数据、新→旧排序', () => {
  const events = parseSinaFeed(SAMPLE)
  assert.equal(events.length, 2, '空正文与无 id 项应被丢弃')
  assert.deepEqual(events[0], {
    id: '5266260',
    time: '2026-12-08 22:41:39',
    timeMs: Date.parse('2026-12-08T22:41:39'),
    title: '美国财长贝森特：伊朗没有在途石油。',
    text: '美国财长贝森特：伊朗没有在途石油。',
    tags: ['焦点', '国际'],
    entities: [
      { key: '伊朗', symbol: 'fx_shsusdirr', market: 'foreign' },
      { key: '石油', symbol: 'hf_cl', market: 'global' },
      { key: '石油', symbol: 'nf_sc0', market: 'commodity' },
    ],
  })
  assert.equal(events[1].id, '5266258')
  assert.equal(events[1].title, '【财政部：1-11月 证券交易印花税 & 收入增长】详情')
  assert.deepEqual(events[1].entities, [], 'ext 损坏降级为 []')
  assert.deepEqual(events[1].tags, ['焦点'])
  // 乱序输入也应按时间新→旧
  const shuffled = { result: { data: { feed: { list: [SAMPLE.result.data.feed.list[1], SAMPLE.result.data.feed.list[0]] } } } }
  assert.deepEqual(parseSinaFeed(shuffled).map((e) => e.id), ['5266260', '5266258'])
})

test('parseSinaFeed：结构缺失返回 []', () => {
  assert.deepEqual(parseSinaFeed(null), [])
  assert.deepEqual(parseSinaFeed({ result: { data: {} } }), [])
  assert.deepEqual(parseSinaFeed({ result: { data: { feed: { list: 'x' } } } }), [])
})

test('parseSinaFeed：兼容 docid 字段名', () => {
  const one = parseSinaFeed({ result: { data: { feed: { list: [{ docid: 7, rich_text: 'a', create_time: '2026-12-08 10:00:00', tag: [], ext: '' }] } } } })
  assert.equal(one[0].id, '7')
})

// ---------------------------------------------------------------------------
// NewsProvider.latest（mock fetch）
// ---------------------------------------------------------------------------

function mockFetchRecorder(response, capture) {
  return async (url, init) => {
    capture.url = url
    capture.headers = init.headers
    return response
  }
}

test('NewsProvider.latest：URL、headers、默认 limit、返回新→旧', async () => {
  const cap = {}
  const provider = new NewsProvider({ logger: { warn() {} } })
  const events = await provider.latest({ fetchImpl: mockFetchRecorder({ ok: true, status: 200, json: async () => SAMPLE }, cap) })
  assert.equal(cap.url, 'https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=30&zhibo_id=152')
  assert.match(cap.headers['user-agent'], /Mozilla/)
  assert.equal(cap.headers.referer, 'https://finance.sina.com.cn/')
  assert.deepEqual(events.map((e) => e.id), ['5266260', '5266258'])
})

test('NewsProvider.latest：limit 透传 page_size 且上限 100；HTTP 错误 / 非 JSON / 结构异常 抛错', async () => {
  const provider = new NewsProvider({ logger: { warn() {} } })
  const cap = {}
  await provider.latest({ limit: 500, fetchImpl: mockFetchRecorder({ ok: true, status: 200, json: async () => SAMPLE }, cap) })
  assert.match(cap.url, /page_size=100&/)

  await assert.rejects(
    () => provider.latest({ fetchImpl: async () => ({ ok: false, status: 403 }) }),
    /HTTP 403/,
  )
  await assert.rejects(
    () => provider.latest({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new Error('Unexpected token') } }) }),
    /非 JSON/,
  )
  await assert.rejects(
    () => provider.latest({ fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ foo: 1 }) }) }),
    /结构异常/,
  )
})

// ---------------------------------------------------------------------------
// store feed：去重 / 排序 / cap / enrich / listEvents / 向后兼容
// ---------------------------------------------------------------------------

async function freshStore(preState) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-market-alert-feed-'))
  const prev = process.env.USERPROFILE
  process.env.USERPROFILE = home
  if (preState) {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const dir = join(home, '.dsh', 'market-alert')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'state.json'), JSON.stringify(preState), 'utf8')
  }
  try {
    const mod = await import(`../lib/store.js?feed=${Date.now()}-${Math.random()}`)
    const store = new mod.StateStore({ logger: { warn() {} } })
    return { store, mod, cleanup: () => { process.env.USERPROFILE = prev; rmSync(home, { recursive: true, force: true }) } }
  } catch (error) {
    process.env.USERPROFILE = prev
    throw error
  }
}

test('store：旧 state.json 无 feed 字段时补默认 { events:[], lastId:null }', async () => {
  const { store, cleanup } = await freshStore({ version: 1, watchlist: [], rules: [], states: {}, events: [], settings: {} })
  try {
    assert.deepEqual(store.state.feed, { events: [], lastId: null })
    assert.deepEqual(store.listEvents(), [])
    assert.equal(store.addFeedEvents([]).added, 0)
    assert.equal(store.addFeedEvents(null).added, 0)
  } finally {
    cleanup()
  }
})

test('store feed：按 id 去重、新→旧排序、lastId 推进、持久化后重载仍在', async () => {
  const { store, mod, cleanup } = await freshStore()
  try {
    const events = parseSinaFeed(SAMPLE)
    const r1 = store.addFeedEvents(events)
    assert.equal(r1.added, 2)
    assert.deepEqual(r1.fresh.map((e) => e.id), ['5266260', '5266258'])
    assert.equal(store.state.feed.lastId, '5266260')

    // 再次追加（含重复 + 一条更新的）
    const newer = { id: '5266270', time: '2026-12-08 22:45:00', title: '更新的一条', tags: [], entities: [] }
    const r2 = store.addFeedEvents([newer, events[1], events[0]])
    assert.equal(r2.added, 1, '重复 id 不重复入库')
    assert.deepEqual(store.listEvents().map((e) => e.id), ['5266270', '5266260', '5266258'])
    assert.equal(store.state.feed.lastId, '5266270')

    // 持久化：同目录重新加载
    const again = new mod.StateStore({ logger: { warn() {} } })
    assert.deepEqual(again.listEvents().map((e) => e.id), ['5266270', '5266260', '5266258'])
    assert.equal(again.state.feed.lastId, '5266270')
  } finally {
    cleanup()
  }
})

test('store feed：cap 300，裁掉最旧；乱序输入先排再裁', async () => {
  const { store, cleanup } = await freshStore()
  try {
    const bulk = Array.from({ length: 320 }, (_, i) => ({
      id: String(1000 + i),
      time: `2026-12-08 ${String(Math.floor(i / 60) % 24).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`,
      title: `e${i}`,
      tags: [],
      entities: [],
    })).reverse()
    const r = store.addFeedEvents(bulk)
    assert.equal(r.added, 320)
    assert.equal(store.state.feed.events.length, 300)
    // 乱序输入先按时间排序再裁：最新 i=319 在头，最旧 i=0..19 被裁掉，尾部应为 i=20
    assert.equal(store.state.feed.events[0].id, '1319')
    assert.equal(store.state.feed.events.at(-1).id, '1020')
    assert.equal(store.state.feed.lastId, '1319')
    // 更旧的事件追加后排到最尾并立即被裁掉：长度不变，尾部仍是 i=20
    const r2 = store.addFeedEvents([{ id: '1', time: '2026-12-01 00:00:00', title: 'old', tags: [], entities: [] }])
    assert.equal(r2.added, 1)
    assert.equal(store.state.feed.events.length, 300)
    assert.equal(store.state.feed.events.at(-1).id, '1020')
    assert.equal(store.listEvents({ limit: 5 }).length, 5)
  } finally {
    cleanup()
  }
})

test('store feed：enrichEvent 合并 enriched、写 enrichedAt、listEvents 过滤与 limit', async () => {
  const { store, cleanup } = await freshStore()
  try {
    store.addFeedEvents(parseSinaFeed(SAMPLE))
    const ev = store.enrichEvent('5266260', { enriched: { etfs: [{ symbol: '512660' }], sentiment: 'neutral' } })
    assert.deepEqual(ev.enriched, { etfs: [{ symbol: '512660' }], sentiment: 'neutral' })
    assert.ok(Number.isFinite(ev.enrichedAt) && ev.enrichedAt <= Date.now())
    const before = ev.enrichedAt
    // 二次合并：保留旧字段，覆盖同名字段
    const ev2 = store.enrichEvent(5266260, { enriched: { sentiment: 'positive', score: 0.8 }, level: 'B' })
    assert.deepEqual(ev2.enriched, { etfs: [{ symbol: '512660' }], sentiment: 'positive', score: 0.8 })
    assert.equal(ev2.level, 'B')
    assert.ok(ev2.enrichedAt >= before)
    assert.equal(store.enrichEvent('nope', { enriched: {} }), null)
    assert.deepEqual(store.enrichEvent('5266258', { enriched: null }).enriched, {}, 'enriched 缺失时初始化为 {}')

    assert.deepEqual(store.listEvents().map((e) => e.id), ['5266260', '5266258'])
    assert.deepEqual(store.listEvents({ enrichedOnly: true }).map((e) => e.id), ['5266260'])
    assert.deepEqual(store.listEvents({ limit: 1 }).map((e) => e.id), ['5266260'])
  } finally {
    cleanup()
  }
})
