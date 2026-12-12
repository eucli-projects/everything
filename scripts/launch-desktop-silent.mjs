#!/usr/bin/env node
// launch-desktop-silent：完整静默实机档的桌面启动器。
//
// 在 eucli-inst 托管的隔离租约内：
//   1. 把源应用目录完整复制到 <tempDir>/app，绝不修改源 app_dir；
//   2. 用 JSON.stringify 写入隔离 launch.local.json（实例名 + 租约 data 目录）；
//   3. 以 --fw-launched --fw-action hide 静默拉起 everything.exe，注入
//      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 暴露动态 CDP 端口，并注入污染的
//      WEBVIEW2_USER_DATA_FOLDER（<tempDir>/poison-webview2-env）以验证进程级隔离；
//   4. 收到 SIGINT / SIGTERM 或子进程退出时，用 taskkill /T /F 回收进程树。
//
// 纯 Node ESM，零第三方依赖；所有路径均来自环境变量。

import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

class LauncherError extends Error {}

function log(message) {
  process.stdout.write(`[launch-desktop-silent] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function requiredEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new LauncherError(`缺少必需环境变量 ${name}`)
  return value
}

function parsePort(raw, name) {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new LauncherError(`${name} 必须是 1..65535 的整数：${raw}`)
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
  const appDir = requiredEnv('EVERYTHING_SILENT_APP_DIR')
  const tempDir = requiredEnv('EVERYTHING_SILENT_TEMP_DIR')
  const cdpPort = parsePort(requiredEnv('EVERYTHING_SILENT_CDP_PORT'), 'EVERYTHING_SILENT_CDP_PORT')
  const instance = requiredEnv('EVERYTHING_SILENT_INSTANCE')
  const dataDir = requiredEnv('EVERYTHING_SILENT_DATA_DIR')

  if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) {
    throw new LauncherError(`应用包目录不存在：${appDir}`)
  }

  const runDir = path.join(tempDir, 'app')
  fs.rmSync(runDir, { recursive: true, force: true })
  fs.mkdirSync(runDir, { recursive: true })
  // 完整复制源应用目录；之后所有启动动作只发生在租约临时副本内。
  fs.cpSync(appDir, runDir, { recursive: true })

  // 直接写 JSON：Windows 反斜杠由 JSON.stringify 转义，绝不做文本模板替换。
  fs.writeFileSync(
    path.join(runDir, 'launch.local.json'),
    `${JSON.stringify({ instance, dataDir }, null, 2)}\n`,
    'utf8'
  )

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

  child = spawn(exePath, ['--fw-launched', '--fw-action', 'hide'], {
    cwd: runDir,
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`,
      WEBVIEW2_USER_DATA_FOLDER: poisonWebView2Dir,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: true,
  })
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
