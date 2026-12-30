import test from 'node:test'
import assert from 'node:assert/strict'
import {
  createWorkspace,
  applyState,
  selectSession,
  markHistoryLoading,
  applyHistory,
  applyHistoryUnavailable,
  resetInFlight,
  invalidateThread,
  tabsSignature,
  messagesSignature,
  nextHistoryRequest,
  parseTextBlocks,
  receiptSummary,
  sessionStatusMeta,
  validateDevice,
  normalizePending,
} from '../docs/workspace.mjs'

const S1 = 'a'.repeat(64)
const S2 = 'b'.repeat(64)
const S3 = 'c'.repeat(64)
const REQ1 = '1'.repeat(64)

function makeSession(id, overrides = {}) {
  return {
    id,
    title: `Session ${id.slice(0, 4)}`,
    project: 'nibby',
    agent: 'pi',
    kind: 'idle',
    connection: 'live',
    canSend: true,
    revision: 'rev1',
    ...overrides,
  }
}

test('applyState initializes active session, tracks unread on inactive revision changes, and cleans up removed sessions', () => {
  const ws = createWorkspace()

  // Initial sync with 2 sessions selects S1
  applyState(ws, [makeSession(S1, { revision: 'r1' }), makeSession(S2, { revision: 'r1' })])
  assert.equal(ws.activeId, S1)
  assert.equal(ws.sessions.length, 2)
  assert.equal(ws.unread.has(S1), false)
  assert.equal(ws.unread.has(S2), false)

  // S2 revision advances while S1 is active -> S2 marked unread
  applyState(ws, [makeSession(S1, { revision: 'r1' }), makeSession(S2, { revision: 'r2' })])
  assert.equal(ws.activeId, S1)
  assert.equal(ws.unread.has(S1), false)
  assert.equal(ws.unread.has(S2), true)

  // Switching to S2 clears S2 unread
  selectSession(ws, S2)
  assert.equal(ws.activeId, S2)
  assert.equal(ws.unread.has(S2), false)

  // Removing S2 falls back to S1
  applyState(ws, [makeSession(S1, { revision: 'r1' })])
  assert.equal(ws.activeId, S1)

  // Empty sessions (e.g. Go omitempty -> undefined) clears activeId cleanly
  applyState(ws, undefined)
  assert.equal(ws.sessions.length, 0)
  assert.equal(ws.activeId, null)
})

test('nextHistoryRequest fetches active session initially and on revision change without duplicate requests', () => {
  const ws = createWorkspace()
  applyState(ws, [makeSession(S1, { revision: 'r1' }), makeSession(S2, { revision: 'r1' })])

  // Needs initial load for S1
  assert.deepEqual(nextHistoryRequest(ws), { op: 'history', session: S1 })

  // While loading, does not issue duplicate request
  markHistoryLoading(ws, S1, 'latest', 'r1')
  assert.equal(nextHistoryRequest(ws), null)

  // After history arrives for r1, no more requests needed
  applyHistory(ws, S1, '', [{ id: 'm1', role: 'assistant', text: 'hi', at: 100 }], 'cursor-0')
  assert.equal(nextHistoryRequest(ws), null)

  // Same revision sync -> still no request
  applyState(ws, [makeSession(S1, { revision: 'r1' }), makeSession(S2, { revision: 'r1' })])
  assert.equal(nextHistoryRequest(ws), null)

  // Revision changes -> requests latest history again
  applyState(ws, [makeSession(S1, { revision: 'r2' }), makeSession(S2, { revision: 'r1' })])
  assert.deepEqual(nextHistoryRequest(ws), { op: 'history', session: S1 })

  // Switching to S2 (never loaded) -> requests S2
  selectSession(ws, S2)
  assert.deepEqual(nextHistoryRequest(ws), { op: 'history', session: S2 })
})

test('applyHistory merges older pages and preserves them when latest page refreshes', () => {
  const ws = createWorkspace()
  applyState(ws, [makeSession(S1, { revision: 'r1' })])

  // Initial latest page: m3, m4 with cursor "c2"
  markHistoryLoading(ws, S1, 'latest', 'r1')
  applyHistory(ws, S1, '', [
    { id: 'm3', role: 'user', text: 'q2', at: 300 },
    { id: 'm4', role: 'assistant', text: '[处理中]', at: 400 },
  ], 'c2')

  const thread = ws.threads.get(S1)
  assert.deepEqual(thread.messages.map(m => m.id), ['m3', 'm4'])
  assert.equal(thread.before, 'c2')

  // Load older page before "c2": m1, m2 with cursor "" (beginning reached)
  markHistoryLoading(ws, S1, 'older', 'r1')
  applyHistory(ws, S1, 'c2', [
    { id: 'm1', role: 'user', text: 'q1', at: 100 },
    { id: 'm2', role: 'assistant', text: 'a1', at: 200 },
  ], '')

  assert.deepEqual(thread.messages.map(m => m.id), ['m1', 'm2', 'm3', 'm4'])
  assert.equal(thread.before, '')
  assert.equal(thread.hasOlderLoaded, true)

  // Latest refresh arrives (m4 updated from [处理中] to real answer, plus new m5, server returns cursor "c3")
  // Must KEEP m1, m2 AND keep before="" (not overwrite with "c3")!
  applyState(ws, [makeSession(S1, { revision: 'r2' })])
  markHistoryLoading(ws, S1, 'latest', 'r2')
  applyHistory(ws, S1, '', [
    { id: 'm3', role: 'user', text: 'q2', at: 300 },
    { id: 'm4', role: 'assistant', text: 'real answer', at: 400 },
    { id: 'm5', role: 'user', text: 'q3', at: 500, delivery: 'queued' },
  ], 'c3')

  assert.deepEqual(thread.messages.map(m => m.id), ['m1', 'm2', 'm3', 'm4', 'm5'])
  assert.equal(thread.messages.find(m => m.id === 'm4').text, 'real answer')
  assert.equal(thread.messages.find(m => m.id === 'm5').delivery, 'queued')
  assert.equal(thread.before, '')
})

test('applyHistoryUnavailable records error without crashing and stops auto-retry loop until revision changes', () => {
  const ws = createWorkspace()
  applyState(ws, [makeSession(S1, { revision: 'r1' })])
  markHistoryLoading(ws, S1, 'latest', 'r1')
  applyHistoryUnavailable(ws, S1)

  const thread = ws.threads.get(S1)
  assert.equal(thread.loading, false)
  assert.equal(thread.unavailable, true)
  assert.equal(nextHistoryRequest(ws), null)

  // When revision changes, allow fetching again
  applyState(ws, [makeSession(S1, { revision: 'r2' })])
  assert.deepEqual(nextHistoryRequest(ws), { op: 'history', session: S1 })
})

test('parseTextBlocks splits fenced code blocks safely while preserving surrounding text', () => {
  const blocks = parseTextBlocks('hello\n```js\nconst x = 1 < 2\n```\nworld')
  assert.deepEqual(blocks, [
    { type: 'text', text: 'hello' },
    { type: 'code', lang: 'js', text: 'const x = 1 < 2' },
    { type: 'text', text: 'world' },
  ])

  const plain = parseTextBlocks('no fences here')
  assert.deepEqual(plain, [{ type: 'text', text: 'no fences here' }])

  const unclosed = parseTextBlocks('start\n```py\nprint(1)')
  assert.deepEqual(unclosed, [
    { type: 'text', text: 'start' },
    { type: 'code', lang: 'py', text: 'print(1)' },
  ])
})

test('receiptSummary maps workspace receipt and error responses cleanly', () => {
  assert.equal(receiptSummary({ op: 'receipt', status: 'queued' }).tone, 'ok')
  assert.equal(receiptSummary({ op: 'receipt', status: 'accepted' }).tone, 'ok')
  assert.equal(receiptSummary({ op: 'receipt', status: 'consumed' }).tone, 'ok')
  assert.equal(receiptSummary({ op: 'receipt', status: 'failed' }).tone, 'error')
  assert.equal(receiptSummary({ op: 'forbidden' }).tone, 'error')
  assert.equal(receiptSummary({ op: 'conflict' }).tone, 'error')
  assert.equal(receiptSummary({ op: 'full' }).tone, 'error')
  assert.equal(receiptSummary({ op: 'unknown' }).tone, 'warn')
})

test('validateDevice accepts legacy string pending and workspace pendingSession', () => {
  const validAddr = a => a === 'tc1234567890'
  const base = { addr: 'tc1234567890', token: S1 }
  assert.equal(validateDevice(base, validAddr), true)
  assert.equal(validateDevice({ ...base, pending: REQ1 }, validAddr), true)
  assert.equal(validateDevice({ ...base, pending: REQ1, pendingSession: S2 }, validAddr), true)
  assert.equal(validateDevice({ ...base, pending: 'bad' }, validAddr), false)
  assert.equal(validateDevice({ ...base, pending: REQ1, pendingSession: 'bad' }, validAddr), false)
  assert.equal(validateDevice({ ...base, invite: S3 }, validAddr), false)

  assert.deepEqual(normalizePending({ pending: REQ1, pendingSession: S2 }), { id: REQ1, session: S2 })
  assert.deepEqual(normalizePending({ pending: REQ1 }), { id: REQ1, session: null })
  assert.equal(normalizePending({}), null)
})

test('sessionStatusMeta provides readable Chinese labels for agent, kind, and connection', () => {
  const meta = sessionStatusMeta(makeSession(S1, { agent: 'codex', kind: 'working', connection: 'loaded' }))
  assert.equal(meta.agentLabel, 'Codex')
  assert.equal(meta.kindLabel, '工作中')
  assert.equal(meta.connectionLabel, '线程已加载')
  assert.equal(meta.dotState, 'working')
})

test('resetInFlight and invalidateThread recover cleanly after reconnect or send', () => {
  const ws = createWorkspace()
  applyState(ws, [makeSession(S1, { revision: 'r1' })])
  markHistoryLoading(ws, S1, 'latest', 'r1')
  assert.equal(nextHistoryRequest(ws), null)

  // Simulated disconnect clears in-flight state so reconnect fetches again
  resetInFlight(ws)
  assert.deepEqual(nextHistoryRequest(ws), { op: 'history', session: S1 })

  // After loading, invalidateThread forces re-fetch on same revision
  markHistoryLoading(ws, S1, 'latest', 'r1')
  applyHistory(ws, S1, '', [{ id: 'm1', role: 'user', text: 'hi', at: 1 }], '')
  assert.equal(nextHistoryRequest(ws), null)
  invalidateThread(ws, S1)
  assert.deepEqual(nextHistoryRequest(ws), { op: 'history', session: S1 })
})

test('tabsSignature and messagesSignature detect meaningful UI updates only', () => {
  const ws = createWorkspace()
  applyState(ws, [makeSession(S1, { revision: 'r1' }), makeSession(S2, { revision: 'r1' })])
  const sig1 = tabsSignature(ws)
  applyState(ws, [makeSession(S1, { revision: 'r1' }), makeSession(S2, { revision: 'r1' })])
  assert.equal(tabsSignature(ws), sig1)

  // Inactive revision change flips unread -> signature changes
  applyState(ws, [makeSession(S1, { revision: 'r1' }), makeSession(S2, { revision: 'r2' })])
  assert.notEqual(tabsSignature(ws), sig1)

  const m1 = [{ id: 'a', role: 'user', text: 'hi', at: 1, delivery: 'queued' }]
  const m2 = [{ id: 'a', role: 'user', text: 'hi', at: 1, delivery: 'accepted' }]
  assert.equal(messagesSignature(m1), messagesSignature([{ ...m1[0] }]))
  assert.notEqual(messagesSignature(m1), messagesSignature(m2))
})
