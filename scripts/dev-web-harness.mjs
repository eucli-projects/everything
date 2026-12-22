#!/usr/bin/env node
// dev-web-harness：轻量快检档的开发服务器编排。
//
// 纯 Node ESM、零第三方依赖；支持 CLI 参数与环境变量（优先级 CLI > Env）：
//   1. 以隔离实例名拉起 everything-backend.exe，等待 stdout 的 ready 帧；
//   2. 把侧车 endpoint 注入环境变量后拉起 Vite 开发服务器（127.0.0.1 + strictPort）；
//   3. 任一子进程意外退出、或收到 SIGINT / SIGTERM 时，用 taskkill /T /F
//      回收整棵进程树，绝不留宿主机残留进程。

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), '..')
const BACKEND_READY_TIMEOUT_MS = 30_000

class HarnessError extends Error {}

function log(message) {
  process.stderr.write(`[dev-web-harness] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function parseCliArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    const readVal = (flag) => {
      if (i + 1 >= argv.length) throw new HarnessError(`参数 ${flag} 缺少取值`)
      i += 1
      return argv[i]
    }
    if (token === '--web-port') out.webPort = readVal('--web-port')
    else if (token.startsWith('--web-port=')) out.webPort = token.slice('--web-port='.length)
    else if (token === '--data-dir') out.dataDir = readVal('--data-dir')
    else if (token.startsWith('--data-dir=')) out.dataDir = token.slice('--data-dir='.length)
    else if (token === '--temp-dir') out.tempDir = readVal('--temp-dir')
    else if (token.startsWith('--temp-dir=')) out.tempDir = token.slice('--temp-dir='.length)
    else if (token === '--backend-exe') out.backendExe = readVal('--backend-exe')
    else if (token.startsWith('--backend-exe=')) out.backendExe = token.slice('--backend-exe='.length)
    else if (token === '--instance') out.instance = readVal('--instance')
    else if (token.startsWith('--instance=')) out.instance = token.slice('--instance='.length)
    else if (token === '--backend-port') out.backendPort = readVal('--backend-port')
    else if (token.startsWith('--backend-port=')) out.backendPort = token.slice('--backend-port='.length)
    else if (token === '--vite-cache-dir') out.viteCacheDir = readVal('--vite-cache-dir')
    else if (token.startsWith('--vite-cache-dir=')) out.viteCacheDir = token.slice('--vite-cache-dir='.length)
    else if (token === '--web-root') out.webRoot = readVal('--web-root')
    else if (token.startsWith('--web-root=')) out.webRoot = token.slice('--web-root='.length)
    else if (token === '--services-file') out.servicesFile = readVal('--services-file')
    else if (token.startsWith('--services-file=')) out.servicesFile = token.slice('--services-file='.length)
    else throw new HarnessError(`未知参数：${token}`)
  }
  return out
}

function readRequired(cliVal, envName) {
  const value = cliVal !== undefined ? String(cliVal).trim() : String(process.env[envName] || '').trim()
  if (!value) throw new HarnessError(`缺少必需配置（CLI 或环境变量 ${envName}）`)
  return value
}

function readOptional(cliVal, envName, fallback = '') {
  if (cliVal !== undefined && String(cliVal).trim() !== '') return String(cliVal).trim()
  const fromEnv = String(process.env[envName] || '').trim()
  return fromEnv || fallback
}

function readPort(cliVal, envName, { allowZero = false, optional = false } = {}) {
  const raw = cliVal !== undefined ? String(cliVal).trim() : String(process.env[envName] || '').trim()
  if (!raw) {
    if (optional) return null
    throw new HarnessError(`缺少必需端口配置（CLI 或环境变量 ${envName}）`)
  }
  const port = Number(raw)
  const valid = Number.isInteger(port) && ((port >= 1 && port <= 65535) || (allowZero && port === 0))
  if (!valid) {
    throw new HarnessError(`端口配置不合法（${envName}）：${raw}`)
  }
  return port
}

// 解析侧车 stdout 的 ready 帧：{"type":"ready","ipc":{"url":"ws://127.0.0.1:<port>"}}。
function parseReadyUrl(line) {
  const text = line.trim()
  if (!text.startsWith('{')) return ''
  let frame = null
  try {
    frame = JSON.parse(text)
  } catch {
    return ''
  }
  if (frame?.type !== 'ready') return ''
  const url = frame?.ipc?.url
  if (typeof url !== 'string' || !url.startsWith('ws://127.0.0.1:')) return ''
  return url
}

function waitForBackendReady(backend) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, url) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(url)
    }
    const timer = setTimeout(() => {
      finish(new HarnessError(`等待 everything-backend ready 帧超时（${BACKEND_READY_TIMEOUT_MS}ms）`))
    }, BACKEND_READY_TIMEOUT_MS)

    readline.createInterface({ input: backend.stdout }).on('line', line => {
      const url = parseReadyUrl(line)
      if (!url) {
        if (line.trim()) process.stderr.write(`[dev-web-harness] backend: ${line}\n`)
        return
      }
      finish(null, url)
    })
    backend.once('exit', (code, signal) => {
      finish(new HarnessError(`everything-backend 在就绪前退出（code=${code}, signal=${signal}）`))
    })
  })
}

function killProcessTree(child, label) {
  if (!child || child.exitCode !== null || !child.pid) return
  log(`回收 ${label} 进程树（pid=${child.pid}）`)
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    })
    if (result.error) log(`taskkill ${label} 失败：${errorText(result.error)}`)
    return
  }
  try {
    child.kill('SIGTERM')
  } catch (error) {
    log(`终止 ${label} 失败：${errorText(error)}`)
  }
}

async function main() {
  const cli = parseCliArgs(process.argv.slice(2))
  const webPort = readPort(cli.webPort, 'EVERYTHING_HARNESS_WEB_PORT')
  const dataDir = path.resolve(readRequired(cli.dataDir, 'EVERYTHING_HARNESS_DATA_DIR'))
  const tempDir = path.resolve(readRequired(cli.tempDir, 'EVERYTHING_HARNESS_TEMP_DIR'))
  const backendExe = path.resolve(readRequired(cli.backendExe, 'EVERYTHING_HARNESS_BACKEND_EXE'))
  const instance = readRequired(cli.instance, 'EVERYTHING_HARNESS_INSTANCE')
  const backendPort = readPort(cli.backendPort, 'EVERYTHING_HARNESS_BACKEND_PORT', {
    allowZero: true,
    optional: true,
  })
  const viteCacheDir = path.resolve(
    readOptional(cli.viteCacheDir, 'EVERYTHING_VITE_CACHE', path.join(tempDir, 'vite-cache')),
  )
  const webRoot = path.resolve(readOptional(cli.webRoot, 'EVERYTHING_HARNESS_WEB_ROOT', REPO_ROOT))
  const servicesFile = readOptional(cli.servicesFile, 'EVERYTHING_HARNESS_SERVICES_FILE', '')

  const packageDir = REPO_ROOT
  if (!fs.existsSync(path.join(packageDir, 'vendor', 'everything'))) {
    throw new HarnessError(`仓库根缺少 vendor/everything：${packageDir}`)
  }
  if (!fs.existsSync(backendExe)) throw new HarnessError(`everything-backend 不存在：${backendExe}`)
  const viteEntry = path.join(webRoot, 'node_modules', 'vite', 'bin', 'vite.js')
  if (!fs.existsSync(viteEntry)) {
    throw new HarnessError(`Vite 未安装：${viteEntry}（请先运行 pnpm install --frozen-lockfile）`)
  }
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(tempDir, { recursive: true })

  const sessionToken = crypto.randomBytes(32).toString('hex')
  let backend = null
  let vite = null
  let shuttingDown = false

  const shutdown = (reason, exitCode) => {
    if (shuttingDown) return
    shuttingDown = true
    log(`shutting down（${reason}）`)
    killProcessTree(vite, 'vite')
    killProcessTree(backend, 'backend')
    process.exit(exitCode)
  }

  process.on('SIGINT', () => shutdown('SIGINT', 0))
  process.on('SIGTERM', () => shutdown('SIGTERM', 0))

  const backendArgs = [
    '-data-dir',
    dataDir,
    '-package-dir',
    packageDir,
    '-token',
    sessionToken,
    '-channel',
    'dev',
    '-instance',
    instance,
  ]
  if (backendPort !== null) {
    backendArgs.push('-port', String(backendPort))
  }

  backend = spawn(backendExe, backendArgs, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      FW_APP_SESSION_TOKEN: sessionToken,
      FW_APP_DATA_DIR: dataDir,
      FW_APP_PACKAGE_DIR: packageDir,
      FW_EVERYTHING_CHANNEL: 'dev',
      FW_EVERYTHING_INSTANCE: instance,
      FW_APP_WATCH_STDIN_EOF: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  // 保持 stdin 管道打开：侧车以 stdin EOF 作为父进程退出信号，提前 EOF 会立即停机。
  backend.stderr.on('data', chunk => process.stderr.write(chunk))
  backend.once('exit', (code, signal) => {
    if (!shuttingDown) shutdown(`everything-backend 意外退出（code=${code}, signal=${signal}）`, 1)
  })

  let backendUrl = ''
  try {
    backendUrl = await waitForBackendReady(backend)
  } catch (error) {
    killProcessTree(backend, 'backend')
    backend = null
    throw error
  }
  log(`everything-backend 就绪：${backendUrl}`)

  vite = spawn(
    process.execPath,
    [viteEntry, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
    {
      cwd: webRoot,
      env: {
        ...process.env,
        EVERYTHING_DEV_BACKEND_URL: backendUrl,
        EVERYTHING_DEV_BACKEND_TOKEN: sessionToken,
        EVERYTHING_DEV_DATA_DIR: dataDir,
        EVERYTHING_VITE_CACHE: viteCacheDir,
      },
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    },
  )
  vite.once('exit', (code, signal) => {
    if (!shuttingDown) shutdown(`Vite 意外退出（code=${code}, signal=${signal}）`, 1)
  })
  if (servicesFile) {
    const services = { pids: [process.pid, backend.pid, vite.pid], port: Number(new URL(backendUrl).port) }
    fs.writeFileSync(path.resolve(servicesFile), JSON.stringify(services), { flag: 'wx' })
  }
  log(`Vite 开发服务器启动中：http://127.0.0.1:${webPort}/`)
}

main().catch(error => {
  process.stderr.write(`[dev-web-harness] 错误：${errorText(error)}\n`)
  process.exitCode = 1
})
