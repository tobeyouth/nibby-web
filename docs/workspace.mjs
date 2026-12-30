const HEX_64 = /^[\da-f]{64}$/

const AGENT_LABELS = {
  pi: 'Pi',
  codex: 'Codex',
  claude: 'Claude',
  cursor: 'Cursor',
  antigravity: 'Antigravity',
}

const KIND_LABELS = {
  idle: '空闲',
  working: '工作中',
  compacting: '压缩上下文',
  interrupted: '已中断',
  waiting: '等待处理',
  completed: '已完成',
  failed: '异常',
  closed: '已关闭',
}

const CONNECTION_LABELS = {
  live: '心跳在线',
  loaded: '线程已加载',
  events: '仅事件',
  stale: '心跳离线',
  disconnected: '未连接',
  closed: '已关闭',
}

const DELIVERY_LABELS = {
  sending: '发送中',
  queued: '已入队',
  accepted: '已接收',
  consumed: '已消费',
  failed: '投递失败',
  unknown: '结果未知',
  unconfirmed: '未确认',
}

export function createWorkspace() {
  return {
    sessions: [],
    activeId: null,
    revisions: new Map(),
    unread: new Set(),
    threads: new Map(),
    drafts: new Map(),
    receipts: new Map(),
  }
}

export function ensureThread(ws, id) {
  let thread = ws.threads.get(id)
  if (!thread) {
    thread = {
      messages: [],
      before: '',
      loaded: false,
      loading: false,
      loadingOlder: false,
      unavailable: false,
      hasOlderLoaded: false,
      fetchedRevision: null,
      inFlightRevision: null,
    }
    ws.threads.set(id, thread)
  }
  return thread
}

export function applyState(ws, sessions) {
  const list = Array.isArray(sessions) ? sessions : []
  const present = new Set()

  for (const s of list) {
    present.add(s.id)
    const prevRev = ws.revisions.get(s.id)
    if (prevRev !== undefined && prevRev !== s.revision && s.id !== ws.activeId) {
      ws.unread.add(s.id)
    }
    ws.revisions.set(s.id, s.revision)
    const thread = ws.threads.get(s.id)
    if (thread && prevRev !== s.revision) {
      thread.unavailable = false
    }
  }

  for (const id of [...ws.revisions.keys()]) {
    if (!present.has(id)) {
      ws.revisions.delete(id)
      ws.unread.delete(id)
      ws.threads.delete(id)
      ws.receipts.delete(id)
    }
  }

  ws.sessions = list
  if (!ws.activeId || !present.has(ws.activeId)) {
    ws.activeId = list.length > 0 ? list[0].id : null
  }
  if (ws.activeId) {
    ws.unread.delete(ws.activeId)
  }
}

export function selectSession(ws, id) {
  if (!ws.sessions.some(s => s.id === id)) return false
  ws.activeId = id
  ws.unread.delete(id)
  return true
}

export function getActiveSession(ws) {
  if (!ws.activeId) return null
  return ws.sessions.find(s => s.id === ws.activeId) || null
}

export function nextHistoryRequest(ws) {
  const active = getActiveSession(ws)
  if (!active) return null
  const thread = ensureThread(ws, active.id)
  if (thread.loading || thread.unavailable) return null
  if (!thread.loaded || thread.fetchedRevision !== active.revision) {
    return { op: 'history', session: active.id }
  }
  return null
}

export function markHistoryLoading(ws, id, mode, revision) {
  const thread = ensureThread(ws, id)
  if (mode === 'older') {
    thread.loadingOlder = true
  } else {
    thread.loading = true
    thread.inFlightRevision = revision
  }
  thread.unavailable = false
}

function mergeMessages(existing, incoming, mode) {
  const byId = new Map()
  const order = []
  const insert = list => {
    for (const item of list) {
      if (!byId.has(item.id)) order.push(item.id)
      byId.set(item.id, item)
    }
  }
  if (mode === 'older') {
    insert(incoming)
    insert(existing)
  } else {
    insert(existing)
    insert(incoming)
  }
  const merged = order.map(id => byId.get(id))
  merged.sort((a, b) => (a.at || 0) - (b.at || 0))
  return merged
}

export function applyHistory(ws, id, requestedBefore, messages, nextBefore) {
  const thread = ensureThread(ws, id)
  const list = Array.isArray(messages) ? messages : []
  const isOlder = Boolean(requestedBefore)

  if (isOlder) {
    thread.loadingOlder = false
    thread.hasOlderLoaded = true
    thread.messages = mergeMessages(thread.messages, list, 'older')
    thread.before = nextBefore || ''
  } else {
    thread.loading = false
    thread.loaded = true
    thread.unavailable = false
    thread.fetchedRevision = thread.inFlightRevision ?? ws.revisions.get(id) ?? ''
    thread.inFlightRevision = null
    if (thread.hasOlderLoaded && thread.messages.length > 0) {
      thread.messages = mergeMessages(thread.messages, list, 'latest')
    } else {
      thread.messages = list.slice().sort((a, b) => (a.at || 0) - (b.at || 0))
      thread.before = nextBefore || ''
    }
  }
}

export function applyHistoryUnavailable(ws, id) {
  const thread = ensureThread(ws, id)
  thread.loading = false
  thread.loadingOlder = false
  thread.inFlightRevision = null
  thread.unavailable = true
}

export function resetInFlight(ws) {
  for (const thread of ws.threads.values()) {
    thread.loading = false
    thread.loadingOlder = false
    thread.inFlightRevision = null
  }
}

export function invalidateThread(ws, id) {
  const thread = ws.threads.get(id)
  if (!thread) return
  thread.fetchedRevision = null
  thread.unavailable = false
}

export function tabsSignature(ws) {
  return `${ws.activeId || ''}|` + ws.sessions.map(s => {
    const unread = ws.unread.has(s.id) ? '1' : '0'
    return `${s.id}:${s.title}:${s.project}:${s.agent}:${s.kind}:${unread}`
  }).join('|')
}

export function messagesSignature(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return ''
  return messages.map(m => `${m.id}:${m.role}:${m.at || 0}:${m.delivery || ''}:${m.text || ''}`).join('\0')
}

export function parseTextBlocks(text) {
  const source = String(text ?? '')
  const lines = source.split('\n')
  const blocks = []
  let textLines = []
  let codeLines = null
  let codeLang = ''

  const flushText = () => {
    if (textLines.length === 0) return
    blocks.push({ type: 'text', text: textLines.join('\n') })
    textLines = []
  }

  for (const line of lines) {
    const fence = line.match(/^```([\w.+-]*)\s*$/)
    if (fence) {
      if (codeLines === null) {
        flushText()
        codeLang = fence[1] || ''
        codeLines = []
      } else {
        blocks.push({ type: 'code', lang: codeLang, text: codeLines.join('\n') })
        codeLines = null
        codeLang = ''
      }
    } else if (codeLines !== null) {
      codeLines.push(line)
    } else {
      textLines.push(line)
    }
  }

  if (codeLines !== null) {
    blocks.push({ type: 'code', lang: codeLang, text: codeLines.join('\n') })
  } else {
    flushText()
  }

  return blocks.length > 0 ? blocks : [{ type: 'text', text: source }]
}

export function deliveryLabel(status) {
  return DELIVERY_LABELS[status] || status || ''
}

export function receiptSummary(msg) {
  switch (msg.op) {
    case 'receipt':
      switch (msg.status) {
        case 'sending':
          return { tone: 'pending', text: '主机发送中…' }
        case 'queued':
          return { tone: 'ok', text: '已加入队列，等待 Agent 消费' }
        case 'accepted':
          return { tone: 'ok', text: 'Agent 已接收' }
        case 'consumed':
          return { tone: 'ok', text: 'Agent 已消费' }
        case 'failed':
          return { tone: 'error', text: '投递失败，请检查主机或原终端' }
        case 'unknown':
          return { tone: 'warn', text: '投递结果未知，请先核对主机' }
        case 'unconfirmed':
          return { tone: 'warn', text: '投递未确认，请先核对主机' }
        default:
          return { tone: 'ok', text: '主机已接收' }
      }
    case 'forbidden':
      return { tone: 'error', text: '无发送权限或当前会话不可发送' }
    case 'conflict':
      return { tone: 'error', text: '请求编号冲突' }
    case 'full':
      return { tone: 'error', text: '设备回执记录已满（1000 条），请重新配对' }
    case 'unknown':
      return { tone: 'warn', text: '主机未找到该请求记录，请先核对主机' }
    default:
      return { tone: 'error', text: '发送异常' }
  }
}

export function sessionStatusMeta(session) {
  const agentLabel = AGENT_LABELS[session.agent] || session.agent || 'Agent'
  const kindLabel = KIND_LABELS[session.kind] || session.kind || '未知'
  const connectionLabel = CONNECTION_LABELS[session.connection] || session.connection || ''
  let dotState = 'idle'
  if (session.kind === 'working' || session.kind === 'compacting') dotState = 'working'
  else if (session.kind === 'waiting') dotState = 'waiting'
  else if (session.kind === 'failed') dotState = 'error'
  else if (session.kind === 'closed') dotState = 'closed'
  else if (session.kind === 'completed') dotState = 'done'
  return { agentLabel, kindLabel, connectionLabel, dotState }
}

export function validateDevice(device, validAddress) {
  if (!device || typeof device !== 'object') return false
  if (!validAddress(device.addr) || !HEX_64.test(device.token) || device.invite) return false
  if (device.pending !== undefined && !HEX_64.test(device.pending)) return false
  if (device.pendingSession !== undefined && !HEX_64.test(device.pendingSession)) return false
  return true
}

export function normalizePending(device) {
  if (!device?.pending) return null
  return {
    id: device.pending,
    session: device.pendingSession || null,
  }
}
