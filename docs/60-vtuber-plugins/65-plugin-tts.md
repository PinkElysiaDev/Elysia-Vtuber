# 65 · 多通道语音合成插件（`@elysia-ai/plugin-tts`）

> **所属层**：L6 官方插件（TTS 语音合成）｜**npm 包**：`@elysia-ai/plugin-tts`（`plugins/plugin-tts/`）｜**暴露服务键**：`ctx.tts`

---

## 一、一句话职责与通俗类比

**一句话职责**：将各类主流及自托管语音合成服务（GPT-SoVITS、Fish Speech、CosyVoice、OpenAI Audio Speech、Azure、Edge-TTS 以及任意自定义 HTTP JSON/Form 模板通道）统一抽象为 `ctx.tts` 服务，配合**句级并行预合成队列**、**本地 LRU 音频缓存**、**严格密钥脱敏与防 SSRF 保护**，把合成后的音频平滑送入 `ctx.audio` 的 `voice` 总线（自动触发音乐闪避与 Live2D 口型同步）。

**通俗类比**：把它想象成**带预录流水线的多声线配音室**：
- 配音室里备着多张声卡预设（`tts__channels`）——平时用温柔声线（GPT-SoVITS），切换人设或活动时一键换成活力声线（Fish Speech）；
- AI 一口气说出 4 句话时，流水线一边播第 1 句，后台已经悄悄把第 2、3 句合成好放进缓存，**句间零冷场卡顿**；如果主播按了“闭嘴/打断”，队列瞬间清空并停掉正在播的那一句。

---

## 二、包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **npm 包与路径** | `@elysia-ai/plugin-tts`（`plugins/plugin-tts/`，L6） |
| **对外服务键** | `ctx.tts`（`TtsService`） |
| **强依赖（`inject`）** | `['audio', 'db'] as const` |
| **可选软探测** | `ctx.get('commands', true)`（`/朗读` **`admin`** 级管理指令）、`ctx.get('agent', true)`（注册 `tts.speak` **`member`** 级 AI 语音播报工具）、`ctx.get('webui', true)`（通道 CRUD、激活切换与试听 RPC） |
| **写入属主表（1 张）** | `tts__channels`（迁移 Scope：`plugin:tts`） |
| **安全铁律** | `tts__channels` 中**严禁落盘明文 API Key**——所有鉴权 Header/字段只保存 `${secret:tts.<id>}` 引用，且通道配置修改与试听必须限定 `owner` 权限。 |

---

## 三、核心机制：多通道模板、句级预合成流水线与安全边界

### 3.1 通道驱动类型与模板插值

`tts__channels.kind` 支持 4 种标准化驱动，涵盖 99% 本地与云端 TTS：

| `kind` | 说明 | 典型后端 |
|---|---|---|
| `openai-speech` | OpenAI `/v1/audio/speech` 标准 JSON 协议 | OpenAI TTS、One-API、Fish Audio OpenAI 兼容端点 |
| `gpt-sovits` | GPT-SoVITS v2/v3 HTTP 接口（支持参考音频/文本/情绪切换） | 本地或局域网自建 GPT-SoVITS |
| `http-template` | 声明式 HTTP 模板（`method`、`url`、`headers`、`bodyTemplate` 支持 `{{text}}`、`{{voice}}`、`{{speed}}`、`{{emotion}}` 占位符，以及 JSON 响应音频字段提取） | CosyVoice、VITS-Simple-API、Azure、任意自研 HTTP TTS |
| `edge-tts` | 内置微软 Edge 免费神经语音驱动（支持 DNS-Pinning SSRF 防护与时钟偏差 `Sec-MS-GEC` 自动重试，零配置开箱体验） | 开箱默认/降级兜底通道 |

### 3.2 句级流水线与文本预处理

```mermaid
flowchart LR
  IN["输入文本 / 流式文本块\n(支持优先级与可打断标记)"] --> CLEAN["文本净化\n剥离 Markdown/代码块/URL/颜文字\n按中英文标点切分为短句"]
  CLEAN --> CACHE{"命中磁盘 LRU 缓存?\nSHA-256(channelId+rev+voice+text)"}
  CACHE -->|"命中"| READY["直接产出本地音频文件路径"]
  CACHE -->|"未命中"| SYNTH["并发预合成池 (默认并发=2)\n按通道超时/重试策略请求合成\n落盘 data/cache/tts/"]
  SYNTH --> READY
  READY --> PLAYQ["严格按原句序送入\nctx.audio.play({ channel: 'voice' })"]
  PLAYQ -->|"audio/ended(voice)"| NEXT["无缝衔接下一句"]
```

- **在途去重与播放期缓存钉固（Pinning）**：相同缓存键的并发预合成请求自动复用同一在途 Promise（避免高并发重复请求上游计费）；句子落盘入队或播放期间自动通过 `TtsDiskCache.pin()` 钉固对应音频文件，禁止 LRU 淘汰正在排播的音频，播放结束或中止后立即解钉释放；
- **房间级/标签级打断（Barge-in）**：传入 `interrupt: true`（可选附带 `ownerTag` / 房间标识）时，支持精准中止指定房间/标签或全局的在途预合成 `AbortController`、清空等待队列并调用 `ctx.audio.stop('voice')`，避免多房间场景互相误掐语音；
- **单通道激活路由设计**：切换当前默认激活通道使用独立 RPC `tts/setActiveChannel`（传 `{ channelId: string | null }`，避免 REST 空路径段歧义），允许传入 `null` 临时静音停用全局 TTS。

### 3.3 严苛安全护栏（上游配置 CRUD）

1. **Owner-Only 上游写权限**：创建、更新、删除、切换通道的 WebUI RPC 严格声明 `access: 'owner'`；
2. **反掩码密钥外泄校验**：若通道编辑请求携带了原密钥引用 `${secret:...}` 但修改了 `endpoint` 的 `origin`（协议 + 主机 + 端口），网关强制要求重新输入密钥引用或显式确认，防止攻击者篡改 URL 把原 Bearer Token 骗发到第三方服务器；
3. **可选内网出站策略**：默认允许回环地址（`127.0.0.1` / `localhost`，方便本地 GPT-SoVITS / CosyVoice）与公网 HTTPS，禁止 `file://`、云厂商元数据地址 `169.254.169.254` 及链路本地网段。

---

## 四、核心 API 与配置 Schema

```ts
import { z } from 'zod'
import { Context, Service } from '@elysia-ai/kernel'

export const TtsChannelKind = {
  OPENAI_SPEECH: 'openai-speech',
  GPT_SOVITS: 'gpt-sovits',
  HTTP_TEMPLATE: 'http-template',
  EDGE_TTS: 'edge-tts',
} as const

export type TtsChannelKind = (typeof TtsChannelKind)[keyof typeof TtsChannelKind]

export const TtsPluginConfig = z.object({
  activeChannelId: z.string().nullable().default(null),
  cacheDir: z.string().default('data/cache/tts'),
  maxCacheMb: z.number().int().min(10).max(4096).default(512),
  prefetchConcurrency: z.number().int().min(1).max(4).default(2),
  maxTextLength: z.number().int().min(50).max(2000).default(400),
  maxQueueItems: z.number().int().min(1).max(100).default(20),
  requestTimeoutMs: z.number().int().min(1000).max(60_000).default(15_000),
})

export type TtsPluginConfig = z.infer<typeof TtsPluginConfig>

export interface TtsSpeakOptions {
  readonly text: string
  readonly channelId?: string
  readonly emotion?: string
  readonly speed?: number
  readonly interrupt?: boolean
  readonly priority?: number
  readonly signal?: AbortSignal
}

export interface TtsChannelRecord {
  readonly id: string
  readonly name: string
  readonly kind: TtsChannelKind
  readonly endpoint: string
  readonly format: 'mp3' | 'wav' | 'ogg'
  readonly enabled: boolean
  readonly configJson: string
  readonly revision: number
  readonly updatedAt: number
}

export interface TtsServiceApi {
  speak(options: TtsSpeakOptions): Promise<{ readonly utteranceId: string; readonly queuedSentences: number }>
  stopCurrent(): Promise<void>
  clearQueue(): Promise<void>
  listChannels(): Promise<readonly TtsChannelRecord[]>
  setActiveChannel(channelId: string | null): Promise<void>
  testChannel(channelId: string, sampleText?: string): Promise<{ readonly ok: boolean; readonly latencyMs: number; readonly error?: string }>
}

declare module '@elysia-ai/kernel' {
  interface Context {
    tts: TtsServiceApi
  }
  interface Events {
    'tts/utterance-started'(event: { readonly utteranceId: string; readonly text: string; readonly channelId: string }): void
    'tts/utterance-ended'(event: { readonly utteranceId: string; readonly reason: 'completed' | 'interrupted' | 'error' }): void
  }
}

export class TtsService extends Service implements TtsServiceApi {
  static readonly provide = 'tts' as const
  static readonly inject = ['audio', 'db'] as const
  static readonly Config = TtsPluginConfig

  #config: TtsPluginConfig

  constructor(ctx: Context, config: TtsPluginConfig) {
    super(ctx, TtsService.provide)
    this.#config = config
  }

  async [Service.init](): Promise<void> {
    this.ctx.logger('plugin-tts').info('tts plugin initialized (cache=%s)', this.#config.cacheDir)
  }

  async speak(_options: TtsSpeakOptions): Promise<{ readonly utteranceId: string; readonly queuedSentences: number }> {
    return { utteranceId: '', queuedSentences: 0 }
  }

  async stopCurrent(): Promise<void> {}
  async clearQueue(): Promise<void> {}
  async listChannels(): Promise<readonly TtsChannelRecord[]> {
    return []
  }
  async setActiveChannel(_channelId: string | null): Promise<void> {}
  async testChannel(_channelId: string, _sampleText?: string): Promise<{ readonly ok: boolean; readonly latencyMs: number; readonly error?: string }> {
    return { ok: false, latencyMs: 0, error: 'not-configured' }
  }
}
```

---

## 五、插件专属 Kysely 表结构（Migration Scope: `plugin:tts`）

```sql
CREATE TABLE IF NOT EXISTS tts__channels (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('openai-speech', 'gpt-sovits', 'http-template', 'edge-tts')),
  endpoint    TEXT NOT NULL DEFAULT '',
  format      TEXT NOT NULL DEFAULT 'wav' CHECK (format IN ('mp3', 'wav', 'ogg')),
  enabled     INTEGER NOT NULL DEFAULT 1,
  -- 仅存非敏感参数与 ${secret:...} 引用占位符，严禁明文密钥落库
  config_json TEXT NOT NULL DEFAULT '{}',
  revision    INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tts__channels_enabled
  ON tts__channels(enabled, updated_at DESC);
```

---

## 六、关键验收场景

1. **流式无卡顿朗读**：传入 3 句长回复，第 1 句开始播放的同时第 2 句完成预合成，句间停顿 `< 80ms`，且播放期间 `ctx.audio` 自动闪避背景音乐、`ctx.live2d` 嘴型同步自然开合；
2. **打断零残留**：播报第 1 句中途调用 `speak({ text: '紧急通知', interrupt: true })`，旧队列未播句子与在途 HTTP 请求立即 `Abort`，不会出现旧语音滞后串台；
3. **密钥零泄漏**：通道列表 RPC、导出配置与错误日志均经 Secret Redactor 扫描，不出现任何上游 API Key 明文。
