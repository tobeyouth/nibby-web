export function frames() {
  const decoder = new TextDecoder('utf-8', {fatal:true})
  const buffer = new Uint8Array(65536)
  let used = 0
  return chunk => {
    const messages = []
    for (const byte of chunk) {
      if (used === buffer.length) throw Error('oversized response')
      if (byte !== 10) buffer[used++] = byte
      else {
        messages.push(JSON.parse(decoder.decode(buffer.subarray(0, used))))
        used = 0
      }
    }
    return messages
  }
}
