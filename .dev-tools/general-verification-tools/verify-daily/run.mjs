#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { connect } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'

const repo = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const manifest = path.join(repo, 'launch/eucli-inst-daily.toml')

function modulesDirectory() {
  let source = repo
  if (!existsSync(path.join(repo, 'node_modules'))) {
    const git = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: repo, encoding: 'utf8', windowsHide: true,
    }).trim()
    source = path.dirname(git)
    const lock = root => readFileSync(path.join(root, 'pnpm-lock.yaml'))
    assert.ok(lock(repo).equals(lock(source)), '工作树锁文件不同，不能复用主仓依赖')
    const pkg = root => JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
    const current = pkg(repo), shared = pkg(source)
    for (const key of ['packageManager', 'dependencies', 'devDependencies']) {
      assert.deepEqual(current[key], shared[key], `工作树 ${key} 不同，不能复用主仓依赖`)
    }
  }
  const modules = path.join(source, 'node_modules')
  for (const bin of ['vite/bin/vite.js', 'vitest/vitest.mjs']) {
    assert.ok(existsSync(path.join(modules, bin)), `缺少已有开发依赖：${bin}`)
  }
  return modules
}

function inst(args) {
  const result = spawnSync('eucli-inst', ['--json', ...args], { cwd: repo, windowsHide: true, encoding: 'utf8', timeout: 260000 })
  if (result.error) throw result.error
  const lines = result.stdout.trim().split(/\r?\n/)
  let json
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index].startsWith('{')) continue
    try { json = JSON.parse(lines[index]); lines.splice(index, 1); break } catch { /* not the receipt */ }
  }
  if (!json) throw new Error(`eucli-inst 返回无效：${result.stderr.slice(-1000)}`)
  // Failed runs do not have a data field. The inner runner reports the lease
  // before starting either test lane, so cleanup can still be verified.
  // On failure the managed child output is relayed through stderr.
  const receipt = `${result.stdout}\n${result.stderr}`.split(/\r?\n/)
    .find(line => line.startsWith('DAILY_LEASE '))
  const lease = receipt && JSON.parse(receipt.slice('DAILY_LEASE '.length))
  const failure = !json.ok || result.status !== 0
    ? `${json.error?.message ?? 'eucli-inst failed'}\n${result.stderr.slice(-1200)}\n证据：${json.error ? (lease?.evidence ?? '未生成') : (json.data?.evidence ?? '未生成')}` : null
  if (failure && !lease) throw new Error(failure)
  return { data: json.data ?? lease, failure }
}

function assertReleased(port) {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port })
    socket.setTimeout(1500)
    socket.on('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(error))
    socket.on('timeout', () => { socket.destroy(); reject(new Error('检查租约端口超时')) })
    socket.on('connect', () => { socket.end(); reject(new Error('租约结束后仍可连接测试端口')) })
  })
}

async function checkCleanup(data) {
  assert.ok(!inst(['ls']).data.some(row => row.leaseId === data.leaseId), '租约未退出')
  await assertReleased(data.ports.web)
  const guard = JSON.parse(readFileSync(path.join(data.evidence, 'protect-report.json'), 'utf8'))
  assert.equal(guard.clean, true, '工作区保护检查失败')
  const { pids, port } = JSON.parse(readFileSync(path.join(data.evidence, 'services.json'), 'utf8'))
  assert.equal(pids.length, 3, '缺少托管进程记录')
  await assertReleased(port)
  const browser = path.join(data.evidence, 'browser.json')
  if (existsSync(browser)) {
    const { browserPid } = JSON.parse(readFileSync(browser, 'utf8'))
    if (browserPid) pids.push(browserPid)
  }
  const fixture = path.join(data.evidence, 'fixture.pid')
  if (existsSync(fixture)) pids.push(Number(readFileSync(fixture, 'utf8')))
  for (const pid of pids) {
    assert.ok(Number.isSafeInteger(pid) && pid > 0)
    // Signal 0 checks existence only. Never signal a process left by another run.
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `测试进程仍在运行：${pid}`)
  }
}

async function main() {
  assert.ok(process.platform === 'win32' && process.arch === 'x64', '需要 Windows x64 和已就绪的项目开发依赖')
  const args = process.argv.slice(2)
  assert.ok(args.length === 0 || (args.length === 1 && args[0] === '--integration-only'), '仅支持 --integration-only')
  const start = performance.now()
  const { data, failure } = inst(['run', '--repo', repo, '--manifest', manifest, '--var', `modules=${modulesDirectory()}`,
    '--', process.execPath, path.join(repo, '.dev-tools/general-verification-tools/verify-daily/suite.mjs'), ...args])
  console.log(`[daily] 证据：${data.evidence}`)
  await checkCleanup(data)
  if (failure) throw new Error(failure)
  assert.ok(data.protectClean && data.commandExit === 0, '租约执行或工作区保护检查失败')
  const report = JSON.parse(readFileSync(path.join(data.evidence, 'daily.json'), 'utf8'))
  assert.ok(report.ok && report.leaseId === data.leaseId && report.instance === data.instance, '验收记录缺失或不属于本轮')
  const elapsed = (performance.now() - start) / 1000
  const logic = args.length ? '' : ` · 前端 ${report['ui-unit']} 项 · 属性 ${report['ui-property']} 项`
  console.log(`[daily] PASS ${elapsed.toFixed(1)}s · Go ${report.goTests} 项${logic} · 浏览器 ${report.checks.length} 组 · 租约、进程、端口已释放，工作区保护通过`)
}

main().catch(error => { console.error(`[daily] FAIL ${error.message}`); process.exitCode = 1 })
