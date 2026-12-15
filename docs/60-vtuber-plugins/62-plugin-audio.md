# 62 · 双总线音频播放器插件（`@elysia-ai/plugin-audio`）

> **所属层**：L6 官方插件（原生音频能力）｜**npm 包**：`@elysia-ai/plugin-audio`（`plugins/plugin-audio/`）｜**暴露服务键**：`ctx.audio`｜**配套原生执行器**：`native/audio-executor/`（`elysia-audio-executor`）

---

## 一、一句话职责与通俗类比

**一句话职责**：将无窗口 C++20 原生双通道音频执行器（`elysia-audio-executor`，基于 `native/third_party/{miniaudio.h,stb_vorbis.c}` 跨平台后端、**Windows Media Foundation + macOS AudioToolbox 原生 AAC/M4S 解码**与可选 `ffmpegPath` 离线转码兜底）托管为 Elysia-AI 的标准 `ctx.audio` 服务，向上游提供**相互隔离的 `music`（音乐）与 `voice`（语音/TTS）双总线**、**语音播报自动闪避背景音乐（Auto-Ducking）**、**Node 侧 DNS-Pinning SSRF HTTP(S) 音频桥**，以及 **30Hz 实时 RMS/Peak 电平流**（直供 WebGL2 Live2D 口型同步与控制台频谱条）。

**通俗类比**：把它想象成**直播间里的专业双推子数字调音台**：
- 左推子（`music`）接点歌台，右推子（`voice`）接 TTS 语音；
- 停掉语音绝不会把正在放的歌切掉，切歌也绝不会打断 AI 说话；
- 只要右推子开始说话，调音台自动把左推子平滑压低到 30%（闪避），说完再平滑推回 100%；
- 同时调音台每秒 30 次把音量指针（RMS/Peak）送给 Live2D 模型张嘴闭嘴。

---

## 二、包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **npm 包与路径** | `@elysia-ai/plugin-audio`（`plugins/plugin-audio/`，L6） |
| **原生执行器路径** | `native/audio-executor/`（基于 `native/third_party/{miniaudio.h,stb_vorbis.c}` 提供跨平台音频输出后端与 WAV/PCM/MP3/FLAC/OGG Vorbis 解码，并通过 **Windows Media Foundation / macOS AudioToolbox 原生解码 B 站 DASH `.m4a`/`.m4s`/`.mp4`/`.aac`**，附 Windows UTF-8 应用清单与单调 `playbackId` 隔离；复用 `native/common/` 的 WS JSON-RPC 2.0、路径防逃逸与恒定时间鉴权；外网 `http(s)://` 拉流与可选 `ffmpegPath` CLI 转码由 Node 侧 `HttpAudioBridge` 完成） |
| **对外服务键** | `ctx.audio`（`AudioService`） |
| **强依赖（`inject`）** | `['config'] as const`（**零数据库依赖、零平台适配器依赖**，可被任意插件复用） |
| **可选软探测** | `ctx.get('webui', true)` + 监听 `internal/service`（`webui` 热重绑：注册 4 个 `audio/*` RPC 与 `audio.levels` 易失电平主题） |
| **数据库表** | **0 张表**（音频设备偏好、音量与闪避参数全部保存在 `elysia.config.json`） |

---

## 三、核心机制：执行器 IPC、双总线闪避与电平分发

### 3.1 执行器进程管理、HTTP(S) 音频桥与 WS JSON-RPC 2.0 协议

- **进程角色与目录白名单透传**：`elysia-audio-executor` 为无窗口后台进程，仅监听 `127.0.0.1:<port>`（默认 `19277`，托管模式支持 `--port 0` 动态端口并从子进程 stderr 解析实际监听端口）；插件启动执行器时通过可重复 `--allow-dir` 透传全部受控本地目录（默认包含 `data/cache/tts`、`data/cache/audio-http`、`data/jukebox`、`data/music`），并支持 `--null-audio` 无头静音后端用于无声卡 CI / 集成测试；
- **环境变量鉴权与端口防劫持**：握手请求头使用 `Authorization: Bearer <token>`（来自 `${secret:audio.executor_token}` 或运行期自动生成的一次性随机令牌）；托管模式通过子进程环境变量 **`ELYSIA_AUDIO_TOKEN`** 注入令牌（**绝不通过 `--token` CLI 参数暴露给同机进程列表**），并在启动前检测目标端口是否已被未知外部进程占用——若已被占用则直接拒绝，绝不向陌生监听器发送 Bearer 令牌；
- **Node 侧 DNS-Pinning SSRF HTTP(S) 音频桥与可选 `ffmpegPath` 兜底（`HttpAudioBridge`）**：原生执行器不直接发起外网 HTTP 请求；当 `ctx.audio.play()` 收到 `http(s)://` 音频 URL 时，Node 侧插件先经 `@elysia-ai/kernel` `fetchWithPinnedSsrfGuard` 完成公网 DNS 固定解析、私网/云元数据拦截、逐跳重定向复检、跨域敏感头剥离与 64 MiB 响应上限校验，按格式/魔数原子落盘至受控 `data/cache/audio-http/` 目录后转为白名单 `file://` URL 交由原生执行器解码播放；Windows 与 macOS 原生支持 `.m4a`/`.m4s`/`.mp4`/`.aac`（握手 `features` 报告 `'aac-m4a'`），在 Linux 无原生 AAC 解码器或遇到 `.opus` 时，如配置了受控 `ffmpegPath` 则在 Node 侧离线转码为受控 WAV 再投喂执行器；`audio/ended` 携带单调 `playbackId` 并回译原始 URL，播放结束/停止/断连时自动清理临时文件；`file://` 与 `audioBase64` 直通兼容；
- **启动与附着双模式**：
  - `managed`（默认）：校验端口未被外部进程占用后 `spawn` 本地二进制并每 300ms 探活（15s 超时）；进程崩溃时按指数退避（5s → 10s → … → 60s）拉起；
  - `attach`：连接用户手动启动的外部执行器，仅重连不拉起进程；
- **握手与诚实驱动回报**：建立连接后首包必调 `system.hello` 校验 `protocolVersion === 1` 与 `role === 'audio-executor'`，并如实读取 `driver`、`isFallbackNull`（如无声卡退化到 `--null-audio`）与 `features`（含 `'aac-m4a'` 等）；运行期每 30s 调 `system.ping`，连续失败 2 次判定断连并触发重连。

### 3.2 执行器 RPC 方法与通知契约

| 方向 | Method | 核心参数 / 载荷 | 说明 |
|---|---|---|---|
| **请求 → 执行器** | `player.play` | `{ channel: 'music' \| 'voice', url?, audioBase64?, format?, title?, volume?, device?, headers?, positionMs? }` | 在指定总线播放并返回单调 `playbackId`；原生执行器接受受控白名单 `file://` 与 `audioBase64`（MP3/FLAC/OGG Vorbis/WAV/PCM 及 Win/macOS 原生 M4A/M4S/MP4/AAC），外网 `http(s)://` 与 Linux/`.opus` 可选转码由 Node 侧 `HttpAudioBridge` 处理；**仅接受规范总线名 `'music' \| 'voice'`**（历史 `'tts'` 别名已彻底移除，非法通道名直接抛出 `RUNTIME_AUDIO_INVALID_CHANNEL`） |
| **请求 → 执行器** | `player.stop` / `pause` / `resume` | `{ channel }` | 仅影响单条总线，互不干扰 |
| **请求 → 执行器** | `player.seek` | `{ channel, positionMs }` | 原地进度跳转 |
| **请求 → 执行器** | `player.volume` | `{ channel, volume }` | 0–100 音量控制（支持闪避目标音量平滑插值） |
| **请求 → 执行器** | `player.status` / `player.devices` | 无 | 读取双总线状态（含 `positionMs` / `durationMs` / `driver` / `isFallbackNull`）与本机 WASAPI / CoreAudio / PulseAudio 设备列表 |
| **通知 ← 执行器** | `player.ended` | `{ channel, url, playbackId?, reason: 'completed' \| 'stopped' \| 'error', error? }` | 单段播放结束（按 `playbackId` 严格屏蔽过时旧曲目通知），驱动点歌台切下一首或 TTS 播下一句 |
| **通知 ← 执行器** | `player.levels` | `{ music: { rms, peak }, voice: { rms, peak } }` | 约 **30Hz** 实时电平（`0..1`），进程内经 `subscribeLevels` 纯内存扇出；向 WebUI 推送时统一使用 `ctx.webui.broadcastVolatile('audio.levels', frame)`（不分配 `seq`、不进 `EventSeqRingBuffer`、客户端背压自动 Drop-Oldest） |
| **通知 ← 执行器** | `player.progress` | `{ channel, positionMs, durationMs? }` | 约 **1Hz** 进度更新，供控制台进度条与歌词同步 |

### 3.3 自动语音闪避（Auto-Ducking）状态机

```mermaid
stateDiagram-v2
  [*] --> Normal: music = userMusicVolume
  Normal --> Ducked: voice 总线开始播放\n(平滑降至 userMusicVolume * duckRatio)
  Ducked --> Ducked: voice 队列连续播放下一句\n(保持压低，取消恢复计时器)
  Ducked --> Normal: voice 结束且静音超过 releaseDelayMs (默认 350ms)\n(平滑恢复至 userMusicVolume)
```

- 在闪避期间若用户在控制台手动调整音乐主音量，`ctx.audio` 记录新的 `userMusicVolume` 并按当前 `duckRatio` 等比调整实际输出音量，避免闪避结束后跳回旧音量；
- **防早到 `player.ended` 闪避竞态**：每条总线维护单调递增 `playGeneration`，在发出 `player.play` RPC 前即先置位活跃态并触发 `onVoiceStart()`，若 RPC 失败且世代未被新播报覆盖则回滚 `onVoiceEnd()`；收到 `player.ended` 时严格核对当前活跃总线与 URL，屏蔽过期通知，避免闪避永久卡在 30%。

---

## 四、核心 API 与配置 Schema

```ts
import { z } from 'zod'
import { Context, Service, type Disposable } from '@elysia-ai/kernel'

export const AudioChannel = {
  MUSIC: 'music',
  VOICE: 'voice',
} as const

export type AudioChannel = (typeof AudioChannel)[keyof typeof AudioChannel]

export const AudioDuckingConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    ratio: z.number().min(0.05).max(1).default(0.3),
    releaseDelayMs: z.number().int().min(0).max(3000).default(350),
  })
  .strict()

export const AudioPluginConfig = z
  .object({
    mode: z.enum(['managed', 'attach']).default('managed'),
    executablePath: z.string().default(''),
    port: z.union([z.literal(0), z.number().int().min(1024).max(65535)]).default(19277),
    token: z.string().optional().meta({ secret: true }),
    deviceId: z.string().default(''),
    musicVolume: z.number().int().min(0).max(100).default(70),
    voiceVolume: z.number().int().min(0).max(100).default(100),
    ducking: AudioDuckingConfigSchema.prefault({}),
    allowedFileRoots: z
      .array(z.string().min(1))
      .default(['data/cache/tts', 'data/cache/audio-http', 'data/jukebox', 'data/music']),
    /** 可选本地 ffmpeg 可执行文件路径：用于在 Linux 缺原生 AAC 解码器或播放 .opus 时离线转码为受控 WAV */
    ffmpegPath: z.string().default(''),
  })
  .strict()
  .superRefine((value, refinementCtx) => {
    if (value.mode === 'managed' && value.executablePath.trim().length === 0) {
      refinementCtx.addIssue({
        code: 'custom',
        path: ['executablePath'],
        message: 'Managed audio mode requires a non-empty executablePath',
      })
    }
    if (value.mode === 'attach' && value.port === 0) {
      refinementCtx.addIssue({
        code: 'custom',
        path: ['port'],
        message: 'Attach audio mode requires a concrete port greater than 0',
      })
    }
  })

export type AudioPluginConfig = z.infer<typeof AudioPluginConfig>

export interface AudioPlayRequest {
  readonly channel: AudioChannel
  readonly url?: string
  readonly audioBase64?: string
  readonly format?: 'mp3' | 'wav' | 'ogg' | 'flac' | 'pcm' | 'm4a' | 'm4s' | 'mp4' | 'aac' | 'opus'
  readonly title?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly positionMs?: number
}

export interface AudioChannelState {
  readonly channel: AudioChannel
  readonly playing: boolean
  readonly paused: boolean
  readonly title: string
  readonly url: string
  readonly volume: number
  readonly positionMs: number
  readonly durationMs: number
}

export interface AudioLevelsFrame {
  readonly music: { readonly rms: number; readonly peak: number }
  readonly voice: { readonly rms: number; readonly peak: number }
  readonly ts: number
}

export interface AudioEndedEvent {
  readonly channel: AudioChannel
  readonly url: string
  readonly reason: 'completed' | 'stopped' | 'error'
  readonly playbackId?: number
  readonly error?: string
}

export interface AudioDeviceInfo {
  readonly id: string
  readonly name: string
  readonly isDefault: boolean
}

export interface AudioServiceApi {
  readonly connected: boolean
  play(req: AudioPlayRequest): Promise<void>
  stop(channel: AudioChannel): Promise<void>
  pause(channel: AudioChannel): Promise<void>
  resume(channel: AudioChannel): Promise<void>
  seek(channel: AudioChannel, positionMs: number): Promise<void>
  setVolume(channel: AudioChannel, volume: number): Promise<void>
  setDevice(deviceId: string): Promise<void>
  listDevices(): Promise<readonly AudioDeviceInfo[]>
  getState(): Readonly<Record<AudioChannel, AudioChannelState>>
  /** 订阅 30Hz 实时电平（纯内存直推，自动绑定调用方清理） */
  subscribeLevels(listener: (frame: AudioLevelsFrame) => void): Disposable
}

declare module '@elysia-ai/kernel' {
  interface Context {
    audio: AudioServiceApi
  }
  interface Events {
    'audio/ended'(event: AudioEndedEvent): void
    'audio/progress'(event: { readonly channel: AudioChannel; readonly positionMs: number; readonly durationMs: number }): void
    'audio/executor-state'(event: { readonly state: 'stopped' | 'starting' | 'online' | 'reconnecting' | 'error'; readonly message?: string }): void
  }
}

export class AudioService extends Service implements AudioServiceApi {
  static readonly provide = 'audio' as const
  static readonly inject = ['config'] as const
  static readonly Config = AudioPluginConfig

  private readonly config: AudioPluginConfig
  private isConnected = false

  constructor(ctx: Context, config: AudioPluginConfig) {
    super(ctx, AudioService.provide)
    this.config = config
  }

  get connected(): boolean {
    return this.isConnected
  }

  async [Service.init](): Promise<void> {
    this.ctx.logger('plugin-audio').info('audio plugin ready on port %d', this.config.port)
  }

  async play(_req: AudioPlayRequest): Promise<void> {}
  async stop(_channel: AudioChannel): Promise<void> {}
  async pause(_channel: AudioChannel): Promise<void> {}
  async resume(_channel: AudioChannel): Promise<void> {}
  async seek(_channel: AudioChannel, _positionMs: number): Promise<void> {}
  async setVolume(_channel: AudioChannel, _volume: number): Promise<void> {}
  async setDevice(_deviceId: string): Promise<void> {}
  async listDevices(): Promise<readonly AudioDeviceInfo[]> {
    return []
  }

  getState(): Readonly<Record<AudioChannel, AudioChannelState>> {
    return {
      music: { channel: 'music', playing: false, paused: false, title: '', url: '', volume: this.config.musicVolume, positionMs: 0, durationMs: 0 },
      voice: { channel: 'voice', playing: false, paused: false, title: '', url: '', volume: this.config.voiceVolume, positionMs: 0, durationMs: 0 },
    }
  }

  subscribeLevels(_listener: (frame: AudioLevelsFrame) => void): Disposable {
    return () => {}
  }
}
```

### 4.2 WebUI RPC 与 `webui` 热重绑契约

`AudioService` 通过 `ctx.get('webui', true)` 软探测控制平面并监听精确事件 `internal/service`（`serviceName === 'webui'`）：当 `ctx.webui` 晚启动或发生 L1 重载时自动释放旧注册句柄并重新绑定全部 4 个 `audio/*` RPC（全部接口均严格校验规范总线 `'music' | 'voice'`，不接受 `'tts'` 别名）：

| RPC 方法 | 访问角色 | 入参 Schema（`.strict()`） | 出参 Schema | 说明 |
|---|---|---|---|---|
| `audio/getState` | `observer` | `z.object({}).strict().prefault({})` | `{ music: AudioChannelState, voice: AudioChannelState }` | 读取当前双总线播放状态快照 |
| `audio/listDevices` | `observer` | `z.object({}).strict().prefault({})` | `{ items: AudioDeviceInfo[] }`（`.strict()`） | 查询本机硬件音频输出设备列表 |
| `audio/setVolume` | `owner` | `{ channel: 'music' \| 'voice', volume: 0..100 }` | `{ ok: true }`（`.strict()`） | 调整指定总线音量（闪避期间等比换算输出） |
| `audio/setDevice` | `owner` | `{ deviceId: string }` | `{ ok: true }`（`.strict()`） | 切换音频输出设备（`""` 恢复系统默认） |

---

## 五、生命周期、容错与安全边界

1. **进程隔离与优雅关机**：插件卸载或进程退出时，`ctx.effect` 先向执行器发送 `system.shutdown`（最多等待 2s），超时则强杀子进程并清空所有在途 RPC Promise；
2. **断线防卡死与重同步**：执行器进入 `error` / `reconnecting` / `stopped` 时，插件先捕获全部处于播放态的总线并递增 `playGeneration`，重置双总线状态、复位闪避并清理临时 HTTP 音频文件，随后派发 `audio/executor-state` 并**对每条被打断的活跃总线主动派发 `audio/ended({ channel, url, reason: 'error' })`**，彻底解除上游 `plugin-tts` / `plugin-jukebox` 等待挂起；
3. **路径与 URL 双重防护**：`file://` 路径经 `realpath` 校验必须严格落在 `allowedFileRoots` 白名单内并由执行器侧 `--allow-dir` 二次兜底；`http(s)://` 由 Node 侧 `HttpAudioBridge` 经 `@elysia-ai/kernel` `fetchWithPinnedSsrfGuard` 阻断私网/回环/云元数据与 DNS Rebinding，原生侧零外网直连面；
4. **30Hz 高频帧隔离**：电平流在进程内通过 `subscribeLevels` 纯内存扇出（直供 `plugin-live2d` 驱动口型同步）；向 WebUI 控制台推送实时频谱时，强制使用 441-control-plane-and-rpc.md (`Elysia-AI/docs/40-modules/webui/441-control-plane-and-rpc.md`) 提供的易失高频通道 **`ctx.webui.broadcastVolatile('audio.levels', frame)`**——不分配全局单调 `seq`、不写入 `EventSeqRingBuffer`、在慢消费端出现背压时自动 Drop-Oldest，绝不冲刷 `config.patch` / `agent.stream` / `approval.update` 等可靠控制面增量事件。

---

## 六、关键验收场景

1. **双总线互不干扰**：音乐播放中触发语音播报，音乐平滑闪避至 30%，语音完毕 350ms 后平滑恢复 100%；期间调用 `stop('voice')` 不中断音乐；
2. **执行器崩溃自愈**：强杀 `elysia-audio-executor` 进程后 5 秒内自动拉起并重连成功，不导致主进程崩溃或事件监听泄漏；
3. **跨平台构建与解码基线**：Windows（WASAPI + Media Foundation AAC/M4S + UTF-8 manifest）、macOS（CoreAudio + AudioToolbox AAC/M4S）、Linux（PulseAudio/ALSA + 可选 `ffmpegPath` 兜底）共享同一套 `miniaudio.h` + `stb_vorbis.c` 后端与 JSON-RPC 契约，并可通过 `--null-audio` 在无声卡 CI 环境完成完整联调。
