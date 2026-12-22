import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  findRepoRoot,
  loadDataContract,
  resolveRepoRoot,
  resolveSafeOutDir,
} from '../engine/paths.mjs'
import { generate } from '../engine/runner.mjs'
import '../topics/base.mjs'
import { REPO_ROOT, createTempDir } from './test-helpers.mjs'

const SERVICE_PATH = path.join(REPO_ROOT, 'backend-go', 'service.go')
const ACCESS_PATH = path.join(REPO_ROOT, 'backend-go', 'access.go')

test('仓库根定位与数据契约常量动态读取', () => {
  assert.equal(findRepoRoot(path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata')), REPO_ROOT)
  assert.equal(resolveRepoRoot(), REPO_ROOT)
  assert.equal(resolveRepoRoot(REPO_ROOT), REPO_ROOT)

  const serviceSource = fs.readFileSync(SERVICE_PATH, 'utf8')
  const accessSource = fs.readFileSync(ACCESS_PATH, 'utf8')
  const expectedSchemaVersion = Number.parseInt(serviceSource.match(/dataSchemaVersion\s*=\s*(\d+)/u)[1], 10)
  const expectedDataVersion = Number.parseInt(serviceSource.match(/\bdataVersion\s*=\s*(\d+)/u)[1], 10)
  const expectedAccessVersion = Number.parseInt(accessSource.match(/doc\.Version\s*=\s*(\d+)/u)[1], 10)
  const expectedMaxAccessPort = Number.parseInt(accessSource.match(/\bmaxAccessPort\s*=\s*(\d+)/u)[1], 10)

  assert.deepEqual(loadDataContract(REPO_ROOT), {
    dataSchemaVersion: expectedSchemaVersion,
    dataVersion: expectedDataVersion,
    accessVersion: expectedAccessVersion,
    maxAccessPort: expectedMaxAccessPort,
  })
  const contract = loadDataContract(REPO_ROOT)
  for (const value of Object.values(contract)) {
    assert.ok(Number.isSafeInteger(value) && value > 0)
  }
})

test('输出目录接受系统临时目录内的新子目录', (t) => {
  const workspace = createTempDir(t, 'safe-out')
  const outDir = path.join(workspace, 'nested', 'deeper')
  assert.equal(resolveSafeOutDir(outDir, REPO_ROOT), path.resolve(outDir))
  assert.equal(fs.existsSync(outDir), false)
})

test('受保护路径全部拒绝且不产生写盘', (t) => {
  const workspace = createTempDir(t, 'guard')
  const dataDir = path.join(REPO_ROOT, 'data')
  const rootEntriesBefore = fs.readdirSync(REPO_ROOT).sort()
  const dataExistedBefore = fs.existsSync(dataDir)
  const dataEntriesBefore = dataExistedBefore ? fs.readdirSync(dataDir).sort() : null
  const homeManifestBefore = fs.existsSync(path.join(os.homedir(), '.testdata-manifest.json'))
  const rootManifestBefore = fs.existsSync(path.join(path.parse(REPO_ROOT).root, '.testdata-manifest.json'))

  const protectedPaths = [
    ['空路径', ''],
    ['文件系统根目录', path.parse(REPO_ROOT).root],
    ['仓库根目录', REPO_ROOT],
    ['仓库根子目录', path.join(REPO_ROOT, 'data')],
    ['仓库根深层子目录', path.join(REPO_ROOT, 'data', 'nested', 'deeper')],
    ['当前工作目录', process.cwd()],
    ['用户主目录', os.homedir()],
    ['仓库根上级目录', path.dirname(REPO_ROOT)],
  ]

  for (const [label, target] of protectedPaths) {
    assert.throws(
      () => resolveSafeOutDir(target, REPO_ROOT),
      /输出目录/u,
      `${label} 必须被拒绝`,
    )
    assert.throws(
      () => generate({ outDir: target }),
      /输出目录/u,
      `${label} 的 generate 必须被拒绝`,
    )
  }

  assert.deepEqual(fs.readdirSync(REPO_ROOT).sort(), rootEntriesBefore)
  if (dataExistedBefore) {
    assert.deepEqual(fs.readdirSync(dataDir).sort(), dataEntriesBefore)
  } else {
    assert.equal(fs.existsSync(dataDir), false)
  }
  assert.equal(fs.existsSync(path.join(workspace, 'data')), false)
  assert.equal(fs.existsSync(path.join(os.homedir(), '.testdata-manifest.json')), homeManifestBefore)
  assert.equal(fs.existsSync(path.join(path.parse(REPO_ROOT).root, '.testdata-manifest.json')), rootManifestBefore)
})

test('当前工作目录保护在独立进程中同样生效', (t) => {
  const workspace = createTempDir(t, 'cwd-guard')
  const pathsModule = pathToFileURL(path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'engine', 'paths.mjs')).href
  const script = [
    `import { resolveSafeOutDir } from ${JSON.stringify(pathsModule)}`,
    'try {',
    `  resolveSafeOutDir(process.cwd(), ${JSON.stringify(REPO_ROOT)})`,
    "  process.stdout.write('NO_ERROR')",
    '} catch (error) {',
    "  process.stdout.write('REJECTED:' + error.message)",
    '}',
  ].join('\n')

  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: workspace,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^REJECTED:.*当前工作目录/u)
})

test('已存在父目录的符号链接被解析为真实路径', (t) => {
  const workspace = createTempDir(t, 'symlink')
  const realDir = path.join(workspace, 'real')
  const linkDir = path.join(workspace, 'link')
  fs.mkdirSync(realDir)
  try {
    fs.symlinkSync(realDir, linkDir, 'dir')
  } catch (error) {
    t.skip(`当前系统无法创建目录符号链接：${error.code}`)
    return
  }

  const resolved = resolveSafeOutDir(path.join(linkDir, 'nested'), REPO_ROOT)
  assert.equal(resolved, path.join(fs.realpathSync.native(realDir), 'nested'))
})

test('已存在的普通文件不能被当作输出目录', (t) => {
  const workspace = createTempDir(t, 'file-out')
  const filePath = path.join(workspace, 'not-a-dir.txt')
  fs.writeFileSync(filePath, 'keep')
  assert.throws(() => resolveSafeOutDir(filePath, REPO_ROOT), /不是目录/u)
  assert.equal(fs.readFileSync(filePath, 'utf8'), 'keep')
})
