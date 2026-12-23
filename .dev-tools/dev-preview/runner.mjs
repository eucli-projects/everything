import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import {
  attachPageTarget,
  canonicalPath,
  evaluate,
  fetchJson,
  listPageTargets,
  reserveLoopbackPort,
  terminateProcessTree,
  waitForCondition,
  waitForPortClosed,
} from '../common/localinst/index.mjs'
import { DEFAULT_SCHEMA_SUBDIR, withSchemaGuard } from './schema-guard.mjs'

const APP_NAME = 'everything'
const TESTDATA_CHANNEL = 'dev'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..')
const IS_WINDOWS = process.platform === 'win32'

const APP_EXE_NAME = 'everything.exe'
const BACKEND_EXE_NAME = 'everything-backend.exe'
const DEFAULT_DEV_PACKAGE_REL = path.join('dist-app', 'v5-windows-dev', 'package')
const TESTDATA_CLI_REL = path.join('.dev-tools', 'eucli-testdata', 'cli.mjs')
const TESTDATA_MANIFEST_FILE = '.testdata-manifest.json'
const APP_PAGE_URL_PREFIXES = ['http://tauri.localhost', 'http://127.0.0.1']

const HOST_ENV_BLOCKLIST = new Set([
  'WEBVIEW2_USER_DATA_FOLDER',
  'WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS',
  'EVERYTHING_INSTANCE',
  'EVERYTHING_DATA_DIR',
  'EVERYTHING_BACKEND_PORT',
  'EVERYTHING_CDP_PORT',
  'FW_EVERYTHING_INSTANCE',
  'FW_EVERYTHING_CHANNEL',
  'FW_APP_DATA_DIR',
  'FW_APP_PORT',
  'FW_APP_SESSION_TOKEN',
  'FW_APP_PACKAGE_DIR',
])

const PROBE_READINESS_EXPR = `(async () => {
  const tauriInternals = typeof window.__TAURI_INTERNALS__
  const app = Boolean(document.querySelector('.everything-app'))
  const topbar = Boolean(document.querySelector('.everything-topbar'))
  const errorNode = document.querySelector('.everything-error-card')
  const errorText = errorNode ? String(errorNode.textContent || '').trim() : ''
  if (tauriInternals !== 'object' || !app || !topbar || errorText) {
    return { tauriInternals, app, topbar, errorText, backendReady: false }
  }
  const invoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke
  if (typeof invoke !== 'function') {
    return { tauriInternals, app, topbar, errorText: 'missing __TAURI_INTERNALS__.invoke', backendReady: false }
  }
  try {
    const endpoint = await invoke('backend_endpoint')
    const backendReady = Boolean(
      endpoint &&
      typeof endpoint.url === 'string' &&
      endpoint.url.startsWith('ws://127.0.0.1:') &&
      typeof endpoint.token === 'string' &&
      endpoint.token.length > 0,
    )
    return { tauriInternals, app, topbar, errorText: '', backendReady }
  } catch (err) {
    return { tauriInternals, app, topbar, errorText: '', backendReady: false, backendError: String(err && err.message || err) }
  }
})()`

function logStderr(message) {
  process.stderr.write(`[dev-preview] ${message}\n`)
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function hasAppPackage(dir, exeName = APP_EXE_NAME) {
  return (
    fs.existsSync(dir) &&
    fs.statSync(dir).isDirectory() &&
    fs.existsSync(path.join(dir, exeName)) &&
    fs.existsSync(path.join(dir, BACKEND_EXE_NAME)) &&
    fs.existsSync(path.join(dir, 'vendor', 'everything'))
  )
}

function isAppPageUrl(url) {
  return APP_PAGE_URL_PREFIXES.some((prefix) => String(url ?? '').startsWith(prefix))
}

export function detectGitBranch(repoRoot = REPO_ROOT) {
  const branchResult = spawnSync('git', ['branch', '--show-current'], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  const branch = String(branchResult.stdout || '').trim()
  if (branchResult.status === 0 && branch) return branch

  const headResult = spawnSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  const sha = String(headResult.stdout || '').trim()
  return headResult.status === 0 && sha ? sha : 'unknown'
}

export function generateInstanceId() {
  return `dev-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
}

export function buildCleanLaunchEnv(baseEnv = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (HOST_ENV_BLOCKLIST.has(key.toUpperCase())) continue
    env[key] = value
  }
  return env
}

function runDevBuild(repoRoot, signalState) {
  const schemaDir = path.join(repoRoot, DEFAULT_SCHEMA_SUBDIR)
  return withSchemaGuard(
    schemaDir,
    () =>
      new Promise((resolve, reject) => {
        if (signalState.aborted) {
          reject(new Error('构建前收到中断信号'))
          return
        }
        logStderr('执行 pnpm run build:app:dev（日志全部输出至 stderr）')
        const child = IS_WINDOWS
          ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'pnpm run build:app:dev'], {
              cwd: repoRoot,
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
            })
          : spawn('pnpm', ['run', 'build:app:dev'], {
              cwd: repoRoot,
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
            })

        signalState.activeBuildPid = child.pid ?? null

        child.stdout?.on('data', (chunk) => {
          process.stderr.write(chunk)
        })
        child.stderr?.on('data', (chunk) => {
          process.stderr.write(chunk)
        })

        child.once('error', (error) => {
          signalState.activeBuildPid = null
          reject(new Error(`无法启动 pnpm run build:app:dev：${errorText(error)}`))
        })
        child.once('exit', (code, signal) => {
          signalState.activeBuildPid = null
          if (signalState.aborted) {
            reject(new Error('构建过程被中断信号终止'))
            return
          }
          if (code !== 0) {
            reject(
              new Error(
                `pnpm run build:app:dev 失败（exit=${code ?? 'null'}${signal ? ` signal=${signal}` : ''}）`,
              ),
            )
            return
          }
          resolve()
        })
      }),
    { log: logStderr },
  )
}

async function resolveAppSource(options, repoRoot, signalState) {
  if (options.exe) {
    if (!fs.existsSync(options.exe) || !fs.statSync(options.exe).isFile()) {
      throw new Error(`--exe 指定的可执行文件不存在：${options.exe}`)
    }
    const exeName = path.basename(options.exe)
    const packageDir = path.dirname(options.exe)
    if (!hasAppPackage(packageDir, exeName)) {
      throw new Error(
        `--exe 所在目录不是完整应用包（需 ${exeName}、${BACKEND_EXE_NAME} 与 vendor/everything）：${packageDir}`,
      )
    }
    return { packageDir, exeName }
  }

  const defaultPkgDir = path.join(repoRoot, DEFAULT_DEV_PACKAGE_REL)
  if (options.noBuild) {
    if (!hasAppPackage(defaultPkgDir)) {
      throw new Error(
        `已指定 --no-build，但开发应用包不存在或不完整：${defaultPkgDir}；请先运行 pnpm run build:app:dev 或传入 --exe`,
      )
    }
    return { packageDir: defaultPkgDir, exeName: APP_EXE_NAME }
  }

  await runDevBuild(repoRoot, signalState)
  if (!hasAppPackage(defaultPkgDir)) {
    throw new Error(`pnpm run build:app:dev 完成，但仍未找到完整应用包：${defaultPkgDir}`)
  }
  return { packageDir: defaultPkgDir, exeName: APP_EXE_NAME }
}

function seedClientDataDir(clientDataDir, instance, options, repoRoot) {
  if (options.preset === 'none') {
    fs.mkdirSync(clientDataDir, { recursive: true })
    logStderr(`预设为 none，已准备空数据目录：${clientDataDir}`)
    return
  }

  const cliPath = path.join(repoRoot, TESTDATA_CLI_REL)
  const hasManifest = fs.existsSync(path.join(clientDataDir, TESTDATA_MANIFEST_FILE))
  const args = [
    cliPath,
    'generate',
    '--out',
    clientDataDir,
    '--channel',
    TESTDATA_CHANNEL,
    '--instance',
    instance,
    '--preset',
    options.preset,
    '--json',
  ]
  if (hasManifest) args.push('--reset')

  const result = spawnSync(process.execPath, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
  })
  if (result.error) {
    throw new Error(`无法启动 eucli-testdata：${errorText(result.error)}`)
  }
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || '').trim()
    throw new Error(`eucli-testdata 生成失败（exit=${result.status}）：${detail}`)
  }
  logStderr(
    `已向 ${clientDataDir} 注入预设 ${options.preset}（channel=${TESTDATA_CHANNEL} instance=${instance}${hasManifest ? ' --reset' : ''}）`,
  )
}

function spawnDesktopApp(targetExe, args, { cwd, env, logFile, headless }) {
  fs.mkdirSync(path.dirname(logFile), { recursive: true })
  const logStream = fs.createWriteStream(logFile, { flags: 'a' })

  const child = spawn(targetExe, args, {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: Boolean(headless),
  })

  let outputTail = ''
  let exitInfo = null
  const appendTail = (chunk) => {
    const next = outputTail + chunk
    outputTail = next.length > 64 * 1024 ? next.slice(next.length - 64 * 1024) : next
  }

  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk) => {
    appendTail(chunk)
    logStream.write(chunk)
  })
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk) => {
    appendTail(chunk)
    logStream.write(chunk)
  })

  const exitPromise = new Promise((resolve) => {
    child.once('error', (error) => {
      exitInfo = { code: null, signal: null, error }
      logStream.end()
      resolve(exitInfo)
    })
    child.once('exit', (code, signal) => {
      exitInfo = { code, signal, error: null }
      logStream.end()
      resolve(exitInfo)
    })
  })

  return {
    child,
    pid: child.pid,
    exited: () => exitInfo !== null,
    exitInfo: () => exitInfo,
    outputTail: () => outputTail.trim(),
    exitPromise,
    async stop({ timeoutMs = 10_000 } = {}) {
      if (exitInfo !== null) return exitInfo
      if (child.pid) {
        if (IS_WINDOWS) {
          terminateProcessTree(child.pid)
        } else {
          try {
            child.kill('SIGTERM')
          } catch {
            // Process may have already exited.
          }
          const graceful = await Promise.race([
            exitPromise,
            delay(Math.min(2_000, timeoutMs)).then(() => null),
          ])
          if (graceful !== null) return graceful
          terminateProcessTree(child.pid)
        }
      }
      return await Promise.race([
        exitPromise,
        delay(timeoutMs).then(() => exitInfo ?? { code: null, signal: 'TIMEOUT', error: null }),
      ])
    },
  }
}

function writeFileAtomically(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now().toString(36)}`
  fs.writeFileSync(tmpPath, content, 'utf8')
  fs.renameSync(tmpPath, filePath)
}

async function waitForAppReady(appProc, cdpPort, signalState) {
  const cdpBaseUrl = `http://127.0.0.1:${cdpPort}`
  const checkEarlyAbort = () => {
    if (signalState.aborted) {
      return { fatalError: '启动等待期间收到中断信号' }
    }
    if (appProc.exited()) {
      const info = appProc.exitInfo()
      const tail = appProc.outputTail()
      return {
        fatalError: `桌面进程在就绪前退出（code=${info?.code ?? 'null'} signal=${info?.signal ?? 'null'}）${tail ? `\n${tail}` : ''}`,
      }
    }
    return null
  }

  const versionResult = await waitForCondition(
    'WebView2 CDP /json/version',
    async () => {
      const abort = checkEarlyAbort()
      if (abort) return abort
      try {
        const payload = await fetchJson(`${cdpBaseUrl}/json/version`, { timeoutMs: 3_000 })
        return { payload }
      } catch {
        return null
      }
    },
    { timeoutMs: 60_000, intervalMs: 250 },
  )
  if (versionResult.fatalError) throw new Error(versionResult.fatalError)

  const targetResult = await waitForCondition(
    'WebView2 页面目标',
    async () => {
      const abort = checkEarlyAbort()
      if (abort) return abort
      try {
        const targets = await listPageTargets(cdpPort, { timeoutMs: 3_000 })
        const page = targets.find((target) => isAppPageUrl(target.url))
        return page ? { page } : null
      } catch {
        return null
      }
    },
    { timeoutMs: 60_000, intervalMs: 250 },
  )
  if (targetResult.fatalError) throw new Error(targetResult.fatalError)

  let connection = null
  try {
    connection = await attachPageTarget(targetResult.page)
    const readinessResult = await waitForCondition(
      'everything 桌面页面与后端侧车就绪',
      async () => {
        const abort = checkEarlyAbort()
        if (abort) return abort
        const probe = await evaluate(connection, PROBE_READINESS_EXPR)
        if (!probe || probe.tauriInternals !== 'object') {
          return null
        }
        if (probe.errorText) {
          return { fatalError: `everything 启动错误：${probe.errorText}` }
        }
        if (probe.app && probe.topbar && probe.backendReady) {
          return { probe }
        }
        return null
      },
      { timeoutMs: 60_000, intervalMs: 250 },
    )
    if (readinessResult.fatalError) throw new Error(readinessResult.fatalError)
  } finally {
    connection?.close()
  }
}

function createShutdownMonitor({ appProc, stopOnStdinEof, signalState }) {
  let resolved = false
  let resolveShutdown
  const promise = new Promise((resolve) => {
    resolveShutdown = (reason) => {
      if (resolved) return
      resolved = true
      resolve(reason)
    }
  })

  const disposers = []

  const onSignal = (sigName) => {
    signalState.aborted = true
    if (signalState.activeBuildPid) {
      terminateProcessTree(signalState.activeBuildPid)
    }
    resolveShutdown(`signal:${sigName}`)
  }

  for (const sigName of ['SIGINT', 'SIGTERM']) {
    const handler = () => onSignal(sigName)
    process.on(sigName, handler)
    disposers.push(() => process.off(sigName, handler))
  }

  if (appProc) {
    appProc.exitPromise.then((info) => {
      resolveShutdown(`app-exit:${info?.code ?? 'null'}`)
    })
  }

  if (stopOnStdinEof) {
    let buffer = ''
    const onData = (chunk) => {
      buffer += String(chunk)
      const lines = buffer.split(/\r?\n/u)
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim() === 'stop') {
          resolveShutdown('stdin:stop')
          return
        }
      }
    }
    const onEnd = () => {
      if (buffer.trim() === 'stop') {
        resolveShutdown('stdin:stop')
        return
      }
      resolveShutdown('stdin:eof')
    }
    const onError = () => {
      resolveShutdown('stdin:error')
    }

    if (process.stdin.readableEnded || process.stdin.destroyed) {
      resolveShutdown('stdin:eof')
    } else {
      process.stdin.setEncoding('utf8')
      process.stdin.on('data', onData)
      process.stdin.on('end', onEnd)
      process.stdin.on('close', onEnd)
      process.stdin.on('error', onError)
      process.stdin.resume()

      disposers.push(() => {
        process.stdin.off('data', onData)
        process.stdin.off('end', onEnd)
        process.stdin.off('close', onEnd)
        process.stdin.off('error', onError)
        process.stdin.pause()
      })
    }
  }

  return {
    promise,
    dispose() {
      for (const dispose of disposers) dispose()
      disposers.length = 0
    },
  }
}

export async function runDevPreview(options, { repoRoot = REPO_ROOT } = {}) {
  if (!IS_WINDOWS) {
    throw new Error('everything dev-preview 目前仅支持 Windows 平台')
  }

  const signalState = { aborted: false, activeBuildPid: null }
  const earlySignals = []
  for (const sigName of ['SIGINT', 'SIGTERM']) {
    const handler = () => {
      signalState.aborted = true
      if (signalState.activeBuildPid) {
        terminateProcessTree(signalState.activeBuildPid)
      }
    }
    process.on(sigName, handler)
    earlySignals.push(() => process.off(sigName, handler))
  }

  const instance = options.instance || generateInstanceId()
  const runTempRoot = canonicalPath(
    path.join(canonicalPath(os.tmpdir()), `everything-dev-preview-${instance}`),
  )
  const appCopyDir = path.join(runTempRoot, 'app')
  const ownsInstRoot = !options.dataDir
  const instRoot = ownsInstRoot ? path.join(runTempRoot, 'inst') : canonicalPath(options.dataDir)
  const clientDataDir = path.join(instRoot, 'data')

  let appProc = null
  let cdpPort = 0
  let monitor = null

  try {
    const { packageDir: sourceAppDir, exeName } = await resolveAppSource(options, repoRoot, signalState)
    if (signalState.aborted) {
      throw new Error('启动流程已取消')
    }

    fs.mkdirSync(runTempRoot, { recursive: true })
    fs.mkdirSync(instRoot, { recursive: true })
    fs.cpSync(sourceAppDir, appCopyDir, { recursive: true })
    logStderr(`已复制应用包到隔离目录：${appCopyDir}`)

    seedClientDataDir(clientDataDir, instance, options, repoRoot)

    cdpPort = options.cdpPort === 0 ? await reserveLoopbackPort() : options.cdpPort
    const targetExe = path.join(appCopyDir, exeName)
    const launchArgs = [
      '--instance',
      instance,
      '--data-dir',
      instRoot,
      '--cdp-port',
      String(cdpPort),
    ]
    if (options.headless) {
      launchArgs.push('--fw-launched', '--fw-action', 'hide')
    }

    appProc = spawnDesktopApp(targetExe, launchArgs, {
      cwd: appCopyDir,
      env: buildCleanLaunchEnv(process.env),
      logFile: path.join(runTempRoot, 'app.log'),
      headless: options.headless,
    })
    logStderr(
      `已启动 ${exeName}（pid=${appProc.pid} instance=${instance} cdpPort=${cdpPort} headless=${options.headless}）`,
    )

    await waitForAppReady(appProc, cdpPort, signalState)

    const cdpUrl = `http://127.0.0.1:${cdpPort}`
    const readyInfo = {
      app: APP_NAME,
      branch: detectGitBranch(repoRoot),
      instance,
      pid: appProc.pid,
      dataDir: instRoot,
      cdpUrl,
      cdpPort,
      preset: options.preset,
      headless: options.headless,
    }

    if (options.readyFile) {
      writeFileAtomically(options.readyFile, `${JSON.stringify(readyInfo, null, 2)}\n`)
    }

    for (const off of earlySignals) off()
    earlySignals.length = 0

    monitor = createShutdownMonitor({
      appProc,
      stopOnStdinEof: options.stopOnStdinEof,
      signalState,
    })

    process.stdout.write(`${JSON.stringify(readyInfo)}\n`)

    const reason = await monitor.promise
    logStderr(`收到退出触发（${reason}），开始清理实例`)
    return 0
  } finally {
    for (const off of earlySignals) off()
    monitor?.dispose()

    if (appProc) {
      await appProc.stop()
    }

    if (cdpPort > 0 && appProc) {
      const closed = await waitForPortClosed(cdpPort, { timeoutMs: 15_000 })
      if (!closed) {
        logStderr(`警告：关闭后 CDP 端口仍未释放：${cdpPort}`)
      }
    }

    if (fs.existsSync(runTempRoot)) {
      if (ownsInstRoot && options.keepData) {
        fs.rmSync(appCopyDir, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 })
        logStderr(`已保留临时实例目录（--keep-data）：${instRoot}`)
      } else {
        fs.rmSync(runTempRoot, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 })
      }
    }
  }
}
