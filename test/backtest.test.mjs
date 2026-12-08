/**
 * lib/backtest.js 的测试（回测组，task-10）。
 * 跑法：node --test test/backtest.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { backtestRule, BACKTEST_WARMUP } from '../lib/backtest.js'

/** 由收盘价序列造 bars（t 唯一即可，evaluateSingle 只做相等比较）。 */
const mkBars = (closes) => closes.map((c, i) => ({
  t: `2026-01-05T09:30+${String(i).padStart(4, '0')}`,
  o: c, h: c + 0.5, l: c - 0.5, c, v: 1000,
}))

test('warmup 常量为 60', () => {
  assert.equal(BACKTEST_WARMUP, 60)
})

test('趋势向上：price_above 每次上穿各触发一次', () => {
  const closes = [
    ...Array(60).fill(95), // 预热段（指数 0–59，不参与回放）
    ...Array.from({ length: 10 }, (_, k) => 95 + k + 1), // 96..105，k=4 时 99→100 上穿
    ...Array.from({ length: 10 }, (_, k) => 105 - k - 1), // 104..95 回落
    ...Array.from({ length: 10 }, (_, k) => 95 + k + 1), // 再次上穿
    ...Array.from({ length: 10 }, (_, k) => 105 - k - 1),
    ...Array.from({ length: 10 }, (_, k) => 95 + k + 1), // 第三次上穿
    ...Array.from({ length: 10 }, (_, k) => 105 - k - 1),
  ]
  const rule = { kind: 'price_above', threshold: 100, mode: 'every' }
  const r = backtestRule(rule, mkBars(closes))
  assert.equal(r.total, 3)
  assert.equal(r.unique, 3)
  assert.equal(r.dir ?? r.triggers[0]?.dir, 'bull')
  assert.ok(r.triggers.every((t) => t.price >= 100))
})

test('冷却去重：连续上穿只保留冷却期外的独立触发', () => {
  const closes = [
    ...Array(60).fill(95),
    ...Array.from({ length: 40 }, (_, k) => (k % 2 === 0 ? 101 : 99)), // 20 次上穿
  ]
  const rule = { kind: 'price_above', threshold: 100, mode: 'every' }
  const noCool = backtestRule(rule, mkBars(closes))
  assert.equal(noCool.total, 20)
  assert.equal(noCool.unique, 20)

  const cooled = backtestRule(rule, mkBars(closes), { cooldownMin: 60, barMinutes: 5 }) // 12 根冷却
  assert.equal(cooled.total, 20, 'total 含冷却期内的命中')
  // 上穿每 2 根一次（index 60,62,…,98），冷却 12 根 → 独立触发 60,72,84,96
  assert.equal(cooled.unique, 4, '冷却期内命中不计独立触发')
  assert.deepEqual(cooled.triggers.map((t) => t.index), [60, 72, 84, 96])
})

test('alignedWinRate：bull 规则看 up/unique，趋势向上时为 1', () => {
  const closes = [
    ...Array(60).fill(50),
    ...Array.from({ length: 25 }, (_, k) => 95 + k + 1), // 96..120，上穿 100 后继续涨
  ]
  const rule = { kind: 'price_above', threshold: 100, mode: 'every' }
  const r = backtestRule(rule, mkBars(closes), { nextBars: 5 })
  assert.equal(r.unique, 1)
  assert.equal(r.up, 1)
  assert.equal(r.down, 0)
  assert.equal(r.alignedWinRate, 1)
})

test('bear 规则 alignedWinRate 看空方向；中性方向为 null', () => {
  // 跌破 100 后继续跌：price_below 触发后 5 根收盘更低 → down=1，胜率 1
  const closes = [
    ...Array(60).fill(150),
    ...Array.from({ length: 25 }, (_, k) => 105 - k - 1), // 104..80，下穿 100 后继续跌
  ]
  const bear = backtestRule({ kind: 'price_below', threshold: 100 }, mkBars(closes), { nextBars: 5 })
  assert.equal(bear.unique, 1)
  assert.equal(bear.down, 1)
  assert.equal(bear.alignedWinRate, 1)

  const neutral = backtestRule({ kind: 'turnover_above', threshold: 5 }, mkBars(closes))
  assert.equal(neutral.alignedWinRate, null)
  assert.equal(neutral.unique, 0, '换手率数据在 bars 回放里不可得')
})

test('bars 不足 60 根：total 0、alignedWinRate null', () => {
  const r = backtestRule({ kind: 'price_above', threshold: 100 }, mkBars(Array(59).fill(99)))
  assert.equal(r.total, 0)
  assert.equal(r.unique, 0)
  assert.equal(r.up, 0)
  assert.equal(r.alignedWinRate, null)
})

test('minCross 过滤：小幅度穿越不触发', () => {
  const closes = [
    ...Array(60).fill(95),
    ...Array.from({ length: 10 }, (_, k) => 95 + k + 1), // 99→100 刚好过线
    ...Array.from({ length: 10 }, (_, k) => 105 - k - 1),
    ...Array.from({ length: 10 }, (_, k) => 95 + k + 1),
    ...Array.from({ length: 10 }, (_, k) => 105 - k - 1),
  ]
  const bars = mkBars(closes)
  assert.equal(backtestRule({ kind: 'price_above', threshold: 100 }, bars).total, 2)
  assert.equal(backtestRule({ kind: 'price_above', threshold: 100, minCross: 3 }, bars).total, 0)
})
