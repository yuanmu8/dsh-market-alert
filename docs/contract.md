# dsh-market-alert 契约设计

> 状态：核心 Schema 与通道定义仍然有效，但实现已超出本文档范围（因子库、事件驱动、
> 录制器、回测等见 README 与源码）。新增接口时同步更新本文件；以代码为准。

页面层（client.js）、引擎层（lib/engine.js）与数据层（lib/datasource.js）之间只通过本文件的
Schema 与接口通信。`lib/shared.js` 中的纯函数（指标、穿越判定、规则评估）被 Host 与单元测试共用。

## 1. MarketDataProvider（数据层契约）

```ts
interface MarketDataProvider {
  /** 关键词/代码搜索：代码、名称、拼音缩写。返回 SearchHit[] */
  search(keyword: string): Promise<SearchHit[]>

  /** 最新快照（单只）。 */
  quote(symbol: string): Promise<Quote>

  /** 批量快照（一次网络请求）。 */
  quotes(symbols: string[]): Promise<Quote[]>

  /** K 线序列（升序、只含已收盘 bar），period ∈ PERIODS。 */
  bars(symbol: string, period: Period, count?: number): Promise<Bar[]>

  /** 该标的所属市场在指定时刻是否在交易时段内。 */
  inSession(symbol: string, at?: Date): boolean
}

interface SearchHit  { symbol: string; name: string; market: 'SH'|'SZ'|'BJ'|'HK'|'US'|'CNF' }
interface Quote {
  symbol: string; name: string; price: number; prevClose: number|null
  changePercent: number|null; volume: number|null; openInterest: number|null  // 期货持仓量
  at: number; source: 'tencent'|'sina'|'sina-futures'|'tencent-hk'|'tencent-us'; degraded: boolean
}
interface Bar { t: string; o: number; h: number; l: number; c: number; v: number } // t = 收盘时刻 'YYYY-MM-DD HH:mm:ss'（北京时间）

type Period = '1m'|'5m'|'15m'|'30m'|'60m'|'1d'
```

实现要点：

- 主源腾讯 `qt.gtimg.cn`，备源新浪 `hq.sinajs.cn`，逐标的按优先级尝试；备源命中时
  `degraded: true`（面板 W-06 降级标识的数据来源）。
- A 股 `600519.SH`、港股 `00700`、美股 `AAPL`、国内期货 `RB2601` / `AU2606` 统一归一化为
  `SearchHit.symbol` 后再进入告警规则与自选。
- 期权链（P2）扩展 `getOptionChain(underlying, expiry)` 与 `getContractMeta(symbol)`，
  本期不实现，接口位保留。

## 2. AlertRule（规则定义，持久化）

```ts
interface AlertRule {
  id: string                       // nanoid 风格随机 id
  symbol: string                   // 归一化标的
  name: string                     // 展示名（创建时快照）
  kind:
    | 'price_above' | 'price_below'          // 最新价 ≥ / ≤ threshold
    | 'pct_above'   | 'pct_below'            // 涨跌幅 ≥ / ≤ threshold（%）
    | 'macd_golden' | 'macd_dead'            // DIF 上穿/下穿 DEA（period 周期）
    | 'macd_top_div' | 'macd_bottom_div'   // MACD 顶/底背离（period 周期；双窗口 2×20 根，近窗极值须在最后 5 根内）
    | 'factor_above' | 'factor_below'       // 因子值上穿/下穿阈值（factor = 因子库因子名，period 周期；不参与回测）
    | 'kdj_j_above' | 'kdj_j_below'          // J ≥ / ≤ threshold，穿越判定
  threshold: number                // kind 需要数值阈值时使用（MACD 交叉类忽略）
  period: Period                   // 指标类规则的 K 线周期；价格类忽略
  mode: 'once' | 'every'           // once：触发一次后等确认重新武装；every：冷却后自动重新武装
  cooldownMin: number              // 默认 5，every 模式再次触发的最短间隔
  enabled: boolean
  createdAt: number
}
```

## 3. AlertState（运行态，与规则定义同文件持久化）

```ts
interface AlertState {
  ruleId: string
  phase: 'ARMED'|'TRIGGERED'|'COOLING'|'DISABLED'
  lastPrice: number|null     // 穿越判定的上一值（价格/涨跌幅类）
  lastBarT: string|null      // 指标类规则已评估到的最后一根已收盘 bar
  lastTriggeredAt: number|null
  updatedAt: number
}
```

状态机迁移（`lib/shared.js: nextPhase()`）：

- `ARMED → TRIGGERED`：穿越判定命中（见 §4）。
- `TRIGGERED → ARMED`：`mode: once` 时用户在告警页点「确认」重新武装。
- `TRIGGERED → COOLING`：`mode: every` 时自动进入。
- `COOLING → ARMED`：`now - lastTriggeredAt ≥ cooldownMin * 60_000`。
- `ARMED ↔ DISABLED`：手动启停。
- 引擎重启对账：持久化文件加载后，`COOLING` 按时间恢复，`TRIGGERED` 保持等待确认。

## 4. 穿越判定语义（防抖动核心）

所有阈值类规则**只在跨越事件发生的那一刻触发一次**：

```js
// price_above：上一值 < thr 且 当前值 ≥ thr 才触发
crossedAbove(prev, now, thr) => prev !== null && prev < thr && now >= thr
crossedBelow(prev, now, thr) => prev !== null && prev > thr && now <= thr
// 金叉：prev DIF ≤ prev DEA 且 now DIF > now DEA（死叉反之）
// 顶背离：近窗最高价 > 前窗最高价 且 近窗极值点 DIF < 前窗极值点 DIF（底背离反之）
```

指标类规则只在**新收盘 bar**出现时评估一次（`state.lastBarT` 防重放）；重启后 `lastBarT`
保证不会对同一根 bar 重复触发。休市期间评估循环直接跳过（N-05），不更新 `lastPrice`，
因此恢复后不会基于过期数据产生错误穿越。

## 5. AlertEvent（触发历史，独立于规则状态）

```ts
interface AlertEvent {
  id: string; ruleId: string; symbol: string; name: string
  summary: string          // 人读摘要，如 "沪金2606 ≥ 480 触发（现价 481.2）"
  value: number            // 触发时的指标值/价格
  at: number; ack: boolean
}
```

历史保留最近 200 条（环形）；规则状态与历史同写 `~/.dsh/market-alert/state.json`，
重启对账只读规则状态。

## 6. Host ↔ Client 通道

- `POST /api/market-alert`：`{ method, payload }` JSON-RPC 风格。
  method ∈ `state | search | watch.add | watch.remove | rule.add | rule.update |
  rule.delete | rule.backtest | rule.ack | event.clear | webhook.get | webhook.set | market.index |
  feed.latest | feed.arm | etf.roster | etf.flow | etf.heat`（事件驱动路由见 §7）。
- `GET /api/market-alert/stream`：SSE。事件 `data: {"t":"alert",...}`（告警）、
  `{"t":"quotes", quotes:[...]}`（自选快照广播）、`{"t":"hello",...}`。页面隐藏时面板保持
  该连接，告警不依赖行情标签页可见。
- 全局规则上限 500（N-02），超出返回明确错误而非静默失败。

### 6.1 Webhook 推送

全局设置持久化在 `state.json` 的 `settings` 段（旧状态文件缺字段时加载自动补默认值）：

```ts
interface Settings {
  webhookUrl: string       // 推送地址；空串 = 不推送；仅允许 http(s):// 开头
  webhookEnabled: boolean  // 推送开关；需与 webhookUrl 同时满足才发送
}
```

- 引擎每产生一条新告警事件（host 侧包装 `store.pushEvent`），若
  `webhookEnabled && webhookUrl` 非空则异步 POST 该 URL，body：
  `{ symbol, name, title, text, at, ruleId }`（`title` = 事件摘要 `summary`，
  `text` = 触发明细 `detail`）。
- 推送为尽力而为：5s 超时（AbortController），HTTP 非 2xx / 网络失败仅 `logger.warn`，
  绝不抛出、不阻塞评估循环与 SSE。

路由：

- `webhook.get`：payload 空 → `{ settings: { webhookUrl, webhookEnabled } }`。
- `webhook.set`：payload `{ url?, enabled? }`，两字段均可单独给；`url` 允许空串（清除）
  或 `http(s)://` 开头，否则 400。

### 6.2 大盘指数路由

- `market.index`：payload 空 → `{ indices: [{ symbol, name, price, changePercent }] }`，
  固定返回 `sh000001`（上证指数）、`sz399001`（深证成指）、`sz399006`（创业板指）。
  走数据层批量 `quotes()`（腾讯源原生支持 sh/sz 前缀代码，一次网络请求，逐源 TTL 缓存复用）。

### 6.3 规则回测路由

- `rule.backtest`：payload `{ id, count? }`。
  - `id`：规则 id；不存在 → 404（语义同 `rule.get`）。
  - `count`：拉取的历史 bar 数，默认 600，上限 2000。
  - 快照类规则（`QUOTE_KINDS`：价格 / 涨跌幅 / 换手率 / 量比，吃 quote 不吃 bars）→ 400
    「快照类规则暂不支持回测」。
  - Host 用 `provider.bars(rule.symbol, rule.period, count, { keepForming: false })` 拉已收盘
    历史 K 线；拉取失败 → 502「拉取历史 K 线失败：…」。
  - 回放实现全部在 `lib/backtest.js`：`backtestRule(rule, bars, opts?)` →
    `{ total, unique, nextBars, up, down, alignedWinRate }`；Host 只做校验、取数与转发。
  - 成功返回 `{ ok: true, stats, note: '回测为 every+冷却语义的近似，历史命中率不代表未来' }`。

## 7. 事件驱动（快讯 → ETF → 临时规则）

三个新模块由 Host（`index.js`）装配，页面只经 JSON-RPC 读写：

```ts
// lib/news.js
class NewsProvider { constructor(opts?: { logger? }); latest(opts: { limit: number }): Promise<FeedItem[]> }
// lib/etf.js
const ETF_ROSTER: { symbol: string; name: string; sector: string; code?: string }[]
function matchEtfs(text: string): EtfHit[]            // 从快讯标题命中 ETF（symbol/name/别名）
class EtfFlowProvider { constructor(opts?: { logger? }); flow(symbol: string): Promise<EtfFlow> }
// lib/store.js（state.feed 段）
addFeedEvents(list: FeedItem[]): { added: number; fresh: FeedEvent[] }   // 按 id 去重，新→旧裁到 MAX_FEED_EVENTS，推进 state.feed.lastId
enrichEvent(id: string, patch: { id: string; enriched: Enriched }): FeedEvent|null  // patch.enriched 浅合并进 ev.enriched，其余字段并入事件；id 无 → null
feedEvent(id: string): FeedEvent|null               // 按 id 查快讯事件
listEvents(opts?: { limit?: number; enrichedOnly?: boolean }): FeedEvent[]   // 新→旧

interface FeedEvent  { id: string; title: string; at: number; etfs: EtfHit[]; enriched?: Enriched }
interface Enriched   { sectors?: string[]; chains?: string[]; sentiment?: string; strength?: number; expectationGap?: number|string; note?: string }
interface EtfFlow    { todayMainNet: number|null; pct: number|null; at?: number }
```

### 7.1 Host 侧后台任务

| 任务 | 节拍 | 行为 |
|---|---|---|
| 快讯轮询 | 60s（`unref`） | `newsProvider.latest({ limit: 30 })` → 每条附 `etfs: matchEtfs(title)` → `store.addFeedEvents`（去重由 store 负责）。**首次启动只记 `lastId`、不灌历史**（避免 300 条噪音）；之后新条目 `logger.info` 记条数。失败只 `warn`。 |
| 投递目录扫描 | 10s（`unref`） | 见 §7.2。目录不存在直接跳过。 |
| 过期规则清理 | 与快讯同一定时器 | 删除 `expiresAt < now` 的规则（含其运行态），`logger.info` 记条数。 |

三者启动即各跑一轮，不等第一个 tick。全部 fire-and-forget，任何失败不影响评估循环与 SSE。

### 7.2 投递目录协议

- 目录：`~/.dsh/market-alert/enriched/`（与 `state.json` 同根）。
- 文件：`*.json`，内容为**单对象或数组**，每项 `{ id, enriched }`，`id` 对应 feed 事件 id，
  `enriched` 即 §7 的 `Enriched`（`{ sectors, chains, sentiment, strength, expectationGap, note }`）。
  建议命名 `<事件id>.json` 或 `<时间戳>-<批次>.json`，Host 不依赖文件名，只看内容。
- 处理：逐条 `store.enrichEvent(id, enriched)`；**文件内全部条目处理成功后改名 `<原名>.done`**
  （不再扫描，避免重复处理）。部分条目失败（事件不存在 / `enriched` 非法）则整文件保留，下轮重试，
  已成功的条目重试时是幂等覆盖。
- 非法 JSON 的文件跳过并 `warn`，不改名（便于投递方排查）。

### 7.3 路由

| method | payload | 返回 | 错误 |
|---|---|---|---|
| `feed.latest` | `{ limit?=50, enrichedOnly? }` | `{ events, unenriched }`（`unenriched` = 事件池中未 enrich 总数，不受 limit 影响） | — |
| `feed.arm` | `{ id }` | `{ rule, reused, groups }` | 404 事件不存在；400 「该事件未关联 ETF」；409 规则上限 |
| `etf.roster` | `{}` | `{ roster: ETF_ROSTER }` | — |
| `etf.flow` | `{ symbol }` | `{ symbol, flow }` | 400 缺 symbol；502 拉取失败 |
| `etf.heat` | `{}` | `{ heat: [{ symbol, name, sector, todayMainNet, pct, mentions, error? }], at }` | 单只失败不影响整体（该行带 `error`，数值为 null） |

- `etf.heat` 对 `ETF_ROSTER` 全量并发拉 `flow`，**并发上限 6**；`mentions` = 近 24h feed 事件命中该 ETF 的条数。
- `state` 响应新增 `feed: { count, unenriched }`（事件池总数 / 未 enrich 条数）。

### 7.4 临时规则与过期语义

`feed.arm` 为事件 `etfs[0]` 创建一条规则，**与 `rule.add` 走同一套校验/归一化（`buildRule`）**，不绕过：

```ts
{
  symbol: normalizeSymbol(etf.symbol)   // 51/58/56 → .SH，15/16 → .SZ（同 datasource A_PREFIX）
  name: `事件·${ETF 名称}`
  kind: 'pct_above', threshold: 2, period: '15m'
  mode: 'every', cooldownMin: 30
  group: ETF 所在 sector
  eventId: <事件 id>,                   // 幂等键
  expiresAt: now + 3d
}
```

- 同一事件重复 `arm`：返回已有（未过期的）规则，`reused: true`，不重复创建；已有规则已过期则新建。
- 规则到期后由后台清理删除；用户在到期前手动删除/停用与普通规则一致。
- `eventId` / `expiresAt` 只是普通规则字段，`rule.update` 不暴露修改它们；页面可据此渲染「事件规则 / 剩余时长」标记。
