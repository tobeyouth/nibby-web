import { frames } from './stream.mjs'
import {
  createWorkspace,
  ensureThread,
  applyState,
  selectSession,
  getActiveSession,
  nextHistoryRequest,
  markHistoryLoading,
  applyHistory,
  applyHistoryUnavailable,
  resetInFlight,
  invalidateThread,
  tabsSignature,
  messagesSignature,
  parseTextBlocks,
  deliveryLabel,
  receiptSummary,
  sessionStatusMeta,
  validateDevice,
  normalizePending,
} from './workspace.mjs'

const $ = id => document.getElementById(id)
const encoder = new TextEncoder()
const random = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('')

let preview, storageKey
const validAddress = addr => typeof addr === 'string' && (preview ? addr === 'local' : /^tc[\w-]{10,8000}$/.test(addr))

let device, storage, link, retry, heartbeat, watchdog
let backoff = 1000
let protocolMode = null // 'workspace' | 'lab' | null
let pendingSend = null // { id, session, text }
let labPendingText
let ws = createWorkspace()
let historyQueue = new Map() // sessionId -> [{ before, mode }]
let lastSyncAt = ''
let renderedSessionId = null
let lastTabsSig = ''
let lastMessagesSig = ''
let stickToBottom = true

function persistDevice() {
  storage.setItem(storageKey, JSON.stringify(device))
}

function updateView(phaseName, text) {
  document.body.dataset.phase = phaseName
  $('status').textContent = text

  const paired = Boolean(device && !device.invite)
  const inWorkspace = paired && protocolMode === 'workspace'
  const inLab = paired && protocolMode === 'lab'

  document.body.dataset.view = inWorkspace ? 'workspace' : 'auth'
  $('auth-main').hidden = inWorkspace
  $('workspace').hidden = !inWorkspace
  $('pair').hidden = Boolean(device)
  $('confirm').hidden = phaseName !== 'confirm'
  $('connecting').hidden = phaseName !== 'connecting' || inWorkspace || inLab
  $('lab').hidden = !inLab
  $('forget').hidden = !device
  $('subtitle').textContent = inLab ? '远程实验室' : '远程工作区'

  if (inLab) {
    $('lab-send').disabled = phaseName !== 'ready' || Boolean(device?.pending)
  }
  if (inWorkspace) {
    renderComposer()
  }
}

function clearHistoryQueue() {
  historyQueue.clear()
  resetInFlight(ws)
}

function disconnect() {
  clearInterval(heartbeat)
  clearTimeout(watchdog)
  clearHistoryQueue()
  const old = link
  link = null
  old?.close?.()
}

function reset(reason) {
  clearTimeout(retry)
  disconnect()
  try { storage?.removeItem(storageKey) }
  catch { reason = '凭证清除失败，请清除网站数据并在主机撤销' }

  device = undefined
  protocolMode = null
  pendingSend = null
  labPendingText = undefined
  ws = createWorkspace()
  lastSyncAt = ''
  renderedSessionId = null
  lastTabsSig = ''
  lastMessagesSig = ''
  stickToBottom = true

  $('remember').checked = false
  $('code').textContent = ''
  $('note').textContent = ''
  $('body').value = ''
  $('lab-body').value = ''
  $('lab-receipt').textContent = ''
  delete $('lab-receipt').dataset.result
  $('lab-messages').replaceChildren()
  $('count').textContent = $('updated').textContent = '…'
  $('tabs').replaceChildren()
  $('messages').replaceChildren()
  updateView(reason ? 'denied' : 'idle', reason || '未连接')
}

function offline() {
  disconnect()
  if (device?.invite) return reset('配对中断')
  updateView('offline', '离线 · 等待重连')
  const pending = normalizePending(device)
  if (pending) {
    if (protocolMode === 'workspace') {
      const target = pending.session || ws.activeId
      if (target) ws.receipts.set(target, { tone: 'warn', text: '连接断开，重连后将自动查询回执' })
      renderComposer()
    } else if (protocolMode === 'lab') {
      $('lab-receipt').textContent = '结果未知，待查询'
    }
  }
  retry = setTimeout(connect, backoff)
  backoff = Math.min(backoff * 2, 15000)
}

function send(request) {
  try { link.send(encoder.encode(JSON.stringify(request) + '\n')) }
  catch { offline() }
}

function deadline(ms) {
  clearTimeout(watchdog)
  watchdog = setTimeout(offline, ms)
}

function enqueueHistory(sessionId, before = '') {
  if (!link || document.body.dataset.phase !== 'ready') return
  const session = ws.sessions.find(s => s.id === sessionId)
  if (!session) return
  const mode = before ? 'older' : 'latest'
  const thread = ensureThread(ws, sessionId)
  if (mode === 'older' && thread.loadingOlder) return
  if (mode === 'latest' && thread.loading) return

  markHistoryLoading(ws, sessionId, mode, session.revision)
  const queue = historyQueue.get(sessionId) || []
  queue.push({ before, mode })
  historyQueue.set(sessionId, queue)

  const req = before ? { op: 'history', session: sessionId, before } : { op: 'history', session: sessionId }
  send(req)
  if (sessionId === ws.activeId) renderStreamChrome()
}

function maybeFetchActiveHistory() {
  if (!link || document.body.dataset.phase !== 'ready' || protocolMode !== 'workspace') return
  const req = nextHistoryRequest(ws)
  if (req) enqueueHistory(req.session)
}

function formatTime(at) {
  if (!at) return ''
  const d = new Date(at)
  const now = new Date()
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
  return sameDay
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
    : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

function isNearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 64
}

function renderTabs() {
  const sig = tabsSignature(ws)
  if (sig === lastTabsSig) return
  lastTabsSig = sig
  const tabsEl = $('tabs')
  const frag = document.createDocumentFragment()
  for (const s of ws.sessions) {
    const meta = sessionStatusMeta(s)
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'tab'
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(s.id === ws.activeId))
    btn.tabIndex = s.id === ws.activeId ? 0 : -1
    btn.dataset.sessionId = s.id
    btn.title = [s.title || s.project || '未命名会话', meta.agentLabel, meta.kindLabel, s.project].filter(Boolean).join(' · ')

    const dot = document.createElement('span')
    dot.className = 'tab-dot'
    dot.dataset.state = meta.dotState

    const agent = document.createElement('span')
    agent.className = 'tab-agent'
    agent.textContent = meta.agentLabel

    const title = document.createElement('span')
    title.className = 'tab-title'
    title.textContent = s.title || s.project || '未命名会话'

    btn.append(dot, agent, title)
    if (ws.unread.has(s.id)) {
      const unread = document.createElement('span')
      unread.className = 'tab-unread'
      unread.setAttribute('aria-label', '有新动态')
      btn.append(unread)
    }
    btn.onclick = () => switchTab(s.id)
    frag.append(btn)
  }
  tabsEl.replaceChildren(frag)
}

function renderSessionHeader(session) {
  const meta = sessionStatusMeta(session)
  $('session-title').textContent = session.title || session.project || '未命名会话'
  $('session-agent').textContent = meta.agentLabel

  const kindEl = $('session-kind')
  kindEl.textContent = meta.kindLabel
  kindEl.className = 'badge'
  if (meta.dotState === 'waiting') kindEl.classList.add('badge-warn')
  else if (meta.dotState === 'error') kindEl.classList.add('badge-error')
  else if (meta.dotState === 'idle' || meta.dotState === 'closed') kindEl.classList.add('badge-subtle')

  const connEl = $('session-connection')
  connEl.textContent = meta.connectionLabel
  connEl.hidden = !meta.connectionLabel

  const projEl = $('session-project')
  projEl.textContent = session.project || ''
  projEl.hidden = !session.project

  $('session-readonly').hidden = Boolean(session.canSend)
  $('sync-time').textContent = lastSyncAt ? `同步于 ${lastSyncAt}` : ''
}

function renderMessageBody(text) {
  const wrap = document.createElement('div')
  wrap.className = 'msg-body'
  for (const block of parseTextBlocks(text)) {
    if (block.type === 'code') {
      const box = document.createElement('div')
      box.className = 'msg-code-wrap'
      if (block.lang) {
        const lang = document.createElement('div')
        lang.className = 'msg-code-lang'
        lang.textContent = block.lang
        box.append(lang)
      }
      const pre = document.createElement('pre')
      pre.className = 'msg-code'
      const code = document.createElement('code')
      code.textContent = block.text
      pre.append(code)
      box.append(pre)
      wrap.append(box)
    } else {
      const p = document.createElement('div')
      p.className = 'msg-text'
      p.textContent = block.text
      wrap.append(p)
    }
  }
  return wrap
}

function renderStreamChrome() {
  const session = getActiveSession(ws)
  if (!session) return
  const thread = ensureThread(ws, session.id)
  const olderWrap = $('older-wrap')
  const loadOlderBtn = $('load-older')
  const stateEl = $('stream-state')

  olderWrap.hidden = !thread.before
  loadOlderBtn.disabled = thread.loadingOlder || document.body.dataset.phase !== 'ready'
  loadOlderBtn.textContent = thread.loadingOlder ? '正在加载更早消息…' : '加载更早消息'

  if (thread.unavailable && thread.messages.length === 0) {
    stateEl.hidden = false
    stateEl.replaceChildren()
    const msg = document.createElement('span')
    msg.textContent = '暂无法读取该会话历史'
    const retryBtn = document.createElement('button')
    retryBtn.type = 'button'
    retryBtn.className = 'btn-secondary btn-sm'
    retryBtn.textContent = '重试'
    retryBtn.onclick = () => {
      invalidateThread(ws, session.id)
      maybeFetchActiveHistory()
    }
    stateEl.append(msg, retryBtn)
  } else if (!thread.loaded && thread.loading) {
    stateEl.hidden = false
    stateEl.textContent = '正在加载会话历史…'
  } else if (thread.loaded && thread.messages.length === 0) {
    stateEl.hidden = false
    stateEl.textContent = '暂无对话记录'
  } else {
    stateEl.hidden = true
  }
}

function renderMessages({ preserveScroll = false, forceBottom = false, forceRender = false } = {}) {
  const session = getActiveSession(ws)
  if (!session) return
  const thread = ensureThread(ws, session.id)
  const sig = `${session.id}\x01${messagesSignature(thread.messages)}`
  if (!forceRender && sig === lastMessagesSig) {
    renderStreamChrome()
    return
  }
  lastMessagesSig = sig
  const meta = sessionStatusMeta(session)
  const wrap = $('stream-wrap')
  const list = $('messages')

  const prevHeight = wrap.scrollHeight
  const prevTop = wrap.scrollTop
  const wasNearBottom = stickToBottom || isNearBottom(wrap)

  const frag = document.createDocumentFragment()
  for (const m of thread.messages) {
    const li = document.createElement('li')
    li.className = 'msg'
    li.dataset.role = m.role === 'user' ? 'user' : 'assistant'

    const header = document.createElement('div')
    header.className = 'msg-meta'
    const who = document.createElement('span')
    who.textContent = m.role === 'user' ? '我' : meta.agentLabel
    header.append(who)
    if (m.at) {
      const time = document.createElement('time')
      time.textContent = formatTime(m.at)
      header.append(time)
    }
    if (m.delivery) {
      const badge = document.createElement('span')
      badge.className = 'msg-delivery'
      badge.dataset.delivery = m.delivery
      badge.textContent = deliveryLabel(m.delivery)
      header.append(badge)
    }
    li.append(header, renderMessageBody(m.text))
    frag.append(li)
  }
  list.replaceChildren(frag)
  renderStreamChrome()

  if (preserveScroll) {
    wrap.scrollTop = prevTop + (wrap.scrollHeight - prevHeight)
  } else if (forceBottom || wasNearBottom) {
    wrap.scrollTop = wrap.scrollHeight
    stickToBottom = true
    $('jump-latest').hidden = true
  } else if (thread.messages.length > 0) {
    $('jump-latest').hidden = false
  }
}

function updateByteCounter() {
  const text = $('body').value
  const len = encoder.encode(text).length
  const el = $('bytes')
  el.hidden = len < 7500
  el.dataset.over = String(len > 10000)
  el.textContent = `${len} / 10000 字节`
}

function renderComposer() {
  const session = getActiveSession(ws)
  const ready = document.body.dataset.phase === 'ready'
  const pending = normalizePending(device)
  const bodyEl = $('body')
  const sendBtn = $('send')
  const noticeEl = $('composer-notice')
  const receiptEl = $('receipt')

  if (!session) {
    bodyEl.disabled = true
    sendBtn.disabled = true
    noticeEl.hidden = true
    receiptEl.textContent = ''
    delete receiptEl.dataset.tone
    return
  }

  const canWrite = Boolean(session.canSend)
  bodyEl.disabled = !canWrite
  bodyEl.placeholder = canWrite ? `回复 ${session.title || session.project || '此会话'}…` : '当前会话不可从远程发送'
  sendBtn.disabled = !ready || !canWrite || Boolean(pending)

  if (!canWrite) {
    noticeEl.hidden = false
    noticeEl.textContent = session.kind === 'closed'
      ? '该会话已结束，仅支持查看历史记录。'
      : '该会话当前为只读状态或未开启发送权限（可在 Nibby 桌面端检查连接与授权）。'
  } else {
    noticeEl.hidden = true
  }

  const summary = ws.receipts.get(session.id)
  if (summary) {
    receiptEl.textContent = summary.text
    receiptEl.dataset.tone = summary.tone
  } else if (pending && (!pending.session || pending.session === session.id)) {
    receiptEl.textContent = '正在等待上一条消息回执…'
    receiptEl.dataset.tone = 'pending'
  } else {
    receiptEl.textContent = ''
    delete receiptEl.dataset.tone
  }
  updateByteCounter()
}

function renderWorkspace({ forceBottom = false } = {}) {
  renderTabs()
  const session = getActiveSession(ws)
  const hasSessions = ws.sessions.length > 0

  $('empty-sessions').hidden = hasSessions
  $('session-pane').hidden = !hasSessions
  if (!hasSessions) {
    $('empty-sync').textContent = lastSyncAt ? `最近同步：${lastSyncAt}` : ''
    renderedSessionId = null
    return
  }

  const switched = renderedSessionId !== session.id
  if (switched) {
    renderedSessionId = session.id
    lastMessagesSig = ''
    stickToBottom = true
    $('body').value = ws.drafts.get(session.id) || ''
    $('jump-latest').hidden = true
  }

  renderSessionHeader(session)
  if (switched || forceBottom) {
    renderMessages({ forceBottom: true, forceRender: switched })
  }
  renderComposer()
}

function switchTab(id) {
  if (ws.activeId === id) return
  if (ws.activeId) {
    ws.drafts.set(ws.activeId, $('body').value)
  }
  if (!selectSession(ws, id)) return
  renderWorkspace({ forceBottom: true })
  maybeFetchActiveHistory()
}

function handleWorkspaceReceipt(m) {
  const pending = normalizePending(device)
  if (!pending || (m.id && m.id !== pending.id)) return

  const targetSession = m.session || pending.session || ws.activeId
  const summary = receiptSummary(m)
  if (targetSession) {
    ws.receipts.set(targetSession, summary)
  }

  const accepted = m.op === 'receipt' && !['failed', 'unknown', 'unconfirmed'].includes(m.status)
  if (accepted && targetSession) {
    if (pendingSend && pendingSend.id === pending.id && (ws.drafts.get(targetSession) ?? '') === pendingSend.text) {
      ws.drafts.delete(targetSession)
      if (ws.activeId === targetSession && $('body').value === pendingSend.text) {
        $('body').value = ''
      }
    }
    invalidateThread(ws, targetSession)
  }

  pendingSend = null
  delete device.pending
  delete device.pendingSession
  persistDevice()
  renderComposer()
  maybeFetchActiveHistory()
}

function handleLabMessage(m) {
  switch (m.op) {
    case 'state':
      $('count').textContent = m.seq
      $('updated').textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      break
    case 'accepted':
    case 'unknown':
    case 'full':
    case 'conflict': {
      if (!device.pending || m.id !== device.pending) return
      const ok = m.op === 'accepted'
      $('lab-receipt').dataset.result = m.op
      $('lab-receipt').textContent = ok
        ? `主机已接收 #${m.seq}`
        : ({ unknown: '结果未知，请先核对主机', full: '实验记录已满', conflict: '请求编号冲突' })[m.op]
      if (ok && labPendingText) {
        const li = document.createElement('li')
        const meta = document.createElement('span')
        meta.textContent = `我 · #${m.seq}`
        li.append(meta, labPendingText)
        const list = $('lab-messages')
        list.append(li)
        if (list.children.length > 20) list.firstChild.remove()
        list.scrollTop = list.scrollHeight
        if ($('lab-body').value === labPendingText) $('lab-body').value = ''
      }
      labPendingText = undefined
      delete device.pending
      delete device.pendingSession
      persistDevice()
      $('lab-send').disabled = false
      break
    }
    default:
      reset('授权无效或已撤销')
  }
}

function receive(m) {
  deadline(15000)
  if (m.op === 'confirm') {
    $('code').textContent = m.code
    updateView('confirm', '待确认')
    deadline(125000)
    return
  }
  if (m.op === 'ready') {
    delete device.invite
    persistDevice()
    $('code').textContent = ''
    protocolMode = m.status === 'workspace' ? 'workspace' : 'lab'
    if (protocolMode === 'lab') {
      $('lab-mode').textContent = device.addr === 'local' ? '本机预览' : 'Tailcat'
    }
    updateView('ready', '在线')
    backoff = 1000
    heartbeat = setInterval(() => send({ op: 'sync' }), 10000)
    if (device.pending) send({ op: 'status', id: device.pending })
    if (link) send({ op: 'sync' })
    return
  }
  if (m.op === 'denied' || m.op === 'invalid') {
    return reset('授权无效或已撤销')
  }

  if (protocolMode === 'lab') {
    return handleLabMessage(m)
  }

  // Workspace protocol
  switch (m.op) {
    case 'state': {
      lastSyncAt = new Date().toLocaleTimeString('zh-CN', { hour12: false })
      applyState(ws, m.sessions)
      renderWorkspace()
      maybeFetchActiveHistory()
      break
    }
    case 'history': {
      const queue = historyQueue.get(m.session)
      const req = queue?.shift() || { before: '', mode: 'latest' }
      const thread = ensureThread(ws, m.session)
      const firstLoad = !thread.loaded && req.mode === 'latest'
      applyHistory(ws, m.session, req.before, m.messages, m.before)
      if (m.session === ws.activeId) {
        renderMessages({
          preserveScroll: req.mode === 'older',
          forceBottom: firstLoad,
        })
      }
      break
    }
    case 'unavailable': {
      const queue = historyQueue.get(m.session)
      queue?.shift()
      applyHistoryUnavailable(ws, m.session)
      if (m.session === ws.activeId) {
        renderStreamChrome()
      }
      break
    }
    case 'receipt':
    case 'forbidden':
    case 'conflict':
    case 'full':
    case 'unknown':
      handleWorkspaceReceipt(m)
      break
    default:
      reset('授权无效或已撤销')
  }
}

function connect() {
  clearTimeout(retry)
  disconnect()
  updateView('connecting', '正在连接')
  deadline(70000)
  const read = frames()
  const receiveData = data => {
    if (link !== current) return
    if (!data) return offline()
    if (data === 'open') {
      deadline(15000)
      return send({ op: 'hello', token: device.token, invite: device.invite })
    }
    try {
      for (const m of read(data)) {
        if (link !== current) return
        receive(m)
      }
    } catch {
      reset('响应或设备存储异常')
    }
  }
  const current = link = {}
  if (device.addr === 'local') {
    const wsLink = new WebSocket(`ws://${location.host}/preview`)
    wsLink.binaryType = 'arraybuffer'
    wsLink.onopen = () => receiveData('open')
    wsLink.onclose = () => receiveData(null)
    wsLink.onmessage = e => receiveData(new Uint8Array(e.data))
    current.send = data => wsLink.send(data)
    current.close = () => wsLink.close()
  } else {
    const worker = new Worker('./tunnel.js')
    worker.onmessage = e => receiveData(e.data)
    worker.onerror = () => receiveData(null)
    current.send = data => worker.postMessage(data)
    current.close = () => worker.terminate()
    worker.postMessage(device.addr)
  }
}

$('preview').onclick = async () => {
  if (!preview || device || $('pair').hidden) return
  $('preview').disabled = true
  try {
    const response = await fetch('/preview-invite', { method: 'POST', headers: { 'X-Nibby-Lab': 'preview' } })
    if (!response.ok) throw Error(response.status === 409 ? '主机已有配对设备' : '本机预览未启用')
    const token = await response.text()
    if (device) return
    $('invite').value = token
    $('pair').requestSubmit()
  } catch (err) {
    $('note').textContent = err.message
  } finally {
    $('preview').disabled = false
  }
}

$('pair').onsubmit = e => {
  e.preventDefault()
  if (device || $('pair').hidden) return
  const input = $('invite').value.trim()
  $('invite').value = ''
  const [addr, invite, extra] = input.split('.')
  if (!validAddress(addr) || !/^[\da-f]{64}$/.test(invite) || extra !== undefined) {
    $('note').textContent = '邀请格式错误'
    return
  }
  $('note').textContent = ''
  storage = $('remember').checked ? localStorage : sessionStorage
  device = { addr, invite, token: random() }
  connect()
}

$('composer').onsubmit = e => {
  e.preventDefault()
  if ($('send').disabled) return
  const session = getActiveSession(ws)
  if (!session || !session.canSend) return
  const text = $('body').value
  if (!text.trim() || text.includes('\0') || encoder.encode(text).length > 10000) {
    ws.receipts.set(session.id, { tone: 'error', text: '正文须为 1 至 10000 字节' })
    renderComposer()
    return
  }

  const reqId = random()
  pendingSend = { id: reqId, session: session.id, text }
  device.pending = reqId
  device.pendingSession = session.id
  try {
    persistDevice()
  } catch {
    delete device.pending
    delete device.pendingSession
    pendingSend = null
    ws.receipts.set(session.id, { tone: 'error', text: '无法记录请求，未发送' })
    renderComposer()
    return
  }

  ws.drafts.set(session.id, text)
  ws.receipts.set(session.id, { tone: 'pending', text: '正在发送，等待回执…' })
  renderComposer()
  send({ op: 'send', id: reqId, session: session.id, text })
}

$('lab-composer').onsubmit = e => {
  e.preventDefault()
  if ($('lab-send').disabled) return
  const text = $('lab-body').value
  if (!text.trim() || text.includes('\0') || encoder.encode(text).length > 10000) {
    $('lab-receipt').textContent = '正文须为 1 至 10000 字节'
    return
  }
  labPendingText = text
  device.pending = random()
  try {
    persistDevice()
  } catch {
    delete device.pending
    labPendingText = undefined
    $('lab-receipt').textContent = '无法记录请求，未发送'
    return
  }
  $('lab-send').disabled = true
  $('lab-receipt').dataset.result = 'pending'
  $('lab-receipt').textContent = '等待回执'
  send({ op: 'send', id: device.pending, text })
}

$('body').addEventListener('input', () => {
  if (ws.activeId) ws.drafts.set(ws.activeId, $('body').value)
  updateByteCounter()
})

$('body').addEventListener('keydown', e => {
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing) {
    e.preventDefault()
    $('composer').requestSubmit()
  }
})

$('tabs').addEventListener('keydown', e => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
  if (ws.sessions.length < 2) return
  const idx = ws.sessions.findIndex(s => s.id === ws.activeId)
  if (idx < 0) return
  e.preventDefault()
  const nextIdx = (idx + (e.key === 'ArrowRight' ? 1 : -1) + ws.sessions.length) % ws.sessions.length
  switchTab(ws.sessions[nextIdx].id)
  $('tabs').querySelector('[aria-selected="true"]')?.focus()
})

$('load-older').onclick = () => {
  const session = getActiveSession(ws)
  if (!session) return
  const thread = ensureThread(ws, session.id)
  if (thread.before) enqueueHistory(session.id, thread.before)
}

$('refresh').onclick = () => {
  const session = getActiveSession(ws)
  if (!session) return
  invalidateThread(ws, session.id)
  if (link) send({ op: 'sync' })
  maybeFetchActiveHistory()
}

$('stream-wrap').addEventListener('scroll', () => {
  const near = isNearBottom($('stream-wrap'))
  stickToBottom = near
  if (near) $('jump-latest').hidden = true
})

$('jump-latest').onclick = () => {
  const wrap = $('stream-wrap')
  wrap.scrollTop = wrap.scrollHeight
  stickToBottom = true
  $('jump-latest').hidden = true
}

$('forget').onclick = () => reset()
window.addEventListener('online', () => { if (document.body.dataset.phase === 'offline') connect() })
window.addEventListener('pageshow', e => { if (e.persisted) location.reload() })

async function start() {
  if (self !== top || !isSecureContext) {
    $('status').textContent = '请在独立的安全页面中打开'
    return
  }
  let mode = 'tailcat'
  // Only the lab server has a mode endpoint. Static sites have no API.
  if (location.hostname === '127.0.0.1' && !document.documentElement.hasAttribute('data-pages')) {
    const response = await fetch('/mode')
    mode = await response.text()
    if (!response.ok || !['preview', 'tailcat'].includes(mode)) throw Error('invalid mode')
  }
  preview = mode === 'preview'
  $('preview').hidden = !preview
  storageKey = preview ? 'nibby.remote.lab.preview' : 'nibby.remote.lab'
  // Keep one writer per origin so two tabs cannot lose a pending ID.
  await navigator.locks.request('nibby.remote.lab', { ifAvailable: true }, lock => {
    if (!lock) {
      $('pair').hidden = true
      $('status').textContent = '其他标签页使用中'
      return
    }
    storage = localStorage.getItem(storageKey) !== null ? localStorage : sessionStorage
    device = JSON.parse(storage.getItem(storageKey) || 'null')
    if (device && !validateDevice(device, validAddress)) {
      throw Error('invalid device')
    }
    if (device) connect()
    else updateView('idle', '未连接')
    return new Promise(resolve => window.addEventListener('pagehide', () => {
      clearTimeout(retry)
      disconnect()
      resolve()
    }, { once: true }))
  })
}

start().catch(() => {
  $('pair').hidden = true
  $('status').textContent = storageKey ? '设备存储不可用' : '无法确认连接模式'
})
