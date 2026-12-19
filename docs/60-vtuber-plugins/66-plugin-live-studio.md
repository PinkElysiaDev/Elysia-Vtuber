# 66 · 直播间认知编排、OBS 叠加层与导播台插件（`@elysia-ai/plugin-live-studio`）

> **所属层**：L6 官方插件（直播编排胶水与 Studio 扩展）｜**npm 包**：`@elysia-ai/plugin-live-studio`（`plugins/plugin-live-studio/`）｜**暴露服务键**：`ctx.liveStudio`

---

## 一、一句话职责与通俗类比

**一句话职责**：作为连接 `adapter-bililive`、`plugin-live2d`、`plugin-tts`、`plugin-jukebox` 与 Elysia-AI 核心 `ctx.agent` / `ctx.webui` 的**可选高级编排胶水插件**，负责直播间特有的 4 项能力：
1. **零 Token 即时规则引擎**（进房欢迎、礼物/SC/上舰毫秒级模板答谢、音效与表情联动）；
2. **高密度直播间自适应攒批与认知驱动**（`AdaptiveBatcher` + `live.stay_silent` + 三通道同步表达输出）；
3. **OBS 5 路只读浏览器源叠加层**（弹幕流、AI 字幕、点歌台状态、直播状态栏、**跨平台 WebGL2 Live2D `/overlay/live2d`**，独立只读令牌鉴权与过期自动踢线）；
4. **React 19 无卡片 Studio 导播台扩展**（通过 `ctx.webui` `SlotCore` 与 MCP Apps 沙箱注入现代导播工作区）。

**通俗类比**：如果前 5 个插件是灯光师、音响师、提线师、DJ 和配音员，那 `plugin-live-studio` 就是**直播间导播台上的总导演**：
- 有人送小花、上舰，总导演不打扰“大脑（LLM）”，直接按剧本本子（即时规则）0 毫秒喊一声谢谢 + 比个爱心；
- 弹幕每秒刷屏 20 条时，总导演先把 2 秒内的重点弹幕和 SC 攒成一页提词卡递给 `ctx.agent`；大脑决定保持沉默就乖乖不说话，决定开口就把回复同时派给**弹幕回发 + Live2D 表情字幕 + TTS 配音**三路同步演出！

---

## 二、包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **npm 包与路径** | `@elysia-ai/plugin-live-studio`（`plugins/plugin-live-studio/`，L6） |
| **对外服务键** | `ctx.liveStudio`（`LiveStudioService`） |
| **强依赖（`inject`）** | `['runtime', 'db'] as const` |
| **可选软探测（子插件隔离 + 热重绑）** | `bililive`、`agent`、`fusion`、`audio`、`live2d`、`tts`、`jukebox`、`webui`（**全部缺谁降级谁**，并监听 `internal/service` 动态热重绑；`webui` 上线/L1 重载时自动重挂 `/overlay` 公开应用、5 个 Slot、5 个 Mode B MCP Apps、10 个 `liveStudio/*` RPC 与 2 张 Data Explorer 表） |
| **写入属主表（2 张）** | `live_studio__instant_rules`、`live_studio__overlay_tokens`（迁移 Scope：`plugin:live_studio`） |
| **核心复用铁律** | **零重复建会话/记忆/鉴权表**——AI 直播对话直接写入核心 `agent_sessions` + `agent_events`（路由键 `live:bililive:<roomId>:<liveSessionId>`），长期记忆直接走 `Elysia-Plugins` 的 `ctx.memory` 四维 `memory__entries`（直播间群梗进 `channel`，跨平台老粉进 `user`，公共直播间默认隔离私人 `user` 记忆）！ |

---

## 三、核心机制

### 3.1 零 Token 即时规则引擎与洋葱管线单点接管（根治双重触发）

为了彻底杜绝“监听原始广播导致普通弹幕同时触发直播攒批与常规 IM `ctx.fusion` 双重回复”，本插件严格区分**普通弹幕（`InboundSession`）**与**非弹幕直播领域事件**两条接管路径：

- **普通弹幕走 `490` 槽位洋葱中间件接管（严禁监听原始 `protocol/message`）**：
  - `protocol/message` 是 Cordis `emit` 广播，**无法截断** `ctx.runtime` 中间件队列；若直接监听 `protocol/message` 并在回调里做 `stopPropagation`，不仅会绕过 `ctx.runtime` 的自发消息闸门与 `ctx.filters` 作用域过滤，还会导致同一条弹幕在进入 `AdaptiveBatcher` 后继续落入 `order: 500` 的 `ctx.fusion`，引发 **Agent 双重触发与重复回复**；
  - 正确做法：通过 **`ctx.runtime.middleware(fn, { order: MiddlewareOrder.FUSION - 10, name: 'live-studio:danmaku-router' })`** 注册在 **`490` 槽位**（位于 `MiddlewareOrder.COMMANDS = 100` 之后、`MiddlewareOrder.FUSION = 500` 之前），仅拦截 `session.platform === 'bililive'` 且未被指令层消费的非指令普通弹幕：
    1. 先进入纯内存编译的 `InstantRuleEngine` 毫秒级匹配；若命中规则且 `stopPropagation: true`，执行零 Token 动作后直接 **`return handled()`** 静默终结管线；
    2. 否则将该弹幕投递进 `AdaptiveBatcher` 攒批器，并**同样 `return handled()` 接管该会话**，天然阻断 `order: 500` 槽位的常规 IM `ctx.fusion`！
  - **优雅降级保障**：若未启用 `plugin-live-studio`，`490` 槽位不存在，未被 `/点歌` 等指令消费的 B 站普通弹幕会自然流经管线落入 `order: 500`，由常规 `ctx.fusion` 自动兜底回复，无需任何额外开关切换。
- **非弹幕直播领域事件走精确白名单监听**：
  - 不进入 `InboundSession` 的直播专有事件，显式订阅精确事件名白名单（严禁任何 `*` 通配符）：`bililive/gift`、`bililive/superchat`、`bililive/guard`、`bililive/enter`、`bililive/follow`、`bililive/share`、`bililive/like`、`bililive/live-start` 依次经 `InstantRuleEngine`（命中且 `stopPropagation: true` 时截断不再入批）→ `AdaptiveBatcher`；同时精确订阅 `bililive/live-end`、`bililive/online`、`jukebox/queue-changed`、`jukebox/track-started` 驱动 OBS Overlay 状态实时同步；
- **条件匹配**：支持事件类型、最低金额（统一整数 `priceFen`）、最低舰队等级、房管/粉丝牌过滤、关键词/正则匹配；
- **多维冷却防刷屏**：支持规则级全局冷却（`globalCooldownMs`）与按观众 `userId` 独立冷却（`perUserCooldownMs`）；
- **动作组合（0 Token 执行）**：
  - 模板发弹幕（支持 `{{user.name}}`、`{{gift.name}}`、`{{gift.count}}`、`{{sc.priceYuan}}` 变量）；
  - 触发 `ctx.tts.speak(...)` 朗读；
  - 触发 `ctx.live2d.applyEmotion(...)` / `playMotion(...)`；
  - 可选 `stopPropagation: true` 截断该事件不再送入 LLM 攒批器（节省 Token）。

### 3.2 高密度弹幕自适应攒批（AdaptiveBatcher）与三通道输出

IM 群聊的防抖合批（等待单个用户说完一句）不适合弹幕刷屏的直播间。`plugin-live-studio` 通过上述 `490` 槽位（`MiddlewareOrder.FUSION - 10`）中间件以 `return handled()` 接管 `platform === 'bililive'` 的非指令普通弹幕（阻断 `500` 槽位 `ctx.fusion` 双重回复），并与精确白名单的非弹幕直播事件共同汇入直播专用 **`AdaptiveBatcher`**，统一调用 `ctx.agent.submitTurn(...)`：

```mermaid
flowchart LR
  EVT["490 槽位接管的 B 站弹幕 (handled)\n+ 未截断的礼物 / SC / 上舰白名单事件"] --> BATCH["AdaptiveBatcher\n• 常规窗口: quietMs (1200ms) / maxWaitMs (6000ms) / maxBatch (15)\n• 高密度自降频: 弹幕速率飙升时拉长间隔防刷屏\n• 高优即时唤醒: SC / 上舰 / 房管点名立即触发"]
  BATCH --> TURN["构造结构化直播提词卡 (归因 ≠ 授权)\n调用 ctx.agent.submitTurn()\n(复用核心 TurnMachine / MCP / 四维记忆)"]
  TURN -->|"调用 live.stay_silent"| SILENT["本轮主动闭嘴 (仅记日志，零输出)"]
  TURN -->|"流式产出文本 + 情绪标签"| TRI["三通道并行表达路由器 (Tri-Channel Output)"]
  TRI --> OUT1["通道 1: 弹幕回发\nctx.bililive.sendDanmaku()\n(按平台字数限额截断/分段)"]
  TRI --> OUT2["通道 2: 形象与字幕\nctx.live2d.applyEmotion()\n+ OBS 字幕 Overlay 广播"]
  TRI --> OUT3["通道 3: 语音播报\nctx.tts.speak() 句级流式播报\n(自动闪避音乐 + 驱动口型)"]
```

- **主动闭嘴工具 `live.stay_silent`**：向 `ctx.agent` 注册专属工具 `live.stay_silent({ reason })`——当一批弹幕全是刷屏“666”“草”或观众彼此闲聊无需主播插话时，模型显式调用该工具结束本轮，避免“每批必强行搭话”的尴尬感；
- **合成路由与房间级隔离**：当房间尚未绑定具体平台 Bot 时，攒批器统一使用确定性合成标识 `live-studio:<roomId>` 作为回退 `botId` 保证路由键稳定；三通道语音播报按房间作用域调用 `interruptRoom` 隔离打断，多房间并行开播互不误掐语音；
- **流式句级三通道并发**：订阅 `agent/event-appended` 实时消费 `text_delta`，每攒满一个自然句末标点就立即推给 `ctx.tts.speak` 与 OBS 字幕流，首字发声延迟比“等整段生成完再合成”降低 **60%+**。

### 3.3 OBS 浏览器源 Overlay（5 路视图，含 `/overlay/live2d`）与独立只读鉴权

通过 441-control-plane-and-rpc.md (`Elysia-AI/docs/40-modules/webui/441-control-plane-and-rpc.md`) 正式定义的公开/自鉴权渲染端点 API **`ctx.webui.registerPublicApp('/overlay', overlayApp, { onUpgrade })`** 挂载 **5 个**面向 OBS Browser Source 的轻量页面及其独立只读 WebSocket（`/overlay/ws`）与 SSE（`/overlay/events`）推送通道（严守管理端 `/api/ext/<pluginId>` 路由隔离红线；彻底透明背景、支持自定义字体/字号/主题 CSS 变量）：

| 路由 | 视图用途 | 接收的隔离快照与实时帧 |
|---|---|---|
| `/overlay/danmaku` | 现代无边框弹幕流（含舰长徽章、SC 高亮条与礼物连击胶囊） | 仅近期脱敏弹幕/礼物/SC 展示帧 |
| `/overlay/subtitle` | AI 主播实时字幕（与 TTS 播报节奏同步淡入淡出） | `subtitle.show` / `subtitle.clear` |
| `/overlay/jukebox` | 点歌台当前播放 + 下一首队列精致悬浮条（含封面进度条） | 仅 `jukebox.snapshot` 脱敏曲目信息 |
| `/overlay/status` | 直播状态微条（在线人数、Live2D 情绪标签、音频频谱微动效） | 仅公开直播状态摘要 |
| `/overlay/live2d` | **跨平台 WebGL2 Live2D 叠加层**（复用 `ctx.live2d.serveWebglAsset` 受控代理模型与可选 SDK 资产，独立 CSP 允许 `script-src 'self' 'wasm-unsafe-eval'`） | 仅 `live2d.snapshot` / 30Hz 口型 / 表情动作 / 同步字幕帧 |

**安全隔离铁律**：
1. OBS 叠加层**严禁使用管理员 `elysia_session` Cookie**，全部通过独立签发的只读令牌（`live_studio__overlay_tokens`，数据库仅存 SHA-256 哈希）经 `?token=<otk_...>` 或 `Sec-WebSocket-Protocol` 鉴权，并严格拒绝含 `..` / `..%2f` / `..%5c` 的编码路径穿越请求；
2. 每个令牌绑定 `allowedViews`（如仅允许 `['danmaku', 'subtitle', 'live2d']`），WebSocket / SSE 快照以及 `/overlay/live2d/assets/*`、`/overlay/live2d/sdk/*` 代理均按视图严格鉴权裁剪，**绝不泄露**配置、密钥、观众隐私备注、Agent 内部工具日志或管理接口；
3. 主播在导播台可随时一键吊销/轮换任意 Overlay 令牌；服务端同时运行周期性过期清扫（`sweepExpiredConnections()`），对已吊销或到期的活跃连接立刻以 **WS `4001`** 或 **SSE `event: revoked`** 主动踢线，客户端检测到 `401`/`403` 时立即停止重连循环；
4. Mode B MCP Apps 沙箱桥接脚本（`bridge.js`）严格校验初始化移交的唯一 `MessagePort` 与白名单 RPC，拒绝任何未受权跨帧消息。

### 3.4 React 19 无卡片 Studio 导播台扩展（内聚于专属插件工作台的 5 大 Mode B MCP Apps）

遵循全仓统一的 **React 19 + Tailwind CSS v4 + Base UI/Radix + `motion/react`** 现代无卡片 Studio 设计语言（详见 442-frontend-and-extensions.md (`Elysia-AI/docs/40-modules/webui/442-frontend-and-extensions.md`)），本插件通过 `ctx.webui.registerNavPage`（声明 `targetPlugin: '@elysia-ai/plugin-live-studio'`，彻底告别跳转到通用 MCP 扩展工作区 `/extensions` 的割裂体验）、`ctx.webui.registerSlot` 与 `ctx.webui.registerMcpApp`（`targetSlot: 'studio.workspaces'`，`bundleMode: 'esm'`，`src/ui/slots.ts`），将 5 个沉浸式沙箱工作区直接作为内嵌标签页挂载在本插件专属工作台路由 **`/plugin/%40elysia-ai%2Fplugin-live-studio`** 内（与顶栏默认的 `插件配置` 及 `生效范围与过滤` 同页并列），并按最小权限声明每个工作区的 `allowedRpcs` 白名单：

| Slot ID / MCP App ID | 顺序 | 工作区定位 | 白名单 `allowedRpcs`（对齐 `src/ui/slots.ts`） |
|---|---|---|---|
| `live-deck` / `live-studio-deck` | `10` | **直播导播台（Live Deck）**：无边框双栏虚拟滚动实时弹幕/SC/礼物时间线、AI 思考与三通道干预栏 | `liveStudio/getStats`、`liveStudio/pauseAiAutoReply`、`liveStudio/triggerManualSpeak`、`liveStudio/interrupt`、`bililive/getRooms`、`bililive/sendDanmaku` |
| `jukebox` / `live-studio-jukebox` | `20` | **点歌台（Jukebox）**：拖拽排序队列、多音源搜索直点、空闲歌单切换与黑名单侧滑 Inspector | `liveStudio/getStats` + 全部 19 个 `jukebox/*`（`getSnapshot`、`search`、`playNow`、`skip`、`remove`、`reorder`、`listBlocks`、`addBlock`、`removeBlock`、`listPlaylists`、`listPlaylistItems`、`createPlaylist`、`updatePlaylist`、`deletePlaylist`、`addPlaylistItem`、`removePlaylistItem`、`reorderPlaylistItems`、`getMaskedSourceConfig`、`updateSourceConfig`） |
| `stage-mixer` / `live-studio-stage-mixer` | `30` | **形象与混音（Stage & Mixer）**：Live2D 表情/动作/换装触发矩阵、舞台与变换滑杆、音乐/语音双总线推子与 30Hz 实时电平条 | `liveStudio/getStats`、4 个 `audio/*`（`getState`、`listDevices`、`setVolume`、`setDevice`）+ 全部 10 个 `live2d/*`（`status`、`listModels`、**`rendererUrl`**、`loadModel`、`setExpression`、`playMotion`、`applyEmotion`、`applyStage`、`applyTransform`、`setLocked`；已移除废弃 `live2d/applyWindow`） |
| `voice-rules` / `live-studio-voice-rules` | `40` | **TTS 与即时规则（Voice & Rules）**：多通道试听、零 Token 规则可视化编辑器与命中冷却监测 | `liveStudio/listRules`、`liveStudio/upsertRule`、`liveStudio/deleteRule`、`liveStudio/triggerManualSpeak` + 全部 10 个 `tts/*`（`listChannels`、`getActiveChannel`、`createChannel`、`updateChannel`、`deleteChannel`、`setActiveChannel`、`testChannel`、`speak`、`stopCurrent`、`clearQueue`） |
| `overlays` / `live-studio-overlays` | `50` | **OBS 叠加层中心（Overlays）**：只读 Browser Source 实时预览、样式主题微调、令牌签发与一键复制 URL | `liveStudio/listOverlayTokens`、`liveStudio/issueOverlayToken`、`liveStudio/revokeOverlayToken`、`liveStudio/getStats` |

---

## 四、核心 API、配置 Schema、结构接缝与 WebUI RPC 契约

```ts
import { z } from 'zod'
import { Context, Service } from '@elysia-ai/kernel'
import { MiddlewareOrder, handled } from '@elysia-ai/runtime'

export const LiveStudioBatcherConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    quietMs: z.number().int().min(300).max(10_000).default(1200),
    maxWaitMs: z.number().int().min(1000).max(30_000).default(6000),
    maxBatchEvents: z.number().int().min(1).max(100).default(15),
    highDensityThresholdPerMin: z.number().int().min(10).default(60),
    highDensityMinIntervalMs: z.number().int().min(1000).default(8000),
  })
  .strict()

export const LiveStudioOutputConfigSchema = z
  .object({
    enableDanmakuReply: z.boolean().default(true),
    danmakuMaxChars: z.number().int().min(10).max(40).default(30),
    enableTts: z.boolean().default(true),
    enableLive2dEmotion: z.boolean().default(true),
    enableSubtitleOverlay: z.boolean().default(true),
    subtitleMinDurationMs: z.number().int().min(1000).default(3500),
  })
  .strict()

export const LiveStudioPersonaConfigSchema = z
  .object({
    agentModelId: z.string().default(''),
    systemPromptOverride: z.string().default(''),
    ttsChannelOverride: z.string().nullable().default(null),
  })
  .strict()

export const LiveStudioPluginConfig = z
  .object({
    batcher: LiveStudioBatcherConfigSchema.prefault({}),
    output: LiveStudioOutputConfigSchema.prefault({}),
    persona: LiveStudioPersonaConfigSchema.prefault({}),
  })
  .strict()
  .prefault({})

export type LiveStudioPluginConfig = z.infer<typeof LiveStudioPluginConfig>

export const OverlayViewKind = {
  DANMAKU: 'danmaku',
  SUBTITLE: 'subtitle',
  JUKEBOX: 'jukebox',
  STATUS: 'status',
  LIVE2D: 'live2d',
} as const

export type OverlayViewKind = (typeof OverlayViewKind)[keyof typeof OverlayViewKind]

/** 与 plugin-live2d Live2dWebglStatePayload 1:1 对齐的结构接缝（顶层 interactionLocked，零 window.* / rotationDeg / 死物理键） */
export interface Live2dOverlayStateSeam {
  readonly backend: 'webgl-cubism' | 'webgl-preview'
  readonly sdkAvailable: boolean
  readonly connected: boolean
  readonly clientCount: number
  readonly model: {
    readonly loaded: boolean
    readonly backend: 'webgl-cubism' | 'webgl-preview'
    readonly path: string
    readonly expressions: readonly string[]
    readonly motions: readonly string[]
    readonly currentExpression: string | null
    readonly fps: number
    readonly features: readonly string[]
    readonly diagnostics: readonly string[]
  }
  readonly assets: {
    readonly relativeModelPath: string
    readonly moc3RelPath: string
    readonly textureRelPaths: readonly string[]
    readonly expressionFiles: Readonly<Record<string, string>>
    readonly motionFiles: Readonly<Record<string, string>>
  } | null
  readonly activeMotion: string
  readonly mouthOpenY: number
  readonly transform: {
    readonly scale: number
    readonly offsetX: number
    readonly offsetY: number
  }
  readonly stage: {
    readonly windX: number
    readonly bgMode: 'transparent' | 'color' | 'image'
    readonly bgColor: string
    readonly bgAlpha: number
    readonly bgImage: string
    readonly fpsOverlay: boolean
  }
  readonly interactionLocked: boolean
  readonly subtitle: {
    readonly text: string
    readonly style: string
    readonly emotion: string | null
    readonly expiresAt: number | null
    readonly updatedAt: number
  } | null
  readonly updatedAt: number
}

/** 完整对外服务契约（共 7 个方法） */
export interface LiveStudioServiceApi {
  issueOverlayToken(params: {
    readonly label: string
    readonly views: readonly OverlayViewKind[]
    readonly expiresAt?: number | null
    readonly style?: Readonly<Record<string, string | number | boolean>>
  }): Promise<{ readonly id: string; readonly rawToken: string }>
  revokeOverlayToken(id: string): Promise<boolean>
  triggerManualSpeak(params: {
    readonly text: string
    readonly emotion?: string
    readonly sendDanmaku?: boolean
    readonly roomId?: string
    readonly interrupt?: boolean
  }): Promise<void>
  interruptRoom(roomId: string): void
  interruptAll(): void
  pauseAiAutoReply(isPaused: boolean): void
  getRuntimeStats(): {
    readonly aiPaused: boolean
    readonly pendingBatchEvents: number
    readonly connectedOverlays: number
  }
}

declare module '@elysia-ai/kernel' {
  interface Context {
    liveStudio: LiveStudioServiceApi
  }
}

export class LiveStudioService extends Service implements LiveStudioServiceApi {
  static readonly provide = 'liveStudio' as const
  static readonly inject = ['runtime', 'db'] as const
  static readonly Config = LiveStudioPluginConfig

  private readonly config: LiveStudioPluginConfig
  private isAiPaused = false

  constructor(ctx: Context, config: LiveStudioPluginConfig) {
    super(ctx, LiveStudioService.provide)
    this.config = config
  }

  async [Service.init](): Promise<void> {
    // 1. 在 490 槽位 (COMMANDS=100 之后、FUSION=500 之前) 接管 B 站非指令普通弹幕，彻底阻断 ctx.fusion 双重触发
    this.ctx.runtime.middleware(
      async (session, next) => {
        if (session.platform !== 'bililive') return await next()
        // 先走 InstantRuleEngine；若命中且 stopPropagation=true，执行零 Token 动作并 return handled()
        // 否则投递进 AdaptiveBatcher，同样 return handled() 接管会话，不落入 order: 500 的常规 IM ctx.fusion
        return handled()
      },
      { order: MiddlewareOrder.FUSION - 10, name: 'live-studio:danmaku-router' },
    )
    // 2. 显式监听精确非弹幕直播事件白名单（bililive/gift 等），进入 InstantRuleEngine → AdaptiveBatcher
    this.ctx.logger('plugin-live-studio').info(
      'live-studio ready (batcher=%s, ttsOut=%s)',
      String(this.config.batcher.enabled),
      String(this.config.output.enableTts),
    )
  }

  async issueOverlayToken(_params: {
    readonly label: string
    readonly views: readonly OverlayViewKind[]
    readonly expiresAt?: number | null
    readonly style?: Readonly<Record<string, string | number | boolean>>
  }): Promise<{ readonly id: string; readonly rawToken: string }> {
    return { id: '', rawToken: '' }
  }

  async revokeOverlayToken(_id: string): Promise<boolean> {
    return false
  }

  async triggerManualSpeak(_params: {
    readonly text: string
    readonly emotion?: string
    readonly sendDanmaku?: boolean
    readonly roomId?: string
    readonly interrupt?: boolean
  }): Promise<void> {}

  interruptRoom(_roomId: string): void {}

  interruptAll(): void {}

  pauseAiAutoReply(isPaused: boolean): void {
    this.isAiPaused = isPaused
  }

  getRuntimeStats() {
    return {
      aiPaused: this.isAiPaused,
      pendingBatchEvents: 0,
      connectedOverlays: 0,
    }
  }
}
```

### 4.2 WebUI RPC 清单（10 个 `liveStudio/*` 方法）与 `webui` 热重绑

`LiveStudioService` 监听 `internal/service` 动态同步全部可选服务；当 `ctx.webui` 晚启动或发生 L1 重载时自动重挂 `/overlay` 公开应用、5 个 Slot、5 个 Mode B MCP Apps、以下 **10 个**严格 `.strict()` RPC 以及 2 张 Data Explorer 表：

| RPC 方法 | 访问角色 | 入参要点（`.strict()`） | 出参信封（`.strict()`） | 说明 |
|---|---|---|---|---|
| `liveStudio/getStats` | `observer` | `{}`（`.prefault({})`） | `{ aiPaused, pendingBatchEvents, connectedOverlays }` | 读取导播台运行态指标 |
| `liveStudio/listRules` | `observer` | `{}`（`.prefault({})`） | `{ items: InstantRuleRecord[] }` | 列出全部零 Token 即时规则 |
| `liveStudio/listOverlayTokens` | `observer` | `{}`（`.prefault({})`） | `{ items: OverlayTokenRecord[] }` | 列出 Overlay 令牌元数据（不含明文与哈希） |
| `liveStudio/pauseAiAutoReply` | `owner` | `{ paused: boolean }` | `{ ok: true }` | 暂停/恢复 AI 自动攒批回复（不影响即时规则） |
| `liveStudio/triggerManualSpeak` | `owner` | `{ text, emotion?, sendDanmaku?, roomId?, interrupt? }` | `{ ok: true }` | 导播台手动触发三通道发言 |
| **`liveStudio/interrupt`** | `owner` | `{ roomId? }`（`.prefault({})`） | `{ ok: true }` | 按房间或全局打断字幕/弹幕队列/TTS；若对应打断处理器未接线则抛 **`501 RUNTIME_LIVE_STUDIO_INTERRUPT_UNAVAILABLE`** |
| `liveStudio/upsertRule` | `owner` | `{ id?, name, enabled?, priority?, eventType, match, actions, globalCooldownMs?, userCooldownMs? }` | `InstantRuleRecord` | 创建或更新零 Token 即时规则并热重载内存规则表 |
| `liveStudio/deleteRule` | `owner` | `{ id: string (min 1) }` | `{ isDeleted: boolean }` | 按 ID 删除即时规则 |
| `liveStudio/issueOverlayToken` | `owner` | `{ label, views: OverlayViewKind[] (min 1), expiresAt?, style? }` | `{ id, rawToken }` | 签发只读 `otk_*` 令牌（明文仅此次返回） |
| `liveStudio/revokeOverlayToken` | `owner` | `{ id: string (min 1) }` | `{ isRevoked: boolean }` | 吊销令牌并立即断开全部活跃 Overlay WS/SSE 连接 |

Data Explorer 自动注册表（经 `ctx.webui.registerExplorerTable`）：`live_studio__instant_rules`（默认排序 `priority ASC`）、`live_studio__overlay_tokens`（默认排序 `created_at DESC`）。

---

## 五、插件专属 Kysely 表结构（Migration Scope: `plugin:live_studio`）

复用 `@elysia-ai/database` 的 `getDialectColumnTypes(dialect)` 实现 SQLite WAL 与 PostgreSQL 16+ 双库兼容（共 **2 张表**，全部注册至 Data Explorer；已移除未命中的死二级索引 `idx_live_studio__rules_dispatch` 与 `idx_live_studio__overlay_tokens_active`，规则启动时全量加载入内存，令牌校验热路径直走 `token_hash` 唯一约束）：

```sql
-- 1. 零 Token 即时规则表
CREATE TABLE IF NOT EXISTS live_studio__instant_rules (
  id                 TEXT PRIMARY KEY,
  name               TEXT NOT NULL,
  enabled            INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  priority           INTEGER NOT NULL DEFAULT 100,
  event_type         TEXT NOT NULL CHECK (
    event_type IN ('danmaku', 'gift', 'superchat', 'guard', 'enter', 'follow', 'share', 'like', 'liveStart')
  ),
  -- JSON：minPriceFen / minGuardLevel / regex / requireAdmin / requireMedal 等
  match_json         TEXT NOT NULL DEFAULT '{}',
  -- JSON：danmakuTemplate / ttsTemplate / subtitleTemplate / emotion / motion / stopPropagation
  actions_json       TEXT NOT NULL DEFAULT '{}',
  global_cooldown_ms INTEGER NOT NULL DEFAULT 0 CHECK (global_cooldown_ms >= 0),
  user_cooldown_ms   INTEGER NOT NULL DEFAULT 0 CHECK (user_cooldown_ms >= 0),
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

-- 2. OBS Overlay 独立只读令牌表（仅存 SHA-256 哈希，与 webui-auth.json 物理隔离）
CREATE TABLE IF NOT EXISTS live_studio__overlay_tokens (
  id           TEXT PRIMARY KEY,
  label        TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  -- JSON string[]，限定允许访问的视图白名单，如 ["danmaku","subtitle","live2d"]
  views_json   TEXT NOT NULL DEFAULT '[]',
  style_json   TEXT NOT NULL DEFAULT '{}',
  revoked      INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  revoked_at   INTEGER,
  expires_at   INTEGER,
  last_used_at INTEGER,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
```

> **PostgreSQL 兼容说明**：通过 `getDialectColumnTypes('postgres')`，在 `dialect === 'postgres'` 时所有时间戳列（`created_at` / `updated_at` / `revoked_at` / `expires_at` / `last_used_at`）映射为 `BIGINT`，布尔列（`enabled` / `revoked`）映射为 `SMALLINT` 并附带 `CHECK (... IN (0, 1))`，JSON 列（`match_json` / `actions_json` / `views_json` / `style_json`）映射为 `JSONB` 并附带 `'{}'::jsonb` / `'[]'::jsonb` 默认值转换，保留全部 `CHECK` 与 `UNIQUE` 约束语义一致。

---

## 六、关键验收场景

1. **零 Token 极速答谢与单次触发无双回**：命中 `bililive/gift` 或 `490` 槽位弹幕即时规则且 `stopPropagation: true` 时，50ms 内完成 Live2D 表情 + TTS 答谢，期间 `ctx.llm` 与 `ctx.fusion` 调用次数严格为 `0`；未截断的普通弹幕进入 `AdaptiveBatcher` 后 `return handled()`，绝不会再落入 `500` 槽位触发第二次 Agent 回复；停用 `plugin-live-studio` 后，B 站普通弹幕自然落入 `500` 槽位由 `ctx.fusion` 优雅兜底；
2. **可选插件优雅降级**：关闭 `plugin-live2d` 与 `plugin-jukebox` 后，`plugin-live-studio` 仍可正常驱动 B 站弹幕攒批 + `ctx.agent` + TTS + OBS 字幕，零报错崩溃；
3. **Overlay 最小权限隔离**：拿着仅授权 `['subtitle']` 的 Overlay 令牌尝试访问 `/overlay/danmaku` 或 `/api/rpc/config/get`，网关直接返回 `403` / `401` 拒绝；吊销令牌后已建立的 Overlay WS 立即被服务端断开。
