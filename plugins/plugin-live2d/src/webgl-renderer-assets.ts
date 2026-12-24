/**
 * Self-contained browser/OBS WebGL2 Live2D client HTML & ES-module script assets
 * served by {@link Live2dWebglHub} under `/public/plugin-live2d` (and embeddable
 * inside `plugin-live-studio`'s `/overlay/live2d` OBS Browser Source).
 *
 * Strictly zero inline `<script>` tags so hardened CSP (`script-src 'self' 'wasm-unsafe-eval'`)
 * works across modern Chromium/OBS/Firefox/Safari browsers.
 *
 * Rendering honesty contract:
 * - When `state.sdkAvailable === true`, loads same-origin `./sdk/live2dcubismcore.min.js`,
 *   instantiates `Live2DCubismCore.Moc` + `Live2DCubismCore.Model`, binds model textures,
 *   drives `ParamMouthOpenY` + `.exp3.json` expression parameters + breathing/wind physics,
 *   and draws sorted Cubism drawables via WebGL2 shaders (`backend: 'webgl-cubism'`).
 * - When `state.sdkAvailable === false`, renders the validated model texture on a real
 *   WebGL2 quad (with breathing/wind sway & transform), animated 30Hz mouth-open meter,
 *   active expression/motion pill, and live subtitle overlay (`backend: 'webgl-preview'`).
 */

const DEFAULT_RENDERER_SCRIPT_PATH = './renderer.js'
const DEFAULT_BASE_PATH = '.'
const HTML_ATTR_UNSAFE_PATTERN = /["<>]/g

/** Hardened Content-Security-Policy header for the WebGL Live2D browser/OBS document. */
export const LIVE2D_WEBGL_CSP_HEADER =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; frame-ancestors 'self' obs:; base-uri 'none'; form-action 'none'"

/**
 * Render the zero-inline-script HTML document for the WebGL Live2D stage.
 *
 * @param scriptPath - Same-origin script URL (defaults to `'./renderer.js'`).
 * @param basePath - Asset/API base path attached to `<body data-base-path="...">`.
 * @returns Escaped HTML5 document string.
 */
export function buildLive2dWebglHtml(
  scriptPath: string = DEFAULT_RENDERER_SCRIPT_PATH,
  basePath: string = DEFAULT_BASE_PATH,
): string {
  const safeScript = scriptPath.replace(HTML_ATTR_UNSAFE_PATTERN, '')
  const safeBase = basePath.replace(HTML_ATTR_UNSAFE_PATTERN, '')
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Elysia Live2D · WebGL Stage</title>
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: transparent;
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      color: #f8fafc;
      user-select: none;
    }
    #stage {
      position: relative;
      width: 100vw;
      height: 100vh;
      overflow: hidden;
      background-size: cover;
      background-position: center;
    }
    #live2d-canvas {
      display: block;
      width: 100%;
      height: 100%;
    }
    #hud {
      position: absolute;
      top: 10px;
      left: 10px;
      display: flex;
      gap: 6px;
      align-items: center;
      flex-wrap: wrap;
      pointer-events: none;
      font-size: 12px;
    }
    .badge {
      padding: 3px 8px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.35);
      backdrop-filter: blur(6px);
      white-space: nowrap;
    }
    #mouth-meter-wrap {
      position: absolute;
      right: 12px;
      bottom: 12px;
      width: 110px;
      padding: 6px 8px;
      border-radius: 8px;
      background: rgba(15, 23, 42, 0.72);
      border: 1px solid rgba(148, 163, 184, 0.3);
      pointer-events: none;
      font-size: 11px;
    }
    #mouth-bar-track {
      margin-top: 4px;
      width: 100%;
      height: 6px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.25);
      overflow: hidden;
    }
    #mouth-bar-fill {
      width: 0%;
      height: 100%;
      background: linear-gradient(90deg, #38bdf8, #a78bfa);
      transition: width 30ms linear;
    }
    #subtitle {
      position: absolute;
      left: 50%;
      bottom: 48px;
      transform: translateX(-50%);
      max-width: 82vw;
      padding: 8px 16px;
      border-radius: 12px;
      background: rgba(15, 23, 42, 0.84);
      border: 1px solid rgba(196, 181, 253, 0.45);
      font-size: 18px;
      font-weight: 600;
      line-height: 1.4;
      text-align: center;
      text-shadow: 0 1px 2px rgba(0, 0, 0, 0.75);
      pointer-events: none;
      opacity: 0;
      transition: opacity 160ms ease;
    }
    #subtitle.visible { opacity: 1; }
  </style>
</head>
<body data-base-path="${safeBase}">
  <main id="stage" data-backend="webgl-preview">
    <canvas id="live2d-canvas" aria-label="Elysia Live2D WebGL Canvas"></canvas>
    <div id="hud">
      <span id="backend-badge" class="badge">webgl-preview</span>
      <span id="model-badge" class="badge">model: idle</span>
      <span id="expr-badge" class="badge" hidden></span>
      <span id="fps-badge" class="badge" hidden>0 fps</span>
    </div>
    <div id="mouth-meter-wrap" aria-label="Lip Sync Meter">
      <div>Mouth <span id="mouth-value">0%</span></div>
      <div id="mouth-bar-track"><div id="mouth-bar-fill"></div></div>
    </div>
    <div id="subtitle" role="status" aria-live="polite"></div>
  </main>
  <script type="module" src="${safeScript}"></script>
</body>
</html>
`
}

/**
 * Self-contained ES module WebGL2 Live2D renderer client served at `/public/plugin-live2d/renderer.js`.
 */
export const LIVE2D_WEBGL_RENDERER_SCRIPT = `(() => {
  'use strict';

  const stageEl = document.getElementById('stage');
  const canvas = document.getElementById('live2d-canvas');
  const backendBadge = document.getElementById('backend-badge');
  const modelBadge = document.getElementById('model-badge');
  const exprBadge = document.getElementById('expr-badge');
  const fpsBadge = document.getElementById('fps-badge');
  const mouthValueEl = document.getElementById('mouth-value');
  const mouthBarFillEl = document.getElementById('mouth-bar-fill');
  const subtitleEl = document.getElementById('subtitle');

  const queryParams = new URLSearchParams(window.location.search);
  const authToken = queryParams.get('token') || '';
  const isHudHidden = queryParams.get('hud') === '0';
  const rawBase = document.body.dataset.basePath || '.';
  const basePath = rawBase === '.' ? window.location.pathname.replace(/\\/[^/]*$/, '') : rawBase.replace(/\\/$/, '');

  if (isHudHidden) {
    const hud = document.getElementById('hud');
    const meter = document.getElementById('mouth-meter-wrap');
    if (hud) hud.style.display = 'none';
    if (meter) meter.style.display = 'none';
  }

  const BACKEND_WEBGL_CUBISM = 'webgl-cubism';
  const BACKEND_WEBGL_PREVIEW = 'webgl-preview';
  const BACKEND_AUTH_REVOKED = 'auth-revoked';
  const MODEL_ASSET_URL_PREFIX = '/assets/model/';
  const BG_ASSET_URL_PREFIX = '/assets/bg/';
  const SDK_CORE_URL_PATH = '/sdk/live2dcubismcore.min.js';
  const MODEL_LOAD_WARN_PREFIX = '[Elysia Live2D] model asset load failed:';
  const INITIAL_RECONNECT_DELAY_MS = 800;
  const MAX_RECONNECT_DELAY_MS = 10000;
  const WS_CLOSE_UNAUTHORIZED = 4001;
  const WS_CLOSE_ABNORMAL = 1006;
  const HTTP_STATUS_UNAUTHORIZED = 401;
  const HTTP_STATUS_FORBIDDEN = 403;
  const MS_PER_SECOND = 1000;
  const PERCENT_SCALE = 100;
  const FPS_WINDOW_MS = 1000;
  const FPS_REPORT_DELTA = 2;
  const MIN_ZOOM_SCALE = 0.2;
  const MAX_ZOOM_SCALE = 5.0;
  const ZOOM_IN_FACTOR = 1.05;
  const ZOOM_OUT_FACTOR = 0.95;
  const DEFAULT_FADE_SEC = 0.25;
  const MAX_CANVAS_DPR = 2;
  const MIN_OPACITY_THRESHOLD = 0.001;
  const MIN_TIME_DELTA_EPSILON = 1e-4;
  const MIN_CANVAS_ASPECT = 0.25;
  const RETRY_BACKOFF_FACTOR = 2;
  const BASE_TEXTURE_UNIT = 0;
  const MASK_TEXTURE_UNIT = 1;
  const MASK_MODE_NONE = 0;
  const MASK_MODE_NORMAL = 1;
  const MASK_MODE_INVERTED = -1;
  const RGBA_COMPONENTS = 4;
  const VERTEX_COMPONENTS_2D = 2;
  const CLIP_SPACE_SPAN = 2;
  const DEFAULT_MODEL_UNIT_SIZE = 2;
  const HALF_DIVISOR = 2;
  const DEFAULT_OPACITY = 1.0;
  const DEFAULT_MULTIPLY_COLOR = [1, 1, 1, 1];
  const DEFAULT_SCREEN_COLOR = [0, 0, 0, 0];
  const BREATH_CENTER_VALUE = 0.5;
  const BREATH_AMPLITUDE = 0.5;
  const HEX_RADIX = 16;
  const DEFAULT_BG_HEX = '#000000';
  const SCALE_DECIMAL_PLACES = 3;
  const PARAM_MOUTH_OPEN_Y = 'ParamMouthOpenY';
  const PARAM_BREATH = 'ParamBreath';
  const PARAM_ANGLE_Z = 'ParamAngleZ';
  const SHADER_COMPILE_WARN_PREFIX = '[Elysia Live2D] shader compile failed:';
  const SHADER_LINK_WARN_PREFIX = '[Elysia Live2D] shader link failed:';
  const WEBGL_CONTEXT_OPTIONS = {
    alpha: true,
    premultipliedAlpha: true,
    antialias: true,
    preserveDrawingBuffer: true,
  };
  const PREVIEW_QUAD_VERTICES = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
  const PREVIEW_QUAD_UVS = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
  const PREVIEW_QUAD_INDICES = new Uint16Array([0, 1, 2, 2, 1, 3]);
  const VERTEX_SHADER_SOURCE = [
    'attribute vec2 aPos;',
    'attribute vec2 aUv;',
    'uniform vec2 uScale;',
    'uniform vec2 uOffset;',
    'varying vec2 vUv;',
    'void main() {',
    '  vUv = aUv;',
    '  gl_Position = vec4(aPos * uScale + uOffset, 0.0, 1.0);',
    '}',
  ].join('\\n');
  const FRAGMENT_SHADER_SOURCE = [
    'precision mediump float;',
    'varying vec2 vUv;',
    'uniform sampler2D uTex;',
    'uniform sampler2D uMaskTex;',
    'uniform vec2 uViewportSize;',
    'uniform int uMaskMode;',
    'uniform float uOpacity;',
    'uniform vec4 uMultiplyColor;',
    'uniform vec4 uScreenColor;',
    'void main() {',
    '  vec4 texColor = texture2D(uTex, vUv);',
    '  texColor.rgb = texColor.rgb * uMultiplyColor.rgb;',
    '  texColor.rgb = (texColor.rgb + uScreenColor.rgb * texColor.a) - (texColor.rgb * uScreenColor.rgb);',
    '  float maskWeight = 1.0;',
    '  if (uMaskMode != 0) {',
    '    float maskAlpha = texture2D(uMaskTex, gl_FragCoord.xy / uViewportSize).a;',
    '    maskWeight = uMaskMode < 0 ? (1.0 - maskAlpha) : maskAlpha;',
    '  }',
    '  gl_FragColor = texColor * (uOpacity * maskWeight);',
    '}',
  ].join('\\n');
  const CUBISM_BREATH_FREQ = 1.8;
  const CUBISM_WIND_ANGLE_GAIN = 8;
  const CUBISM_SWAY_ANGLE_FREQ = 1.1;
  const CUBISM_SWAY_ANGLE_AMP = 2;
  const PREVIEW_BASE_SCALE_RATIO = 0.78;
  const PREVIEW_BREATH_AMPLITUDE = 0.015;
  const PREVIEW_BREATH_FREQ = 2.2;
  const PREVIEW_MOUTH_PULSE_GAIN = 0.04;
  const PREVIEW_SWAY_FREQ = 1.4;
  const PREVIEW_SWAY_AMPLITUDE = 0.01;
  const PREVIEW_WIND_GAIN = 0.04;
  const MOTION_MIN_SEGMENT_POINTS = 4;
  const MOTION_BEZIER_STRIDE = 7;
  const MOTION_LINEAR_STRIDE = 3;
  const MOTION_SEG_BEZIER = 1;
  const MOTION_SEG_STEPPED = 2;
  const MOTION_SEG_INVERSE_STEPPED = 3;
  const CUBISM_FLAG_ADDITIVE = 0x01;
  const CUBISM_FLAG_MULTIPLICATIVE = 0x02;
  const CUBISM_FLAG_DOUBLE_SIDED = 0x04;
  const CUBISM_FLAG_INVERTED_MASK = 0x08;
  const CUBISM_DYNAMIC_FLAG_VISIBLE = 0x01;
  const CUBISM_WASM_READY_TIMEOUT_MS = 10000;
  const CUBISM_WASM_POLL_INTERVAL_MS = 10;
  const MAX_MODEL_LOAD_RETRIES = 3;
  const INITIAL_MODEL_RETRY_MS = 600;

  let currentState = null;
  let activeBackend = BACKEND_WEBGL_PREVIEW;
  let ws = null;
  let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
  let reconnectTimer = null;
  let isRevoked = false;
  let loadedModelKey = '';
  let loadingModelKey = '';
  let isModelLoading = false;
  let hasSettledBackend = false;
  let lastBackendFailureReason = '';
  let modelLoadGeneration = 0;
  let modelRetryTimer = null;
  let modelRetryCount = 0;
  let cubismCorePromise = null;
  let cubismMoc = null;
  let cubismModel = null;
  let cubismTextures = [];
  let previewTexture = null;
  let previewAspect = 1;
  let activeExpressionParams = null;
  let loadedExpressionKey = '';
  let activeMotionDoc = null;
  let activeMotionStartMs = 0;
  let loadedMotionKey = '';
  let fpsFrameCount = 0;
  let fpsWindowStart = performance.now();
  let lastReportedFps = 0;
  let gl = null;
  let isWebgl2Context = false;
  let shaderProgram = null;
  let posBuffer = null;
  let uvBuffer = null;
  let idxBuffer = null;
  let maskFbo = null;
  let maskColorTex = null;
  let maskFboWidth = 0;
  let maskFboHeight = 0;
  let aPosLoc = -1;
  let aUvLoc = -1;
  let uScaleLoc = null;
  let uOffsetLoc = null;
  let uOpacityLoc = null;
  let uMultiplyColorLoc = null;
  let uScreenColorLoc = null;
  let uTexLoc = null;
  let uMaskTexLoc = null;
  let uViewportSizeLoc = null;
  let uMaskModeLoc = null;
  let isDraggingCanvas = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOriginOffsetX = 0;
  let dragOriginOffsetY = 0;

  function appendAuthToken(relativePath) {
    const normalizedPath = relativePath.startsWith('/') ? relativePath : '/' + relativePath;
    const url = new URL(basePath + normalizedPath, window.location.origin);
    if (authToken) url.searchParams.set('token', authToken);
    return url.toString();
  }

  function encodeAssetRelPath(relPath) {
    return relPath.split('/').map((segment) => encodeURIComponent(segment)).join('/');
  }

  function buildModelAssetUrl(relPath) {
    return appendAuthToken(MODEL_ASSET_URL_PREFIX + encodeAssetRelPath(relPath));
  }

  function formatErrorMessage(err) {
    return err instanceof Error ? err.message : String(err);
  }

  function sendWsJson(payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {}
  }

  function updateMouthMeterDom(mouthOpenY) {
    const mouthPercent = Math.round(Math.max(0, Math.min(1, mouthOpenY || 0)) * PERCENT_SCALE);
    mouthValueEl.textContent = String(mouthPercent) + '%';
    mouthBarFillEl.style.width = String(mouthPercent) + '%';
  }

  function compileShader(type, source) {
    const shader = gl.createShader(type);
    if (!shader) return null;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      console.warn(SHADER_COMPILE_WARN_PREFIX, gl.getShaderInfoLog(shader) || '');
      gl.deleteShader(shader);
      return null;
    }
    return shader;
  }

  function createLinkedProgram(vertexSource, fragmentSource) {
    const vertexShader = compileShader(gl.VERTEX_SHADER, vertexSource);
    if (!vertexShader) return null;
    const fragmentShader = compileShader(gl.FRAGMENT_SHADER, fragmentSource);
    if (!fragmentShader) {
      gl.deleteShader(vertexShader);
      return null;
    }
    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vertexShader);
      gl.deleteShader(fragmentShader);
      return null;
    }
    gl.attachShader(program, vertexShader);
    gl.attachShader(program, fragmentShader);
    gl.linkProgram(program);
    gl.deleteShader(vertexShader);
    gl.deleteShader(fragmentShader);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn(SHADER_LINK_WARN_PREFIX, gl.getProgramInfoLog(program) || '');
      gl.deleteProgram(program);
      return null;
    }
    return program;
  }

  function resetShaderLocations() {
    aPosLoc = -1;
    aUvLoc = -1;
    uScaleLoc = null;
    uOffsetLoc = null;
    uOpacityLoc = null;
    uMultiplyColorLoc = null;
    uScreenColorLoc = null;
    uTexLoc = null;
    uMaskTexLoc = null;
    uViewportSizeLoc = null;
    uMaskModeLoc = null;
  }

  function initWebgl() {
    const webgl2Context = canvas.getContext('webgl2', WEBGL_CONTEXT_OPTIONS);
    isWebgl2Context = Boolean(webgl2Context);
    gl = webgl2Context || canvas.getContext('webgl', WEBGL_CONTEXT_OPTIONS);
    if (!gl) {
      shaderProgram = null;
      resetShaderLocations();
      return;
    }

    shaderProgram = createLinkedProgram(VERTEX_SHADER_SOURCE, FRAGMENT_SHADER_SOURCE);
    if (!shaderProgram) {
      resetShaderLocations();
      return;
    }

    aPosLoc = gl.getAttribLocation(shaderProgram, 'aPos');
    aUvLoc = gl.getAttribLocation(shaderProgram, 'aUv');
    uScaleLoc = gl.getUniformLocation(shaderProgram, 'uScale');
    uOffsetLoc = gl.getUniformLocation(shaderProgram, 'uOffset');
    uOpacityLoc = gl.getUniformLocation(shaderProgram, 'uOpacity');
    uMultiplyColorLoc = gl.getUniformLocation(shaderProgram, 'uMultiplyColor');
    uScreenColorLoc = gl.getUniformLocation(shaderProgram, 'uScreenColor');
    uTexLoc = gl.getUniformLocation(shaderProgram, 'uTex');
    uMaskTexLoc = gl.getUniformLocation(shaderProgram, 'uMaskTex');
    uViewportSizeLoc = gl.getUniformLocation(shaderProgram, 'uViewportSize');
    uMaskModeLoc = gl.getUniformLocation(shaderProgram, 'uMaskMode');

    posBuffer = gl.createBuffer();
    uvBuffer = gl.createBuffer();
    idxBuffer = gl.createBuffer();
  }

  function sendTelemetryNow() {
    const payload = { type: 'client.telemetry', fps: lastReportedFps, backend: activeBackend };
    if (
      activeBackend === BACKEND_WEBGL_PREVIEW &&
      currentState &&
      currentState.sdkAvailable &&
      lastBackendFailureReason
    ) {
      payload.reason = lastBackendFailureReason;
    }
    sendWsJson(payload);
  }

  function parseMotion3Json(rawJson) {
    if (!rawJson || typeof rawJson !== 'object' || !Array.isArray(rawJson.Curves)) return null;
    const meta = rawJson.Meta || {};
    const curves = [];
    for (const rawCurve of rawJson.Curves) {
      if (!rawCurve || typeof rawCurve.Target !== 'string' || typeof rawCurve.Id !== 'string' || !Array.isArray(rawCurve.Segments) || rawCurve.Segments.length < 2) continue;
      curves.push({
        target: rawCurve.Target,
        id: rawCurve.Id,
        fadeInTime: typeof rawCurve.FadeInTime === 'number' && rawCurve.FadeInTime >= 0 ? rawCurve.FadeInTime : null,
        fadeOutTime: typeof rawCurve.FadeOutTime === 'number' && rawCurve.FadeOutTime >= 0 ? rawCurve.FadeOutTime : null,
        segments: rawCurve.Segments,
      });
    }
    return {
      duration: typeof meta.Duration === 'number' && meta.Duration > 0 ? meta.Duration : 0,
      isLoop: meta.Loop === true,
      fadeInTime: typeof meta.FadeInTime === 'number' && meta.FadeInTime >= 0 ? meta.FadeInTime : DEFAULT_FADE_SEC,
      fadeOutTime: typeof meta.FadeOutTime === 'number' && meta.FadeOutTime >= 0 ? meta.FadeOutTime : DEFAULT_FADE_SEC,
      curves,
    };
  }

  function evaluateMotionCurve(segments, timeSec) {
    const startTime = segments[0] || 0;
    const startVal = segments[1] || 0;
    if (segments.length < MOTION_MIN_SEGMENT_POINTS || timeSec <= startTime) return startVal;
    let prevTime = startTime;
    let prevVal = startVal;
    let i = 2;
    while (i < segments.length) {
      const segType = segments[i];
      if (segType === MOTION_SEG_BEZIER) {
        if (i + MOTION_BEZIER_STRIDE > segments.length) break;
        const cy1 = segments[i + 2];
        const cy2 = segments[i + 4];
        const endTime = segments[i + 5];
        const endVal = segments[i + 6];
        if (timeSec <= endTime) {
          const t = Math.max(0, Math.min(1, (timeSec - prevTime) / Math.max(MIN_TIME_DELTA_EPSILON, endTime - prevTime)));
          const u = 1 - t;
          return u * u * u * prevVal + 3 * u * u * t * cy1 + 3 * u * t * t * cy2 + t * t * t * endVal;
        }
        prevTime = endTime;
        prevVal = endVal;
        i += MOTION_BEZIER_STRIDE;
        continue;
      }
      if (i + MOTION_LINEAR_STRIDE > segments.length) break;
      const endTime = segments[i + 1];
      const endVal = segments[i + 2];
      if (timeSec <= endTime) {
        if (segType === MOTION_SEG_STEPPED) return prevVal;
        if (segType === MOTION_SEG_INVERSE_STEPPED) return endVal;
        const t = Math.max(0, Math.min(1, (timeSec - prevTime) / Math.max(MIN_TIME_DELTA_EPSILON, endTime - prevTime)));
        return prevVal + (endVal - prevVal) * t;
      }
      prevTime = endTime;
      prevVal = endVal;
      i += MOTION_LINEAR_STRIDE;
    }
    return prevVal;
  }

  async function syncMotionAsset() {
    const motionName = currentState && currentState.assets ? currentState.activeMotion : '';
    const motionRel = motionName && currentState.assets.motionFiles
      ? currentState.assets.motionFiles[motionName]
      : '';
    if (!motionRel) {
      activeMotionDoc = null;
      loadedMotionKey = '';
      return;
    }
    const key = currentState.assets.relativeModelPath + '::' + motionName;
    if (key === loadedMotionKey && activeMotionDoc) {
      activeMotionStartMs = performance.now();
      return;
    }
    loadedMotionKey = key;
    try {
      const response = await fetch(buildModelAssetUrl(motionRel));
      if (!response.ok) return;
      activeMotionDoc = parseMotion3Json(await response.json());
      activeMotionStartMs = performance.now();
    } catch {
      activeMotionDoc = null;
    }
  }

  function resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, MAX_CANVAS_DPR);
    const width = Math.max(1, Math.floor(canvas.clientWidth * dpr));
    const height = Math.max(1, Math.floor(canvas.clientHeight * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      if (gl) gl.viewport(0, 0, width, height);
    }
  }

  function isPowerOfTwoDimension(value) {
    return value > 0 && (value & (value - 1)) === 0;
  }

  function configureClampedTexture(minFilter) {
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, minFilter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  function uploadImageToTexture(image) {
    if (!gl) return null;
    const texture = gl.createTexture();
    if (!texture) return null;
    // Always bind base uploads on TEXTURE0 so asynchronous loads never clobber TEXTURE1 mask state.
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // Premultiply Straight-Alpha PNGs before texImage2D and generateMipmap so mip levels do not bleed dark alpha=0 fringes.
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    const imageWidth = image.naturalWidth || image.width || 0;
    const imageHeight = image.naturalHeight || image.height || 0;
    if (isWebgl2Context || (isPowerOfTwoDimension(imageWidth) && isPowerOfTwoDimension(imageHeight))) {
      gl.generateMipmap(gl.TEXTURE_2D);
      configureClampedTexture(gl.LINEAR_MIPMAP_LINEAR);
    } else {
      configureClampedTexture(gl.LINEAR);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
    return texture;
  }

  function loadImageElement(url) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.crossOrigin = 'anonymous';
      image.onload = () => {
        if (typeof image.decode === 'function') {
          image.decode().then(() => resolve(image), () => resolve(image));
          return;
        }
        resolve(image);
      };
      image.onerror = () => reject(new Error('Failed to load texture image'));
      image.src = url;
    });
  }

  function clearModelRetryTimer() {
    if (modelRetryTimer !== null) {
      clearTimeout(modelRetryTimer);
      modelRetryTimer = null;
    }
  }

  function scheduleModelLoadRetry() {
    clearModelRetryTimer();
    const delayMs = INITIAL_MODEL_RETRY_MS * Math.pow(RETRY_BACKOFF_FACTOR, modelRetryCount);
    modelRetryCount += 1;
    modelRetryTimer = setTimeout(() => {
      modelRetryTimer = null;
      void loadModelAssetsIfChanged();
    }, delayMs);
  }

  function waitForCubismWasmReady(core) {
    // Lightweight unit/E2E stubs omit Version.csmGetVersion and are synchronously ready.
    if (!core || !core.Version || typeof core.Version.csmGetVersion !== 'function') {
      return Promise.resolve(core);
    }
    const deadlineMs = performance.now() + CUBISM_WASM_READY_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      function probe() {
        try {
          if (core.Version.csmGetVersion() > 0) {
            resolve(core);
            return;
          }
        } catch {}
        if (performance.now() >= deadlineMs) {
          reject(new Error('Live2DCubismCore WASM initialization timed out'));
          return;
        }
        setTimeout(probe, CUBISM_WASM_POLL_INTERVAL_MS);
      }
      probe();
    });
  }

  function ensureCubismCoreLoaded() {
    if (cubismCorePromise) return cubismCorePromise;
    if (window.Live2DCubismCore) {
      cubismCorePromise = waitForCubismWasmReady(window.Live2DCubismCore).catch((err) => {
        cubismCorePromise = null;
        throw err;
      });
      return cubismCorePromise;
    }
    cubismCorePromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = appendAuthToken(SDK_CORE_URL_PATH);
      script.async = true;
      script.onload = () => {
        if (!window.Live2DCubismCore) {
          cubismCorePromise = null;
          script.remove();
          reject(new Error('live2dcubismcore.min.js loaded without Live2DCubismCore global'));
          return;
        }
        waitForCubismWasmReady(window.Live2DCubismCore).then(resolve, (err) => {
          cubismCorePromise = null;
          script.remove();
          reject(err);
        });
      };
      script.onerror = () => {
        cubismCorePromise = null;
        script.remove();
        reject(new Error('Failed to load live2dcubismcore.min.js'));
      };
      document.head.appendChild(script);
    });
    return cubismCorePromise;
  }

  function releaseTextureList(textures) {
    if (!gl) return;
    for (const texture of textures) gl.deleteTexture(texture);
  }

  function releaseCubismPair(model, moc) {
    if (model && typeof model.release === 'function') {
      try { model.release(); } catch {}
    }
    // Release Moc WASM allocation after Model so fixed Cubism heap does not exhaust on reload.
    if (moc && typeof moc._release === 'function') {
      try { moc._release(); } catch {}
    }
  }

  function resetMaskFramebufferRefs() {
    maskFbo = null;
    maskColorTex = null;
    maskFboWidth = 0;
    maskFboHeight = 0;
  }

  function releaseMaskFramebuffer() {
    if (gl) {
      if (maskFbo) gl.deleteFramebuffer(maskFbo);
      if (maskColorTex) gl.deleteTexture(maskColorTex);
    }
    resetMaskFramebufferRefs();
  }

  function ensureMaskFramebuffer(width, height) {
    if (!gl || width <= 0 || height <= 0) return false;
    if (maskFbo && maskColorTex && maskFboWidth === width && maskFboHeight === height) {
      return true;
    }
    releaseMaskFramebuffer();
    const nextTexture = gl.createTexture();
    const nextFbo = gl.createFramebuffer();
    if (!nextTexture || !nextFbo) {
      if (nextTexture) gl.deleteTexture(nextTexture);
      if (nextFbo) gl.deleteFramebuffer(nextFbo);
      return false;
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, nextTexture);
    // Allocating an empty FBO color attachment with null ignores UNPACK_* pixelStorei flags per WebGL spec.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    configureClampedTexture(gl.LINEAR);
    gl.bindTexture(gl.TEXTURE_2D, null);

    gl.bindFramebuffer(gl.FRAMEBUFFER, nextFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, nextTexture, 0);
    const isComplete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (!isComplete) {
      gl.deleteFramebuffer(nextFbo);
      gl.deleteTexture(nextTexture);
      return false;
    }
    maskFbo = nextFbo;
    maskColorTex = nextTexture;
    maskFboWidth = width;
    maskFboHeight = height;
    return true;
  }

  function releaseActiveGpuTextures() {
    if (gl) {
      releaseTextureList(cubismTextures);
      if (previewTexture) gl.deleteTexture(previewTexture);
    }
    previewTexture = null;
    cubismTextures = [];
    releaseMaskFramebuffer();
    releaseCubismPair(cubismModel, cubismMoc);
    cubismModel = null;
    cubismMoc = null;
  }

  async function syncExpressionAsset() {
    if (!currentState || !currentState.assets || !currentState.model.currentExpression) {
      activeExpressionParams = null;
      loadedExpressionKey = '';
      return;
    }
    const exprName = currentState.model.currentExpression;
    const exprRel = currentState.assets.expressionFiles[exprName];
    const key = currentState.assets.relativeModelPath + '::' + exprName;
    if (!exprRel || key === loadedExpressionKey) return;
    loadedExpressionKey = key;
    try {
      const response = await fetch(buildModelAssetUrl(exprRel));
      if (!response.ok) return;
      const expressionDoc = await response.json();
      activeExpressionParams = Array.isArray(expressionDoc.Parameters) ? expressionDoc.Parameters : null;
    } catch {
      activeExpressionParams = null;
    }
  }

  function resetUnloadedModelState() {
    modelLoadGeneration += 1;
    clearModelRetryTimer();
    isModelLoading = false;
    loadingModelKey = '';
    modelRetryCount = 0;
    lastBackendFailureReason = '';
    if (loadedModelKey || cubismModel || cubismMoc || cubismTextures.length > 0 || previewTexture) {
      releaseActiveGpuTextures();
      loadedModelKey = '';
    }
    if (currentState) {
      activeBackend = currentState.sdkAvailable ? BACKEND_WEBGL_CUBISM : BACKEND_WEBGL_PREVIEW;
      hasSettledBackend = true;
      updateDomFromState();
    }
  }

  function settleLoadedBackend(nextBackend, nextLoadedKey, shouldResetRetry) {
    if (nextLoadedKey !== null) loadedModelKey = nextLoadedKey;
    if (shouldResetRetry) modelRetryCount = 0;
    loadingModelKey = '';
    isModelLoading = false;
    hasSettledBackend = true;
    activeBackend = nextBackend;
    updateDomFromState();
    sendTelemetryNow();
  }

  async function tryLoadCubismModelAssets(snapshotState, nextKey, generation, texturePaths) {
    let pendingMoc = null;
    let pendingModel = null;
    let pendingTextures = [];
    try {
      const core = await ensureCubismCoreLoaded();
      if (generation !== modelLoadGeneration) return 'stale';
      const mocResponse = await fetch(buildModelAssetUrl(snapshotState.assets.moc3RelPath));
      if (generation !== modelLoadGeneration) return 'stale';
      if (!mocResponse.ok) throw new Error('Failed to fetch moc3 (HTTP ' + String(mocResponse.status) + ')');
      const mocBuffer = await mocResponse.arrayBuffer();
      if (generation !== modelLoadGeneration) return 'stale';
      pendingMoc = core.Moc.fromArrayBuffer(mocBuffer);
      if (!pendingMoc) throw new Error('Invalid moc3 binary');
      pendingModel = core.Model.fromMoc(pendingMoc);
      if (!pendingModel) throw new Error('Failed to instantiate Cubism model');
      const images = await Promise.all(
        texturePaths.map((textureRelPath) => loadImageElement(buildModelAssetUrl(textureRelPath))),
      );
      if (generation !== modelLoadGeneration) {
        releaseCubismPair(pendingModel, pendingMoc);
        return 'stale';
      }
      pendingTextures = images.map((image) => uploadImageToTexture(image)).filter(Boolean);
      if (pendingTextures.length !== texturePaths.length) {
        throw new Error(
          'Incomplete texture upload (' + String(pendingTextures.length) + '/' + String(texturePaths.length) + ')',
        );
      }
      releaseActiveGpuTextures();
      cubismMoc = pendingMoc;
      cubismModel = pendingModel;
      cubismTextures = pendingTextures;
      pendingMoc = null;
      pendingModel = null;
      pendingTextures = [];
      lastBackendFailureReason = '';
      settleLoadedBackend(BACKEND_WEBGL_CUBISM, nextKey, true);
      return 'loaded';
    } catch (err) {
      releaseTextureList(pendingTextures);
      releaseCubismPair(pendingModel, pendingMoc);
      if (generation !== modelLoadGeneration) return 'stale';
      lastBackendFailureReason = formatErrorMessage(err);
      console.warn(MODEL_LOAD_WARN_PREFIX, lastBackendFailureReason);
      loadingModelKey = '';
      isModelLoading = false;
      loadedModelKey = '';
      if (modelRetryCount < MAX_MODEL_LOAD_RETRIES) {
        scheduleModelLoadRetry();
        return 'retrying';
      }
      return 'fallback';
    }
  }

  async function loadPreviewModelAssets(snapshotState, nextKey, generation, texturePaths) {
    let nextPreviewTexture = null;
    let nextPreviewAspect = 1;
    let previewError = null;
    if (texturePaths.length > 0) {
      try {
        const firstImage = await loadImageElement(buildModelAssetUrl(texturePaths[0]));
        if (generation !== modelLoadGeneration) return;
        nextPreviewAspect = firstImage.naturalWidth > 0 && firstImage.naturalHeight > 0
          ? firstImage.naturalWidth / firstImage.naturalHeight
          : 1;
        nextPreviewTexture = uploadImageToTexture(firstImage);
        if (!nextPreviewTexture && gl) {
          throw new Error('Failed to upload preview texture');
        }
      } catch (err) {
        if (generation !== modelLoadGeneration) return;
        previewError = err;
      }
    }
    if (generation !== modelLoadGeneration) {
      if (nextPreviewTexture && gl) gl.deleteTexture(nextPreviewTexture);
      return;
    }
    if (previewError !== null) {
      const previewReason = formatErrorMessage(previewError);
      if (!lastBackendFailureReason) lastBackendFailureReason = previewReason;
      console.warn(MODEL_LOAD_WARN_PREFIX, previewReason);
      loadingModelKey = '';
      isModelLoading = false;
      loadedModelKey = '';
      if (!snapshotState.sdkAvailable && modelRetryCount < MAX_MODEL_LOAD_RETRIES) {
        scheduleModelLoadRetry();
        return;
      }
    }
    releaseActiveGpuTextures();
    previewTexture = nextPreviewTexture;
    previewAspect = nextPreviewAspect;
    settleLoadedBackend(BACKEND_WEBGL_PREVIEW, previewError === null ? nextKey : null, previewError === null);
  }

  async function loadModelAssetsIfChanged() {
    if (!currentState || !currentState.assets || !currentState.model.loaded) {
      resetUnloadedModelState();
      return;
    }
    const snapshotState = currentState;
    const nextKey = snapshotState.assets.relativeModelPath + '|' + String(snapshotState.sdkAvailable);
    if (nextKey === loadedModelKey || (isModelLoading && nextKey === loadingModelKey)) return;

    clearModelRetryTimer();
    const generation = ++modelLoadGeneration;
    isModelLoading = true;
    loadingModelKey = nextKey;
    if (loadedModelKey && loadedModelKey !== nextKey) {
      releaseActiveGpuTextures();
      loadedModelKey = '';
    }

    const texturePaths = snapshotState.assets.textureRelPaths || [];
    if (snapshotState.sdkAvailable) {
      const cubismOutcome = await tryLoadCubismModelAssets(snapshotState, nextKey, generation, texturePaths);
      if (cubismOutcome !== 'fallback') return;
    }
    await loadPreviewModelAssets(snapshotState, nextKey, generation, texturePaths);
  }

  function applyStageBackground() {
    if (!currentState || !stageEl) return;
    const stage = currentState.stage;
    if (stage.bgMode === 'color') {
      stageEl.style.backgroundImage = 'none';
      const hex = stage.bgColor || DEFAULT_BG_HEX;
      const red = parseInt(hex.slice(1, 3), HEX_RADIX) || 0;
      const green = parseInt(hex.slice(3, 5), HEX_RADIX) || 0;
      const blue = parseInt(hex.slice(5, 7), HEX_RADIX) || 0;
      stageEl.style.backgroundColor = 'rgba(' + red + ',' + green + ',' + blue + ',' + String(stage.bgAlpha) + ')';
    } else if (stage.bgMode === 'image' && stage.bgImage) {
      stageEl.style.backgroundColor = 'transparent';
      stageEl.style.backgroundImage = 'url("' + appendAuthToken(BG_ASSET_URL_PREFIX + encodeAssetRelPath(stage.bgImage)) + '")';
    } else {
      stageEl.style.backgroundColor = 'transparent';
      stageEl.style.backgroundImage = 'none';
    }
  }

  function updateDomFromState() {
    if (!currentState) return;
    stageEl.dataset.backend = activeBackend;
    backendBadge.textContent = activeBackend;
    modelBadge.textContent = currentState.model.loaded
      ? 'model: ' + currentState.model.path
      : 'model: idle';

    const exprText = currentState.model.currentExpression || currentState.activeMotion || '';
    if (exprText) {
      exprBadge.hidden = false;
      exprBadge.textContent = exprText;
    } else {
      exprBadge.hidden = true;
    }

    fpsBadge.hidden = !currentState.stage.fpsOverlay;
    updateMouthMeterDom(currentState.mouthOpenY);

    const subtitle = currentState.subtitle;
    const isSubtitleActive = subtitle && subtitle.text && (subtitle.expiresAt === null || Date.now() < subtitle.expiresAt);
    if (isSubtitleActive) {
      subtitleEl.textContent = subtitle.text;
      subtitleEl.classList.add('visible');
    } else {
      subtitleEl.classList.remove('visible');
    }
    applyStageBackground();
  }

  function applyActiveMotionCurves(ids, values) {
    if (!activeMotionDoc || activeMotionDoc.curves.length === 0) return;
    const elapsedSec = Math.max(0, (performance.now() - activeMotionStartMs) / MS_PER_SECOND);
    const durationSec = activeMotionDoc.duration;
    if (!activeMotionDoc.isLoop && durationSec > 0 && elapsedSec >= durationSec) return;

    const sampleTime = durationSec > 0
      ? (activeMotionDoc.isLoop ? (elapsedSec % durationSec) : Math.min(elapsedSec, durationSec))
      : elapsedSec;
    const partIds = cubismModel.parts ? cubismModel.parts.ids : null;
    const partOpacities = cubismModel.parts ? cubismModel.parts.opacities : null;
    for (const curve of activeMotionDoc.curves) {
      const curveValue = evaluateMotionCurve(curve.segments, sampleTime);
      const fadeIn = curve.fadeInTime !== null ? curve.fadeInTime : activeMotionDoc.fadeInTime;
      const fadeOut = curve.fadeOutTime !== null ? curve.fadeOutTime : activeMotionDoc.fadeOutTime;
      let weight = fadeIn > 0 ? Math.max(0, Math.min(1, elapsedSec / fadeIn)) : 1;
      if (!activeMotionDoc.isLoop && durationSec > 0 && fadeOut > 0) {
        weight = Math.min(weight, Math.max(0, Math.min(1, (durationSec - elapsedSec) / fadeOut)));
      }
      if (curve.target === 'Parameter') {
        const paramIdx = ids.indexOf(curve.id);
        if (paramIdx >= 0) values[paramIdx] = values[paramIdx] * (1 - weight) + curveValue * weight;
      } else if (curve.target === 'PartOpacity' && partIds && partOpacities) {
        const partIdx = partIds.indexOf(curve.id);
        if (partIdx >= 0) partOpacities[partIdx] = partOpacities[partIdx] * (1 - weight) + curveValue * weight;
      }
    }
  }

  function applyCubismParameters(timeSec) {
    if (!cubismModel || !currentState) return;
    const params = cubismModel.parameters;
    const ids = params.ids;
    const values = params.values;
    const defaults = params.defaultValues;
    for (let i = 0; i < ids.length; i += 1) {
      values[i] = defaults[i];
    }
    applyActiveMotionCurves(ids, values);
    if (Array.isArray(activeExpressionParams)) {
      for (const expressionParam of activeExpressionParams) {
        const paramIdx = ids.indexOf(expressionParam.Id);
        if (paramIdx < 0 || typeof expressionParam.Value !== 'number') continue;
        if (expressionParam.Blend === 'Multiply') values[paramIdx] *= expressionParam.Value;
        else if (expressionParam.Blend === 'Overwrite') values[paramIdx] = expressionParam.Value;
        else values[paramIdx] += expressionParam.Value;
      }
    }
    const mouthIdx = ids.indexOf(PARAM_MOUTH_OPEN_Y);
    if (mouthIdx >= 0) values[mouthIdx] = currentState.mouthOpenY || 0;
    const breathIdx = ids.indexOf(PARAM_BREATH);
    if (breathIdx >= 0) values[breathIdx] = BREATH_CENTER_VALUE + BREATH_AMPLITUDE * Math.sin(timeSec * CUBISM_BREATH_FREQ);
    const angleZIdx = ids.indexOf(PARAM_ANGLE_Z);
    if (angleZIdx >= 0) {
      values[angleZIdx] = (currentState.stage.windX || 0) * CUBISM_WIND_ANGLE_GAIN
        + Math.sin(timeSec * CUBISM_SWAY_ANGLE_FREQ) * CUBISM_SWAY_ANGLE_AMP;
    }
    cubismModel.update();
  }

  function bindVertexBuffers(positions, uvs, indices, positionUsage) {
    gl.bindBuffer(gl.ARRAY_BUFFER, posBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, positions, positionUsage);
    gl.enableVertexAttribArray(aPosLoc);
    gl.vertexAttribPointer(aPosLoc, VERTEX_COMPONENTS_2D, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(aUvLoc);
    gl.vertexAttribPointer(aUvLoc, VERTEX_COMPONENTS_2D, gl.FLOAT, false, 0, 0);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, idxBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
  }

  function bindDrawableGeometry(drawables, idx) {
    bindVertexBuffers(
      drawables.vertexPositions[idx],
      drawables.vertexUvs[idx],
      drawables.indices[idx],
      gl.DYNAMIC_DRAW,
    );
  }

  function beginRenderPass(scaleX, scaleY, offsetX, offsetY) {
    gl.useProgram(shaderProgram);
    gl.uniform2f(uScaleLoc, scaleX, scaleY);
    gl.uniform2f(uOffsetLoc, offsetX, offsetY);
    gl.uniform2f(uViewportSizeLoc, canvas.width, canvas.height);
    gl.uniform1i(uTexLoc, BASE_TEXTURE_UNIT);
    gl.uniform1i(uMaskTexLoc, MASK_TEXTURE_UNIT);
    gl.uniform1i(uMaskModeLoc, MASK_MODE_NONE);
    gl.enable(gl.BLEND);
  }

  function setNeutralColorUniforms() {
    gl.uniform1f(uOpacityLoc, DEFAULT_OPACITY);
    gl.uniform4f(
      uMultiplyColorLoc,
      DEFAULT_MULTIPLY_COLOR[0],
      DEFAULT_MULTIPLY_COLOR[1],
      DEFAULT_MULTIPLY_COLOR[2],
      DEFAULT_MULTIPLY_COLOR[3],
    );
    gl.uniform4f(
      uScreenColorLoc,
      DEFAULT_SCREEN_COLOR[0],
      DEFAULT_SCREEN_COLOR[1],
      DEFAULT_SCREEN_COLOR[2],
      DEFAULT_SCREEN_COLOR[3],
    );
  }

  function bindDrawableColorUniform(uniformLoc, colorArray, offset, fallbackColor) {
    if (colorArray && colorArray.length >= offset + RGBA_COMPONENTS) {
      gl.uniform4f(
        uniformLoc,
        colorArray[offset],
        colorArray[offset + 1],
        colorArray[offset + 2],
        colorArray[offset + 3],
      );
      return;
    }
    gl.uniform4f(uniformLoc, fallbackColor[0], fallbackColor[1], fallbackColor[2], fallbackColor[3]);
  }

  function applyPremultipliedAlphaBlend() {
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  function applyDrawableBlendMode(constantFlags) {
    const flags = constantFlags || 0;
    if ((flags & CUBISM_FLAG_ADDITIVE) !== 0) {
      gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ZERO, gl.ONE);
    } else if ((flags & CUBISM_FLAG_MULTIPLICATIVE) !== 0) {
      gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
    } else {
      applyPremultipliedAlphaBlend();
    }
  }

  function isDrawableVisible(drawables, idx) {
    if (drawables.dynamicFlags && (drawables.dynamicFlags[idx] & CUBISM_DYNAMIC_FLAG_VISIBLE) === 0) {
      return false;
    }
    return drawables.opacities[idx] > MIN_OPACITY_THRESHOLD;
  }

  function applyDrawableFaceCulling(drawables, idx) {
    gl.frontFace(gl.CCW);
    const constantFlags = drawables.constantFlags ? drawables.constantFlags[idx] : 0;
    if (drawables.dynamicFlags && (constantFlags & CUBISM_FLAG_DOUBLE_SIDED) === 0) {
      gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.BACK);
      return;
    }
    gl.disable(gl.CULL_FACE);
  }

  function renderDrawableMaskFbo(drawables, maskCount, masks) {
    if (!ensureMaskFramebuffer(canvas.width, canvas.height)) return false;
    // Unbind maskColorTex from TEXTURE1 before attaching it as the FBO target to avoid WebGL2 feedback loops.
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, maskFbo);
    gl.viewport(0, 0, maskFboWidth, maskFboHeight);
    gl.disable(gl.CULL_FACE);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1i(uMaskModeLoc, MASK_MODE_NONE);
    setNeutralColorUniforms();
    // Accumulate union coverage in alpha so soft edges clip by texture alpha rather than polygon bounds.
    gl.blendFuncSeparate(gl.ZERO, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.activeTexture(gl.TEXTURE0);
    const limit = Math.min(maskCount, masks.length);
    for (let maskSlot = 0; maskSlot < limit; maskSlot += 1) {
      const maskIdx = masks[maskSlot];
      const maskTexture = cubismTextures[drawables.textureIndices[maskIdx]];
      const maskIndices = drawables.indices[maskIdx];
      if (!maskTexture || !maskIndices) continue;
      gl.bindTexture(gl.TEXTURE_2D, maskTexture);
      bindDrawableGeometry(drawables, maskIdx);
      gl.drawElements(gl.TRIANGLES, maskIndices.length, gl.UNSIGNED_SHORT, 0);
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    return true;
  }

  function bindDrawableMaskState(drawables, idx) {
    const maskCount = drawables.maskCounts ? drawables.maskCounts[idx] : 0;
    const masks = drawables.masks ? drawables.masks[idx] : null;
    const hasMasks = maskCount > 0 && masks && masks.length > 0;
    if (!hasMasks || !renderDrawableMaskFbo(drawables, maskCount, masks)) {
      gl.uniform1i(uMaskModeLoc, MASK_MODE_NONE);
      return;
    }
    const constantFlags = drawables.constantFlags ? drawables.constantFlags[idx] : 0;
    const isInvertedMask = (constantFlags & CUBISM_FLAG_INVERTED_MASK) !== 0;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, maskColorTex);
    gl.uniform1i(uMaskModeLoc, isInvertedMask ? MASK_MODE_INVERTED : MASK_MODE_NORMAL);
  }

  function computeCubismProjection(canvasInfo, transform) {
    const aspect = Math.max(MIN_CANVAS_ASPECT, canvas.width / Math.max(1, canvas.height));
    const pixelsPerUnit = Math.max(MIN_TIME_DELTA_EPSILON, Number(canvasInfo.PixelsPerUnit) || 1);
    const canvasWidth = Number(canvasInfo.CanvasWidth) || 0;
    const canvasHeight = Number(canvasInfo.CanvasHeight) || 0;
    const unitWidth = canvasWidth > 0 ? canvasWidth / pixelsPerUnit : DEFAULT_MODEL_UNIT_SIZE;
    const unitHeight = canvasHeight > 0 ? canvasHeight / pixelsPerUnit : DEFAULT_MODEL_UNIT_SIZE;
    const fitScale = CLIP_SPACE_SPAN / Math.max(unitWidth / aspect, unitHeight, MIN_TIME_DELTA_EPSILON);
    const userScale = transform.scale || 1;
    const scaleX = (fitScale * userScale) / aspect;
    const scaleY = fitScale * userScale;
    const originX = canvasWidth > 0
      ? (typeof canvasInfo.CanvasOriginX === 'number' ? canvasInfo.CanvasOriginX : canvasWidth / HALF_DIVISOR)
      : 0;
    const originY = canvasHeight > 0
      ? (typeof canvasInfo.CanvasOriginY === 'number' ? canvasInfo.CanvasOriginY : canvasHeight / HALF_DIVISOR)
      : 0;
    const centerOffsetX = canvasWidth > 0 ? ((canvasWidth / HALF_DIVISOR - originX) / pixelsPerUnit) * scaleX : 0;
    const centerOffsetY = canvasHeight > 0 ? ((originY - canvasHeight / HALF_DIVISOR) / pixelsPerUnit) * scaleY : 0;
    const offsetX = centerOffsetX + (transform.offsetX || 0) / Math.max(1, canvas.clientWidth);
    const offsetY = centerOffsetY - (transform.offsetY || 0) / Math.max(1, canvas.clientHeight);
    return { scaleX, scaleY, offsetX, offsetY };
  }

  function drawCubismFrame(timeSec) {
    if (!shaderProgram) return;
    applyCubismParameters(timeSec);
    const drawables = cubismModel.drawables;
    const drawOrder = [];
    for (let i = 0; i < drawables.count; i += 1) drawOrder.push(i);
    drawOrder.sort((a, b) => drawables.renderOrders[a] - drawables.renderOrders[b]);

    const projection = computeCubismProjection(cubismModel.canvasinfo || {}, currentState.transform);
    beginRenderPass(projection.scaleX, projection.scaleY, projection.offsetX, projection.offsetY);

    for (const idx of drawOrder) {
      if (!isDrawableVisible(drawables, idx)) continue;
      const texture = cubismTextures[drawables.textureIndices[idx]];
      const indices = drawables.indices[idx];
      if (!texture || !indices) continue;

      bindDrawableMaskState(drawables, idx);
      applyDrawableFaceCulling(drawables, idx);
      applyDrawableBlendMode(drawables.constantFlags ? drawables.constantFlags[idx] : 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.uniform1f(uOpacityLoc, drawables.opacities[idx]);
      const colorOffset = idx * RGBA_COMPONENTS;
      bindDrawableColorUniform(uMultiplyColorLoc, drawables.multiplyColors, colorOffset, DEFAULT_MULTIPLY_COLOR);
      bindDrawableColorUniform(uScreenColorLoc, drawables.screenColors, colorOffset, DEFAULT_SCREEN_COLOR);

      bindDrawableGeometry(drawables, idx);
      gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);
    }
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.disable(gl.CULL_FACE);
    gl.uniform1i(uMaskModeLoc, MASK_MODE_NONE);
  }

  function drawPreviewQuadFrame(timeSec) {
    if (!shaderProgram || !previewTexture || !currentState) return;
    const transform = currentState.transform;
    const canvasAspect = canvas.width / Math.max(1, canvas.height);
    const breathScale = 1 + PREVIEW_BREATH_AMPLITUDE * Math.sin(timeSec * PREVIEW_BREATH_FREQ);
    const mouthPulse = 1 + (currentState.mouthOpenY || 0) * PREVIEW_MOUTH_PULSE_GAIN;
    const baseScale = (transform.scale || 1) * PREVIEW_BASE_SCALE_RATIO * breathScale * mouthPulse;
    const scaleX = previewAspect >= canvasAspect ? baseScale : baseScale * (previewAspect / canvasAspect);
    const scaleY = previewAspect >= canvasAspect ? baseScale * (canvasAspect / previewAspect) : baseScale;
    const swayX = Math.sin(timeSec * PREVIEW_SWAY_FREQ) * PREVIEW_SWAY_AMPLITUDE
      + (currentState.stage.windX || 0) * PREVIEW_WIND_GAIN;
    const offsetX = ((transform.offsetX || 0) / Math.max(1, canvas.clientWidth)) + swayX;
    const offsetY = -(transform.offsetY || 0) / Math.max(1, canvas.clientHeight);

    beginRenderPass(scaleX, scaleY, offsetX, offsetY);
    setNeutralColorUniforms();
    gl.disable(gl.CULL_FACE);
    applyPremultipliedAlphaBlend();

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, previewTexture);

    bindVertexBuffers(PREVIEW_QUAD_VERTICES, PREVIEW_QUAD_UVS, PREVIEW_QUAD_INDICES, gl.STATIC_DRAW);
    gl.drawElements(gl.TRIANGLES, PREVIEW_QUAD_INDICES.length, gl.UNSIGNED_SHORT, 0);
  }

  function renderAnimationFrame(nowMs) {
    resizeCanvas();
    if (gl) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (cubismModel && cubismTextures.length > 0) {
        drawCubismFrame(nowMs / MS_PER_SECOND);
      } else if (previewTexture) {
        drawPreviewQuadFrame(nowMs / MS_PER_SECOND);
      }
    }

    fpsFrameCount += 1;
    const elapsed = nowMs - fpsWindowStart;
    if (elapsed >= FPS_WINDOW_MS) {
      const fps = Math.round((fpsFrameCount * FPS_WINDOW_MS) / elapsed);
      fpsFrameCount = 0;
      fpsWindowStart = nowMs;
      if (fpsBadge) fpsBadge.textContent = String(fps) + ' fps';
      if (Math.abs(fps - lastReportedFps) >= FPS_REPORT_DELTA) {
        lastReportedFps = fps;
        if (currentState !== null && !isModelLoading && hasSettledBackend) {
          sendTelemetryNow();
        }
      }
    }

    if (currentState && currentState.subtitle && currentState.subtitle.expiresAt !== null && Date.now() >= currentState.subtitle.expiresAt) {
      subtitleEl.classList.remove('visible');
    }

    requestAnimationFrame(renderAnimationFrame);
  }

  function handlePushMessage(frame) {
    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'snapshot' && frame.state) {
      currentState = frame.state;
      if (!frame.state.model.loaded) {
        activeBackend = frame.state.sdkAvailable ? BACKEND_WEBGL_CUBISM : BACKEND_WEBGL_PREVIEW;
      } else if (!(cubismModel !== null && activeBackend === BACKEND_WEBGL_CUBISM && frame.state.sdkAvailable)) {
        activeBackend = frame.state.backend || BACKEND_WEBGL_PREVIEW;
      }
      updateDomFromState();
      void loadModelAssetsIfChanged();
      void syncExpressionAsset();
      void syncMotionAsset();
      return;
    }
    if (!currentState) return;
    if (frame.type === 'lipSync' && typeof frame.mouthOpenY === 'number') {
      currentState = { ...currentState, mouthOpenY: frame.mouthOpenY };
      updateMouthMeterDom(frame.mouthOpenY);
      return;
    }
    if (frame.type === 'expression') {
      currentState = {
        ...currentState,
        model: { ...currentState.model, currentExpression: frame.currentExpression },
      };
      updateDomFromState();
      void syncExpressionAsset();
      return;
    }
    if (frame.type === 'motion') {
      currentState = { ...currentState, activeMotion: frame.activeMotion };
      updateDomFromState();
      void syncMotionAsset();
      return;
    }
    if (frame.type === 'subtitle') {
      currentState = { ...currentState, subtitle: frame.subtitle };
      updateDomFromState();
      return;
    }
    if (frame.type === 'stage') {
      currentState = {
        ...currentState,
        stage: frame.stage,
        transform: frame.transform,
        interactionLocked: frame.interactionLocked,
      };
      updateDomFromState();
    }
  }

  async function probeAuthOnClose() {
    try {
      const response = await fetch(appendAuthToken('/snapshot'));
      if (response.status === HTTP_STATUS_UNAUTHORIZED || response.status === HTTP_STATUS_FORBIDDEN) {
        isRevoked = true;
        backendBadge.textContent = BACKEND_AUTH_REVOKED;
      }
    } catch {}
  }

  function connectWs() {
    if (isRevoked) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = proto + '//' + window.location.host + basePath + '/ws';
    const protocols = authToken ? ['elysia-live2d', 'elysia-live2d.' + authToken] : ['elysia-live2d'];
    ws = new WebSocket(wsUrl, protocols);
    ws.onopen = () => { reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS; };
    ws.onmessage = (event) => {
      try {
        handlePushMessage(JSON.parse(String(event.data)));
      } catch {}
    };
    ws.onclose = async (event) => {
      if (event.code === WS_CLOSE_UNAUTHORIZED) {
        isRevoked = true;
        backendBadge.textContent = BACKEND_AUTH_REVOKED;
        return;
      }
      if (event.code === WS_CLOSE_ABNORMAL) await probeAuthOnClose();
      if (isRevoked) return;
      reconnectTimer = setTimeout(() => {
        reconnectDelayMs = Math.min(reconnectDelayMs * RETRY_BACKOFF_FACTOR, MAX_RECONNECT_DELAY_MS);
        connectWs();
      }, reconnectDelayMs);
    };
  }

  function bindInteractiveTransform() {
    if (!canvas) return;
    canvas.addEventListener('pointerdown', (event) => {
      if (!currentState || currentState.interactionLocked) return;
      isDraggingCanvas = true;
      dragStartX = event.clientX;
      dragStartY = event.clientY;
      dragOriginOffsetX = (currentState.transform && currentState.transform.offsetX) || 0;
      dragOriginOffsetY = (currentState.transform && currentState.transform.offsetY) || 0;
    });
    window.addEventListener('pointermove', (event) => {
      if (!isDraggingCanvas || !currentState) return;
      const nextTransform = {
        ...currentState.transform,
        offsetX: dragOriginOffsetX + (event.clientX - dragStartX),
        offsetY: dragOriginOffsetY + (event.clientY - dragStartY),
      };
      currentState = { ...currentState, transform: nextTransform };
    });
    window.addEventListener('pointerup', () => {
      if (!isDraggingCanvas || !currentState) return;
      isDraggingCanvas = false;
      sendWsJson({ type: 'stage.changed', transform: currentState.transform });
    });
    canvas.addEventListener('wheel', (event) => {
      if (!currentState || currentState.interactionLocked) return;
      event.preventDefault();
      const baseScale = (currentState.transform && currentState.transform.scale) || 1;
      const nextScale = Math.max(
        MIN_ZOOM_SCALE,
        Math.min(MAX_ZOOM_SCALE, baseScale * (event.deltaY < 0 ? ZOOM_IN_FACTOR : ZOOM_OUT_FACTOR)),
      );
      const nextTransform = { ...currentState.transform, scale: Number(nextScale.toFixed(SCALE_DECIMAL_PLACES)) };
      currentState = { ...currentState, transform: nextTransform };
      sendWsJson({ type: 'stage.changed', transform: nextTransform });
    }, { passive: false });
  }

  function bindWebglContextEvents() {
    if (!canvas) return;
    canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      modelLoadGeneration += 1;
      clearModelRetryTimer();
      isModelLoading = false;
      loadingModelKey = '';
      loadedModelKey = '';
      cubismTextures = [];
      previewTexture = null;
      shaderProgram = null;
      resetShaderLocations();
      resetMaskFramebufferRefs();
      releaseCubismPair(cubismModel, cubismMoc);
      cubismModel = null;
      cubismMoc = null;
    });
    canvas.addEventListener('webglcontextrestored', () => {
      initWebgl();
      void loadModelAssetsIfChanged();
    });
  }

  initWebgl();
  bindWebglContextEvents();
  bindInteractiveTransform();
  requestAnimationFrame(renderAnimationFrame);
  window.addEventListener('beforeunload', () => {
    clearModelRetryTimer();
    releaseMaskFramebuffer();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (ws) ws.close();
  });

  // Expose deterministic test/embed hook for /overlay/live2d integration.
  window.__ELYSIA_LIVE2D_APPLY_FRAME__ = handlePushMessage;
  if (Array.isArray(window.__ELYSIA_LIVE2D_PENDING_FRAMES__)) {
    const queued = window.__ELYSIA_LIVE2D_PENDING_FRAMES__.splice(0);
    for (const pendingFrame of queued) {
      handlePushMessage(pendingFrame);
    }
  }
  const isEmbedded = queryParams.get('embed') === '1' || document.body.dataset.embed === '1';
  if (!isEmbedded) {
    connectWs();
  }
})();
`
