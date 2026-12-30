const DEFAULT_MAX_BYTES = 4 * 1024 * 1024

export function frames(maxBytes = DEFAULT_MAX_BYTES) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let buffer = new Uint8Array(Math.min(65536, maxBytes))
  let used = 0
  return chunk => {
    const messages = []
    for (const byte of chunk) {
      if (byte === 10) {
        messages.push(JSON.parse(decoder.decode(buffer.subarray(0, used))))
        used = 0
        continue
      }
      if (used === buffer.length) {
        if (buffer.length >= maxBytes) throw Error('oversized response')
        const next = new Uint8Array(Math.min(buffer.length * 2, maxBytes))
        next.set(buffer)
        buffer = next
      }
      buffer[used++] = byte
    }
    return messages
  }
}
