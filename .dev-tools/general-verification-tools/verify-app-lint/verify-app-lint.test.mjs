import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { parseArgs, restoreSchemaFiles, snapshotSchemaFiles } from './run.mjs'

test('verify-app-lint: parseArgs handles defaults, flags, and rejects unknown flags', () => {
  assert.deepEqual(parseArgs([]), { rustTest: false, help: false })
  assert.deepEqual(parseArgs(['--rust-test']), { rustTest: true, help: false })
  assert.deepEqual(parseArgs(['--help']), { rustTest: false, help: true })
  assert.throws(() => parseArgs(['--unknown']), /未知参数/)
})

test('verify-app-lint: schema snapshot restores mutated/deleted files and removes added json files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'everything-app-lint-schema-'))
  try {
    const kept = path.join(dir, 'desktop-schema.json')
    const removed = path.join(dir, 'acl-manifests.json')
    const created = path.join(dir, 'extra.json')
    fs.writeFileSync(kept, '{"v":1}\n', 'utf8')
    fs.writeFileSync(removed, '{"acl":1}\n', 'utf8')

    const snap = snapshotSchemaFiles(dir)
    fs.writeFileSync(kept, '{"v":999}\n', 'utf8')
    fs.rmSync(removed)
    fs.writeFileSync(created, '{"extra":true}\n', 'utf8')

    const failures = restoreSchemaFiles(dir, snap)
    assert.deepEqual(failures, [])
    assert.equal(fs.readFileSync(kept, 'utf8'), '{"v":1}\n')
    assert.equal(fs.readFileSync(removed, 'utf8'), '{"acl":1}\n')
    assert.equal(fs.existsSync(created), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
