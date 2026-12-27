#!/usr/bin/env node
// verify-desktop-silent：完整静默实机档桌面验收原子（零外部依赖原生 CDP + 仓内自隔离会话）。
//
// 复制已装配应用到临时隔离目录，通过 CLI 参数（--instance / --data-dir / --cdp-port / --fw-launched --fw-action hide）
// 与毒化 WEBVIEW2_USER_DATA_FOLDER 拉起静默桌面副本，通过原生 CDP 与 Win32 进程/窗口探针核验：
//   1. WebView2 CDP 页面目标就绪；
//   2. Win32 顶层可见应用窗口为 0；
//   3. WebView2 --user-data-dir 严格位于 <dataDir>/webview2 且毒化目录未被创建；
//   4. single-instance.json 收口于 <dataDir>/single-instance.json，哨兵主目录零越界；
//   5. window.__TAURI_INTERNALS__、主界面与 Go 侧车隔离实例就绪，0 console.error / 0 未捕获异常；
//   6. 停止后残留进程清零、CDP 端口关闭、源码工作区零污染。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  attachPageTarget,
  captureScreenshot,
  collectDiagnostics,
  createSession,
  evaluate,
  fetchJson,
  isWithin,
  listPageTargets,
  processesMentioning,
  reserveLoopbackPort,
  runCleanPowerShell,
  waitForCondition,
} from '../../common/node-cdp/index.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const IS_WINDOWS = process.platform === 'win32'

const APP_EXE_NAME = 'everything.exe'
const SIDECAR_EXE_NAME = 'everything-backend.exe'
const REPORT_NAME = 'verify-desktop-silent.report.json'
const SCREENSHOT_NAME = 'verify-desktop-silent.png'
const APP_DIR_CANDIDATES = [
  'dist-app/v5-windows/package',
  'dist-app/v5-windows-dev/package',
]
const APP_PAGE_URL_PREFIXES = ['http://tauri.localhost', 'http://127.0.0.1']
const INFRA_WINDOW_CLASSES = ['Tao Thread Event Target', 'IME', 'MSCTFIME UI']
const ISOLATED_INSTANCE_NAME_PATTERN = /^fast-window-everything-(?:dev|release)-/

const HELP_TEXT = `完整静默实机档桌面验收（verify-desktop-silent）

用法：
  node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs [选项]

选项：
  --app-dir <dir>      指定已装配的应用目录（需包含 ${APP_EXE_NAME} / ${SIDECAR_EXE_NAME} / vendor/everything）
  --build-if-missing   缺省应用包不存在时执行 pnpm run build:app:dev
  -h, --help           显示本帮助
`

export function parseArgs(argv) {
  const options = { appDir: '', buildIfMissing: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--build-if-missing') {
      options.buildIfMissing = true
      continue
    }
    if (arg === '--app-dir') {
      const value = argv[index + 1]
      if (!value || value.startsWith('-')) throw new Error('参数 --app-dir 缺少取值')
      options.appDir = value
      index += 1
      continue
    }
    if (arg === '-h' || arg === '--help') {
      options.help = true
      continue
    }
    throw new Error(`未知参数：${arg}；使用 --help 查看用法`)
  }
  return options
}

export function isAppPageUrl(url) {
  return APP_PAGE_URL_PREFIXES.some((prefix) => String(url ?? '').startsWith(prefix))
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

function runPnpmScript(script) {
  const args = ['run', script]
  if (IS_WINDOWS) {
    return spawnSync(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/s', '/c', ['pnpm', ...args].join(' ')],
      { cwd: REPO_ROOT, stdio: 'inherit', windowsHide: true },
    )
  }
  return spawnSync('pnpm', args, { cwd: REPO_ROOT, stdio: 'inherit' })
}

export function resolveAppDir(options) {
  if (options.appDir) {
    const candidate = path.resolve(options.appDir)
    if (!hasAppPackage(candidate)) {
      throw new Error(`--app-dir 不是完整应用包（需 ${APP_EXE_NAME} / ${SIDECAR_EXE_NAME} / vendor/everything）：${candidate}`)
    }
    return candidate
  }
  const candidates = APP_DIR_CANDIDATES.map((rel) => path.join(REPO_ROOT, rel))
  for (const candidate of candidates) {
    if (hasAppPackage(candidate)) return candidate
  }
  if (!options.buildIfMissing) {
    throw new Error(
      `未找到应用包（已探测：${APP_DIR_CANDIDATES.join('、')}）；请先执行 pnpm run build:app:dev 或传入 --build-if-missing`,
    )
  }
  process.stdout.write('[verify-desktop-silent] 应用包缺失，执行 pnpm run build:app:dev\n')
  const build = runPnpmScript('build:app:dev')
  if (build.error) throw new Error(`无法启动 pnpm：${build.error.message}`)
  if (build.status !== 0) throw new Error(`pnpm run build:app:dev 失败（退出码 ${build.status}）`)
  for (const candidate of candidates) {
    if (hasAppPackage(candidate)) return candidate
  }
  throw new Error(`构建完成但仍未找到应用包：${APP_DIR_CANDIDATES.join('、')}`)
}

const WINDOW_PROBE_SCRIPT = String.raw`
$appDir = $env:VERIFY_DESKTOP_APP_DIR
$dataDir = $env:VERIFY_DESKTOP_DATA_DIR
$expectedWebviewDir = $env:VERIFY_DESKTOP_WEBVIEW_DIR
$poisonWebviewDir = $env:VERIFY_DESKTOP_POISON_WEBVIEW_DIR
$exeName = $env:VERIFY_DESKTOP_EXE_NAME

function Test-PathUnder([string]$candidate, [string]$baseDir) {
    if ([string]::IsNullOrWhiteSpace($candidate) -or [string]::IsNullOrWhiteSpace($baseDir)) { return $false }
    $normCandidate = $candidate.TrimEnd('\', '/')
    $normBase = $baseDir.TrimEnd('\', '/')
    if ($normCandidate.Equals($normBase, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
    return $normCandidate.StartsWith($normBase + '\', [System.StringComparison]::OrdinalIgnoreCase) -or $normCandidate.StartsWith($normBase + '/', [System.StringComparison]::OrdinalIgnoreCase)
}

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class EverythingSilentWindowProbe {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    public static string ClassNameOf(long handle) {
        if (handle == 0) return "";
        var name = new StringBuilder(256);
        GetClassName(new IntPtr(handle), name, name.Capacity);
        return name.ToString();
    }

    public static List<Dictionary<string, object>> Collect(uint[] pids) {
        var targets = new HashSet<uint>(pids);
        var result = new List<Dictionary<string, object>>();
        EnumWindows(delegate(IntPtr hWnd, IntPtr lParam) {
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            if (!targets.Contains(pid)) return true;
            var className = new StringBuilder(256);
            GetClassName(hWnd, className, className.Capacity);
            var title = new StringBuilder(256);
            GetWindowText(hWnd, title, title.Capacity);
            result.Add(new Dictionary<string, object> {
                { "pid", pid },
                { "className", className.ToString() },
                { "title", title.ToString() },
                { "visible", IsWindowVisible(hWnd) },
                { "handle", hWnd.ToInt64() }
            });
            return true;
        }, IntPtr.Zero);
        return result;
    }
}
'@

$appProcesses = @(Get-CimInstance Win32_Process -Filter "Name = '$exeName'" | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($appDir, [System.StringComparison]::OrdinalIgnoreCase)
})
$pids = [uint32[]]@($appProcesses | ForEach-Object { [uint32]$_.ProcessId })
$windows = if ($pids.Count -gt 0) { @([EverythingSilentWindowProbe]::Collect($pids)) } else { @() }
$infraClasses = @('Tao Thread Event Target', 'IME', 'MSCTFIME UI')
$visibleAppWindows = @($windows | Where-Object { $_.visible -and ($infraClasses -notcontains $_.className) })
$tauriWindows = @($windows | Where-Object { $_.className -eq 'Tauri Window' })
$tauriVisible = @($tauriWindows | Where-Object { $_.visible })

$mainWindowHandles = @()
if ($pids.Count -gt 0) {
    foreach ($proc in @(Get-Process -Id $pids -ErrorAction SilentlyContinue)) {
        $handle = $proc.MainWindowHandle
        $className = ''
        if ($handle -ne [IntPtr]::Zero) { $className = [EverythingSilentWindowProbe]::ClassNameOf($handle.ToInt64()) }
        $mainWindowHandles += [pscustomobject]@{ pid = $proc.Id; handle = $handle.ToInt64(); className = $className }
    }
}

$webviewProcesses = @()
foreach ($proc in @(Get-CimInstance Win32_Process -Filter "Name = 'msedgewebview2.exe'")) {
    $commandLine = [string]$proc.CommandLine
    $userDataDirs = @()
    if ($commandLine) {
        foreach ($match in [regex]::Matches($commandLine, '--user-data-dir=(?:"([^"]+)"|(\S+))')) {
            if ($match.Groups[1].Success) { $userDataDirs += $match.Groups[1].Value }
            elseif ($match.Groups[2].Success) { $userDataDirs += $match.Groups[2].Value }
        }
    }
    $usesExpectedWebviewDir = $false
    $usesPoisonWebviewDir = [bool]($commandLine -and $poisonWebviewDir -and $commandLine.IndexOf($poisonWebviewDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
    foreach ($dir in $userDataDirs) {
        if (Test-PathUnder $dir $expectedWebviewDir) { $usesExpectedWebviewDir = $true }
        if (Test-PathUnder $dir $poisonWebviewDir) { $usesPoisonWebviewDir = $true }
    }
    $webviewProcesses += [pscustomobject]@{
        pid = $proc.ProcessId
        userDataDirs = $userDataDirs
        usesExpectedWebviewDir = $usesExpectedWebviewDir
        usesPoisonWebviewDir = $usesPoisonWebviewDir
        commandLine = $commandLine
    }
}

[pscustomobject]@{
    processCount = $appProcesses.Count
    pids = $pids
    windows = $windows
    visibleAppWindowCount = $visibleAppWindows.Count
    tauriWindowCount = $tauriWindows.Count
    tauriWindowVisibleCount = $tauriVisible.Count
    mainWindowHandles = $mainWindowHandles
    webviewProcessCount = $webviewProcesses.Count
    isolatedUserDataDirProcessCount = @($webviewProcesses | Where-Object { $_.usesExpectedWebviewDir }).Count
    poisonUserDataDirProcessCount = @($webviewProcesses | Where-Object { $_.usesPoisonWebviewDir }).Count
} | ConvertTo-Json -Depth 8 -Compress
`

function runWindowProbe(appDir, dataDir, expectedWebviewDir, poisonWebviewDir) {
  const stdout = runCleanPowerShell(WINDOW_PROBE_SCRIPT, {
    timeoutMs: 120_000,
    extraEnv: {
      VERIFY_DESKTOP_APP_DIR: appDir,
      VERIFY_DESKTOP_DATA_DIR: dataDir,
      VERIFY_DESKTOP_WEBVIEW_DIR: expectedWebviewDir,
      VERIFY_DESKTOP_POISON_WEBVIEW_DIR: poisonWebviewDir,
      VERIFY_DESKTOP_EXE_NAME: APP_EXE_NAME,
    },
  })
  return JSON.parse(stdout)
}

export function checkMainWindowHandles(mainWindowHandles) {
  if (!Array.isArray(mainWindowHandles) || mainWindowHandles.length === 0) return false
  return mainWindowHandles.every(
    (item) =>
      Number(item?.handle ?? 0) === 0 ||
      INFRA_WINDOW_CLASSES.includes(String(item?.className ?? '')),
  )
}

const UI_READY_EXPRESSION = `(() => {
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

const ENSURE_LISTENERS_EXPRESSION = `(() => {
  if (!Array.isArray(window.__everythingDesktopVerifyErrors)) {
    window.__everythingDesktopVerifyErrors = []
    window.addEventListener('error', event => {
      window.__everythingDesktopVerifyErrors.push({ type: 'error', message: String(event.message || event.error || '') })
    })
    window.addEventListener('unhandledrejection', event => {
      window.__everythingDesktopVerifyErrors.push({ type: 'unhandledrejection', message: String(event.reason || '') })
    })
  }
  return true
})()`

const BACKEND_ISOLATION_EXPRESSION = `(async () => {
  const invoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke
  if (typeof invoke !== 'function') return { ok: false, error: 'missing __TAURI_INTERNALS__.invoke' }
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
    const id = 'verify-desktop-' + method + '-' + Math.random().toString(16).slice(2)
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
      instanceName: String(setup && setup.state && setup.state.instanceName || ''),
      dataDir: String(health && health.dataDir || ''),
    }
  } finally {
    ws.close()
  }
})()`

async function runVerification(options) {
  if (!IS_WINDOWS) throw new Error('静默隐藏窗口验收只支持 Windows 平台')
  const sourceAppDir = resolveAppDir(options)
  process.stdout.write(`[verify-desktop-silent] 应用目录：${sourceAppDir}\n`)

  const session = createSession('everything-desktop-silent', { repoRoot: REPO_ROOT })
  let connection = null
  let diagnostics = null
  let keepOnFailure = false

  const instance = `silent-${process.pid}-${Date.now().toString(36)}`
  const runDir = path.join(session.tempDir, 'app')
  const targetExe = path.join(runDir, APP_EXE_NAME)
  const expectedWebviewDir = path.join(session.dataDir, 'webview2')
  const poisonWebviewDir = path.join(session.tempDir, 'poison-webview2-env')

  const report = {
    ok: false,
    sessionId: session.id,
    instance,
    cdpPort: null,
    dataDir: session.dataDir,
    appDir: runDir,
    expectedWebviewDir,
    poisonWebviewDir,
    driver: 'native-cdp',
    checks: {},
    details: {},
    consoleErrors: [],
    uncaughtErrors: [],
    screenshot: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
  }

  try {
    fs.cpSync(sourceAppDir, runDir, { recursive: true })
    const cdpPort = session.trackPort(await reserveLoopbackPort())
    report.cdpPort = cdpPort

    const desktopProc = session.spawn(
      'desktop-silent',
      targetExe,
      [
        '--instance',
        instance,
        '--data-dir',
        session.dataDir,
        '--cdp-port',
        String(cdpPort),
        '--fw-launched',
        '--fw-action',
        'hide',
      ],
      {
        cwd: runDir,
        env: session.isolatedEnv(
          { WEBVIEW2_USER_DATA_FOLDER: poisonWebviewDir },
          { preserveUserProfile: true },
        ),
      },
    )

    const cdpUrl = `http://127.0.0.1:${cdpPort}`
    const version = await waitForCondition(
      'WebView2 CDP /json/version',
      async () => {
        if (desktopProc.exited()) {
          throw new Error(`桌面进程提前退出：\n${desktopProc.stderr() || desktopProc.stdout()}`)
        }
        try {
          return await fetchJson(`${cdpUrl}/json/version`, { timeoutMs: 3_000 })
        } catch {
          return null
        }
      },
      { timeoutMs: 60_000, intervalMs: 250 },
    )
    report.details.cdpVersion = version
    report.checks.cdpVersion = true

    const pageTarget = await waitForCondition(
      'WebView2 页面目标',
      async () => {
        try {
          const targets = await listPageTargets(cdpPort, { timeoutMs: 3_000 })
          return targets.find((target) => isAppPageUrl(target.url)) || null
        } catch {
          return null
        }
      },
      { timeoutMs: 60_000, intervalMs: 250 },
    )
    report.details.cdpPage = { id: pageTarget.id, url: pageTarget.url, title: pageTarget.title }
    report.checks.cdpPageTarget = true

    const windowProbe = runWindowProbe(runDir, session.dataDir, expectedWebviewDir, poisonWebviewDir)
    report.details.windowProbe = windowProbe
    report.checks.appProcessRunning = Number(windowProbe?.processCount ?? 0) > 0
    report.checks.noVisibleAppWindows = Number(windowProbe?.visibleAppWindowCount ?? -1) === 0
    report.checks.tauriWindowHidden = Number(windowProbe?.tauriWindowVisibleCount ?? -1) === 0
    report.checks.mainWindowHandleHidden = checkMainWindowHandles(windowProbe?.mainWindowHandles)
    report.checks.webviewUserDataIsolated =
      Number(windowProbe?.isolatedUserDataDirProcessCount ?? 0) > 0 &&
      Number(windowProbe?.poisonUserDataDirProcessCount ?? -1) === 0

    connection = await attachPageTarget(pageTarget)
    diagnostics = collectDiagnostics(connection)
    report.checks.cdpAttached = true

    await evaluate(connection, ENSURE_LISTENERS_EXPRESSION)
    report.details.tauriInternals = await evaluate(connection, 'typeof window.__TAURI_INTERNALS__')
    report.checks.tauriInternals = report.details.tauriInternals === 'object'

    const ready = await waitForCondition(
      '真机主界面就绪',
      async () => {
        const state = await evaluate(connection, UI_READY_EXPRESSION)
        return state?.ok === true ? state : null
      },
      { timeoutMs: 60_000, intervalMs: 200 },
    )
    report.details.mainReady = ready
    report.checks.mainReady = true

    const isolation = await evaluate(connection, BACKEND_ISOLATION_EXPRESSION)
    const instanceName = String(isolation?.instanceName || '')
    report.details.backendIsolation = isolation
    report.checks.backendIsolated =
      isolation?.ok === true &&
      instanceName.includes(instance) &&
      ISOLATED_INSTANCE_NAME_PATTERN.test(instanceName) &&
      instanceName !== 'fast-window-everything-release' &&
      instanceName !== 'fast-window-everything-dev' &&
      isWithin(session.dataDir, isolation?.dataDir)

    const pageUncaught = await evaluate(
      connection,
      'Array.isArray(window.__everythingDesktopVerifyErrors) ? window.__everythingDesktopVerifyErrors : []',
    )
    report.uncaughtErrors = [...(Array.isArray(pageUncaught) ? pageUncaught : []), ...diagnostics.pageErrors]
    report.checks.noUncaughtErrors = report.uncaughtErrors.length === 0

    report.consoleErrors = diagnostics.consoleErrors.slice()
    report.checks.noConsoleErrors = report.consoleErrors.length === 0

    const singleInstancePath = path.join(session.dataDir, 'single-instance.json')
    await waitForCondition(
      'single-instance.json 收口于隔离数据目录',
      () => fs.existsSync(singleInstancePath),
      { timeoutMs: 10_000, intervalMs: 150 },
    )
    report.checks.singleInstanceIsolated = isWithin(session.dataDir, singleInstancePath)

    const poisonExists = fs.existsSync(poisonWebviewDir)
    report.details.webviewIsolation = {
      expectedWebviewDir,
      expectedWebviewDirExists: fs.existsSync(expectedWebviewDir),
      poisonWebviewDir,
      poisonWebviewDirExists: poisonExists,
      isolatedUserDataDirProcessCount: Number(windowProbe?.isolatedUserDataDirProcessCount ?? 0),
      poisonUserDataDirProcessCount: Number(windowProbe?.poisonUserDataDirProcessCount ?? 0),
    }
    report.checks.poisonWebviewEnvIgnored = !poisonExists

    try {
      const bytes = await captureScreenshot(connection, path.join(session.evidenceDir, SCREENSHOT_NAME))
      report.screenshot = { file: SCREENSHOT_NAME, ok: bytes > 0, bytes }
    } catch (screenshotError) {
      report.screenshot = {
        file: SCREENSHOT_NAME,
        ok: false,
        bytes: 0,
        error: String(screenshotError?.message || screenshotError),
      }
    }

    const failedChecks = Object.entries(report.checks).filter(([, value]) => value !== true)
    if (failedChecks.length > 0) {
      throw new Error(`验收项未通过：${failedChecks.map(([name]) => name).join('、')}`)
    }

    diagnostics.dispose()
    diagnostics = null
    connection.close()
    connection = null

    await session.stopAll()
    await session.assertTrackedPortsClosed()

    await waitForCondition(
      '静默桌面残留进程清零',
      () => {
        const rowsApp = processesMentioning(runDir)
        const rowsData = processesMentioning(session.dataDir)
        return rowsApp.length === 0 && rowsData.length === 0
      },
      { timeoutMs: 15_000, intervalMs: 250 },
    )

    session.assertSentinelClean('verify-desktop-silent')
    session.assertWorkspaceClean('verify-desktop-silent')

    report.ok = true
    report.finishedAt = new Date().toISOString()
    session.writeEvidenceJson(REPORT_NAME, report)
    process.stdout.write(
      `[verify-desktop-silent] 全部通过：session=${session.id} cdpPort=${cdpPort} instance=${instanceName} residual=0\n`,
    )
    return 0
  } catch (error) {
    keepOnFailure = true
    report.error = String(error?.message || error)
    report.finishedAt = new Date().toISOString()
    const reportPath = session.writeEvidenceJson(REPORT_NAME, report)
    process.stderr.write(`[verify-desktop-silent] 验收失败：${report.error}\n`)
    process.stderr.write(`[verify-desktop-silent] 留证报告：${reportPath}\n`)
    return 1
  } finally {
    diagnostics?.dispose()
    connection?.close()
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
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectRun) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code
    })
    .catch((error) => {
      process.stderr.write(`[verify-desktop-silent] ${String(error?.message || error)}\n`)
      process.exitCode = 2
    })
}
