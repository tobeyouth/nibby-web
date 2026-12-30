import test from 'node:test'
import assert from 'node:assert/strict'
import { frames } from '../docs/stream.mjs'

const enc = new TextEncoder()

test('frames decodes multiple NDJSON messages across arbitrary chunk boundaries', () => {
  const read = frames()
  const payload = enc.encode('{"op":"state","sessions":[]}\n{"op":"ready","status":"workspace"}\n')
  const part1 = read(payload.subarray(0, 12))
  const part2 = read(payload.subarray(12, 35))
  const part3 = read(payload.subarray(35))
  assert.deepEqual([...part1, ...part2, ...part3], [
    { op: 'state', sessions: [] },
    { op: 'ready', status: 'workspace' },
  ])
})

test('frames handles large history responses above 64 KiB', () => {
  const read = frames()
  const bigText = '你好世界'.repeat(30000) // ~360 KiB UTF-8
  const line = JSON.stringify({ op: 'history', session: 'a'.repeat(64), messages: [{ id: '1', role: 'assistant', text: bigText, at: 1 }] }) + '\n'
  const bytes = enc.encode(line)
  assert.ok(bytes.length > 65536, 'test payload should exceed 64 KiB')

  const out = []
  for (let i = 0; i < bytes.length; i += 8192) {
    out.push(...read(bytes.subarray(i, i + 8192)))
  }
  assert.equal(out.length, 1)
  assert.equal(out[0].messages[0].text, bigText)
})

test('frames rejects responses exceeding max frame size', () => {
  const read = frames(128)
  const oversized = enc.encode('{"op":"state","text":"' + 'x'.repeat(200) + '"}\n')
  assert.throws(() => read(oversized), /oversized response/)
})
