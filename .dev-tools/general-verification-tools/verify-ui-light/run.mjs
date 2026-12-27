#!/usr/bin/env node
// verify-ui-light：轻量快检档界面自动化验收原子（零外部依赖原生 CDP + 仓内自隔离会话）。
//
// 在临时隔离会话内编译（或复用）Go 侧车并拉起 dev-web-harness，核验开发桥接端点、
// 真实本机 WebSocket 控制面持久化回环（health / setup.get / access.createKey / load / deleteKey），
// 再以无头 Chromium/Edge 经原生 CDP 打开页面并完成主界面就绪、reload、0 console error /
// 0 未捕获异常与截图留证；结束后硬核验端口关闭、哨兵主目录零越界与源码工作区零污染。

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
const REPORT_FILE = 'verify-ui-light.report.json'
const SCREENSHOT_FILE = 'ui-light-verified.png'
const REQUEST_TIMEOUT_MS = 15_000
const DEV_ENDPOINT_POLL_TIMEOUT_MS = 5_000
const UI_READY_TIMEOUT_MS = 30_000

const HELP_TEXT = `轻量快检档界面自动化验收（verify-ui-light）

用法：
  node .dev-tools/general-verification-tools/verify-ui-light/run.mjs [选项]

选项：
  --backend-exe <path>  复用指定 ${SIDECAR_EXE_NAME}；缺省在临时隔离会话内现场编译
  -h, --help            显示本帮助
`

const INIT_ERROR_CAPTURE_SCRIPT = `
window.__everythingVerifyErrors = []
window.addEventListener('error', (event) => {
  window.__everythingVerifyErrors.push(String(event.message || event.error || 'error'))
})
window.addEventListener('unhandledrejection', (event) => {
  window.__everythingVerifyErrors.push(String(event.reason && event.reason.message || event.reason || 'unhandledrejection'))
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

const COLLECT_EXCEPTIONS_EXPR = `Array.isArray(window.__everythingVerifyErrors) ? window.__everythingVerifyErrors : []`

class ToolError extends Error {}

function log(message) {
  process.stdout.write(`[verify-ui-light] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function assertCheck(condition, message) {
  if (!condition) throw new ToolError(message)
}

export function parseArgs(argv) {
  const options = { backendExe: '', help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--backend-exe') {
      const value = argv[index + 1]
      if (!value || value.startsWith('-')) throw new ToolError('--backend-exe 缺少取值')
      options.backendExe = value
      index += 1
      continue
    }
    if (arg === '-h' || arg === '--help') {
      options.help = true
      continue
    }
    throw new ToolError(`未知参数：${arg}；使用 --help 查看用法`)
  }
  return options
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
  if (result.error) throw new ToolError(`无法启动 go build：${errorText(result.error)}`)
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
      const timer = setTimeout(() => reject(new ToolError('连接 everything-backend 超时')), REQUEST_TIMEOUT_MS)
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
      const id = `verify-ui-light-${Date.now()}-${++this.seq}`
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new ToolError(`${method} 请求超时`))
      }, REQUEST_TIMEOUT_MS)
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

async function waitForDevEndpoint(webPort, expectedDataDir, harness) {
  const url = `http://127.0.0.1:${webPort}${DEV_ENDPOINT_ROUTE}`
  return waitForCondition(
    'dev-web 开发桥接端点',
    async () => {
      if (harness.exited()) {
        throw new ToolError(`dev-web-harness 提前退出：\n${harness.stderr() || harness.stdout()}`)
      }
      let response
      try {
        response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(DEV_ENDPOINT_POLL_TIMEOUT_MS) })
      } catch {
        return null
      }
      if (!response.ok) return null
      const contentType = String(response.headers.get('content-type') || '')
      assertCheck(
        contentType === 'application/json; charset=utf-8',
        `开发桥接端点 Content-Type = ${contentType || '(empty)'}`,
      )
      const cacheControl = String(response.headers.get('cache-control') || '')
      assertCheck(
        cacheControl.toLowerCase() === 'no-store',
        `开发桥接端点 Cache-Control = ${cacheControl || '(empty)'}`,
      )
      const payload = await response.json()
      assertCheck(
        typeof payload?.url === 'string' && payload.url.startsWith('ws://127.0.0.1:'),
        `开发桥接端点 url 非法：${payload?.url}`,
      )
      assertCheck(typeof payload?.token === 'string' && payload.token.length > 0, '开发桥接端点 token 为空')
      assertCheck(
        samePath(payload?.dataDir, expectedDataDir),
        `开发桥接端点 dataDir 与隔离目录不一致：${payload?.dataDir}`,
      )
      return payload
    },
    { timeoutMs: 60_000, intervalMs: 250 },
  )
}

function accessKeyFiles(dataDir) {
  return fs
    .readdirSync(dataDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^everything-access-.*\.json$/.test(entry.name))
    .map((entry) => path.join(dataDir, entry.name))
}

function accessKeysFromFiles(files) {
  const keys = []
  for (const file of files) {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (Array.isArray(doc.keys)) keys.push(...doc.keys)
  }
  return keys
}

async function verifyControlPlane(endpoint, dataDir, instance) {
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
    assertCheck(health?.runtime && typeof health.runtime === 'object', 'health.runtime 缺失')

    const setup = await client.request('everything.setup.get')
    assertCheck(setup?.configured === false, `setup.configured = ${setup?.configured}，期望 false`)
    const instanceName = String(setup?.state?.instanceName || '')
    assertCheck(instanceName.includes(instance), `setup.state.instanceName 未包含隔离实例：${instanceName}`)
    assertCheck(
      instanceName.startsWith('fast-window-everything-dev-'),
      `setup.state.instanceName 未派生隔离前缀：${instanceName}`,
    )

    const created = await client.request('everything.access.createKey', { name: 'smoke-key-01' })
    const createdKey = Array.isArray(created?.keys)
      ? created.keys.find((entry) => entry.name === 'smoke-key-01')
      : null
    assertCheck(Boolean(createdKey?.key), 'everything.access.createKey 未返回 smoke-key-01')

    const loaded = await client.request('everything.access.load')
    assertCheck(
      Array.isArray(loaded?.keys) && loaded.keys.some((entry) => entry.key === createdKey.key),
      'everything.access.load 未读到 smoke-key-01',
    )
    const persisted = accessKeysFromFiles(accessKeyFiles(dataDir))
    assertCheck(
      persisted.some((entry) => entry.key === createdKey.key && entry.name === 'smoke-key-01'),
      'smoke-key-01 未持久化到隔离 data 目录',
    )

    const deleted = await client.request('everything.access.deleteKey', { key: createdKey.key })
    assertCheck(
      Array.isArray(deleted?.keys) && !deleted.keys.some((entry) => entry.key === createdKey.key),
      'everything.access.deleteKey 未清理 smoke-key-01',
    )
    const reloaded = await client.request('everything.access.load')
    assertCheck(Array.isArray(reloaded?.keys) && reloaded.keys.length === 0, '删除后 access.load 仍然有密钥')
    const persistedAfter = accessKeysFromFiles(accessKeyFiles(dataDir))
    assertCheck(!persistedAfter.some((entry) => entry.key === createdKey.key), '删除后隔离 data 目录仍残留 smoke-key-01')
  } finally {
    client.close()
  }
}

async function runVerification(options) {
  const session = createSession('everything-ui-light', { repoRoot: REPO_ROOT })
  const instance = `uilight-${process.pid}-${Date.now().toString(36)}`
  let browser = null
  let connection = null
  let diagnostics = null
  let keepOnFailure = false
  const checks = []
  const record = (name, detail = '') => {
    checks.push(detail ? `${name}: ${detail}` : name)
    log(`PASS ${name}${detail ? `（${detail}）` : ''}`)
  }

  const report = {
    ok: false,
    tool: 'verify-ui-light',
    sessionId: session.id,
    instance,
    dataDir: session.dataDir,
    evidenceDir: session.evidenceDir,
    webPort: null,
    endpoint: null,
    checks,
    screenshot: null,
    screenshotBytes: 0,
    consoleErrors: [],
    exceptions: [],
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

    const endpoint = await waitForDevEndpoint(webPort, session.dataDir, harness)
    const wsPort = Number(new URL(endpoint.url).port)
    if (Number.isInteger(wsPort) && wsPort > 0) session.trackPort(wsPort)
    report.endpoint = { url: endpoint.url, dataDir: endpoint.dataDir }
    record('开发桥接端点', endpoint.url)

    await verifyControlPlane(endpoint, session.dataDir, instance)
    record('控制面持久化回环', 'health / setup.get / access.createKey / load / deleteKey')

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

    await setViewport(connection, 1280, 800)
    await addInitScript(connection, INIT_ERROR_CAPTURE_SCRIPT)
    await navigate(connection, pageUrl, { timeoutMs: 60_000 })

    await waitForCondition(
      '主界面就绪',
      async () => {
        const state = await evaluate(connection, UI_STATE_EXPR)
        return state?.ok === true ? state : null
      },
      { timeoutMs: UI_READY_TIMEOUT_MS, intervalMs: 200 },
    )
    const initialExceptions = await evaluate(connection, COLLECT_EXCEPTIONS_EXPR)
    assertCheck(diagnostics.consoleErrors.length === 0, `首次加载 console error：${JSON.stringify(diagnostics.consoleErrors)}`)
    assertCheck(
      Array.isArray(initialExceptions) && initialExceptions.length === 0 && diagnostics.pageErrors.length === 0,
      `首次加载未捕获异常：${JSON.stringify([...(initialExceptions || []), ...diagnostics.pageErrors])}`,
    )

    await reload(connection, { ignoreCache: true })
    const reloadedState = await waitForCondition(
      'reload 后主界面就绪',
      async () => {
        const state = await evaluate(connection, UI_STATE_EXPR)
        return state?.ok === true ? state : null
      },
      { timeoutMs: UI_READY_TIMEOUT_MS, intervalMs: 200 },
    )
    const reloadedExceptions = await evaluate(connection, COLLECT_EXCEPTIONS_EXPR)
    report.consoleErrors = diagnostics.consoleErrors.slice()
    report.exceptions = [
      ...(Array.isArray(reloadedExceptions) ? reloadedExceptions : []),
      ...diagnostics.pageErrors,
    ]
    assertCheck(report.consoleErrors.length === 0, `reload 后 console error：${JSON.stringify(report.consoleErrors)}`)
    assertCheck(report.exceptions.length === 0, `reload 后未捕获异常：${JSON.stringify(report.exceptions)}`)
    record('主界面就绪与 reload', JSON.stringify(reloadedState))
    record('console error 归零', '0')

    const screenshotPath = path.join(session.evidenceDir, SCREENSHOT_FILE)
    const screenshotBytes = await captureScreenshot(connection, screenshotPath)
    assertCheck(screenshotBytes > 1024, `截图 ${SCREENSHOT_FILE} 仅 ${screenshotBytes} 字节`)
    report.screenshot = SCREENSHOT_FILE
    report.screenshotBytes = screenshotBytes
    record('截图留证', `${SCREENSHOT_FILE} (${screenshotBytes} bytes)`)

    diagnostics.dispose()
    diagnostics = null
    connection.close()
    connection = null
    await browser.close()
    browser = null

    await session.stopAll()
    await session.assertTrackedPortsClosed()
    session.assertSentinelClean('verify-ui-light')
    session.assertWorkspaceClean('verify-ui-light')

    report.ok = true
    report.finishedAt = new Date().toISOString()
    session.writeEvidenceJson(REPORT_FILE, report)
    log(`全部通过：session=${session.id} screenshot=${screenshotBytes}B`)
    return 0
  } catch (error) {
    keepOnFailure = true
    report.error = errorText(error)
    report.finishedAt = new Date().toISOString()
    const reportPath = session.writeEvidenceJson(REPORT_FILE, report)
    process.stderr.write(`[verify-ui-light] 错误：${report.error}\n`)
    process.stderr.write(`[verify-ui-light] 留证报告：${reportPath}\n`)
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
    process.stdout.write(HELP_TEXT)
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
      process.stderr.write(`[verify-ui-light] 错误：${errorText(error)}\n`)
      process.exitCode = 2
    })
}
