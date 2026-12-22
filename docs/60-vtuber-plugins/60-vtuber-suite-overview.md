# 60 · B 站直播 Vtuber 官方插件套件总览（Bilibili Live Plugin Suite）

> **一句话定位**：本套件不是另一套独立框架，而是建立在 **Elysia-AI（L0–L5 核心底座）** 与 **Elysia-Plugins（通用能力仓，提供 `plugin-tts` / `plugin-memory` 等）** 之上的 **5 个标准 L6 直播插件 + 1 个 C++20 原生音频执行器**（`native/audio-executor`；Live2D 全面采用跨平台 WebGL2 渲染，零 C++ 图形执行器依赖）——把 B 站直播接入、双通道混音播放、跨平台 WebGL2 Live2D、多音源点歌台与高密度直播认知/OBS 5 路叠加层拆解为可按需自由拼装的乐高积木，并可与 `Elysia-Plugins` 中的 `@elysia-ai/plugin-tts` / `@elysia-ai/plugin-memory` 无缝协作。

---

## 一、大白话理解：为什么做成“插件合集”而不是独立框架？

很多直播 Bot 项目（以及早期 Koishi 独立直播尝试）容易陷入“为了直播重新造一套 LLM、记忆、权限、配置热更和 WebUI”的陷阱。在 **Elysia-AI** 中，所有通用底座能力已经一次做到极致：

- **配置热更新、密钥保险箱、插件生命周期** → 直接用 `ctx.config`、`ctx.loader`、`ctx.effect`；
- **跨平台用户身份归并** → 直接用 `ctx.identity`（`users` + `identities`）；
- **弹幕指令与 Agent 工具单一真相源** → 直接用 `ctx.commands`（`exposeAsTool: true`）与 `ctx.fusion`；
- **LLM 流式推理、事件溯源、长期记忆、MCP 与安全护栏** → 直接用核心 `ctx.llm`、`ctx.agent`（`agent_sessions` / `agent_events`）与通用插件仓 `ctx.memory`（`memory__entries` / `memory__extraction_cursors`）；
- **Kysely 数据库（SQLite WAL / PostgreSQL）** → 插件按 `<plugin_short_name>__<table>` 独立迁移（统一复用 `@elysia-ai/database` `getDialectColumnTypes()`），绝不污染 Core 的 **12 张**核心表；
- **React 19 常驻控制平面** → 直接通过 `ctx.webui` 挂载 RPC、Data Explorer 表、SlotCore 视图与 OBS 只读路由，且全套件支持 `internal/service` `webui` 热重绑。

> **跨平台联动红利**：同一实例可以同时挂载 **B 站直播间** 与 **QQ / Telegram / Discord 粉丝群**。粉丝通过 `ctx.identity` 绑定账号后，在 QQ 群里和 AI 聊过的梗、设定的称呼、拥有的房管权限，晚上开播到直播间发弹幕时 AI 能直接无感承接。

---

## 二、套件组成与分层拓扑（5 个 VTuber 插件 + 1 个原生音频执行器，协同 `Elysia-Plugins` TTS/Memory）

```mermaid
flowchart TB
  subgraph NATIVE["native/ · C++20 跨平台原生音频执行器（仅执行、无状态）"]
    EX_A["native/audio-executor\n(elysia-audio-executor :19277)\nminiaudio.h + stb_vorbis.c + OS 原生 AAC/M4S 双总线混音 + 30Hz 电平"]
  end

  subgraph L6_VTUBER["plugins/ · L6 B 站直播官方插件套件（全部零侵入核心）"]
    P_BILI["@elysia-ai/plugin-adapter-bililive\n服务键: ctx.bililive\nopen/hybrid/web 三模 + 直播事件"]
    P_AUD["@elysia-ai/plugin-audio\n服务键: ctx.audio\n双总线播放/闪避 + 30Hz 电平 + SSRF HTTP 音频桥 + 可选 ffmpegPath"]
    P_L2D["@elysia-ai/plugin-live2d\n服务键: ctx.live2d\n跨平台 WebGL2 渲染中心 (fstat 限域校验 / 表情动作 / 30Hz 口型)"]
    P_TTS["@elysia-ai/plugin-tts\n服务键: ctx.tts\n多通道 HTTP/流式合成 + 在途去重 + 语音队列"]
    P_JUK["@elysia-ai/plugin-jukebox\n服务键: ctx.jukebox\n6 音源(含 B 站 au 音频区/DASH m4s)/歌单 CRUD/历史/黑名单"]
    P_STU["@elysia-ai/plugin-live-studio\n服务键: ctx.liveStudio\n即时规则 · 攒批认知 · 5 路 OBS Overlay(含 /overlay/live2d) · 5 大 MCP Apps"]
  end

  subgraph CORE["L0–L5 Elysia-AI 核心底座（零修改）"]
    C_PROTO["ctx.protocol / ctx.runtime\nctx.commands / ctx.identity / ctx.permissions"]
    C_AGENT["ctx.llm / ctx.agent / ctx.fusion\nagent_sessions · agent_events (+ ctx.memory)"]
    C_DB["ctx.db (Kysely SQLite/PG)"]
    C_UI["ctx.webui (Hono/WS + React 19 Studio)"]
  end

  P_AUD <-->|"WS JSON-RPC 2.0"| EX_A
  P_L2D -.->|"可选订阅 30Hz 电平口型同步"| P_AUD
  P_L2D -.->|"挂载 /public/plugin-live2d"| C_UI
  P_TTS -->|"voice 总线"| P_AUD
  P_JUK -->|"music 总线"| P_AUD
  P_STU -.->|"可选编排"| P_BILI
  P_STU -.->|"可选表达 & /overlay/live2d 资产复用"| P_L2D
  P_STU -.->|"可选播报"| P_TTS
  P_STU -.->|"可选联动"| P_JUK

  P_BILI --> C_PROTO
  P_BILI --> C_DB
  P_JUK --> C_PROTO
  P_JUK --> C_DB
  P_TTS --> C_DB
  P_STU --> C_AGENT
  P_STU --> C_DB
  P_STU -.->|"可选注册公开应用/Slot/MCP App"| C_UI
```

### 2.1 六大插件职责与文档导航

| # | npm 包名 | 目录 | 暴露服务键 | 强依赖（`inject`） | 可选探测（`ctx.get(..., true)`） | 专属设计文档 |
|---|---|---|---|---|---|---|
| 1 | `@elysia-ai/plugin-adapter-bililive` | `plugins/adapter-bililive/` | `ctx.bililive` | `['protocol', 'identity', 'db']` | `webui` | [61-adapter-bililive.md](./61-adapter-bililive.md) |
| 2 | `@elysia-ai/plugin-audio` | `plugins/plugin-audio/` | `ctx.audio` | `['config']` | `webui` | [62-plugin-audio.md](./62-plugin-audio.md) |
| 3 | `@elysia-ai/plugin-live2d` | `plugins/plugin-live2d/` | `ctx.live2d` | `['config']` | `audio`、`permissions`、`commands`、`agent`、`webui`（独立子插件热重绑） | [63-plugin-live2d.md](./63-plugin-live2d.md) |
| 4 | `@elysia-ai/plugin-jukebox` | `plugins/plugin-jukebox/` | `ctx.jukebox` | `['audio', 'commands', 'permissions', 'identity', 'db']` | `bililive`、`runtime`、`config`、`webui`（另经 `commands.exposeAsTool` 联动 `agent`/`fusion`） | [64-plugin-jukebox.md](./64-plugin-jukebox.md) |
| 5 | `@elysia-ai/plugin-tts`（归属 `Elysia-Plugins`） | `Elysia-Plugins/plugins/plugin-tts/` | `ctx.tts` | `['db']` | `audio`、`filters`、`permissions`、`commands`、`agent`、`webui` | `Elysia-Plugins/docs/65-plugin-tts.md` |
| 6 | `@elysia-ai/plugin-live-studio` | `plugins/plugin-live-studio/` | `ctx.liveStudio` | `['runtime', 'db']` | `bililive`、`agent`、`fusion`、`audio`、`live2d`、`tts`、`jukebox`、`webui` | [66-plugin-live-studio.md](./66-plugin-live-studio.md) |

> **`webui` 生命周期热重绑铁律**：`adapter-bililive`、`plugin-audio`、`plugin-jukebox` 与 `plugin-live-studio` 均在软探测 `ctx.get('webui', true)` 之外监听精确事件 `internal/service`（`serviceName === 'webui'`），当 `ctx.webui` 晚于插件启动或发生 L1 热重载时自动解绑旧句柄并重新挂载全部 RPC、Data Explorer 表、公开应用、Slot 与 MCP Apps；`plugin-live2d` 则通过独立子插件 `plugin-live2d:webui`（`inject: ['live2d', 'webui']`）由 Cordis 依赖图原生完成热重绑。

---

## 三、按需拼装组合矩阵（告别“全家桶绑架”）

每个插件均遵循 Elysia-AI 的**二值化依赖注入**（详见 20-plugin-and-service-api.md (`Elysia-AI/docs/20-conventions/20-plugin-and-service-api.md`)），用户只需在 `elysia.config.json` 中启用真正需要的积木：

| 典型用户场景 | 需启用的插件组合 | 是否需要 LLM / Agent | 是否需要 C++ 执行器 |
|---|---|---|---|
| **纯 B 站弹幕机器人 / 场控** | `adapter-bililive` | 可选 | 不需要 |
| **独立 B 站直播点歌台** | `adapter-bililive` + `plugin-audio` + `plugin-jukebox` | 不需要 | 仅 `audio-executor` |
| **多平台语音播报（QQ/TG/B 站通用）** | `plugin-audio` + `plugin-tts`（+ 任意平台适配器） | 可选 | 仅 `audio-executor` |
| **跨平台 WebGL2 Live2D 形象 + 音频口型** | `plugin-audio` + `plugin-live2d` | 不需要 | 仅 `audio-executor`（Live2D 纯 WebGL2，无需 C++） |
| **完整 AI Vtuber 直播工作站** | 全部 6 个插件 + LLM Provider 插件 | 需要（`ctx.agent`） | 仅 `audio-executor`（Live2D 纯 WebGL2，无需 C++） |

---

## 四、统一数据库与技术栈约束

### 4.1 数据库：Kysely 单一底座 + 插件表双下划线物理隔离

本套件 **0 修改、0 新增** Elysia-AI 的 **12 张核心表**（30-database-schema.md (`Elysia-AI/docs/30-data/30-database-schema.md`)：`schema_migrations`、`users`、`identities`、`identity_rebind_failures`、`channels`、`channel_rules`、`permission_policies`、`scheduled_jobs`、`agent_sessions`、`agent_events`、`agent_approvals`、`config_revisions`）：
- 对话与工具轨迹 100% 复用核心 `agent_sessions`、`agent_events`，长期记忆复用通用能力仓 `@elysia-ai/plugin-memory` 的 `memory__entries` / `memory__extraction_cursors`（`Elysia-Plugins/docs/61-plugin-memory.md`）；
- 自然人身份与跨平台绑定 100% 复用核心 `users`、`identities`（经 `ctx.identity` 访问）；
- WebUI 鉴权与配对 100% 复用 `data/webui-auth.json`（不落库、不破坏红线 3）。

本仓直播领域独有的 **10 张插件表**（另加 `Elysia-Plugins` 的 `tts__channels` 1 张）全部通过 `ctx.db.registerPluginMigrations(shortName, migrations)` 注册，统一复用 `@elysia-ai/database` 权威方言列映射 **`getDialectColumnTypes(dialect)`**，严格遵守 31-storage-and-migrations.md (`Elysia-AI/docs/30-data/31-storage-and-migrations.md`) 的 `<plugin_short_name>__<table>` 命名规范、单一写入属主（红线 6）以及 **SQLite WAL + PostgreSQL 16+ 双库兼容**（在 PostgreSQL 16+ 上自动映射为 `BIGINT` 时间戳/金额/短号、`SMALLINT` 布尔列、`JSONB` + `::jsonb` 默认值，并全面补齐 `CHECK` 枚举、布尔 `IN (0, 1)` 与非负计数约束）：

| 迁移 Scope | 唯一写入属主插件 | 表清单（全部注册至 Data Explorer） | 表数 |
|---|---|---|---|
| `plugin:bililive` | `@elysia-ai/plugin-adapter-bililive` | `bililive__sessions`、`bililive__viewer_stats`、`bililive__event_log` | 3 |
| `plugin:jukebox` | `@elysia-ai/plugin-jukebox` | `jukebox__queue`、`jukebox__playlists`、`jukebox__playlist_items`、`jukebox__play_history`、`jukebox__blocks` | 5 |
| `plugin:live_studio` | `@elysia-ai/plugin-live-studio` | `live_studio__instant_rules`、`live_studio__overlay_tokens` | 2 |
| — | `@elysia-ai/plugin-audio` / `@elysia-ai/plugin-live2d` | **0 张表**（纯静态配置 + 运行态内存/执行器同步） | 0 |
| `plugin:tts`（外部联动） | `@elysia-ai/plugin-tts`（`Elysia-Plugins`） | `tts__channels` | 1（归属 `Elysia-Plugins`） |

> **Data Explorer 全量注册**：上述 10 张 VTuber 插件表在 `ctx.webui` 就绪（或热重绑）时均自动通过 `ctx.webui.registerExplorerTable({ table, defaultSortColumn, defaultSortDirection })` 纳入控制台只读数据浏览器，开箱可查。
>
> **跨插件逻辑引用铁律**：例如 `jukebox__play_history.live_session_id` 引用 `bililive__sessions.id`、或 `bililive__viewer_stats.user_id` 关联核心 `users.id` 时，**严禁跨写入域添加物理外键 `REFERENCES`**，保持松耦合，确保任意单个插件独立启停或卸载时不引发跨表级联破坏。

### 4.2 前端与交互：统一 React 19 + 无卡片 Studio 美学

- 控制台扩展全部运行在 `@elysia-ai/webui-client`（**React 19 + Vite 7 + TanStack Query + Zustand + Tailwind CSS v4 + Base UI/Radix + `motion/react`**）之上；
- 简单配置与指标面板走 **Zod v4 → JSON Schema + UI Hints**（零前端代码）；
- 富交互工作区（实时弹幕流、点歌台拖拽队列、Live2D 舞台控制、TTS 试听与 30Hz 音频电平条）由 `plugin-live-studio` 注册为 **5 大 Mode B MCP Apps 沙箱 `iframe`** 配合 `SlotCore` 锚点承载（详见 442-frontend-and-extensions.md (`Elysia-AI/docs/40-modules/webui/442-frontend-and-extensions.md`)）；
- OBS 浏览器源（弹幕 `danmaku` / 字幕 `subtitle` / 点歌 `jukebox` / 状态 `status` / **Live2D `live2d`** 共 5 个 Overlay）由 `plugin-live-studio` 经 **`ctx.webui.registerPublicApp('/overlay', ...)`** 托管为轻量 HTML + 同源静态脚本（4 个 DOM 视图使用零 `'unsafe-inline'` 严格 CSP；`/overlay/live2d` 使用支持 WebGL2/WASM 的专用 CSP `script-src 'self' 'wasm-unsafe-eval'` 并代理只读模型/SDK 资产）+ `/overlay/ws` 与 `/overlay/events` 只读令牌实时推送（对齐 441-control-plane-and-rpc.md (`Elysia-AI/docs/40-modules/webui/441-control-plane-and-rpc.md`) 的公开渲染端点规范，严守管理端路由与 Cookie 隔离红线）；
- **原生音频执行器与 WebGL2 Live2D 真实实现边界**：
  - `native/audio-executor` 内置 `native/third_party/{miniaudio.h,stb_vorbis.c}` 并接入 **Windows Media Foundation + macOS AudioToolbox 原生解码（`aac-m4a`）**，实现跨平台 WASAPI / CoreAudio / PulseAudio/ALSA 输出后端、WAV/PCM/MP3/FLAC/OGG Vorbis 及 B 站 DASH `.m4a`/`.m4s`/`.mp4`/`.aac` 多格式本地解码与 `--null-audio` 无头测试后端（Linux 与 `.opus` 场景可选配置 `ffmpegPath` 离线转码兜底）；`http(s)://` 网络音频不直连于原生 C++ 内，而由 Node 侧 `@elysia-ai/plugin-audio` 经 DNS-Pinning SSRF 安全桥下载落盘至受控目录（`data/cache/audio-http/`）再转白名单 `file://` 投喂执行器；
  - `@elysia-ai/plugin-live2d` 已彻底退役早期 C++ `live2d-executor`，统一由 Node 侧 **`Live2dWebglHub`** 提供跨平台 WebGL2 渲染页（挂载 `/public/plugin-live2d`、可选独立回环回退服务以及经 `plugin-live-studio` 暴露 OBS `/overlay/live2d`）：后端默认开启 `autoDownloadSdk`（与 `sdkDir` / `cubismCoreUrl` 均归入 WebUI「高级设置」），本地 `sdkDir`（默认 `data/live2d_sdk/`）缺少 `live2dcubismcore.min.js` 时会自动流式校验并原子落盘缓存，命中缓存或就绪时如实汇报 `backend: 'webgl-cubism'` 并启用完整 Cubism 网格驱动；离线或拉取失败时诚实降级为 `backend: 'webgl-preview'`（WebGL2 贴图预览 + 30Hz 口型仪 + 字幕），**仓库零专有 Cubism SDK 提交**。

### 4.3 能力位命名、RPC 信封与架构红线一致性

- **统一冒号风格能力位（Capability IDs）**：本套件与 `Elysia-Plugins` 语音插件全面采用 `<domain>:<action>` 冒号格式并在 `ctx.permissions` 显式登记：
  - 点歌台（`plugin-jukebox`）：`jukebox:request`、`jukebox:skip`、`jukebox:cancel_own`（默认 `guest`）、`jukebox:manage`（默认 `moderator`）；
  - Live2D（`plugin-live2d`）：`live2d:read`、`live2d:express`（默认 `member`）、`live2d:command.express`、`live2d:manage`（默认 `admin`）；
  - TTS（`Elysia-Plugins/plugin-tts`）：`tts:speak`（默认 `member`，聊天管理指令 `tts:command.speak` 默认 `admin`）。
- **统一 WebUI RPC 信封与严格校验**：全套件 RPC 均使用 Zod v4 `.strict()` 入参/出参契约；列表返回统一采用 `{ items }` 信封（`bililive/getRooms`、`audio/listDevices`、`jukebox/search`、`jukebox/listBlocks`、`jukebox/listPlaylists`、`jukebox/listPlaylistItems`、`jukebox/reorderPlaylistItems`、`liveStudio/listRules`、`liveStudio/listOverlayTokens`；`live2d/listModels` 返回 `{ models }`）；删除类统一采用 `{ isDeleted }`（`jukebox/remove`、`jukebox/deletePlaylist`、`jukebox/removePlaylistItem`、`jukebox/removeBlock`、`liveStudio/deleteRule`），吊销类采用 `{ isRevoked }`（`liveStudio/revokeOverlayToken`）。

全部 6 个插件 100% 遵守 Elysia-AI 的 CI 门禁红线与编码约定（12-repo-and-file-structure.md (`Elysia-AI/docs/10-architecture/12-repo-and-file-structure.md`)、23-errors-logging-and-style.md (`Elysia-AI/docs/20-conventions/23-errors-logging-and-style.md`)）：
1. 严禁直接 `import 'cordis'`（统一从 `@elysia-ai/kernel` 导入）；
2. 严禁 `enum` / 装饰器 / 构造函数参数属性（严格 `erasableSyntaxOnly: true`）；
3. Zod v4 嵌套对象默认值一律使用 `.prefault({})`，严禁 `.default({})`，且配置与 RPC 对象统一启用 `.strict()`；
4. Cordis 事件订阅一律精确字符串键数组，严禁任何通配符 `*`；
5. 密钥（B 站身份码/Cookie/AccessKey、TTS API Key、执行器/渲染器令牌）一律通过 `${secret:...}` 注入并脱敏，严禁明文落库或写回日志。

---

## 五、关联文档

- 总体系统架构与六层红线：10-system-architecture.md (`Elysia-AI/docs/10-architecture/10-system-architecture.md`)、12-repo-and-file-structure.md (`Elysia-AI/docs/10-architecture/12-repo-and-file-structure.md`)
- 插件契约与核心服务登记表：20-plugin-and-service-api.md (`Elysia-AI/docs/20-conventions/20-plugin-and-service-api.md`)、21-events-and-pipeline.md (`Elysia-AI/docs/20-conventions/21-events-and-pipeline.md`)
- 数据库双下划线隔离规范：31-storage-and-migrations.md (`Elysia-AI/docs/30-data/31-storage-and-migrations.md`)
- 路线图中的并行扩展轨道：51-roadmap-and-risks.md (`Elysia-AI/docs/50-engineering/51-roadmap-and-risks.md`)
