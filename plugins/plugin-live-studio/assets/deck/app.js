import { createElement, createStudioBridge, formatError } from '../shared/bridge.js'

const APP_ID = 'live-studio-deck'

const kpiAiState = document.getElementById('kpi-ai-state')
const kpiPending = document.getElementById('kpi-pending')
const kpiOverlays = document.getElementById('kpi-overlays')
const roomsList = document.getElementById('rooms-list')
const deckStatus = document.getElementById('deck-status')
const toggleAiBtn = document.getElementById('btn-toggle-ai')

let aiPaused = false

function setStatus(message) {
  if (deckStatus) deckStatus.textContent = message
}

function renderRooms(rooms) {
  if (!roomsList) return
  if (!Array.isArray(rooms) || rooms.length === 0) {
    roomsList.replaceChildren(
      createElement('li', {
        className: 'studio-list-item',
        text: '暂未检测到活跃 B 站直播间（可单独运行）',
      }),
    )
    return
  }
  const items = rooms.map((room) => {
    const info = createElement('div', {}, [
      createElement('strong', { text: `房间 ${String(room.roomId || room.id || '')}` }),
      createElement('div', {
        className: 'studio-mono',
        text: `bot=${String(room.id || '')} · 模式=${String(room.mode || '')} · 在线=${String(room.onlineCount || 0)}`,
      }),
    ])
    const badge = createElement('span', {
      className: `studio-badge ${room.status === 'online' ? 'ok' : ''}`,
      text: String(room.status || 'unknown'),
    })
    return createElement('li', { className: 'studio-list-item' }, [info, badge])
  })
  roomsList.replaceChildren(...items)
}

async function refreshDeck() {
  try {
    const stats = await bridge.callRpc('liveStudio/getStats', {})
    aiPaused = stats.aiPaused === true
    if (kpiAiState) kpiAiState.textContent = aiPaused ? '已暂停' : '运行中'
    if (kpiPending) kpiPending.textContent = String(stats.pendingBatchEvents ?? 0)
    if (kpiOverlays) kpiOverlays.textContent = String(stats.connectedOverlays ?? 0)
    if (toggleAiBtn) toggleAiBtn.textContent = aiPaused ? '恢复 AI 自动回复' : '暂停 AI 自动回复'
    setStatus('状态已同步')
  } catch (error) {
    setStatus(`状态获取失败: ${formatError(error)}`)
  }

  try {
    const roomsRes = await bridge.callRpc('bililive/getRooms', {})
    renderRooms(Array.isArray(roomsRes?.items) ? roomsRes.items : [])
  } catch {
    renderRooms([])
  }
  bridge.resize()
}

const bridge = createStudioBridge(APP_ID, () => {
  void refreshDeck()
})

document.getElementById('btn-refresh')?.addEventListener('click', () => {
  void refreshDeck()
})

toggleAiBtn?.addEventListener('click', async () => {
  try {
    await bridge.callRpc('liveStudio/pauseAiAutoReply', { paused: !aiPaused })
    await bridge.toast(!aiPaused ? '已暂停 AI 自动回复' : '已恢复 AI 自动回复', 'info')
    await refreshDeck()
  } catch (error) {
    setStatus(`切换失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-interrupt')?.addEventListener('click', async () => {
  const roomInput = document.getElementById('speak-room')
  const roomId = roomInput && 'value' in roomInput ? String(roomInput.value).trim() : ''
  try {
    await bridge.callRpc('liveStudio/interrupt', roomId ? { roomId } : {})
    await bridge.toast('已同步打断三通道输出', 'warn')
    setStatus('三通道输出已中断')
  } catch (error) {
    setStatus(`打断失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-speak')?.addEventListener('click', async () => {
  const textEl = document.getElementById('speak-text')
  const emotionEl = document.getElementById('speak-emotion')
  const roomEl = document.getElementById('speak-room')
  const dmEl = document.getElementById('speak-danmaku')
  const intEl = document.getElementById('speak-interrupt')
  const text = textEl && 'value' in textEl ? String(textEl.value).trim() : ''
  if (!text) {
    setStatus('请先输入播报内容')
    return
  }
  const payload = {
    text,
    sendDanmaku: Boolean(dmEl && 'checked' in dmEl && dmEl.checked),
    interrupt: Boolean(intEl && 'checked' in intEl && intEl.checked),
  }
  const emotion = emotionEl && 'value' in emotionEl ? String(emotionEl.value).trim() : ''
  const roomId = roomEl && 'value' in roomEl ? String(roomEl.value).trim() : ''
  if (emotion) payload.emotion = emotion
  if (roomId) payload.roomId = roomId

  try {
    await bridge.callRpc('liveStudio/triggerManualSpeak', payload)
    if (textEl && 'value' in textEl) textEl.value = ''
    await bridge.toast('手动插话已发送', 'success')
    setStatus('手动插话成功')
  } catch (error) {
    setStatus(`手动插话失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-send-dm')?.addEventListener('click', async () => {
  const roomEl = document.getElementById('dm-room')
  const textEl = document.getElementById('dm-text')
  const roomId = roomEl && 'value' in roomEl ? String(roomEl.value).trim() : ''
  const text = textEl && 'value' in textEl ? String(textEl.value).trim() : ''
  if (!roomId || !text) {
    setStatus('请填写房间号和弹幕内容')
    return
  }
  try {
    const result = await bridge.callRpc('bililive/sendDanmaku', { roomId, text })
    if (result?.ok) {
      if (textEl && 'value' in textEl) textEl.value = ''
      setStatus('测试弹幕已发送')
    } else {
      setStatus(`弹幕发送失败: ${String(result?.error || 'unknown')}`)
    }
  } catch (error) {
    setStatus(`弹幕发送失败: ${formatError(error)}`)
  }
})
