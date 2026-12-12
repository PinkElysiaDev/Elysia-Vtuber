/**
 * Same-origin read-only OBS Browser Source client script served at `/overlay/client.js`.
 *
 * Security invariants:
 * - Zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, or `eval`.
 * - Reads `token` strictly from `location.search` and authenticates WebSocket via
 *   `Sec-WebSocket-Protocol: elysia-overlay.<token>` (never embedding cookies or admin credentials).
 * - Automatic SSE (`/overlay/events`) fallback and capped exponential backoff reconnect.
 * - Updates all 4 views (`danmaku`, `subtitle`, `jukebox`, `status`) via `textContent` / `createElement`.
 */

/** Canonical read-only browser script served at `/overlay/client.js`. */
export const OVERLAY_CLIENT_SCRIPT = `(() => {
  'use strict';

  const MAX_DANMAKU_ITEMS = 50;
  const RECONNECT_BASE_MS = 1000;
  const RECONNECT_MAX_MS = 30000;
  const WS_CLOSE_REVOKED = 4001;
  const PROGRESS_TICK_MS = 500;
  const GUARD_LABELS = { 1: '总督', 2: '提督', 3: '舰长' };

  const root = document.documentElement;
  const view = root.getAttribute('data-overlay-view') || '';
  const params = new URLSearchParams(window.location.search);
  const token = (params.get('token') || '').trim();
  if (!view || !token) return;

  const overlayBase = window.location.pathname.replace(/\\/[^/]+$/, '') || '/overlay';
  let ws = null;
  let sse = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let wsEverOpened = false;
  let useSseFallback = typeof window.WebSocket !== 'function';
  let stopped = false;

  let jukeboxState = null;
  let jukeboxAnchorMs = 0;
  let jukeboxProgressTimer = null;

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (typeof text === 'string') el.textContent = text;
    return el;
  }

  function isSafeHttpsUrl(url) {
    return typeof url === 'string' && url.startsWith('https://');
  }

  function formatFenYuan(priceFen) {
    const fen = Number.isFinite(priceFen) && priceFen > 0 ? Math.trunc(priceFen) : 0;
    if (fen % 100 === 0) return String(fen / 100);
    return (fen / 100).toFixed(2);
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return String(minutes) + ':' + (seconds < 10 ? '0' : '') + String(seconds);
  }

  function buildDanmakuItemNode(item) {
    const li = createEl('li', 'dm-item');
    li.setAttribute('data-kind', String(item.kind || 'danmaku'));
    if (item.id) li.setAttribute('data-id', String(item.id));

    const guardLabel = GUARD_LABELS[item.guardLevel];
    if (guardLabel) {
      li.appendChild(createEl('span', 'dm-guard', guardLabel));
    }
    if (item.medalName) {
      const medalText = String(item.medalName) + 'Lv' + String(item.medalLevel || 0);
      li.appendChild(createEl('span', 'dm-medal', medalText));
    }
    li.appendChild(createEl('span', 'dm-user', String(item.viewerName || '')));
    if (item.priceFen > 0 && (item.kind === 'superchat' || item.kind === 'gift' || item.kind === 'guard')) {
      li.appendChild(createEl('span', 'dm-price', '¥' + formatFenYuan(item.priceFen)));
    }
    li.appendChild(createEl('span', 'dm-text', String(item.text || '')));
    return li;
  }

  function renderDanmakuSnapshot(items) {
    const list = document.getElementById('overlay-danmaku');
    if (!list || !Array.isArray(items)) return;
    const nodes = items.slice(-MAX_DANMAKU_ITEMS).map(buildDanmakuItemNode);
    list.replaceChildren(...nodes);
    list.scrollTop = list.scrollHeight;
  }

  function appendDanmakuItem(item) {
    const list = document.getElementById('overlay-danmaku');
    if (!list || !item || typeof item !== 'object') return;
    list.appendChild(buildDanmakuItemNode(item));
    while (list.children.length > MAX_DANMAKU_ITEMS) {
      if (list.firstElementChild) list.removeChild(list.firstElementChild);
      else break;
    }
    list.scrollTop = list.scrollHeight;
  }

  function renderSubtitle(sub) {
    const box = document.getElementById('overlay-subtitle');
    if (!box || !sub || typeof sub !== 'object') return;
    const isVisible = sub.isVisible === true && Boolean(sub.text);
    box.setAttribute('data-visible', String(isVisible));
    box.setAttribute('data-emotion', sub.emotion ? String(sub.emotion) : '');
    box.textContent = isVisible ? String(sub.text) : '';
  }

  function updateJukeboxProgress() {
    const fill = document.getElementById('jb-progress-fill');
    const timeLabel = document.getElementById('jb-time');
    if (!fill || !timeLabel || !jukeboxState || !jukeboxState.current) return;
    const durationMs = Math.max(0, Number(jukeboxState.current.durationMs) || 0);
    const elapsedMs = jukeboxState.paused ? 0 : Math.max(0, Date.now() - jukeboxAnchorMs);
    const clampedMs = durationMs > 0 ? Math.min(durationMs, elapsedMs) : 0;
    const pct = durationMs > 0 ? Math.min(100, (clampedMs / durationMs) * 100) : 0;
    fill.style.width = pct.toFixed(1) + '%';
    timeLabel.textContent =
      durationMs > 0 ? formatDuration(clampedMs) + ' / ' + formatDuration(durationMs) : '';
  }

  function renderJukebox(snapshot) {
    const box = document.getElementById('overlay-jukebox');
    if (!box || !snapshot || typeof snapshot !== 'object') return;
    const prevTitle = jukeboxState && jukeboxState.current ? jukeboxState.current.title : null;
    const nextTitle = snapshot.current ? snapshot.current.title : null;
    if (prevTitle !== nextTitle || jukeboxAnchorMs === 0) {
      jukeboxAnchorMs = typeof snapshot.updatedAt === 'number' ? snapshot.updatedAt : Date.now();
    }
    jukeboxState = snapshot;
    box.setAttribute('data-paused', String(snapshot.paused === true));

    const currentWrap = createEl('div', 'jb-current');
    if (snapshot.current) {
      if (isSafeHttpsUrl(snapshot.current.coverUrl)) {
        const img = createEl('img', 'jb-cover');
        img.setAttribute('src', snapshot.current.coverUrl);
        img.setAttribute('alt', String(snapshot.current.title || ''));
        currentWrap.appendChild(img);
      }
      const meta = createEl('div', 'jb-meta');
      meta.appendChild(createEl('span', 'jb-title', String(snapshot.current.title || 'Idle')));
      meta.appendChild(createEl('span', 'jb-artist', String(snapshot.current.artist || '')));
      if (snapshot.current.userName) {
        meta.appendChild(createEl('span', 'jb-requester', '点歌: ' + String(snapshot.current.userName)));
      }
      const progressTrack = createEl('div', 'jb-progress');
      const progressFill = createEl('div', 'jb-progress-fill');
      progressFill.id = 'jb-progress-fill';
      progressTrack.appendChild(progressFill);
      meta.appendChild(progressTrack);
      const timeEl = createEl('span', 'jb-time', '');
      timeEl.id = 'jb-time';
      meta.appendChild(timeEl);
      currentWrap.appendChild(meta);
    } else {
      currentWrap.appendChild(createEl('span', 'jb-title', 'Idle'));
    }

    const queueList = createEl('ul', 'jb-queue');
    if (Array.isArray(snapshot.next)) {
      for (const track of snapshot.next) {
        if (!track || typeof track !== 'object') continue;
        const item = createEl('li', 'jb-queue-item');
        const label = String(track.title || '') + (track.artist ? ' - ' + String(track.artist) : '');
        item.appendChild(createEl('span', 'jb-queue-title', label));
        if (track.userName) {
          item.appendChild(createEl('span', 'jb-queue-user', String(track.userName)));
        }
        queueList.appendChild(item);
      }
    }

    box.replaceChildren(currentWrap, queueList);
    updateJukeboxProgress();
    if (jukeboxProgressTimer === null) {
      jukeboxProgressTimer = window.setInterval(updateJukeboxProgress, PROGRESS_TICK_MS);
    }
  }

  function clampMeterPercent(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return '0%';
    return Math.min(100, Math.round(num * 100)) + '%';
  }

  function renderStatus(status) {
    const box = document.getElementById('overlay-status');
    if (!box || !status || typeof status !== 'object') return;
    box.setAttribute('data-live', String(status.isLive === true));
    box.setAttribute('data-ai-paused', String(status.aiPaused === true));

    const badge = createEl('span', 'st-live', status.isLive ? 'LIVE' : 'OFFLINE');
    const online = createEl('span', 'st-online', String(status.onlineCount || 0));
    const emotion = createEl('span', 'st-emotion', status.emotion ? String(status.emotion) : '');
    const meters = createEl('div', 'st-meters');
    const musicBar = createEl('div', 'st-meter-bar');
    const musicFill = createEl('div', 'st-meter-fill st-music');
    musicFill.style.width = clampMeterPercent(status.audioLevels && status.audioLevels.musicRms);
    musicBar.appendChild(musicFill);
    const voiceBar = createEl('div', 'st-meter-bar');
    const voiceFill = createEl('div', 'st-meter-fill st-voice');
    voiceFill.style.width = clampMeterPercent(status.audioLevels && status.audioLevels.voiceRms);
    voiceBar.appendChild(voiceFill);
    meters.appendChild(musicBar);
    meters.appendChild(voiceBar);

    box.replaceChildren(badge, online, emotion, meters);
  }

  function forwardLive2dFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    if (typeof window.__ELYSIA_LIVE2D_APPLY_FRAME__ === 'function') {
      window.__ELYSIA_LIVE2D_APPLY_FRAME__(frame);
      return;
    }
    if (!Array.isArray(window.__ELYSIA_LIVE2D_PENDING_FRAMES__)) {
      window.__ELYSIA_LIVE2D_PENDING_FRAMES__ = [];
    }
    window.__ELYSIA_LIVE2D_PENDING_FRAMES__.push(frame);
    if (frame.type === 'snapshot' && frame.state) {
      const badge = document.getElementById('backend-badge');
      const modelBadge = document.getElementById('model-badge');
      if (badge && frame.state.backend) badge.textContent = String(frame.state.backend);
      if (modelBadge && frame.state.model) {
        modelBadge.textContent = frame.state.model.loaded
          ? 'model: ' + String(frame.state.model.path || '')
          : 'model: idle';
      }
    } else if (frame.type === 'lipSync' && typeof frame.mouthOpenY === 'number') {
      const pct = Math.round(Math.max(0, Math.min(1, frame.mouthOpenY)) * 100);
      const valEl = document.getElementById('mouth-value');
      const fillEl = document.getElementById('mouth-bar-fill');
      if (valEl) valEl.textContent = String(pct) + '%';
      if (fillEl) fillEl.style.width = String(pct) + '%';
    }
  }

  function applySnapshot(snapshot) {
    if (view === 'danmaku') renderDanmakuSnapshot(snapshot);
    else if (view === 'subtitle') renderSubtitle(snapshot);
    else if (view === 'jukebox') renderJukebox(snapshot);
    else if (view === 'status') renderStatus(snapshot);
    else if (view === 'live2d') forwardLive2dFrame({ type: 'snapshot', state: snapshot });
  }

  function handleEnvelope(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') {
      applySnapshot(msg.snapshot);
      return;
    }
    if (msg.type === 'revoked') {
      stopped = true;
      return;
    }
    if (msg.type === 'danmaku.item') appendDanmakuItem(msg.payload);
    else if (msg.type === 'subtitle.show' || msg.type === 'subtitle.clear') renderSubtitle(msg.payload);
    else if (msg.type === 'jukebox.snapshot') renderJukebox(msg.payload);
    else if (msg.type === 'status.update') renderStatus(msg.payload);
    else if (typeof msg.type === 'string' && msg.type.startsWith('live2d.')) {
      forwardLive2dFrame(msg.payload);
    }
  }

  function probeOverlayAuthStatus() {
    if (typeof window.fetch !== 'function') return Promise.resolve(true);
    const probeUrl =
      overlayBase +
      '/snapshot/' +
      encodeURIComponent(view) +
      '?token=' +
      encodeURIComponent(token);
    return window
      .fetch(probeUrl, { method: 'GET', cache: 'no-store' })
      .then((res) => {
        if (res.status === 401 || res.status === 403) {
          stopped = true;
          return false;
        }
        return true;
      })
      .catch(() => true);
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer !== null) return;
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, reconnectAttempt));
    reconnectAttempt += 1;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connectSse() {
    if (stopped || typeof window.EventSource !== 'function') return;
    const url =
      overlayBase +
      '/events?view=' +
      encodeURIComponent(view) +
      '&token=' +
      encodeURIComponent(token);
    const source = new window.EventSource(url);
    sse = source;

    const onEvent = (ev) => {
      reconnectAttempt = 0;
      try {
        handleEnvelope(JSON.parse(ev.data));
      } catch {
        // Ignore malformed server frames.
      }
    };
    source.addEventListener('hello', onEvent);
    source.addEventListener('danmaku.item', onEvent);
    source.addEventListener('subtitle.show', onEvent);
    source.addEventListener('subtitle.clear', onEvent);
    source.addEventListener('jukebox.snapshot', onEvent);
    source.addEventListener('status.update', onEvent);
    source.addEventListener('live2d.snapshot', onEvent);
    source.addEventListener('live2d.lipSync', onEvent);
    source.addEventListener('live2d.expression', onEvent);
    source.addEventListener('live2d.motion', onEvent);
    source.addEventListener('live2d.subtitle', onEvent);
    source.addEventListener('live2d.stage', onEvent);
    source.addEventListener('revoked', () => {
      stopped = true;
      source.close();
      if (sse === source) sse = null;
    });
    source.onerror = () => {
      source.close();
      if (sse === source) sse = null;
      if (stopped) return;
      void probeOverlayAuthStatus().then((isStillValid) => {
        if (isStillValid && !stopped) scheduleReconnect();
      });
    };
  }

  function connectWs() {
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = wsProto + '//' + window.location.host + overlayBase + '/ws?view=' + encodeURIComponent(view);
    let socket;
    try {
      socket = new window.WebSocket(wsUrl, ['elysia-overlay.' + token]);
    } catch {
      useSseFallback = true;
      connectSse();
      return;
    }
    ws = socket;

    socket.onopen = () => {
      wsEverOpened = true;
      reconnectAttempt = 0;
    };
    socket.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      try {
        handleEnvelope(JSON.parse(ev.data));
      } catch {
        // Ignore malformed server frames.
      }
    };
    socket.onclose = (ev) => {
      if (ws === socket) ws = null;
      if (ev && ev.code === WS_CLOSE_REVOKED) {
        stopped = true;
        return;
      }
      void probeOverlayAuthStatus().then((isStillValid) => {
        if (!isStillValid || stopped) return;
        if (!wsEverOpened) {
          useSseFallback = true;
          connectSse();
          return;
        }
        scheduleReconnect();
      });
    };
    socket.onerror = () => {
      if (socket.readyState === window.WebSocket.OPEN || socket.readyState === window.WebSocket.CONNECTING) {
        socket.close();
      }
    };
  }

  function connect() {
    if (stopped) return;
    if (useSseFallback) connectSse();
    else connectWs();
  }

  window.addEventListener('beforeunload', () => {
    stopped = true;
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    if (jukeboxProgressTimer !== null) window.clearInterval(jukeboxProgressTimer);
    if (ws) ws.close();
    if (sse) sse.close();
  });

  connect();
})();
`
