#!/usr/bin/env node
// launch-desktop-silent：完整静默实机档的桌面启动器。
//
// 纯 Node ESM、零第三方依赖；支持 CLI 参数与环境变量（优先级 CLI > Env）：
//   1. 把源应用目录完整复制到 <tempDir>/app，绝不修改源 app_dir；
//   2. 通过 CLI 参数（--instance / --data-dir / --cdp-port / --fw-launched --fw-action hide）
//      静默拉起 everything.exe，并注入毒化的 WEBVIEW2_USER_DATA_FOLDER
//      （<tempDir>/poison-webview2-env）以验证进程级隔离；
//   3. 收到 SIGINT / SIGTERM 或子进程退出时，用 taskkill /T /F 回收进程树。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

class LauncherError extends Error {}

function log(message) {
  process.stderr.write(`[launch-desktop-silent] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function parseCliArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    const readVal = (flag) => {
      if (i + 1 >= argv.length) throw new LauncherError(`参数 ${flag} 缺少取值`)
      i += 1
      return argv[i]
    }
    if (token === '--app-dir') out.appDir = readVal('--app-dir')
    else if (token.startsWith('--app-dir=')) out.appDir = token.slice('--app-dir='.length)
    else if (token === '--temp-dir') out.tempDir = readVal('--temp-dir')
    else if (token.startsWith('--temp-dir=')) out.tempDir = token.slice('--temp-dir='.length)
    else if (token === '--data-dir') out.dataDir = readVal('--data-dir')
    else if (token.startsWith('--data-dir=')) out.dataDir = token.slice('--data-dir='.length)
    else if (token === '--instance') out.instance = readVal('--instance')
    else if (token.startsWith('--instance=')) out.instance = token.slice('--instance='.length)
    else if (token === '--cdp-port') out.cdpPort = readVal('--cdp-port')
    else if (token.startsWith('--cdp-port=')) out.cdpPort = token.slice('--cdp-port='.length)
    else throw new LauncherError(`未知参数：${token}`)
  }
  return out
}

function readRequired(cliVal, envName) {
  const value = cliVal !== undefined ? String(cliVal).trim() : String(process.env[envName] || '').trim()
  if (!value) throw new LauncherError(`缺少必需配置（CLI 或环境变量 ${envName}）`)
  return value
}

function readPort(cliVal, envName) {
  const raw = readRequired(cliVal, envName)
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new LauncherError(`端口配置不合法（${envName}，需 1024..65535）：${raw}`)
  }
  return port
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return
  log(`回收桌面进程树（pid=${child.pid}）`)
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    })
    if (result.error) log(`taskkill 失败：${errorText(result.error)}`)
    return
  }
  try {
    child.kill('SIGTERM')
  } catch (error) {
    log(`终止桌面进程失败：${errorText(error)}`)
  }
}

function main() {
  const cli = parseCliArgs(process.argv.slice(2))
  const appDir = path.resolve(readRequired(cli.appDir, 'EVERYTHING_SILENT_APP_DIR'))
  const tempDir = path.resolve(readRequired(cli.tempDir, 'EVERYTHING_SILENT_TEMP_DIR'))
  const cdpPort = readPort(cli.cdpPort, 'EVERYTHING_SILENT_CDP_PORT')
  const instance = readRequired(cli.instance, 'EVERYTHING_SILENT_INSTANCE')
  const dataDir = path.resolve(readRequired(cli.dataDir, 'EVERYTHING_SILENT_DATA_DIR'))

  if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) {
    throw new LauncherError(`应用包目录不存在：${appDir}`)
  }

  const runDir = path.join(tempDir, 'app')
  fs.rmSync(runDir, { recursive: true, force: true })
  fs.mkdirSync(runDir, { recursive: true })
  fs.cpSync(appDir, runDir, { recursive: true })

  const exePath = path.join(runDir, 'everything.exe')
  if (!fs.existsSync(exePath)) throw new LauncherError(`应用入口不存在：${exePath}`)

  let child = null
  let shuttingDown = false
  const shutdown = (reason, exitCode) => {
    if (shuttingDown) return
    shuttingDown = true
    log(`shutting down（${reason}）`)
    killProcessTree(child)
    process.exit(exitCode)
  }
  process.on('SIGINT', () => shutdown('SIGINT', 0))
  process.on('SIGTERM', () => shutdown('SIGTERM', 0))

  const poisonWebView2Dir = path.join(tempDir, 'poison-webview2-env')
  fs.rmSync(poisonWebView2Dir, { recursive: true, force: true })

  child = spawn(
    exePath,
    [
      '--instance',
      instance,
      '--data-dir',
      dataDir,
      '--cdp-port',
      String(cdpPort),
      '--fw-launched',
      '--fw-action',
      'hide',
    ],
    {
      cwd: runDir,
      env: {
        ...process.env,
        WEBVIEW2_USER_DATA_FOLDER: poisonWebView2Dir,
      },
      stdio: ['ignore', 'inherit', 'inherit'],
      windowsHide: true,
    },
  )
  child.once('exit', (code, signal) => {
    if (!shuttingDown) shutdown(`everything.exe 退出（code=${code}, signal=${signal}）`, code ?? 1)
  })
  log(`everything.exe 已拉起（pid=${child.pid}），CDP 端口 ${cdpPort}，实例 ${instance}`)
}

try {
  main()
} catch (error) {
  process.stderr.write(`[launch-desktop-silent] 错误：${errorText(error)}\n`)
  process.exitCode = 1
}
