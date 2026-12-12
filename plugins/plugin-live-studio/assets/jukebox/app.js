import { createElement, createStudioBridge, formatError } from '../shared/bridge.js'

const APP_ID = 'live-studio-jukebox'

const currentEl = document.getElementById('jb-current')
const queueEl = document.getElementById('jb-queue')
const resultsEl = document.getElementById('jb-results')
const blocksEl = document.getElementById('jb-blocks')
const playlistsEl = document.getElementById('jb-playlists')
const targetPlaylistSelect = document.getElementById('jb-target-playlist')
const statusEl = document.getElementById('jb-status')

let currentQueueItems = []
let currentPlaylists = []

function setStatus(message) {
  if (statusEl) statusEl.textContent = message
}

function buildStrictTrackPayload(track) {
  return {
    source: String(track.source || ''),
    songId: String(track.songId || ''),
    title: String(track.title || ''),
    artist: String(track.artist || ''),
    album: String(track.album || ''),
    durationMs: Math.max(0, Math.trunc(Number(track.durationMs) || 0)),
    coverUrl: String(track.coverUrl || ''),
  }
}

function syncTargetPlaylistSelect(items) {
  if (!targetPlaylistSelect) return
  const prevValue = 'value' in targetPlaylistSelect ? String(targetPlaylistSelect.value) : ''
  if (!Array.isArray(items) || items.length === 0) {
    targetPlaylistSelect.replaceChildren(
      createElement('option', { value: '', text: '请先新建歌单' }),
    )
    return
  }
  const options = items.map((pl) => {
    const label = `${String(pl.name || pl.id || '')}${pl.kind === 'idle' && pl.enabled ? ' [空闲]' : ''}`
    const opt = createElement('option', { value: String(pl.id || ''), text: label })
    if (pl.id === prevValue && 'selected' in opt) opt.selected = true
    return opt
  })
  targetPlaylistSelect.replaceChildren(...options)
}

function renderCurrent(track, paused) {
  if (!currentEl) return
  if (!track) {
    currentEl.replaceChildren(createElement('span', { text: '当前空闲，无正在播放的曲目' }))
    return
  }
  const meta = createElement('div', {}, [
    createElement('strong', {
      text: `${String(track.title || '')} - ${String(track.artist || '')}`,
    }),
    createElement('div', {
      className: 'studio-mono',
      text: `点歌人: ${String(track.userName || '空闲歌单')} · 来源: ${String(track.source || '')}`,
    }),
  ])
  const badge = createElement('span', {
    className: `studio-badge ${paused ? 'danger' : 'ok'}`,
    text: paused ? '已暂停' : '播放中',
  })
  currentEl.replaceChildren(meta, badge)
}

function renderQueue(items) {
  currentQueueItems = Array.isArray(items) ? [...items] : []
  if (!queueEl) return
  if (currentQueueItems.length === 0) {
    queueEl.replaceChildren(
      createElement('li', { className: 'studio-list-item', text: '队列为空' }),
    )
    return
  }
  const nodes = currentQueueItems.map((item, idx) => {
    const info = createElement('div', {}, [
      createElement('strong', { text: `${String(idx + 1)}. ${String(item.title || '')}` }),
      createElement('div', {
        className: 'studio-mono',
        text: `${String(item.artist || '')} · 点歌: ${String(item.userName || '')}`,
      }),
    ])
    const playNowBtn = createElement('button', {
      type: 'button',
      className: 'primary',
      text: '立即播放',
    })
    playNowBtn.addEventListener('click', () => {
      void playQueueItemNow(item.id)
    })
    const upBtn = createElement('button', { type: 'button', text: '上移', disabled: idx === 0 })
    upBtn.addEventListener('click', () => {
      void moveQueueItemUp(idx)
    })
    const delBtn = createElement('button', { type: 'button', className: 'danger', text: '移除' })
    delBtn.addEventListener('click', () => {
      void removeItem(item.id)
    })
    return createElement('li', { className: 'studio-list-item' }, [
      info,
      createElement('div', { className: 'studio-row' }, [playNowBtn, upBtn, delBtn]),
    ])
  })
  queueEl.replaceChildren(...nodes)
}

function formatBlockLabel(block) {
  const target = String(block.target || 'any')
  const mode = String(block.matchMode || 'contains')
  const matcher = String(block.songId || block.pattern || '')
  const sourceSuffix = block.source ? ` (${String(block.source)})` : ''
  const reasonSuffix = block.reason ? ` · ${String(block.reason)}` : ''
  return `[${target}/${mode}] ${matcher}${sourceSuffix}${reasonSuffix}`
}

function renderBlocks(items) {
  if (!blocksEl) return
  if (!Array.isArray(items) || items.length === 0) {
    blocksEl.replaceChildren(
      createElement('li', { className: 'studio-list-item', text: '暂无黑名单规则' }),
    )
    return
  }
  const nodes = items.map((block) => {
    const info = createElement('span', {
      className: 'studio-mono',
      text: formatBlockLabel(block),
    })
    const removeBtn = createElement('button', { type: 'button', className: 'danger', text: '删除' })
    removeBtn.addEventListener('click', async () => {
      try {
        await bridge.callRpc('jukebox/removeBlock', { id: block.id })
        await refreshJukebox()
      } catch (error) {
        setStatus(`删除屏蔽失败: ${formatError(error)}`)
      }
    })
    return createElement('li', { className: 'studio-list-item' }, [info, removeBtn])
  })
  blocksEl.replaceChildren(...nodes)
}

function renderPlaylists(items) {
  currentPlaylists = Array.isArray(items) ? [...items] : []
  syncTargetPlaylistSelect(currentPlaylists)
  if (!playlistsEl) return
  if (currentPlaylists.length === 0) {
    playlistsEl.replaceChildren(
      createElement('li', { className: 'studio-list-item', text: '暂无已保存歌单' }),
    )
    return
  }
  const nodes = currentPlaylists.map((pl) => {
    const isActiveIdle = pl.kind === 'idle' && pl.enabled === true
    const info = createElement('div', {}, [
      createElement('strong', { text: String(pl.name || pl.id || '') }),
      createElement('div', {
        className: 'studio-mono',
        text: `id=${String(pl.id || '')} · 类型=${String(pl.kind || 'normal')} · 曲目=${String(pl.itemCount ?? 0)}${isActiveIdle ? ' · 已启用空闲轮播' : ''}`,
      }),
    ])
    const setIdleBtn = createElement('button', {
      type: 'button',
      text: isActiveIdle ? '空闲轮播中' : '设为空闲歌单',
      disabled: isActiveIdle,
    })
    setIdleBtn.addEventListener('click', async () => {
      try {
        await bridge.callRpc('jukebox/updatePlaylist', {
          id: pl.id,
          kind: 'idle',
          enabled: true,
        })
        await bridge.toast(`已启用空闲歌单: ${String(pl.name || pl.id)}`, 'success')
        await refreshJukebox()
      } catch (error) {
        setStatus(`设置空闲歌单失败: ${formatError(error)}`)
      }
    })
    const delBtn = createElement('button', { type: 'button', className: 'danger', text: '删除' })
    delBtn.addEventListener('click', async () => {
      try {
        await bridge.callRpc('jukebox/deletePlaylist', { id: pl.id })
        await refreshJukebox()
      } catch (error) {
        setStatus(`删除歌单失败: ${formatError(error)}`)
      }
    })
    return createElement('li', { className: 'studio-list-item' }, [
      info,
      createElement('div', { className: 'studio-row' }, [setIdleBtn, delBtn]),
    ])
  })
  playlistsEl.replaceChildren(...nodes)
}

async function playQueueItemNow(id) {
  try {
    await bridge.callRpc('jukebox/playNow', { id })
    await bridge.toast('已立即插播选中曲目', 'success')
    await refreshJukebox()
  } catch (error) {
    setStatus(`立即播放失败: ${formatError(error)}`)
  }
}

async function moveQueueItemUp(index) {
  if (index <= 0 || index >= currentQueueItems.length) return
  const orderedIds = currentQueueItems.map((entry) => String(entry.id || '')).filter(Boolean)
  if (index >= orderedIds.length) return
  const prevId = orderedIds[index - 1]
  orderedIds[index - 1] = orderedIds[index]
  orderedIds[index] = prevId
  try {
    await bridge.callRpc('jukebox/reorder', { orderedIds })
    await refreshJukebox()
  } catch (error) {
    setStatus(`排序失败: ${formatError(error)}`)
  }
}

async function removeItem(id) {
  try {
    await bridge.callRpc('jukebox/remove', { id })
    await refreshJukebox()
  } catch (error) {
    setStatus(`移除失败: ${formatError(error)}`)
  }
}

async function refreshJukebox() {
  try {
    const snap = await bridge.callRpc('jukebox/getSnapshot', {})
    renderCurrent(snap?.current || null, snap?.paused === true)
    renderQueue(snap?.queue || [])
    setStatus('点歌台状态已同步')
  } catch (error) {
    renderCurrent(null, false)
    renderQueue([])
    setStatus(`点歌台服务未挂载或不可用: ${formatError(error)}`)
  }

  try {
    const blocks = await bridge.callRpc('jukebox/listBlocks', {})
    renderBlocks(Array.isArray(blocks) ? blocks : blocks?.items || [])
  } catch {
    renderBlocks([])
  }

  try {
    const playlists = await bridge.callRpc('jukebox/listPlaylists', {})
    renderPlaylists(Array.isArray(playlists) ? playlists : playlists?.items || [])
  } catch {
    renderPlaylists([])
  }
  bridge.resize()
}

const bridge = createStudioBridge(APP_ID, () => {
  void refreshJukebox()
})

document.getElementById('btn-refresh')?.addEventListener('click', () => {
  void refreshJukebox()
})

document.getElementById('btn-skip')?.addEventListener('click', async () => {
  try {
    await bridge.callRpc('jukebox/skip', {})
    await bridge.toast('已切换下一首', 'info')
    await refreshJukebox()
  } catch (error) {
    setStatus(`切歌失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-search')?.addEventListener('click', async () => {
  const queryEl = document.getElementById('jb-query')
  const query = queryEl && 'value' in queryEl ? String(queryEl.value).trim() : ''
  if (!query || !resultsEl) return
  try {
    const res = await bridge.callRpc('jukebox/search', { query })
    const tracks = Array.isArray(res) ? res : Array.isArray(res?.tracks) ? res.tracks : []
    if (tracks.length === 0) {
      resultsEl.replaceChildren(
        createElement('li', { className: 'studio-list-item', text: '未搜到匹配曲目' }),
      )
      return
    }
    const nodes = tracks.map((track) => {
      const info = createElement('div', {}, [
        createElement('strong', {
          text: `${String(track.title || '')} - ${String(track.artist || '')}`,
        }),
        createElement('div', { className: 'studio-mono', text: String(track.source || '') }),
      ])
      const addToPlaylistBtn = createElement('button', {
        type: 'button',
        className: 'primary',
        text: '加入歌单',
      })
      addToPlaylistBtn.addEventListener('click', async () => {
        const playlistId =
          targetPlaylistSelect && 'value' in targetPlaylistSelect
            ? String(targetPlaylistSelect.value).trim()
            : ''
        if (!playlistId) {
          setStatus('请先创建并选择一个目标歌单')
          return
        }
        try {
          await bridge.callRpc('jukebox/addPlaylistItem', {
            playlistId,
            track: buildStrictTrackPayload(track),
          })
          await bridge.toast(`已加入歌单: ${String(track.title || '')}`, 'success')
          await refreshJukebox()
        } catch (error) {
          setStatus(`加入歌单失败: ${formatError(error)}`)
        }
      })
      return createElement('li', { className: 'studio-list-item' }, [info, addToPlaylistBtn])
    })
    resultsEl.replaceChildren(...nodes)
    bridge.resize()
  } catch (error) {
    setStatus(`搜索失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-create-pl')?.addEventListener('click', async () => {
  const nameEl = document.getElementById('jb-pl-name')
  const name = nameEl && 'value' in nameEl ? String(nameEl.value).trim() : ''
  if (!name) return
  try {
    await bridge.callRpc('jukebox/createPlaylist', { name })
    if (nameEl && 'value' in nameEl) nameEl.value = ''
    await refreshJukebox()
  } catch (error) {
    setStatus(`创建歌单失败: ${formatError(error)}`)
  }
})

document.getElementById('btn-add-block')?.addEventListener('click', async () => {
  const targetEl = document.getElementById('jb-block-target')
  const modeEl = document.getElementById('jb-block-mode')
  const valEl = document.getElementById('jb-block-value')
  const target = targetEl && 'value' in targetEl ? String(targetEl.value) : 'any'
  const matchMode = modeEl && 'value' in modeEl ? String(modeEl.value) : 'contains'
  const value = valEl && 'value' in valEl ? String(valEl.value).trim() : ''
  if (!value) return
  const payload =
    target === 'song' ? { target: 'song', songId: value } : { target, matchMode, pattern: value }
  try {
    await bridge.callRpc('jukebox/addBlock', payload)
    if (valEl && 'value' in valEl) valEl.value = ''
    await refreshJukebox()
  } catch (error) {
    setStatus(`添加屏蔽失败: ${formatError(error)}`)
  }
})
