# 61 · B 站直播三模适配器插件（`@elysia-ai/adapter-bililive`）

> **所属层**：L6 官方插件（适配器）｜**npm 包**：`@elysia-ai/adapter-bililive`（`plugins/adapter-bililive/`）｜**暴露服务键**：`ctx.bililive`

---

## 一、一句话职责与通俗类比

**一句话职责**：将 B 站直播间的 **开放平台长链（`open`）**、**混合收发模式（`hybrid`）** 与 **Web 协议模式（`web`）** 统一封装为标准 Elysia-AI 适配器——普通弹幕无缝接入 `ctx.protocol` / `ctx.runtime`（直接享受指令、过滤器、权限、跨平台身份与 Agent 融合），同时把礼物连击、醒目留言（SC）、上舰、开播/下播等直播特有语义以精确事件与场次档案暴露给下游直播插件。

**通俗类比**：把它想象成**驻守 B 站直播间的双语同传翻译官**：
- 观众发来普通弹幕时，翻译官立刻打包成全框架通用的标准快递（`protocol/message`），让点歌指令、QQ/B 站跨平台身份和 AI 大脑无需知道“这是 B 站”；
- 观众刷礼物连击、发 SC 或上舰时，翻译官先在手边把 1 秒内连刷的 10 个小花合并成一笔完整账单（`trackGiftCombo`），再用专门的直播频道广播（`bililive/gift`、`bililive/superchat`），不把普通聊天管线冲乱，同时记住自己刚发出的弹幕避免“自己跟自己对话”（三层防回声）。

---

## 二、包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **npm 包与路径** | `@elysia-ai/adapter-bililive`（`plugins/adapter-bililive/`，L6） |
| **对外服务键** | `ctx.bililive`（`BililiveService`） |
| **强依赖（`inject`）** | `['protocol', 'identity', 'db'] as const` |
| **可选软探测** | `ctx.get('webui', true)`（注册状态查询与弹幕测试 RPC / Slot） |
| **写入属主表（3 张）** | `bililive__sessions`、`bililive__viewer_stats`、`bililive__event_log`（迁移 Scope：`plugin:bililive`） |
| **严格禁止** | 严禁直接写核心 `users` / `identities` 表（统一调用 `ctx.identity` 解析与绑定）；严禁在适配器内做业务级事件开关过滤（只做协议整形与防回声，业务过滤交给 `ctx.filters` / 下游插件）。 |

---

## 三、核心机制：三工作模式、协议整形与双轨派发

### 3.1 三种工作模式对比（判别联合配置）

借鉴实战验证的 B 站直播协议经验，提供 **3 种互斥工作模式**，用 Zod 判别联合严格约束必填凭据：

| 模式 (`mode`) | 入站协议（收） | 出站协议（发弹幕） | 适用场景 | 必填凭据 |
|---|---|---|---|---|
| **`open`** | B 站开放平台官方长链（`appStart` → WS + 20s 项目心跳） | **不支持**（`canSendDanmaku: false`，调用发送抛出 `PROTO_UNSUPPORTED_CAPABILITY`） | 合规只读监听、仅需语音/Live2D 播报不发弹幕 | `accessKeyId`、`accessKeySecret`、`appId`、`identityCode`（主播身份码） |
| **`hybrid`**（推荐） | 开放平台官方长链（稳定无风控、拿到 `msg_id` 与准确价格） | B 站 Web `send` API（携带 SESSDATA + CSRF） | **生产首选**：稳定收事件 + 能回发弹幕 | 开放平台 4 项 + `webCookie`（`${secret:...}`） |
| **`web`** | B 站 Web 直播间 WS（支持 WBI 签名与短房间号自动解析） | B 站 Web `send` API（Cookie 留空时自动降级匿名只读 `degraded`） | 无开放平台应用资质的个人开发者或快速本地测试 | `roomId` + 可选 `webCookie` |

### 3.2 开放平台官方错误码精确映射

根据 B 站直播开放平台规范，以下业务错误码必须精准分类，避免无效无限重试导致封禁：

| 错误码 | 含义 | 处理策略 | 状态迁移与事件 |
|---|---|---|---|
| **`7007`** | **身份码错误或已失效** | 立即停止重试，标记 `needsAction: true` | 状态置为 `error`（`reasonCode: 'code_expired'`），发射 `bililive/code-expired` |
| **`7008`** | **插件重复开启**（同一房间已有活跃 `game_id`） | 先尝试清理旧场次或退避提示，禁止高频轰炸 `appStart` | 状态置为 `error`（`reasonCode: 'duplicate_session'`），提示在主播中心关闭冲突插件 |
| **`8002`** | **项目无权限访问**（`appId` 与签名/白名单不匹配） | 立即停止重试 | 状态置为 `error`（`reasonCode: 'project_forbidden'`） |
| 网络断连 / `5xx` / 心跳超时 | 瞬时故障 | 两阶段重连：先复用未过期 `wss` 地址重连，连续失败则重新调 `appStart` 换新 `game_id` | 状态置为 `reconnecting`，指数退避（2s → 4s → … → 60s） |

### 3.3 协议层整形（非业务过滤）与三层防回声

```mermaid
flowchart LR
  RAW["WS 二进制帧\n(protover 0/2 zlib / 3 brotli)"] --> DEC["packet.ts 解包\n拆分子报文 JSON"]
  DEC --> NORM["协议归一化\n• 时间戳秒/毫秒防御性归整\n• open 价格统一换算为分(Fen)\n• open_id / uid 规范化 userKey"]
  NORM --> COMBO["trackGiftCombo\n按 (room,user,giftId,comboId)\n滑窗聚合连击后一次性派发"]
  COMBO --> ECHO["三层防回声守卫\n1) open_id/uid == selfId\n2) 近期自发弹幕窗口匹配(文本+时间)\n3) author.isSelf 精确标定"]
  ECHO -->|"danmaku (platform='bililive')"| CORE["ctx.emit('protocol/message')\n接入标准 Runtime/Commands/Agent"]
  ECHO -->|"gift/sc/guard/enter/live*"| DOM["ctx.emit('bililive/*')\n直播专属精确事件"]
```

- **礼物价格单位硬不变量**：无论 `open`（`price` 字段为金瓜子/毫元级）还是 `web`（`total_coin` 为 1000 金瓜子 = 1 元 = 100 分），归一化后**全部统一为整数分（`priceFen: number`）**；免费礼物（银瓜子/电池为 0）记 `paid: false, priceFen: 0`。
- **三层防回声守卫（`echo-guard.ts`）**：
  1. `web` 模式下发送弹幕前先计算 `normalize(text)` 写入 8 秒滑动去重窗口；
  2. 入站时优先比对发送者 `uid` / `open_id` 与当前发弹幕账号 ID，严格设置 `author.isSelf`；
  3. 在 `hybrid` 模式（入站只有 `open_id`、出站用 Web `uid` 无法直接相等）时，命中近期自发弹幕指纹窗口也精确标定 `author.isSelf = true`，彻底阻断自触发循环。

### 3.4 `platform` 路由统一、凭据域解耦与 `BotCapabilities` 声明

- **协议事件 `platform` 与 `identities` 凭据域解耦（核心不变量）**：
  - 面向 `ctx.protocol`、`ctx.runtime` 与 `ctx.filters` 的所有标准入站协议事件（`InboundMessageEvent`）及持久投递目标 `ChannelTarget`，其 `platform` 字段**一律统一为 `'bililive'`**（无论房间处于 `open`、`hybrid` 还是 `web` 模式），确保下游中间件（如 `plugin-live-studio`）、过滤器规则（`platform == 'bililive'`）与频道路由永远不会漏掉 `open` / `hybrid` 房间；
  - 适配器**不自建 `users` 表**：收到任意入站事件时，统一调用 425-identity-and-scheduler.md (`Elysia-AI/docs/40-modules/runtime/425-identity-and-scheduler.md`) 正式定义的 **`ctx.identity.resolveOrCreateAccount(...)`**，并按凭据域隔离传入不同的 `platform` 命名空间，防止 B 站开放平台加密 `open_id` 与 Web 协议数字 `uid` 在同一键空间内冲突：
    - `open` / `hybrid` 模式：`ctx.identity.resolveOrCreateAccount({ platform: 'bililive-open', platformUid: openId, username, avatarUrl })`（若 `union_id` 可用则记入扩展元数据供跨应用归并）；
    - `web` 模式：`ctx.identity.resolveOrCreateAccount({ platform: 'bililive', platformUid: String(uid), username, avatarUrl })`；
  - 由此自动获得全框架统一的 `userId`（`users.id`）。当同一位粉丝把自己的 B 站账号与 QQ / Telegram 账号绑定到同一个 `users.id` 时，权限等级、封禁状态、四维长期记忆立即跨平台打通！
- **Bot 注册与 `BotCapabilities` 精准声明（对齐 413-onebot-and-adapters.md (`Elysia-AI/docs/40-modules/protocol/413-onebot-and-adapters.md`)）**：
  - 每个房间通过 `ctx.protocol.registerBot(bot)` 注册 `platform = 'bililive'` 的 `BililiveBot` 实例，并如实声明直播弹幕平台的真实能力边界：`streamingEdit: false`、`minEditIntervalMs: null`、`nativeQuote: false`、`nativeThread: false`、`nativeButtons: false`、`nativeMarkdown: false`、`maxTextLength: 30`、`safeChunkLength: 20`、`recommendedRatePerSec: 0.8`——确保上游 `StreamHub` 自动走短文本分段节流策略，不发生原位编辑报错或长弹幕被吞。
- **高频直播间统计分离落库**：同时在 `bililive__viewer_stats` 中维护直播间高频统计（观众短号 `#no`、房管、当前/历史最高舰队等级、粉丝牌、打赏累计分），首次见新观众时同步分配短号 `#no`，高频打赏/弹幕计数按 **2 秒节流批量落库**，避免弹幕洪峰打爆 SQLite 写锁。

---

## 四、核心 API、事件契约与配置 Schema

```ts
import { z } from 'zod'
import { Context, Service, type Disposable } from '@elysia-ai/kernel'
import type { BotCapabilities } from '@elysia-ai/protocol'

// ── 0. 标准 BotCapabilities 声明（对齐 412 / 413 规范）──────────────────────
export const BILILIVE_BOT_CAPABILITIES: BotCapabilities = {
  streamingEdit: false,
  minEditIntervalMs: null,
  nativeQuote: false,
  nativeThread: false,
  nativeButtons: false,
  nativeMarkdown: false,
  maxTextLength: 30,
  safeChunkLength: 20,
  recommendedRatePerSec: 0.8,
}

// ── 1. 三模式判别联合配置 Schema（Zod v4，密钥统一走 secret 引用）────────
const OpenCredentials = z.object({
  accessKeyId: z.string().min(1).meta({ secret: true }),
  accessKeySecret: z.string().min(1).meta({ secret: true }),
  appId: z.number().int().positive(),
  identityCode: z.string().min(1).meta({ secret: true }),
})

const WebCredentials = z.object({
  webCookie: z.string().min(1).meta({ secret: true }),
})

export const BililiveRoomConfig = z.discriminatedUnion('mode', [
  z.object({
    id: z.string().min(1),
    mode: z.literal('open'),
    credentials: OpenCredentials,
    comboWindowMs: z.number().int().min(200).max(10_000).default(1500),
    keepRawPayload: z.boolean().default(false),
  }),
  z.object({
    id: z.string().min(1),
    mode: z.literal('hybrid'),
    roomId: z.string().regex(/^\d+$/),
    credentials: OpenCredentials.merge(WebCredentials),
    comboWindowMs: z.number().int().min(200).max(10_000).default(1500),
    keepRawPayload: z.boolean().default(false),
  }),
  z.object({
    id: z.string().min(1),
    mode: z.literal('web'),
    roomId: z.string().regex(/^\d+$/),
    webCookie: z.string().optional().meta({ secret: true }),
    comboWindowMs: z.number().int().min(200).max(10_000).default(1500),
    keepRawPayload: z.boolean().default(false),
  }),
])

export const BililivePluginConfig = z.object({
  rooms: z.array(BililiveRoomConfig).default([]),
  eventRetentionDays: z.number().int().min(1).max(365).default(30),
  sendIntervalMs: z.number().int().min(500).default(1200),
})

export type BililivePluginConfig = z.infer<typeof BililivePluginConfig>

// ── 2. 直播领域事件类型常量（as const，零 enum）──────────────────────────
export const BililiveEventType = {
  GIFT: 'bililive/gift',
  SUPERCHAT: 'bililive/superchat',
  SUPERCHAT_DELETE: 'bililive/superchat-delete',
  GUARD: 'bililive/guard',
  ENTER: 'bililive/enter',
  FOLLOW: 'bililive/follow',
  SHARE: 'bililive/share',
  LIKE: 'bililive/like',
  LIVE_START: 'bililive/live-start',
  LIVE_END: 'bililive/live-end',
  ONLINE: 'bililive/online',
  WARNING: 'bililive/warning',
  CUT_OFF: 'bililive/cut-off',
  CODE_EXPIRED: 'bililive/code-expired',
} as const

export type BililiveEventType =
  (typeof BililiveEventType)[keyof typeof BililiveEventType]

export interface LiveViewerSnapshot {
  readonly userId: string           // 核心 users.id（经 ctx.identity 解析）
  readonly viewerNo: number         // 直播间自增短号 (#42)
  readonly name: string
  readonly avatarUrl?: string
  readonly guardLevel: 0 | 1 | 2 | 3
  readonly isAdmin: boolean
  readonly isAnchor: boolean
  readonly medal?: { readonly name: string; readonly level: number; readonly wearing: boolean }
}

export interface BililiveGiftEvent {
  readonly eventId: string
  readonly roomId: string
  readonly sessionId: string | null
  readonly timestamp: number
  readonly viewer: LiveViewerSnapshot
  readonly giftId: number
  readonly giftName: string
  readonly count: number
  readonly paid: boolean
  readonly priceFen: number         // 统一整数分
  readonly comboId?: string
}

export interface BililiveSuperchatEvent {
  readonly eventId: string
  readonly roomId: string
  readonly sessionId: string | null
  readonly timestamp: number
  readonly viewer: LiveViewerSnapshot
  readonly scId: string
  readonly message: string
  readonly priceFen: number         // 统一整数分
  readonly durationSec: number
}

export interface BililiveGuardEvent {
  readonly eventId: string
  readonly roomId: string
  readonly sessionId: string | null
  readonly timestamp: number
  readonly viewer: LiveViewerSnapshot
  readonly guardLevel: 1 | 2 | 3
  readonly count: number
  readonly unit: string
  readonly priceFen: number
}

// ── 3. 对外服务接口（ctx.bililive）─────────────────────────────────────────
export interface BililiveRoomState {
  readonly id: string
  readonly roomId: string
  readonly mode: 'open' | 'hybrid' | 'web'
  readonly status: 'stopped' | 'starting' | 'online' | 'reconnecting' | 'degraded' | 'error'
  readonly reasonCode?: string
  readonly activeSessionId: string | null
  readonly onlineCount: number
  readonly canSendDanmaku: boolean
}

export interface BililiveServiceApi {
  getRooms(): readonly BililiveRoomState[]
  getActiveSession(roomId: string): Promise<{ readonly id: string; readonly startedAt: number } | null>
  startManualSession(roomId: string, title?: string): Promise<string>
  endManualSession(roomId: string): Promise<void>
  sendDanmaku(roomId: string, text: string): Promise<{ readonly ok: boolean; readonly error?: string }>
  reconnectRoom(id: string): Promise<void>
}

declare module '@elysia-ai/kernel' {
  interface Context {
    bililive: BililiveServiceApi
  }
  interface Events {
    'bililive/gift'(event: BililiveGiftEvent): void
    'bililive/superchat'(event: BililiveSuperchatEvent): void
    'bililive/guard'(event: BililiveGuardEvent): void
    'bililive/live-start'(event: { readonly roomId: string; readonly sessionId: string; readonly title: string; readonly timestamp: number }): void
    'bililive/live-end'(event: { readonly roomId: string; readonly sessionId: string; readonly reason: 'liveEnd' | 'cutOff' | 'manual'; readonly timestamp: number }): void
    'bililive/code-expired'(event: { readonly id: string; readonly roomId: string; readonly message: string }): void
  }
}

export class BililiveService extends Service implements BililiveServiceApi {
  static readonly provide = 'bililive' as const
  static readonly inject = ['protocol', 'identity', 'db'] as const
  static readonly Config = BililivePluginConfig

  #config: BililivePluginConfig

  constructor(ctx: Context, config: BililivePluginConfig) {
    super(ctx, BililiveService.provide)
    this.#config = config
  }

  async [Service.init](): Promise<void> {
    // 1. 注册 plugin:bililive 显式 Kysely 迁移
    // 2. 启动配置中的各房间连接，全部登记到 ctx.effect 确保卸载时同步调 appEnd 并关闭 WS
    this.ctx.logger('adapter-bililive').info('initialized %d room(s)', this.#config.rooms.length)
  }

  getRooms(): readonly BililiveRoomState[] {
    return []
  }

  async getActiveSession(_roomId: string): Promise<{ readonly id: string; readonly startedAt: number } | null> {
    return null
  }

  async startManualSession(_roomId: string, _title?: string): Promise<string> {
    return ''
  }

  async endManualSession(_roomId: string): Promise<void> {}

  async sendDanmaku(_roomId: string, _text: string): Promise<{ readonly ok: boolean; readonly error?: string }> {
    return { ok: false, error: 'not-connected' }
  }

  async reconnectRoom(_id: string): Promise<void> {}

  registerRoomLifecycle(_disposer: Disposable): void {}
}
```

---

## 五、插件专属 Kysely 表结构（Migration Scope: `plugin:bililive`）

严格遵循 `<plugin_short_name>__<table>` 隔离规范（SQLite WAL 与 PostgreSQL 16+ 双库兼容）：

```sql
-- 1. 直播场次表（单房间至多一条进行中记录）
CREATE TABLE IF NOT EXISTS bililive__sessions (
  id             TEXT PRIMARY KEY,
  room_id        TEXT NOT NULL,
  started_at     INTEGER NOT NULL,
  ended_at       INTEGER,
  title          TEXT NOT NULL DEFAULT '',
  area_name      TEXT NOT NULL DEFAULT '',
  first_event_at INTEGER,
  last_event_at  INTEGER,
  peak_online    INTEGER NOT NULL DEFAULT 0,
  stats_json     TEXT NOT NULL DEFAULT '{}',
  close_reason   TEXT CHECK (
    close_reason IS NULL OR close_reason IN ('liveEnd', 'cutOff', 'idle', 'shutdown', 'manual')
  )
);

CREATE INDEX IF NOT EXISTS idx_bililive__sessions_room
  ON bililive__sessions(room_id, started_at DESC, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_bililive__sessions_active
  ON bililive__sessions(room_id) WHERE ended_at IS NULL;

-- 2. 直播间观众短号与打赏统计（逻辑关联核心 users.id，无跨表物理外键）
CREATE TABLE IF NOT EXISTS bililive__viewer_stats (
  no              INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id         TEXT NOT NULL,
  user_id         TEXT NOT NULL,
  last_name       TEXT NOT NULL,
  avatar_url      TEXT,
  is_anchor       INTEGER NOT NULL DEFAULT 0,
  is_admin        INTEGER NOT NULL DEFAULT 0,
  guard_level     INTEGER NOT NULL DEFAULT 0,
  top_guard_level INTEGER NOT NULL DEFAULT 0,
  medal_name      TEXT,
  medal_level     INTEGER,
  medal_wearing   INTEGER NOT NULL DEFAULT 0,
  first_seen_at   INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL,
  follow_at       INTEGER,
  danmaku_count   INTEGER NOT NULL DEFAULT 0,
  gift_count      INTEGER NOT NULL DEFAULT 0,
  gift_total_fen  INTEGER NOT NULL DEFAULT 0,
  sc_count        INTEGER NOT NULL DEFAULT 0,
  sc_total_fen    INTEGER NOT NULL DEFAULT 0,
  guard_count     INTEGER NOT NULL DEFAULT 0,
  guard_total_fen INTEGER NOT NULL DEFAULT 0,
  like_count      INTEGER NOT NULL DEFAULT 0,
  share_count     INTEGER NOT NULL DEFAULT 0,
  enter_count     INTEGER NOT NULL DEFAULT 0,
  flag            TEXT NOT NULL DEFAULT 'normal' CHECK (flag IN ('normal', 'vip', 'block')),
  note            TEXT NOT NULL DEFAULT '',
  updated_at      INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_bililive__viewer_room_user
  ON bililive__viewer_stats(room_id, user_id);
CREATE INDEX IF NOT EXISTS idx_bililive__viewer_last_seen
  ON bililive__viewer_stats(room_id, last_seen_at DESC, no DESC);

-- 3. 直播间事件归档表（按保留天数定期清扫）
CREATE TABLE IF NOT EXISTS bililive__event_log (
  id            TEXT PRIMARY KEY,
  room_id       TEXT NOT NULL,
  session_id    TEXT REFERENCES bililive__sessions(id) ON DELETE SET NULL,
  event_type    TEXT NOT NULL,
  dedupe_key    TEXT,
  user_id       TEXT,
  viewer_no     INTEGER,
  user_name     TEXT NOT NULL DEFAULT '',
  is_admin      INTEGER NOT NULL DEFAULT 0,
  is_anchor     INTEGER NOT NULL DEFAULT 0,
  guard_level   INTEGER NOT NULL DEFAULT 0,
  medal_wearing INTEGER NOT NULL DEFAULT 0,
  content_text  TEXT NOT NULL DEFAULT '',
  price_fen     INTEGER NOT NULL DEFAULT 0,
  payload_json  TEXT NOT NULL DEFAULT '{}',
  ts            INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bililive__event_log_room_ts
  ON bililive__event_log(room_id, ts DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_bililive__event_log_session
  ON bililive__event_log(session_id, ts DESC) WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_bililive__event_log_dedupe
  ON bililive__event_log(room_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
```

> **PostgreSQL 兼容说明**：Kysely 迁移器在 `dialect === 'postgres'` 时将 `bililive__viewer_stats.no` 映射为 `BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY`，所有时间戳列映射为 `BIGINT`，保留全部唯一与部分索引语义一致。

---

## 六、生命周期、容错与验收场景

### 6.1 生命周期与优雅释放
- **启动恢复**：扫描 `bililive__sessions` 中未关闭的遗留场次，按 `min(now, coalesce(last_event_at, started_at) + 30 min)` 推断收尾并置 `close_reason = 'idle'`；
- **卸载清理（`ctx.effect`）**：插件 L1 热重载或停用时，按 LIFO 顺序依次刷盘未提交的 `viewer_stats` 批量计数 → 取消所有连击合并定时器 → 停止心跳定时器 → 调用开放平台 `appEnd` 释放 `game_id` → 关闭 WebSocket 连接，杜绝 `7008` 重复开启冲突。

### 6.2 关键验收场景
1. **三模切换零入侵**：在 WebUI 将房间从 `web` 切到 `hybrid`（L1 仅重载 `adapter-bililive`），`ctx.webui` 零断连，下游点歌指令与 Agent 对话无感继续；
2. **`7007` 身份码失效快速止损**：返回 `7007` 后立即终止退避循环并推送 `bililive/code-expired` 通知，不产生高频无效请求；
3. **跨平台身份打通**：同一用户绑定 B 站与 QQ 后，在 QQ 群设置的权限等级和记忆在 B 站弹幕触发指令/Agent 时立即生效；
4. **连击与去重幂等**：1 秒内收到 15 条同一 `comboId` 礼物只派发 1 条合并后的 `bililive/gift`，重放同一 `dedupe_key` 时 `bililive__event_log` 幂等忽略不报错。
