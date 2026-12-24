# 63 · 跨平台 WebGL2 Live2D 模型渲染与互动插件（`@elysia-ai/plugin-live2d`）

> **所属层**：L6 官方插件（跨平台虚拟形象）｜**npm 包**：`@elysia-ai/plugin-live2d`（`plugins/plugin-live2d/`）｜**暴露服务键**：`ctx.live2d`｜**渲染架构**：纯跨平台 WebGL2（零 C++ 原生图形执行器，支持浏览器与 OBS `/overlay/live2d`）

---

## 一、一句话职责与通俗类比

**一句话职责**：彻底退役早期仅覆盖 Win32 的 C++ 渲染壳，由内置 **`Live2dWebglHub`** 提供**全平台（Windows / macOS / Linux）一致的 WebGL2 Live2D 渲染宿主**——支持挂载至控制平面公开端点 `/public/plugin-live2d`、独立本地 HTTP/WS 渲染服务（只要 `standaloneEnabled: true` 无论是否挂载 WebUI 均绑定端口，默认 `http://127.0.0.1:19276/`；未显式配置 `token` 时回环地址支持浏览器/OBS 零配置直连），以及无缝接入 `plugin-live-studio` 的 OBS Browser Source 视图 **`/overlay/live2d`**；同时负责不可信第三方 `.model3.json` 模型包的 **`fstat` 同句柄防逃逸校验**、表情/动作/换装控制、舞台背景与 2D 仿射变换参数、**30Hz 音频驱动口型同步（Lip-Sync）**，并按需通过 5 个隔离子插件向 `ctx.permissions`、`ctx.commands`（`admin`）、`ctx.agent`（`live2d:read` / `live2d:express` 默认 `member`）与 `ctx.webui` 暴露标准互动能力。

**通俗类比**：把它想象成**自带跨平台 WebGL 舞台幕布的“人偶操纵师”**：
- **WebGL2 舞台幕布（浏览器 / OBS Browser Source）** 负责把模型、透明背景、实时口型与轻量字幕直接画在 OBS 或任意平台浏览器里，**零 C++ 编译、零平台显卡 API 碎片化**；
- **`@elysia-ai/plugin-live2d`（`ctx.live2d`）** 则是后台提线师——先用严格的文件句柄安检筛查新导入的模型包防止软链接越界，再监听 `ctx.audio` 的 30Hz 语音电平平滑驱动口型开合，收到 AI 大脑发来的情绪/表情/动作指令时实时推送给全部已连接的舞台视口。

---

## 二、包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **npm 包与路径** | `@elysia-ai/plugin-live2d`（`plugins/plugin-live2d/`，L6） |
| **渲染与托管载体** | 零 C++ 图形执行器；内置 `Live2dWebglHub`（`src/webgl-hub.ts`、`src/webgl-renderer-assets.ts`），经 `ctx.webui.registerPublicApp('/public/plugin-live2d', ...)` 挂载（始终强制令牌鉴权），同时只要 `standaloneEnabled: true` 即独立绑定 `host:port`（默认 `127.0.0.1:19276`，与是否挂载 WebUI 无关，支持热重绑与启停；未显式配置 `token` 且监听回环地址时允许无令牌直连预览与 OBS 浏览器源，显式配置 `token` 或监听非回环地址时严格返回 `401`），并向 `plugin-live-studio` 暴露 `serveWebglAsset(routePath)` 接缝供 OBS `/overlay/live2d` 令牌受控复用 |
| **Cubism Core WebGL 运行时** | 默认由后端自动从官方地址拉取并原子校验缓存至本地 `sdkDir`（默认 `data/live2d_sdk/live2dcubismcore.min.js`）；`sdkDir`、`autoDownloadSdk`、`cubismCoreUrl` 均收拢在 WebUI「高级设置」中便于离线部署或内网镜像覆盖；离线/拉取失败时自动降级 `webgl-preview`；**仓库严禁提交任何专有 Cubism SDK 源码或二进制** |
| **对外服务键** | `ctx.live2d`（`Live2dService`） |
| **强依赖（`inject`）** | `['config'] as const`（独立可用，不绑死 B 站、数据库或 LLM） |
| **可选软探测（5 个隔离子插件）** | `audio`（订阅 30Hz `voice` 电平驱动口型同步）、`permissions`（显式登记 `live2d:read`、`live2d:express`、`live2d:command.express`、`live2d:manage` 4 个冒号能力位，确保无 `commands` 时 Agent 工具不 Fail-Closed）、`commands`（注册 `/表情`、`/动作`、`/换装` [`live2d:command.express`] 与 `/切换模型` [`live2d:manage`]，均默认 `admin`）、`agent`（注册 `live2d.status` [`live2d:read`, `member`] 与 `live2d.express` [`live2d:express`, `member`] 工具）、`webui`（`plugin-live2d:webui` 子插件以 `inject: ['live2d', 'webui']` 随 `webui` 生命周期自动热重绑，挂载 `/public/plugin-live2d`、10 个 `live2d/*` RPC 与 `studio.stage` Slot） |
| **数据库表** | **0 张表**（模型目录、当前模型路径、表情映射 `emotionMap`、舞台与视口参数统一存于 `elysia.config.json`） |

---

## 三、核心机制：WebGL2 舞台协议、`fstat` 防逃逸校验与诚实渲染能力

### 3.1 `Live2dWebglHub` 公开端点与实时推流契约

`Live2dWebglHub` 统一托管前端 WebGL2 渲染页、受控静态模型/背景/SDK 资产以及实时状态推送通道（严格执行编码路径穿越拦截 `..` / `..%2f` / `..%5c`、恒定时间只读令牌校验及只读上下文隔离；仅当独立服务监听回环地址且未显式配置 `token` 时，独立端口直连可免 `?token=` 预览，`/public/plugin-live2d` 与显式 `token`/非回环监听始终强制鉴权并返回 `401`）：

| 端点 / 通道 | 作用与安全边界 |
|---|---|
| `GET /public/plugin-live2d/` | WebGL2 Live2D 舞台渲染页（需鉴权令牌；透明背景，支持 `?embed=1` 嵌入模式与 OBS Browser Source 捕获；CSP 放行 `script-src 'self' 'wasm-unsafe-eval'` 供可选 Cubism WASM 运行，`frame-ancestors 'self' obs:`） |
| `GET /public/plugin-live2d/renderer.js` | 同源无内联 WebGL2 渲染脚本（缓冲早期 `lipSync` / `subtitle` 帧直至场景就绪） |
| `GET /public/plugin-live2d/snapshot` | 需鉴权令牌的只读渲染状态 JSON 快照（返回 `Live2dWebglStatePayload`） |
| `GET /public/plugin-live2d/assets/model/*` 与 `/assets/bg/*` | 需鉴权令牌且经扩展名白名单与 `realpath` / `fstat` 严格限域的当前模型（`.model3.json`、`.moc3`、贴图、动作/表情 JSON）与舞台背景图只读分发 |
| `GET /public/plugin-live2d/sdk/live2dcubismcore.min.js` | 需鉴权令牌；仅当本地 `sdkDir/live2dcubismcore.min.js` 存在（自动拉取缓存或用户自备，且 `<= 16 MiB`）时提供只读访问，缺失时返回 `404` 并由客户端自动运行 `webgl-preview` |
| `WS /public/plugin-live2d/ws` | 实时状态双向推流（令牌经 `?token=`、`x-live2d-token` 或 `Sec-WebSocket-Protocol: elysia-live2d.<token>` 校验；首帧下发完整 `snapshot`，增量推送 `lipSync`、`expression`、`motion`、`subtitle`、`stage`）；客户端通过 `client.telemetry` 实时回传真实后端模式与帧率，并在顶层 `interactionLocked === false` 时允许上报 `stage.changed` 经防回声守卫写回 L0 配置 |
| `ctx.live2d.serveWebglAsset(routePath)` | 面向 `plugin-live-studio` 的内部资产复用接缝（必填方法，返回 `Promise<Response>`，离线时返回 `503`），使 OBS `/overlay/live2d` 能在自身只读令牌与 `allowedViews` 门禁之后安全复用同一套 WebGL2 脚本与受控模型/背景/SDK 文件 |

**WebSocket 抗滥用与每 IP 限流护栏（`/public/plugin-live2d/ws` & 独立回环服务）**：
- **客户端真实对端 IP 传播**：`Live2dWsUpgradeContext.remoteAddress` 由 `ctx.webui.registerPublicApp` 或独立 HTTP 服务的 `request.socket.remoteAddress` 注入（自动去除 `::ffff:` 映射前缀），与令牌 SHA-256 指纹前 16 位组合为每 IP+令牌共享限流桶键 `<remoteAddress>|<tokenFingerprint>`；
- **令牌桶与滥用踢线**：默认稳态入站上限 `60 msg/s`、突发容量 `120`；单连接连续超限丢帧达到 `20` 次即以 WS **`1008`（Policy Violation）** 强制断连；
- **真 LRU 淘汰与活跃连接保护**：共享限流桶表设上限 `maxTrackedRateBuckets = 256`（空闲 TTL `5 分钟`）；每次连接创建与消息命中均通过 `touchRateBucket` 将桶重新移至 `Map` 尾部维持**严格 LRU 顺序**，淘汰时**仅淘汰 `activeConnections === 0` 的空闲桶**，防止高频短连接 IP 抖动挤掉在线视口的限流状态；
- **连接与背压上限**：全局并发视口上限 `32`（超限拒升 `429`）、单条入站帧上限 `4 KiB`、慢消费 `bufferedAmount > 256 KiB` 连续丢帧 `3` 次以 WS **`4008`** 断连（鉴权失败 `4001`，停机 `1001`）。

### 3.2 不可信第三方模型资源安全校验（`fstat` 同句柄防 TOCTOU）

第三方 Live2D 模型包往往存在路径穿越、符号链接替换（TOCTOU）或恶意巨型纹理，`src/model-validator.ts` 实施纵深校验：

1. **同句柄 `fstat` 限域防逃逸**：所有模型主路径必须位于 `modelsDir`（默认 `data/models/`）内；`model3.json` 内所有引用文件拒绝 `..`、编码穿越段及 UNC/盘符绝对路径；校验期间先以只读文件描述符打开目标文件并结合 `realpath` 与 `handle.stat()`（`fstat`）在同一打开句柄上核验文件类型（拒绝目录/管道/设备）与字节大小，防止校验后、读取前的符号链接替换竞态；
2. **硬资源上限**：`model3.json <= 1 MiB`、`.moc3 <= 128 MiB`、纹理数量 `<= 16`、单张纹理 `<= 64 MiB` 且单边 `<= 8192px`、总像素 `<= 6400 万`、动作 `<= 256`、表情 `<= 128`、目录扫描深度 `<= 16`；
3. **两级错误分级**：
   - **致命错误**（清单/`.moc3`/主纹理损坏、越界或超限）：拒绝加载并返回结构化错误；
   - **可容忍诊断**（个别动作/表情/HitArea 缺失）：允许模型正常渲染，并在 `diagnostics[]` 中回报给 WebUI 展示修复提示。

### 3.3 诚实 WebGL2 渲染能力矩阵（`Live2dRenderBackend`）

`ctx.live2d.getStatus()` 坚持**诚实能力声明**——依据本地 `sdkDir/live2dcubismcore.min.js` 是否已缓存就绪（后端自动拉取或用户自备）及客户端遥测如实返回 `backend` 与 `features[]`，绝不虚标未安装的 Cubism 骨骼变形管线：

| 渲染模式（`Live2dRenderBackend`） | 触发条件 | 实际渲染与交互行为 | `getStatus()` 能力回报 |
|---|---|---|---|
| **`webgl-cubism`** | 本地 `sdkDir/live2dcubismcore.min.js` 已就绪（由后端 `autoDownloadSdk` 自动拉取原子落盘，或用户放入自备文件）且可读，且浏览器成功初始化 Cubism Core WASM | 加载官方 Cubism WebGL2 WASM 核心，执行 Straight-Alpha 贴图上传预乘（`UNPACK_PREMULTIPLY_ALPHA_WEBGL` + 预乘后 Mipmap 生成）、`.moc3` 骨骼/网格渲染、`canvasinfo` 归一化投影、`.motion3.json` 曲线动作回放、离屏 FBO 软 Alpha 蒙版裁剪、预乘正常/加/乘混合模式、表情混合、30Hz 口型 `ParamMouthOpenY` 与透明背景字幕叠加；若浏览器初始化失败则经 `client.telemetry` 自动双向降级回 `webgl-preview` | `backend: "webgl-cubism"`，`features: ["webgl2", "lip-sync", "subtitle", "stage", "transform", "motion3", "stencil-mask", "cubism-core-js"]` |
| **`webgl-preview`** | 离线或拉取失败、手动关闭 `autoDownloadSdk` 且本地无有效 SDK，或客户端遥测上报 SDK 降级 | 使用内置 WebGL2 渲染器呈现校验后的模型主贴图、舞台背景/缩放变换、30Hz 实时口型开合指示仪与同步字幕叠加，全部控制面 RPC / 表情状态机 / OBS `/overlay/live2d` 均 100% 正常工作 | `backend: "webgl-preview"`，`features: ["webgl2", "lip-sync", "subtitle", "stage", "transform", "texture-preview"]` |

---

## 四、核心 API、配置 Schema、事件与 WebUI RPC 契约

```ts
import { z } from 'zod'
import { Context, Service, definePlugin, type Disposable } from '@elysia-ai/kernel'

export const Live2dRenderBackend = {
  WEBGL_CUBISM: 'webgl-cubism',
  WEBGL_PREVIEW: 'webgl-preview',
} as const

export type Live2dRenderBackend = (typeof Live2dRenderBackend)[keyof typeof Live2dRenderBackend]

export const Live2dExecutorState = {
  STOPPED: 'stopped',
  ONLINE: 'online',
} as const

export type Live2dExecutorState = (typeof Live2dExecutorState)[keyof typeof Live2dExecutorState]

export const Live2dStageConfig = z
  .object({
    windX: z.number().finite().default(0),
    bgMode: z.enum(['transparent', 'color', 'image']).default('transparent'),
    bgColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#000000'),
    bgAlpha: z.number().finite().min(0).max(1).default(0),
    bgImage: z.string().default(''),
    fpsOverlay: z.boolean().default(false),
  })
  .strict()

export type Live2dStageConfig = z.infer<typeof Live2dStageConfig>

export const Live2dTransformConfig = z
  .object({
    scale: z.number().finite().min(0.05).max(10).default(1),
    offsetX: z.number().finite().default(0),
    offsetY: z.number().finite().default(0),
  })
  .strict()

export type Live2dTransformConfig = z.infer<typeof Live2dTransformConfig>

export const Live2dEmotionMappingSchema = z
  .object({
    expression: z.string().min(1).optional(),
    motion: z.string().min(1).optional(),
  })
  .strict()

export const Live2dExtraAssetConfigSchema = z
  .object({
    type: z.enum(['expression', 'motion']),
    file: z.string().min(1),
    name: z.string().min(1).optional(),
    group: z.string().min(1).optional(),
  })
  .strict()

export type Live2dExtraAssetConfig = z.infer<typeof Live2dExtraAssetConfigSchema>

export const Live2dPluginConfig = z
  .object({
    host: z.string().default('127.0.0.1'),
    port: z.union([z.literal(0), z.number().int().min(1024).max(65535)]).default(19276),
    standaloneEnabled: z.boolean().default(true),
    token: z.string().optional().meta({ secret: true }),
    modelsDir: z.string().default('data/models'),
    stageBackgroundDir: z.string().default('data/live2d_bg'),
    /** 高级设置：自定义 Cubism Core 缓存/存放目录 */
    sdkDir: z.string().default('data/live2d_sdk'),
    /** 高级设置：本地缺失时自动拉取并原子落盘缓存 */
    autoDownloadSdk: z.boolean().default(true),
    /** 高级设置：Cubism Core 下载地址（支持 http/https 镜像覆盖） */
    cubismCoreUrl: z.url().default('https://cubism.live2d.com/sdk-web/cubismcore/live2dcubismcore.min.js'),
    activeModelPath: z.string().default(''),
    extraAssets: z.array(Live2dExtraAssetConfigSchema).default([]),
    lipSyncEnabled: z.boolean().default(true),
    lipSyncGain: z.number().finite().min(0.2).max(4).default(1.8),
    /** 语义情绪 → 模型表情/动作映射表（供 Agent 与即时规则复用） */
    emotionMap: z.record(z.string(), Live2dEmotionMappingSchema).prefault({}),
    transform: Live2dTransformConfig.prefault({}),
    stage: Live2dStageConfig.prefault({}),
    /** 锁定浏览器 WebGL2 舞台拖拽与滚轮缩放交互 */
    interactionLocked: z.boolean().default(false),
  })
  .strict()

export type Live2dPluginConfig = z.infer<typeof Live2dPluginConfig>

export interface Live2dModelSnapshot {
  readonly loaded: boolean
  readonly backend: Live2dRenderBackend
  readonly path: string
  readonly expressions: readonly string[]
  readonly motions: readonly string[]
  readonly currentExpression: string | null
  readonly fps: number
  readonly features: readonly string[]
  readonly diagnostics: readonly string[]
}

export interface Live2dSubtitleState {
  readonly text: string
  readonly style: string
  readonly emotion: string | null
  readonly expiresAt: number | null
  readonly updatedAt: number
}

export interface Live2dWebglModelAssets {
  readonly relativeModelPath: string
  readonly moc3RelPath: string
  readonly textureRelPaths: readonly string[]
  readonly expressionFiles: Readonly<Record<string, string>>
  readonly motionFiles: Readonly<Record<string, string>>
}

export interface Live2dWebglStatePayload {
  readonly backend: Live2dRenderBackend
  readonly sdkAvailable: boolean
  readonly connected: boolean
  readonly clientCount: number
  readonly model: Live2dModelSnapshot
  readonly assets: Live2dWebglModelAssets | null
  readonly activeMotion: string
  readonly mouthOpenY: number
  readonly transform: Live2dTransformConfig
  readonly stage: Live2dStageConfig
  readonly interactionLocked: boolean
  readonly subtitle: Live2dSubtitleState | null
  readonly updatedAt: number
}

export type Live2dWebglPushFrame =
  | { readonly type: 'snapshot'; readonly state: Live2dWebglStatePayload }
  | { readonly type: 'lipSync'; readonly mouthOpenY: number; readonly ts: number }
  | { readonly type: 'expression'; readonly currentExpression: string | null; readonly updatedAt: number }
  | { readonly type: 'motion'; readonly activeMotion: string; readonly updatedAt: number }
  | { readonly type: 'subtitle'; readonly subtitle: Live2dSubtitleState | null }
  | {
      readonly type: 'stage'
      readonly stage: Live2dStageConfig
      readonly transform: Live2dTransformConfig
      readonly interactionLocked: boolean
      readonly updatedAt: number
    }

export interface Live2dParametersSnapshot {
  readonly connected: boolean
  readonly model: Live2dModelSnapshot
  readonly activeMotion: string
  readonly mouthOpenY: number
  readonly transform: Live2dTransformConfig
  readonly stage: Live2dStageConfig
  readonly interactionLocked: boolean
  readonly emotionKeys: readonly string[]
}

export interface Live2dPlayMotionOptions {
  readonly group?: string
  readonly index?: number
}

export interface Live2dServiceApi {
  readonly connected: boolean
  getStatus(): Live2dModelSnapshot
  getParametersSnapshot(): Live2dParametersSnapshot
  getWebglState(): Live2dWebglStatePayload
  getRendererUrl(): string | null
  /** 供 OBS /overlay/live2d 令牌受控复用的只读 WebGL 静态资源与模型/背景/SDK 读取接缝 */
  serveWebglAsset(routePath: string): Promise<Response>
  subscribeState(listener: (frame: Live2dWebglPushFrame) => void): Disposable
  loadModel(relativePath: string): Promise<{ readonly ok: boolean; readonly diagnostics: readonly string[]; readonly error?: string }>
  reloadModel(): Promise<void>
  listModels(): Promise<readonly string[]>
  loadExtra(asset: Live2dExtraAssetConfig): Promise<void>
  setExpression(name: string): Promise<void>
  resetExpression(): Promise<void>
  playMotion(name: string, options?: Live2dPlayMotionOptions): Promise<void>
  applyEmotion(emotionKey: string): Promise<void>
  switchCostume(expressionName: string): Promise<void>
  showDisplay(payload: { readonly text: string; readonly style?: string; readonly emotion?: string; readonly durationMs?: number }): Promise<void>
  setLocked(isLocked: boolean): Promise<void>
  applyStage(patch: Partial<Live2dStageConfig>): Promise<void>
  applyTransform(patch: Partial<Live2dTransformConfig>): Promise<void>
  sendLipSync(mouthOpenY: number): void
}

declare module '@elysia-ai/kernel' {
  interface Context {
    live2d: Live2dServiceApi
  }
  interface Events {
    'live2d/executor-state'(event: { readonly state: Live2dExecutorState; readonly message?: string }): void
    'live2d/model-loaded'(event: { readonly path: string; readonly snapshot: Live2dModelSnapshot }): void
    'live2d/stage-changed'(event: {
      readonly stage?: Partial<Live2dStageConfig>
      readonly transform?: Partial<Live2dTransformConfig>
    }): void
  }
}

/** 可选子插件：仅当 ctx.agent 上线时自动挂载 Live2D 表达工具（live2d:read / live2d:express 默认 member 档位） */
const Live2dAgentToolsAddon = definePlugin({
  name: 'plugin-live2d:agent',
  inject: ['live2d', 'agent'] as const,
  apply(ctx: Context) {
    ctx.agent.registerTool({
      name: 'live2d.express',
      description: '控制虚拟主播 Live2D 形象的表情或播放指定动作',
      inputSchema: z.object({
        emotion: z.string().trim().min(1).optional(),
        expression: z.string().trim().min(1).optional(),
        motion: z.string().trim().min(1).optional(),
      }),
      readOnly: false,
      destructive: false,
      concurrencySafe: false,
      riskLevel: 'low',
      requiredCapabilities: ['live2d:express'],
      needsApproval: 'never',
      execute: async (args) => {
        if (args.emotion) await ctx.live2d.applyEmotion(args.emotion)
        if (args.expression) await ctx.live2d.setExpression(args.expression)
        if (args.motion) await ctx.live2d.playMotion(args.motion)
        return {
          ok: true,
          content: [{ type: 'text', text: '已更新 Live2D 表情/动作' }],
        }
      },
    })
  },
})

export class Live2dService extends Service implements Live2dServiceApi {
  static readonly provide = 'live2d' as const
  static readonly inject = ['config'] as const
  static readonly Config = Live2dPluginConfig

  private readonly config: Live2dPluginConfig
  private isOnline = true

  constructor(ctx: Context, config: Live2dPluginConfig) {
    super(ctx, Live2dService.provide)
    this.config = config
  }

  get connected(): boolean {
    return this.isOnline
  }

  async [Service.init](): Promise<void> {
    this.ctx.plugin(Live2dAgentToolsAddon)
  }

  getStatus(): Live2dModelSnapshot {
    return {
      loaded: false,
      backend: Live2dRenderBackend.WEBGL_PREVIEW,
      path: this.config.activeModelPath,
      expressions: [],
      motions: [],
      currentExpression: null,
      fps: 0,
      features: ['webgl2', 'lip-sync', 'subtitle', 'stage', 'transform', 'texture-preview'],
      diagnostics: [],
    }
  }

  getParametersSnapshot(): Live2dParametersSnapshot {
    return {
      connected: this.connected,
      model: this.getStatus(),
      activeMotion: '',
      mouthOpenY: 0,
      transform: this.config.transform,
      stage: this.config.stage,
      interactionLocked: this.config.interactionLocked,
      emotionKeys: Object.keys(this.config.emotionMap),
    }
  }

  getWebglState(): Live2dWebglStatePayload {
    return {
      backend: Live2dRenderBackend.WEBGL_PREVIEW,
      sdkAvailable: false,
      connected: this.connected,
      clientCount: 0,
      model: this.getStatus(),
      assets: null,
      activeMotion: '',
      mouthOpenY: 0,
      transform: this.config.transform,
      stage: this.config.stage,
      interactionLocked: this.config.interactionLocked,
      subtitle: null,
      updatedAt: Date.now(),
    }
  }

  getRendererUrl(): string | null {
    return null
  }

  async serveWebglAsset(_routePath: string): Promise<Response> {
    return new Response('Live2D WebGL renderer offline', { status: 503 })
  }

  subscribeState(_listener: (frame: Live2dWebglPushFrame) => void): Disposable {
    return () => {}
  }

  async loadModel(_relativePath: string): Promise<{ readonly ok: boolean; readonly diagnostics: readonly string[]; readonly error?: string }> {
    return { ok: false, diagnostics: [], error: 'model-not-found' }
  }

  async reloadModel(): Promise<void> {}
  async listModels(): Promise<readonly string[]> {
    return []
  }
  async loadExtra(_asset: Live2dExtraAssetConfig): Promise<void> {}
  async setExpression(_name: string): Promise<void> {}
  async resetExpression(): Promise<void> {}
  async playMotion(_name: string, _options?: Live2dPlayMotionOptions): Promise<void> {}
  async applyEmotion(_emotionKey: string): Promise<void> {}
  async switchCostume(_expressionName: string): Promise<void> {}
  async showDisplay(_payload: { readonly text: string; readonly style?: string; readonly emotion?: string; readonly durationMs?: number }): Promise<void> {}
  async setLocked(_isLocked: boolean): Promise<void> {}
  async applyStage(_patch: Partial<Live2dStageConfig>): Promise<void> {}
  async applyTransform(_patch: Partial<Live2dTransformConfig>): Promise<void> {}
  sendLipSync(_mouthOpenY: number): void {}
}
```

> **配置与事件清理说明**：
> - `Live2dPluginConfig` 已移除全部 7 个废弃桌面窗口键（`window.*`）与 4 个无实际 WebGL 驱动的舞台物理死键（`windY`、`gravityX`、`gravityY`、`physicsSpeed`），交互锁定收敛为顶层 `interactionLocked`，并统一启用 `.strict()`；
> - 活跃领域事件严格收敛为 **3 个**（`live2d/executor-state`、`live2d/model-loaded`、`live2d/stage-changed`），`Live2dExecutorState` 收敛为 `'stopped' | 'online'`，历史无发射点的 `live2d/window-moved` 与 `live2d/executor-error` 已移除。

### 4.2 WebUI RPC 清单（10 个 `live2d/*` 方法）与子插件托管

独立子插件 `plugin-live2d:webui`（`inject: ['live2d', 'webui']`）在 `ctx.webui` 就绪或 L1 重载时自动注册公开渲染路由 `/public/plugin-live2d`、`studio.stage` Slot（`live2d-stage-control`，`kind: 'schema-widget'`）以及以下 **10 个** RPC（已移除废弃的 `live2d/applyWindow`）：

| RPC 方法 | 访问角色 | 入参 Schema（`.strict()`） | 出参 Schema | 说明 |
|---|---|---|---|---|
| `live2d/status` | `observer` | `z.object({}).strict().prefault({})` | `Live2dParametersSnapshot` | 读取当前模型状态、表情/动作、舞台、变换与 `interactionLocked` |
| `live2d/listModels` | `observer` | `z.object({}).strict().prefault({})` | `{ models: string[] }` | 扫描 `modelsDir` 下通过安全校验的 `.model3.json` 清单 |
| **`live2d/rendererUrl`** | **`owner`** | `z.object({}).strict().prefault({})` | `{ url: string \| null, backend, sdkAvailable, clientCount }` | 返回带访问令牌的 WebGL2 渲染页 URL（因含访问凭证已提升至 `owner`） |
| `live2d/loadModel` | `owner` | `{ path: string (min 1) }` | `{ ok, diagnostics, error? }` | 校验并加载指定 `.model3.json` 模型包 |
| `live2d/setExpression` | `owner` | `{ name: string \| null }` | `{ ok: true }` | 设置表情；传 `null` 恢复默认中性表情 |
| `live2d/playMotion` | `owner` | `{ name, group?, index? }` | `{ ok: true }` | 触发指定动作（支持 `group`/`index` 回退） |
| `live2d/applyEmotion` | `owner` | `{ emotionKey: string (min 1) }` | `{ ok: true }` | 按 `emotionMap` 应用语义情绪映射 |
| `live2d/applyStage` | `owner` | `Live2dStageConfig.partial().strict()` | `{ ok: true }` | 应用舞台局部补丁（`windX` / 背景 / `fpsOverlay`） |
| `live2d/applyTransform` | `owner` | `Live2dTransformConfig.partial().strict()` | `{ ok: true }` | 应用 2D 仿射变换补丁（`scale` / `offsetX` / `offsetY`） |
| `live2d/setLocked` | `owner` | `{ locked: boolean }` | `{ ok: true }` | 切换顶层 `interactionLocked` 交互锁 |

---

## 五、能力档位、重同步与验收场景

1. **权限档位矩阵（统一冒号能力位，对齐 `check:capabilities`）**：通过 `plugin-live2d:permissions` 子插件显式登记 4 个冒号能力位——AI 工具 `live2d.status`（`live2d:read`）与 `live2d.express`（`live2d:express`）默认归属 **`member`** 档位；聊天管理指令（`/表情`、`/动作`、`/换装` 绑定 `live2d:command.express`；`/切换模型` 绑定 `live2d:manage`）默认 **`admin`** 档位；含令牌的 `live2d/rendererUrl` 与全部写操作 RPC 均锁定 **`owner`** 档位；
2. **浏览器 / OBS 断线重连瞬时同步**：任意 WebGL2 舞台视口（`/public/plugin-live2d`、独立回环端或 OBS `/overlay/live2d`）建立 WS 连接后首帧立刻获得完整 `live2d.snapshot`（当前模型、表情、变换、舞台与字幕），无需手动重启即可无缝恢复；
3. **模型目录逃逸与 `fstat` TOCTOU 拦截**：构造包含 `../../etc/passwd`、`..%2f` 或符号链接指向 `modelsDir` 外的 `.model3.json`，`loadModel` 与静态资产端点均直接拒绝并记安全告警；
4. **跨平台真机浏览器验收（Playwright E2E-06）**：在真实无头 Chromium 中挂载模型并通过 OBS `/overlay/live2d` 验证 WebGL2 Canvas 渲染、85% 口型同步实时推送与字幕展示，零页面异常、零 C++ 图形依赖。
