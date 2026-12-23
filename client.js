/**
 * dsh-market-alert — Client 半（面板 UI）。
 *
 * 标签页：自选 / K 线 / 事件 / 告警规则 / 告警记录。
 * 告警流走独立 SSE 连接（/api/market-alert/stream），页面隐藏也保持；
 * 自选快照由 Host 定期广播或手动刷新获取。
 * 「事件」页（tab key 'feed'，'events' 已被告警记录占用）：板块热度 / 事件流 / 布防，
 * 数据来自 feed.latest / etf.heat / etf.flow / feed.arm，接口未就绪时优雅降级。
 *
 * 文件导航（DSH client 只加载单文件，无法物理拆分，按注释锚点定位）：
 *   §1 主题常量与条件目录（T / KIND_GROUPS / KIND_LABEL / NO_PERIOD_KINDS）
 *   §2 工具函数与 RPC 封装（call / 格式化 / 规则文案）
 *   §3 面板根组件 App：全局状态 + 告警 SSE + 顶部导航
 *   §4 各标签页组件（自选 / 因子矩阵 / K 线 / 因子库 / 告警规则 / 事件流 / 告警记录）
 *   §5 错误边界与挂载（面板图标 / 侧栏入口）
 */
window.__ModuleLoader__.load({
  id: 'dsh-market-alert',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    // 全局错误横幅：任何未捕获异常直接显示在页面顶部，避免「无声空白」无法诊断。
    // 同类错误只报第一条；面板正常渲染时横幅自动隐藏。
    if (!window.__marketAlertErrTrap) {
      window.__marketAlertErrTrap = true
      const showErr = (label, text) => {
        try {
          let bar = document.getElementById('market-alert-err-banner')
          if (!bar) {
            bar = document.createElement('div')
            bar.id = 'market-alert-err-banner'
            bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#d1242f;color:#fff;font:12px/1.5 monospace;padding:6px 12px;max-height:40vh;overflow:auto;white-space:pre-wrap'
            document.body?.appendChild(bar)
          }
          const prev = bar.dataset.last ?? ''
          if (prev !== text) {
            bar.dataset.last = text
            bar.textContent = `[market-alert ${label}] ${text}\n（本条为行情告警插件错误横幅；问题解决后自动消失）`
          }
        } catch { /* 诊断旁路绝不抛 */ }
      }
      const hideErr = () => {
        try { document.getElementById('market-alert-err-banner')?.remove() } catch { }
      }
      window.addEventListener('error', (ev) => {
        // 只认领自己：脚本 URL 含 dsh-market-alert（link 安装路径），或错误堆栈含本插件标识。
        // 不再裸匹配 client.js —— 否则其他插件（如 @local/engramory）的语法错误会被误报到本横幅。
        const stack = String(ev?.error?.stack ?? '')
        const ours = (ev?.filename && /dsh-market-alert/i.test(String(ev.filename))) || /dsh-market-alert/i.test(stack)
        if (!ours) return
        showErr('js-error', `${ev?.message ?? 'unknown'} @ ${String(ev?.filename ?? '?').split('/').pop()}:${ev?.lineno ?? '?'}`)
      })
      window.addEventListener('unhandledrejection', (ev) => {
        const reason = ev?.reason
        const text = String(reason?.message ?? reason ?? 'unknown rejection')
        if (!/market-alert|factor/i.test(text)) return
        showErr('unhandled-rejection', text)
      })
      window.__marketAlertErrHide = hideErr
    }

    const ROUTE = '/api/market-alert'
    const STREAM = '/api/market-alert/stream'

    const T = {
      bg: 'var(--dsw-alias-bg-layer-1, transparent)',
      card: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.06))',
      border: 'var(--dsw-alias-border-l1, rgba(127,127,127,0.25))',
      brand: 'var(--dsw-alias-brand-primary, #4a7dff)',
      text: 'var(--dsw-alias-label-primary, inherit)',
      muted: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.9))',
      ok: 'var(--dsw-alias-state-success-primary, #2ea44f)',
      err: 'var(--dsw-alias-state-error-primary, #d1242f)',
      up: '#d1242f',
      down: '#2da44e',
    }

    // 条件下拉的分组（optgroup）：[组名, [[kind, 中文label], ...]]
    const KIND_GROUPS = [
      ['价格类', [['price_above', '价格 ≥'], ['price_below', '价格 ≤'], ['pct_above', '涨幅 ≥'], ['pct_below', '跌幅 ≤'], ['turnover_above', '换手率上穿 (%)'], ['volume_ratio_above', '量比上穿']]],
      ['MACD', [['macd_golden', 'MACD 金叉'], ['macd_dead', 'MACD 死叉'], ['macd_top_div', 'MACD 顶背离'], ['macd_bottom_div', 'MACD 底背离']]],
      ['KDJ', [['kdj_j_above', 'KDJ J ≥'], ['kdj_j_below', 'KDJ J ≤']]],
      ['RSI', [['rsi_above', 'RSI 上穿'], ['rsi_below', 'RSI 下穿']]],
      ['BOLL', [['boll_touch_upper', 'BOLL 触及上轨'], ['boll_touch_low', 'BOLL 触及下轨'], ['boll_break_upper', 'BOLL 突破上轨'], ['boll_break_low', 'BOLL 跌破下轨']]],
      ['均线', [['ma_cross_up', 'MA 金叉'], ['ma_cross_down', 'MA 死叉'], ['price_cross_ma_up', '价格上穿 MA'], ['price_cross_ma_down', '价格下穿 MA']]],
      ['因子', [['factor_above', '因子上穿阈值'], ['factor_below', '因子下穿阈值']]],
    ]
    const KIND_LABEL = Object.fromEntries(KIND_GROUPS.flatMap(([, items]) => items))
    // 不需要周期的：纯报价类条件 + 换手率 / 量比（A 股快照数据，非 K 线指标）；其余都要 K 线周期
    const NO_PERIOD_KINDS = new Set(['price_above', 'price_below', 'pct_above', 'pct_below', 'turnover_above', 'volume_ratio_above'])
    // §1 END —— 以下进入 §2 工具函数与 RPC 封装
    // 价格上穿/下穿 MA 的阈值就是 MA 的 N
    const MA_THRESHOLD_KINDS = new Set(['price_cross_ma_up', 'price_cross_ma_down'])
    const ASX_ONLY_KINDS = new Set(['turnover_above', 'volume_ratio_above']) // 仅 A 股快照有这两项数据
    const needsThreshold = (kind) => MA_THRESHOLD_KINDS.has(kind) || /^(price_|pct_|kdj_|rsi_|turnover_|volume_ratio_)/.test(kind)
    const needsPeriod = (kind) => !NO_PERIOD_KINDS.has(kind)
    const DEFAULT_GROUP = '默认'
    // 周期统一定义见下方 PERIOD_BTNS（1分–月），规则页与 K 线页共用
    const MARKET_TAG = { A: 'A股', HK: '港股', US: '美股', CNF: '期货' }

    async function call(method, payload = {}) {
      const res = await fetch(ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, payload }),
      })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data || data.ok === false) {
        const error = new Error(data?.error || `HTTP ${res.status}`)
        if (data?.needConfirm) error.needConfirm = true
        throw error
      }
      return data
    }

    const S = {
      root: { padding: 16, overflow: 'auto', height: '100%', boxSizing: 'border-box', color: T.text },
      card: { background: T.card, border: `1px solid ${T.border}`, borderRadius: 10, padding: '10px 12px', marginBottom: 10 },
      title: { fontSize: 13, fontWeight: 600, margin: '0 0 8px' },
      muted: { fontSize: 12, color: T.muted },
      row: { display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0', fontSize: 12.5 },
      spread: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
      input: { width: '100%', boxSizing: 'border-box', border: `1px solid ${T.border}`, borderRadius: 7, background: 'transparent', color: T.text, padding: '5px 8px', font: 'inherit', fontSize: 12.5 },
      btn: { border: `1px solid ${T.border}`, borderRadius: 7, background: 'transparent', color: T.text, padding: '4px 10px', cursor: 'pointer', font: 'inherit', fontSize: 12 },
      btnBrand: { border: `1px solid ${T.brand}`, color: T.brand, borderRadius: 7, background: 'transparent', padding: '4px 12px', cursor: 'pointer', font: 'inherit', fontSize: 12, fontWeight: 500 },
      pill: { borderRadius: 99, padding: '1px 8px', fontSize: 11, border: `1px solid ${T.border}` },
      tab: (active) => ({
        border: 'none', background: 'transparent', cursor: 'pointer', font: 'inherit',
        fontSize: 13, padding: '6px 2px', marginRight: 18,
        color: active ? T.brand : T.muted, borderBottom: active ? `2px solid ${T.brand}` : '2px solid transparent',
      }),
    }

    function pctColor(v) {
      if (v === null || v === undefined || !Number.isFinite(v)) return T.muted
      return v >= 0 ? T.up : T.down
    }

    function fmtPct(v) {
      return v === null || v === undefined || !Number.isFinite(v) ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`
    }

    // 单个条件的可读文本；fast/slow/rsiPeriod 取规则级参数
    function condText(cond, owner) {
      const kind = cond?.kind ?? ''
      let text = KIND_LABEL[kind] ?? kind
      if (kind.startsWith('factor_')) text += ` ${cond.factor ?? '?'}`
      if (kind.startsWith('ma_cross')) text += `(${owner?.maFast ?? 5}/${owner?.maSlow ?? 20})`
      if (kind.startsWith('rsi_')) text += `(${owner?.rsiPeriod ?? 14})`
      if (needsThreshold(kind) && cond.threshold != null && cond.threshold !== 0) text += ` ${cond.threshold}`
      if (needsPeriod(kind) && cond.period) text += ` · ${cond.period}`
      return text
    }

    // 规则全文：主条件 + 附加条件，按 AND / OR 拼接
    function ruleText(rule) {
      const extra = Array.isArray(rule.extra) ? rule.extra : []
      const parts = [condText(rule, rule), ...extra.map((c) => condText(c, rule))]
      return parts.join(rule.logic === 'OR' ? ' 或 ' : ' 且 ')
    }

    // 相对时间：如「3 分钟前」；空值显示「未触发过」
    function relTime(ts) {
      if (!ts) return '未触发过'
      const diff = Date.now() - new Date(ts).getTime()
      if (!Number.isFinite(diff)) return '未触发过'
      if (diff < 60_000) return '刚刚'
      if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
      if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
      if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`
      return new Date(ts).toLocaleDateString()
    }

    const PHASE_LABEL = { ARMED: '监控中', TRIGGERED: '待确认', COOLING: '冷却中', DISABLED: '已停用' }
    function phaseOf(rule) {
      if (rule.enabled === false) return 'DISABLED'
      const phase = rule.state?.phase
      return phase && PHASE_LABEL[phase] ? phase : 'ARMED'
    }
    const phaseColor = (phase) => (phase === 'ARMED' ? T.ok : phase === 'TRIGGERED' ? T.err : T.muted)

    // 选中态样式：只有当前项有边框，其余透明（同 ChartTab 周期按钮）
    const selStyle = (active) => (active
      ? { borderColor: T.brand, color: T.brand, fontWeight: 500 }
      : { borderColor: 'transparent', color: T.muted })

    // 顶部大盘条：每 10 秒轮询 market.index，展示三大指数；路由未就绪 / 报错时优雅降级为 '—'
    const INDEX_FALLBACK = ['上证指数', '深证成指', '创业板指']
    function MarketBar() {
      const [indices, setIndices] = React.useState(null) // null = 尚未加载成功
      React.useEffect(() => {
        let alive = true
        const tick = async () => {
          try {
            const res = await call('market.index')
            if (!alive) return
            // 兼容裸数组与 { indices: [...] } 两种返回形态
            const list = Array.isArray(res) ? res : Array.isArray(res?.indices) ? res.indices : []
            setIndices(list.length ? list : null)
          } catch { if (alive) setIndices(null) } // 404 / 报错：显示 '—'，不占位跳动
        }
        tick()
        const timer = setInterval(tick, 10_000)
        return () => { alive = false; clearInterval(timer) }
      }, [])
      const slots = (indices ?? INDEX_FALLBACK.map((name) => ({ name })))
      return h('div', {
        style: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '2px 16px', marginBottom: 8, fontSize: 12 },
        title: '大盘指数 · 每 10 秒刷新',
      },
        ...slots.map((it, i) => h('span', { key: i, style: { display: 'inline-flex', alignItems: 'baseline', gap: 6, whiteSpace: 'nowrap' } },
          h('span', { style: { color: T.muted } }, it?.name ?? INDEX_FALLBACK[i] ?? '—'),
          h('span', { style: { fontFamily: 'ui-monospace, Menlo, monospace' } },
            it?.price != null && Number.isFinite(Number(it.price)) ? Number(it.price).toFixed(2) : '—'),
          h('span', { style: { color: pctColor(Number(it?.changePercent)), minWidth: 54 } },
            fmtPct(it?.changePercent == null ? null : Number(it.changePercent)))))
      )
    }

    // webhook 推送设置：内联面板（非 modal），读写 webhook.get / webhook.set；接口不可用时提示功能不可用
    function WebhookPanel({ onClose, notify }) {
      const [url, setUrl] = React.useState('')
      const [enabled, setEnabled] = React.useState(false)
      const [unavailable, setUnavailable] = React.useState(false)
      const [err, setErr] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      React.useEffect(() => {
        let alive = true
        call('webhook.get').then((res) => {
          if (!alive) return
          setUrl(typeof res?.url === 'string' ? res.url : '')
          setEnabled(Boolean(res?.enabled))
        }).catch(() => { if (alive) setUnavailable(true) })
        return () => { alive = false }
      }, [])
      const save = async () => {
        setSaving(true); setErr('')
        try {
          await call('webhook.set', { url: url.trim(), enabled })
          notify({ tone: 'ok', text: '推送设置已保存' })
          onClose()
        } catch (e) {
          setErr(`保存失败：${String(e.message || e)}`)
        } finally { setSaving(false) }
      }
      return h('div', { style: { border: `1px dashed ${T.border}`, borderRadius: 8, padding: '8px 10px', marginBottom: 10 } },
        h('div', { style: { ...S.spread, marginBottom: 6 } },
          h('span', { style: S.title }, '告警推送（Webhook）'),
          h('button', { style: { ...S.btn, borderColor: 'transparent', color: T.muted }, onClick: onClose }, '收起 ▴')),
        unavailable
          ? h('div', { style: { ...S.muted, color: T.err } }, '推送功能不可用（接口未就绪），请稍后再试。')
          : h('div', null,
              h('div', { style: S.row },
                h('input', {
                  style: S.input, value: url, placeholder: 'Webhook URL，如 https://example.com/hook',
                  onChange: (e) => setUrl(e.target.value),
                }),
                h('button', {
                  style: { ...S.btn, ...selStyle(enabled) },
                  title: enabled ? '已启用：告警触发时推送到该 URL' : '已停用：点击启用推送',
                  onClick: () => setEnabled((v) => !v),
                }, enabled ? '已启用' : '已停用'),
                h('button', { style: S.btnBrand, disabled: saving, onClick: save }, saving ? '保存中…' : '保存')),
              h('div', { style: { ...S.muted, fontSize: 11, marginTop: 4 } }, '告警触发时向该 URL 发送 POST 请求，通知内容与告警记录一致。'),
              err ? h('div', { style: { ...S.muted, color: T.err, marginTop: 4 } }, err) : null))
    }

    // §3 面板根组件：全局状态 + 告警 SSE + 顶部导航，向下分发各标签页
    function App() {
      const [tab, setTab] = React.useState('watch')
      const [data, setData] = React.useState(null)
      const [quotes, setQuotes] = React.useState({})
      const [degraded, setDegraded] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [searchKey, setSearchKey] = React.useState('')
      const [hits, setHits] = React.useState([])
      const [form, setForm] = React.useState(null) // 预填的规则表单
      const [editing, setEditing] = React.useState(null) // 正在编辑的规则（null 表示未编辑）
      const [chartSymbol, setChartSymbol] = React.useState(null) // K 线页当前标的
      const [hookOpen, setHookOpen] = React.useState(false) // webhook 推送设置面板

      const refresh = React.useCallback(async () => {
        try {
          const res = await call('state')
          setData(res)
        } catch (error) {
          setNotice({ tone: 'err', text: String(error.message || error) })
        }
      }, [])

      React.useEffect(() => { refresh() }, [refresh])

      // 成功提示不常驻：3 秒后自动消失（错误 / 告警提示保留）
      React.useEffect(() => {
        if (!notice || notice.tone !== 'ok') return undefined
        const timer = setTimeout(() => setNotice(null), 3000)
        return () => clearTimeout(timer)
      }, [notice])

      // 告警流：独立 SSE 连接，页面隐藏时由浏览器保持
      React.useEffect(() => {
        const es = new EventSource(STREAM)
        es.onmessage = (msg) => {
          let event = null
          try { event = JSON.parse(msg.data) } catch { return }
          if (!event) return
          if (event.t === 'quotes') {
            setDegraded(Boolean(event.degraded))
            setQuotes((prev) => {
              const next = { ...prev }
              for (const q of event.quotes ?? []) next[q.symbol] = q
              return next
            })
          } else if (event.t === 'alert') {
            setData((prev) => (prev ? { ...prev, events: [event, ...(prev.events ?? [])] } : prev))
            setNotice({ tone: 'warn', text: `🔔 ${event.summary} — ${event.detail}` })
            // 通知侧栏角标（SidebarAlertIcon 独立订阅，收到即刷新计数）
            window.dispatchEvent(new Event('market-alert:event'))
          }
        }
        return () => es.close()
      }, [])

      // 轮询兜底：即使 SSE 断开（代理/休眠），自选快照也每 4 秒拉一次（W-04 自动刷新）
      React.useEffect(() => {
        const tick = async () => {
          const symbols = (data?.watchlist ?? []).map((w) => w.symbol)
          if (!symbols.length) return
          try {
            const res = await call('quotes', { symbols })
            setQuotes((prev) => {
              const next = { ...prev }
              for (const q of res.quotes ?? []) next[q.symbol] = q
              return next
            })
          } catch { /* 静默：下个节拍重试 */ }
        }
        const timer = setInterval(tick, 4_000)
        tick()
        return () => clearInterval(timer)
      }, [data?.watchlist])

      const run = async (tag, fn) => {
        setBusy(tag)
        setNotice(null)
        try { await fn() } catch (error) {
          setNotice({ tone: 'err', text: String(error.message || error) })
        } finally { setBusy('') }
      }

      const doSearch = () => run('search', async () => {
        const res = await call('search', { keyword: searchKey })
        setHits(res.hits ?? [])
      })

      const addWatch = (hit) => run('watch', async () => {
        await call('watch.add', { symbol: hit.symbol, name: hit.name })
        // 添加成功后收起搜索结果与搜索词：入口自动隐藏，反馈由自选列表本身承担
        setHits([])
        setSearchKey('')
        await refresh()
      })

      const removeWatch = async (w, confirmed) => {
        setBusy('rm')
        setNotice(null)
        try {
          await call('watch.remove', { symbol: w.symbol, confirm: Boolean(confirmed) })
          setNotice({ tone: 'ok', text: `已删除：${w.name}` })
          await refresh()
        } catch (error) {
          if (error.needConfirm && !confirmed) {
            if (window.confirm(`${w.name}：${error.message}，确定删除吗？`)) return removeWatch(w, true)
            return
          }
          setNotice({ tone: 'err', text: String(error.message || error) })
        } finally { setBusy('') }
      }

      // 持仓保护：payload.protection = { positionPrice, slPct, tpPct } 时，主规则之外
      // 并行创建止损（price_below）+ 止盈（price_above）两条 once 规则；任一失败按条报错
      const PROTECT_LABELS = ['主规则', '止损规则', '止盈规则']
      const protectRules = (payload, prot) => {
        const price = Number(prot.positionPrice)
        const sl = Number.isFinite(Number(prot.slPct)) && prot.slPct !== '' ? Number(prot.slPct) : 8
        const tp = Number.isFinite(Number(prot.tpPct)) && prot.tpPct !== '' ? Number(prot.tpPct) : 15
        const baseName = (payload.name || payload.symbol || '').trim()
        const mk = (kind, threshold, tag) => ({
          symbol: payload.symbol, kind, threshold, period: '15m', mode: 'once', cooldownMin: 5,
          name: `${baseName} ${tag}`, note: `${tag}：基于建仓价 ${price} 自动生成`,
        })
        return [
          call('rule.add', payload),
          call('rule.add', mk('price_below', price * (1 - sl / 100), '止损')),
          call('rule.add', mk('price_above', price * (1 + tp / 100), '止盈')),
        ]
      }
      const addRule = (payload) => run('rule', async () => {
        const prot = payload.protection
        const { protection, ...main } = payload
        if (!prot || !(Number(prot.positionPrice) > 0)) {
          const res = await call('rule.add', main)
          setNotice({ tone: 'ok', text: `规则已创建：${res.rule.name} ${ruleText(res.rule)}` })
          setForm(null)
          await refresh()
          return
        }
        const results = await Promise.allSettled(protectRules(main, prot))
        const failed = results.map((r, i) => (r.status === 'rejected' ? PROTECT_LABELS[i] : null)).filter(Boolean)
        if (failed.length) setNotice({ tone: 'err', text: `部分规则创建失败：${failed.join('、')}未创建成功（主规则已建则以主规则为准），请检查后重试或手动补建` })
        else {
          setNotice({ tone: 'ok', text: '已创建主规则 + 止损/止盈保护' })
          setForm(null)
        }
        await refresh()
      })

      const toggleRule = (rule) => run('toggle', async () => {
        await call('rule.update', { id: rule.id, enabled: !rule.enabled })
        await refresh()
      })

      const deleteRule = (rule) => run('del', async () => {
        await call('rule.delete', { id: rule.id })
        setNotice({ tone: 'ok', text: `已删除规则：${rule.name}` })
        if (editing?.id === rule.id) setEditing(null)
        await refresh()
      })

      // 保存编辑：payload = { id, ...fields }，由 RuleForm 组装
      const updateRule = (payload) => run('rule', async () => {
        const res = await call('rule.update', payload)
        setNotice({ tone: 'ok', text: `规则已更新：${(res.rule ?? payload).name ?? ''} ${res.rule ? ruleText(res.rule) : ''}`.trim() })
        setEditing(null)
        await refresh()
      })

      // 编辑入口：优先用 rule.get 回填（含 state），接口不可用时退回 state 里的规则对象
      const openEdit = (rule) => run('get', async () => {
        let full = rule
        try {
          const res = await call('rule.get', { id: rule.id })
          if (res.rule) full = { ...rule, ...res.rule, state: res.state ?? res.rule.state ?? rule.state }
        } catch { /* 接口未就绪：用列表数据回填 */ }
        setForm(null)
        setEditing(full)
      })

      const toggleMany = (ids, enabled) => run('many', async () => {
        await call('rule.toggleMany', { ids, enabled })
        setNotice({ tone: 'ok', text: `已批量${enabled ? '启用' : '停用'} ${ids.length} 条规则` })
        await refresh()
      })

      const deleteMany = (ids) => run('many', async () => {
        const results = await Promise.allSettled(ids.map((id) => call('rule.delete', { id })))
        const failed = results.filter((r) => r.status === 'rejected').length
        if (failed) setNotice({ tone: 'err', text: `批量删除：成功 ${ids.length - failed} 条，失败 ${failed} 条` })
        else setNotice({ tone: 'ok', text: `已批量删除 ${ids.length} 条规则` })
        if (editing && ids.includes(editing.id)) setEditing(null)
        await refresh()
      })

      const setWatchGroup = async (symbol, group) => call('watch.setGroup', { symbol, group })

      const groupToggle = (group, enabled) => run('group', async () => {
        await call('group.toggle', { group, enabled })
        setNotice({ tone: 'ok', text: `分组「${group}」的规则已批量${enabled ? '启用' : '停用'}` })
        await refresh()
      })

      const ackEvent = (event) => run('ack', async () => {
        await call('event.ack', { id: event.id })
        await refresh()
      })

      const clearEvents = () => run('clear', async () => {
        await call('event.clear')
        setNotice({ tone: 'ok', text: '已清空确认历史' })
        await refresh()
      })

      const startAlert = (w) => {
        setTab('rules')
        setEditing(null)
        setForm({ symbol: w.symbol, name: w.name, kind: 'price_above', threshold: '', period: '15m', mode: 'once', cooldownMin: 5 })
      }

      const watchlist = data?.watchlist ?? []
      const rules = data?.rules ?? []
      const events = data?.events ?? []
      const unacked = events.filter((e) => !e.acked).length

      // 多周期多空判断：自选变化时拉一次，之后每 90s 刷新（Host 侧另有 60s 缓存）
      const [trend, setTrend] = React.useState({})
      const trendKey = watchlist.map((w) => w.symbol).join(',')
      React.useEffect(() => {
        if (!trendKey) { setTrend({}); return }
        let dead = false
        const loadTrend = async () => {
          try {
            const res = await call('trend', { symbols: trendKey.split(',') })
            if (!dead) setTrend(res.trend ?? {})
          } catch { /* 静默：下个节拍重试 */ }
        }
        loadTrend()
        const timer = setInterval(loadTrend, 90_000)
        return () => { dead = true; clearInterval(timer) }
      }, [trendKey])

      return h('div', { style: S.root },
        // 顶部大盘条（tabs 之上常驻）
        h(MarketBar),

        h('div', { style: { ...S.spread, marginBottom: 10 } },
          h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 10 } },
            h('span', { style: { fontSize: 16, fontWeight: 600 } }, '行情告警'),
            degraded ? h('span', { style: { ...S.pill, color: T.muted, fontSize: 10 } }, '备源降级') : null),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
            h('button', {
              style: { ...S.btn, ...selStyle(hookOpen) },
              title: '告警 Webhook 推送设置',
              onClick: () => setHookOpen((v) => !v),
            }, '推送'),
            h('div', { style: S.muted, title: '告警引擎每 5 秒扫描一轮全部已武装规则；休市时段自动休眠不计入' },
              data?.engine?.running
                ? `引擎运行中 · 已扫描 ${data.engine.cycle} 轮 · 最近扫描 ${data.engine.lastRunAt ? new Date(data.engine.lastRunAt).toLocaleTimeString() : '—'}`
                : '引擎未运行'))),

        hookOpen ? h(WebhookPanel, { onClose: () => setHookOpen(false), notify: setNotice }) : null,

        h('div', { style: { borderBottom: `1px solid ${T.border}`, marginBottom: 12 } },
          h('button', { style: S.tab(tab === 'watch'), onClick: () => setTab('watch') }, `自选 ${watchlist.length}`),
          h('button', { style: S.tab(tab === 'chart'), onClick: () => setTab('chart') }, 'K 线'),
          h('button', { style: S.tab(tab === 'feed'), onClick: () => setTab('feed') }, '事件'),
          h('button', { style: S.tab(tab === 'factors'), onClick: () => setTab('factors') }, '因子库'),
          h('button', { style: S.tab(tab === 'matrix'), onClick: () => setTab('matrix') }, '雷达'),
          h('button', { style: S.tab(tab === 'rules'), onClick: () => setTab('rules') }, `告警规则 ${rules.length}`),
          h('button', { style: S.tab(tab === 'events'), onClick: () => setTab('events') }, `告警记录 ${unacked ? `(${unacked} 未确认)` : ''}`)),

        notice ? h('div', { style: { border: `1px solid ${notice.tone === 'ok' ? T.ok : notice.tone === 'warn' ? T.brand : T.err}`, borderRadius: 8, padding: '7px 11px', marginBottom: 10, fontSize: 12.5, whiteSpace: 'pre-wrap' } }, notice.text) : null,

        tab === 'watch' ? h(WatchTab, {
          watchlist, quotes, data, groups: data?.groups, busy, searchKey, setSearchKey, hits,
          doSearch, addWatch, removeWatch, startAlert, refresh, setWatchGroup, groupToggle, trend,
        }) : null,

        tab === 'chart' ? h(ChartTab, {
          watchlist, quotes, events, defaultSymbol: chartSymbol ?? watchlist[0]?.symbol ?? '',
          onSymbolChange: setChartSymbol,
        }) : null,

        tab === 'feed' ? h(FeedTab, { notify: setNotice }) : null,

        tab === 'factors' ? h(FactorsTab, { watchlist, notify: setNotice }) : null,

        tab === 'matrix' ? h(MatrixTab, { watchlist, notify: setNotice }) : null,

        tab === 'rules' ? h(RulesTab, {
          rules, data, watchlist, form, setForm, editing, setEditing, openEdit, busy,
          addRule, updateRule, toggleRule, deleteRule, toggleMany, deleteMany, notify: setNotice,
        }) : null,

        tab === 'events' ? h(EventsTab, {
          events, busy, ackEvent, clearEvents,
        }) : null,
      )
    }

    // 多周期多空行内标签：红=多头（score≥3）绿=空头（≤1）灰=中性
    const TREND_TAGS = [
      ['5m', '5分'], ['15m', '15分'], ['30m', '30分'], ['60m', '60分'], ['1d', '日'], ['1w', '周'], ['1M', '月'],
    ]
    const TREND_COLOR = { up: '#e53935', down: '#2ea44f', flat: 'rgba(127,127,127,0.55)' }

    function TrendTags({ row }) {
      if (!row) return h('span', { style: { ...S.muted, fontSize: 10 } }, '…')
      return h('span', { style: { display: 'inline-flex', gap: 3 } },
        ...TREND_TAGS.map(([period, label]) => {
          const cell = row[period]
          const dir = cell ? cell.dir : 'flat'
          return h('span', {
            key: period,
            style: {
              fontSize: 10, padding: '0 4px', borderRadius: 4, lineHeight: '15px',
              color: '#fff', background: TREND_COLOR[dir], opacity: cell ? 1 : 0.4,
            },
            title: cell ? `${period}：MA 多空得分 ${cell.score}/3（${dir === 'up' ? '多头' : dir === 'down' ? '空头' : '中性'}）` : `${period}：数据不可用`,
          }, label)
        }))
    }

    // §4 标签页组件（自选 / 因子矩阵 / K 线 / 因子库 / 告警规则 / 事件流 / 告警记录）
    function WatchTab(props) {
      const {
        watchlist, quotes, busy, searchKey, setSearchKey, hits, doSearch, addWatch, removeWatch, startAlert, data,
        groups, setWatchGroup, groupToggle, trend,
      } = props
      const [groupFilter, setGroupFilter] = React.useState('') // '' = 全部
      const [manageOpen, setManageOpen] = React.useState(false)
      const [picked, setPicked] = React.useState([]) // 选中的自选 symbol
      const [groupPick, setGroupPick] = React.useState('')
      const [newGroup, setNewGroup] = React.useState('')
      const [groupErr, setGroupErr] = React.useState('')
      // 分组列表由 Host 的 state.groups 提供；未上线（undefined / 空）时从自选的 group 字段兜底推导
      const safeGroups = React.useMemo(() => {
        if (Array.isArray(groups) && groups.length) return groups
        const acc = new Map()
        for (const w of watchlist) {
          const g = w.group || DEFAULT_GROUP
          const item = acc.get(g) ?? { group: g, symbols: 0, rules: 0, enabledRules: 0 }
          item.symbols += 1
          const own = (data?.rules ?? []).filter((r) => r.symbol === w.symbol)
          item.rules += own.length
          item.enabledRules += own.filter((r) => r.enabled).length
          acc.set(g, item)
        }
        return [...acc.values()]
      }, [groups, watchlist, data?.rules])

      const togglePick = (sym) => setPicked((prev) => (prev.includes(sym) ? prev.filter((s) => s !== sym) : [...prev, sym]))
      const shown = watchlist.filter((w) => !groupFilter || (w.group || DEFAULT_GROUP) === groupFilter)
      const shownPicked = picked.filter((s) => shown.some((w) => w.symbol === s))

      // 给选中标的设置分组：新分组名优先，否则用下拉里选的现有分组
      const applyGroup = async () => {
        const target = newGroup.trim().slice(0, 16) || groupPick
        if (!target) { setGroupErr('请选择现有分组或输入新分组名'); return }
        if (!shownPicked.length) { setGroupErr('请先勾选标的'); return }
        setGroupErr('')
        const results = await Promise.allSettled(shownPicked.map((sym) => setWatchGroup(sym, target)))
        const failed = results.filter((r) => r.status === 'rejected')
        if (failed.length) setGroupErr(`设置失败 ${failed.length} 个：${failed[0].reason?.message ?? failed[0].reason}`)
        else { setNewGroup(''); setPicked([]) }
        await props.refresh()
      }

      return h('div', null,
        h('div', { style: { ...S.card } },
          h('div', { style: S.row },
            h('input', {
              style: S.input, value: searchKey, placeholder: '代码 / 名称 / 拼音缩写，如 600519、茅台、RB2610、00700、AAPL',
              onChange: (e) => setSearchKey(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') doSearch() },
            }),
            h('button', { style: S.btnBrand, disabled: Boolean(busy), onClick: doSearch }, busy === 'search' ? '搜索中…' : '搜索')),
          hits.length
            ? h('div', { style: { marginTop: 8 } },
                ...hits.map((hit) => h('div', { key: hit.symbol, style: { ...S.row, justifyContent: 'space-between' } },
                  h('span', null, hit.name, h('span', { style: { ...S.muted, marginLeft: 8, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 11 } }, hit.symbol),
                    h('span', { style: { ...S.pill, marginLeft: 8, fontSize: 10 } }, MARKET_TAG[hit.market] ?? hit.market)),
                  h('button', { style: S.btn, disabled: Boolean(busy), onClick: () => addWatch(hit) }, '加自选'))))
            : (searchKey ? h('div', { style: { ...S.muted, marginTop: 6 } }, '无结果') : null)),

        h('div', { style: S.card },
          h('div', { style: { ...S.spread, marginBottom: 6 } },
            h('span', { style: S.title }, '自选列表'),
            h('span', { style: S.muted }, `${watchlist.length} 个标的 · 快照自动推送`)),

          // 分组标签行：「全部」+ 各分组；只有当前分组有边框
          h('div', { style: { ...S.row, flexWrap: 'wrap', marginBottom: 4 } },
            h('button', {
              key: '__all',
              style: { ...S.btn, ...selStyle(!groupFilter) },
              onClick: () => setGroupFilter(''),
            }, `全部 ${watchlist.length}`),
            ...safeGroups.map((g) => h('button', {
              key: g.group,
              style: { ...S.btn, ...selStyle(groupFilter === g.group) },
              onClick: () => setGroupFilter(g.group),
              title: `${g.symbols ?? 0} 个标的 · ${g.enabledRules ?? 0}/${g.rules ?? 0} 条规则启用`,
            }, `${g.group} ${g.symbols ?? ''}`)),
            h('button', {
              style: { ...S.btn, marginLeft: 'auto', ...selStyle(manageOpen) },
              onClick: () => setManageOpen((v) => !v),
            }, manageOpen ? '收起分组管理 ▴' : '管理分组 ▾')),

          manageOpen
            ? h('div', { style: { border: `1px dashed ${T.border}`, borderRadius: 8, padding: '6px 10px', marginBottom: 8 } },
                h('div', { style: { ...S.row, flexWrap: 'wrap' } },
                  h('span', { style: S.muted }, `已勾选 ${shownPicked.length} 个标的`),
                  h('select', {
                    style: { ...S.input, appearance: 'auto', width: 140, maxWidth: 140 },
                    value: groupPick, onChange: (e) => setGroupPick(e.target.value),
                    title: '选择现有分组',
                  },
                    h('option', { value: '' }, '选择现有分组…'),
                    ...safeGroups.map((g) => h('option', { key: g.group, value: g.group }, g.group))),
                  h('span', { style: S.muted }, '或'),
                  h('input', {
                    style: { ...S.input, width: 140, maxWidth: 140 }, value: newGroup, maxLength: 16,
                    placeholder: '输入新分组名', onChange: (e) => setNewGroup(e.target.value),
                  }),
                  h('button', {
                    style: S.btnBrand, disabled: Boolean(busy) || !shownPicked.length,
                    onClick: applyGroup,
                  }, '设置分组')),
                groupErr ? h('div', { style: { ...S.muted, color: T.err, marginTop: 4 } }, groupErr) : null,
                h('div', { style: { ...S.muted, marginTop: 6, marginBottom: 2 } }, '整组批量启停（作用于该分组下所有标的的规则）：'),
                ...safeGroups.map((g) => h('div', { key: `mg-${g.group}`, style: { ...S.row, justifyContent: 'space-between' } },
                  h('span', null, g.group, h('span', { style: { ...S.muted, marginLeft: 8 } }, `${g.symbols ?? 0} 标的 · ${g.enabledRules ?? 0}/${g.rules ?? 0} 启用`)),
                  h('div', { style: { display: 'flex', gap: 6 } },
                    h('button', { style: S.btn, disabled: Boolean(busy), onClick: () => groupToggle(g.group, true) }, '批量启用规则'),
                    h('button', { style: S.btn, disabled: Boolean(busy), onClick: () => groupToggle(g.group, false) }, '批量停用规则')))))
            : null,

          watchlist.length === 0
            ? h('div', { style: S.muted }, '还没有自选标的，用上方搜索添加。')
            : (shown.length === 0
              ? h('div', { style: S.muted }, `分组「${groupFilter}」下没有标的。`)
              : h('div', null,
                ...shown.map((w) => {
                  const q = quotes[w.symbol]
                  const groupName = w.group || DEFAULT_GROUP
                  return h('div', { key: w.symbol, style: { ...S.row, justifyContent: 'space-between', borderTop: `1px solid ${T.border}`, paddingTop: 6 } },
                    h('div', { style: { minWidth: 0, display: 'flex', alignItems: 'center' } },
                      h('input', {
                        type: 'checkbox', checked: picked.includes(w.symbol), title: '勾选后可在「管理分组」里设置分组',
                        onChange: () => togglePick(w.symbol),
                      }),
                      h('span', { style: { fontWeight: 500, marginLeft: 6 } }, w.name),
                      h('span', { style: { ...S.muted, marginLeft: 8, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 11 } }, w.symbol),
                      // 「默认」分组不显示胶囊，避免满屏噪音
                      groupName !== DEFAULT_GROUP
                        ? h('span', { style: { ...S.pill, marginLeft: 6, fontSize: 10, color: T.brand, borderColor: T.brand }, title: '分组' }, groupName)
                        : null,
                      q?.degraded ? h('span', { style: { ...S.pill, marginLeft: 6, fontSize: 10, color: T.muted } }, '备源') : null),
                    h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
                      h(TrendTags, { row: trend?.[w.symbol] }),
                      h('span', { style: { fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12.5 } },
                        q ? Number(q.price).toFixed(q.price > 100 ? 2 : 3) : '—'),
                      h('span', { style: { color: pctColor(q?.changePercent), fontSize: 12, minWidth: 52, textAlign: 'right' } },
                        fmtPct(q?.changePercent)),
                      h('button', { style: S.btn, onClick: () => startAlert(w) }, '设告警'),
                      h('button', {
                        style: { ...S.btn, color: T.err }, disabled: Boolean(busy),
                        onClick: () => {
                          const n = data?.rules?.filter((r) => r.symbol === w.symbol && r.enabled).length ?? 0
                          if (n > 0) {
                            if (!window.confirm(`${w.name} 存在 ${n} 条启用中的告警规则，删除后将一并失效，确定？`)) return
                          }
                          removeWatch(w, n > 0)
                        },
                      }, '删除')))
                })))))
    }

    function smaOf(closes, period) {
      return closes.map((_, i) => {
        if (i + 1 < period) return null
        let sum = 0
        for (let j = i - period + 1; j <= i; j += 1) sum += closes[j]
        return sum / period
      })
    }

    const MA_DEFS = [
      { n: 5, color: '#e6b422' },
      { n: 10, color: '#4a9eff' },
      { n: 20, color: '#c655e0' },
      { n: 60, color: '#8bc34a' },
    ]
    const PERIOD_BTNS = [
      ['1m', '1分'], ['5m', '5分'], ['15m', '15分'], ['30m', '30分'], ['60m', '60分'],
      ['1d', '日'], ['1w', '周'], ['1M', '月'],
    ]

    // 副图指标下拉选项
    const INDICATOR_OPTS = [
      ['macd', 'MACD'],
      ['kdj', 'KDJ'],
      ['rsi', 'RSI'],
      ['none', '隐藏副图'],
    ]

    function emaOf(values, n) {
      const out = new Array(values.length).fill(null)
      let sum = 0
      for (let i = 0; i < values.length; i += 1) {
        if (i < n) { sum += values[i]; if (i === n - 1) out[i] = sum / n; continue }
        out[i] = out[i - 1] + (2 / (n + 1)) * (values[i] - out[i - 1])
      }
      return out
    }

    // MACD(12,26,9)：返回 dif / dea / hist（hist = 2*(dif-dea)）
    function macdCalc(closes) {
      const ema12 = emaOf(closes, 12)
      const ema26 = emaOf(closes, 26)
      const dif = closes.map((_, i) => (ema12[i] !== null && ema26[i] !== null ? ema12[i] - ema26[i] : null))
      const valid = dif.map((v) => (v === null ? 0 : v))
      const deaRaw = emaOf(valid, 9)
      const dea = deaRaw.map((v, i) => (dif[i] === null ? null : v))
      const hist = dif.map((v, i) => (v !== null && dea[i] !== null ? 2 * (v - dea[i]) : null))
      return { dif, dea, hist }
    }

    // KDJ(9,3,3)：返回 k / d / j
    function kdjCalc(bars) {
      const n = 9
      const k = new Array(bars.length).fill(null)
      const d = new Array(bars.length).fill(null)
      const j = new Array(bars.length).fill(null)
      let pk = 50
      let pd = 50
      for (let i = 0; i < bars.length; i += 1) {
        const from = Math.max(0, i - n + 1)
        let hh = -Infinity
        let ll = Infinity
        for (let t = from; t <= i; t += 1) {
          if (bars[t].h > hh) hh = bars[t].h
          if (bars[t].l < ll) ll = bars[t].l
        }
        const rsv = hh === ll ? 50 : ((bars[i].c - ll) / (hh - ll)) * 100
        pk = (2 / 3) * pk + (1 / 3) * rsv
        pd = (2 / 3) * pd + (1 / 3) * pk
        k[i] = pk; d[i] = pd; j[i] = 3 * pk - 2 * pd
      }
      return { k, d, j }
    }

    // RSI(n)：Wilder 平滑，返回三条 {name, values}
    function rsiCalc(closes, periods = [6, 12, 24]) {
      return periods.map((n) => {
        const out = new Array(closes.length).fill(null)
        let avgUp = 0
        let avgDn = 0
        for (let i = 1; i < closes.length; i += 1) {
          const ch = closes[i] - closes[i - 1]
          const up = Math.max(ch, 0)
          const dn = Math.max(-ch, 0)
          if (i <= n) {
            avgUp += up / n
            avgDn += dn / n
            if (i === n) out[i] = avgDn === 0 ? 100 : 100 - 100 / (1 + avgUp / avgDn)
          } else {
            avgUp = (avgUp * (n - 1) + up) / n
            avgDn = (avgDn * (n - 1) + dn) / n
            out[i] = avgDn === 0 ? 100 : 100 - 100 / (1 + avgUp / avgDn)
          }
        }
        return { name: `RSI${n}`, values: out, color: '#4a9eff' }
      })
    }

    // 各副图指标的计算与绘制定义
    const IND_SERIES = {
      macd(bars) {
        const closes = bars.map((b) => b.c)
        const { dif, dea, hist } = macdCalc(closes)
        return {
          lines: [
            { name: 'DIF', values: dif, color: '#e6b422' },
            { name: 'DEA', values: dea, color: '#4a9eff' },
          ],
          hist: { values: hist, colorOf: (v) => (v >= 0 ? 'rgba(229,57,53,0.7)' : 'rgba(46,164,79,0.7)') },
          fixed: null,
        }
      },
      kdj(bars) {
        const { k, d, j } = kdjCalc(bars)
        return {
          lines: [
            { name: 'K', values: k, color: '#e6b422' },
            { name: 'D', values: d, color: '#4a9eff' },
            { name: 'J', values: j, color: '#c655e0' },
          ],
          hist: null,
          fixed: [-10, 110],
        }
      },
      rsi(bars) {
        return {
          lines: rsiCalc(bars.map((b) => b.c)),
          hist: null,
          fixed: [0, 100],
        }
      },
    }

    // ---- 因子雷达 ---------------------------------------------------------

    const MATRIX_PERIODS = ['15m', '30m', '60m', '1d']

    /** 雷达格子底色：score>0 红（IC 方向看多）、<0 绿（看空），强度按 |score| */
    function matrixCellBg(score) {
      if (!Number.isFinite(score) || score === 0) return 'transparent'
      const a = Math.min(0.75, Math.abs(score) * 1.2 + 0.08)
      return score > 0 ? `rgba(229,57,53,${a})` : `rgba(46,164,79,${a})`
    }

    function MatrixTab({ watchlist, notify }) {
      const [period, setPeriod] = React.useState('60m')
      const [q, setQ] = React.useState('')
      const [data, setData] = React.useState(null) // { factors, rows }
      const [loading, setLoading] = React.useState(false)
      const [dirOnly, setDirOnly] = React.useState(true) // 只显示有 IC 方向的因子行

      const load = React.useCallback(async () => {
        const symbols = [...new Set((watchlist ?? []).map((w) => w.symbol).filter(Boolean))]
        if (!symbols.length) return
        setLoading(true)
        try {
          const res = await call('factor.matrix', { symbols, period })
          setData(res)
        } catch (e) { notify?.({ tone: 'err', text: `雷达加载失败：${e.message ?? e}` }) }
        finally { setLoading(false) }
      }, [period, watchlist])

      React.useEffect(() => { load() }, [load])
      React.useEffect(() => {
        const t = setInterval(load, 60_000)
        return () => clearInterval(t)
      }, [load])

      const symbols = React.useMemo(() => (data?.rows ?? []).map((r) => r.symbol), [data])
      const rows = React.useMemo(() => {
        const list = data?.factors ?? []
        const scored = list.map((f) => {
          let peak = 0
          for (const r of data?.rows ?? []) {
            const v = r.values?.[f.name]
            if (v && v.dir) {
              const score = v.dir * (v.pct * 2 - 1)
              if (Math.abs(score) > Math.abs(peak)) peak = score
            }
          }
          return { ...f, peak }
        })
        const q2 = q.trim().toUpperCase()
        return scored
          .filter((f) => (dirOnly ? Math.abs(f.peak) > 0 : true))
          .filter((f) => (q2 ? f.name.includes(q2) || (f.description ?? '').toUpperCase().includes(q2) : true))
          .sort((a, b) => Math.abs(b.peak) - Math.abs(a.peak))
      }, [data, q, dirOnly])

      const fmt = (v) => {
        if (v === null || v === undefined || !Number.isFinite(v)) return '—'
        const abs = Math.abs(v)
        if (abs >= 1e5 || (abs > 0 && abs < 0.01)) return v.toExponential(1)
        if (abs >= 1000) return String(Math.round(v))
        return String(Math.round(v * 100) / 100)
      }

      return h('div', null,
        h('div', { style: { ...S.card } },
          h('div', { style: { ...S.row, flexWrap: 'wrap' } },
            ...MATRIX_PERIODS.map((p) => h('button', {
              key: p,
              style: { ...S.btn, ...(period === p ? { borderColor: T.brand, color: T.brand } : {}) },
              onClick: () => setPeriod(p),
            }, p)),
            h('input', {
              style: { ...S.input, maxWidth: 180 },
              value: q, placeholder: '搜因子名/说明',
              onChange: (e) => setQ(e.target.value),
            }),
            h('button', {
              style: { ...S.btn, ...(dirOnly ? { borderColor: T.brand, color: T.brand } : {}) },
              title: '只显示至少在一个标的上可判方向的因子（有 IC）',
              onClick: () => setDirOnly((v) => !v),
            }, dirOnly ? '仅有效因子' : '全部因子'),
            h('button', { style: S.btn, onClick: load, disabled: loading }, loading ? '计算中…' : '刷新'),
            h('span', { style: { marginLeft: 'auto', ...S.muted, fontSize: 11 } },
              `行按信号强度排序 · 格底色 = IC 方向 × 当前分位 · 60s 缓存`))),
        !symbols.length && !loading ? h('div', { style: { ...S.card, ...S.muted } }, '自选列表为空——先到「自选」页添加标的。') : null,
        h('div', { style: { ...S.card, overflowX: 'auto' } },
          h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: 12 } },
            h('thead', null,
              h('tr', null,
                h('th', { style: { textAlign: 'left', padding: '5px 8px', borderBottom: `2px solid ${T.border}`, position: 'sticky', left: 0, background: T.card, minWidth: 150 } }, '因子'),
                ...symbols.map((sym) => {
                  const w = (watchlist ?? []).find((x) => x.symbol === sym)
                  return h('th', { key: sym, style: { textAlign: 'right', padding: '5px 8px', borderBottom: `2px solid ${T.border}`, whiteSpace: 'nowrap' } },
                    w?.name && w.name !== sym ? `${w.name}` : sym)
                }))),
            h('tbody', null,
              ...rows.map((f) => h('tr', { key: f.name },
                h('td', { style: { padding: '3px 8px', borderBottom: `1px solid ${T.border}`, position: 'sticky', left: 0, background: T.card, whiteSpace: 'nowrap' }, title: `${f.expression ?? ''}\n${f.description ?? ''}` },
                  h('span', { style: { fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 11.5 } }, f.name)),
                ...symbols.map((sym) => {
                  const r = (data?.rows ?? []).find((x) => x.symbol === sym)
                  const v = r?.values?.[f.name]
                  const score = v && v.dir ? v.dir * (v.pct * 2 - 1) : NaN
                  const tip = v ? `${sym} ${f.name}\n当前 ${fmt(v.last)}（分位 ${(v.pct * 100).toFixed(0)}%）\nIC ${v.ic ?? '—'} → ${v.dir > 0 ? '因子值高=看多' : v.dir < 0 ? '因子值高=看空' : '方向未知'}` : (r?.error ?? '—')
                  return h('td', {
                    key: sym,
                    title: tip,
                    style: {
                      padding: '3px 8px', textAlign: 'right', borderBottom: `1px solid ${T.border}`,
                      background: matrixCellBg(score),
                      fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 11.5,
                      whiteSpace: 'nowrap', cursor: 'help',
                      color: Number.isFinite(score) && Math.abs(score) > 0.6 ? '#fff' : undefined,
                    },
                  }, v ? fmt(v.last) : '—')
                })))))))
    }

    function ChartTab({ watchlist, events, defaultSymbol, onSymbolChange }) {
      const [symbol, setSymbol] = React.useState(defaultSymbol)
      const [period, setPeriod] = React.useState('15m')
      const [indicator, setIndicator] = React.useState('macd')
      const [factorName, setFactorName] = React.useState('')
      const [factorThr, setFactorThr] = React.useState('0')
      const [factorSer, setFactorSer] = React.useState(null)
      const [factorList, setFactorList] = React.useState([])
      const [bars, setBars] = React.useState(null)
      const [quote, setQuote] = React.useState(null)
      const [error, setError] = React.useState('')
      const [loading, setLoading] = React.useState(false)
      const [hover, setHover] = React.useState(null) // bar index
      const canvasRef = React.useRef(null)

      React.useEffect(() => { setSymbol(defaultSymbol) }, [defaultSymbol])

      const load = React.useCallback(async () => {
        if (!symbol) return
        setLoading(true)
        try {
          const res = await call('bars', { symbol, period, count: 180 })
          setBars(res.bars ?? [])
          setQuote(res.quote ?? null)
          setError('')
        } catch (e) {
          setError(String(e.message || e))
        } finally { setLoading(false) }
      }, [symbol, period])

      React.useEffect(() => { load() }, [load])
      // K 线自动刷新：活跃标的每 15 秒拉一次新 bar
      React.useEffect(() => {
        const timer = setInterval(load, 15_000)
        return () => clearInterval(timer)
      }, [load])

      // 因子列表（副图下拉）；失败静默，不影响 K 线
      React.useEffect(() => {
        call('factor.list', {}).then((r) => setFactorList((r.factors ?? []).filter((f) => f.active))).catch(() => {})
      }, [])

      // 因子序列：随标的/周期/因子变化拉取，60 秒自动刷新（与因子库页同缓存节奏）
      React.useEffect(() => {
        if (!factorName) { setFactorSer(null); return }
        let dead = false
        const pull = () => call('factor.values', { symbol, period })
          // full = 全长序列（host ≥0.9.2）；旧 host 只有 60 点 series，退回使用（只覆盖最近 60 根）
          .then((r) => { const v = r.values?.[factorName]; if (!dead) setFactorSer(v?.full ?? v?.series ?? null) })
          .catch(() => {})
        pull()
        const t = setInterval(pull, 60_000)
        return () => { dead = true; clearInterval(t) }
      }, [factorName, symbol, period])

      // 告警标记：按 barT 定位；价格类告警定位到事件时刻所在的最后一根 bar
      const markers = React.useMemo(() => {
        if (!bars || !bars.length) return []
        const lastBar = bars[bars.length - 1]
        return (events ?? [])
          .filter((e) => e.symbol === symbol)
          .map((e) => {
            let idx = e.barT ? bars.findIndex((b) => b.t === e.barT) : -1
            if (idx < 0) {
              // 无 barT（价格类）：落在事件时刻之前最近的 bar
              const at = new Date(e.at + 8 * 3_600_000)
              const key = `${at.toISOString().slice(0, 10)} ${String(at.getUTCHours()).padStart(2, '0')}:${String(at.getUTCMinutes()).padStart(2, '0')}`
              for (let i = bars.length - 1; i >= 0; i -= 1) {
                if (bars[i].t <= `${key}:59`) { idx = i; break }
              }
            }
            if (idx < 0 && bars.length) idx = bars.length - 1
            return idx >= 0 ? { idx, acked: e.acked } : null
          })
          .filter(Boolean)
      }, [bars, events, symbol])

      // 绘制
      React.useEffect(() => {
        const canvas = canvasRef.current
        if (!canvas || !bars || !bars.length) return
        const dpr = window.devicePixelRatio || 1
        const width = canvas.clientWidth
        const height = canvas.clientHeight
        canvas.width = Math.round(width * dpr)
        canvas.height = Math.round(height * dpr)
        const g = canvas.getContext('2d')
        g.setTransform(dpr, 0, 0, dpr, 0, 0)
        g.clearRect(0, 0, width, height)

        const view = bars.slice(-Math.min(bars.length, 120))
        const off = bars.length - view.length
        const closes = view.map((b) => b.c)
        const maSeries = MA_DEFS.map((d) => smaOf(closes, d.n))
        const highs = view.map((b) => b.h)
        const lows = view.map((b) => b.l)
        const maxV = Math.max(...view.map((b) => b.v ?? 0), 1)
        const padR = 56
        const padB = 20
        const hasInd = indicator !== 'none' && IND_SERIES[indicator]
        const hasFactor = Boolean(factorName && factorSer && factorSer.some((v) => Number.isFinite(v)))
        const thr = Number(factorThr)
        const hasThr = Number.isFinite(thr)
        const both = hasInd && hasFactor
        const priceH = ((hasInd || hasFactor) ? (both ? height * 0.4 : height * 0.48) : height * 0.72) - 12
        const volTop = priceH + 16
        const volH = (hasInd || hasFactor) ? height * 0.1 : height - volTop - padB
        const indTop = volTop + volH + 8
        const indH = hasInd ? (hasFactor ? height * 0.16 : height - indTop - padB) : 0
        const fTop = hasFactor ? indTop + indH + 8 : 0
        const fH = hasFactor ? height - fTop - padB : 0
        const flatMas = maSeries.flat().filter((v) => v !== null && Number.isFinite(v))
        let hi = Math.max(...highs, ...flatMas)
        let lo = Math.min(...lows, ...flatMas)
        if (!Number.isFinite(hi) || !Number.isFinite(lo)) { hi = Math.max(...highs); lo = Math.min(...lows) }
        const span = (hi - lo) || 1
        hi += span * 0.05
        lo -= span * 0.05
        const step = (width - padR) / view.length
        const bw = Math.max(2, Math.min(11, step * 0.62))
        const yOf = (v) => 8 + (priceH - 8) * (1 - (v - lo) / (hi - lo))
        const xOf = (i) => (i + 0.5) * step

        // 网格与价格轴
        g.strokeStyle = 'rgba(127,127,127,0.18)'
        g.fillStyle = 'rgba(127,127,127,0.85)'
        g.font = '10px ui-monospace, Menlo, monospace'
        for (let k = 0; k <= 4; k += 1) {
          const v = lo + ((hi - lo) * k) / 4
          const y = yOf(v)
          g.beginPath(); g.moveTo(0, y); g.lineTo(width - padR, y); g.stroke()
          g.fillText(Number(v).toFixed(v > 500 ? 0 : 2), width - padR + 4, y + 3)
        }

        // 成交量（锚定成交量区底部，不与副图重叠）
        const volBottom = volTop + volH
        for (let i = 0; i < view.length; i += 1) {
          const vh = ((view[i].v ?? 0) / maxV) * volH
          g.fillStyle = view[i].c >= view[i].o ? 'rgba(229,57,53,0.55)' : 'rgba(46,164,79,0.55)'
          g.fillRect(xOf(i) - bw / 2, volBottom - vh, bw, vh)
        }

        // 副图指标窗格（MACD / KDJ / RSI）
        if (hasInd) {
          const def = IND_SERIES[indicator](view)
          // 面板底色与分隔线
          g.fillStyle = 'rgba(127,127,127,0.05)'
          g.fillRect(0, indTop, width - padR, indH)
          g.strokeStyle = 'rgba(127,127,127,0.25)'
          g.beginPath(); g.moveTo(0, indTop - 4); g.lineTo(width - padR, indTop - 4); g.stroke()

          let ihi = -Infinity
          let ilo = Infinity
          const all = def.lines.flatMap((l) => l.values).concat(def.hist ? def.hist.values : [])
          for (const v of all) {
            if (v !== null && Number.isFinite(v)) {
              if (v > ihi) ihi = v
              if (v < ilo) ilo = v
            }
          }
          if (def.fixed) { ilo = def.fixed[0]; ihi = def.fixed[1] }
          if (!Number.isFinite(ihi) || !Number.isFinite(ilo)) { ihi = 1; ilo = 0 }
          let ispan = ihi - ilo
          if (ispan <= 0) { ispan = Math.abs(ihi) * 0.1 || 1; ilo -= ispan / 2; ihi += ispan / 2 }
          const pad = ispan * 0.08
          ilo -= pad; ihi += pad
          const iyOf = (v) => indTop + indH * (1 - (v - ilo) / (ihi - ilo))

          // 副图数值轴
          g.strokeStyle = 'rgba(127,127,127,0.18)'
          g.fillStyle = 'rgba(127,127,127,0.85)'
          for (let k2 = 0; k2 <= 2; k2 += 1) {
            const v = ilo + ((ihi - ilo) * k2) / 2
            const y = iyOf(v)
            g.beginPath(); g.moveTo(0, y); g.lineTo(width - padR, y); g.stroke()
            g.fillText(Number(v).toFixed(Math.abs(ihi) < 10 ? 2 : 0), width - padR + 4, y + 3)
          }
          // 零轴
          if (ilo < 0 && ihi > 0) {
            g.strokeStyle = 'rgba(127,127,127,0.3)'
            g.beginPath(); g.moveTo(0, iyOf(0)); g.lineTo(width - padR, iyOf(0)); g.stroke()
          }

          // 柱状（MACD 红绿柱）
          if (def.hist) {
            const mh = Math.max(Math.abs(iyOf(0) - indTop), iyOf(0) - indTop, 1)
            for (let i = 0; i < view.length; i += 1) {
              const v = def.hist.values[i]
              if (v === null || !Number.isFinite(v)) continue
              const hgt = Math.abs(iyOf(v) - iyOf(0))
              g.fillStyle = def.hist.colorOf(v)
              g.fillRect(xOf(i) - bw / 2, v >= 0 ? iyOf(0) - hgt : iyOf(0), bw, hgt)
            }
          }

          // 指标线
          for (const line of def.lines) {
            g.strokeStyle = line.color
            g.lineWidth = 1
            g.beginPath()
            let started = false
            for (let i = 0; i < line.values.length; i += 1) {
              const v = line.values[i]
              if (v === null || !Number.isFinite(v)) { started = false; continue }
              if (!started) { g.moveTo(xOf(i), iyOf(v)); started = true } else g.lineTo(xOf(i), iyOf(v))
            }
            g.stroke()
          }

          // 面板标题与悬停值
          const hi = hover !== null && hover >= 0 && hover < view.length ? hover : view.length - 1
          const label = def.lines.map((l) => {
            const v = l.values[hi]
            return `${l.name} ${v !== null && v !== undefined && Number.isFinite(v) ? v.toFixed(2) : '—'}`
          }).join(' ')
          g.fillStyle = 'rgba(127,127,127,0.9)'
          g.fillText(`${indicator.toUpperCase()}  ${label}`, 4, indTop + 11)
        }

        // 因子副图窗格：曲线 + 阈值线 + 触发底纹，价格区标穿越圆点
        if (hasFactor) {
          // 序列末对齐：60 点退回模式（旧 host）只覆盖最近 N 根，前面补 null 画在右侧
          const raw = factorSer.slice(-view.length)
          const padN = Math.max(0, view.length - raw.length)
          const ser = padN > 0 ? [...Array(padN).fill(null), ...raw] : raw
          let fhi = -Infinity
          let flo = Infinity
          for (const v of ser) {
            if (v !== null && Number.isFinite(v)) {
              if (v > fhi) fhi = v
              if (v < flo) flo = v
            }
          }
          if (hasThr) { fhi = Math.max(fhi, thr); flo = Math.min(flo, thr) }
          if (!Number.isFinite(fhi) || !Number.isFinite(flo)) { fhi = 1; flo = 0 }
          let fspan = fhi - flo
          if (fspan <= 0) { fspan = Math.abs(fhi) * 0.1 || 1; flo -= fspan / 2; fhi += fspan / 2 }
          const fp = fspan * 0.08
          flo -= fp; fhi += fp
          const fyOf = (v) => fTop + fH * (1 - (v - flo) / (fhi - flo))

          g.fillStyle = 'rgba(127,127,127,0.05)'
          g.fillRect(0, fTop, width - padR, fH)
          g.strokeStyle = 'rgba(127,127,127,0.25)'
          g.beginPath(); g.moveTo(0, fTop - 4); g.lineTo(width - padR, fTop - 4); g.stroke()

          // 触发底纹：序列穿越阈值的 bar 整格高亮（价格区顶部到因子区底部）
          if (hasThr) {
            g.fillStyle = 'rgba(184,134,11,0.10)'
            for (let i = 1; i < ser.length; i += 1) {
              const a = ser[i - 1]
              const b = ser[i]
              if (a === null || b === null || !Number.isFinite(a) || !Number.isFinite(b)) continue
              if ((a - thr) * (b - thr) < 0) g.fillRect(xOf(i) - step / 2, 8, step, fTop + fH - 8)
            }
            // 阈值线
            g.strokeStyle = 'rgba(184,134,11,0.55)'
            g.setLineDash([5, 4])
            g.beginPath(); g.moveTo(0, fyOf(thr)); g.lineTo(width - padR, fyOf(thr)); g.stroke()
            g.setLineDash([])
          }

          // 因子数值轴 + 零轴
          g.strokeStyle = 'rgba(127,127,127,0.18)'
          g.fillStyle = 'rgba(127,127,127,0.85)'
          for (let k3 = 0; k3 <= 2; k3 += 1) {
            const v = flo + ((fhi - flo) * k3) / 2
            const y = fyOf(v)
            g.beginPath(); g.moveTo(0, y); g.lineTo(width - padR, y); g.stroke()
            g.fillText(Number(v).toFixed(Math.abs(fhi) < 10 ? 2 : 0), width - padR + 4, y + 3)
          }
          if (flo < 0 && fhi > 0) {
            g.strokeStyle = 'rgba(127,127,127,0.3)'
            g.beginPath(); g.moveTo(0, fyOf(0)); g.lineTo(width - padR, fyOf(0)); g.stroke()
          }

          // 因子曲线（品牌色）
          g.strokeStyle = T.brand
          g.lineWidth = 1.2
          g.beginPath()
          let fstarted = false
          for (let i = 0; i < ser.length; i += 1) {
            const v = ser[i]
            if (v === null || !Number.isFinite(v)) { fstarted = false; continue }
            if (!fstarted) { g.moveTo(xOf(i), fyOf(v)); fstarted = true } else g.lineTo(xOf(i), fyOf(v))
          }
          g.stroke()
          g.lineWidth = 1

          // 穿越点：价格区顶部小圆点（醒目但不挤占告警三角）
          if (hasThr) {
            g.fillStyle = T.brand
            for (let i = 1; i < ser.length; i += 1) {
              const a = ser[i - 1]
              const b = ser[i]
              if (a === null || b === null || !Number.isFinite(a) || !Number.isFinite(b)) continue
              if ((a - thr) * (b - thr) < 0) {
                g.beginPath(); g.arc(xOf(i), yOf(view[i].h) - 14, 3, 0, Math.PI * 2); g.fill()
              }
            }
          }

          // 面板标题与悬停值
          const fhi2 = hover !== null && hover >= 0 && hover < view.length ? hover : view.length - 1
          const fv = ser[fhi2]
          g.fillStyle = 'rgba(127,127,127,0.9)'
          g.fillText(`FACTOR ${factorName}${hasThr ? `  阈值 ${thr}` : ''}  当前 ${fv !== null && Number.isFinite(fv) ? fv.toFixed(2) : '—'}`, 4, fTop + 11)
        }

        // 蜡烛（红涨绿跌）
        for (let i = 0; i < view.length; i += 1) {
          const b = view[i]
          const up = b.c >= b.o
          const color = up ? '#e53935' : '#2ea44f'
          const cx = xOf(i)
          g.strokeStyle = color
          g.fillStyle = color
          g.beginPath(); g.moveTo(cx, yOf(b.h)); g.lineTo(cx, yOf(b.l)); g.stroke()
          const yo = yOf(b.o)
          const yc = yOf(b.c)
          const top = Math.min(yo, yc)
          const hgt = Math.max(1, Math.abs(yc - yo))
          if (up) {
            g.fillRect(cx - bw / 2, top, bw, hgt)
          } else {
            g.fillRect(cx - bw / 2, top, bw, hgt)
          }
        }

        // 均线
        for (const def of MA_DEFS) {
          const series = smaOf(closes, def.n)
          g.strokeStyle = def.color
          g.lineWidth = 1
          g.beginPath()
          let started = false
          for (let i = 0; i < series.length; i += 1) {
            if (series[i] === null) { started = false; continue }
            if (!started) { g.moveTo(xOf(i), yOf(series[i])); started = true }
            else g.lineTo(xOf(i), yOf(series[i]))
          }
          g.stroke()
        }

        // 告警标记（倒三角，未确认红色 / 已确认灰色）
        for (const mk of markers) {
          const i = mk.idx - off
          if (i < 0 || i >= view.length) continue
          const b = view[i]
          const x = xOf(i)
          const y = yOf(b.h) - 6
          g.fillStyle = mk.acked ? 'rgba(127,127,127,0.8)' : '#f5a623'
          g.beginPath()
          g.moveTo(x - 4, y - 7)
          g.lineTo(x + 4, y - 7)
          g.lineTo(x, y)
          g.closePath()
          g.fill()
        }

        // 十字光标
        if (hover !== null && hover >= 0 && hover < view.length) {
          g.strokeStyle = 'rgba(127,127,127,0.5)'
          g.setLineDash([4, 3])
          g.beginPath(); g.moveTo(xOf(hover), 0); g.lineTo(xOf(hover), height - padB); g.stroke()
          g.setLineDash([])
        }

        // 时间轴（首/中/尾）
        g.fillStyle = 'rgba(127,127,127,0.85)'
        const tAt = (i) => view[i]?.t.slice(5, 16) ?? ''
        g.fillText(tAt(0), 2, height - 6)
        g.fillText(tAt(Math.floor(view.length / 2)), width / 2 - 24, height - 6)
        g.fillText(tAt(view.length - 1), width - padR - 70, height - 6)
      }, [bars, hover, markers, indicator, factorName, factorSer, factorThr])

      // 头部信息行：悬停 bar 或最新 bar 的 OHLC + MA
      const viewNow = bars ? bars.slice(-120) : null
      const info = viewNow && viewNow.length
        ? (hover !== null && viewNow[hover] ? viewNow[hover] : viewNow[viewNow.length - 1])
        : null
      const maLine = info && viewNow
        ? MA_DEFS.map((d) => {
            const series = smaOf(viewNow.map((b) => b.c), d.n)
            const last = series[series.length - 1]
            return `MA${d.n}=${last !== null && last !== undefined ? last.toFixed(2) : '—'}`
          }).join(' ')
        : ''

      const onMouseMove = (e) => {
        const canvas = canvasRef.current
        if (!canvas || !bars || !bars.length) return
        const view = bars.slice(-120)
        const rect = canvas.getBoundingClientRect()
        const x = e.clientX - rect.left
        const step = (rect.width - 56) / view.length
        setHover(Math.max(0, Math.min(view.length - 1, Math.floor(x / step))))
      }

      const knownSymbols = [...new Set([...watchlist.map((w) => w.symbol), symbol].filter(Boolean))]

      return h('div', null,
        h('div', { style: { ...S.card } },
          h('div', { style: { ...S.row, flexWrap: 'wrap' } },
            h('select', {
              style: { ...S.input, appearance: 'auto', maxWidth: 220 },
              value: symbol,
              onChange: (e) => { setSymbol(e.target.value); onSymbolChange(e.target.value) },
            },
              ...knownSymbols.map((sym) => {
                const w = watchlist.find((x) => x.symbol === sym)
                return h('option', { key: sym, value: sym }, `${w ? w.name : sym}（${sym}）`)
              })),
            ...PERIOD_BTNS.map(([val, label]) => h('button', {
              key: val,
              style: {
                ...S.btn,
                // 只有当前周期显示边框，其余按钮无框（避免一排都像被选中）
                ...(period === val
                  ? { borderColor: T.brand, color: T.brand, fontWeight: 500 }
                  : { borderColor: 'transparent', color: T.muted }),
              },
              onClick: () => setPeriod(val),
            }, label)),
            h('select', {
              style: { ...S.input, appearance: 'auto', width: 96, maxWidth: 96 },
              value: indicator,
              onChange: (e) => setIndicator(e.target.value),
              title: 'K 线下方的副图指标',
            },
              ...INDICATOR_OPTS.map(([val, label]) => h('option', { key: val, value: val }, label))),
            h('select', {
              style: { ...S.input, appearance: 'auto', maxWidth: 150 },
              value: factorName,
              onChange: (e) => setFactorName(e.target.value),
              title: '因子副图：在下方追加一格因子曲线，价格区圆点 = 因子穿越阈值的 bar',
            },
              h('option', { key: '', value: '' }, '因子副图（关）'),
              ...factorList.map((f) => h('option', { key: f.name, value: f.name }, f.name))),
            factorName ? h('input', {
              style: { ...S.input, width: 64, maxWidth: 64 },
              value: factorThr,
              title: '因子阈值：穿越该值视为触发，画虚线并在价格区标圆点',
              onChange: (e) => setFactorThr(e.target.value),
            }) : null,
            h('button', { style: S.btn, onClick: load, disabled: loading }, loading ? '刷新中…' : '刷新'),
            quote ? h('span', { style: { marginLeft: 'auto', fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12 } },
              `${Number(quote.price).toFixed(2)} `,
              h('span', { style: { color: pctColor(quote.changePercent) } }, fmtPct(quote.changePercent))) : null),
          info
            ? h('div', { style: { ...S.muted, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 11, marginTop: 4 } },
                `${info.t.slice(0, 16)}  开 ${info.o.toFixed(2)} 高 ${info.h.toFixed(2)} 低 ${info.l.toFixed(2)} 收 ${info.c.toFixed(2)} 量 ${info.v ?? '—'}   ${maLine}`)
            : null,
          error ? h('div', { style: { ...S.muted, color: T.err, marginTop: 6 } }, `K 线不可用：${error}`) : null,
          h('canvas', {
            ref: canvasRef,
            style: { width: '100%', height: factorName ? 500 : 400, marginTop: 8, borderRadius: 8, cursor: 'crosshair' },
            onMouseMove,
            onMouseLeave: () => setHover(null),
          }),
          h('div', { style: { ...S.muted, marginTop: 6, fontSize: 11 } },
            `▲ 标记 = 告警触发位置（未确认橙色 / 已确认灰色）。${factorName ? `因子副图底纹/价格区圆点 = ${factorName} 穿越阈值 ${factorThr || 0}。` : ''}当前周期 ${period}，每 15 秒自动刷新。`)))
    }

    // 标的选择：默认从自选列表搜索选择（文本框过滤 + 列表），「手动输入」切换后直接填 symbol
    function SymbolPicker({ watchlist, value, name, onChange }) {
      const [manual, setManual] = React.useState(() => !watchlist.some((w) => w.symbol === value))
      const [query, setQuery] = React.useState('')
      const [open, setOpen] = React.useState(false)
      const current = watchlist.find((w) => w.symbol === value)
      const labelOf = (w) => `${w.name}（${w.symbol}）`
      const kw = query.trim().toLowerCase()
      const list = kw
        ? watchlist.filter((w) => w.symbol.toLowerCase().includes(kw) || (w.name ?? '').toLowerCase().includes(kw)).slice(0, 8)
        : watchlist.slice(0, 8)
      const inputText = query || (current ? labelOf(current) : '')
      if (manual) {
        return h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flex: 1 } },
          h('input', {
            style: S.input, value, placeholder: '600519.SH / RB2610 / 00700 / AAPL',
            onChange: (e) => onChange(e.target.value.trim(), ''),
          }),
          h('button', { style: S.btn, onClick: () => setManual(false) }, '从自选选择'))
      }
      return h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', flex: 1, position: 'relative' } },
        h('input', {
          style: S.input, value: inputText, placeholder: '输入名称 / 代码过滤自选…', autoComplete: 'off',
          onFocus: () => setOpen(true),
          onBlur: () => setTimeout(() => { setOpen(false); setQuery('') }, 150),
          onChange: (e) => {
            setQuery(e.target.value)
            // 文本不再是当前选中项的标签 → 视为未选择
            if (!(current && labelOf(current) === e.target.value)) onChange('', '')
          },
        }),
        h('button', { style: S.btn, onClick: () => setManual(true) }, '手动输入'),
        open
          ? h('div', {
              style: {
                position: 'absolute', top: '100%', left: 0, right: 72, zIndex: 10, marginTop: 2, maxHeight: 220, overflow: 'auto',
                background: T.card, border: `1px solid ${T.border}`, borderRadius: 8, padding: 4,
              },
            },
              list.length
                ? list.map((w) => h('div', {
                    key: w.symbol,
                    style: {
                      ...S.row, padding: '4px 8px', borderRadius: 6, cursor: 'pointer',
                      color: w.symbol === value ? T.brand : T.text,
                      fontWeight: w.symbol === value ? 500 : 400,
                    },
                    onMouseDown: (e) => { e.preventDefault(); onChange(w.symbol, w.name) },
                  },
                  w.name,
                  h('span', { style: { ...S.muted, marginLeft: 8, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 11 } }, w.symbol),
                  w.group && w.group !== DEFAULT_GROUP ? h('span', { style: { ...S.pill, marginLeft: 8, fontSize: 10 } }, w.group) : null))
                : h('div', { style: { ...S.muted, padding: '4px 8px' } }, '无匹配的自选标的，可切换「手动输入」'))
          : null)
    }

    // 新建 / 编辑共用的规则表单；initial 为字段初值，onSubmit(payload) 由调用方决定走 rule.add 还是 rule.update
    function RuleForm({ initial, watchlist, busy, busyTag, submitLabel, onSubmit, onCancel }) {
      const [f, setF] = React.useState(initial)
      const [error, setError] = React.useState('')
      const [advOpen, setAdvOpen] = React.useState(false)
      const [protOpen, setProtOpen] = React.useState(false) // 持仓保护折叠区（默认收起）
      const set = (k) => (e) => setF((prev) => ({ ...prev, [k]: e.target.value }))
      const setExtra = (i, k) => (e) => setF((prev) => ({ ...prev, extra: prev.extra.map((c, j) => (j === i ? { ...c, [k]: e.target.value } : c)) }))
      const addExtra = () => setF((prev) => ((prev.extra ?? []).length >= 4
        ? prev
        : { ...prev, extra: [...(prev.extra ?? []), { kind: 'price_above', threshold: '', period: '15m' }] }))
      const removeExtra = (i) => setF((prev) => ({ ...prev, extra: (prev.extra ?? []).filter((_, j) => j !== i) }))

      const conds = [{ kind: f.kind, threshold: f.threshold, period: f.period }, ...(f.extra ?? [])]
      const hasRsi = conds.some((c) => c.kind.startsWith('rsi_'))
      const hasMa = conds.some((c) => c.kind.startsWith('ma_cross') || c.kind.startsWith('price_cross_ma'))
      const hasAsxOnly = conds.some((c) => ASX_ONLY_KINDS.has(c.kind))
      const isFactorKind = (kind) => kind === 'factor_above' || kind === 'factor_below'
      const hasFactor = conds.some((c) => isFactorKind(c.kind))
      const [factorList, setFactorList] = React.useState([])
      React.useEffect(() => {
        if (!hasFactor) return
        let alive = true
        call('factor.list', {}).then((res) => {
          if (alive) setFactorList((res?.factors ?? []).filter((x) => x?.active).map((x) => x.name))
        }).catch(() => { /* 因子列表不可用时留给手填 */ })
        return () => { alive = false }
      }, [hasFactor])

      const kindSelect = (value, handler, width) => h('select', { style: { ...S.input, appearance: 'auto', width, maxWidth: width }, value, onChange: handler },
        ...KIND_GROUPS.map(([group, items]) => h('optgroup', { key: group, label: group },
          ...items.map(([k, label]) => h('option', { key: k, value: k }, label)))))
      const thresholdInput = (kind, value, handler, width) => h('input', {
        style: { ...S.input, width, maxWidth: width }, type: 'number', step: 'any', value, onChange: handler,
        placeholder: kind === 'turnover_above' ? '如 5 表示换手 5%'
          : kind === 'volume_ratio_above' ? '如 2 表示量比 2'
            : kind.startsWith('pct_') ? '如 5 表示 5%'
          : kind.startsWith('rsi_') ? '0–100，如 70'
            : MA_THRESHOLD_KINDS.has(kind) ? 'MA 的 N，如 20'
          : kind.startsWith('kdj_') ? 'J 值，可为负' : '价格阈值',
      })
      const factorSelect = (cond, handler, width) => h('select', {
        style: { ...S.input, appearance: 'auto', width, maxWidth: width }, value: cond.factor ?? '',
        onChange: handler, title: '在因子库中已定义的因子',
      },
        h('option', { value: '' }, '选因子…'),
        ...factorList.map((name) => h('option', { key: name, value: name }, name)))
      const periodSelect = (value, handler, width) => h('select', { style: { ...S.input, appearance: 'auto', width, maxWidth: width }, value, onChange: handler },
        ...PERIOD_BTNS.map(([val, label]) => h('option', { key: val, value: val }, label)))

      const submit = () => {
        const symbol = (f.symbol ?? '').trim()
        if (!symbol) { setError('请选择或输入标的'); return }
        for (let i = 0; i < conds.length; i += 1) {
          const c = conds[i]
          const tag = i === 0 ? '主条件' : `附加条件 ${i}`
          if (needsPeriod(c.kind) && !c.period) { setError(`${tag}：请选择周期`); return }
          if (isFactorKind(c.kind) && !String(c.factor ?? '').trim()) { setError(`${tag}：请选择因子`); return }
          if (needsThreshold(c.kind)) {
            const raw = String(c.threshold ?? '').trim()
            // 只要求是有限数字；KDJ J 值允许负数，不做正负限制
            if (raw === '' || !Number.isFinite(Number(raw))) { setError(`${tag}：阈值必须是数字`); return }
          }
        }
        if (hasMa) {
          const fast = Number(f.maFast)
          const slow = Number(f.maSlow)
          if (!(Number.isInteger(fast) && fast >= 2) || !(Number.isInteger(slow) && slow >= 3) || fast >= slow) {
            setError('高级：MA 快线 / 慢线需为整数，且 快线 < 慢线'); return
          }
        }
        if (hasRsi && !(Number.isInteger(Number(f.rsiPeriod)) && Number(f.rsiPeriod) >= 2)) { setError('高级：RSI 周期需为 ≥ 2 的整数'); return }
        const minCrossRaw = String(f.minCross ?? '').trim()
        if (needsThreshold(f.kind) && minCrossRaw !== '' && !(Number.isFinite(Number(minCrossRaw)) && Number(minCrossRaw) >= 0)) {
          setError('最小穿越幅度必须是不小于 0 的数字'); return
        }
        // 持仓保护：填了建仓价才启用；建仓价必须为正数，止损 / 止盈为非负百分比
        const protPriceRaw = String(f.positionPrice ?? '').trim()
        const hasProt = protPriceRaw !== ''
        let protection = null
        if (hasProt) {
          const price = Number(protPriceRaw)
          if (!(Number.isFinite(price) && price > 0)) { setError('持仓保护：建仓价必须是大于 0 的数字'); return }
          const sl = String(f.slPct ?? '').trim() === '' ? 8 : Number(f.slPct)
          const tp = String(f.tpPct ?? '').trim() === '' ? 15 : Number(f.tpPct)
          if (!(Number.isFinite(sl) && sl >= 0) || !(Number.isFinite(tp) && tp >= 0)) { setError('持仓保护：止损 / 止盈百分比必须是不小于 0 的数字'); return }
          protection = { positionPrice: price, slPct: sl, tpPct: tp }
        }
        const extra = (f.extra ?? []).map((c) => ({
          kind: c.kind,
          threshold: needsThreshold(c.kind) ? Number(c.threshold) : 0,
          // 周期始终上送（Host 会校验取值），非指标类条件下引擎不使用它
          period: c.period || '15m',
          fast: Number(f.maFast), slow: Number(f.maSlow),
          ...(isFactorKind(c.kind) && String(c.factor ?? '').trim() ? { factor: String(c.factor).trim().toUpperCase() } : {}),
        }))
        const payload = {
          symbol, kind: f.kind,
          threshold: needsThreshold(f.kind) ? Number(f.threshold) : 0,
          period: f.period || '15m',
          ...(isFactorKind(f.kind) && String(f.factor ?? '').trim() ? { factor: String(f.factor).trim().toUpperCase() } : {}),
          mode: f.mode, cooldownMin: Number(f.cooldownMin) || 5,
        }
        const nm = (f.name ?? '').trim()
        if (nm) payload.name = nm
        if (needsThreshold(f.kind) && minCrossRaw !== '' && Number(minCrossRaw) > 0) payload.minCross = Number(minCrossRaw)
        if (extra.length) { payload.logic = f.logic; payload.extra = extra }
        if (hasRsi) payload.rsiPeriod = Number(f.rsiPeriod) || 14
        if (hasMa) { payload.maFast = Number(f.maFast) || 5; payload.maSlow = Number(f.maSlow) || 20 }
        if (protection) payload.protection = protection
        setError('')
        onSubmit(payload)
      }

      const label = (text) => h('label', { style: { ...S.muted, minWidth: 52 } }, text)
      return h('div', null,
        h('div', { style: S.row }, label('标的'),
          h(SymbolPicker, {
            watchlist, value: f.symbol ?? '', name: f.name,
            onChange: (symbol, name) => setF((prev) => ({ ...prev, symbol, name: name || '' })),
          })),
        h('div', { style: S.row }, label('名称'),
          h('input', { style: S.input, value: f.name ?? '', onChange: set('name'), placeholder: '留空则用标的代码' })),

        // 条件组头部：AND / OR 切换（只在有附加条件时有意义）
        h('div', { style: { ...S.spread, marginTop: 6 } },
          h('span', { style: S.muted }, `条件组（${conds.length}/5）`),
          h('div', { style: { display: 'flex', gap: 4 } },
            ...['AND', 'OR'].map((op) => h('button', {
              key: op,
              style: { ...S.btn, ...selStyle(f.logic === op) },
              title: op === 'AND' ? '全部条件满足才触发' : '任一条件满足即触发',
              onClick: () => setF((prev) => ({ ...prev, logic: op })),
            }, op === 'AND' ? '且 AND' : '或 OR')))),
        h('div', { style: S.row }, label('主条件'),
          kindSelect(f.kind, set('kind'), 170),
          isFactorKind(f.kind) ? factorSelect(f, set('factor'), 150) : null,
          needsThreshold(f.kind) ? thresholdInput(f.kind, f.threshold, set('threshold'), 110) : null,
          needsPeriod(f.kind) ? periodSelect(f.period, set('period'), 80) : null,
          h('span', { style: { ...S.pill, fontSize: 10, color: T.muted } }, `${f.logic ?? 'AND'} 逻辑`)),
        needsThreshold(f.kind)
          ? h('div', { style: S.row }, label('穿幅'),
              h('input', {
                style: { ...S.input, width: 110, maxWidth: 110 }, type: 'number', step: 'any',
                value: f.minCross ?? '', onChange: set('minCross'), placeholder: '留空 = 不过滤',
                title: '最小穿越幅度：触发值需超出阈值至少这么多才算有效穿越，单位与阈值一致',
              }),
              h('span', { style: { ...S.muted, fontSize: 11 } }, '最小穿越幅度（可选）'))
          : null,
        ...((f.extra ?? []).map((c, i) => h('div', { key: `extra-${i}`, style: { ...S.row, paddingLeft: 12 } },
          label(`条件 ${i + 2}`),
          kindSelect(c.kind, setExtra(i, 'kind'), 170),
          isFactorKind(c.kind) ? factorSelect(c, setExtra(i, 'factor'), 150) : null,
          needsThreshold(c.kind) ? thresholdInput(c.kind, c.threshold, setExtra(i, 'threshold'), 110) : null,
          needsPeriod(c.kind) ? periodSelect(c.period, setExtra(i, 'period'), 80) : null,
          h('button', { style: { ...S.btn, color: T.err }, title: '删除此条件', onClick: () => removeExtra(i) }, '×')))),
        (f.extra ?? []).length < 4
          ? h('div', { style: { ...S.row, paddingLeft: 64 } },
              h('button', { style: { ...S.btn, color: T.brand, borderColor: 'transparent' }, onClick: addExtra }, '+ 添加条件'))
          : null,
        hasAsxOnly
          ? h('div', { style: { ...S.muted, fontSize: 11, paddingLeft: 64, marginTop: 2 } },
              '换手率 / 量比条件仅 A 股标的有数据，其他市场无法触发。')
          : null,

        h('div', { style: S.row }, label('触发'),
          h('select', { style: { ...S.input, appearance: 'auto', width: 220, maxWidth: 220 }, value: f.mode, onChange: set('mode') },
            h('option', { value: 'once' }, '一次（确认后重新武装）'),
            h('option', { value: 'every' }, '循环（冷却后自动重新武装）'))),
        f.mode === 'every'
          ? h('div', { style: S.row }, label('冷却'),
              h('input', { style: { ...S.input, width: 90, maxWidth: 90 }, type: 'number', min: 1, value: f.cooldownMin, onChange: set('cooldownMin') }),
              h('span', { style: S.muted }, '分钟'))
          : null,

        // 高级：指标参数，仅在对应 kind 出现时显示对应项
        h('div', { style: { ...S.row } }, label('高级'),
          h('button', { style: { ...S.btn, ...selStyle(advOpen) }, onClick: () => setAdvOpen((v) => !v) },
            advOpen ? '收起指标参数 ▴' : '展开指标参数 ▾')),
        advOpen
          ? h('div', { style: { ...S.row, paddingLeft: 64, flexWrap: 'wrap', gap: 12 } },
              hasRsi
                ? h('span', { style: { ...S.row, padding: 0 } }, 'RSI 周期',
                    h('input', { style: { ...S.input, width: 64, maxWidth: 64 }, type: 'number', min: 2, value: f.rsiPeriod, onChange: set('rsiPeriod') }))
                : null,
              hasMa
                ? h('span', { style: { ...S.row, padding: 0 } }, 'MA 快线',
                    h('input', { style: { ...S.input, width: 64, maxWidth: 64 }, type: 'number', min: 2, value: f.maFast, onChange: set('maFast') }),
                    '慢线',
                    h('input', { style: { ...S.input, width: 64, maxWidth: 64 }, type: 'number', min: 3, value: f.maSlow, onChange: set('maSlow') }))
                : null,
              !hasRsi && !hasMa ? h('span', { style: S.muted }, '当前条件没有可调的指标参数（RSI / MA 类条件才有）') : null)
          : null,

        // 持仓保护（可选）：填了建仓价后，创建时自动附带止损 / 止盈两条 once 保护规则
        h('div', { style: { ...S.row } }, label('保护'),
          h('button', { style: { ...S.btn, ...selStyle(protOpen) }, onClick: () => setProtOpen((v) => !v) },
            protOpen ? '收起持仓保护 ▴' : '持仓保护（可选）▾')),
        protOpen
          ? h('div', { style: { border: `1px dashed ${T.border}`, borderRadius: 8, padding: '6px 10px', marginTop: 2 } },
              h('div', { style: { ...S.row, flexWrap: 'wrap', gap: 8 } },
                h('span', { style: { ...S.muted, minWidth: 64 } }, '建仓价'),
                h('input', {
                  style: { ...S.input, width: 110, maxWidth: 110 }, type: 'number', step: 'any',
                  value: f.positionPrice, onChange: set('positionPrice'), placeholder: '如 12.50',
                }),
                h('span', { style: { ...S.muted, minWidth: 48 } }, '止损 %'),
                h('input', {
                  style: { ...S.input, width: 64, maxWidth: 64 }, type: 'number', step: 'any', min: 0,
                  value: f.slPct, onChange: set('slPct'), title: '建仓价下跌该百分比时触发止损规则',
                }),
                h('span', { style: { ...S.muted, minWidth: 48 } }, '止盈 %'),
                h('input', {
                  style: { ...S.input, width: 64, maxWidth: 64 }, type: 'number', step: 'any', min: 0,
                  value: f.tpPct, onChange: set('tpPct'), title: '建仓价上涨该百分比时触发止盈规则',
                })),
              h('div', { style: { ...S.muted, fontSize: 11, marginTop: 4 } },
                `填了建仓价后创建时会一并生成两条保护规则：跌破 ${f.positionPrice && Number(f.positionPrice) > 0 ? (Number(f.positionPrice) * (1 - (Number(f.slPct) || 8) / 100)).toFixed(2) : '—'} 止损、涨破 ${f.positionPrice && Number(f.positionPrice) > 0 ? (Number(f.positionPrice) * (1 + (Number(f.tpPct) || 15) / 100)).toFixed(2) : '—'} 止盈（15m 周期 · 单次触发）。`))
          : null,

        error ? h('div', { style: { ...S.muted, color: T.err, marginTop: 6 } }, error) : null,
        h('div', { style: { ...S.row, justifyContent: 'flex-end', marginTop: 6 } },
          h('button', { style: S.btn, onClick: onCancel }, '取消'),
          h('button', { style: S.btnBrand, disabled: Boolean(busy), onClick: submit }, busy === busyTag ? '保存中…' : submitLabel)))
    }

    const EMPTY_FORM = {
      symbol: '', name: '', kind: 'price_above', threshold: '', period: '15m', mode: 'once', cooldownMin: 5,
      logic: 'AND', extra: [], rsiPeriod: 14, maFast: 5, maSlow: 20, minCross: '',
      positionPrice: '', slPct: 8, tpPct: 15,
    }
    // 把已有规则转成表单初值（字符串化以便受控输入）
    function formFromRule(rule) {
      const extra = Array.isArray(rule.extra) ? rule.extra : []
      return {
        ...EMPTY_FORM,
        symbol: rule.symbol ?? '', name: rule.name ?? '', kind: rule.kind ?? 'price_above',
        threshold: rule.threshold != null && rule.threshold !== 0 ? String(rule.threshold) : '',
        period: rule.period || '15m', mode: rule.mode ?? 'once', cooldownMin: rule.cooldownMin ?? 5,
        logic: rule.logic === 'OR' ? 'OR' : 'AND',
        extra: extra.map((c) => ({
          kind: c?.kind ?? 'price_above',
          threshold: c?.threshold != null && c.threshold !== 0 ? String(c.threshold) : '',
          period: c?.period || rule.period || '15m',
        })),
        rsiPeriod: rule.rsiPeriod ?? 14, maFast: rule.maFast ?? 5, maSlow: rule.maSlow ?? 20,
        minCross: rule.minCross != null && rule.minCross !== 0 ? String(rule.minCross) : '',
        positionPrice: '', slPct: 8, tpPct: 15,
      }
    }

    const STATUS_FILTERS = [['', '全部状态'], ['ARMED', '监控中'], ['TRIGGERED', '待确认'], ['COOLING', '冷却中'], ['DISABLED', '已停用']]

    // 回测结果的一行可读文本：触发 N 次（冷却外 M 次）· 后 5 根上涨 X / 下跌 Y · 方向一致胜率 Z%
    function btLine(stats) {
      if (!stats) return ''
      const total = stats.total ?? 0
      const unique = stats.unique ?? 0
      const rate = stats.alignedWinRate
      // alignedWinRate 是 0-1 小数，展示为百分比（兼容旧数据已是百分数的情形：>1 直接用）
      const pct = (r) => { const v = Number(r); return Number.isFinite(v) ? (v > 1 ? v : v * 100).toFixed(0) : null }
      const ratePct = rate == null || !Number.isFinite(Number(rate)) ? null : pct(rate)
      return `触发 ${total} 次（冷却外 ${unique} 次）· 后 5 根上涨 ${stats.up ?? 0} / 下跌 ${stats.down ?? 0} · ${ratePct == null ? '方向中性' : `方向一致胜率 ${ratePct}%`}`
    }

    // ---- 因子库 -----------------------------------------------------------

    const FACTOR_PERIODS = ['5m', '15m', '30m', '60m', '1d', '1w', '1M']
    const FACTOR_CAT_ORDER = ['trend', 'momentum', 'volatility', 'volume', 'statistical', 'composite', 'slope']
    const FACTOR_CAT_ZH = { trend: '趋势', momentum: '动量', volatility: '波动率', volume: '成交量', statistical: '统计', composite: '复合', slope: '斜率' }

    /** 迷你走势：60 点 sparkline，红涨绿跌中轴/零轴自适应 */
    function FactorSpark({ series }) {
      const ref = React.useRef(null)
      React.useEffect(() => {
        const canvas = ref.current
        if (!canvas) return
        const dpr = window.devicePixelRatio || 1
        const w = 90
        const hgt = 22
        canvas.width = Math.round(w * dpr)
        canvas.height = Math.round(hgt * dpr)
        const g = canvas.getContext('2d')
        g.setTransform(dpr, 0, 0, dpr, 0, 0)
        g.clearRect(0, 0, w, hgt)
        const pts = (series ?? []).filter((v) => v !== null)
        if (pts.length < 2) return
        let hi = Math.max(...pts)
        let lo = Math.min(...pts)
        if (hi === lo) { hi += 1; lo -= 1 }
        const pad = (hi - lo) * 0.1
        hi += pad; lo -= pad
        const offset = (series ?? []).length - pts.length
        g.strokeStyle = pts[pts.length - 1] >= pts[0] ? '#e53935' : '#2ea44f'
        g.lineWidth = 1
        g.beginPath()
        let started = false
        for (let i = 0; i < (series ?? []).length; i += 1) {
          const v = (series ?? [])[i]
          if (v === null || v === undefined) { started = false; continue }
          const x = ((i + offset) / (series.length - 1)) * (w - 2) + 1
          const y = hgt - 2 - ((v - lo) / (hi - lo)) * (hgt - 4)
          if (!started) { g.moveTo(x, y); started = true } else g.lineTo(x, y)
        }
        g.stroke()
      }, [series])
      return h('canvas', { ref, style: { width: 90, height: 22, flexShrink: 0 } })
    }

    function FactorsTab({ watchlist, notify }) {
      const [symbol, setSymbol] = React.useState(watchlist[0]?.symbol ?? '')
      const [period, setPeriod] = React.useState('15m')
      const [factors, setFactors] = React.useState([]) // 因子定义列表
      const [values, setValues] = React.useState({}) // name → {last, series, ...}
      const [funcs, setFuncs] = React.useState(null) // 函数手册（懒加载）
      const [manualOpen, setManualOpen] = React.useState(false)
      const [loading, setLoading] = React.useState(false)
      const [form, setForm] = React.useState(null) // {name, expression, description, category}
      const [checkMsg, setCheckMsg] = React.useState(null) // {ok, text}
      const [effOpen, setEffOpen] = React.useState(true) // 有效性列组开关

      const loadValues = React.useCallback(async () => {
        if (!symbol) return
        setLoading(true)
        try {
          const res = await call('factor.values', { symbol, period })
          setValues(res.values ?? {})
        } catch (e) { notify?.({ tone: 'err', text: `因子值加载失败：${e.message ?? e}` }) }
        finally { setLoading(false) }
      }, [symbol, period])

      const loadFactors = React.useCallback(async () => {
        try {
          const res = await call('factor.list', {})
          setFactors(res.factors ?? [])
        } catch (e) { notify?.({ tone: 'err', text: `因子列表加载失败：${e.message ?? e}` }) }
      }, [])

      React.useEffect(() => { loadFactors() }, [loadFactors])
      React.useEffect(() => { loadValues() }, [loadValues])
      React.useEffect(() => {
        const timer = setInterval(loadValues, 60_000)
        return () => clearInterval(timer)
      }, [loadValues])

      const openManual = async () => {
        const next = !manualOpen
        setManualOpen(next)
        if (next && !funcs) {
          try {
            const res = await call('factor.functions', {})
            setFuncs(res.categories ?? {})
          } catch { /* 手册加载失败静默 */ }
        }
      }

      const validateExpr = async () => {
        if (!form) return
        setCheckMsg(null)
        try {
          const res = await call('factor.validate', { expression: form.expression })
          setCheckMsg(res.ok ? { ok: true, text: '表达式校验通过' } : { ok: false, text: res.error })
        } catch (e) { setCheckMsg({ ok: false, text: String(e.message ?? e) }) }
      }

      const addFactor = async () => {
        if (!form) return
        setCheckMsg(null)
        try {
          await call('factor.add', form)
          notify?.({ tone: 'ok', text: `因子已创建：${form.name}` })
          setForm(null)
          await loadFactors()
          await loadValues()
        } catch (e) { setCheckMsg({ ok: false, text: String(e.message ?? e) }) }
      }

      const toggleFactor = async (f) => {
        try {
          await call('factor.setActive', { id: f.id, active: !f.active })
          await loadFactors()
          await loadValues()
        } catch (e) { notify?.({ tone: 'err', text: String(e.message ?? e) }) }
      }

      const deleteFactor = async (f) => {
        if (!window.confirm(`删除自定义因子 ${f.name}？`)) return
        try {
          await call('factor.delete', { id: f.id })
          notify?.({ tone: 'ok', text: `已删除：${f.name}` })
          await loadFactors()
          await loadValues()
        } catch (e) { notify?.({ tone: 'err', text: String(e.message ?? e) }) }
      }

      const knownSymbols = [...new Set([...watchlist.map((w) => w.symbol), symbol].filter(Boolean))]
      const activeFactors = factors.filter((f) => f.active)
      const grouped = React.useMemo(() => {
        const groups = new Map()
        for (const cat of FACTOR_CAT_ORDER) groups.set(cat, [])
        for (const f of activeFactors) {
          if (!groups.has(f.category)) groups.set(f.category, [])
          groups.get(f.category).push(f)
        }
        return [...groups.entries()].filter(([, list]) => list.length)
      }, [activeFactors])
      const userFactors = factors.filter((f) => f.source === 'user')
      const inactiveFactors = factors.filter((f) => !f.active)
      const effCols = effOpen ? [['IC', 76], ['ICIR', 66], ['胜率', 66], ['IC 趋势', 104]] : []
      const colCount = 7 + effCols.length
      // 表头排序：null=按分类顺序；{key, dir} 按指定列排序（NaN/缺失值沉底）
      const [sort, setSort] = React.useState(null)
      const SORT_ACCESSORS = {
        name: (f) => f.name,
        cat: (f) => FACTOR_CAT_ZH[f.category] ?? f.category ?? '',
        last: (f) => values[f.name]?.last,
        ic: (f) => values[f.name]?.eff?.ic,
        icir: (f) => values[f.name]?.eff?.icir,
        win: (f) => values[f.name]?.eff?.winRate,
      }
      const SORT_DEFAULT_DIR = { name: 1, cat: 1, last: -1, ic: -1, icir: -1, win: -1 } // 数值列默认降序（强因子在前）
      const toggleSort = (key) => setSort((prev) => {
        if (prev?.key !== key) return { key, dir: SORT_DEFAULT_DIR[key] ?? 1 }
        return prev.dir === 1 ? { key, dir: -1 } : null // 升→降→恢复分类顺序
      })
      const sortedFactors = React.useMemo(() => {
        if (!sort) return grouped.flatMap(([, list]) => list)
        const acc = SORT_ACCESSORS[sort.key]
        if (!acc) return grouped.flatMap(([, list]) => list)
        return [...grouped.flatMap(([, list]) => list)].sort((a, b) => {
          const va = acc(a)
          const vb = acc(b)
          const na = typeof va === 'number' && Number.isFinite(va)
          const nb = typeof vb === 'number' && Number.isFinite(vb)
          if (!na && !nb) return String(va ?? '').localeCompare(String(vb ?? ''))
          if (!na) return 1 // 缺失/NaN 沉底
          if (!nb) return -1
          return (va - vb) * sort.dir
        })
      }, [grouped, sort, values])
      const horizonHint = 'IC=因子值与未来收益的滚动 Spearman 秩相关（窗口 120 采样点）；ICIR=IC÷IC标准差；胜率=IC>0 占比；IC 趋势为近 40 个采样点；衰减悬停 IC 列可见；前瞻窗口按周期自适应（5m→12根、15m→8根、60m→5根、日→5根）'

      const fmtVal = (v) => {
        if (v === null || v === undefined || !Number.isFinite(v)) return '—'
        const abs = Math.abs(v)
        if (abs !== 0 && (abs >= 1e6 || abs < 1e-4)) return v.toExponential(2)
        return String(Math.round(v * 1e4) / 1e4)
      }

      return h('div', null,
        // 控制行
        h('div', { style: S.card },
          h('div', { style: { ...S.row, flexWrap: 'wrap' } },
            h('select', {
              style: { ...S.input, appearance: 'auto', maxWidth: 220 },
              value: symbol,
              onChange: (e) => setSymbol(e.target.value),
            },
              ...knownSymbols.map((sym) => {
                const w = watchlist.find((x) => x.symbol === sym)
                return h('option', { key: sym, value: sym }, `${w ? w.name : sym}（${sym}）`)
              })),
            ...FACTOR_PERIODS.map((p) => h('button', {
              key: p,
              style: { ...S.btn, ...(period === p ? { borderColor: T.brand, color: T.brand } : {}) },
              onClick: () => setPeriod(p),
            }, p)),
            h('button', { style: S.btn, onClick: loadValues, disabled: loading }, loading ? '计算中…' : '刷新'),
            h('span', { style: { marginLeft: 'auto', ...S.muted, fontSize: 11 } },
              `${activeFactors.length} 个因子 · 300 根已收盘 bar · 60s 缓存`)),
          h('div', { style: { ...S.row, flexWrap: 'wrap', marginTop: 6 } },
            h('button', { style: S.btnBrand, onClick: () => setForm(form ? null : { name: '', expression: '', description: '', category: 'composite' }) },
              form ? '收起新建因子' : '新建因子'),
            h('button', { style: { ...S.btn, ...selStyle(manualOpen) }, onClick: openManual }, '函数手册 ▾'),
            h('button', {
              style: { ...S.btn, ...selStyle(effOpen), marginLeft: 'auto' },
              title: 'IC=因子值与未来收益的滚动秩相关；ICIR=IC÷IC标准差；胜率=IC>0 占比；前瞻窗口按周期自适应',
              onClick: () => setEffOpen((v) => !v),
            }, `有效性 ${effOpen ? '开' : '关'}`))),

        // 新建因子表单
        form ? h('div', { style: { ...S.card } },
          h('div', { style: S.row },
            h('label', { style: { ...S.muted, minWidth: 52 } }, '名称'),
            h('input', { style: { ...S.input, maxWidth: 240 }, value: form.name, placeholder: 'MY_FACTOR（大写字母/数字/下划线）', onChange: (e) => setForm({ ...form, name: e.target.value }) }),
            h('label', { style: { ...S.muted, minWidth: 52, marginLeft: 10 } }, '分类'),
            h('select', { style: { ...S.input, appearance: 'auto', maxWidth: 120 }, value: form.category, onChange: (e) => setForm({ ...form, category: e.target.value }) },
              ...FACTOR_CAT_ORDER.map((c) => h('option', { key: c, value: c }, FACTOR_CAT_ZH[c])))),
          h('div', { style: S.row, alignItems: 'flex-start' },
            h('label', { style: { ...S.muted, minWidth: 52, paddingTop: 6 } }, '表达式'),
            h('textarea', {
              style: { ...S.input, fontFamily: 'ui-monospace, Menlo, monospace', minHeight: 52, resize: 'vertical' },
              value: form.expression, placeholder: '如 EMA(close,7)/EMA(close,21)-1 或 TS_CORR(close,volume,20)',
              onChange: (e) => setForm({ ...form, expression: e.target.value }),
            })),
          h('div', { style: S.row },
            h('label', { style: { ...S.muted, minWidth: 52 } }, '说明'),
            h('input', { style: S.input, value: form.description, placeholder: '一句话描述（可选）', onChange: (e) => setForm({ ...form, description: e.target.value }) })),
          h('div', { style: { ...S.row, justifyContent: 'flex-end', marginTop: 4 } },
            h('button', { style: S.btn, onClick: validateExpr }, '校验表达式'),
            h('button', { style: S.btnBrand, onClick: addFactor }, '创建')),
          checkMsg ? h('div', { style: { ...S.muted, marginTop: 4, color: checkMsg.ok ? T.ok : T.err } }, checkMsg.text) : null,
          h('div', { style: { ...S.muted, marginTop: 4, fontSize: 11 } },
            '可用字段：open / high / low / close / volume；函数见「函数手册」。示例：IF(ROC(close,5) > 0, 1, -1)'),
          ) : null,

        // 函数手册
        manualOpen && funcs ? h('div', { style: { ...S.card } },
          h('div', { style: S.title }, '表达式函数手册'),
          ...Object.entries(funcs).map(([cat, group]) => h('div', { key: cat, style: { marginBottom: 8 } },
            h('div', { style: { ...S.muted, fontWeight: 600, marginBottom: 2 } }, group.label_zh),
            ...group.functions.map((fn) => h('div', { key: fn.name, style: { ...S.row, alignItems: 'baseline' } },
              h('span', { style: { fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 11.5, minWidth: 230 } }, fn.signature),
              h('span', { style: S.muted }, fn.description),
              h('span', { style: { ...S.muted, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 10.5, marginLeft: 'auto' } }, fn.example))))))
          : null,

        // 因子值表（正式表格：表头 + 分类分组行）
        h('div', { style: S.card },
          h('table', { style: { width: '100%', borderCollapse: 'collapse', fontSize: 12 } },
            // 表头
            h('thead', null,
              h('tr', null,
                ...[
                  ['因子', 150, '因子名称。内置 81 个（借鉴 Hyper-Alpha 因子库），也可在上方「新建因子」创建自己的因子', 'name'],
                  ['类型', 64, '因子分类：趋势 / 动量 / 波动率 / 成交量 / 统计 / 复合 / 斜率', 'cat'],
                  ['表达式 / 说明', null, '第一行为计算表达式（卡片顶部「函数手册」可查全部可用函数），第二行为因子含义'],
                  ['近 60 bar 走势', 104, '因子值在最近 60 根已收盘 K 线上的走势迷你图，红线=当前值高于 60 根前，绿线=低于'],
                  ['当前值', 96, '最新一根已收盘 K 线上的因子取值；随周期切换而变化，60 秒缓存自动刷新', 'last'],
                  ['量纲/来源', 90, '左侧为数值常见范围（如 RSI 0-100），右侧标注该因子是内置还是自定义'],
                  ['操作', 84, '仅自定义因子可操作：停用（保留定义不参与计算）/ 删除'],
                  ...(effOpen ? [
                    ['IC', 76, horizonHint, 'ic'],
                    ['ICIR', 66, 'IC 信息比率 = IC 均值 ÷ IC 标准差，衡量因子稳定性；|ICIR|≥0.5 显示为绿色，表示因子信号稳定可用', 'icir'],
                    ['胜率', 66, '滚动窗口内 IC > 0 的采样点占比。注意：IC 为负的因子胜率自然偏低，但取反方向使用后同样可能有效', 'win'],
                    ['IC 趋势', 104, '近 40 个采样点的滚动 IC 迷你走势：持续在零轴上方=因子稳定有效；近期跌向零轴=因子正在失效'],
                  ] : []),
                ].map(([label, width, help, sortKey]) => h('th', {
                  key: label,
                  title: help,
                  onClick: sortKey ? () => toggleSort(sortKey) : undefined,
                  style: {
                    textAlign: 'left', padding: '6px 8px', fontSize: 11.5, color: T.muted,
                    fontWeight: 600, borderBottom: `2px solid ${T.border}`,
                    background: T.card, position: 'sticky', top: 0,
                    width: width ?? undefined, whiteSpace: 'nowrap',
                    cursor: sortKey ? 'pointer' : 'help', userSelect: 'none',
                    color: sort?.key === sortKey ? T.brand : T.muted,
                  },
                }, label + (sortKey && sort?.key === sortKey ? (sort.dir === 1 ? ' ▲' : ' ▼') : sortKey ? ' ↕' : ''))))),
            h('tbody', null,
              ...sortedFactors.map((f) => {
                  const v = values[f.name]
                  return h('tr', { key: f.name, style: { borderBottom: `1px solid ${T.border}` } },
                    h('td', { style: { padding: '5px 8px', whiteSpace: 'nowrap' } },
                      h('span', { style: { fontWeight: 500, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12 } }, f.name),
                      f.source === 'user' ? h('span', { style: { ...S.pill, marginLeft: 6, fontSize: 10, color: T.brand, borderColor: T.brand } }, '自定义') : null),
                    h('td', { style: { padding: '5px 8px', fontSize: 11.5, color: T.muted, whiteSpace: 'nowrap' } }, FACTOR_CAT_ZH[f.category] ?? f.category ?? '—'),
                    h('td', { style: { padding: '5px 8px' } },
                      h('div', { style: { fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 11, color: T.muted } }, f.expression),
                      h('div', { style: { ...S.muted, fontSize: 11, marginTop: 1 } }, f.description)),
                    h('td', { style: { padding: '3px 8px' } }, h(FactorSpark, { series: v?.series })),
                    h('td', {
                      style: { padding: '5px 8px', fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12.5, textAlign: 'right' },
                      title: v?.error ?? '',
                    }, v ? fmtVal(v.last) : '…'),
                    h('td', { style: { padding: '5px 8px', fontSize: 11, color: T.muted, whiteSpace: 'nowrap' } },
                      `${f.range || '—'} · ${f.source === 'user' ? '自定义' : '内置'}`),
                    ...(effOpen ? (() => {
                      const eff = v?.eff
                      const fmtN = (x, digits = 3) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : Number(x).toFixed(digits))
                      const ic = eff && Number.isFinite(eff.ic) ? eff.ic : null
                      const icAbs = ic !== null ? Math.abs(ic) : null
                      const icColor = icAbs === null ? T.muted : icAbs >= 0.05 ? '#e53935' : icAbs >= 0.02 ? '#b8860b' : T.muted
                      const ic1 = eff ? Number(eff.icLag1) : NaN
                      const ic5 = eff ? Number(eff.icLag5) : NaN
                      const decay = Number.isFinite(ic1) && Number.isFinite(ic5) && Math.abs(ic1) > 1e-4
                        ? `衰减 ${Math.max(0, Math.min(100, Math.round((1 - ic5 / ic1) * 100)))}%（IC(1) ${fmtN(ic1, 3)} → IC(5) ${fmtN(ic5, 3)}）`
                        : '衰减：样本不足'
                      return [
                        h('td', { key: 'ic', style: { padding: '5px 8px', fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12, color: icColor, whiteSpace: 'nowrap' }, title: decay },
                          fmtN(ic, 4)),
                        h('td', { key: 'icir', style: { padding: '5px 8px', fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12, color: Math.abs(Number(eff?.icir)) >= 0.5 ? '#2ea44f' : T.muted, whiteSpace: 'nowrap' } },
                          fmtN(eff?.icir)),
                        h('td', { key: 'wr', style: { padding: '5px 8px', fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12, whiteSpace: 'nowrap' } },
                          eff && Number.isFinite(Number(eff.winRate)) ? `${Number(eff.winRate).toFixed(1)}%` : '—'),
                        h('td', { key: 'ictrend', style: { padding: '3px 8px' } },
                          h(FactorSpark, { series: eff?.icTrend })),
                      ]
                    })() : []),
                    h('td', { style: { padding: '3px 8px', whiteSpace: 'nowrap' } },
                      f.source === 'user'
                        ? h('div', { style: { display: 'flex', gap: 4 } },
                            h('button', { style: S.btn, onClick: () => toggleFactor(f) }, f.active ? '停用' : '启用'),
                            h('button', { style: { ...S.btn, color: T.err }, onClick: () => deleteFactor(f) }, '删'))
                        : null))
                }),
              ))),


        // 因子管理：自定义因子 + 停用的内置因子
        h('div', { style: S.card },
          h('div', { style: S.title }, `因子管理（自定义 ${userFactors.length} · 停用 ${inactiveFactors.length}）`),
          userFactors.length === 0 && inactiveFactors.length === 0
            ? h('div', { style: S.muted }, '还没有自定义因子。点「新建因子」，一行表达式即可，例如：TS_CORR(close, volume, 20)。')
            : null,
          ...userFactors.map((f) => h('div', { key: f.id, style: { ...S.row, justifyContent: 'space-between', borderTop: `1px solid ${T.border}`, paddingTop: 5 } },
                h('div', { style: { minWidth: 0 } },
                  h('span', { style: { fontWeight: 500, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12 } }, f.name),
                  h('span', { style: { ...S.pill, marginLeft: 8, fontSize: 10, color: f.active ? T.ok : T.muted } }, f.active ? '启用' : '停用'),
                  h('div', { style: { ...S.muted, fontSize: 11, fontFamily: 'ui-monospace, Menlo, monospace' } }, f.expression)),
                h('div', { style: { display: 'flex', gap: 4 } },
                  h('button', { style: S.btn, onClick: () => toggleFactor(f) }, f.active ? '停用' : '启用'),
                  h('button', { style: { ...S.btn, color: T.err }, onClick: () => deleteFactor(f) }, '删除')))),
          ...inactiveFactors.map((f) => h('div', { key: `off-${f.id}`, style: { ...S.row, justifyContent: 'space-between', borderTop: `1px solid ${T.border}`, paddingTop: 5 } },
                h('div', { style: { minWidth: 0 } },
                  h('span', { style: { fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12, color: T.muted } }, f.name),
                  h('span', { style: { ...S.pill, marginLeft: 8, fontSize: 10, color: T.muted } }, '停用'),
                  h('span', { style: { ...S.muted, marginLeft: 8, fontSize: 11 } }, f.source === 'builtin' ? '内置' : '自定义')),
                h('button', { style: S.btn, onClick: () => toggleFactor(f) }, '启用'))))
      )
    }

    function RulesTab({
      rules, data, watchlist, form, setForm, editing, setEditing, openEdit, busy,
      addRule, updateRule, toggleRule, deleteRule, toggleMany, deleteMany, notify,
    }) {
      const [fSymbol, setFSymbol] = React.useState('')
      const [fStatus, setFStatus] = React.useState('')
      const [kw, setKw] = React.useState('')
      const [picked, setPicked] = React.useState([]) // 选中的规则 id
      const [btMap, setBtMap] = React.useState({}) // rule.id -> 回测 stats
      const [btBusyId, setBtBusyId] = React.useState('')

      // 回测：call('rule.backtest', {id})，结果内联展示在规则行下方，可再次点击刷新；
      // 报错（如快照类规则 400）走 3s 自动消失 notice（错误提示默认常驻，这里手动定时清除）
      const runBacktest = async (rule) => {
        if (btBusyId) return
        setBtBusyId(rule.id)
        try {
          const res = await call('rule.backtest', { id: rule.id })
          setBtMap((prev) => ({ ...prev, [rule.id]: res?.stats ?? res }))
        } catch (e) {
          const item = { tone: 'err', text: `回测失败：${rule.name} — ${String(e.message || e)}` }
          notify(item)
          setTimeout(() => notify((prev) => (prev === item ? null : prev)), 3000)
        } finally { setBtBusyId('') }
      }

      const livePicked = picked.filter((id) => rules.some((r) => r.id === id))
      const word = kw.trim().toLowerCase()
      const filtered = rules.filter((r) => {
        if (fSymbol && r.symbol !== fSymbol) return false
        if (fStatus && phaseOf(r) !== fStatus) return false
        if (word && !`${r.name ?? ''} ${r.symbol ?? ''}`.toLowerCase().includes(word)) return false
        return true
      })
      const filteredIds = filtered.map((r) => r.id)
      const allPicked = filteredIds.length > 0 && filteredIds.every((id) => livePicked.includes(id))
      const togglePick = (id) => setPicked((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
      const toggleAll = () => setPicked((prev) => (allPicked ? prev.filter((id) => !filteredIds.includes(id)) : [...new Set([...prev, ...filteredIds])]))

      const confirmDeleteMany = () => {
        if (!livePicked.length) return
        if (!window.confirm(`确定删除选中的 ${livePicked.length} 条规则？此操作不可撤销。`)) return
        setPicked([])
        deleteMany(livePicked)
      }
      const confirmDelete = (rule) => {
        if (!window.confirm(`确定删除规则「${rule.name}」（${ruleText(rule)}）？`)) return
        deleteRule(rule)
      }

      const symbolOptions = () => {
        const symbols = [...new Set([...watchlist.map((w) => w.symbol), ...rules.map((r) => r.symbol)])]
        return symbols.map((sym) => {
          const w = watchlist.find((x) => x.symbol === sym)
          return h('option', { key: sym, value: sym }, w ? `${w.name}（${sym}）` : sym)
        })
      }

      const editingRule = editing ? rules.find((r) => r.id === editing.id) ?? editing : null
      const showCreate = Boolean(form) && !editingRule

      return h('div', null,
        // 表单卡片：编辑优先，其次新建（自选页「设告警」预填）
        editingRule
          ? h('div', { style: S.card },
              h('div', { style: S.spread, marginBottom: 6 },
                h('span', { style: S.title }, `编辑规则：${editingRule.name}`),
                h('span', { style: { ...S.pill, fontSize: 10, color: T.muted } }, editingRule.symbol)),
              h(RuleForm, {
                key: editingRule.id, initial: formFromRule(editingRule), watchlist, busy, busyTag: 'rule',
                submitLabel: '保存修改', onSubmit: (payload) => updateRule({ id: editingRule.id, ...payload }),
                onCancel: () => setEditing(null),
              }))
          : h('div', { style: S.card },
              h('div', { style: S.title }, '新建告警规则'),
              !showCreate
                ? h('div', { style: { ...S.spread } },
                    h('span', { style: S.muted }, '在自选页点「设告警」预填标的，或点此处直接新建。'),
                    h('button', { style: S.btn, onClick: () => setForm({ ...EMPTY_FORM }) }, '＋ 新建规则'))
                : h(RuleForm, {
                    key: `new-${form.symbol ?? ''}`, initial: { ...EMPTY_FORM, ...form, extra: [...(form.extra ?? [])] }, watchlist, busy, busyTag: 'rule',
                    submitLabel: '创建规则', onSubmit: addRule, onCancel: () => setForm(null),
                  })),

        h('div', { style: S.card },
          h('div', { style: S.spread, marginBottom: 6 },
            h('span', { style: S.title }, '规则列表'),
            h('span', { style: S.muted }, `${rules.length}/${data?.maxRules ?? 500}${filtered.length !== rules.length ? ` · 筛选出 ${filtered.length}` : ''}`)),

          // 筛选行：标的 / 状态 / 关键词（纯客户端过滤）
          h('div', { style: { ...S.row, flexWrap: 'wrap' } },
            h('select', {
              style: { ...S.input, appearance: 'auto', width: 170, maxWidth: 170 }, value: fSymbol,
              onChange: (e) => setFSymbol(e.target.value),
            }, h('option', { value: '' }, '全部标的'), ...symbolOptions()),
            ...STATUS_FILTERS.map(([val, label]) => h('button', {
              key: val || '__all',
              style: { ...S.btn, ...selStyle(fStatus === val) },
              onClick: () => setFStatus(val),
            }, label)),
            h('input', {
              style: { ...S.input, width: 160, maxWidth: 160 }, value: kw, placeholder: '搜索名称 / 代码',
              onChange: (e) => setKw(e.target.value),
            })),

          // 批量操作条：有选中项时出现
          livePicked.length
            ? h('div', { style: { ...S.row, marginTop: 6, padding: '4px 8px', background: T.card, border: `1px solid ${T.brand}`, borderRadius: 8 } },
                h('span', { style: { color: T.brand, fontSize: 12 } }, `已选 ${livePicked.length} 条`),
                h('button', { style: S.btnBrand, disabled: Boolean(busy), onClick: () => { toggleMany(livePicked, true); setPicked([]) } }, '批量启用'),
                h('button', { style: S.btn, disabled: Boolean(busy), onClick: () => { toggleMany(livePicked, false); setPicked([]) } }, '批量停用'),
                h('button', { style: { ...S.btn, color: T.err }, disabled: Boolean(busy), onClick: confirmDeleteMany }, `批量删除（${livePicked.length} 条）`),
                h('button', { style: { ...S.btn, borderColor: 'transparent', color: T.muted }, onClick: () => setPicked([]) }, '取消选择'))
            : null,

          // 表头：全选
          rules.length === 0
            ? h('div', { style: S.muted }, '暂无规则。')
            : h('div', { style: { ...S.row, ...S.muted, marginTop: 4 } },
                h('input', { type: 'checkbox', checked: allPicked, disabled: !filteredIds.length, title: '全选（当前筛选结果）', onChange: toggleAll }),
                h('span', null, filtered.length ? `${filtered.length} 条` : '无匹配规则（调整筛选条件试试）')),

          filtered.length
            ? h('div', null,
                ...filtered.map((rule) => {
                  const st = rule.state ?? {}
                  const phase = phaseOf(rule)
                  const titleRow = h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 } },
                    h('span', { style: { fontWeight: 500 } }, rule.name),
                    h('span', { style: { ...S.muted, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 11 } }, rule.symbol),
                    h('span', { style: { ...S.pill, fontSize: 10, color: phaseColor(phase) } }, PHASE_LABEL[phase]))
                  // 条件组完整摘要：优先 Host 的 ruleSummary，缺省用本地 ruleText
                  const meta = [
                    `周期 ${needsPeriod(rule.kind) ? rule.period : '—'}`,
                    rule.mode === 'every' ? `循环 / 冷却 ${rule.cooldownMin ?? 5} 分` : '单次',
                    `最近触发 ${relTime(st.lastTriggeredAt)}`,
                    Array.isArray(rule.extra) && rule.extra.length ? `${rule.extra.length + 1} 个条件（${rule.logic ?? 'AND'}）` : '',
                  ].filter(Boolean).join(' · ')
                  const body = h('div', { style: { minWidth: 0 } },
                    titleRow,
                    h('div', { style: { fontSize: 12, marginTop: 2 } }, rule.summary || ruleText(rule)),
                    h('div', { style: { ...S.muted, marginTop: 2, fontSize: 11 } }, meta))
                  const main = h('div', { style: { display: 'flex', alignItems: 'flex-start', minWidth: 0, flex: 1, gap: 6 } },
                    h('input', { type: 'checkbox', checked: livePicked.includes(rule.id), style: { marginTop: 3 }, onChange: () => togglePick(rule.id) }),
                    body)
                  const actions = h('div', { style: { display: 'flex', gap: 6 } },
                    h('button', {
                      style: S.btn, disabled: Boolean(busy) || Boolean(btBusyId),
                      title: '拉取历史 K 线回放该规则，估算触发次数与方向一致性',
                      onClick: () => runBacktest(rule),
                    }, btBusyId === rule.id ? '回测中…' : '回测'),
                    h('button', { style: S.btn, disabled: Boolean(busy), onClick: () => openEdit(rule) }, busy === 'get' ? '读取中…' : '编辑'),
                    h('button', { style: S.btn, disabled: Boolean(busy), onClick: () => toggleRule(rule) }, rule.enabled ? '停用' : '启用'),
                    h('button', { style: { ...S.btn, color: T.err }, disabled: Boolean(busy), onClick: () => confirmDelete(rule) }, '删除'))
                  const btStats = btMap[rule.id]
                  return h('div', { key: rule.id, style: { borderTop: `1px solid ${T.border}`, paddingTop: 6 } },
                    h('div', { style: { ...S.row, justifyContent: 'space-between' } }, main, actions),
                    btStats
                      ? h('div', { style: { ...S.muted, fontSize: 11, marginTop: 2, paddingLeft: 26 } },
                          '↳ ',
                          h('span', { style: { color: btStats.total ? T.text : T.muted } }, btLine(btStats)),
                          h('span', { style: { marginLeft: 8, opacity: 0.7 } }, '（回测为近似估计，可再次点击刷新）'))
                      : null)
                }))
            : null))
    }

    // ───────── 事件页：板块热度 / 事件流 / 布防 ─────────
    // Host 并行开发：所有路由字段均用可选链容错，404 / 报错统一显示「接口未就绪」
    const FEED_FILTERS = [['all', '全部'], ['enriched', '仅已梳理'], ['etf', '仅带ETF']]
    const SENTIMENT_LABEL = { 1: ['看多', T.up], 0: ['中性', T.muted], '-1': ['看空', T.down] }
    const GAP_LABEL = { ok: ['价格未反应', T.ok], 'priced-in': ['利好出尽风险', T.err], unknown: ['预期差未知', T.muted] }
    const NOT_READY = '接口未就绪'

    // 主力净流入：Host 以元为单位，展示为亿（正红负绿）；兼容已经是亿的返回（|v| < 1e4）
    function fmtYi(v) {
      if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—'
      const n = Number(v)
      const yi = Math.abs(n) >= 1e4 ? n / 1e8 : n
      return `${yi >= 0 ? '+' : ''}${yi.toFixed(2)}亿`
    }
    const flowColor = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? T.muted : Number(v) >= 0 ? T.up : T.down)

    // 事件时间：HH:MM；无法解析时原样返回
    function hhmm(t) {
      if (!t) return '--:--'
      const d = new Date(t)
      if (Number.isNaN(d.getTime())) return typeof t === 'string' ? t.slice(11, 16) || t : '--:--'
      return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }

    // 板块热度横条：按 mentions 降序；点击格子过滤事件流到该板块
    function SectorHeatBar({ heat, active, onPick }) {
      const list = (Array.isArray(heat) ? heat : [])
        .map((x) => ({ ...(x ?? {}) }))
        .sort((a, b) => (Number(b?.mentions) || 0) - (Number(a?.mentions) || 0))
      if (!list.length) return h('div', { style: S.muted }, `${NOT_READY}：暂无板块热度数据`)
      return h('div', {
        style: { display: 'flex', gap: 6, overflowX: 'auto', paddingBottom: 4 },
        role: 'listbox', title: '近 24h 提及数 · 今日主力净流入 · 涨跌幅；点击过滤到该板块',
      },
      ...list.map((s, i) => {
        const on = active === (s?.sector ?? '')
        return h('button', {
          key: s?.sector ?? `s-${i}`,
          style: {
            ...S.btn, flex: '0 0 auto', minWidth: 128, textAlign: 'left', padding: '6px 10px',
            display: 'flex', flexDirection: 'column', gap: 2, alignItems: 'stretch',
            ...selStyle(on),
          },
          onClick: () => onPick(on ? '' : s?.sector ?? ''),
        },
        h('span', { style: { fontSize: 12.5, color: on ? T.brand : T.text } }, s?.sector ?? s?.name ?? '—',
          h('span', { style: { ...S.muted, marginLeft: 6, fontSize: 11 } }, `${s?.mentions ?? 0} 次提及`)),
        h('span', { style: { display: 'flex', justifyContent: 'space-between', fontSize: 11, fontFamily: 'ui-monospace, Menlo, monospace' } },
          h('span', { style: { color: flowColor(s?.todayMainNet) } }, fmtYi(s?.todayMainNet)),
          h('span', { style: { color: pctColor(Number(s?.pct)) } }, fmtPct(s?.pct == null ? null : Number(s.pct)))))
      }))
    }

    // ETF pill 下方的小行：近 5 日主力净流入 mini 条（etf.flow，接口未就绪时显示占位）
    function FlowMini({ symbol }) {
      const [state, setState] = React.useState({ status: 'loading', list: [] })
      React.useEffect(() => {
        let alive = true
        call('etf.flow', { symbol })
          .then((res) => {
            if (!alive) return
            const raw = Array.isArray(res) ? res : res?.flow ?? res?.items ?? res?.days ?? res?.data
            const list = (Array.isArray(raw) ? raw : [])
              .slice(-5)
              .map((it) => ({
                label: String(it?.date ?? it?.day ?? it?.t ?? '').slice(5),
                value: Number(it?.mainNet ?? it?.net ?? it?.netInflow ?? it?.value),
              }))
            setState({ status: list.length ? 'ok' : 'empty', list })
          })
          .catch(() => { if (alive) setState({ status: 'err', list: [] }) })
        return () => { alive = false }
      }, [symbol])
      if (state.status === 'loading') return h('div', { style: { ...S.muted, fontSize: 11, padding: '2px 0' } }, '近 5 日主力净流入…')
      if (state.status !== 'ok') return h('div', { style: { ...S.muted, fontSize: 11, padding: '2px 0' } }, `近 5 日主力净流入：${NOT_READY}`)
      const max = Math.max(...state.list.map((x) => Math.abs(Number.isFinite(x.value) ? x.value : 0)), 1)
      return h('div', { style: { display: 'flex', gap: 8, alignItems: 'flex-end', padding: '4px 0 2px', fontSize: 10.5 } },
        ...state.list.map((x, i) => {
          const v = Number.isFinite(x.value) ? x.value : null
          const hgt = v === null ? 2 : Math.max(2, Math.round((Math.abs(v) / max) * 22))
          return h('span', { key: `${x.label}-${i}`, style: { display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, minWidth: 34 }, title: `${x.label} 主力净流入 ${v === null ? '—' : fmtYi(v)}` },
            h('span', { style: { color: flowColor(v), fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 9.5 } }, v === null ? '—' : fmtYi(v)),
            h('span', { style: { width: 14, height: hgt, borderRadius: 2, background: v === null ? T.muted : flowColor(v), opacity: 0.85 } }),
            h('span', { style: { color: T.muted, fontSize: 9.5 } }, x.label || '—'))
        }))
    }

    // 单条事件卡片：时间 + 标题 + tags + ETF pill（点击展开 mini 条）+ 梳理展开区 + 布防按钮
    function EventCard({ ev, onArm, arming }) {
      const [openEtf, setOpenEtf] = React.useState(null) // 展开中的 ETF symbol
      const etfs = Array.isArray(ev?.etfs) ? ev.etfs.filter(Boolean) : []
      const tags = Array.isArray(ev?.tags) ? ev.tags.filter((t) => t != null && t !== '') : []
      const en = ev?.enriched
      const armed = ev?.armed === true
      const [sentText, sentColor] = SENTIMENT_LABEL[String(en?.sentiment)] ?? SENTIMENT_LABEL['0']
      const [gapText, gapColor] = GAP_LABEL[en?.expectationGap] ?? GAP_LABEL.unknown
      const strength = Math.min(5, Math.max(0, Math.round(Number(en?.strength) || 0)))
      const chains = Array.isArray(en?.chains) ? en.chains.filter(Boolean) : []
      const sectors = Array.isArray(en?.sectors) ? en.sectors.filter(Boolean) : []
      return h('div', { style: { ...S.card, marginBottom: 8 } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'flex-start' } },
          h('span', { style: { ...S.muted, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 12, paddingTop: 1, whiteSpace: 'nowrap' }, title: ev?.time ? new Date(ev.time).toLocaleString() : '' }, hhmm(ev?.time)),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { fontSize: 13, fontWeight: 500, lineHeight: 1.4, wordBreak: 'break-word' } }, ev?.title ?? '（无标题）'),
            tags.length
              ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 } },
                  ...tags.map((t, i) => h('span', { key: `${t}-${i}`, style: { ...S.pill, fontSize: 10, color: T.muted } }, t)))
              : null,
            etfs.length
              ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 } },
                  ...etfs.map((e, i) => {
                    const sym = e?.symbol ?? ''
                    const on = openEtf === sym
                    return h('button', {
                      key: `${sym}-${i}`,
                      style: { ...S.pill, cursor: 'pointer', font: 'inherit', background: 'transparent', fontSize: 10.5, padding: '1px 8px', ...selStyle(on) },
                      title: `${e?.name ?? ''} ${e?.sector ?? ''}${e?.hits ? ` · 关联 ${e.hits} 次` : ''}：点击查看近 5 日主力净流入`,
                      onClick: () => setOpenEtf(on ? null : sym),
                    }, `${e?.name ?? sym}${e?.hits ? ` ×${e.hits}` : ''}`)
                  }))
              : null,
            openEtf ? h(FlowMini, { key: `flow-${openEtf}`, symbol: openEtf }) : null,
            // 梳理展开区
            en
              ? h('div', { style: { marginTop: 6, padding: '6px 8px', borderLeft: `2px solid ${T.border}`, fontSize: 12 } },
                  h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 } },
                    h('span', { style: { ...S.pill, fontSize: 10.5, color: sentColor, borderColor: sentColor } }, `情绪 ${sentText}`),
                    h('span', { style: { ...S.pill, fontSize: 10.5 }, title: `强度 ${strength}/5` }, `强度 ${'★'.repeat(strength)}${'☆'.repeat(5 - strength)}`),
                    h('span', { style: { ...S.pill, fontSize: 10.5, color: gapColor, borderColor: gapColor }, title: '预期差：价格是否已反映该事件' }, gapText),
                    sectors.length ? h('span', { style: S.muted, fontSize: 11 }, `板块 ${sectors.join(' / ')}`) : null,
                    en.enrichedAt ? h('span', { style: { ...S.muted, fontSize: 10.5, marginLeft: 'auto' }, title: new Date(en.enrichedAt).toLocaleString() }, `${relTime(en.enrichedAt)}梳理`) : null),
                  chains.length
                    ? h('div', { style: { marginTop: 4 } },
                        ...chains.map((c, i) => h('div', { key: `c-${i}`, style: { ...S.muted, color: T.text, padding: '1px 0' } },
                          h('span', { style: { color: T.muted, marginRight: 4 } }, '↳'),
                          `${c?.from ?? '—'} → ${c?.to ?? '—'}`,
                          c?.reason ? h('span', { style: { color: T.muted, marginLeft: 6 } }, `（${c.reason}）`) : null)))
                    : null,
                  en.note ? h('div', { style: { ...S.muted, marginTop: 4, whiteSpace: 'pre-wrap' } }, en.note) : null)
              : h('div', { style: { ...S.muted, marginTop: 6, fontSize: 11.5 } }, '待模型梳理')),
          // 布防：仅有 ETF 的事件可布防
          etfs.length
            ? h('button', {
                style: { ...S.btn, ...(armed ? selStyle(true) : {}), whiteSpace: 'nowrap' },
                disabled: armed || Boolean(arming),
                title: armed ? '已创建事件临时规则（3 天）' : '按关联 ETF 创建 3 天有效的临时告警规则',
                onClick: () => onArm(ev),
              }, armed ? '已布防' : arming ? '布防中…' : '布防')
            : null))
    }

    // §4.x 事件流页：板块热度 / 快讯 / 布防
    function FeedTab({ notify }) {
      const [events, setEvents] = React.useState(null) // null = 尚未加载成功
      const [feedErr, setFeedErr] = React.useState(false)
      const [unenriched, setUnenriched] = React.useState(0)
      const [heat, setHeat] = React.useState(null)
      const [heatErr, setHeatErr] = React.useState(false)
      const [sector, setSector] = React.useState('') // 板块过滤（'' = 全部）
      const [filter, setFilter] = React.useState('all')
      const [kw, setKw] = React.useState('')
      const [armedIds, setArmedIds] = React.useState([])
      const [armingId, setArmingId] = React.useState('')
      const [refreshing, setRefreshing] = React.useState(false)

      // 事件流：每 30s 轮询 feed.latest（不强求 SSE）
      const loadFeed = React.useCallback(async () => {
        try {
          const res = await call('feed.latest', { limit: 50, enrichedOnly: false })
          const list = Array.isArray(res?.events) ? res.events.filter(Boolean) : []
          setEvents(list)
          setUnenriched(Number.isFinite(Number(res?.unenriched)) ? Number(res.unenriched) : list.filter((e) => !e?.enriched).length)
          setFeedErr(false)
        } catch { setFeedErr(true) } // 404 / 报错：优雅降级
      }, [])

      const loadHeat = React.useCallback(async () => {
        try {
          const res = await call('etf.heat')
          setHeat(Array.isArray(res) ? res : res?.heat ?? [])
          setHeatErr(false)
        } catch { setHeatErr(true); setHeat([]) }
      }, [])

      React.useEffect(() => {
        const tick = () => { loadFeed(); loadHeat() }
        tick()
        const timer = setInterval(tick, 30_000)
        return () => clearInterval(timer)
      }, [loadFeed, loadHeat])

      const arm = async (ev) => {
        if (!ev?.id || armingId) return
        setArmingId(ev.id)
        try {
          await call('feed.arm', { id: ev.id })
          setArmedIds((prev) => (prev.includes(ev.id) ? prev : [...prev, ev.id]))
          notify({ tone: 'ok', text: '已创建事件临时规则（3 天）' })
        } catch (e) {
          notify({ tone: 'err', text: `布防失败：${String(e.message || e)}` })
        } finally { setArmingId('') }
      }

      const word = kw.trim().toLowerCase()
      const list = events ?? []
      const shown = list.filter((e) => {
        const etfs = Array.isArray(e?.etfs) ? e.etfs : []
        if (sector && !etfs.some((x) => x?.sector === sector)) return false
        if (filter === 'enriched' && !e?.enriched) return false
        if (filter === 'etf' && !etfs.length) return false
        if (word && !String(e?.title ?? '').toLowerCase().includes(word)) return false
        return true
      })

      return h('div', null,
        // 1) 板块热度横条 + 未梳理计数
        h('div', { style: S.card },
          h('div', { style: { ...S.spread, marginBottom: 6 } },
            h('span', { style: S.title }, sector ? `板块热度 · 已过滤「${sector}」` : '板块热度'),
            h('span', { style: { ...S.pill, fontSize: 10.5, color: unenriched ? T.err : T.muted, borderColor: unenriched ? T.err : T.border }, title: '尚未经模型梳理的事件数' }, `未梳理 ${unenriched} 条`)),
          heatErr
            ? h('div', { style: S.muted }, `${NOT_READY}：暂无板块热度数据`)
            : h(SectorHeatBar, { heat: heat ?? [], active: sector, onPick: setSector })),

        // 2) 事件流
        h('div', { style: S.card },
          h('div', { style: { ...S.row, flexWrap: 'wrap', marginBottom: 6 } },
            ...FEED_FILTERS.map(([val, label]) => h('button', {
              key: val, style: { ...S.btn, ...selStyle(filter === val) }, onClick: () => setFilter(val),
            }, label)),
            h('input', {
              style: { ...S.input, width: 160, maxWidth: 160 }, value: kw, placeholder: '搜索标题',
              onChange: (e) => setKw(e.target.value),
            }),
            h('button', {
              style: { ...S.btn, borderColor: 'transparent', color: T.muted, marginLeft: 'auto' },
              disabled: refreshing, title: '每 30 秒自动刷新',
              onClick: async () => { setRefreshing(true); await Promise.all([loadFeed(), loadHeat()]); setRefreshing(false) },
            }, refreshing ? '刷新中…' : '↻ 刷新')),

          events === null && feedErr
            ? h('div', { style: S.muted }, `${NOT_READY}：事件流接口暂不可用，请稍后再试。`)
            : events === null
              ? h('div', { style: S.muted }, '加载中…')
              : shown.length === 0
                ? h('div', { style: S.muted }, list.length ? '无匹配事件（调整筛选或搜索词试试）。' : `${feedErr ? NOT_READY : '暂无事件'}。`)
                : h('div', { style: { ...S.muted, marginBottom: 4 } }, `显示 ${shown.length}/${list.length} 条`),
          shown.length
            ? h('div', null, ...shown.map((e, i) => h(EventCard, {
                key: e?.id ?? `e-${i}`, ev: { ...e, armed: armedIds.includes(e?.id) || e?.armed === true },
                onArm: arm, arming: armingId === e?.id,
              })))
            : null))
    }

    // §4.x 告警记录页
    function EventsTab({ events, busy, ackEvent, clearEvents }) {
      return h('div', { style: S.card },
        h('div', { style: S.spread, marginBottom: 6 },
          h('span', { style: S.title }, '告警记录'),
          h('button', { style: S.btn, disabled: Boolean(busy) || !events.length, onClick: clearEvents }, '清空历史')),
        events.length === 0
          ? h('div', { style: S.muted }, '暂无告警。规则触发后会在这里出现，同时面板顶部弹出提醒。')
          : h('div', null,
              ...events.map((e) => h('div', { key: e.id, style: { ...S.row, borderTop: `1px solid ${T.border}`, paddingTop: 6, alignItems: 'flex-start' } },
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', null,
                    h('span', { style: { fontWeight: e.acked ? 400 : 600, color: e.acked ? T.muted : T.text } }, e.summary),
                    !e.acked ? h('span', { style: { ...S.pill, marginLeft: 8, fontSize: 10, color: T.err, borderColor: T.err } }, '未确认') : null),
                  h('div', { style: { ...S.muted, marginTop: 2 } }, e.detail),
                  // 共振信息（engine 并行开发，字段可能不存在）：trendUp 与趋势一致用 ok 色系，否则 err
                  e.resonance && typeof e.resonance.text === 'string' && e.resonance.text
                    ? h('div', {
                        style: { ...S.muted, marginTop: 2, fontSize: 11, color: e.resonance.trendUp ? T.ok : T.err },
                      }, e.resonance.text)
                    : null,
                  h('div', { style: { ...S.muted, marginTop: 2, fontSize: 11 } }, new Date(e.at).toLocaleString())),
                e.acked ? null : h('button', { style: S.btnBrand, disabled: Boolean(busy), onClick: () => ackEvent(e) }, '确认')))))
    }

    /** 渲染错误边界：把子树崩溃显示为红字，而不是白屏（宿主 React 无 Component 时降级跳过） */
    // §5 错误边界与挂载（面板图标 / 侧栏入口）
    const PanelBoundary = typeof React.Component === 'function'
      ? class extends React.Component {
          constructor(props) { super(props); this.state = { err: null } }
          static getDerivedStateFromError(err) { return { err } }
          componentDidCatch(err) { console.error('[market-alert] panel render error:', err) }
          render() {
            if (this.state.err) {
              const e = this.state.err
              return h('div', { style: { padding: 16, color: '#d1242f', fontFamily: 'monospace', fontSize: 12, whiteSpace: 'pre-wrap', alignSelf: 'stretch' } },
                `行情告警面板渲染失败：${e.message}\n\n${String(e.stack ?? '').split('\n').slice(0, 8).join('\n')}\n\n（刷新页面可重试；若持续出现请把以上文字发给助手）`)
            }
            return this.props.children
          }
        }
      : null

    function PanelIcon({ size = 18, active = false }) {
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: active ? 'currentColor' : 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
        h('path', { d: 'M3 17l4-6 4 3 5-8 5 5' }),
        h('circle', { cx: 19, cy: 5, r: 2.2 }))
    }

    // 侧栏角标：未确认告警数。宿主只把图标区域交给插件，label/图钉是宿主渲染的，
    // 所以角标只能叠在图标右上角；每 30s 轮询 + SSE 推送时由 App 广播同步。
    function SidebarAlertIcon({ size = 18, active = false }) {
      const [count, setCount] = React.useState(0)
      React.useEffect(() => {
        let alive = true
        const tick = () => call('state').then((data) => {
          if (!alive) return
          setCount((data?.events ?? []).filter((e) => !e.acked).length)
        }).catch(() => {})
        tick()
        const timer = setInterval(tick, 30_000)
        const onEvent = () => tick()
        window.addEventListener('market-alert:event', onEvent)
        return () => { alive = false; clearInterval(timer); window.removeEventListener('market-alert:event', onEvent) }
      }, [])
      const dot = Math.min(size * 0.52, 13)
      return h('span', { style: { position: 'relative', display: 'inline-flex', lineHeight: 0 } },
        h(PanelIcon, { size, active }),
        count > 0 ? h('span', {
          style: {
            position: 'absolute', top: -dot * 0.28, right: -dot * 0.55,
            minWidth: dot, height: dot, padding: '0 3px', borderRadius: dot / 2,
            background: '#e5484d', color: '#fff', fontSize: Math.max(9, dot * 0.66),
            fontWeight: 600, lineHeight: `${dot}px`, textAlign: 'center',
            boxSizing: 'border-box', pointerEvents: 'none',
          },
        }, count > 99 ? '99+' : String(count)) : null)
    }

    return {
      __test: () => ({ FactorsTab, App }), // 仅供渲染模拟测试使用，Host 不读取
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'market-alert',
        }, (...args) => {
          try {
            const tree = h(App, ...args)
            // 渲染成功即清除错误横幅（延迟一帧，等 React 提交 DOM）
            setTimeout(() => { try { window.__marketAlertErrHide?.() } catch { } }, 50)
            return h(PanelBoundary, null, tree)
          } catch (error) {
            try {
              window.dispatchEvent(new Event('market-alert:render-error'))
              const showErr = (text) => {
                let bar = document.getElementById('market-alert-err-banner')
                if (!bar) {
                  bar = document.createElement('div')
                  bar.id = 'market-alert-err-banner'
                  bar.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:99999;background:#d1242f;color:#fff;font:12px/1.5 monospace;padding:6px 12px;max-height:60vh;overflow:auto;white-space:pre-wrap'
                  document.body?.appendChild(bar)
                }
                bar.textContent = `[market-alert render-error] ${error.message}\n${String(error.stack ?? '').split('\n').slice(0, 6).join('\n')}`
              }
              showErr()
              console.error('[market-alert] render failed:', error)
              return h('div', { style: { padding: 16, color: '#d1242f', fontFamily: 'monospace', fontSize: 12, whiteSpace: 'pre-wrap' } },
                `行情告警面板渲染失败：${error.message}\n\n${String(error.stack ?? '').split('\n').slice(0, 6).join('\n')}`)
            } catch { throw error }
          }
        }))

        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'market-alert', order: 70, label: '行情告警',
        }, (props) => h(SidebarAlertIcon, { size: props?.size ?? 18, active: props?.active === true })))
      },
    }
  },
})
