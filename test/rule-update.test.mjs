/**
 * rule.update 纯函数（computeRuleUpdatePatch）的单元测试：
 * patch 归一化、附加条件周期跟随、穿越基线失效判定、校验错误路径。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import { computeRuleUpdatePatch } from '../index.js'

const FACTORS = [{ name: 'MOMO', id: 'f1' }]

const baseRule = {
  id: 'rule_a',
  symbol: 'sh600000',
  name: '测试',
  kind: 'macd_golden',
  threshold: null,
  period: '15m',
  mode: 'once',
  cooldownMin: 5,
  enabled: true,
  group: '默认',
}

test('只改 enabled：patch 只含 enabled，基线不失效', () => {
  const { patch, baselineChanged } = computeRuleUpdatePatch({ enabled: false }, baseRule, FACTORS)
  assert.deepEqual(patch, { enabled: false })
  assert.equal(baselineChanged, false)
})

test('改周期不带 extra：附加条件整体跟随新周期，基线失效', () => {
  const existing = { ...baseRule, logic: 'AND', extra: [{ kind: 'macd_dead', period: '15m' }] }
  const { patch, baselineChanged } = computeRuleUpdatePatch({ period: '60m' }, existing, FACTORS)
  assert.equal(patch.period, '60m')
  assert.deepEqual(patch.extra, [{ kind: 'macd_dead', period: '60m' }])
  assert.equal(baselineChanged, true)
})

test('改周期且显式带 extra：周期必须与新主周期一致', () => {
  const existing = { ...baseRule }
  assert.throws(
    () => computeRuleUpdatePatch({ period: '60m', extra: [{ kind: 'macd_dead', period: '15m' }] }, existing, FACTORS),
    /条件组内周期必须一致/,
  )
})

test('快照类规则缺阈值：报错而非静默落库', () => {
  const existing = { ...baseRule, kind: 'macd_golden' }
  assert.throws(
    () => computeRuleUpdatePatch({ kind: 'price_above', period: '1d' }, existing, FACTORS),
    /需要阈值/,
  )
})

test('因子条件引用不存在的因子：报错', () => {
  const existing = { ...baseRule }
  assert.throws(
    () => computeRuleUpdatePatch({ kind: 'factor_above', threshold: 1, factor: 'NOPE' }, existing, FACTORS),
    /因子不存在/,
  )
  // 已存在的因子可通过
  const { patch } = computeRuleUpdatePatch({ kind: 'factor_above', threshold: 1, factor: 'momo' }, existing, FACTORS)
  assert.equal(patch.factor, 'MOMO')
})

test('minCross：非法值报错，0 视为不过滤不写入', () => {
  const existing = { ...baseRule }
  assert.throws(() => computeRuleUpdatePatch({ minCross: -1 }, existing, FACTORS), /不小于 0/)
  const { patch } = computeRuleUpdatePatch({ minCross: 0 }, existing, FACTORS)
  assert.equal(patch.minCross, undefined)
  const { patch: p2 } = computeRuleUpdatePatch({ minCross: 0.5 }, existing, FACTORS)
  assert.equal(p2.minCross, 0.5)
})

test('extra 超 4 条：报错', () => {
  const existing = { ...baseRule }
  const extra = Array.from({ length: 5 }, () => ({ kind: 'macd_dead' }))
  assert.throws(() => computeRuleUpdatePatch({ extra }, existing, FACTORS), /附加条件最多 4 条/)
})

test('换标的：基线失效，patch.symbol 归一化', () => {
  const { patch, baselineChanged } = computeRuleUpdatePatch({ symbol: '600519' }, baseRule, FACTORS)
  assert.equal(patch.symbol, '600519.SH')
  assert.equal(baselineChanged, true)
})

test('仅改名称：基线不失效', () => {
  const { patch, baselineChanged } = computeRuleUpdatePatch({ name: '新名字' }, baseRule, FACTORS)
  assert.equal(patch.name, '新名字')
  assert.equal(baselineChanged, false)
})
