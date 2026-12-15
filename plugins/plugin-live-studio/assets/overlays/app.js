import { createElement, createStudioBridge, formatError } from '../shared/bridge.js'

const APP_ID = 'live-studio-overlays'

const tokensList = document.getElementById('ov-tokens')
const issuedBox = document.getElementById('ov-issued-box')
const statsEl = document.getElementById('ov-stats')
const statusEl = document.getElementById('ov-status')

function setStatus(message) {
  if (statusEl) statusEl.textContent = message
}

function renderTokens(tokens) {
  if (!tokensList) return
  if (!Array.isArray(tokens) || tokens.length === 0) {
    tokensList.replaceChildren(
      createElement('li', { className: 'studio-list-item', text: '暂无已签发叠加层令牌' }),
    )
    return
  }
  const nodes = tokens.map((token) => {
    const viewsText = Array.isArray(token.allowedViews) ? token.allowedViews.join(', ') : ''
    const info = createElement('div', {}, [
      createElement('strong', { text: String(token.label || token.id) }),
      createElement('div', {
        className: 'studio-mono',
        text: `id=${String(token.id || '')} · views=[${viewsText}]`,
      }),
    ])
    const statusBadge = createElement('span', {
      className: `studio-badge ${token.isRevoked ? 'danger' : 'ok'}`,
      text: token.isRevoked ? '已吊销' : '生效中',
    })
    const actions = [statusBadge]
    if (!token.isRevoked) {
      const revokeBtn = createElement('button', {
        type: 'button',
        className: 'danger',
        text: '吊销并踢下线',
      })
      revokeBtn.addEventListener('click', async () => {
        try {
          await bridge.callRpc('liveStudio/revokeOverlayToken', { id: token.id })
          await bridge.toast(`已吊销叠加层令牌 ${String(token.label || token.id)}`, 'warn')
          await refreshOverlays()
        } catch (error) {
          setStatus(`吊销失败: ${formatError(error)}`)
        }
      })
      actions.push(revokeBtn)
    }
    return createElement('li', { className: 'studio-list-item' }, [
      info,
      createElement('div', { className: 'studio-row' }, actions),
    ])
  })
  tokensList.replaceChildren(...nodes)
}

async function refreshOverlays() {
  try {
    const [tokensRes, stats] = await Promise.all([
      bridge.callRpc('liveStudio/listOverlayTokens', {}),
      bridge.callRpc('liveStudio/getStats', {}),
    ])
    renderTokens(Array.isArray(tokensRes?.items) ? tokensRes.items : [])
    if (statsEl) statsEl.textContent = `在线叠加层连接: ${String(stats?.connectedOverlays ?? 0)}`
    setStatus('叠加层令牌已同步')
  } catch (error) {
    setStatus(`同步失败: ${formatError(error)}`)
  }
  bridge.resize()
}

const bridge = createStudioBridge(APP_ID, () => {
  void refreshOverlays()
})

document.getElementById('btn-refresh')?.addEventListener('click', () => {
  void refreshOverlays()
})

document.getElementById('btn-issue')?.addEventListener('click', async () => {
  const labelEl = document.getElementById('ov-label')
  const sizeEl = document.getElementById('ov-font-size')
  const colorEl = document.getElementById('ov-color')
  const label = labelEl && 'value' in labelEl ? String(labelEl.value).trim() : ''
  if (!label) {
    setStatus('请输入 OBS 来源备注名')
    return
  }
  const viewBoxes = document.querySelectorAll('input.ov-view')
  const views = []
  for (const box of viewBoxes) {
    if ('checked' in box && box.checked && 'value' in box) {
      views.push(String(box.value))
    }
  }
  if (views.length === 0) {
    setStatus('请至少选择一个视图')
    return
  }

  const style = {}
  const fontSize = sizeEl && 'value' in sizeEl ? String(sizeEl.value).trim() : ''
  const color = colorEl && 'value' in colorEl ? String(colorEl.value).trim() : ''
  if (fontSize) style.fontSize = fontSize
  if (color) style.color = color

  try {
    const issued = await bridge.callRpc('liveStudio/issueOverlayToken', { label, views, style })
    if (issuedBox) {
      const lines = views.map((view) => `/overlay/${view}?token=${String(issued.rawToken || '')}`)
      issuedBox.textContent = lines.join('\n')
    }
    if (labelEl && 'value' in labelEl) labelEl.value = ''
    await bridge.toast('已签发只读叠加层令牌（请立即复制链接）', 'success')
    await refreshOverlays()
  } catch (error) {
    setStatus(`签发失败: ${formatError(error)}`)
  }
})
