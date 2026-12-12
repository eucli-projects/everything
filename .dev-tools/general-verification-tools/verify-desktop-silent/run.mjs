#!/usr/bin/env node
// verify-desktop-silent：完整静默实机档桌面自动化验收原子。
//
// 外层（默认）：支持 --app-dir 与 --build-if-missing；以 eucli-inst run 托管
//   launch/eucli-inst-desktop.toml，结束后核验 protect: clean、租约回收、
//   Win32 残留进程为 0 与 CDP 端口关闭。
// 内层（--inner）：由 eucli-inst 注入 EUCLI_INST_* 环境变量后运行，负责：
//   CDP 目标发现、Win32 静默隐藏窗口硬验收、WebView2 命令行隔离校验、
//   真机 playwright-cli / chrome-devtools 接入、Tauri 运行时断言、截图与报告。
//
// 纯 Node ESM，零第三方依赖；所有等待均为带超时上限的条件轮询。

import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const TOOL_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-desktop-silent/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(TOOL_DIR, '..', '..', '..')
const MANIFEST = 'launch/eucli-inst-desktop.toml'
const REPORT_FILE = 'verify-desktop-silent.report.json'
const SCREENSHOT_FILE = 'verify-desktop-silent.png'
const INNER_MARKER = '[verify-desktop-silent] PASS'
const OUTER_RESULT_MARKER = '[verify-desktop-silent] OUTER PASS'
const APP_PACKAGE_CANDIDATES = ['dist-app/v5-windows/package', 'dist-app/v5-windows-dev/package']
// release 应用包派生 release 渠道实例名，dev 应用包派生 dev 渠道实例名；
// 无论哪种渠道都必须带租约隔离后缀，绝不命中宿主机默认实例。
const ISOLATED_INSTANCE_NAME_PATTERN = /^fast-window-everything-(?:dev|release)-/
const POLL_INTERVAL_MS = 500
const UI_READY_TIMEOUT_MS = 30_000

const TAURI_RUNTIME_EXPR = "() => typeof window.__TAURI_INTERNALS__ === 'object'"

const UI_STATE_EXPR =
  "() => { const app = document.querySelector('.everything-app'); " +
  "const topbar = document.querySelector('.everything-topbar'); " +
  "const dialog = document.querySelector('[role=dialog]'); " +
  "const primary = document.querySelector('.everything-consent-primary'); " +
  "const errorCard = document.querySelector('.everything-error-card'); " +
  'return { ok: Boolean(app && topbar && dialog && primary && !primary.disabled && !errorCard), ' +
  'app: Boolean(app), topbar: Boolean(topbar), dialog: Boolean(dialog), ' +
  'primaryEnabled: Boolean(primary && !primary.disabled), errorCard: Boolean(errorCard) } }'

const INSTALL_LISTENERS_EXPR =
  '() => { window.__everythingVerifyErrors = []; ' +
  "window.addEventListener('error', event => { " +
  "window.__everythingVerifyErrors.push(String(event.message || event.error || 'error')) }); " +
  "window.addEventListener('unhandledrejection', event => { " +
  "window.__everythingVerifyErrors.push(String(event.reason && event.reason.message || event.reason || 'unhandledrejection')) }); " +
  'return true }'

const COLLECT_EXCEPTIONS_EXPR = '() => window.__everythingVerifyErrors || []'

// 通过真机页面内的 Tauri IPC 拿到侧车 endpoint，再走真实 WebSocket 读取
// setup.get / health，证明 desktop 侧车按租约实例名隔离，绝未命中宿主机服务。
const BACKEND_ISOLATION_EXPR = [
  'async () => {',
  'const invoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;',
  "if (typeof invoke !== 'function') return { ok: false, error: 'missing __TAURI_INTERNALS__.invoke' };",
  "const endpoint = await invoke('backend_endpoint');",
  "if (!endpoint || !endpoint.url || !endpoint.token) return { ok: false, error: 'invalid backend endpoint' };",
  'const wsUrl = new URL(endpoint.url);',
  "wsUrl.searchParams.set('token', endpoint.token);",
  'const ws = new WebSocket(wsUrl.toString());',
  "await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', () => reject(new Error('backend websocket failed')), { once: true }) });",
  'const request = method => new Promise((resolve, reject) => {',
  "const id = 'verify-desktop-' + method + '-' + Math.random().toString(16).slice(2);",
  "const timer = setTimeout(() => reject(new Error('backend rpc timeout')), 10000);",
  'const onMessage = event => { let frame = null; try { frame = JSON.parse(String(event.data)) } catch { return } if (!frame || frame.id !== id) return; clearTimeout(timer); ws.removeEventListener(\'message\', onMessage); if (frame.ok) resolve(frame.result); else reject(new Error(frame.error && frame.error.message || \'backend rpc failed\')) };',
  "ws.addEventListener('message', onMessage);",
  "ws.send(JSON.stringify({ id: id, type: 'request', method: method, params: {} }));",
  '});',
  'try {',
  "const setup = await request('everything.setup.get');",
  "const health = await request('everything.health');",
  'return { ok: true, instanceName: String(setup && setup.state && setup.state.instanceName || \'\'), dataDir: String(health && health.dataDir || \'\') };',
  '} finally { ws.close() }',
  '}',
].join(' ')

const HIDDEN_WINDOW_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$tempApp = [System.IO.Path]::GetFullPath($env:VERIFY_TEMP_APP)',
  "$targetExe = Join-Path $tempApp 'everything.exe'",
  "Add-Type -TypeDefinition @'",
  'using System;',
  'using System.Collections.Generic;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  '',
  'public sealed class EverythingWindowInfo',
  '{',
  '    public uint ProcessId { get; set; }',
  '    public string ClassName { get; set; } = "";',
  '    public bool Visible { get; set; }',
  '}',
  '',
  'public static class EverythingWindowProbe',
  '{',
  '    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
  '    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);',
  '    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hWnd);',
  '    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hWnd, StringBuilder buffer, int maxCount);',
  '    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
  '',
  '    public static EverythingWindowInfo[] Find(uint[] processIds)',
  '    {',
  '        var targets = new HashSet<uint>(processIds);',
  '        var found = new List<EverythingWindowInfo>();',
  '        EnumWindows((hWnd, lParam) =>',
  '        {',
  '            uint pid;',
  '            GetWindowThreadProcessId(hWnd, out pid);',
  '            if (targets.Contains(pid))',
  '            {',
  '                var buffer = new StringBuilder(256);',
  '                GetClassName(hWnd, buffer, buffer.Capacity);',
  '                found.Add(new EverythingWindowInfo { ProcessId = pid, ClassName = buffer.ToString(), Visible = IsWindowVisible(hWnd) });',
  '            }',
  '            return true;',
  '        }, IntPtr.Zero);',
  '        return found.ToArray();',
  '    }',
  '',
  '    public static string ClassOf(IntPtr hWnd)',
  '    {',
  '        var buffer = new StringBuilder(256);',
  '        GetClassName(hWnd, buffer, buffer.Capacity);',
  '        return buffer.ToString();',
  '    }',
  '}',
  "'@",
  '$procs = @(Get-CimInstance Win32_Process -Filter "Name = \'everything.exe\'" | Where-Object { $_.ExecutablePath -and ([System.IO.Path]::GetFullPath($_.ExecutablePath) -ieq $targetExe) })',
  '$pids = @($procs | ForEach-Object { [uint32]$_.ProcessId })',
  '$windows = @()',
  'if ($pids.Count -gt 0) { $windows = @([EverythingWindowProbe]::Find($pids) | ForEach-Object { [pscustomobject]@{ processId = [int]$_.ProcessId; className = $_.ClassName; visible = $_.Visible } }) }',
  "$infrastructure = @('Tao Thread Event Target', 'IME', 'MSCTFIME UI')",
  '$visibleApp = @($windows | Where-Object { $_.visible -and ($infrastructure -notcontains $_.className) })',
  "$tauriVisible = @($windows | Where-Object { $_.visible -and $_.className -eq 'Tauri Window' }).Count -gt 0",
  '$mainWindows = @()',
  'foreach ($proc in $procs) {',
  '  $process = Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue',
  '  $handle = if ($process) { [int64]$process.MainWindowHandle } else { [int64]0 }',
  "  $className = ''",
  '  if ($handle -ne 0) { $className = [EverythingWindowProbe]::ClassOf([IntPtr]$handle) }',
  '  $mainWindows += [pscustomobject]@{ processId = [int]$proc.ProcessId; handle = $handle; className = $className }',
  '}',
  '[pscustomobject]@{',
  '  processes = @($procs | ForEach-Object { [pscustomobject]@{ processId = [int]$_.ProcessId; executablePath = $_.ExecutablePath } })',
  '  windows = $windows',
  '  visibleAppWindowCount = $visibleApp.Count',
  '  tauriWindowVisible = $tauriVisible',
  '  mainWindows = $mainWindows',
  '} | ConvertTo-Json -Depth 6 -Compress',
].join('\n')

const RESIDUAL_PROCESS_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$tempApp = [System.IO.Path]::GetFullPath($env:VERIFY_TEMP_APP)',
  '$dataDir = [System.IO.Path]::GetFullPath($env:VERIFY_DATA_DIR)',
  '$hits = @(Get-CimInstance Win32_Process | Where-Object {',
  '  if ($_.ExecutablePath) {',
  '    $exe = [System.IO.Path]::GetFullPath($_.ExecutablePath)',
  '    if ($exe.StartsWith($tempApp, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }',
  '  }',
  '  if ($_.CommandLine -and $_.CommandLine.IndexOf($dataDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }',
  '  return $false',
  '})',
  '$out = @($hits | Select-Object ProcessId, Name, ExecutablePath, CommandLine)',
  'if ($out.Count -gt 0) {',
  '  $out | ConvertTo-Json -Compress -Depth 3',
  '  exit 1',
  '}',
  "Write-Output '[]'",
].join('\n')

const WEBVIEW2_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$webview2Dir = [System.IO.Path]::GetFullPath($env:VERIFY_WEBVIEW2_DIR)',
  '$poisonDir = [System.IO.Path]::GetFullPath($env:VERIFY_POISON_WEBVIEW2_DIR)',
  '$all = @(Get-CimInstance Win32_Process -Filter "Name = \'msedgewebview2.exe\'")',
  '$matches = @($all | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($webview2Dir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 })',
  '$poisonMatches = @($all | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($poisonDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 })',
  '[pscustomobject]@{',
  '  count = $matches.Count',
  '  commandLines = @($matches | ForEach-Object { $_.CommandLine } | Select-Object -First 5)',
  '  poisonCount = $poisonMatches.Count',
  '  poisonCommandLines = @($poisonMatches | ForEach-Object { $_.CommandLine } | Select-Object -First 5)',
  '} | ConvertTo-Json -Depth 4 -Compress',
].join('\n')

class ToolError extends Error {}

function log(message) {
  process.stdout.write(`[verify-desktop-silent] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function assertCheck(condition, message) {
  if (!condition) throw new ToolError(message)
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function requiredEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new ToolError(`缺少必需环境变量 ${name}`)
  return value
}

function parsePort(raw, name) {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ToolError(`${name} 必须是 1..65535 的整数：${raw}`)
  }
  return port
}

function outputText(result) {
  return `${result.stdout || ''}${result.stderr || ''}`.trim()
}

function quoteCmdArgument(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (raw.includes('"') || raw.includes('%')) {
    throw new ToolError(`命令参数包含不支持的字符：${raw}`)
  }
  if (!/[\s&|<>^()]/.test(raw)) return raw
  return `"${raw}"`
}

function runCliCommand(command, args, options = {}) {
  const cwd = options.cwd || REPO_ROOT
  const timeout = options.timeoutMs || 180_000
  const common = {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  }
  if (process.platform === 'win32') {
    const line = [command, ...args].map(quoteCmdArgument).join(' ')
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
      ...common,
      windowsVerbatimArguments: true,
    })
  }
  return spawnSync(command, args, common)
}

function runCommandOrThrow(label, command, args, options = {}) {
  const result = runCliCommand(command, args, options)
  if (result.error) throw new ToolError(`「${label}」无法执行：${errorText(result.error)}`)
  if (result.status !== 0) {
    throw new ToolError(`「${label}」失败（exit=${result.status}）：\n${outputText(result)}`)
  }
  return result
}

function runPowerShell(label, script, extraEnv, timeoutMs = 60_000) {
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) throw new ToolError(`「${label}」无法执行：${errorText(result.error)}`)
  if (result.status !== 0) throw new ToolError(`「${label}」失败（exit=${result.status}）：\n${outputText(result)}`)
  return String(result.stdout || '').trim()
}

function sanitizeSessionName(leaseId) {
  const sanitized = leaseId.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80)
  return `desktop-silent-${sanitized || 'lease'}`
}

function hexSessionId(leaseId) {
  return crypto.createHash('sha256').update(`everything-${leaseId}`).digest('hex').slice(0, 16)
}

async function waitForCondition(label, probe, timeoutMs = UI_READY_TIMEOUT_MS, intervalMs = POLL_INTERVAL_MS) {
  const deadline = Date.now() + timeoutMs
  let lastState = null
  let lastError = null
  while (Date.now() < deadline) {
    try {
      lastState = await probe()
      if (lastState?.ok) return lastState
    } catch (error) {
      lastError = error
    }
    await delay(intervalMs)
  }
  const detail = lastError
    ? `最后错误：${errorText(lastError)}`
    : `最后状态：${JSON.stringify(lastState)}`
  throw new ToolError(`等待「${label}」超时（${timeoutMs}ms）；${detail}`)
}

function canConnect(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const finish = connected => {
      socket.destroy()
      resolve(connected)
    }
    socket.setTimeout(1000)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

// ---------------------------------------------------------------------------
// CDP 目标发现
// ---------------------------------------------------------------------------

async function fetchJson(url) {
  const response = await fetch(url, { cache: 'no-store' })
  if (!response.ok) throw new ToolError(`GET ${url} 返回 HTTP ${response.status}`)
  return response.json()
}

function isAppTarget(target) {
  const url = String(target?.url || '')
  return url.startsWith('http://tauri.localhost') || url.startsWith('http://127.0.0.1')
}

async function discoverCdpTargets(cdpPort) {
  return waitForCondition(`CDP 应用页面目标（127.0.0.1:${cdpPort}）`, async () => {
    const version = await fetchJson(`http://127.0.0.1:${cdpPort}/json/version`)
    const targets = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`)
    const appTargets = Array.isArray(targets) ? targets.filter(isAppTarget) : []
    return { ok: appTargets.length > 0, version, targets, appTargets }
  }, 30_000)
}

// ---------------------------------------------------------------------------
// Win32 静默窗口与进程隔离核验
// ---------------------------------------------------------------------------

function queryHiddenWindows(runDir) {
  const stdout = runPowerShell('Win32 静默窗口核验', HIDDEN_WINDOW_SCRIPT, { VERIFY_TEMP_APP: runDir })
  return JSON.parse(stdout)
}

async function verifyHiddenWindows(runDir) {
  const result = await waitForCondition('everything.exe 静默隐藏窗口', async () => {
    const payload = queryHiddenWindows(runDir)
    const processes = Array.isArray(payload?.processes) ? payload.processes : []
    return { ok: processes.length > 0, payload }
  }, 30_000)
  const payload = result.payload
  const infrastructure = new Set(['Tao Thread Event Target', 'IME', 'MSCTFIME UI'])
  assertCheck(payload.visibleAppWindowCount === 0, `可见应用窗口 = ${payload.visibleAppWindowCount}，期望 0：${JSON.stringify(payload.windows)}`)
  assertCheck(payload.tauriWindowVisible === false, 'Tauri Window 处于可见状态')
  for (const entry of payload.mainWindows || []) {
    if (entry.handle === 0) continue
    assertCheck(
      infrastructure.has(entry.className),
      `MainWindowHandle 指向非基础设施窗口：${JSON.stringify(entry)}`
    )
  }
  return payload
}

async function verifyWebView2Processes(dataDir, tempDir) {
  const expectedWebView2Dir = path.join(dataDir, 'webview2')
  const poisonWebView2Dir = path.join(tempDir, 'poison-webview2-env')
  const result = await waitForCondition('WebView2 进程命令行隔离', async () => {
    const stdout = runPowerShell('WebView2 进程核验', WEBVIEW2_SCRIPT, {
      VERIFY_WEBVIEW2_DIR: expectedWebView2Dir,
      VERIFY_POISON_WEBVIEW2_DIR: poisonWebView2Dir,
    })
    const payload = JSON.parse(stdout)
    return { ok: Number(payload?.count || 0) > 0, payload }
  }, 30_000)
  assertCheck(result.payload.count > 0, `未找到指向租约 ${expectedWebView2Dir} 的 msedgewebview2.exe`)
  assertCheck(
    Number(result.payload.poisonCount || 0) === 0,
    `msedgewebview2.exe 命中了被污染的 WEBVIEW2_USER_DATA_FOLDER（${poisonWebView2Dir}）：${JSON.stringify(result.payload.poisonCommandLines)}`
  )
  const poisonDirExists = fs.existsSync(poisonWebView2Dir)
  assertCheck(!poisonDirExists, `被污染的 WEBVIEW2_USER_DATA_FOLDER 目录不应被创建：${poisonWebView2Dir}`)
  assertCheck(fs.existsSync(expectedWebView2Dir), `期望的 WebView2 数据目录不存在：${expectedWebView2Dir}`)
  return {
    ...result.payload,
    expectedDir: expectedWebView2Dir,
    poisonDir: poisonWebView2Dir,
    poisonDirExists,
  }
}

function queryResidualProcesses(runDir, dataDir) {
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', RESIDUAL_PROCESS_SCRIPT], {
    cwd: REPO_ROOT,
    env: { ...process.env, VERIFY_TEMP_APP: runDir, VERIFY_DATA_DIR: dataDir },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error) throw new ToolError(`残留进程查询无法执行：${errorText(result.error)}`)
  const text = String(result.stdout || '').trim()
  let matches = []
  try {
    matches = JSON.parse(text || '[]')
  } catch {
    throw new ToolError(`残留进程查询输出不是 JSON（exit=${result.status}）：${outputText(result)}`)
  }
  return { matches: Array.isArray(matches) ? matches : [], status: result.status }
}

// ---------------------------------------------------------------------------
// 真机 CDP 适配：playwright-cli 优先，chrome-devtools 回退
// ---------------------------------------------------------------------------

function runPlaywright(session, args, cwd, timeoutMs = 120_000) {
  return runCliCommand('playwright-cli', [`-s=${session}`, ...args], { cwd, timeoutMs })
}

function playwrightEval(session, expression, cwd) {
  const result = runPlaywright(session, ['eval', expression, '--json'], cwd)
  if (result.error) throw new ToolError(`playwright eval 无法执行：${errorText(result.error)}`)
  if (result.status !== 0) {
    throw new ToolError(`playwright eval 失败（exit=${result.status}）：\n${outputText(result)}`)
  }
  let payload = null
  try {
    payload = JSON.parse(result.stdout)
  } catch {
    throw new ToolError(`playwright eval 输出不是 JSON：${String(result.stdout).trim()}`)
  }
  if (payload?.isError) throw new ToolError(`页面脚本执行失败：${payload.error || '未知错误'}`)
  if (!Object.hasOwn(payload || {}, 'result')) return undefined
  const raw = payload.result
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function playwrightConsoleErrorCount(session, cwd) {
  const result = runPlaywright(session, ['console', 'error', '--json'], cwd)
  if (result.error) throw new ToolError(`playwright console 无法执行：${errorText(result.error)}`)
  if (result.status !== 0) {
    throw new ToolError(`playwright console 失败（exit=${result.status}）：\n${outputText(result)}`)
  }
  const payload = JSON.parse(result.stdout)
  const match = String(payload?.result || '').match(/Errors:\s*(\d+)/)
  if (!match) throw new ToolError(`无法解析 console error 统计：${String(payload?.result || '').trim()}`)
  return Number(match[1])
}

class PlaywrightCdpSession {
  constructor(leaseId, cdpUrl, evidenceDir) {
    this.session = sanitizeSessionName(leaseId)
    this.cdpUrl = cdpUrl
    this.evidenceDir = evidenceDir
    this.attached = false
  }

  start() {
    const result = runPlaywright(this.session, ['attach', '--cdp', this.cdpUrl], this.evidenceDir, 120_000)
    if (result.error || result.status !== 0) {
      log(`playwright-cli attach 失败，回退 chrome-devtools：${outputText(result).split(/\r?\n/)[0] || 'unknown'}`)
      return false
    }
    this.attached = true
    return true
  }

  evaluate(expression) {
    return playwrightEval(this.session, expression, this.evidenceDir)
  }

  consoleErrorCount() {
    return playwrightConsoleErrorCount(this.session, this.evidenceDir)
  }

  screenshot(filePath) {
    runCommandOrThrow(
      'playwright screenshot',
      'playwright-cli',
      [`-s=${this.session}`, 'screenshot', '--filename', filePath],
      { cwd: this.evidenceDir }
    )
  }

  close() {
    if (!this.attached) return
    const result = runPlaywright(this.session, ['detach'], this.evidenceDir, 30_000)
    if (result.status !== 0) log(`playwright-cli detach 未成功：${outputText(result)}`)
  }
}

class ChromeDevToolsCdpSession {
  constructor(leaseId, cdpUrl, evidenceDir) {
    this.sessionId = hexSessionId(leaseId)
    this.cdpUrl = cdpUrl
    this.evidenceDir = evidenceDir
    this.pageId = null
    this.evalSeq = 0
    this.started = false
  }

  async start() {
    runCommandOrThrow(
      'chrome-devtools start',
      'chrome-devtools',
      ['start', '--sessionId', this.sessionId, '--browserUrl', this.cdpUrl],
      { cwd: this.evidenceDir, timeoutMs: 120_000 }
    )
    this.started = true
    this.pageId = await this.findPageId()
    return true
  }

  async findPageId() {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      const result = runCommandOrThrow(
        'chrome-devtools list_pages',
        'chrome-devtools',
        ['list_pages', '--sessionId', this.sessionId, '--output-format', 'json'],
        { cwd: this.evidenceDir }
      )
      let payload = null
      try {
        payload = JSON.parse(result.stdout)
      } catch {
        payload = null
      }
      const pages = Array.isArray(payload?.pages) ? payload.pages : []
      const target = pages.find(isAppTarget)
      if (target && Number.isInteger(target.id)) return target.id
      await delay(POLL_INTERVAL_MS)
    }
    throw new ToolError('chrome-devtools 未发现应用页面目标')
  }

  evaluate(expression) {
    this.evalSeq += 1
    const outputPath = path.join(this.evidenceDir, `.chrome-devtools-eval-${this.evalSeq}.json`)
    try {
      runCommandOrThrow(
        'chrome-devtools evaluate_script',
        'chrome-devtools',
        [
          'evaluate_script',
          expression,
          '--pageId',
          String(this.pageId),
          '--filePath',
          outputPath,
          '--output-format',
          'json',
          '--sessionId',
          this.sessionId,
        ],
        { cwd: this.evidenceDir, timeoutMs: 120_000 }
      )
      const raw = fs.readFileSync(outputPath, 'utf8').trim()
      try {
        return JSON.parse(raw)
      } catch {
        return raw
      }
    } finally {
      fs.rmSync(outputPath, { force: true })
    }
  }

  consoleErrorCount() {
    const result = runCommandOrThrow(
      'chrome-devtools list_console_messages',
      'chrome-devtools',
      [
        'list_console_messages',
        String(this.pageId),
        '--types',
        'error',
        '--output-format',
        'json',
        '--sessionId',
        this.sessionId,
      ],
      { cwd: this.evidenceDir }
    )
    let payload = null
    try {
      payload = JSON.parse(result.stdout)
    } catch {
      throw new ToolError(`chrome-devtools console 输出不是 JSON：${String(result.stdout).trim()}`)
    }
    const messages = Array.isArray(payload?.consoleMessages) ? payload.consoleMessages : []
    return messages.reduce((total, message) => total + Math.max(1, Number(message?.count) || 1), 0)
  }

  screenshot(filePath) {
    runCommandOrThrow(
      'chrome-devtools take_screenshot',
      'chrome-devtools',
      [
        'take_screenshot',
        String(this.pageId),
        '--filePath',
        filePath,
        '--format',
        'png',
        '--output-format',
        'json',
        '--sessionId',
        this.sessionId,
      ],
      { cwd: this.evidenceDir, timeoutMs: 120_000 }
    )
  }

  close() {
    if (!this.started) return
    const result = runCliCommand(
      'chrome-devtools',
      ['stop', '--sessionId', this.sessionId],
      { cwd: this.evidenceDir, timeoutMs: 60_000 }
    )
    if (result.status !== 0) log(`chrome-devtools stop 未成功：${outputText(result)}`)
  }
}

async function openCdpSession(leaseId, cdpPort, evidenceDir) {
  const cdpUrl = `http://127.0.0.1:${cdpPort}`
  const playwright = new PlaywrightCdpSession(leaseId, cdpUrl, evidenceDir)
  if (playwright.start()) return { adapter: 'playwright-cli', session: playwright }
  const chromeDevTools = new ChromeDevToolsCdpSession(leaseId, cdpUrl, evidenceDir)
  await chromeDevTools.start()
  return { adapter: 'chrome-devtools', session: chromeDevTools }
}

// ---------------------------------------------------------------------------
// 内层验收
// ---------------------------------------------------------------------------

function pathWithin(target, base) {
  const normalizedTarget = path.resolve(String(target || '')).toLowerCase()
  const normalizedBase = path.resolve(String(base || '')).toLowerCase()
  return normalizedTarget === normalizedBase || normalizedTarget.startsWith(`${normalizedBase}${path.sep}`)
}

async function verifyRuntime(session, evidenceDir, dataDir, instance) {
  const tauriRuntime = await session.evaluate(TAURI_RUNTIME_EXPR)
  assertCheck(tauriRuntime === true, `window.__TAURI_INTERNALS__ 类型断言失败：${String(tauriRuntime)}`)

  await session.evaluate(INSTALL_LISTENERS_EXPR)
  await waitForCondition('真机主界面就绪', async () => {
    const state = await session.evaluate(UI_STATE_EXPR)
    return state
  }, UI_READY_TIMEOUT_MS, 750)

  const isolation = await session.evaluate(BACKEND_ISOLATION_EXPR)
  assertCheck(isolation?.ok === true, `无法读取侧车隔离状态：${JSON.stringify(isolation)}`)
  const instanceName = String(isolation.instanceName || '')
  assertCheck(instanceName.includes(instance), `侧车实例名未包含租约实例：${instanceName}`)
  assertCheck(
    ISOLATED_INSTANCE_NAME_PATTERN.test(instanceName),
    `侧车实例名未派生 dev / release 渠道隔离前缀：${instanceName}`
  )
  assertCheck(
    instanceName !== 'fast-window-everything-release' && instanceName !== 'fast-window-everything-dev',
    `侧车实例名命中了宿主机默认实例：${instanceName}`
  )
  assertCheck(pathWithin(isolation.dataDir, dataDir), `侧车 dataDir 不在租约目录内：${isolation.dataDir}`)

  const consoleErrors = session.consoleErrorCount()
  assertCheck(consoleErrors === 0, `console error = ${consoleErrors}，期望 0`)
  const exceptions = await session.evaluate(COLLECT_EXCEPTIONS_EXPR)
  assertCheck(
    Array.isArray(exceptions) && exceptions.length === 0,
    `页面未捕获异常：${JSON.stringify(exceptions)}`
  )

  const screenshotPath = path.join(evidenceDir, SCREENSHOT_FILE)
  session.screenshot(screenshotPath)
  assertCheck(fs.existsSync(screenshotPath), `缺少截图：${screenshotPath}`)
  const screenshotBytes = fs.statSync(screenshotPath).size
  assertCheck(screenshotBytes > 1024, `截图不足 1KB：${screenshotBytes} bytes`)

  return {
    tauriRuntime,
    consoleErrors,
    exceptions,
    screenshotBytes,
    instanceName,
    backendDataDir: isolation.dataDir,
  }
}

async function runInner() {
  const cdpPort = parsePort(requiredEnv('EUCLI_INST_PORT_CDP'), 'EUCLI_INST_PORT_CDP')
  const tempDir = requiredEnv('EUCLI_INST_TEMP_DIR')
  const dataDir = requiredEnv('EUCLI_INST_DATA_DIR')
  const evidenceDir = requiredEnv('EUCLI_INST_EVIDENCE_DIR')
  const leaseId = requiredEnv('EUCLI_INST_LEASE_ID')
  const instance = requiredEnv('EUCLI_INST_INSTANCE')
  fs.mkdirSync(evidenceDir, { recursive: true })
  const runDir = path.join(tempDir, 'app')

  const reportPath = path.join(evidenceDir, REPORT_FILE)
  const checks = []
  const record = (name, detail = '') => {
    checks.push(detail ? `${name}: ${detail}` : name)
    log(`PASS ${name}${detail ? `（${detail}）` : ''}`)
  }

  let cdpSession = null
  try {
    const cdp = await discoverCdpTargets(cdpPort)
    record('CDP 目标发现', `targets=${cdp.appTargets.length} version=${String(cdp.version?.Browser || '')}`)

    const windowReport = await verifyHiddenWindows(runDir)
    record('Win32 静默隐藏窗口', `visible=${windowReport.visibleAppWindowCount} tauriVisible=${windowReport.tauriWindowVisible}`)

    const webview2 = await verifyWebView2Processes(dataDir, tempDir)
    record('WebView2 命令行隔离', `count=${webview2.count} poisonCount=${webview2.poisonCount} poisonDirExists=${webview2.poisonDirExists}`)

    const opened = await openCdpSession(leaseId, cdpPort, evidenceDir)
    cdpSession = opened.session
    record('CDP 接入', opened.adapter)
    const runtime = await verifyRuntime(cdpSession, evidenceDir, dataDir, instance)
    record('真机运行时断言', `tauri=${runtime.tauriRuntime} console=${runtime.consoleErrors} exceptions=${runtime.exceptions.length}`)
    record('侧车实例隔离', runtime.instanceName)
    record('截图留证', `${SCREENSHOT_FILE} (${runtime.screenshotBytes} bytes)`)

    const report = {
      ok: true,
      tool: 'verify-desktop-silent',
      adapter: opened.adapter,
      lease: { leaseId, instance, tempDir, dataDir, evidenceDir },
      cdp: { port: cdpPort, version: cdp.version, appTargets: cdp.appTargets.map(target => target.url) },
      window: windowReport,
      webview2,
      runtime: {
        tauriInternals: runtime.tauriRuntime,
        consoleErrors: runtime.consoleErrors,
        exceptions: runtime.exceptions,
        instanceName: runtime.instanceName,
        backendDataDir: runtime.backendDataDir,
      },
      checks,
      screenshot: SCREENSHOT_FILE,
      screenshotBytes: runtime.screenshotBytes,
      finishedAt: new Date().toISOString(),
    }
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    log(`${INNER_MARKER} report=${reportPath}`)
  } catch (error) {
    const report = {
      ok: false,
      tool: 'verify-desktop-silent',
      lease: { leaseId, instance, tempDir, dataDir, evidenceDir },
      cdp: { port: cdpPort },
      checks,
      error: errorText(error),
      finishedAt: new Date().toISOString(),
    }
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    throw error
  } finally {
    if (cdpSession) cdpSession.close()
  }
}

// ---------------------------------------------------------------------------
// 外层编排
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { inner: false, appDir: '', buildIfMissing: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--build-if-missing') {
      options.buildIfMissing = true
      continue
    }
    if (arg === '--app-dir') {
      const value = argv[++index]
      if (!value) throw new ToolError('--app-dir 缺少取值')
      options.appDir = value
      continue
    }
    throw new ToolError(`未知参数：${arg}\n用法：node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs [--app-dir <dir>] [--build-if-missing] [--inner]`)
  }
  if (options.inner && (options.appDir || options.buildIfMissing)) {
    throw new ToolError('--app-dir / --build-if-missing 只能用于外层模式')
  }
  return options
}

// 应用包必须同时含入口 exe、侧车 exe 与 vendor/everything 目录。
function hasAppPackage(dir) {
  if (!fs.existsSync(dir)) return false
  for (const name of ['everything.exe', 'everything-backend.exe']) {
    if (!fs.existsSync(path.join(dir, name))) return false
  }
  return fs.existsSync(path.join(dir, 'vendor', 'everything'))
}

function resolveAppDir(options) {
  if (options.appDir) {
    const explicit = path.resolve(options.appDir)
    assertCheck(hasAppPackage(explicit), `--app-dir 不是完整应用包（需 everything.exe / everything-backend.exe / vendor/everything）：${explicit}`)
    return explicit
  }
  const findCandidate = () =>
    APP_PACKAGE_CANDIDATES.map(rel => path.join(REPO_ROOT, rel)).find(candidate => hasAppPackage(candidate))
  const existing = findCandidate()
  if (existing) return existing
  assertCheck(options.buildIfMissing, `未找到应用包（${APP_PACKAGE_CANDIDATES.join('、')}），可加 --build-if-missing 构建`)
  log('未找到应用包，执行 pnpm run build:app:dev 构建含多实例隔离修复的开发包')
  const build = spawnSync('cmd.exe', ['/d', '/s', '/c', 'pnpm run build:app:dev'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
    timeout: 30 * 60 * 1000,
  })
  if (build.error) throw new ToolError(`pnpm run build:app:dev 无法执行：${errorText(build.error)}`)
  if (build.status !== 0) throw new ToolError(`pnpm run build:app:dev 失败（exit=${build.status}）`)
  const built = findCandidate()
  assertCheck(Boolean(built), `构建完成仍未找到应用包（${APP_PACKAGE_CANDIDATES.join('、')}）`)
  return built
}

async function waitForNoResidualProcesses(runDir, dataDir) {
  return waitForCondition('残留进程清零', async () => {
    const result = queryResidualProcesses(runDir, dataDir)
    return { ok: result.matches.length === 0, matches: result.matches, status: result.status }
  }, 30_000, 1000)
}

async function waitForCdpClosed(cdpPort) {
  return waitForCondition(`CDP 端口 ${cdpPort} 关闭`, async () => ({ ok: !(await canConnect(cdpPort)) }), 15_000, 500)
}

async function runOuter(options) {
  const appDir = resolveAppDir(options)
  log(`应用包：${appDir}`)

  const args = [
    'run',
    '--repo',
    REPO_ROOT,
    '--manifest',
    MANIFEST,
    '--var',
    `app_dir=${appDir}`,
    '--',
    'node',
    SCRIPT_PATH,
    '--inner',
  ]
  log(`eucli-inst run ${args.join(' ')}`)
  const result = spawnSync('eucli-inst', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20 * 60 * 1000,
    maxBuffer: 32 * 1024 * 1024,
  })
  const output = `${result.stdout || ''}${result.stderr || ''}`
  process.stdout.write(output)
  if (result.error) throw new ToolError(`eucli-inst run 无法执行：${errorText(result.error)}`)
  if (result.status !== 0) throw new ToolError(`eucli-inst run 失败（exit=${result.status}）`)

  assertCheck(output.includes('protect: clean'), 'eucli-inst 输出缺少 protect: clean')
  assertCheck(output.includes(INNER_MARKER), 'eucli-inst 输出缺少内层 PASS 标记')

  const leaseMatch = output.match(/run finished: lease\s+(\S+)/)
  assertCheck(Boolean(leaseMatch), '无法从 eucli-inst 输出解析租约 ID')
  const evidenceMatch = output.match(/^\s*evidence:\s*(.+)$/m)
  assertCheck(Boolean(evidenceMatch), '无法从 eucli-inst 输出解析 evidence 目录')
  const leaseId = leaseMatch[1]
  const evidenceDir = evidenceMatch[1].trim()

  const leaseResult = runCommandOrThrow('eucli-inst ls --json', 'eucli-inst', ['ls', '--json'])
  const leasePayload = JSON.parse(leaseResult.stdout)
  assertCheck(leasePayload?.ok === true, 'eucli-inst ls --json 返回非 ok')
  const leases = Array.isArray(leasePayload.data) ? leasePayload.data : []
  assertCheck(!leases.some(lease => lease?.leaseId === leaseId), `租约 ${leaseId} 未彻底回收`)

  const reportPath = path.join(evidenceDir, REPORT_FILE)
  assertCheck(fs.existsSync(reportPath), `缺少报告：${reportPath}`)
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  assertCheck(report?.ok === true, `报告 ok 不为 true：${reportPath}`)
  const runDir = path.join(String(report?.lease?.tempDir || ''), 'app')
  const dataDir = String(report?.lease?.dataDir || '')
  const cdpPort = Number(report?.cdp?.port)
  assertCheck(runDir.length > 4 && dataDir.length > 0, '报告缺少租约目录信息')
  assertCheck(Number.isInteger(cdpPort) && cdpPort > 0, `报告缺少 CDP 端口：${report?.cdp?.port}`)
  assertCheck(report?.window?.visibleAppWindowCount === 0, '报告显示存在可见应用窗口')
  assertCheck(report?.window?.tauriWindowVisible === false, '报告显示 Tauri Window 可见')
  assertCheck(Number(report?.webview2?.count || 0) > 0, '报告缺少指向租约 webview2 目录的 msedgewebview2.exe')
  assertCheck(Number(report?.webview2?.poisonCount || 0) === 0, '报告显示 msedgewebview2.exe 命中了污染的 WEBVIEW2_USER_DATA_FOLDER')
  assertCheck(report?.webview2?.poisonDirExists === false, '报告显示 poison-webview2-env 目录被创建')
  assertCheck(report?.runtime?.tauriInternals === true, '报告缺少 __TAURI_INTERNALS__ 断言')
  assertCheck(report?.runtime?.consoleErrors === 0, '报告 console error 不为 0')
  assertCheck(Array.isArray(report?.runtime?.exceptions) && report.runtime.exceptions.length === 0, '报告存在未捕获异常')
  assertCheck(
    String(report?.runtime?.instanceName || '').includes(String(report?.lease?.instance || '')),
    '报告侧车实例名未包含租约实例'
  )
  assertCheck(pathWithin(report?.runtime?.backendDataDir, dataDir), '报告侧车 dataDir 不在租约目录内')

  const screenshotPath = path.join(evidenceDir, SCREENSHOT_FILE)
  assertCheck(fs.existsSync(screenshotPath), `缺少截图：${screenshotPath}`)
  assertCheck(fs.statSync(screenshotPath).size > 1024, `截图不足 1KB：${screenshotPath}`)

  const residual = await waitForNoResidualProcesses(runDir, dataDir)
  assertCheck(residual.matches.length === 0, `存在残留进程：${JSON.stringify(residual.matches)}`)
  await waitForCdpClosed(cdpPort)

  log(`租约 ${leaseId} 已回收；adapter=${report.adapter}；evidence=${evidenceDir}`)
  log(`静默窗口 0 可见；进程树 0 残留；CDP ${cdpPort} 已关闭`)
  log(`${OUTER_RESULT_MARKER} lease=${leaseId}`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.inner) await runInner()
  else await runOuter(options)
}

main().catch(error => {
  process.stderr.write(`[verify-desktop-silent] 错误：${errorText(error)}\n`)
  process.exitCode = 1
})
