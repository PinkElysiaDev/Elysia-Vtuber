# 64 · 多音源点歌台插件（`@elysia-ai/plugin-jukebox`）

> **所属层**：L6 官方插件（直播/群聊互动点歌）｜**npm 包**：`@elysia-ai/plugin-jukebox`（`plugins/plugin-jukebox/`）｜**暴露服务键**：`ctx.jukebox`

---

## 一、一句话职责与通俗类比

**一句话职责**：基于 `ctx.audio` 的 `music` 总线与 `ctx.commands`（`exposeAsTool: true`），提供一套**平台无关、B 站直播优先**的多音源点歌台——覆盖网易云/QQ 音乐/B 站音频/酷狗/酷我/本地曲库 6 类音源、观众限额与冷却、舰长/SC 付费插队、双重黑名单拦截、空闲歌单轮播、Now-Playing 文件原子导出，以及可跨重启恢复的 Kysely 持久队列与播放历史。

**通俗类比**：把它想象成**自带安检员和备用 DJ 的智能 KTV 点歌机**：
- 观众发一条弹幕“点歌 稻香”（或 QQ 群粉丝发 `/点歌 稻香`），点歌机先用安检表拦掉违禁歌名，找到音源后再按真实歌曲 ID 二次安检防绕过；
- 有人的时候按先来后到 + 舰长/SC 优先插队排播；没人点歌时自动切到备用 DJ（空闲歌单）循环垫场，绝不冷场；
- 每换一首歌，立刻把歌名与点歌人写进 `data/now-playing.txt` 给 OBS 字幕源读取，并把完整记录存进 Kysely 账本。

---

## 二、包归属、服务键与依赖边界

| 维度 | 规范定义 |
|---|---|
| **npm 包与路径** | `@elysia-ai/plugin-jukebox`（`plugins/plugin-jukebox/`，L6） |
| **对外服务键** | `ctx.jukebox`（`JukeboxService`） |
| **强依赖（`inject`）** | `['audio', 'commands', 'permissions', 'identity', 'db'] as const` |
| **可选软探测** | `ctx.get('bililive', true)`（监听 SC/礼物自动插队并关联 `live_session_id`）、`ctx.get('runtime', true)`（无前缀 B 站弹幕快捷点歌中间件）、`ctx.get('config', true)`（源配置写回）、`ctx.get('webui', true)` + `internal/service`（`webui` 热重绑，注册 19 个 `jukebox/*` RPC 与全部 5 张表的 Data Explorer 浏览） |
| **写入属主表（5 张）** | `jukebox__queue`、`jukebox__playlists`、`jukebox__playlist_items`、`jukebox__play_history`、`jukebox__blocks`（迁移 Scope：`plugin:jukebox`） |
| **Command ↔ Tool 一源复用** | 所有点歌指令均在 `ctx.commands` 注册并标注 `exposeAsTool: true`，自动经 `ctx.fusion` 投影为 Agent 工具（权限仍按触发用户 `Principal` 严格校验）。 |

---

## 三、核心机制：音源解析安全、队列状态机与空闲轮播

### 3.1 六大音源、自建代理端点与 SSRF / 凭据防护

- **支持音源（6 类）**：`netease`（网易云）、`qqmusic`（QQ 音乐）、`bilibili`（B 站视频 BV/av 与音频区 `au\d+`，内置标准 **WBI 请求签名** `mixinKey` 置换 + `wts` + MD5 `w_rid`，DASH 音轨以 `format: 'm4s'` 直送 `plugin-audio` 由 Windows Media Foundation / macOS AudioToolbox 原生解码或可选 `ffmpegPath` 兜底）、`kugou`（酷狗）、`kuwo`（酷我）、`local`（白名单本地目录）；
- **自建 HTTPS 代理端点支持**：针对部分在线音乐平台上游风控或加密签名接口，配置提供按音源覆写基址的 **`sourceEndpoints`**（支持网易云、QQ 音乐、B 站、酷狗、酷我 5 个在线音源独立指向自托管 HTTPS 代理网关，已移除早期重复的 `endpoints` 键）；所有自定义端点同样强制要求 `https://` 并走统一的 DNS-Pinning SSRF 校验；
- **音源凭据安全**：`sourceSecrets.*` 全部标注 `.meta({ secret: true })`，启动时既兼容 Core `ConfigService` 预展开的运行时密钥值，也支持延迟 `${secret:...}` / `${env:...}` 引用（并始终在出站前拦截 `***` / `[REDACTED]` 等掩码占位符，防 `RUNTIME_JUKEBOX_SECRET_LEAK_BLOCKED`）；而通过写回 RPC **`jukebox/updateSourceConfig`** 更新凭据时仍强制要求显式 `${secret:<key>}` 或 `${env:<VAR>}` 引用（**提交明文 Cookie 直接拒绝并抛 `RUNTIME_JUKEBOX_PLAINTEXT_SECRET_FORBIDDEN`**）；RPC 返回配置时统一掩码；修改配置时执行**反掩码外泄校验**（若提交值仍为占位掩码且目标上游域名变更，直接拒绝覆盖，防止攻击者诱导后端把旧 Cookie 发往恶意主机）；
- **链接识别与 DNS-Pinning SSRF 防护**：统一委托 `@elysia-ai/kernel` `fetchWithPinnedSsrfGuard` 与精确官方域名白名单（拒绝宽泛共享 CDN 通配域名如 `.akamaized.net`，仅精确放行 B 站官方镜像主机名），禁止解析内网/回环/云元数据 IP 与非 HTTPS Scheme，重定向目标逐跳二次校验；
- **双重黑名单与规范化防绕过**：关键词匹配前先剥离零宽字符并做大小写规范化；
  1. 解析前：用原始输入关键词匹配 `jukebox__blocks`（拦截违禁关键词）；
  2. 解析后：用真实 `source + songId + title + artist` 再查一次，彻底杜绝“用数字 ID 或零宽字符绕过歌名黑名单”。

### 3.2 队列调度、空闲垫场与重启恢复

```mermaid
flowchart LR
  REQ["观众点歌 / SC 插队 / 控制台添加"] --> CHK["1. 限额/冷却/权限检查\n2. 解析前+解析后双重黑名单"]
  CHK --> Q["内存权威队列 + jukebox__queue 同步镜像"]
  Q -->|"队列非空"| PLAY["提交 ctx.audio.play({ channel: 'music', ... })\n写 jukebox__play_history (status='playing')\n原子写 data/now-playing.txt"]
  Q -->|"队列为空 & 开启空闲歌单"| IDLE["按 sort_order 扁平轮转 enabled=1 的 idle 歌单\n(is_idle=1)"]
  IDLE --> PLAY
  PLAY -->|"收到 audio/ended"| FIN["更新 play_history (completed/skipped/failed)\n自动拉起下一首"]
```

- **重启恢复一致性**：进程重启加载 `jukebox__queue` 时，先将残留的 `state = 'playing'` 条目归档至 `jukebox__play_history`（`status = 'interrupted'`, `reason = 'restart'`），其余 `pending` 项按 `position` 恢复；
- **单首歌上限保护**：支持配置 `maxDurationSec`（默认 `600s`），超长曲目可在入队时拒绝或在播至上限时由定时器优雅切歌（`reason = 'maxDuration'`）；
- **Now-Playing 原子导出与合并重试**：导出前清洗标题与用户名中的换行与控制字符（防 OBS 文本源注入），采用 `.tmp` → `rename` 原子替换 `data/jukebox/now-playing.txt` 与 `now-playing.json`；当磁盘瞬时锁定（如 Windows OBS 独占读锁）写入失败时，`NowPlayingWriter` 按脏态合并策略执行有界指数退避重试（默认最多 3 次，100ms 起步），并在队列引擎 `dispose()` 时干净取消挂起定时器；
- **歌单容量与破坏性操作护栏**：歌单总数（`maxPlaylists`，默认 `50`）与单歌单曲目数（`maxPlaylistItems`，默认 `500`）受容量上限保护；`jukebox__playlists` 不落库冗余 `item_count`，查询时由 `JukeboxPlaylistStore` 对 `jukebox__playlist_items` 动态执行 `COUNT(*)` 计算 `itemCount`；`0002` 迁移为 `jukebox__playlist_items` 补充 `UNIQUE(playlist_id, position)` 索引防并发位置冲突；`/歌单 删除` 指令强制要求显式 `--confirm` 确认标志防误删。

### 3.3 标准指令集（同步投影为 Agent 工具，统一冒号能力位）

| 指令 | 权限能力点（`ctx.permissions`） | `exposeAsTool` | 说明 |
|---|---|---|---|
| `/点歌 <关键词或链接>` | `jukebox:request`（默认 `guest`） | `true`（`jukebox.request_song`） | 搜索并入队；普通观众受单人队列上限与冷却限制 |
| `/切歌` | `jukebox:skip`（默认 `guest`） | `true`（`jukebox.skip_current`） | 本人/管理员或空闲歌立即切歌，其余观众参与投票切歌（阈值 `voteSkipThreshold`） |
| `/撤回点歌` | `jukebox:cancel_own`（默认 `guest`） | `true`（`jukebox.cancel_own_song`） | 撤回自己最近点播且未播放的歌曲 |
| `/队列` / `/当前播放` | 公开只读（`[]`） | `true`（`jukebox.get_queue`） | 查看当前播放与待播列表 |
| `/歌单 <创建\|添加\|删除 --confirm\|列表\|启用\|停用>` | `jukebox:manage`（默认 `moderator`） | `true`（`jukebox.manage_playlist`） | 完整管理普通/空闲歌单 CRUD 与曲目编排（删除整单强制 `--confirm` 二次确认，同步对应 `jukebox__playlists` / `jukebox__playlist_items`） |
| `/拉黑歌曲 <关键词或ID>` | `jukebox:manage`（默认 `moderator`） | `false`（仅管理） | 新增黑名单并自动剔除队列中的命中项 |

---

## 四、核心 API 与配置 Schema

```ts
import { z } from 'zod'
import { Context, Service } from '@elysia-ai/kernel'

export const MusicSourceKind = {
  NETEASE: 'netease',
  QQMUSIC: 'qqmusic',
  BILIBILI: 'bilibili',
  KUGOU: 'kugou',
  KUWO: 'kuwo',
  LOCAL: 'local',
} as const

export type MusicSourceKind = (typeof MusicSourceKind)[keyof typeof MusicSourceKind]
export type OnlineMusicSourceKind = Exclude<MusicSourceKind, typeof MusicSourceKind.LOCAL>

export const JukeboxSourceEndpointsSchema = z
  .object({
    netease: z.string().optional(),
    qqmusic: z.string().optional(),
    bilibili: z.string().optional(),
    kugou: z.string().optional(),
    kuwo: z.string().optional(),
  })
  .strict()

export const JukeboxSourceSecretsSchema = z
  .object({
    neteaseCookie: z.string().optional().meta({ secret: true }),
    qqmusicCookie: z.string().optional().meta({ secret: true }),
    bilibiliCookie: z.string().optional().meta({ secret: true }),
    kugouCookie: z.string().optional().meta({ secret: true }),
    kuwoCookie: z.string().optional().meta({ secret: true }),
  })
  .strict()

export const JukeboxPluginConfig = z
  .object({
    enabledSources: z
      .array(z.enum(['netease', 'qqmusic', 'bilibili', 'kugou', 'kuwo', 'local']))
      .default(['netease', 'bilibili']),
    defaultSource: z.enum(['netease', 'qqmusic', 'bilibili', 'kugou', 'kuwo', 'local']).default('netease'),
    persistQueue: z.boolean().default(true),
    maxQueueLength: z.number().int().min(1).max(200).default(50),
    maxPerUser: z.number().int().min(1).max(20).default(3),
    userCooldownSec: z.number().int().min(0).default(15),
    maxDurationSec: z.number().int().min(30).max(3600).default(600),
    voteSkipThreshold: z.number().int().min(1).max(50).default(3),
    maxPlaylists: z.number().int().min(1).max(500).default(50),
    maxPlaylistItems: z.number().int().min(1).max(5000).default(500),
    idleEnabled: z.boolean().default(true),
    nowPlayingFile: z.string().min(1).default('data/jukebox/now-playing.txt'),
    localMusicDir: z.string().min(1).default('data/music'),
    guardPriorityEnabled: z.boolean().default(true),
    paidCutInMinFen: z.number().int().min(0).default(1000),
    /** 可选在线音源上游/自建 HTTPS 代理端点覆写（仅保留 sourceEndpoints，强制执行 DNS-Pinning SSRF 校验） */
    sourceEndpoints: JukeboxSourceEndpointsSchema.prefault({}),
    /** 在线音源 Cookie 凭据（启动兼容 Core 预展开与延迟引用；写回 RPC 强制 ${secret:...}/${env:...}） */
    sourceSecrets: JukeboxSourceSecretsSchema.prefault({}),
  })
  .strict()

export type JukeboxPluginConfig = z.infer<typeof JukeboxPluginConfig>

export interface JukeboxTrack {
  readonly source: MusicSourceKind
  readonly songId: string
  readonly title: string
  readonly artist: string
  readonly album: string
  readonly durationMs: number
  readonly coverUrl: string
}

export interface JukeboxQueueItem extends JukeboxTrack {
  readonly id: string
  readonly position: number
  readonly userId: string
  readonly viewerNo: number | null
  readonly userName: string
  readonly isIdle: boolean
  readonly priority: number
  readonly requestedAt: number
  readonly state: 'pending' | 'playing'
}

export interface JukeboxSnapshot {
  readonly current: JukeboxQueueItem | null
  readonly queue: readonly JukeboxQueueItem[]
  readonly paused: boolean
}

export interface JukeboxEnqueueParams {
  readonly queryOrTrack: string | JukeboxTrack
  readonly userId: string
  readonly userName: string
  readonly viewerNo?: number | null
  readonly priority?: number
  readonly source?: MusicSourceKind
  readonly guardLevel?: number
  readonly priceFen?: number
  readonly isPrivileged?: boolean
}

export interface JukeboxVoteSkipResult {
  readonly isSkipped: boolean
  readonly voteCount: number
  readonly threshold: number
  readonly isDuplicateVote: boolean
}

export interface JukeboxBlockRule {
  readonly id: string
  readonly source: string
  readonly songId: string
  readonly pattern: string
  readonly target: 'any' | 'title' | 'artist' | 'song'
  readonly matchMode: 'contains' | 'exact' | 'regex'
  readonly enabled: boolean
  readonly reason: string
  readonly createdBy: string
  readonly createdAt: number
}

export interface JukeboxAddBlockInput {
  readonly source?: MusicSourceKind | ''
  readonly songId?: string
  readonly pattern?: string
  readonly target?: 'any' | 'title' | 'artist' | 'song'
  readonly matchMode?: 'contains' | 'exact' | 'regex'
  readonly reason?: string
  readonly createdBy?: string
}

export interface JukeboxPlaylistRecord {
  readonly id: string
  readonly name: string
  readonly kind: 'idle' | 'normal'
  readonly enabled: boolean
  readonly loopMode: 'cycle' | 'shuffle'
  readonly sortOrder: number
  /** 由 jukebox__playlist_items 实时 COUNT(*) 聚合得出 */
  readonly itemCount: number
  readonly createdAt: number
  readonly updatedAt: number
}

export interface JukeboxPlaylistItemRecord extends JukeboxTrack {
  readonly id: string
  readonly playlistId: string
  readonly position: number
  readonly addedAt: number
}

export interface JukeboxCreatePlaylistInput {
  readonly name: string
  readonly kind?: 'idle' | 'normal'
  readonly enabled?: boolean
  readonly loopMode?: 'cycle' | 'shuffle'
  readonly sortOrder?: number
}

export interface JukeboxUpdatePlaylistInput {
  readonly name?: string
  readonly kind?: 'idle' | 'normal'
  readonly enabled?: boolean
  readonly loopMode?: 'cycle' | 'shuffle'
  readonly sortOrder?: number
}

export interface JukeboxMaskedSourceConfig {
  readonly endpoints: Readonly<Record<OnlineMusicSourceKind, string>>
  readonly secrets: Readonly<Record<OnlineMusicSourceKind, string | null>>
}

export interface JukeboxSourceConfigUpdate {
  readonly source: OnlineMusicSourceKind
  readonly endpoint?: string
  readonly cookieSecretRef?: string
}

/** 完整对外服务契约（共 26 个方法） */
export interface JukeboxServiceApi {
  search(query: string, source?: MusicSourceKind, limit?: number): Promise<readonly JukeboxTrack[]>
  enqueue(params: JukeboxEnqueueParams): Promise<JukeboxQueueItem>
  skip(reason?: string): Promise<void>
  voteSkip(userId: string): Promise<JukeboxVoteSkipResult>
  playNow(queueItemId: string): Promise<void>
  pinToTop(queueItemId: string): Promise<boolean>
  remove(queueItemId: string): Promise<boolean>
  cancelOwnLatest(userId: string): Promise<JukeboxQueueItem | null>
  reorder(orderedIds: readonly string[]): Promise<void>
  clearQueue(): Promise<void>
  pause(): Promise<void>
  resume(): Promise<void>
  addBlockRule(input: JukeboxAddBlockInput): Promise<JukeboxBlockRule>
  removeBlockRule(ruleId: string): Promise<boolean>
  listBlockRules(): Promise<readonly JukeboxBlockRule[]>
  listPlaylists(): Promise<readonly JukeboxPlaylistRecord[]>
  listPlaylistItems(playlistId: string): Promise<readonly JukeboxPlaylistItemRecord[]>
  createPlaylist(input: JukeboxCreatePlaylistInput): Promise<JukeboxPlaylistRecord>
  updatePlaylist(playlistId: string, patch: JukeboxUpdatePlaylistInput): Promise<JukeboxPlaylistRecord>
  deletePlaylist(playlistId: string): Promise<boolean>
  addPlaylistItem(
    playlistId: string,
    trackOrQuery: JukeboxTrack | string,
    source?: MusicSourceKind,
  ): Promise<JukeboxPlaylistItemRecord>
  removePlaylistItem(playlistId: string, itemId: string): Promise<boolean>
  reorderPlaylistItems(
    playlistId: string,
    orderedItemIds: readonly string[],
  ): Promise<readonly JukeboxPlaylistItemRecord[]>
  getMaskedSourceConfig(): JukeboxMaskedSourceConfig
  updateSourceConfig(update: JukeboxSourceConfigUpdate): Promise<JukeboxMaskedSourceConfig>
  getSnapshot(): JukeboxSnapshot
}

declare module '@elysia-ai/kernel' {
  interface Context {
    jukebox: JukeboxServiceApi
  }
  interface Events {
    'jukebox/queue-changed'(snapshot: JukeboxSnapshot): void
    'jukebox/track-started'(item: JukeboxQueueItem): void
  }
}

export class JukeboxService extends Service implements JukeboxServiceApi {
  static readonly provide = 'jukebox' as const
  static readonly inject = ['audio', 'commands', 'permissions', 'identity', 'db'] as const
  static readonly Config = JukeboxPluginConfig

  private readonly config: JukeboxPluginConfig

  constructor(ctx: Context, config: JukeboxPluginConfig) {
    super(ctx, JukeboxService.provide)
    this.config = config
  }

  async [Service.init](): Promise<void> {
    this.ctx.logger('plugin-jukebox').info('jukebox initialized with default source %s', this.config.defaultSource)
  }

  async search(_query: string, _source?: MusicSourceKind, _limit?: number): Promise<readonly JukeboxTrack[]> {
    return []
  }

  async enqueue(_params: JukeboxEnqueueParams): Promise<JukeboxQueueItem> {
    throw new Error('not-implemented-in-spec')
  }

  async skip(_reason?: string): Promise<void> {}
  async voteSkip(_userId: string): Promise<JukeboxVoteSkipResult> {
    return { isSkipped: false, voteCount: 0, threshold: this.config.voteSkipThreshold, isDuplicateVote: false }
  }
  async playNow(_queueItemId: string): Promise<void> {}
  async pinToTop(_queueItemId: string): Promise<boolean> {
    return false
  }
  async remove(_queueItemId: string): Promise<boolean> {
    return false
  }
  async cancelOwnLatest(_userId: string): Promise<JukeboxQueueItem | null> {
    return null
  }
  async reorder(_orderedIds: readonly string[]): Promise<void> {}
  async clearQueue(): Promise<void> {}
  async pause(): Promise<void> {}
  async resume(): Promise<void> {}
  async addBlockRule(_input: JukeboxAddBlockInput): Promise<JukeboxBlockRule> {
    throw new Error('not-implemented-in-spec')
  }
  async removeBlockRule(_ruleId: string): Promise<boolean> {
    return false
  }
  async listBlockRules(): Promise<readonly JukeboxBlockRule[]> {
    return []
  }
  async listPlaylists(): Promise<readonly JukeboxPlaylistRecord[]> {
    return []
  }
  async listPlaylistItems(_playlistId: string): Promise<readonly JukeboxPlaylistItemRecord[]> {
    return []
  }
  async createPlaylist(_input: JukeboxCreatePlaylistInput): Promise<JukeboxPlaylistRecord> {
    throw new Error('not-implemented-in-spec')
  }
  async updatePlaylist(_playlistId: string, _patch: JukeboxUpdatePlaylistInput): Promise<JukeboxPlaylistRecord> {
    throw new Error('not-implemented-in-spec')
  }
  async deletePlaylist(_playlistId: string): Promise<boolean> {
    return false
  }
  async addPlaylistItem(
    _playlistId: string,
    _trackOrQuery: JukeboxTrack | string,
    _source?: MusicSourceKind,
  ): Promise<JukeboxPlaylistItemRecord> {
    throw new Error('not-implemented-in-spec')
  }
  async removePlaylistItem(_playlistId: string, _itemId: string): Promise<boolean> {
    return false
  }
  async reorderPlaylistItems(
    _playlistId: string,
    _orderedItemIds: readonly string[],
  ): Promise<readonly JukeboxPlaylistItemRecord[]> {
    return []
  }
  getMaskedSourceConfig(): JukeboxMaskedSourceConfig {
    return {
      endpoints: { netease: '', qqmusic: '', bilibili: '', kugou: '', kuwo: '' },
      secrets: { netease: null, qqmusic: null, bilibili: null, kugou: null, kuwo: null },
    }
  }
  async updateSourceConfig(_update: JukeboxSourceConfigUpdate): Promise<JukeboxMaskedSourceConfig> {
    return this.getMaskedSourceConfig()
  }
  getSnapshot(): JukeboxSnapshot {
    return { current: null, queue: [], paused: false }
  }
}
```

### 4.2 WebUI RPC 清单（19 个 `jukebox/*` 方法）与 `webui` 热重绑

`JukeboxService` 通过 `ctx.get('webui', true)` 软探测并监听 `internal/service`（`serviceName === 'webui'`）实现热重绑：每次 `ctx.webui` 上线或 L1 重载时自动重新注册全部 **19 个**严格校验（入参/出参均 `.strict()`）的 `jukebox/*` RPC 以及 5 张表的 Data Explorer 注册项（列表统一 `{ items }`，删除统一 `{ isDeleted }`，参数统一使用 `playlistId` / `ruleId` / `id`）：

| RPC 方法 | 访问角色 | 入参要点（`.strict()`） | 出参信封（`.strict()`） |
|---|---|---|---|
| `jukebox/getSnapshot` | `observer` | `{}`（`.prefault({})`） | `{ current, queue, paused }` |
| `jukebox/listBlocks` | `observer` | `{}`（`.prefault({})`） | `{ items: JukeboxBlockRule[] }` |
| `jukebox/listPlaylists` | `observer` | `{}`（`.prefault({})`） | `{ items: JukeboxPlaylistRecord[] }` |
| `jukebox/listPlaylistItems` | `observer` | `{ playlistId }` | `{ items: JukeboxPlaylistItemRecord[] }` |
| `jukebox/getMaskedSourceConfig` | `observer` | `{}`（`.prefault({})`） | `{ endpoints, secrets }`（Cookie 统一掩码 `'***' \| null`） |
| **`jukebox/search`** | **`owner`** | `{ query, source?, limit? }` | `{ items: JukeboxTrack[] }`（触发外网音源请求，锁定 `owner`） |
| `jukebox/skip` | `owner` | `{}`（`.prefault({})`） | `{ ok: true }` |
| `jukebox/playNow` | `owner` | `{ id }` | `{ ok: true }` |
| `jukebox/remove` | `owner` | `{ id }` | `{ isDeleted: boolean }` |
| `jukebox/reorder` | `owner` | `{ orderedIds: string[] }` | `{ ok: true }` |
| `jukebox/createPlaylist` | `owner` | `{ name, kind?, enabled?, loopMode?, sortOrder? }` | `JukeboxPlaylistRecord` |
| `jukebox/updatePlaylist` | `owner` | `{ playlistId, name?, kind?, enabled?, loopMode?, sortOrder? }` | `JukeboxPlaylistRecord` |
| `jukebox/deletePlaylist` | `owner` | `{ playlistId }` | `{ isDeleted: boolean }` |
| `jukebox/addPlaylistItem` | `owner` | `{ playlistId, query?, track?, source? }`（`query`/`track` 二选一） | `JukeboxPlaylistItemRecord` |
| `jukebox/removePlaylistItem` | `owner` | `{ playlistId, itemId }` | `{ isDeleted: boolean }` |
| `jukebox/reorderPlaylistItems` | `owner` | `{ playlistId, orderedItemIds: string[] }` | `{ items: JukeboxPlaylistItemRecord[] }` |
| `jukebox/addBlock` | `owner` | `{ source?, songId?, pattern?, target?, matchMode?, reason? }` | `JukeboxBlockRule` |
| `jukebox/removeBlock` | `owner` | `{ ruleId }` | `{ isDeleted: boolean }` |
| `jukebox/updateSourceConfig` | `owner` | `{ source, endpoint?, cookieSecretRef? }` | `JukeboxMaskedSourceConfig` |

Data Explorer 自动注册表（经 `ctx.webui.registerExplorerTable`）：`jukebox__queue`（`position ASC`）、`jukebox__playlists`（`sort_order ASC`）、`jukebox__playlist_items`（`position ASC`）、`jukebox__play_history`（`started_at DESC`）、`jukebox__blocks`（`created_at DESC`）。

---

## 五、插件专属 Kysely 表结构（Migration Scope: `plugin:jukebox`）

本插件包含 2 条前向迁移（`0001_init_jukebox` 与 `0002_jukebox_playlist_items_unique_pos`），统一复用 `@elysia-ai/database` 的 `getDialectColumnTypes(dialect)` 实现 SQLite WAL 与 PostgreSQL 16+ 双库兼容（共 **5 张表、9 个索引**，全部注册至 Data Explorer）：

```sql
-- 1. 点歌队列持久镜像（同一时刻至多一条 playing）
CREATE TABLE IF NOT EXISTS jukebox__queue (
  id           TEXT PRIMARY KEY,
  position     INTEGER NOT NULL,
  priority     INTEGER NOT NULL DEFAULT 0,
  source       TEXT NOT NULL CHECK (source IN ('netease', 'qqmusic', 'bilibili', 'kugou', 'kuwo', 'local')),
  song_id      TEXT NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  artist       TEXT NOT NULL DEFAULT '',
  album        TEXT NOT NULL DEFAULT '',
  duration_ms  INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  cover_url    TEXT NOT NULL DEFAULT '',
  user_id      TEXT NOT NULL DEFAULT '',
  viewer_no    INTEGER,
  user_name    TEXT NOT NULL DEFAULT '',
  requested_at INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  is_idle      INTEGER NOT NULL DEFAULT 0 CHECK (is_idle IN (0, 1)),
  state        TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'playing'))
);

CREATE INDEX IF NOT EXISTS idx_jukebox__queue_order
  ON jukebox__queue(priority DESC, position ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jukebox__queue_playing
  ON jukebox__queue(state) WHERE state = 'playing';

-- 2. 歌单（支持普通歌单与空闲轮播歌单；itemCount 通过 COUNT(*) 动态聚合计算）
CREATE TABLE IF NOT EXISTS jukebox__playlists (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('idle', 'normal')),
  enabled          INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  loop_mode        TEXT NOT NULL DEFAULT 'cycle' CHECK (loop_mode IN ('cycle', 'shuffle')),
  sort_order       INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jukebox__playlists_kind_order
  ON jukebox__playlists(kind, sort_order);

-- 3. 歌单曲目（同属 plugin:jukebox 写入域，允许强外键级联删除；0002 迁移建立唯一位置索引）
CREATE TABLE IF NOT EXISTS jukebox__playlist_items (
  id          TEXT PRIMARY KEY,
  playlist_id TEXT NOT NULL REFERENCES jukebox__playlists(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('netease', 'qqmusic', 'bilibili', 'kugou', 'kuwo', 'local')),
  song_id     TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  artist      TEXT NOT NULL DEFAULT '',
  album       TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  cover_url   TEXT NOT NULL DEFAULT '',
  added_at    INTEGER NOT NULL
);

-- 由 0002_jukebox_playlist_items_unique_pos 在重排重复位置后创建（替代旧冗余非唯一索引）
CREATE UNIQUE INDEX IF NOT EXISTS idx_jukebox__playlist_items_unique_pos
  ON jukebox__playlist_items(playlist_id, position);

-- 4. 播放历史（逻辑关联 bililive__sessions.id 与核心 users.id，无跨插件物理外键）
CREATE TABLE IF NOT EXISTS jukebox__play_history (
  id              TEXT PRIMARY KEY,
  queue_item_id   TEXT,
  live_session_id TEXT,
  source          TEXT NOT NULL CHECK (source IN ('netease', 'qqmusic', 'bilibili', 'kugou', 'kuwo', 'local')),
  song_id         TEXT NOT NULL,
  title           TEXT NOT NULL DEFAULT '',
  artist          TEXT NOT NULL DEFAULT '',
  album           TEXT NOT NULL DEFAULT '',
  duration_ms     INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  cover_url       TEXT NOT NULL DEFAULT '',
  user_id         TEXT NOT NULL DEFAULT '',
  viewer_no       INTEGER,
  user_name       TEXT NOT NULL DEFAULT '',
  is_idle         INTEGER NOT NULL DEFAULT 0 CHECK (is_idle IN (0, 1)),
  requested_at    INTEGER NOT NULL,
  started_at      INTEGER NOT NULL,
  ended_at        INTEGER,
  played_ms       INTEGER NOT NULL DEFAULT 0 CHECK (played_ms >= 0),
  status          TEXT NOT NULL CHECK (status IN ('playing', 'completed', 'skipped', 'interrupted', 'failed')),
  reason          TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_jukebox__play_history_started
  ON jukebox__play_history(started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_jukebox__play_history_user
  ON jukebox__play_history(user_id, started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_jukebox__play_history_session
  ON jukebox__play_history(live_session_id, started_at DESC) WHERE live_session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_jukebox__play_history_playing
  ON jukebox__play_history(started_at) WHERE status = 'playing';

-- 5. 点歌黑名单（表级 CHECK 杜绝空规则拦截一切歌曲）
CREATE TABLE IF NOT EXISTS jukebox__blocks (
  id         TEXT PRIMARY KEY,
  source     TEXT NOT NULL DEFAULT '' CHECK (source IN ('', 'netease', 'qqmusic', 'bilibili', 'kugou', 'kuwo', 'local')),
  song_id    TEXT NOT NULL DEFAULT '',
  pattern    TEXT NOT NULL DEFAULT '',
  target     TEXT NOT NULL DEFAULT 'any' CHECK (target IN ('any', 'title', 'artist', 'song')),
  match_mode TEXT NOT NULL DEFAULT 'contains' CHECK (match_mode IN ('contains', 'exact', 'regex')),
  enabled    INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  reason     TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  CHECK (song_id <> '' OR pattern <> '')
);

CREATE INDEX IF NOT EXISTS idx_jukebox__blocks_enabled
  ON jukebox__blocks(enabled);
```

> **PostgreSQL 兼容说明**：通过 `getDialectColumnTypes('postgres')`，在 `dialect === 'postgres'` 时所有时间戳、时长、已播毫秒与 `viewer_no` 列均映射为 `BIGINT`，所有布尔列（`is_idle` / `enabled`）映射为 `SMALLINT` 并附带 `CHECK (... IN (0, 1))`，全部枚举与非负 `CHECK` 约束以及部分/唯一索引在双库上语义一致。

---

## 六、关键验收场景

1. **双重黑名单防绕过**：拉黑歌名关键词 `"敏感曲"` 后，观众直接输入对应网易云歌曲 ID 点歌，解析后二次校验必须精确拦截；
2. **重启队列无损恢复**：播歌中途强杀进程重启，原 `playing` 项准确落入 `jukebox__play_history`（`interrupted`），剩余队列按原顺序继续自动播放；
3. **无 B 站独立可用**：仅启用 `plugin-audio` + `plugin-jukebox` + `adapter-onebot`，QQ 群里发 `/点歌` 与 Agent 自主推荐点歌均可流畅驱动本地 `music` 总线播放。
