// Each dial owns a Go runtime. Terminating the worker also releases the
// SDK's JS callbacks and any stalled connect/read promises.
importScripts('./wasm_exec.js')

async function dial(addr) {
  const go = new Go()
  const response = await fetch('./tailcat.wasm', {redirect:'error'})
  if (!response.ok) throw Error('WASM unavailable')
  const {instance} = response.headers.get('content-type') === 'application/wasm' && WebAssembly.instantiateStreaming
    ? await WebAssembly.instantiateStreaming(response, go.importObject)
    : await WebAssembly.instantiate(await response.arrayBuffer(), go.importObject)
  const ready = new Promise(resolve => { self.onTailcatReady = resolve })
  await Promise.race([ready, go.run(instance)])
  const conn = await self.tailcatDial({addr, port:1})
  let writing = Promise.resolve()
  self.onmessage = ({data}) => {
    writing = writing.then(() => conn.write(data)).catch(() => postMessage(null))
  }
  postMessage('open')
  for (;;) {
    const data = await conn.read()
    if (!data) return
    postMessage(data, [data.buffer])
  }
}

self.onmessage = ({data}) => dial(data).catch(() => {}).finally(() => postMessage(null))
