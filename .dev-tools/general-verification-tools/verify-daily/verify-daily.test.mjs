import assert from 'node:assert/strict'
import test from 'node:test'
import { parseArgs } from './run.mjs'

test('verify-daily: parseArgs accepts empty or --integration-only and rejects unknown args', () => {
  assert.deepEqual(parseArgs([]), { integrationOnly: false })
  assert.deepEqual(parseArgs(['--integration-only']), { integrationOnly: true })
  assert.throws(() => parseArgs(['--unknown']), /仅支持 --integration-only/)
  assert.throws(() => parseArgs(['--integration-only', '--extra']), /仅支持 --integration-only/)
})
