#!/usr/bin/env node
// verify-isolation：everything 完整自隔离自检器（零外部租约依赖）。
//
// 自动校验 5 项硬事实：
//   1. 同机双实例并发隔离：Go 侧车双实例（及 Windows 真机双桌面实例）并发运行、
//      端口/数据/Everything 具名实例标识/令牌互不串扰；
//   2. 数据目录锁冲突拒绝：向运行中侧车的数据目录再启第二份实例，断言非零退出并报 EVERYTHING_DATA_DIR_IN_USE；
//   3. 端口冲突显式拒绝：向已占用端口启动侧车，断言非零退出且不输出 ready 帧；
//   4. 参数覆盖优先级：验证 CLI > Env > launch.local.json > 默认值（侧车 + 桌面壳）；
//   5. 零越界与停机清零：停机后全部端口关闭、残留进程为 0、哨兵用户主目录全空、源码工作区零改动。
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  assertSentinelClean,
  attachPageTarget,
  canonicalPath,
  createSentinelHome,
  createSession,
  evaluate,
  isWithin,
  listPageTargets,
  occupyLoopbackPort,
  processesMentioning,
  processTree,
  reserveLoopbackPorts,
  samePath,
  visibleHostWindowsForPids,
  waitForCondition,
} from '../../common/node-cdp/index.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const IS_WINDOWS = process.platform === 'win32'
const SIDECAR_EXE_NAME = IS_WINDOWS ? 'everything-backend.exe' : 'everything-backend'
const APP_EXE_NAME = 'everything.exe'
const APP_DIR_CANDIDATES = ['dist-app/v5-windows/package', 'dist-app/v5-windows-dev/package']
const APP_PAGE_URL_PREFIXES = ['http://tauri.localhost', 'http://127.0.0.1']

const HELP_TEXT = `完整隔离自检器（verify-isolation）

用法：
  node .dev-tools/general-verification-tools/verify-isolation/run.mjs [选项]

选项：
  --backend-exe <path>  复用指定 Go 侧车二进制
  --app-dir <dir>       复用指定 Windows 桌面装配目录（含 ${APP_EXE_NAME} / ${SIDECAR_EXE_NAME} / vendor/everything）
  --build-if-missing    桌面包缺失时自动构建 pnpm run build:app:dev（Windows 默认开启）
  --sidecar-only        只校验 Go 侧车隔离（跳过 Windows 桌面真机实例）
  -h, --help            显示本帮助
`

export function parseArgs(argv) {
  const options = {
    backendExe: '',
    appDir: '',
    buildIfMissing: IS_WINDOWS,
    sidecarOnly: !IS_WINDOWS,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--backend-exe') {
      const val = argv[i + 1]
      if (!val || val.startsWith('-')) throw new Error('参数 --backend-exe 缺少取值')
      options.backendExe = val
      i += 1
    } else if (arg === '--app-dir') {
      const val = argv[i + 1]
      if (!val || val.startsWith('-')) throw new Error('参数 --app-dir 缺少取值')
      options.appDir = val
      i += 1
    } else if (arg === '--build-if-missing') {
      options.buildIfMissing = true
    } else if (arg === '--sidecar-only') {
      options.sidecarOnly = true
    } else if (arg === '-h' || arg === '--help') {
      options.help = true
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return options
}

function log(msg) {
  process.stdout.write(`[verify-isolation] ${msg}\n`)
}

function assert(cond, message) {
  if (!cond) throw new Error(message)
}

function buildBackend(tempDir) {
  const backendExe = path.join(tempDir, SIDECAR_EXE_NAME)
  log('编译最新 Go 侧车到临时目录')
  const result = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 180_000,
  })
  if (result.error) throw new Error(`无法启动 go build：${result.error.message}`)
  if (result.status !== 0) {
    throw new Error(`go build 失败（exit=${result.status}）：${result.stderr || result.stdout}`)
  }
  return backendExe
}

function hasAppPackage(dir) {
  return (
    fs.existsSync(dir) &&
    fs.statSync(dir).isDirectory() &&
    fs.existsSync(path.join(dir, APP_EXE_NAME)) &&
    fs.existsSync(path.join(dir, SIDECAR_EXE_NAME)) &&
    fs.existsSync(path.join(dir, 'vendor', 'everything'))
  )
}

function resolveAppDir(options) {
  if (options.appDir) {
    const candidate = path.resolve(options.appDir)
    if (!hasAppPackage(candidate)) {
      throw new Error(`--app-dir 不是完整应用包（需 ${APP_EXE_NAME} / ${SIDECAR_EXE_NAME} / vendor/everything）：${candidate}`)
    }
    return candidate
  }
  for (const rel of APP_DIR_CANDIDATES) {
    const candidate = path.join(REPO_ROOT, rel)
    if (hasAppPackage(candidate)) return candidate
  }
  if (!options.buildIfMissing) {
    throw new Error(`未找到桌面应用包：${APP_DIR_CANDIDATES.join('、')}`)
  }
  log('桌面应用包缺失，执行 pnpm run build:app:dev')
  const build = spawnSync(
    process.env.ComSpec || 'cmd.exe',
    ['/d', '/s', '/c', 'pnpm run build:app:dev'],
    { cwd: REPO_ROOT, stdio: 'inherit', windowsHide: true },
  )
  if (build.error || build.status !== 0) {
    throw new Error(`pnpm run build:app:dev 失败（status=${build.status ?? 'null'}）`)
  }
  for (const rel of APP_DIR_CANDIDATES) {
    const candidate = path.join(REPO_ROOT, rel)
    if (hasAppPackage(candidate)) return candidate
  }
  throw new Error('构建完成但仍未找到桌面应用包')
}

export function parseReadyFrame(stdoutText) {
  for (const rawLine of String(stdoutText || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed?.type === 'ready' && typeof parsed?.ipc?.url === 'string') {
        const url = parsed.ipc.url
        const port = Number(new URL(url).port)
        if (Number.isInteger(port) && port > 0) return { url, port }
      }
    } catch {
      // Ignore non-JSON log lines.
    }
  }
  return null
}

async function waitForSidecarReady(proc, label) {
  return waitForCondition(
    `${label} ready 帧`,
    () => {
      if (proc.exited()) {
        throw new Error(`${label} 提前退出（code=${proc.exitInfo()?.code}）：\n${proc.stderr() || proc.stdout()}`)
      }
      return parseReadyFrame(proc.stdout())
    },
    { timeoutMs: 20_000, intervalMs: 100 },
  )
}

async function rpcCall(wsUrl, token, method, params = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsUrl}?token=${encodeURIComponent(token)}`)
    const id = `iso-${crypto.randomBytes(4).toString('hex')}`
    const timer = setTimeout(() => {
      try {
        ws.close()
      } catch {
        // Ignore close error on timed-out RPC.
      }
      reject(new Error(`RPC ${method} 超时`))
    }, 10_000)

    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ id, type: 'request', method, params }))
    })
    ws.addEventListener('message', (event) => {
      const frame = JSON.parse(String(event.data))
      if (frame.id !== id) return
      clearTimeout(timer)
      ws.close()
      if (frame.ok !== true) reject(new Error(`RPC ${method} 失败：${JSON.stringify(frame.error)}`))
      else resolve(frame.result)
    })
    ws.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error(`无法连接 ${wsUrl}`))
    })
  })
}

const SIDECAR_HTTP_PROBE_TIMEOUT_MS = 5_000

async function httpStatusWithToken(port, token) {
  const response = await fetch(`http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`, {
    signal: AbortSignal.timeout(SIDECAR_HTTP_PROBE_TIMEOUT_MS),
  })
  return response.status
}

async function verifySidecarIsolation(session, backendExe) {
  const alphaDir = canonicalPath(path.join(session.dataDir, 'sidecar-alpha'))
  const betaDir = canonicalPath(path.join(session.dataDir, 'sidecar-beta'))
  const alphaSentinel = createSentinelHome(session.rootDir, 'sentinel-sidecar-alpha')
  const betaSentinel = createSentinelHome(session.rootDir, 'sentinel-sidecar-beta')
  const alphaToken = `tok-alpha-${crypto.randomBytes(8).toString('hex')}`
  const betaToken = `tok-beta-${crypto.randomBytes(8).toString('hex')}`

  // 1. 同机双实例并发隔离（含 Everything 具名实例、运行时目录与访问配置隔离）
  const alpha = session.spawn(
    'sidecar-alpha',
    backendExe,
    [
      '-data-dir',
      alphaDir,
      '-package-dir',
      REPO_ROOT,
      '-token',
      alphaToken,
      '-channel',
      'dev',
      '-instance',
      'iso-alpha',
      '-port',
      '0',
    ],
    { cwd: REPO_ROOT, env: session.isolatedEnv({}, { sentinelOverride: alphaSentinel }) },
  )
  const beta = session.spawn(
    'sidecar-beta',
    backendExe,
    [
      '-data-dir',
      betaDir,
      '-package-dir',
      REPO_ROOT,
      '-token',
      betaToken,
      '-channel',
      'dev',
      '-instance',
      'iso-beta',
      '-port',
      '0',
    ],
    { cwd: REPO_ROOT, env: session.isolatedEnv({}, { sentinelOverride: betaSentinel }) },
  )

  const alphaReady = await waitForSidecarReady(alpha, 'sidecar-alpha')
  const betaReady = await waitForSidecarReady(beta, 'sidecar-beta')
  session.trackPort(alphaReady.port)
  session.trackPort(betaReady.port)
  assert(alphaReady.port !== betaReady.port, `双实例动态端口冲突：${alphaReady.port}`)

  const alphaHealth = await rpcCall(alphaReady.url, alphaToken, 'everything.health')
  const betaHealth = await rpcCall(betaReady.url, betaToken, 'everything.health')
  assert(samePath(alphaHealth.dataDir, alphaDir), `alpha dataDir 不匹配：${alphaHealth.dataDir}`)
  assert(samePath(betaHealth.dataDir, betaDir), `beta dataDir 不匹配：${betaHealth.dataDir}`)
  assert(
    alphaHealth.setup?.instanceName === 'fast-window-everything-dev-iso-alpha',
    `alpha instanceName 异常：${alphaHealth.setup?.instanceName}`,
  )
  assert(
    betaHealth.setup?.instanceName === 'fast-window-everything-dev-iso-beta',
    `beta instanceName 异常：${betaHealth.setup?.instanceName}`,
  )
  assert(
    alphaHealth.setup?.serviceName !== betaHealth.setup?.serviceName,
    `双实例 Everything 服务名冲突：${alphaHealth.setup?.serviceName}`,
  )
  assert(
    isWithin(alphaDir, alphaHealth.runtime?.configPath) && isWithin(alphaDir, alphaHealth.runtime?.databasePath),
    `alpha 运行时配置/数据库未收口在 alphaDir：${JSON.stringify(alphaHealth.runtime)}`,
  )
  assert(
    isWithin(betaDir, betaHealth.runtime?.configPath) && isWithin(betaDir, betaHealth.runtime?.databasePath),
    `beta 运行时配置/数据库未收口在 betaDir：${JSON.stringify(betaHealth.runtime)}`,
  )

  // 跨实例 token 拒绝 401
  const crossStatus = await httpStatusWithToken(alphaReady.port, betaToken)
  assert(crossStatus === 401, `跨实例 token 应返回 401，实际 ${crossStatus}`)

  // 写入 alpha 访问密钥不得串扰 beta
  await rpcCall(alphaReady.url, alphaToken, 'everything.access.createKey', { name: 'alpha-isolated-only' })
  const alphaAccess = await rpcCall(alphaReady.url, alphaToken, 'everything.access.load')
  const betaAccess = await rpcCall(betaReady.url, betaToken, 'everything.access.load')
  assert(
    Array.isArray(alphaAccess.keys) && alphaAccess.keys.some((k) => k.name === 'alpha-isolated-only'),
    'alpha 访问密钥未写入',
  )
  assert(
    Array.isArray(betaAccess.keys) && !betaAccess.keys.some((k) => k.name === 'alpha-isolated-only'),
    'beta 访问密钥被 alpha 串扰',
  )
  log(`PASS sidecar-dual-concurrent | alpha=${alphaReady.port} beta=${betaReady.port}`)

  // 2. 数据目录锁冲突拒绝
  const conflictLock = session.spawn(
    'sidecar-lock-conflict',
    backendExe,
    [
      '-data-dir',
      alphaDir,
      '-package-dir',
      REPO_ROOT,
      '-token',
      'conflict-tok',
      '-channel',
      'dev',
      '-instance',
      'iso-alpha',
      '-port',
      '0',
    ],
    { cwd: REPO_ROOT, env: session.isolatedEnv() },
  )
  const lockExit = await conflictLock.waitExit({ timeoutMs: 15_000 })
  assert(lockExit.code !== 0, '同 data-dir 第二份侧车预期非零退出，实际为 0')
  assert(
    conflictLock.stderr().includes('EVERYTHING_DATA_DIR_IN_USE'),
    `锁冲突报错缺少 EVERYTHING_DATA_DIR_IN_USE：${conflictLock.stderr()}`,
  )
  assert(parseReadyFrame(conflictLock.stdout()) === null, '锁冲突实例不应输出 ready 帧')
  const alphaStillOk = await rpcCall(alphaReady.url, alphaToken, 'everything.access.load')
  assert(
    Array.isArray(alphaStillOk.keys) && alphaStillOk.keys.some((k) => k.name === 'alpha-isolated-only'),
    '锁冲突后 alpha 状态被破坏',
  )
  log('PASS sidecar-data-dir-lock-conflict | rejected with EVERYTHING_DATA_DIR_IN_USE')

  // 3. 端口冲突显式拒绝
  const occupied = await occupyLoopbackPort()
  try {
    const portConflictDir = canonicalPath(path.join(session.dataDir, 'sidecar-port-conflict'))
    const conflictPort = session.spawn(
      'sidecar-port-conflict',
      backendExe,
      [
        '-data-dir',
        portConflictDir,
        '-package-dir',
        REPO_ROOT,
        '-token',
        'port-tok',
        '-channel',
        'dev',
        '-instance',
        'iso-port-conflict',
        '-port',
        String(occupied.port),
      ],
      { cwd: REPO_ROOT, env: session.isolatedEnv() },
    )
    const portExit = await conflictPort.waitExit({ timeoutMs: 15_000 })
    assert(portExit.code !== 0, '端口冲突侧车预期非零退出，实际为 0')
    assert(parseReadyFrame(conflictPort.stdout()) === null, '端口冲突实例不应输出 ready 帧')
    log(`PASS sidecar-port-conflict | occupied=${occupied.port} rejected`)
  } finally {
    await occupied.close()
  }

  // 4. 参数覆盖优先级（Env 独立生效 + CLI > Env）
  const envDir = canonicalPath(path.join(session.dataDir, 'sidecar-from-env'))
  const cliDir = canonicalPath(path.join(session.dataDir, 'sidecar-from-cli'))
  const [envPort, cliPort] = await reserveLoopbackPorts(2)
  const envToken = `tok-env-${crypto.randomBytes(6).toString('hex')}`
  const cliToken = `tok-cli-${crypto.randomBytes(6).toString('hex')}`

  const envOnly = session.spawn('sidecar-env-only', backendExe, [], {
    cwd: REPO_ROOT,
    env: session.isolatedEnv({
      FW_APP_DATA_DIR: envDir,
      FW_APP_PACKAGE_DIR: REPO_ROOT,
      FW_APP_SESSION_TOKEN: envToken,
      FW_APP_PORT: String(envPort),
      FW_EVERYTHING_CHANNEL: 'dev',
      FW_EVERYTHING_INSTANCE: 'from-env',
    }),
  })
  const envReady = await waitForSidecarReady(envOnly, 'sidecar-env-only')
  session.trackPort(envPort)
  assert(envReady.port === envPort, `Env 端口未生效：want=${envPort} got=${envReady.port}`)
  const envHealth = await rpcCall(envReady.url, envToken, 'everything.health')
  assert(samePath(envHealth.dataDir, envDir), 'Env dataDir 未生效')
  assert(
    envHealth.setup?.instanceName === 'fast-window-everything-dev-from-env',
    `Env instanceName 未生效：${envHealth.setup?.instanceName}`,
  )
  await envOnly.stop()

  const untouchedEnvDir = canonicalPath(path.join(session.dataDir, 'sidecar-env-overridden'))
  const cliOverride = session.spawn(
    'sidecar-cli-override',
    backendExe,
    [
      '-data-dir',
      cliDir,
      '-package-dir',
      REPO_ROOT,
      '-token',
      cliToken,
      '-port',
      String(cliPort),
      '-channel',
      'dev',
      '-instance',
      'from-cli',
    ],
    {
      cwd: REPO_ROOT,
      env: session.isolatedEnv({
        FW_APP_DATA_DIR: untouchedEnvDir,
        FW_APP_PACKAGE_DIR: REPO_ROOT,
        FW_APP_SESSION_TOKEN: envToken,
        FW_APP_PORT: String(envPort),
        FW_EVERYTHING_CHANNEL: 'release',
        FW_EVERYTHING_INSTANCE: 'from-env',
      }),
    },
  )
  const cliReady = await waitForSidecarReady(cliOverride, 'sidecar-cli-override')
  session.trackPort(cliPort)
  assert(cliReady.port === cliPort, `CLI 端口未覆盖 Env：want=${cliPort} got=${cliReady.port}`)
  assert((await httpStatusWithToken(cliPort, envToken)) === 401, 'CLI 令牌未覆盖 Env 令牌')
  const cliHealth = await rpcCall(cliReady.url, cliToken, 'everything.health')
  assert(samePath(cliHealth.dataDir, cliDir), 'CLI dataDir 未覆盖 Env')
  assert(
    cliHealth.setup?.instanceName === 'fast-window-everything-dev-from-cli',
    `CLI instance/channel 未覆盖 Env：${cliHealth.setup?.instanceName}`,
  )
  assert(!fs.existsSync(untouchedEnvDir), `被 CLI 覆盖的 Env 目录不应被创建：${untouchedEnvDir}`)
  await cliOverride.stop()
  log(`PASS sidecar-precedence | CLI(${cliPort}) > Env(${envPort})`)

  await alpha.stop()
  await beta.stop()
  assertSentinelClean(alphaSentinel, 'sidecar-alpha')
  assertSentinelClean(betaSentinel, 'sidecar-beta')
}

const DESKTOP_UI_READY_EXPR = `(() => {
  const app = document.querySelector('.everything-app')
  const topbar = document.querySelector('.everything-topbar')
  const dialog = document.querySelector('[role=dialog]')
  const primary = document.querySelector('.everything-consent-primary')
  const errorCard = document.querySelector('.everything-error-card')
  return Boolean(app && topbar && dialog && primary && !primary.disabled && !errorCard)
})()`

const DESKTOP_BACKEND_ISOLATION_EXPR = `(async () => {
  const invoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke
  if (typeof invoke !== 'function') return { ok: false, error: 'missing __TAURI_INTERNALS__.invoke' }
  const status = await invoke('data_dir_status')
  const endpoint = await invoke('backend_endpoint')
  if (!endpoint || !endpoint.url || !endpoint.token) return { ok: false, error: 'invalid backend endpoint' }
  const wsUrl = new URL(endpoint.url)
  wsUrl.searchParams.set('token', endpoint.token)
  const ws = new WebSocket(wsUrl.toString())
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', () => reject(new Error('backend websocket failed')), { once: true })
  })
  const request = (method) => new Promise((resolve, reject) => {
    const id = 'iso-desktop-' + method + '-' + Math.random().toString(16).slice(2)
    const timer = setTimeout(() => reject(new Error('backend rpc timeout')), 10000)
    const onMessage = (event) => {
      let frame = null
      try { frame = JSON.parse(String(event.data)) } catch { return }
      if (!frame || frame.id !== id) return
      clearTimeout(timer)
      ws.removeEventListener('message', onMessage)
      if (frame.ok) resolve(frame.result)
      else reject(new Error(frame.error && frame.error.message || 'backend rpc failed'))
    }
    ws.addEventListener('message', onMessage)
    ws.send(JSON.stringify({ id, type: 'request', method, params: {} }))
  })
  try {
    const setup = await request('everything.setup.get')
    const health = await request('everything.health')
    return {
      ok: true,
      dataDir: String(status && status.dataDir || ''),
      backendDataDir: String(health && health.dataDir || ''),
      instanceName: String(setup && setup.state && setup.state.instanceName || ''),
      serviceName: String(setup && setup.state && setup.state.serviceName || ''),
    }
  } finally {
    ws.close()
  }
})()`

async function waitForDesktopReady(cdpPort, proc, label) {
  let lastProbeError = ''
  let target
  try {
    target = await waitForCondition(
      `${label} CDP 页面目标`,
      async () => {
        if (proc.exited()) {
          throw new Error(`${label} 提前退出（code=${proc.exitInfo()?.code}）：\n${proc.stderr() || proc.stdout()}`)
        }
        try {
          const targets = await listPageTargets(cdpPort, { timeoutMs: 2_000 })
          const matched = targets.find((t) => APP_PAGE_URL_PREFIXES.some((p) => String(t.url || '').startsWith(p)))
          if (!matched) {
            lastProbeError = `targets=${JSON.stringify(targets.map((t) => ({ type: t.type, url: t.url })))}`
            return null
          }
          return matched
        } catch (err) {
          lastProbeError = String(err?.message || err)
          return null
        }
      },
      { timeoutMs: 60_000, intervalMs: 250 },
    )
  } catch (err) {
    const treeSummary = IS_WINDOWS
      ? JSON.stringify(
          processTree(proc.pid).map((p) => ({ pid: p.pid, name: p.name, cmd: String(p.commandLine || '').slice(0, 180) })),
        )
      : 'n/a'
    throw new Error(
      `${err.message}\n[diag] port=${cdpPort} exited=${proc.exited()} lastProbe=${lastProbeError}\n[diag] tree=${treeSummary}\n[diag] stdout=${proc.stdout().trim()}\n[diag] stderr=${proc.stderr().trim()}`,
    )
  }
  const conn = await attachPageTarget(target)
  try {
    await waitForCondition(
      `${label} 前端与侧车就绪`,
      async () => (await evaluate(conn, DESKTOP_UI_READY_EXPR)) === true,
      { timeoutMs: 60_000, intervalMs: 200 },
    )
    const info = await evaluate(conn, DESKTOP_BACKEND_ISOLATION_EXPR)
    assert(info?.ok === true, `${label} 侧车隔离状态获取失败：${JSON.stringify(info)}`)
    return info
  } finally {
    conn.close()
  }
}

async function verifyDesktopIsolation(session, sourceAppDir) {
  const appCopyA = path.join(session.tempDir, 'desktop-app-a')
  const appCopyB = path.join(session.tempDir, 'desktop-app-b')
  const appCopyPrec = path.join(session.tempDir, 'desktop-app-prec')
  for (const dir of [appCopyA, appCopyB, appCopyPrec]) {
    fs.cpSync(sourceAppDir, dir, { recursive: true })
  }

  const dirA = canonicalPath(path.join(session.dataDir, 'desktop-alpha'))
  const dirB = canonicalPath(path.join(session.dataDir, 'desktop-beta'))
  const poisonA = path.join(session.tempDir, 'poison-webview-a')
  const poisonB = path.join(session.tempDir, 'poison-webview-b')
  const sentinelA = createSentinelHome(session.rootDir, 'sentinel-desktop-a')
  const sentinelB = createSentinelHome(session.rootDir, 'sentinel-desktop-b')
  const [cdpA, cdpB, cdpEnv, cdpCli] = await reserveLoopbackPorts(4)
  for (const port of [cdpA, cdpB, cdpEnv, cdpCli]) session.trackPort(port)

  const procA = session.spawn(
    'desktop-alpha',
    path.join(appCopyA, APP_EXE_NAME),
    ['--instance', 'iso-alpha', '--data-dir', dirA, '--cdp-port', String(cdpA), '--fw-launched', '--fw-action', 'hide'],
    {
      cwd: appCopyA,
      env: session.isolatedEnv(
        { WEBVIEW2_USER_DATA_FOLDER: poisonA },
        { sentinelOverride: sentinelA, preserveUserProfile: true },
      ),
    },
  )
  const procB = session.spawn(
    'desktop-beta',
    path.join(appCopyB, APP_EXE_NAME),
    ['--instance', 'iso-beta', '--data-dir', dirB, '--cdp-port', String(cdpB), '--fw-launched', '--fw-action', 'hide'],
    {
      cwd: appCopyB,
      env: session.isolatedEnv(
        { WEBVIEW2_USER_DATA_FOLDER: poisonB },
        { sentinelOverride: sentinelB, preserveUserProfile: true },
      ),
    },
  )

  const [statusA, statusB] = await Promise.all([
    waitForDesktopReady(cdpA, procA, 'desktop-alpha'),
    waitForDesktopReady(cdpB, procB, 'desktop-beta'),
  ])

  assert(samePath(statusA.dataDir, path.join(dirA, 'data')), `desktop-alpha dataDir 不匹配：${statusA.dataDir}`)
  assert(samePath(statusB.dataDir, path.join(dirB, 'data')), `desktop-beta dataDir 不匹配：${statusB.dataDir}`)
  assert(samePath(statusA.backendDataDir, path.join(dirA, 'data')), `desktop-alpha 侧车 dataDir 不匹配：${statusA.backendDataDir}`)
  assert(samePath(statusB.backendDataDir, path.join(dirB, 'data')), `desktop-beta 侧车 dataDir 不匹配：${statusB.backendDataDir}`)
  assert(statusA.instanceName.endsWith('-iso-alpha'), `desktop-alpha 实例名异常：${statusA.instanceName}`)
  assert(statusB.instanceName.endsWith('-iso-beta'), `desktop-beta 实例名异常：${statusB.instanceName}`)
  assert(statusA.instanceName !== statusB.instanceName, `双桌面实例名冲突：${statusA.instanceName}`)
  assert(fs.existsSync(path.join(dirA, 'webview2')), 'desktop-alpha 缺少隔离 webview2/')
  assert(fs.existsSync(path.join(dirB, 'webview2')), 'desktop-beta 缺少隔离 webview2/')
  assert(fs.existsSync(path.join(dirA, 'single-instance.json')), 'desktop-alpha 缺少隔离 single-instance.json')
  assert(fs.existsSync(path.join(dirB, 'single-instance.json')), 'desktop-beta 缺少隔离 single-instance.json')
  assert(!fs.existsSync(poisonA) && !fs.existsSync(poisonB), '毒化 WEBVIEW2_USER_DATA_FOLDER 不应被创建')

  const treeA = processTree(procA.pid)
  const treeB = processTree(procB.pid)
  const visible = visibleHostWindowsForPids([...treeA, ...treeB].map((p) => p.pid))
  assert(visible.length === 0, `静默双桌面实例存在可见窗口：${JSON.stringify(visible)}`)
  log(`PASS desktop-dual-concurrent | cdpA=${cdpA} cdpB=${cdpB} visible=0`)

  await procA.stop()
  await procB.stop()

  // 检验桌面壳覆盖优先级：Env > launch.local.json，CLI > Env > launch.local.json
  const fileDir = canonicalPath(path.join(session.dataDir, 'desktop-from-file'))
  const envDir = canonicalPath(path.join(session.dataDir, 'desktop-from-env'))
  const cliDir = canonicalPath(path.join(session.dataDir, 'desktop-from-cli'))
  fs.writeFileSync(
    path.join(appCopyPrec, 'launch.local.json'),
    `${JSON.stringify({ instance: 'from-file', dataDir: fileDir }, null, 2)}\n`,
    'utf8',
  )

  const sentinelPrec = createSentinelHome(session.rootDir, 'sentinel-desktop-prec')
  const procEnv = session.spawn(
    'desktop-env-over-file',
    path.join(appCopyPrec, APP_EXE_NAME),
    ['--fw-launched', '--fw-action', 'hide'],
    {
      cwd: appCopyPrec,
      env: session.isolatedEnv(
        {
          EVERYTHING_INSTANCE: 'from-env',
          EVERYTHING_DATA_DIR: envDir,
          EVERYTHING_CDP_PORT: String(cdpEnv),
        },
        { sentinelOverride: sentinelPrec, preserveUserProfile: true },
      ),
    },
  )
  const envStatus = await waitForDesktopReady(cdpEnv, procEnv, 'desktop-env-over-file')
  assert(samePath(envStatus.dataDir, path.join(envDir, 'data')), `桌面 Env 未覆盖 launch.local.json：${envStatus.dataDir}`)
  assert(envStatus.instanceName.endsWith('-from-env'), `桌面 Env 实例名未生效：${envStatus.instanceName}`)
  assert(!fs.existsSync(fileDir), `被 Env 覆盖的 launch.local.json 目录不应被创建：${fileDir}`)
  await procEnv.stop()

  const envUnusedDir = canonicalPath(path.join(session.dataDir, 'desktop-env-unused'))
  const procCli = session.spawn(
    'desktop-cli-over-env',
    path.join(appCopyPrec, APP_EXE_NAME),
    ['--instance', 'from-cli', '--data-dir', cliDir, '--cdp-port', String(cdpCli), '--fw-launched', '--fw-action', 'hide'],
    {
      cwd: appCopyPrec,
      env: session.isolatedEnv(
        {
          EVERYTHING_INSTANCE: 'from-env',
          EVERYTHING_DATA_DIR: envUnusedDir,
          EVERYTHING_CDP_PORT: String(cdpEnv),
        },
        { sentinelOverride: sentinelPrec, preserveUserProfile: true },
      ),
    },
  )
  const cliStatus = await waitForDesktopReady(cdpCli, procCli, 'desktop-cli-over-env')
  assert(samePath(cliStatus.dataDir, path.join(cliDir, 'data')), `桌面 CLI 未覆盖 Env：${cliStatus.dataDir}`)
  assert(cliStatus.instanceName.endsWith('-from-cli'), `桌面 CLI 实例名未覆盖 Env：${cliStatus.instanceName}`)
  assert(!fs.existsSync(envUnusedDir) && !fs.existsSync(fileDir), '被 CLI 覆盖的 Env / 文件目录不应被创建')
  assert(isWithin(cliDir, path.join(cliDir, 'single-instance.json')), 'CLI 隔离目录校验失败')
  await procCli.stop()
  log('PASS desktop-precedence | CLI > Env > launch.local.json')

  assertSentinelClean(sentinelA, 'desktop-alpha')
  assertSentinelClean(sentinelB, 'desktop-beta')
  assertSentinelClean(sentinelPrec, 'desktop-precedence')
  log('PASS desktop-sentinel-clean | HOME/XDG/APPDATA/LOCALAPPDATA empty')
}

async function main(argv) {
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return 0
  }

  const session = createSession('everything-verify-isolation', { repoRoot: REPO_ROOT })
  let keepOnFailure = false
  try {
    const backendExe = options.backendExe ? path.resolve(options.backendExe) : buildBackend(session.tempDir)
    await verifySidecarIsolation(session, backendExe)

    if (!options.sidecarOnly) {
      const appDir = resolveAppDir(options)
      await verifyDesktopIsolation(session, appDir)
    }

    await session.stopAll()
    await session.assertTrackedPortsClosed()

    if (IS_WINDOWS) {
      await waitForCondition(
        '隔离会话残留进程清零',
        () => processesMentioning(session.rootDir).length === 0,
        { timeoutMs: 15_000, intervalMs: 250 },
      )
    }

    session.assertSentinelClean('verify-isolation')
    session.assertWorkspaceClean('verify-isolation')
    log(`ALL PASS | verify-isolation | session=${session.id}`)
    return 0
  } catch (error) {
    keepOnFailure = true
    process.stderr.write(`[verify-isolation] FAIL：${String(error?.message || error)}\n`)
    process.stderr.write(`[verify-isolation] 调试日志目录：${session.logsDir}\n`)
    return 1
  } finally {
    await session.close({ keepDir: keepOnFailure, verifyPorts: false })
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectRun) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      process.stderr.write(`[verify-isolation] ${String(error?.message || error)}\n`)
      process.exitCode = 2
    })
}
