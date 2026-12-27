#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createSession,
  reserveLoopbackPort,
  waitForCondition,
  waitForPortClosed,
} from '../../common/node-cdp/index.mjs'
import { prepareWebRoot } from './workspace.mjs'

const DEV_ENDPOINT_POLL_TIMEOUT_MS = 4_000

const repo = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)))
const harnessScript = path.join(repo, 'scripts', 'dev-web-harness.mjs')
const suiteScript = path.join(repo, '.dev-tools', 'general-verification-tools', 'verify-daily', 'suite.mjs')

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
    const current = pkg(repo)
    const shared = pkg(source)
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

function buildSidecar(tempDir) {
  const output = path.join(tempDir, 'everything-backend.exe')
  assert.ok(!existsSync(output), '侧车输出必须是新隔离会话中的空闲路径')
  const build = spawnSync('go', ['-C', 'backend-go', 'build', '-o', output, '.'], {
    cwd: repo, windowsHide: true, stdio: 'inherit', timeout: 120_000,
  })
  if (build.error) throw build.error
  if (build.status !== 0) throw new Error(`编译侧车失败：${build.status}`)
  return output
}

async function checkCleanup(session) {
  const servicesPath = path.join(session.evidenceDir, 'services.json')
  assert.ok(existsSync(servicesPath), '缺少托管进程记录 services.json')
  const { pids, port } = JSON.parse(readFileSync(servicesPath, 'utf8'))
  assert.equal(pids.length, 3, '缺少托管进程记录')
  session.trackPort(port)
  await session.assertTrackedPortsClosed()
  assert.ok(await waitForPortClosed(port, { timeoutMs: 15_000 }), `侧车端口未关闭：${port}`)
  const browser = path.join(session.evidenceDir, 'browser.json')
  if (existsSync(browser)) {
    const { browserPid } = JSON.parse(readFileSync(browser, 'utf8'))
    if (browserPid) pids.push(browserPid)
  }
  const fixture = path.join(session.evidenceDir, 'fixture.pid')
  if (existsSync(fixture)) pids.push(Number(readFileSync(fixture, 'utf8')))
  for (const pid of pids) {
    assert.ok(Number.isSafeInteger(pid) && pid > 0)
    await waitForCondition(
      `测试进程退出（pid=${pid}）`,
      () => {
        try {
          process.kill(pid, 0)
          return false
        } catch (err) {
          return err?.code === 'ESRCH'
        }
      },
      { timeoutMs: 10_000, intervalMs: 150 },
    )
  }
}

export function parseArgs(argv = []) {
  if (argv.length === 0) return { integrationOnly: false }
  if (argv.length === 1 && argv[0] === '--integration-only') return { integrationOnly: true }
  throw new Error(`仅支持 --integration-only，收到未知参数：${argv.join(' ')}`)
}

async function main(argv = process.argv.slice(2)) {
  assert.ok(process.platform === 'win32' && process.arch === 'x64', '需要 Windows x64 和已就绪的项目开发依赖')
  const { integrationOnly } = parseArgs(argv)
  const args = integrationOnly ? ['--integration-only'] : []

  const start = performance.now()
  const session = createSession('everything-daily', { repoRoot: repo })
  const instance = `everything-daily-${process.pid}-${Date.now().toString(36)}`
  let keepOnFailure = false

  try {
    const webRoot = prepareWebRoot(repo, session.tempDir, modulesDirectory())
    const backendExe = buildSidecar(session.tempDir)
    const webPort = session.trackPort(await reserveLoopbackPort())
    const servicesFile = path.join(session.evidenceDir, 'services.json')

    const harness = session.spawn(
      'dev-web-harness',
      process.execPath,
      [
        harnessScript,
        '--web-port',
        String(webPort),
        '--data-dir',
        session.dataDir,
        '--temp-dir',
        session.tempDir,
        '--backend-exe',
        backendExe,
        '--instance',
        instance,
        '--web-root',
        webRoot,
        '--vite-cache-dir',
        path.join(session.tempDir, 'vite-cache'),
        '--services-file',
        servicesFile,
      ],
      { cwd: repo, env: session.isolatedEnv() },
    )

    await waitForCondition(
      'dev-web-harness 就绪',
      async () => {
        if (harness.exited()) {
          throw new Error(`dev-web-harness 提前退出：\n${harness.stderr() || harness.stdout()}`)
        }
        try {
          const response = await fetch(`http://127.0.0.1:${webPort}/__everything_dev_endpoint`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(DEV_ENDPOINT_POLL_TIMEOUT_MS),
          })
          return response.ok && existsSync(servicesFile)
        } catch {
          return false
        }
      },
      { timeoutMs: 60_000, intervalMs: 250 },
    )

    const suiteEnv = {
      ...process.env,
      EVERYTHING_DAILY_INSTANCE: instance,
      EVERYTHING_DAILY_SESSION_ID: session.id,
      EVERYTHING_DAILY_DATA_DIR: session.dataDir,
      EVERYTHING_DAILY_TEMP_DIR: session.tempDir,
      EVERYTHING_DAILY_EVIDENCE_DIR: session.evidenceDir,
      EVERYTHING_DAILY_PORT_WEB: String(webPort),
      TEMP: session.tempDir,
      TMP: session.tempDir,
      GOTMPDIR: session.tempDir,
    }
    const suite = spawnSync(process.execPath, [suiteScript, ...args], {
      cwd: repo,
      env: suiteEnv,
      stdio: 'inherit',
      windowsHide: true,
      timeout: 240_000,
    })

    await session.stopAll()
    console.log(`[daily] 证据：${session.evidenceDir}`)
    await checkCleanup(session)

    if (suite.error) throw suite.error
    if (suite.status !== 0) throw new Error(`daily suite 失败（exit=${suite.status}）`)

    session.assertSentinelClean('verify-daily')
    session.assertWorkspaceClean('verify-daily')

    const report = JSON.parse(readFileSync(path.join(session.evidenceDir, 'daily.json'), 'utf8'))
    assert.ok(report.ok && report.sessionId === session.id && report.instance === instance, '验收记录缺失或不属于本轮')
    const elapsed = (performance.now() - start) / 1000
    const logic = args.length ? '' : ` · 前端 ${report['ui-unit']} 项 · 属性 ${report['ui-property']} 项`
    console.log(`[daily] PASS ${elapsed.toFixed(1)}s · Go ${report.goTests} 项${logic} · 浏览器 ${report.checks.length} 组 · 会话、进程、端口已释放，工作区保护通过`)
  } catch (error) {
    keepOnFailure = true
    throw error
  } finally {
    await session.close({ keepDir: keepOnFailure, verifyPorts: false })
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  main().catch(error => {
    console.error(`[daily] FAIL ${error.message}`)
    process.exitCode = 1
  })
}
