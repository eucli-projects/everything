#!/usr/bin/env node
// verify-ui-property：界面级随机属性探索原子（零外部依赖原生 CDP + 仓内自隔离会话）。
//
// 以确定性 Mulberry32 伪随机序列驱动无头 Chromium/Edge 经原生 CDP 连续执行安全交互，
// 并在每一步后校验硬不变量；失败时保留故障截图、完整动作轨迹与可复现命令。
//
// 动作空间全部为安全交互：只聚焦授权按钮，绝不点击触发
// everything.setup.enableGlobal，也不触碰宿主机生产 Everything 服务。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  addInitScript,
  attachPageTarget,
  captureScreenshot,
  collectDiagnostics,
  createSession,
  evaluate,
  launchHeadlessBrowser,
  navigate,
  pressKey,
  reload,
  reserveLoopbackPort,
  resolveBrowserExecutable,
  samePath,
  setViewport,
  waitForCondition,
  waitForPageTarget,
} from '../../common/node-cdp/index.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const HARNESS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'dev-web-harness.mjs')
const IS_WINDOWS = process.platform === 'win32'

const DEV_ENDPOINT_ROUTE = '/__everything_dev_endpoint'
const SIDECAR_EXE_NAME = IS_WINDOWS ? 'everything-backend.exe' : 'everything-backend'
const REPORT_FILE = 'verify-ui-property.report.json'
const FAILURE_SCREENSHOT_FILE = 'ui-property-failure.png'
const FINAL_SCREENSHOT_FILE = 'ui-property-final.png'

const DEFAULT_SEED = 20261210
const DEFAULT_STEPS = 24
const MIN_STEPS = 1
const MAX_STEPS = 500
const RPC_TIMEOUT_MS = 15_000
const DEV_ENDPOINT_POLL_TIMEOUT_MS = 5_000
const UI_READY_TIMEOUT_MS = 30_000

const ACTIONS = [
  { name: 'focus_consent_button', weight: 5 },
  { name: 'press_tab_or_escape', weight: 4 },
  { name: 'resize_viewport', weight: 3 },
  { name: 'check_ws_health_or_access_roundtrip', weight: 2 },
  { name: 'reload_page', weight: 1 },
]

const RESIZE_VIEWPORTS = [
  [960, 640],
  [1180, 760],
  [1280, 800],
  [1440, 900],
]

const INIT_ERROR_CAPTURE_SCRIPT = `
window.__everythingPropertyErrors = []
window.addEventListener('error', (event) => {
  window.__everythingPropertyErrors.push(String(event.message || event.error || 'error'))
})
window.addEventListener('unhandledrejection', (event) => {
  window.__everythingPropertyErrors.push(String(event.reason && event.reason.message || event.reason || 'unhandledrejection'))
})
`

const UI_STATE_EXPR = `(() => {
  const app = document.querySelector('.everything-app')
  const topbar = document.querySelector('.everything-topbar')
  const dialog = document.querySelector('[role=dialog]')
  const primary = document.querySelector('.everything-consent-primary')
  const errorCard = document.querySelector('.everything-error-card')
  return {
    ok: Boolean(app && topbar && dialog && primary && !primary.disabled && !errorCard),
    app: Boolean(app),
    topbar: Boolean(topbar),
    dialog: Boolean(dialog),
    primaryEnabled: Boolean(primary && !primary.disabled),
    errorCard: Boolean(errorCard),
  }
})()`

const COLLECT_EXCEPTIONS_EXPR = `Array.isArray(window.__everythingPropertyErrors) ? window.__everythingPropertyErrors : []`

class ToolError extends Error {}

function log(message) {
  process.stdout.write(`[verify-ui-property] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function assertCheck(condition, message) {
  if (!condition) throw new ToolError(message)
}

function usageText() {
  return [
    '用法：node .dev-tools/general-verification-tools/verify-ui-property/run.mjs [options]',
    '',
    '选项：',
    `  --seed <safeInt>      确定性伪随机种子（默认 ${DEFAULT_SEED}）`,
    `  --steps <1..${MAX_STEPS}>  随机交互步数（默认 ${DEFAULT_STEPS}）`,
    '  --backend-exe <path>  复用已有 Go 侧车（缺省时现场编译到临时隔离目录）',
    '  -h, --help            显示本帮助',
    '',
    '复现失败：以报告中的 seed 与 steps 重新执行同一条命令即可。',
  ].join('\n')
}

function parseSafeInteger(raw, name) {
  const text = String(raw).trim()
  if (!/^-?\d+$/.test(text)) throw new ToolError(`${name} 必须是十进制安全整数：${raw}`)
  const value = Number(text)
  if (!Number.isSafeInteger(value)) throw new ToolError(`${name} 超出安全整数范围：${raw}`)
  return value
}

function parseSteps(raw) {
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) throw new ToolError(`--steps 必须是整数：${raw}`)
  const value = Number(text)
  if (value < MIN_STEPS || value > MAX_STEPS) {
    throw new ToolError(`--steps 必须在 ${MIN_STEPS}..${MAX_STEPS} 之间：${raw}`)
  }
  return value
}

export function parseArgs(argv) {
  const options = { backendExe: '', seed: DEFAULT_SEED, steps: DEFAULT_STEPS, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '-h' || arg === '--help') {
      options.help = true
      continue
    }
    if (arg === '--seed' || arg === '--steps' || arg === '--backend-exe') {
      const value = argv[++index]
      if (value === undefined) throw new ToolError(`${arg} 缺少取值\n\n${usageText()}`)
      if (arg === '--seed') options.seed = parseSafeInteger(value, '--seed')
      else if (arg === '--steps') options.steps = parseSteps(value)
      else options.backendExe = value
      continue
    }
    throw new ToolError(`未知参数：${arg}\n\n${usageText()}`)
  }
  return options
}

export function mulberry32(seed) {
  let state = seed >>> 0
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function chooseAction(random) {
  const totalWeight = ACTIONS.reduce((total, action) => total + action.weight, 0)
  let ticket = random() * totalWeight
  for (const action of ACTIONS) {
    ticket -= action.weight
    if (ticket < 0) return action.name
  }
  return ACTIONS[ACTIONS.length - 1].name
}

function buildActionParams(action, random) {
  if (action === 'press_tab_or_escape') {
    return { key: random() < 0.5 ? 'Tab' : 'Escape' }
  }
  if (action === 'resize_viewport') {
    const [width, height] = RESIZE_VIEWPORTS[Math.floor(random() * RESIZE_VIEWPORTS.length)]
    return { width, height }
  }
  return {}
}

function buildBackend(tempDir) {
  const backendExe = path.join(tempDir, SIDECAR_EXE_NAME)
  log('编译最新 Go 侧车到临时目录')
  const result = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
    timeout: 180_000,
  })
  if (result.error) throw new ToolError(`go build 无法执行：${errorText(result.error)}`)
  if (result.status !== 0) throw new ToolError(`go build 失败（exit=${result.status}）`)
  if (!fs.existsSync(backendExe)) throw new ToolError(`go build 未产出侧车：${backendExe}`)
  return backendExe
}

class RpcClient {
  constructor(url, token) {
    this.url = url
    this.token = token
    this.ws = null
    this.seq = 0
    this.pending = new Map()
  }

  async open() {
    const wsUrl = new URL(this.url)
    wsUrl.searchParams.set('token', this.token)
    const ws = new WebSocket(wsUrl.toString())
    this.ws = ws
    ws.addEventListener('message', (event) => this.handleMessage(event))
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new ToolError('连接 everything-backend 超时')), RPC_TIMEOUT_MS)
      ws.addEventListener(
        'open',
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true },
      )
      ws.addEventListener(
        'error',
        () => {
          clearTimeout(timer)
          reject(new ToolError('连接 everything-backend 失败'))
        },
        { once: true },
      )
    })
  }

  handleMessage(event) {
    let frame = null
    try {
      frame = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (!frame || frame.type !== 'response') return
    const entry = this.pending.get(String(frame.id || ''))
    if (!entry) return
    this.pending.delete(frame.id)
    clearTimeout(entry.timer)
    if (frame.ok) entry.resolve(frame.result)
    else entry.reject(new ToolError(String(frame.error?.message || '后台请求失败')))
  }

  request(method, params = {}) {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new ToolError('后台未连接'))
    return new Promise((resolve, reject) => {
      const id = `verify-ui-property-${Date.now()}-${++this.seq}`
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new ToolError(`${method} 请求超时`))
      }, RPC_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      ws.send(JSON.stringify({ id, type: 'request', method, params }))
    })
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // Ignore close error during teardown.
      }
    }
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new ToolError('后台连接已关闭'))
    }
    this.pending.clear()
  }
}

async function checkControlPlaneRoundtrip(webPort, dataDir) {
  const response = await fetch(`http://127.0.0.1:${webPort}${DEV_ENDPOINT_ROUTE}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  })
  assertCheck(response.status === 200, `开发桥接端点状态码 = ${response.status}，期望 200`)
  const endpoint = await response.json()
  assertCheck(
    typeof endpoint?.url === 'string' && endpoint.url.startsWith('ws://127.0.0.1:'),
    `开发桥接端点 url 非法：${endpoint?.url}`,
  )
  assertCheck(typeof endpoint?.token === 'string' && endpoint.token.length > 0, '开发桥接端点 token 为空')

  const client = new RpcClient(endpoint.url, endpoint.token)
  try {
    await client.open()
    const health = await client.request('everything.health')
    assertCheck(
      typeof health?.dataDir === 'string' && samePath(health.dataDir, dataDir),
      `health.dataDir 与隔离目录不一致：${health?.dataDir}`,
    )
    assertCheck(health?.channel === 'dev', `health.channel = ${health?.channel}，期望 dev`)
    assertCheck(health?.setup && typeof health.setup === 'object', 'health.setup 缺失')
    return { endpointUrl: endpoint.url, channel: health.channel }
  } finally {
    client.close()
  }
}

async function verifyInvariants(connection, diagnostics, label) {
  const state = await waitForCondition(
    `${label} 后主界面就绪`,
    async () => {
      const current = await evaluate(connection, UI_STATE_EXPR)
      return current?.ok === true ? current : null
    },
    { timeoutMs: UI_READY_TIMEOUT_MS, intervalMs: 200 },
  )
  assertCheck(
    diagnostics.consoleErrors.length === 0,
    `${label} 后 console error = ${diagnostics.consoleErrors.length}：${JSON.stringify(diagnostics.consoleErrors)}`,
  )
  const pageExceptions = await evaluate(connection, COLLECT_EXCEPTIONS_EXPR)
  const allExceptions = [...(Array.isArray(pageExceptions) ? pageExceptions : []), ...diagnostics.pageErrors]
  assertCheck(allExceptions.length === 0, `${label} 后未捕获异常：${JSON.stringify(allExceptions)}`)
  return { state, consoleErrors: diagnostics.consoleErrors.length }
}

async function performAction(action, params, connection, webPort, dataDir) {
  if (action === 'focus_consent_button') {
    const result = await evaluate(
      connection,
      `(() => {
        const button = document.querySelector('.everything-consent-primary')
        if (!button) return { focused: false }
        button.focus()
        return { focused: document.activeElement === button }
      })()`,
    )
    assertCheck(result?.focused === true, '授权按钮聚焦失败')
    return {}
  }
  if (action === 'press_tab_or_escape') {
    await pressKey(connection, params.key)
    return {}
  }
  if (action === 'resize_viewport') {
    await setViewport(connection, params.width, params.height)
    const viewport = await waitForCondition(
      `视口调整为 ${params.width}x${params.height}`,
      async () => {
        const size = await evaluate(connection, '({ width: window.innerWidth, height: window.innerHeight })')
        return Math.abs(size.width - params.width) <= 1 && Math.abs(size.height - params.height) <= 1 ? size : null
      },
      { timeoutMs: 15_000, intervalMs: 100 },
    )
    return { viewport }
  }
  if (action === 'check_ws_health_or_access_roundtrip') {
    const roundtrip = await checkControlPlaneRoundtrip(webPort, dataDir)
    return { endpoint: roundtrip.endpointUrl, channel: roundtrip.channel }
  }
  if (action === 'reload_page') {
    await reload(connection, { ignoreCache: true })
    return {}
  }
  throw new ToolError(`未知动作：${action}`)
}

async function runVerification(options) {
  const { seed, steps } = options
  const reproduceCommand =
    `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed ${seed} --steps ${steps}`
  const session = createSession('everything-ui-property', { repoRoot: REPO_ROOT })
  const instance = `uiprop-${process.pid}-${Date.now().toString(36)}`
  let browser = null
  let connection = null
  let diagnostics = null
  let keepOnFailure = false
  const trace = []
  let failedStep = 0

  const report = {
    ok: false,
    tool: 'verify-ui-property',
    seed,
    steps,
    sessionId: session.id,
    instance,
    webPort: null,
    dataDir: session.dataDir,
    evidenceDir: session.evidenceDir,
    actions: ACTIONS,
    trace,
    failedStep: 0,
    reproduceCommand,
    screenshot: null,
    screenshotBytes: 0,
    failureScreenshot: '',
    error: null,
    finishedAt: null,
  }

  try {
    let backendExe = options.backendExe ? path.resolve(options.backendExe) : ''
    if (backendExe) {
      assertCheck(fs.existsSync(backendExe) && fs.statSync(backendExe).isFile(), `--backend-exe 不存在：${backendExe}`)
      log(`复用侧车：${backendExe}`)
    } else {
      backendExe = buildBackend(session.tempDir)
    }

    const webPort = session.trackPort(await reserveLoopbackPort())
    report.webPort = webPort
    const pageUrl = `http://127.0.0.1:${webPort}/`

    const harness = session.spawn(
      'dev-web-harness',
      process.execPath,
      [
        HARNESS_SCRIPT,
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
        '--vite-cache-dir',
        path.join(session.tempDir, 'vite-cache'),
      ],
      { cwd: REPO_ROOT, env: session.isolatedEnv() },
    )

    const endpoint = await waitForCondition(
      'dev-web 开发桥接端点',
      async () => {
        if (harness.exited()) {
          throw new ToolError(`dev-web-harness 提前退出：\n${harness.stderr() || harness.stdout()}`)
        }
        try {
          const response = await fetch(`http://127.0.0.1:${webPort}${DEV_ENDPOINT_ROUTE}`, {
            cache: 'no-store',
            signal: AbortSignal.timeout(DEV_ENDPOINT_POLL_TIMEOUT_MS),
          })
          return response.ok ? await response.json() : null
        } catch {
          return null
        }
      },
      { timeoutMs: 60_000, intervalMs: 250 },
    )
    const wsPort = Number(new URL(String(endpoint.url)).port)
    if (Number.isInteger(wsPort) && wsPort > 0) session.trackPort(wsPort)

    const browserPath = resolveBrowserExecutable()
    if (!browserPath) {
      throw new ToolError('未找到可用的 Chromium/Edge 可执行文件；可用 FAST_WINDOW_CDP_BROWSER 指定')
    }
    browser = await launchHeadlessBrowser({
      executablePath: browserPath,
      profileDir: path.join(session.tempDir, 'browser-profile'),
    })
    const targets = await waitForPageTarget(browser.port, { timeoutMs: 20_000 })
    connection = await attachPageTarget(targets[0])
    diagnostics = collectDiagnostics(connection)

    await setViewport(connection, RESIZE_VIEWPORTS[2][0], RESIZE_VIEWPORTS[2][1])
    await addInitScript(connection, INIT_ERROR_CAPTURE_SCRIPT)
    await navigate(connection, pageUrl, { timeoutMs: 60_000 })
    await verifyInvariants(connection, diagnostics, '初始加载')
    log(`初始主界面就绪；seed=${seed} steps=${steps}`)

    const random = mulberry32(seed)
    for (let step = 1; step <= steps; step += 1) {
      failedStep = step
      const action = chooseAction(random)
      const params = buildActionParams(action, random)
      const entry = { step, action, params, ok: false }
      trace.push(entry)
      try {
        const detail = await performAction(action, params, connection, webPort, session.dataDir)
        const invariants = await verifyInvariants(connection, diagnostics, `第 ${step} 步 ${action}`)
        entry.ok = true
        entry.consoleErrors = invariants.consoleErrors
        entry.uiState = invariants.state
        entry.detail = detail
        log(`PASS step=${step} action=${action}${Object.keys(params).length ? ` params=${JSON.stringify(params)}` : ''}`)
      } catch (error) {
        entry.error = errorText(error)
        report.failedStep = failedStep
        throw error
      }
    }

    await verifyInvariants(connection, diagnostics, '终态')
    const screenshotPath = path.join(session.evidenceDir, FINAL_SCREENSHOT_FILE)
    const screenshotBytes = await captureScreenshot(connection, screenshotPath)
    assertCheck(screenshotBytes > 1024, `终态截图 ${FINAL_SCREENSHOT_FILE} 仅 ${screenshotBytes} 字节`)
    report.screenshot = FINAL_SCREENSHOT_FILE
    report.screenshotBytes = screenshotBytes

    diagnostics.dispose()
    diagnostics = null
    connection.close()
    connection = null
    await browser.close()
    browser = null

    await session.stopAll()
    await session.assertTrackedPortsClosed()
    session.assertSentinelClean('verify-ui-property')
    session.assertWorkspaceClean('verify-ui-property')

    report.ok = true
    report.finishedAt = new Date().toISOString()
    session.writeEvidenceJson(REPORT_FILE, report)
    log(`全部通过：seed=${seed} steps=${steps} session=${session.id} screenshot=${screenshotBytes}B`)
    return 0
  } catch (error) {
    keepOnFailure = true
    report.error = errorText(error)
    if (connection) {
      try {
        const bytes = await captureScreenshot(connection, path.join(session.evidenceDir, FAILURE_SCREENSHOT_FILE))
        if (bytes > 0) report.failureScreenshot = FAILURE_SCREENSHOT_FILE
      } catch (screenshotError) {
        log(`故障截图异常：${errorText(screenshotError)}`)
      }
    }
    report.finishedAt = new Date().toISOString()
    const reportPath = session.writeEvidenceJson(REPORT_FILE, report)
    process.stderr.write(`[verify-ui-property] 探索失败：${report.error}\n`)
    process.stderr.write(`[verify-ui-property] 故障留证：${reportPath}\n`)
    process.stderr.write(`[verify-ui-property] 复现命令：${reproduceCommand}\n`)
    return 1
  } finally {
    diagnostics?.dispose()
    connection?.close()
    if (browser) await browser.close()
    await session.close({ keepDir: keepOnFailure, verifyPorts: false })
  }
}

async function main(argv) {
  const options = parseArgs(argv)
  if (options.help) {
    process.stdout.write(`${usageText()}\n`)
    return 0
  }
  return await runVerification(options)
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
      process.stderr.write(`[verify-ui-property] 错误：${errorText(error)}\n`)
      process.exitCode = 2
    })
}
