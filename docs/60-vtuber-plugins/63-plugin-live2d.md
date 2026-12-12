# 63 · 跨平台 WebGL2 Live2D 模型渲染与互动插件（`@elysia-ai/plugin-live2d`）

> **所属层**：L6 官方插件（跨平台虚拟形象）｜**npm 包**：`@elysia-ai/plugin-live2d`（`plugins/plugin-live2d/`）｜**暴露服务键**：`ctx.live2d`｜**渲染架构**：纯跨平台 WebGL2（零 C++ 原生图形执行器，支持浏览器与 OBS `/overlay/live2d`）

---

## 一、一句话职责与通俗类比

**一句话职责**：彻底退役早期仅覆盖 Win32 的 C++ 渲染壳，由内置 **`Live2dWebglHub`** 提供**全平台（Windows / macOS / Linux）一致的 WebGL2 Live2D 渲染宿主**——支持挂载至控制平面公开端点 `/public/plugin-live2d`、无 WebUI 时的独立本地回环 HTTP/WS 回退服务，以及无缝接入 `plugin-live-studio` 的 OBS Browser Source 视图 **`/overlay/live2d`**；同时负责不可信第三方 `.model3.json` 模型包的 **`fstat` 同句柄防逃逸校验**、表情/动作/换装控制、舞台物理与缩放参数、**30Hz 音频驱动口型同步（Lip-Sync）**，并按需向 `ctx.commands`（`admin`）与 `ctx.agent`（`live2d:read` / `live2d:express` 默认 `member`）暴露标准互动能力。

**通俗类比**：把它想象成**自带跨平台 WebGL 舞台幕布的“人偶操纵师”**：
- **WebGL2 舞台幕布（浏览器 / OBS Browser Source）** 负责把模型、透明背景、实时口型与轻量字幕直接画在 OBS 或任意平台浏览器里，**零 C++ 编译、零平台显卡 API 碎片化**；
- **`@elysia-ai/plugin-live2d`（`ctx.live2d`）** 则是后台提线师——先用严格的文件句柄安检筛查新导入的模型包防止软链接越界，再监听 `ctx.audio` 的 30Hz 语音电平平滑驱动口型开合，收到 AI 大脑发来的情绪/表情/动作指令时实时推送给全部已连接的舞台视口。

---

## 二、包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **npm 包与路径** | `@elysia-ai/plugin-live2d`（`plugins/plugin-live2d/`，L6） |
| **渲染与托管载体** | 零 C++ 图形执行器；内置 `Live2dWebglHub`（`src/webgl-hub.ts`、`src/webgl-renderer-assets.ts`），优先经 `ctx.webui.registerPublicApp('/public/plugin-live2d', ...)` 挂载，未装 WebUI 时可选启动独立 `127.0.0.1:<port>` 回环服务，同时向 `plugin-live-studio` 暴露 `serveWebglAsset(routePath)` 接缝供 OBS `/overlay/live2d` 令牌受控复用 |
| **可选 Cubism WebGL SDK** | 用户可按需将官方 `live2dcubismcore.min.js` 放入本地 `sdkDir`（默认 `data/live2d_sdk/`）；**仓库严禁提交任何专有 Cubism SDK 源码或二进制** |
| **对外服务键** | `ctx.live2d`（`Live2dService`） |
| **强依赖（`inject`）** | `['config'] as const`（独立可用，不绑死 B 站、数据库或 LLM） |
| **可选软探测（子插件隔离）** | `audio`（订阅 30Hz `voice` 电平驱动口型同步）、`commands`（注册 `/表情`、`/动作`、`/换装` 等 **`admin`** 级管理指令）、`agent`（注册 `live2d.status` [`live2d:read`, `member`] 与 `live2d.express` [`live2d:express`, `member`] 工具）、`webui`（挂载 `/public/plugin-live2d` 与控制面 RPC） |
| **数据库表** | **0 张表**（模型目录、当前模型路径、表情映射 `emotionMap`、舞台与视口参数统一存于 `elysia.config.json`） |

---

## 三、核心机制：WebGL2 舞台协议、`fstat` 防逃逸校验与诚实渲染能力

### 3.1 `Live2dWebglHub` 公开端点与实时推流契约

`Live2dWebglHub` 统一托管前端 WebGL2 渲染页、受控静态模型/背景/SDK 资产以及实时状态推送通道（严格执行编码路径穿越拦截 `..` / `..%2f` / `..%5c`、恒定时间只读令牌校验及只读上下文隔离）：

| 端点 / 通道 | 作用与安全边界 |
|---|---|
| `GET /public/plugin-live2d/` | WebGL2 Live2D 舞台渲染页（透明背景，支持 `?embed=1` 嵌入模式与 OBS Browser Source 捕获；CSP 明确放行 `script-src 'self' 'wasm-unsafe-eval'` 供可选 Cubism WASM 运行） |
| `GET /public/plugin-live2d/renderer.js` | 同源无内联 WebGL2 渲染脚本（缓冲早期 `lipSync` / `display` 帧直至场景就绪） |
| `GET /public/plugin-live2d/assets/*` | 经白名单与 `realpath` / `fstat` 严格限域的当前模型贴图、`.model3.json`、`.moc3` 与舞台背景图只读流式分发 |
| `GET /public/plugin-live2d/sdk/live2dcubismcore.min.js` | 仅当本地 `sdkDir/live2dcubismcore.min.js` 存在时提供只读访问，缺失时返回 `404` 并由客户端自动运行 `webgl-preview` |
| `WS /public/plugin-live2d/ws` | 实时状态双向推流（首帧下发完整快照 `live2d.snapshot`，增量推送 `live2d.expression`、`live2d.motion`、`live2d.lipSync`、`live2d.stage`、`live2d.transform`、`live2d.display`）；客户端通过 `client.telemetry` 实时回传真实后端模式（含 SDK 损坏时的双向降级）、帧率与受 `window.locked` 控制的交互变换并经防回声守卫写回 L0 配置 |
| `ctx.live2d.serveWebglAsset(routePath)` | 面向 `plugin-live-studio` 的内部资产复用接缝，使 OBS `/overlay/live2d` 能在自身只读令牌与 `allowedViews` 门禁之后安全复用同一套 WebGL2 脚本与受控模型/SDK 文件 |

### 3.2 不可信第三方模型资源安全校验（`fstat` 同句柄防 TOCTOU）

第三方 Live2D 模型包往往存在路径穿越、符号链接替换（TOCTOU）或恶意巨型纹理，`src/model-validator.ts` 实施纵深校验：

1. **同句柄 `fstat` 限域防逃逸**：所有模型主路径必须位于 `modelsDir`（默认 `data/models/`）内；`model3.json` 内所有引用文件拒绝 `..`、编码穿越段及 UNC/盘符绝对路径；校验期间先以只读文件描述符打开目标文件并结合 `realpath` 与 `handle.stat()`（`fstat`）在同一打开句柄上核验文件类型（拒绝目录/管道/设备）与字节大小，防止校验后、读取前的符号链接替换竞态；
2. **硬资源上限**：`model3.json <= 1 MiB`、`.moc3 <= 128 MiB`、纹理数量 `<= 16`、单张纹理 `<= 64 MiB` 且单边 `<= 8192px`、总像素 `<= 6400 万`、动作 `<= 256`、表情 `<= 128`、目录扫描深度 `<= 16`；
3. **两级错误分级**：
   - **致命错误**（清单/`.moc3`/主纹理损坏、越界或超限）：拒绝加载并返回结构化错误；
   - **可容忍诊断**（个别动作/表情/HitArea 缺失）：允许模型正常渲染，并在 `diagnostics[]` 中回报给 WebUI 展示修复提示。

### 3.3 诚实 WebGL2 渲染能力矩阵（`Live2dRenderBackend`）

`ctx.live2d.getStatus()` 坚持**诚实能力声明**——依据用户是否在 `sdkDir` 放置了 `live2dcubismcore.min.js` 如实返回 `backend` 与 `features[]`，绝不虚标未安装的 Cubism 骨骼变形管线：

| 渲染模式（`Live2dRenderBackend`） | 触发条件 | 实际渲染与交互行为 | `getStatus()` 能力回报 |
|---|---|---|---|
| **`webgl-cubism`** | 用户本地 `sdkDir/live2dcubismcore.min.js` 存在且可读，且浏览器成功初始化 Cubism Core WASM | 加载官方 Cubism WebGL2 WASM 核心，执行 `.moc3` 骨骼/网格渲染、`canvasinfo` 归一化投影、`.motion3.json` 曲线动作回放、Stencil 遮罩裁剪、加/乘混合模式、表情混合、30Hz 口型 `ParamMouthOpenY` 与透明背景字幕叠加；若浏览器初始化失败则经 `client.telemetry` 自动双向降级回 `webgl-preview` | `backend: "webgl-cubism"`，`features: ["webgl2", "lip-sync", "subtitle", "stage", "transform", "motion3", "stencil-mask", "cubism-core-js"]` |
| **`webgl-preview`** | 未安装专有 Cubism Core JS（开箱默认）或客户端遥测上报 SDK 降级 | 使用内置 WebGL2 渲染器呈现校验后的模型主贴图、舞台背景/缩放变换、30Hz 实时口型开合指示仪与同步字幕叠加，全部控制面 RPC / 表情状态机 / OBS `/overlay/live2d` 均 100% 正常工作 | `backend: "webgl-preview"`，`features: ["webgl2", "lip-sync", "subtitle", "stage", "transform", "texture-preview"]` |

---

## 四、核心 API、配置 Schema 与 Agent 工具注册

```ts
import { z } from 'zod'
import { Context, Service, definePlugin } from '@elysia-ai/kernel'

export const Live2dRenderBackend = {
  WEBGL_CUBISM: 'webgl-cubism',
  WEBGL_PREVIEW: 'webgl-preview',
} as const

export type Live2dRenderBackend = (typeof Live2dRenderBackend)[keyof typeof Live2dRenderBackend]

export const Live2dStageConfig = z.object({
  windX: z.number().finite().default(0),
  windY: z.number().finite().default(0),
  gravityX: z.number().finite().default(0),
  gravityY: z.number().finite().default(-1),
  physicsSpeed: z.number().finite().min(0.1).max(3).default(1),
  bgMode: z.enum(['transparent', 'color', 'image']).default('transparent'),
  bgColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#000000'),
  bgAlpha: z.number().finite().min(0).max(1).default(0),
  bgImage: z.string().default(''),
  fpsOverlay: z.boolean().default(false),
})

export const Live2dPluginConfig = z.object({
  host: z.string().default('127.0.0.1'),
  port: z.union([z.literal(0), z.number().int().min(1024).max(65535)]).default(19276),
  standaloneEnabled: z.boolean().default(true),
  token: z.string().optional().meta({ secret: true }),
  modelsDir: z.string().default('data/models'),
  stageBackgroundDir: z.string().default('data/live2d_bg'),
  sdkDir: z.string().default('data/live2d_sdk'),
  activeModelPath: z.string().default(''),
  lipSyncEnabled: z.boolean().default(true),
  lipSyncGain: z.number().finite().min(0.2).max(4).default(1.8),
  /** 语义情绪 → 模型表情/动作映射表（供 Agent 与即时规则复用） */
  emotionMap: z.record(
    z.string(),
    z.object({
      expression: z.string().optional(),
      motion: z.string().optional(),
    }),
  ).prefault({}),
  stage: Live2dStageConfig.prefault({}),
  window: z
    .object({
      width: z.number().int().min(200).max(3840).default(720),
      height: z.number().int().min(200).max(2160).default(960),
      transparent: z.boolean().default(true),
      /** @deprecated 早期桌面窗口遗留兼容字段，WebGL2 模式下无操作 */
      alwaysOnTop: z.boolean().default(true),
      /** @deprecated 早期桌面窗口遗留兼容字段，WebGL2 模式下无操作 */
      clickThrough: z.boolean().default(false),
      /** 控制浏览器 WebGL 舞台拖拽与滚轮缩放锁定开关 */
      locked: z.boolean().default(false),
    })
    .prefault({}),
})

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

export interface Live2dServiceApi {
  readonly connected: boolean
  getStatus(): Live2dModelSnapshot
  loadModel(relativePath: string): Promise<{ readonly ok: boolean; readonly diagnostics: readonly string[]; readonly error?: string }>
  reloadModel(): Promise<void>
  setExpression(name: string): Promise<void>
  resetExpression(): Promise<void>
  playMotion(name: string): Promise<void>
  applyEmotion(emotionKey: string): Promise<void>
  switchCostume(expressionName: string): Promise<void>
  showDisplay(payload: { readonly text: string; readonly style?: string; readonly emotion?: string; readonly durationMs?: number }): Promise<void>
  setLocked(locked: boolean): Promise<void>
  applyStage(patch: Partial<z.infer<typeof Live2dStageConfig>>): Promise<void>
  /** 供 OBS /overlay/live2d 令牌受控复用的只读 WebGL 静态资源与模型/SDK 资产读取接缝 */
  serveWebglAsset?(routePath: string): Promise<Response | null>
}

declare module '@elysia-ai/kernel' {
  interface Context {
    live2d: Live2dServiceApi
  }
}

/** 可选子插件：仅当 ctx.agent 上线时自动挂载 Live2D 表达工具（live2d:read / live2d:express 默认 member 档位） */
const Live2dAgentToolsAddon = definePlugin({
  name: 'plugin-live2d:agent-tools',
  inject: ['live2d', 'agent'] as const,
  apply(ctx: Context) {
    ctx.agent.registerTool({
      name: 'live2d.express',
      description: '控制虚拟主播 Live2D 形象的表情或播放指定动作',
      inputSchema: z.object({
        emotion: z.string().optional(),
        expression: z.string().optional(),
        motion: z.string().optional(),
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

  #config: Live2dPluginConfig
  #connected = true

  constructor(ctx: Context, config: Live2dPluginConfig) {
    super(ctx, Live2dService.provide)
    this.#config = config
  }

  get connected(): boolean {
    return this.#connected
  }

  async [Service.init](): Promise<void> {
    this.ctx.plugin(Live2dAgentToolsAddon)
    // 可选挂接 audio 口型同步子插件：audio 上线自动订阅，audio 卸载自动清理
    const audio = this.ctx.get('audio', true)
    if (audio && this.#config.lipSyncEnabled) {
      this.ctx.effect(() => audio.subscribeLevels(() => {}), 'live2d:lip-sync')
    }
  }

  getStatus(): Live2dModelSnapshot {
    return {
      loaded: false,
      backend: Live2dRenderBackend.WEBGL_PREVIEW,
      path: this.#config.activeModelPath,
      expressions: [],
      motions: [],
      currentExpression: null,
      fps: 0,
      features: ['webgl2', 'lip-sync', 'subtitle', 'stage', 'transform', 'texture-preview'],
      diagnostics: [],
    }
  }

  async loadModel(_relativePath: string): Promise<{ readonly ok: boolean; readonly diagnostics: readonly string[]; readonly error?: string }> {
    return { ok: false, diagnostics: [], error: 'model-not-found' }
  }

  async reloadModel(): Promise<void> {}
  async setExpression(_name: string): Promise<void> {}
  async resetExpression(): Promise<void> {}
  async playMotion(_name: string): Promise<void> {}
  async applyEmotion(_emotionKey: string): Promise<void> {}
  async switchCostume(_expressionName: string): Promise<void> {}
  async showDisplay(_payload: { readonly text: string; readonly style?: string; readonly emotion?: string; readonly durationMs?: number }): Promise<void> {}
  async setLocked(_locked: boolean): Promise<void> {}
  async applyStage(_patch: Partial<z.infer<typeof Live2dStageConfig>>): Promise<void> {}
}
```

---

## 五、能力档位、重同步与验收场景

1. **权限档位矩阵（对齐 `check:capabilities`）**：AI 工具 `live2d.status`（`live2d:read`）与 `live2d.express`（`live2d:express`）默认归属 **`member`** 档位，允许普通对话与直播认知安全驱动形象表达；聊天管理指令（`/表情`、`/动作`、`/换装`）与模型加载/舞台写操作 RPC 均锁定 **`admin` / `owner`** 档位；
2. **浏览器 / OBS 断线重连瞬时同步**：任意 WebGL2 舞台视口（`/public/plugin-live2d`、独立回环端或 OBS `/overlay/live2d`）建立 WS 连接后首帧立刻获得完整 `live2d.snapshot`（当前模型、表情、变换、舞台与字幕），无需手动重启即可无缝恢复；
3. **模型目录逃逸与 `fstat` TOCTOU 拦截**：构造包含 `../../etc/passwd`、`..%2f` 或符号链接指向 `modelsDir` 外的 `.model3.json`，`loadModel` 与静态资产端点均直接拒绝并记安全告警；
4. **跨平台真机浏览器验收（Playwright E2E-06）**：在真实无头 Chromium 中挂载模型并通过 OBS `/overlay/live2d` 验证 WebGL2 Canvas 渲染、85% 口型同步实时推送与字幕展示，零页面异常、零 C++ 图形依赖。
