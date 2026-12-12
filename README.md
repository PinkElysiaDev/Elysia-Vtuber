# Elysia-Vtuber

Official VTuber & live-streaming plugin suite and C++20 dual-bus audio executor built on top of `Elysia-AI` and `Elysia-Plugins`.

## Components

### Official VTuber Plugins (`plugins/*`)
- `@elysia-ai/plugin-audio` (`plugins/plugin-audio`) — Dual-bus (`music` + `voice`) local audio orchestration, auto-ducking, 30 Hz RMS/Peak telemetry, and C++20 executor supervisor
- `@elysia-ai/adapter-bililive` (`plugins/adapter-bililive`) — Bilibili Live tri-mode (`open` / `hybrid` / `web`) adapter, gift combo aggregation, and 3-layer anti-echo guard (`bililive__sessions`, `bililive__viewer_stats`, `bililive__event_log`)
- `@elysia-ai/plugin-live2d` (`plugins/plugin-live2d`) — Cross-platform WebGL2 Live2D stage hub, lip-sync forwarding, expression/motion/costume control, and `fstat`-confined asset serving
- `@elysia-ai/plugin-jukebox` (`plugins/plugin-jukebox`) — Six-source jukebox, guard/SC priority insertion, dual blocklist, idle playlists, and atomic Now-Playing export (`jukebox__*`)
- `@elysia-ai/plugin-live-studio` (`plugins/plugin-live-studio`) — Zero-token instant rules, adaptive danmaku batching, tri-channel synchronized expression, OBS Browser Source overlays, and 5 Mode B Studio MCP Apps (`live_studio__*`)

### Native Executor (`native/*`)
- `native/audio-executor` — Stateless C++20 dual-bus audio player (`miniaudio` + native Windows Media Foundation / macOS AudioToolbox + optional `ffmpeg` CLI fallback for DASH `.m4s`/`.m4a`/`.opus`)

### Design Docs (`docs/60-vtuber-plugins/`)
- [Suite Overview](docs/60-vtuber-plugins/60-vtuber-suite-overview.md)

## Local Multi-Repository Development

```bash
# 1. Build sibling Elysia-AI and Elysia-Plugins first
cd ../Elysia-AI && pnpm install --frozen-lockfile && pnpm run build && pnpm run build:capabilities-manifest
cd ../Elysia-Plugins && pnpm install --frozen-lockfile && pnpm run build

# 2. Install, build, and verify Elysia-Vtuber (TS + Native C++20)
cd ../Elysia-Vtuber
pnpm install --frozen-lockfile
pnpm run build
pnpm run check
pnpm run test:native
```
