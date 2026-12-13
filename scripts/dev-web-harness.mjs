#!/usr/bin/env node
// dev-web-harness：轻量快检档的开发服务器编排。
//
// 在 eucli-inst 托管的隔离租约内：
//   1. 以隔离实例名拉起 everything-backend.exe，等待 stdout 的 ready 帧；
//   2. 把侧车 endpoint 注入环境变量后拉起 Vite 开发服务器（127.0.0.1 + strictPort）；
//   3. 任一子进程意外退出、或收到 SIGINT / SIGTERM 时，用 taskkill /T /F
//      回收整棵进程树，绝不留宿主机残留进程。
//
// 纯 Node ESM，零第三方依赖；所有路径均来自环境变量或脚本相对位置。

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
  process.stdout.write(`[dev-web-harness] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function requiredEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new HarnessError(`缺少必需环境变量 ${name}`)
  return value
}

function parsePort(raw, name) {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HarnessError(`${name} 必须是 1..65535 的整数：${raw}`)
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
    // Windows 下以 taskkill /T 回收整棵子进程树，避免 Vite / WebView2 残留。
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

// 日常回归不复用可能过期的打包文件，也不在工作树内生成二进制。
function buildInLease(executable, tempDir) {
  const leaseTemp = requiredEnv('EUCLI_INST_TEMP_DIR')
  const output = path.join(leaseTemp, 'everything-backend.exe')
  if (!path.isAbsolute(leaseTemp) || path.resolve(tempDir) !== path.resolve(leaseTemp) ||
      path.resolve(executable) !== output || fs.existsSync(output)) {
    throw new HarnessError('侧车输出必须是新租约中的空闲路径')
  }
  const build = spawnSync('go', ['-C', 'backend-go', 'build', '-o', output, '.'], {
    cwd: REPO_ROOT, windowsHide: true, stdio: 'inherit', timeout: 90_000,
  })
  if (build.error || build.status !== 0) throw build.error || new HarnessError(`编译侧车失败：${build.status}`)
}

async function main() {
  const webPort = parsePort(requiredEnv('EVERYTHING_HARNESS_WEB_PORT'), 'EVERYTHING_HARNESS_WEB_PORT')
  const dataDir = requiredEnv('EVERYTHING_HARNESS_DATA_DIR')
  const tempDir = requiredEnv('EVERYTHING_HARNESS_TEMP_DIR')
  const backendExe = requiredEnv('EVERYTHING_HARNESS_BACKEND_EXE')
  const instance = requiredEnv('EUCLI_INST_INSTANCE')

  const packageDir = REPO_ROOT
  if (!fs.existsSync(path.join(packageDir, 'vendor', 'everything'))) {
    throw new HarnessError(`仓库根缺少 vendor/everything：${packageDir}`)
  }
  const daily = process.argv[2] === '--build-in-lease'
  let webRoot = REPO_ROOT
  if (daily) {
    const { prepareWebRoot } = await import('../.dev-tools/general-verification-tools/verify-daily/workspace.mjs')
    webRoot = prepareWebRoot(REPO_ROOT, tempDir, requiredEnv('EVERYTHING_DAILY_MODULES'))
    buildInLease(backendExe, tempDir)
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

  backend = spawn(backendExe, [], {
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
        EVERYTHING_VITE_CACHE: path.join(tempDir, 'vite-cache'),
      },
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    }
  )
  vite.once('exit', (code, signal) => {
    if (!shuttingDown) shutdown(`Vite 意外退出（code=${code}, signal=${signal}）`, 1)
  })
  if (daily) {
    const services = { pids: [process.pid, backend.pid, vite.pid], port: Number(new URL(backendUrl).port) }
    fs.writeFileSync(path.join(requiredEnv('EVERYTHING_DAILY_EVIDENCE'), 'services.json'), JSON.stringify(services), { flag: 'wx' })
  }
  log(`Vite 开发服务器启动中：http://127.0.0.1:${webPort}/`)
}

main().catch(error => {
  process.stderr.write(`[dev-web-harness] 错误：${errorText(error)}\n`)
  process.exitCode = 1
})
