/**
 * store 重启基线回归：加载旧 state.json 后行情基线必须置 null，
 * 首个 tick 重建基线，防止重启前后价格被误判为穿越（task-7 修复 3）。
 * 运行：node --test test/store.test.mjs
 * 通过在动态 import 前覆盖 USERPROFILE，把数据目录隔离到临时目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test('store #load：加载旧状态后 lastPrice/lastPct/lastTurnover/lastVolumeRatio 为 null，lastBarT 保留', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-market-alert-test-'))
  const prevProfile = process.env.USERPROFILE
  process.env.USERPROFILE = home
  const dataDir = join(home, '.dsh', 'market-alert')
  mkdirSync(dataDir, { recursive: true })
  writeFileSync(join(dataDir, 'state.json'), JSON.stringify({
    version: 1,
    watchlist: [],
    rules: [{ id: 'r1', symbol: '600519', enabled: true, mode: 'once', cooldownMin: 5 }],
    states: {
      r1: {
        ruleId: 'r1', phase: 'ARMED',
        lastPrice: 1700, lastPct: 2.5, lastTurnover: 0.9, lastVolumeRatio: 1.4,
        lastBarT: '2026-12-07 15:00:00', lastTriggeredAt: null, cooldownMin: 5,
      },
      stale: { ruleId: 'stale', phase: 'ARMED', lastPrice: 10, lastBarT: 'x' }, // 规则已删的残留态
    },
    events: [],
    settings: { webhookUrl: '', webhookEnabled: false },
    savedAt: 0,
  }), 'utf8')

  try {
    const { StateStore } = await import('../lib/store.js')
    const store = new StateStore({ logger: { warn() {} } })
    const st = store.stateOf('r1')
    assert.ok(st)
    assert.equal(st.lastPrice, null)
    assert.equal(st.lastPct, null)
    assert.equal(st.lastTurnover, null)
    assert.equal(st.lastVolumeRatio, null)
    // bar 时间戳与现价无关，安全保留
    assert.equal(st.lastBarT, '2026-12-07 15:00:00')
    // 其他字段原样恢复
    assert.equal(st.phase, 'ARMED')
    assert.equal(st.cooldownMin, 5)
    // 残留态也被清基线（遍历所有 states）
    assert.equal(store.stateOf('stale').lastPrice, null)
    // 新规则默认态仍正常
    assert.equal(store.stateOf('nope'), null)
  } finally {
    process.env.USERPROFILE = prevProfile
    rmSync(home, { recursive: true, force: true })
  }
})

test('store #load：无状态文件时从空状态开始', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-market-alert-test-'))
  const prevProfile = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    const { StateStore } = await import('../lib/store.js')
    const store = new StateStore({ logger: { warn() {} } })
    assert.deepEqual(store.state.rules, [])
    assert.deepEqual(store.state.watchlist, [])
    assert.deepEqual(store.state.settings, { webhookUrl: '', webhookEnabled: false })
  } finally {
    process.env.USERPROFILE = prevProfile
    rmSync(home, { recursive: true, force: true })
  }
})
