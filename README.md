# Elysia-Vtuber

Official VTuber & live-streaming plugin suite and C++20 dual-bus audio executor built on top of [Elysia-AI](../Elysia-AI/README.md) and [Elysia-Plugins](../Elysia-Plugins/README.md).

## Components

### Official VTuber Plugins (`plugins/*`)
- `@elysia-ai/plugin-audio` (`plugins/plugin-audio`) — Dual-bus (`music` + `voice`) local audio orchestration, auto-ducking, 30 Hz RMS/Peak telemetry, and C++20 executor supervisor
- `@elysia-ai/plugin-adapter-bililive` (`plugins/adapter-bililive`) — Bilibili Live tri-mode (`open` / `hybrid` / `web`) adapter, gift combo aggregation, and 3-layer anti-echo guard (`bililive__sessions`, `bililive__viewer_stats`, `bililive__event_log`)
- `@elysia-ai/plugin-live2d` (`plugins/plugin-live2d`) — Cross-platform WebGL2 Live2D stage hub with automatic backend fetching & atomic disk caching of `live2dcubismcore.min.js` into `data/live2d_sdk/` (offline fallback to `webgl-preview`, zero proprietary SDK committed), lip-sync forwarding, expression/motion/costume control, per-socket WS rate limiting, and `fstat`-confined asset serving
- `@elysia-ai/plugin-jukebox` (`plugins/plugin-jukebox`) — Six-source jukebox, guard/SC priority insertion, dual blocklist, idle playlists, and atomic Now-Playing export (`jukebox__*`)
- `@elysia-ai/plugin-live-studio` (`plugins/plugin-live-studio`) — Zero-token instant rules, adaptive danmaku batching, tri-channel synchronized expression, OBS Browser Source overlays, dynamic WebUI 2.0 sidebar navigation registration, and 5 Mode B Studio MCP Apps (`live_studio__*`)

### Native Executor (`native/*`)
- `native/audio-executor` — Stateless C++20 dual-bus audio player (`miniaudio` + native Windows Media Foundation / macOS AudioToolbox + optional `ffmpeg` CLI fallback for DASH `.m4s`/`.m4a`/`.opus`)

### Design Docs (`docs/60-vtuber-plugins/`)
- [Suite Overview](docs/60-vtuber-plugins/60-vtuber-suite-overview.md)
- Multi-channel TTS (`@elysia-ai/plugin-tts`) lives in `Elysia-Plugins/docs/65-plugin-tts.md`

## Local Multi-Repository Development

This repository links against sibling `../Elysia-AI` and `../Elysia-Plugins` via live `link:` symlinks by default (`scripts/ensure-built.mjs` automatically verifies sibling build freshness before typecheck/test):

```bash
# 1. Build sibling Elysia-AI and Elysia-Plugins first
cd ../Elysia-AI && pnpm install --frozen-lockfile && pnpm run build && pnpm run build:capabilities-manifest
cd ../Elysia-Plugins && pnpm install --frozen-lockfile && pnpm run build && pnpm run build:capabilities-manifest

# 2. Install, build, and verify Elysia-Vtuber (TS + Native C++20 + WebGL2 E2E)
cd ../Elysia-Vtuber
pnpm install --frozen-lockfile
pnpm run build
pnpm run check
pnpm run test:native
pnpm run test:e2e
```

To switch between local `link:` sibling links and npm semver ranges (`^0.1.0`) for publishing:

```bash
pnpm run switch:semver -- --dry-run
pnpm run switch:link
```

## License

Licensed under the [Apache License 2.0](LICENSE). Third-party native library notices are documented in [native/third_party/THIRD_PARTY_NOTICES.md](native/third_party/THIRD_PARTY_NOTICES.md).
