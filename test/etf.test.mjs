/**
 * etf：ETF_ROSTER / matchEtfs / eastmoneyMarket / parseEtfFlow / EtfFlowProvider（mock fetch + TTL 缓存）。
 * 资金流样例取自 2026-12-08 实拉响应（fields2=f51..f65，lmt=3），已与腾讯行情核对：
 *   f51 日期 | f52 主力净流入 | ... | f62 收盘价 | f63 涨跌幅
 * 运行：node --test test/etf.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ETF_ROSTER, matchEtfs, findEtf, eastmoneyMarket, parseEtfFlow, parseSinaFlow, EtfFlowProvider, FLOW_TTL_MS,
} from '../lib/etf.js'

const FLOW_512660 = {
  rc: 0, rt: 22, svr: 177617597, lt: 1, full: 0, dlmkts: '', dsc: '0',
  data: {
    code: '512660', market: 1, name: '军工ETF国泰',
    klines: [
      '2026-12-08,87749014.0,-45205709.0,-42543306.0,-232569.0,87981583.0,21.56,-11.11,-10.45,-0.06,21.62,0.978,4.15,0.00,0.00',
      '2026-12-05,-12000000.0,3000000.0,4000000.0,-5000000.0,-7000000.0,-3.1,1.2,0.8,-1.1,-0.9,0.939,-2.07,0.00,0.00',
    ],
  },
}

// ---------------------------------------------------------------------------
// 名册
// ---------------------------------------------------------------------------

test('ETF_ROSTER：约 25 只、代码 6 位且唯一、必填字段齐全、关键字非空', () => {
  assert.ok(ETF_ROSTER.length >= 24 && ETF_ROSTER.length <= 27, `length=${ETF_ROSTER.length}`)
  const symbols = new Set()
  for (const e of ETF_ROSTER) {
    assert.match(e.symbol, /^\d{6}$/)
    assert.ok(!symbols.has(e.symbol), `重复代码 ${e.symbol}`)
    symbols.add(e.symbol)
    assert.ok(e.name && e.sector)
    assert.ok(Array.isArray(e.keywords) && e.keywords.length > 0, `${e.symbol} 无 keywords`)
    for (const kw of e.keywords) assert.equal(kw, kw.trim(), `${e.symbol} 关键词含首尾空白：${JSON.stringify(kw)}`)
  }
  // 任务点名的代码必须在名册
  for (const s of ['512660', '512480', '512010', '515030', '515790', '512690', '512800', '512880', '515230', '512980',
    '159869', '512400', '515220', '159870', '512200', '159928', '159825', '159770', '159819', '159611', '515210',
    '516950', '159766', '515880', '159865']) {
    assert.ok(findEtf(s), `名册缺少 ${s}`)
  }
  assert.equal(findEtf('sh512660')?.sector, '军工')
  assert.equal(findEtf('512660.SH')?.name, '军工ETF')
  assert.equal(findEtf('000000'), null)
})

// ---------------------------------------------------------------------------
// matchEtfs
// ---------------------------------------------------------------------------

test('matchEtfs：命中、大小写不敏感、hits 去重、多命中排前、无命中返回 []', () => {
  const text = '军工板块拉升，AI 算力与 ai 芯片齐飞，黄金创历史新高，光模块需求旺盛，军工ETF 涨停'
  const hits = matchEtfs(text)
  const bySymbol = Object.fromEntries(hits.map((h) => [h.symbol, h]))
  assert.deepEqual(bySymbol['512660'], { symbol: '512660', name: '军工ETF', sector: '军工', hits: ['军工'] })
  assert.deepEqual(bySymbol['159819'].hits, ['AI', '算力'])
  assert.deepEqual(bySymbol['512480'].hits, ['芯片'])
  assert.deepEqual(bySymbol['512400'].hits, ['黄金'])
  assert.deepEqual(bySymbol['515880'].hits, ['光模块'])
  // 多命中排前
  assert.equal(hits[0].symbol, '159819')
  assert.equal(hits[0].hits.length, 2)
  // 不相关 ETF 不返回
  assert.equal(bySymbol['512690'], undefined)
  assert.deepEqual(matchEtfs('今天天气不错'), [])
  assert.deepEqual(matchEtfs(''), [])
  assert.deepEqual(matchEtfs(null), [])
  // 去重：同一关键词出现多次只记一次
  assert.deepEqual(matchEtfs('军工 军工 国防 国防')[0].hits, ['军工', '国防'])
})

// ---------------------------------------------------------------------------
// secid 前缀
// ---------------------------------------------------------------------------

test('eastmoneyMarket：51/56/58→1，15/16→0', () => {
  assert.equal(eastmoneyMarket('512660'), 1)
  assert.equal(eastmoneyMarket('588000'), 1)
  assert.equal(eastmoneyMarket('159869'), 0)
  assert.equal(eastmoneyMarket('161725'), 0)
})

// ---------------------------------------------------------------------------
// parseEtfFlow
// ---------------------------------------------------------------------------

test('parseEtfFlow：字段映射（f51 日期 / f52 主力净流入 / f62 收盘 / f63 涨跌幅）、name 由名册查、todayMainNet 取最后一行', () => {
  const r = parseEtfFlow(FLOW_512660, ETF_ROSTER)
  assert.equal(r.symbol, '512660')
  assert.equal(r.name, '军工ETF', '名称以名册为准')
  assert.equal(r.sector, '军工')
  assert.equal(r.days.length, 2)
  assert.deepEqual(r.days[0], {
    date: '2026-12-08', mainNet: 87749014, smallNet: -45205709, midNet: -42543306, bigNet: -232569, superNet: 87981583,
    mainPct: 21.56, close: 0.978, pct: 4.15,
  })
  assert.equal(r.days[1].date, '2026-12-05')
  assert.equal(r.days[1].pct, -2.07)
  assert.equal(r.todayMainNet, -12000000, '最后一行为最新一天')
  assert.equal(r.todayPct, -2.07)
})

test('parseEtfFlow：名册未收录用接口 name；空 klines / 缺 data 降级', () => {
  const unknown = parseEtfFlow({ rc: 0, data: { code: '510300', name: '沪深300ETF', klines: ['2026-12-08,1.0,2,3,4,5,6,7,8,9,10,11,12,0,0'] } }, ETF_ROSTER)
  assert.equal(unknown.name, '沪深300ETF')
  assert.equal(unknown.sector, null)
  assert.equal(unknown.days[0].pct, 12)
  assert.deepEqual(parseEtfFlow({ rc: 0, data: { code: '512660', klines: [] } }, ETF_ROSTER).days, [])
  assert.equal(parseEtfFlow({ rc: 0, data: { klines: [] } }, ETF_ROSTER).todayMainNet, null)
  const empty = parseEtfFlow({ rc: 0, data: null }, ETF_ROSTER)
  assert.equal(empty.symbol, null)
  assert.deepEqual(empty.days, [])
  assert.equal(empty.todayMainNet, null)
  // 非数字字段 → null 而非 NaN
  const bad = parseEtfFlow({ rc: 0, data: { code: '512660', klines: ['2026-12-08,x'] } }, ETF_ROSTER)
  assert.equal(bad.days[0].mainNet, null)
  assert.equal(bad.todayMainNet, null)
})

// ---------------------------------------------------------------------------
// EtfFlowProvider（mock fetch + TTL 缓存）
// ---------------------------------------------------------------------------

test('EtfFlowProvider.flow：URL/headers、返回值、60s TTL 缓存、无效代码与错误抛错', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers })
    return { ok: true, status: 200, json: async () => FLOW_512660 }
  }
  const provider = new EtfFlowProvider({ logger: { warn() {} }, fetchImpl })

  const r1 = await provider.flow('512660')
  assert.equal(r1.cached, false)
  assert.equal(r1.symbol, '512660')
  assert.equal(r1.name, '军工ETF')
  assert.equal(r1.days.length, 2)
  assert.equal(r1.todayMainNet, -12000000)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://push2.eastmoney.com/api/qt/stock/fflow/daykline/get?secid=1.512660&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65&klt=101&lmt=5')
  assert.match(calls[0].headers['user-agent'], /Mozilla/)

  // TTL 内命中缓存，不发请求
  const r2 = await provider.flow('512660')
  assert.equal(r2.cached, true)
  assert.equal(calls.length, 1)

  // 过期后重新请求
  provider.cache.get('512660').at = Date.now() - FLOW_TTL_MS - 1
  await provider.flow('sh512660')
  assert.equal(calls.length, 2)
  assert.match(calls[1].url, /secid=1\.512660&/)

  // 深市代码前缀 0
  const calls2 = []
  const p2 = new EtfFlowProvider({ logger: { warn() {} }, fetchImpl: async (url) => { calls2.push(url); return { ok: true, status: 200, json: async () => FLOW_512660 } } })
  await p2.flow('159869')
  assert.match(calls2[0], /secid=0\.159869&/)

  // 错误路径（东财与新浪共用同一个 mock，两源都失败 → 抛错）
  await assert.rejects(() => p2.flow('12'), /ETF 代码无效/)
  const pErr = (json, status = 200) => new EtfFlowProvider({ logger: { warn() {} }, fetchImpl: async () => ({ ok: status === 200, status, json: async () => json }) })
  await assert.rejects(() => pErr(null, 500).flow('512660'), /HTTP 500/)
  await assert.rejects(() => pErr({ rc: -1, data: null }).flow('512660'), /(响应异常|空序列)/)
  await assert.rejects(() => pErr({ rc: 0, data: { klines: 'x' } }).flow('512660'), /(响应异常|空序列)/)
})

// ---------------------------------------------------------------------------
// parseSinaFlow（备源）与 主→备 切换
// ---------------------------------------------------------------------------

const SINA_FLOW_512660 = [
  { opendate: '2026-12-08', trade: '0.9770', changeratio: '0.0404686', turnover: '567.266', netamount: '13163923.9450', ratioamount: '0.0325439', r0_net: '-3335187.6000' },
  { opendate: '2026-12-07', trade: '0.9390', changeratio: '-0.0319588', turnover: '457.758', netamount: '-50034793.0780', ratioamount: '-0.153907', r0_net: '-15537372.6000' },
]

test('parseSinaFlow：字段映射、小数→百分比、新→旧翻成旧→新、name 由名册查', () => {
  const r = parseSinaFlow(SINA_FLOW_512660, ETF_ROSTER, { symbol: '512660' })
  assert.equal(r.symbol, '512660')
  assert.equal(r.name, '军工ETF')
  assert.deepEqual(r.days.map((d) => d.date), ['2026-12-07', '2026-12-08'], '最新一天在末尾，与东财一致')
  assert.deepEqual(r.days[1], { date: '2026-12-08', mainNet: 13163923.945, superNet: -3335187.6, mainPct: 3.25, close: 0.977, pct: 4.05 })
  assert.equal(r.todayMainNet, 13163923.945)
  assert.equal(r.todayPct, 4.05)
  assert.equal(r.days[0].pct, -3.2)
  assert.deepEqual(parseSinaFlow([], ETF_ROSTER, { symbol: '512660' }).days, [])
  assert.deepEqual(parseSinaFlow(null, ETF_ROSTER, { symbol: '512660' }).days, [])
})

test('EtfFlowProvider.flow：东财失败重试 1 次后切新浪备源（source=sina, degraded=true），结果进缓存', async () => {
  const calls = []
  const warns = []
  const provider = new EtfFlowProvider({
    logger: { warn: (m) => warns.push(m) },
    fetchImpl: async (url) => {
      calls.push(url)
      if (url.startsWith('https://push2.eastmoney.com/')) throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_SOCKET' } })
      return { ok: true, status: 200, json: async () => SINA_FLOW_512660 }
    },
  })
  const r = await provider.flow('512660')
  assert.equal(r.source, 'sina')
  assert.equal(r.degraded, true)
  assert.equal(r.cached, false)
  assert.equal(r.name, '军工ETF')
  assert.equal(r.todayMainNet, 13163923.945)
  // 东财 2 次（重试）+ 新浪 1 次
  assert.equal(calls.filter((u) => u.includes('push2.eastmoney.com')).length, 2)
  assert.equal(calls.filter((u) => u.includes('ssl_qsfx_zjlrqs')).length, 1)
  assert.match(calls.at(-1), /daima=sh512660/)
  assert.equal(warns.length, 1)
  assert.match(warns[0], /切新浪备源 512660/)
  // 缓存命中不再请求
  const r2 = await provider.flow('512660')
  assert.equal(r2.cached, true)
  assert.equal(r2.source, 'sina')
  assert.equal(calls.length, 3)
})

test('EtfFlowProvider.flow：东财首次失败重试成功则不切备源；两源都失败抛错且不缓存', async () => {
  let emCalls = 0
  const ok = new EtfFlowProvider({
    logger: { warn() {} },
    fetchImpl: async (url) => {
      if (url.includes('push2.eastmoney.com')) { emCalls += 1; if (emCalls === 1) throw new Error('boom'); return { ok: true, status: 200, json: async () => FLOW_512660 } }
      throw new Error('sina should not be called')
    },
  })
  const r = await ok.flow('512660')
  assert.equal(r.source, 'eastmoney')
  assert.equal(r.degraded, false)
  assert.equal(emCalls, 2)

  const both = new EtfFlowProvider({ logger: { warn() {} }, fetchImpl: async () => { throw new Error('down') } })
  await assert.rejects(() => both.flow('159869'), /down/)
  assert.equal(both.cache.size, 0)
})
