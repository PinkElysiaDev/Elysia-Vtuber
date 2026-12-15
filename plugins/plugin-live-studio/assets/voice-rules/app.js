import { createElement, createStudioBridge, formatError } from '../shared/bridge.js'

const APP_ID = 'live-studio-voice-rules'

const channelSelect = document.getElementById('tts-channel-select')
const rulesList = document.getElementById('rules-list')
const statusEl = document.getElementById('vr-status')

function setStatus(message) {
  if (statusEl) statusEl.textContent = message
}

function renderChannels(channels, activeChannelId) {
  if (!channelSelect) return
  if (!Array.isArray(channels) || channels.length === 0) {
    channelSelect.replaceChildren(
      createElement('option', { value: '', text: '暂无已配置 TTS 通道' }),
    )
    return
  }
  const opts = channels.map((ch) => {
    const label = `${String(ch.name || ch.id)} (${String(ch.kind || '')})${ch.id === activeChannelId ? ' [当前]' : ''}`
    const opt = createElement('option', { value: String(ch.id || ''), text: label })
    if (ch.id === activeChannelId && 'selected' in opt) opt.selected = true
    return opt
  })
  channelSelect.replaceChildren(...opts)
}

function renderRules(rules) {
  if (!rulesList) return
  if (!Array.isArray(rules) || rules.length === 0) {
    rulesList.replaceChildren(
      createElement('li', { className: 'studio-list-item', text: '暂无零 Token 即时规则' }),
    )
    return
  }
  const nodes = rules.map((rule) => {
    const info = createElement('div', {}, [
      createElement('strong', {
        text: `${String(rule.name || '')} [${String(rule.eventType || '')}]`,
      }),
      createElement('div', {
        className: 'studio-mono',
        text: `priority=${String(rule.priority ?? 100)} · stop=${String(rule.actions?.stopPropagation === true)} · 弹幕=${String(rule.actions?.danmakuTemplate || '-')}`,
      }),
    ])
    const delBtn = createElement('button', { type: 'button', className: 'danger', text: '删除' })
    delBtn.addEventListener('click', async () => {
      try {
        await bridge.callRpc('liveStudio/deleteRule', { id: rule.id })
        await bridge.toast(`已删除规则 ${String(rule.name || '')}`, 'info')
        await refreshVoiceRules()
      } catch (error) {
        setStatus(`删除规则失败: ${formatError(error)}`)
      }
    })
    return createElement('li', { className: 'studio-list-item' }, [info, delBtn])
  })
  rulesList.replaceChildren(...nodes)
}

async function refreshVoiceRules() {
  try {
    const rulesRes = await bridge.callRpc('liveStudio/listRules', {})
    renderRules(Array.isArray(rulesRes?.items) ? rulesRes.items : [])
    setStatus('即时规则已同步')
  } catch (error) {
    setStatus(`加载规则失败: ${formatError(error)}`)
  }

  try {
    const [channelsRes, activeRes] = await Promise.all([
      bridge.callRpc('tts/listChannels', {}),
      bridge.callRpc('tts/getActiveChannel', {}),
    ])
    renderChannels(
      Array.isArray(channelsRes?.items) ? channelsRes.items : [],
      activeRes?.channelId ?? null,
    )
  } catch {
    renderChannels([], null)
  }
  bridge.resize()
}

const bridge = createStudioBridge(APP_ID, () => {
  void refreshVoiceRules()
})

document.getElementById('btn-refresh')?.addEventListener('click', () => {
  void refreshVoiceRules()
})

document.getElementById('btn-set-channel')?.addEventListener('click', async () => {
  const channelId =
    channelSelect && 'value' in channelSelect ? String(channelSelect.value).trim() : ''
  if (!channelId) return
  try {
    await bridge.callRpc('tts/setActiveChannel', { channelId })
    await bridge.toast(`已激活 TTS 通道: ${channelId}`, 'success')
    await refreshVoiceRules()
  } catch (error) {
    setStatus(`激活通道失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-test-channel')?.addEventListener('click', async () => {
  const channelId =
    channelSelect && 'value' in channelSelect ? String(channelSelect.value).trim() : ''
  const sampleEl = document.getElementById('tts-sample-text')
  const sampleText = sampleEl && 'value' in sampleEl ? String(sampleEl.value).trim() : ''
  if (!channelId) return
  try {
    const res = await bridge.callRpc('tts/testChannel', {
      channelId,
      ...(sampleText ? { sampleText } : {}),
    })
    setStatus(
      res?.ok
        ? `通道测试通过 (${String(res.latencyMs ?? 0)}ms)`
        : `通道测试失败: ${String(res?.error || '')}`,
    )
  } catch (error) {
    setStatus(`测试失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-tts-speak')?.addEventListener('click', async () => {
  const sampleEl = document.getElementById('tts-sample-text')
  const text = sampleEl && 'value' in sampleEl ? String(sampleEl.value).trim() : ''
  const channelId =
    channelSelect && 'value' in channelSelect ? String(channelSelect.value).trim() : ''
  if (!text) return
  try {
    await bridge.callRpc('tts/speak', {
      text,
      ...(channelId ? { channelId } : {}),
    })
    setStatus('已投递 TTS 试听队列')
  } catch (error) {
    setStatus(`朗读失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-tts-stop')?.addEventListener('click', async () => {
  try {
    await bridge.callRpc('tts/stopCurrent', {})
    setStatus('已停止当前朗读')
  } catch (error) {
    setStatus(`停止失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-tts-clear')?.addEventListener('click', async () => {
  try {
    await bridge.callRpc('tts/clearQueue', {})
    setStatus('已清空 TTS 播放队列')
  } catch (error) {
    setStatus(`清空失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-save-rule')?.addEventListener('click', async () => {
  const nameEl = document.getElementById('rule-name')
  const typeEl = document.getElementById('rule-event-type')
  const kwEl = document.getElementById('rule-keywords')
  const emoEl = document.getElementById('rule-emotion')
  const dmEl = document.getElementById('rule-danmaku-tpl')
  const ttsEl = document.getElementById('rule-tts-tpl')
  const stopEl = document.getElementById('rule-stop')

  const name = nameEl && 'value' in nameEl ? String(nameEl.value).trim() : ''
  const eventType = typeEl && 'value' in typeEl ? String(typeEl.value) : 'danmaku'
  if (!name) {
    setStatus('规则名称不能为空')
    return
  }
  const rawKeywords = kwEl && 'value' in kwEl ? String(kwEl.value) : ''
  const keywords = rawKeywords
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  const emotion = emoEl && 'value' in emoEl ? String(emoEl.value).trim() : ''
  const danmakuTemplate = dmEl && 'value' in dmEl ? String(dmEl.value).trim() : ''
  const ttsTemplate = ttsEl && 'value' in ttsEl ? String(ttsEl.value).trim() : ''

  try {
    await bridge.callRpc('liveStudio/upsertRule', {
      name,
      eventType,
      match: keywords.length > 0 ? { keywords } : {},
      actions: {
        ...(danmakuTemplate ? { danmakuTemplate } : {}),
        ...(ttsTemplate ? { ttsTemplate } : {}),
        ...(emotion ? { emotion } : {}),
        stopPropagation: Boolean(stopEl && 'checked' in stopEl && stopEl.checked),
      },
    })
    if (nameEl && 'value' in nameEl) nameEl.value = ''
    await bridge.toast(`已保存规则 ${name}`, 'success')
    await refreshVoiceRules()
  } catch (error) {
    setStatus(`保存规则失败: ${formatError(error)}`)
  }
})
