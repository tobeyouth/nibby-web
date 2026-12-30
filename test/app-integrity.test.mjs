import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const html = readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8')
const appJs = readFileSync(new URL('../docs/app.mjs', import.meta.url), 'utf8')
const workspaceJs = readFileSync(new URL('../docs/workspace.mjs', import.meta.url), 'utf8')

test('every DOM id referenced via $() in app.mjs exists in index.html', () => {
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]))
  const refs = new Set([...appJs.matchAll(/\$\('([^']+)'\)/g)].map(m => m[1]))
  assert.ok(refs.size > 10, 'expected DOM element references in app.mjs')
  for (const id of refs) {
    assert.ok(htmlIds.has(id), `missing id="${id}" in docs/index.html`)
  }
})

test('index.html preserves strict CSP and pages attribute without inline scripts', () => {
  assert.match(html, /<html data-pages lang="zh-CN">/)
  assert.match(html, /Content-Security-Policy" content="default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' wss:; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'"/)
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i)
})

test('frontend modules avoid unsafe innerHTML sinks', () => {
  assert.doesNotMatch(appJs, /\.innerHTML\b/)
  assert.doesNotMatch(workspaceJs, /\.innerHTML\b/)
})
