import { frames } from './stream.mjs'

const $ = id => document.getElementById(id)
let preview, storageKey
const validAddress = addr => typeof addr === 'string' && (preview ? addr === 'local' : /^tc[\w-]{10,8000}$/.test(addr))
const encoder = new TextEncoder()
const random = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2,'0')).join('')
let device, storage, link, retry, heartbeat, watchdog, pendingText
let backoff = 1000

function phase(name, text) {
  document.body.dataset.phase = name
  $('status').textContent = text
  $('pair').hidden = !!device
  $('confirm').hidden = name !== 'confirm'
  $('session').hidden = !device || !!device.invite
  $('forget').hidden = !device
  $('send').disabled = name !== 'ready' || !!device?.pending
}

function reset(reason) {
  clearTimeout(retry)
  disconnect()
  try { storage.removeItem(storageKey) }
  catch { reason = '凭证清除失败，请清除网站数据并在主机撤销' }
  device = pendingText = undefined
  $('remember').checked = false
  delete $('receipt').dataset.result
  $('code').textContent = $('body').value = $('receipt').textContent = ''
  $('messages').replaceChildren()
  $('count').textContent = $('updated').textContent = '…'
  phase(reason ? 'denied' : 'idle', reason || '未连接')
}

function disconnect() {
  clearInterval(heartbeat)
  clearTimeout(watchdog)
  const old = link
  link = null
  old?.close?.()
}

function offline() {
  disconnect()
  if (device.invite) return reset('配对中断')
  phase('offline', '离线 · 等待重连')
  if (device.pending) $('receipt').textContent = '结果未知，待查询'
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

function receive(m) {
  deadline(15000)
  switch (m.op) {
    case 'confirm':
      $('code').textContent = m.code
      phase('confirm','待确认')
      deadline(125000)
      break
    case 'ready':
      delete device.invite
      storage.setItem(storageKey, JSON.stringify(device))
      $('code').textContent = ''
      $('mode').textContent = device.addr === 'local' ? '本机预览' : 'Tailcat'
      phase('ready','在线')
      backoff = 1000
      heartbeat = setInterval(() => send({op:'sync'}), 10000)
      if (device.pending) send({op:'status',id:device.pending})
      if (link) send({op:'sync'})
      break
    case 'state':
      $('count').textContent = m.seq
      $('updated').textContent = new Date().toLocaleTimeString('zh-CN',{hour12:false})
      break
    case 'accepted':
    case 'unknown':
    case 'full':
    case 'conflict': {
      if (!device.pending || m.id !== device.pending) return
      const ok = m.op === 'accepted'
      $('receipt').dataset.result = m.op
      $('receipt').textContent = ok ? `主机已接收 #${m.seq}` : ({unknown:'结果未知，请先核对主机',full:'实验记录已满',conflict:'请求编号冲突'})[m.op]
      if (ok && pendingText) {
        const li = document.createElement('li')
        const meta = document.createElement('span')
        meta.textContent = `我 · #${m.seq}`
        li.append(meta, pendingText)
        const list = $('messages')
        list.append(li)
        if (list.children.length > 20) list.firstChild.remove()
        list.scrollTop = list.scrollHeight
        if ($('body').value === pendingText) $('body').value = ''
      }
      pendingText = undefined
      delete device.pending
      storage.setItem(storageKey, JSON.stringify(device))
      $('send').disabled = false
      break
    }
    default: reset('授权无效或已撤销')
  }
}

function connect() {
  clearTimeout(retry)
  disconnect()
  phase('connecting', '正在连接')
  deadline(70000)
  const read = frames()
  const receiveData = data => {
    if (link !== current) return
    if (!data) return offline()
    if (data === 'open') {
      deadline(15000)
      return send({op:'hello',token:device.token,invite:device.invite})
    }
    try {
      for (const m of read(data)) {
        if (link !== current) return
        receive(m)
      }
    } catch { reset('响应或设备存储异常') }
  }
  const current = link = {}
  if (device.addr === 'local') {
    const ws = new WebSocket(`ws://${location.host}/preview`)
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => receiveData('open')
    ws.onclose = () => receiveData(null)
    ws.onmessage = e => receiveData(new Uint8Array(e.data))
    current.send = data => ws.send(data)
    current.close = () => ws.close()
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
    const response = await fetch('/preview-invite',{method:'POST',headers:{'X-Nibby-Lab':'preview'}})
    if (!response.ok) throw Error(response.status === 409 ? '主机已有配对设备' : '本机预览未启用')
    const token = await response.text()
    if (device) return
    $('invite').value = token
    $('pair').requestSubmit()
  } catch (err) { $('note').textContent = err.message }
  finally { $('preview').disabled = false }
}
$('pair').onsubmit = e => {
  e.preventDefault()
  if (device || $('pair').hidden) return
  const input = $('invite').value.trim()
  $('invite').value = ''
  const [addr,invite,extra] = input.split('.')
  if (!validAddress(addr) || !/^[\da-f]{64}$/.test(invite) || extra !== undefined) {
    $('note').textContent = '邀请格式错误'
    return
  }
  $('note').textContent = ''
  storage = $('remember').checked ? localStorage : sessionStorage
  device = {addr,invite,token:random()}
  connect()
}
$('composer').onsubmit = e => {
  e.preventDefault()
  if ($('send').disabled) return
  const text = $('body').value
  if (!text.trim() || text.includes('\0') || encoder.encode(text).length > 10000) {
    $('receipt').textContent = '正文须为 1 至 10000 字节'
    return
  }
  pendingText = text
  device.pending = random()
  try { storage.setItem(storageKey, JSON.stringify(device)) }
  catch {
    delete device.pending
    pendingText = undefined
    $('receipt').textContent = '无法记录请求，未发送'
    return
  }
  $('send').disabled = true
  $('receipt').dataset.result = 'pending'
  $('receipt').textContent = '等待回执'
  send({op:'send',id:device.pending,text})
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
    if (!response.ok || !['preview','tailcat'].includes(mode)) throw Error('invalid mode')
  }
  preview = mode === 'preview'
  $('preview').hidden = !preview
  storageKey = preview ? 'nibby.remote.lab.preview' : 'nibby.remote.lab'
  // Keep one writer per origin so two tabs cannot lose a pending ID.
  await navigator.locks.request('nibby.remote.lab',{ifAvailable:true},lock => {
    if (!lock) {
      $('pair').hidden = true
      $('status').textContent = '其他标签页使用中'
      return
    }
    storage = localStorage.getItem(storageKey) !== null ? localStorage : sessionStorage
    device = JSON.parse(storage.getItem(storageKey) || 'null')
    if (device && (!validAddress(device.addr) || !/^[\da-f]{64}$/.test(device.token) ||
        device.invite || (device.pending !== undefined && !/^[\da-f]{64}$/.test(device.pending)))) {
      throw Error('invalid device')
    }
    if (device) connect()
    else phase('idle','未连接')
    return new Promise(resolve => window.addEventListener('pagehide', () => {
      clearTimeout(retry)
      disconnect()
      resolve()
    }, {once:true}))
  })
}

start().catch(() => {
  $('pair').hidden = true
  $('status').textContent = storageKey ? '设备存储不可用' : '无法确认连接模式'
})
