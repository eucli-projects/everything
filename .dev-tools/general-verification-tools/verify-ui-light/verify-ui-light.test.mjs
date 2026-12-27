import assert from 'node:assert/strict'
import test from 'node:test'
import { parseArgs } from './run.mjs'

test('verify-ui-light: parseArgs handles defaults, flags, and rejects invalid arguments', () => {
  assert.deepEqual(parseArgs([]), { backendExe: '', help: false })
  assert.deepEqual(parseArgs(['--backend-exe', 'sidecar.exe']), {
    backendExe: 'sidecar.exe',
    help: false,
  })
  assert.deepEqual(parseArgs(['--help']), { backendExe: '', help: true })
  assert.throws(() => parseArgs(['--backend-exe']), /缺少取值/)
  assert.throws(() => parseArgs(['--unknown']), /未知参数/)
})
