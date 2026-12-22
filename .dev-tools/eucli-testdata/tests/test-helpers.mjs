import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
)

export function createTempDir(t, prefix = 'case') {
  const dir = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), `everything-testdata-${prefix}-`)),
  )
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

export function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function listTree(rootDir) {
  const entries = []
  const walk = (currentDir, relativeDir) => {
    for (const name of fs.readdirSync(currentDir).sort()) {
      const absolutePath = path.join(currentDir, name)
      const relativePath = relativeDir === '' ? name : `${relativeDir}/${name}`
      if (fs.statSync(absolutePath).isDirectory()) {
        entries.push(`${relativePath}/`)
        walk(absolutePath, relativePath)
      } else {
        entries.push(relativePath)
      }
    }
  }
  walk(rootDir, '')
  return entries
}

export function assertSameTree(rootA, rootB) {
  const entriesA = listTree(rootA)
  const entriesB = listTree(rootB)
  assert.deepEqual(entriesA, entriesB)
  for (const relativePath of entriesA) {
    if (relativePath.endsWith('/')) continue
    const left = fs.readFileSync(path.join(rootA, relativePath))
    const right = fs.readFileSync(path.join(rootB, relativePath))
    assert.ok(left.equals(right), `文件字节不一致：${relativePath}`)
  }
}
