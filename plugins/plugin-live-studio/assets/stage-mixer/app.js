import { createElement, createStudioBridge, formatError } from '../shared/bridge.js'

const APP_ID = 'live-studio-stage-mixer'
const DEFAULT_AUDIO_VOLUME = 100

const l2dMeta = document.getElementById('l2d-meta')
const audioMeta = document.getElementById('audio-meta')
const modelSelect = document.getElementById('l2d-model-select')
const exprSelect = document.getElementById('l2d-expr-select')
const motionSelect = document.getElementById('l2d-motion-select')
const scaleSlider = document.getElementById('l2d-scale')
const musicSlider = document.getElementById('vol-music')
const voiceSlider = document.getElementById('vol-voice')
const deviceSelect = document.getElementById('audio-device-select')
const statusEl = document.getElementById('stage-status')

let isWindowLocked = false

function setStatus(message) {
  if (statusEl) statusEl.textContent = message
}

function formatBusState(bus) {
  if (!bus || typeof bus !== 'object') return '空闲'
  if (bus.playing) return bus.paused ? '已暂停' : '播放中'
  return '空闲'
}

function clampVolumePercent(raw) {
  const num = Number(raw)
  if (!Number.isFinite(num)) return DEFAULT_AUDIO_VOLUME
  return Math.max(0, Math.min(100, Math.round(num)))
}

function populateSelect(selectEl, items, emptyLabel) {
  if (!selectEl) return
  if (!Array.isArray(items) || items.length === 0) {
    selectEl.replaceChildren(createElement('option', { value: '', text: emptyLabel }))
    return
  }
  const options = items.map((item) => {
    if (typeof item === 'string') {
      return createElement('option', { value: item, text: item })
    }
    const baseName = String(item.name || item.id || '')
    const label = item.isDefault ? `${baseName} [默认]` : baseName
    const opt = createElement('option', {
      value: String(item.id || ''),
      text: label,
    })
    if (item.isDefault && 'selected' in opt) opt.selected = true
    return opt
  })
  selectEl.replaceChildren(...options)
}

async function refreshStageMixer() {
  try {
    const status = await bridge.callRpc('live2d/status', {})
    isWindowLocked = status?.window?.locked === true
    if (l2dMeta) {
      l2dMeta.textContent = `连接=${String(status?.connected === true)} · 模型=${String(status?.model?.path || '未加载')} · FPS=${String(status?.model?.fps ?? 0)} · 锁定=${String(isWindowLocked)}`
    }
    populateSelect(exprSelect, status?.model?.expressions || [], '暂无可用表情')
    populateSelect(motionSelect, status?.model?.motions || [], '暂无可用动作')
    if (scaleSlider && 'value' in scaleSlider && typeof status?.transform?.scale === 'number') {
      scaleSlider.value = String(status.transform.scale)
    }
  } catch (error) {
    if (l2dMeta) l2dMeta.textContent = `Live2D 服务未挂载 (${formatError(error)})`
  }

  try {
    const modelsRes = await bridge.callRpc('live2d/listModels', {})
    populateSelect(modelSelect, modelsRes?.models || [], '无可用 .model3.json 模型')
  } catch {
    populateSelect(modelSelect, [], '无可用模型')
  }

  try {
    const audioState = await bridge.callRpc('audio/getState', {})
    const musicVol = clampVolumePercent(audioState?.music?.volume ?? DEFAULT_AUDIO_VOLUME)
    const voiceVol = clampVolumePercent(audioState?.voice?.volume ?? DEFAULT_AUDIO_VOLUME)
    if (audioMeta) {
      audioMeta.textContent = `音乐=${formatBusState(audioState?.music)} (${String(musicVol)}%) · 语音=${formatBusState(audioState?.voice)} (${String(voiceVol)}%)`
    }
    if (musicSlider && 'value' in musicSlider) {
      musicSlider.value = String(musicVol)
    }
    if (voiceSlider && 'value' in voiceSlider) {
      voiceSlider.value = String(voiceVol)
    }
  } catch (error) {
    if (audioMeta) audioMeta.textContent = `Audio 服务未挂载 (${formatError(error)})`
  }

  try {
    const devicesRes = await bridge.callRpc('audio/listDevices', {})
    const devices = Array.isArray(devicesRes)
      ? devicesRes
      : Array.isArray(devicesRes?.devices)
        ? devicesRes.devices
        : []
    populateSelect(deviceSelect, devices, '默认输出设备')
  } catch {
    populateSelect(deviceSelect, [], '默认输出设备')
  }

  setStatus('舞台与混音状态已同步')
  bridge.resize()
}

const bridge = createStudioBridge(APP_ID, () => {
  void refreshStageMixer()
})

document.getElementById('btn-refresh')?.addEventListener('click', () => {
  void refreshStageMixer()
})

document.getElementById('btn-toggle-lock')?.addEventListener('click', async () => {
  try {
    await bridge.callRpc('live2d/setLocked', { locked: !isWindowLocked })
    await refreshStageMixer()
  } catch (error) {
    setStatus(`窗口锁切换失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-load-model')?.addEventListener('click', async () => {
  const path = modelSelect && 'value' in modelSelect ? String(modelSelect.value).trim() : ''
  if (!path) return
  try {
    await bridge.callRpc('live2d/loadModel', { path })
    await bridge.toast(`已加载模型 ${path}`, 'success')
    await refreshStageMixer()
  } catch (error) {
    setStatus(`加载模型失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-set-expr')?.addEventListener('click', async () => {
  const name = exprSelect && 'value' in exprSelect ? String(exprSelect.value).trim() : ''
  if (!name) return
  try {
    await bridge.callRpc('live2d/setExpression', { name })
    setStatus(`已切换表情: ${name}`)
  } catch (error) {
    setStatus(`切换表情失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-reset-expr')?.addEventListener('click', async () => {
  try {
    await bridge.callRpc('live2d/setExpression', { name: null })
    setStatus('已重置表情')
  } catch (error) {
    setStatus(`重置表情失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-play-motion')?.addEventListener('click', async () => {
  const name = motionSelect && 'value' in motionSelect ? String(motionSelect.value).trim() : ''
  if (!name) return
  try {
    await bridge.callRpc('live2d/playMotion', { name })
    setStatus(`已触发动作: ${name}`)
  } catch (error) {
    setStatus(`触发动作失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-apply-scale')?.addEventListener('click', async () => {
  const scale = scaleSlider && 'value' in scaleSlider ? Number(scaleSlider.value) : 1
  try {
    await bridge.callRpc('live2d/applyTransform', { scale })
    setStatus(`已应用缩放: ${scale.toFixed(2)}`)
  } catch (error) {
    setStatus(`缩放失败: ${formatError(error)}`)
  }
})

musicSlider?.addEventListener('change', async () => {
  const volume = clampVolumePercent(musicSlider.value)
  try {
    await bridge.callRpc('audio/setVolume', { channel: 'music', volume })
    setStatus(`音乐音量已调整至 ${String(volume)}%`)
  } catch (error) {
    setStatus(`音乐音量设置失败: ${formatError(error)}`)
  }
})

voiceSlider?.addEventListener('change', async () => {
  const volume = clampVolumePercent(voiceSlider.value)
  try {
    await bridge.callRpc('audio/setVolume', { channel: 'voice', volume })
    setStatus(`语音音量已调整至 ${String(volume)}%`)
  } catch (error) {
    setStatus(`语音音量设置失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-set-device')?.addEventListener('click', async () => {
  const deviceId = deviceSelect && 'value' in deviceSelect ? String(deviceSelect.value).trim() : ''
  if (!deviceId) return
  try {
    await bridge.callRpc('audio/setDevice', { deviceId })
    await bridge.toast('音频输出设备已切换', 'success')
  } catch (error) {
    setStatus(`设备切换失败: ${formatError(error)}`)
  }
})
