import assert from 'node:assert/strict'
import test from 'node:test'
import { checkMainWindowHandles, isAppPageUrl, parseArgs } from './run.mjs'

test('verify-desktop-silent: parseArgs handles defaults, flags, and rejects unknown args', () => {
  assert.deepEqual(parseArgs([]), { appDir: '', buildIfMissing: false, help: false })
  assert.deepEqual(parseArgs(['--app-dir', 'pkg', '--build-if-missing']), {
    appDir: 'pkg',
    buildIfMissing: true,
    help: false,
  })
  assert.throws(() => parseArgs(['--app-dir']), /缺少取值/)
  assert.throws(() => parseArgs(['--unknown']), /未知参数/)
})

test('verify-desktop-silent: isAppPageUrl and checkMainWindowHandles enforce hidden window invariants', () => {
  assert.equal(isAppPageUrl('http://tauri.localhost/'), true)
  assert.equal(isAppPageUrl('http://127.0.0.1:1434/'), true)
  assert.equal(isAppPageUrl('about:blank'), false)

  assert.equal(checkMainWindowHandles([{ pid: 1, handle: 0, className: '' }]), true)
  assert.equal(checkMainWindowHandles([{ pid: 1, handle: 123, className: 'IME' }]), true)
  assert.equal(checkMainWindowHandles([{ pid: 1, handle: 123, className: 'Tauri Window' }]), false)
  assert.equal(checkMainWindowHandles([]), false)
})
