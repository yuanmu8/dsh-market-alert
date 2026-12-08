/**
 * 数据层回归测试：腾讯批量响应的按标的解析（v0.1.2 修复批量快照价格串号）。
 * 运行：node --test test/datasource.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { parseTencent, normalizeSymbol, barCloseTime, dropFormingBars, isTradingDay, MarketDataProvider } from '../lib/datasource.js'

test('ETF / LOF 号段归一化（v0.2.1）', () => {
  // 沪市基金：50 封基、51/56/58 ETF
  assert.deepEqual(normalizeSymbol('510300'), { kind: 'A', symbol: '510300.SH', lower: 'sh510300', tx: 'sh510300' })
  assert.deepEqual(normalizeSymbol('sh588000'), { kind: 'A', symbol: '588000.SH', lower: 'sh588000', tx: 'sh588000' })
  assert.deepEqual(normalizeSymbol('501000.SH'), { kind: 'A', symbol: '501000.SH', lower: 'sh501000', tx: 'sh501000' })
  // 深市 ETF/LOF：15/16
  assert.deepEqual(normalizeSymbol('159915'), { kind: 'A', symbol: '159915.SZ', lower: 'sz159915', tx: 'sz159915' })
  assert.deepEqual(normalizeSymbol('161725.SZ'), { kind: 'A', symbol: '161725.SZ', lower: 'sz161725', tx: 'sz161725' })
  // 带后缀 / 前缀的写法同样成立
  assert.equal(normalizeSymbol('SH510300').symbol, '510300.SH')
})

test('barCloseTime：分钟/日/周/月的收盘时刻（北京时间）', () => {
  // 60 分钟 bar：t 即收盘时刻
  assert.equal(barCloseTime('2026-11-25 11:30:00', '60m').toISOString(), '2026-11-25T03:30:00.000Z')
  // 日线：当日 15:00 北京
  assert.equal(barCloseTime('2026-11-25', '1d').toISOString(), '2026-11-25T07:00:00.000Z')
  // 周线：2026-11-25 是周三 → 该周周五 11-27 15:00
  assert.equal(barCloseTime('2026-11-25', '1w').toISOString(), '2026-11-27T07:00:00.000Z')
  // 周日落在下一段周一开局的周（ISO 周归属）
  assert.equal(barCloseTime('2026-11-22', '1w').toISOString(), '2026-11-20T07:00:00.000Z') // 11-22 是周日，属于 11-16 那周
  // 月线：11 月最后一天 15:00
  assert.equal(barCloseTime('2026-11-05', '1M').toISOString(), '2026-11-30T07:00:00.000Z')
})

test('dropFormingBars：只保留已收盘（含宽限）的 bar', () => {
  const bars = [
    { t: '2026-11-25 10:30:00' },
    { t: '2026-11-25 11:30:00' },
    { t: '2026-11-25 14:00:00' },
    { t: '2026-11-25 15:00:00' },
  ]
  // now = 14:00:05（收盘后 5 秒，宽限 10s 内）：14:00 与 15:00 都未结算 → 保留到 11:30
  const inGrace = dropFormingBars(bars, '60m', new Date(Date.parse('2026-11-25T06:00:05.000Z')))
  assert.deepEqual(inGrace.map((b) => b.t), bars.slice(0, 2).map((b) => b.t))
  // now = 14:00:15（宽限已过）：14:00 算收盘 → 保留到 14:00
  const pastGrace = dropFormingBars(bars, '60m', new Date(Date.parse('2026-11-25T06:00:15.000Z')))
  assert.deepEqual(pastGrace.map((b) => b.t), bars.slice(0, 3).map((b) => b.t))
  // now = 15:00:30：全部收盘
  assert.equal(dropFormingBars(bars, '60m', new Date(Date.parse('2026-11-25T07:00:30.000Z'))).length, 4)
})

// 构造两段腾讯响应：sh601688（华泰证券 17.23）与 sz300006（莱美药业 9.0）
const body = '"1~华泰证券~601688~17.23~17.33~17.30~17.40~17.10~601688~..."'
const body2 = '"0~莱美药业~300006~9.00~8.74~8.80~9.10~8.70~300006~..."'
const multi = `v_sh601688=${body};v_sz300006=${body2};`

test('批量响应按 tx 精确定位，不同标的取到各自价格', () => {
  const a = parseTencent(multi, normalizeSymbol('601688'))
  const b = parseTencent(multi, normalizeSymbol('300006'))
  assert.ok(a && b)
  assert.equal(a.symbol, '601688.SH')
  assert.equal(a.price, 17.23)
  assert.equal(b.symbol, '300006.SZ')
  assert.equal(b.price, 9)
  assert.notEqual(a.price, b.price)
})

test('响应里没有该标的时返回 null，而不是套用第一个条目', () => {
  const gone = parseTencent(multi, normalizeSymbol('600519'))
  assert.equal(gone, null)
})

test('单条目响应允许回退（美股后缀等 id 不完全匹配场景）', () => {
  const single = `v_usAAPL.OQ=${body};`
  const norm = { kind: 'US', symbol: 'AAPL', tx: 'usAAPL' }
  const q = parseTencent(single, norm)
  assert.ok(q)
  assert.equal(q.symbol, 'AAPL')
  assert.equal(q.price, 17.23)
})

test('空响应返回 null', () => {
  assert.equal(parseTencent('', normalizeSymbol('600519')), null)
})

test('A 股行情解析换手率(f38) / 量比(f49)，其他市场为 null', () => {
  // 腾讯 A 股字段：38=换手率、49=量比（其余字段与真实响应对齐到同一下标）
  const parts = Array.from({ length: 50 }, () => '')
  parts[1] = '贵州茅台'
  parts[3] = '1700.00'
  parts[4] = '1680.00'
  parts[36] = '32154'
  parts[38] = '0.86'
  parts[49] = '1.23'
  const aBody = `v_sh600519="${parts.join('~')}";`
  const a = parseTencent(aBody, normalizeSymbol('600519'))
  assert.ok(a)
  assert.equal(a.price, 1700)
  assert.equal(a.turnoverRate, 0.86)
  assert.equal(a.volumeRatio, 1.23)
  // 港股 / 美股：字段不存在或无意义，一律 null
  const hk = parseTencent('v_hk00700="100~腾讯控股~700~350~340~...";', normalizeSymbol('00700'))
  assert.ok(hk)
  assert.equal(hk.turnoverRate, null)
  assert.equal(hk.volumeRatio, null)
  const us = parseTencent(`v_usAAPL.OQ=${body};`, { kind: 'US', symbol: 'AAPL', tx: 'usAAPL' })
  assert.ok(us)
  assert.equal(us.turnoverRate, null)
  assert.equal(us.volumeRatio, null)
  // 换手率/量比字段非数字（停牌等）时归一为 null，不抛错
  const bad = Array.from(parts)
  bad[38] = '-'
  bad[49] = ''
  const q = parseTencent(`v_sh600519="${bad.join('~')}";`, normalizeSymbol('600519'))
  assert.ok(q)
  assert.equal(q.turnoverRate, null)
  assert.equal(q.volumeRatio, null)
})

// ---- 交易日历（2026 国办安排）：isTradingDay -------------------------------

test('isTradingDay：调休补班周六开市、节假日与周末休市', () => {
  // 补班周六：2026 春节调休（2/14、2/28）、五一（5/9）、国庆（10/10）→ 交易日
  assert.equal(isTradingDay('2026-02-14'), true)
  assert.equal(isTradingDay('2026-02-28'), true)
  assert.equal(isTradingDay('2026-05-09'), true)
  assert.equal(isTradingDay('2026-10-10'), true)
  // 春节 2026-02-15 至 02-23 休市（周一 2/16、周一 2/23 必须命中）
  assert.equal(isTradingDay('2026-02-16'), false)
  assert.equal(isTradingDay('2026-02-17'), false)
  assert.equal(isTradingDay('2026-02-20'), false)
  assert.equal(isTradingDay('2026-02-23'), false)
  // 其他假期：元旦 1/1、清明 4/6、五一 5/1、端午 6/19、中秋 9/25、国庆 10/1
  assert.equal(isTradingDay('2026-01-01'), false)
  assert.equal(isTradingDay('2026-04-06'), false)
  assert.equal(isTradingDay('2026-05-01'), false)
  assert.equal(isTradingDay('2026-06-19'), false)
  assert.equal(isTradingDay('2026-09-25'), false)
  assert.equal(isTradingDay('2026-10-01'), false)
  // 普通周末休市
  assert.equal(isTradingDay('2026-01-10'), false) // 周六
  assert.equal(isTradingDay('2026-01-11'), false) // 周日
  // 周日补班（1/4、9/20）不产生交易日：交易所周末不开市
  assert.equal(isTradingDay('2026-01-04'), false)
  assert.equal(isTradingDay('2026-09-20'), false)
  // 普通工作日
  assert.equal(isTradingDay('2026-01-05'), true)
  assert.equal(isTradingDay('2026-11-25'), true)
})

// ---- 交易时段：夜盘跨午夜 inSession ---------------------------------------

const provider = new MarketDataProvider({ logger: { warn() {} } })

test('inSession CNF：夜盘 00:00-02:30 允许周一至周六（周六凌晨=周五夜盘）', () => {
  // 周五凌晨 00:30（北京）= 周四夜盘跨午夜 → 在时段内
  const friEarly = new Date(Date.parse('2026-01-09T00:30:00+08:00'))
  assert.equal(provider.inSession('AG2606', friEarly), true)
  // 周六凌晨 01:00（北京）= 周五夜盘跨午夜 → 修复点：必须在时段内
  const satEarly = new Date(Date.parse('2026-01-10T01:00:00+08:00'))
  assert.equal(provider.inSession('AG2606', satEarly), true)
  // 周六凌晨 02:30 及以后 → 收盘
  assert.equal(provider.inSession('AG2606', new Date(Date.parse('2026-01-10T02:30:00+08:00'))), false)
  assert.equal(provider.inSession('AG2606', new Date(Date.parse('2026-01-10T03:00:00+08:00'))), false)
  // 周日凌晨（= 周六夜盘不存在）→ 不在时段
  assert.equal(provider.inSession('AG2606', new Date(Date.parse('2026-01-11T01:00:00+08:00'))), false)
  // 周六日盘 → 不在时段
  assert.equal(provider.inSession('AG2606', new Date(Date.parse('2026-01-10T10:00:00+08:00'))), false)
  // 周五晚盘 21:00-24:00 → 在时段
  assert.equal(provider.inSession('AG2606', new Date(Date.parse('2026-01-09T21:30:00+08:00'))), true)
})

test('inSession A 股：节假日休市、补班周六开市', () => {
  // 普通周一上午 → 开市
  assert.equal(provider.inSession('600519', new Date(Date.parse('2026-01-05T10:00:00+08:00'))), true)
  // 春节周一（2026-02-16）上午 → 休市
  assert.equal(provider.inSession('600519', new Date(Date.parse('2026-02-16T10:00:00+08:00'))), false)
  // 补班周六（2026-02-14）上午 → 开市
  assert.equal(provider.inSession('600519', new Date(Date.parse('2026-02-14T10:00:00+08:00'))), true)
  // 普通周六上午 → 休市
  assert.equal(provider.inSession('600519', new Date(Date.parse('2026-01-10T10:00:00+08:00'))), false)
  // 交易日非交易时段（午休）
  assert.equal(provider.inSession('600519', new Date(Date.parse('2026-01-05T12:00:00+08:00'))), false)
})
