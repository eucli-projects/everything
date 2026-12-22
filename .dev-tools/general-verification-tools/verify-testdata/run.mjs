#!/usr/bin/env node
// verify-testdata：everything 测试数据生成器端到端验收原子（仓内自隔离会话）。
//
// 场景 A：在 localinst 临时隔离会话内用 eucli-testdata 灌入 access-ready 预设，
// 再以 --append --topics custom-inject 追加密钥；通过 dev-web-harness.mjs 拉起真实
// 编译的 backend-go 本地侧车与 Vite 开发桥接，经真实 WebSocket IPC 逐项核验
// 隔离实例名、外部访问密钥与 setup 状态，最后断言端口关闭、哨兵主目录全空与工作区零污染。
//
// 场景 B：用冻结异常样本对真实侧车做反证：corrupt-access 下
// everything.access.load 必须显式报错且不静默覆盖原损坏字节；
// invalid-port 的非法端口必须被归一化回退为 0；corrupt-meta 保持截断；
// 最后验证 eucli-testdata clean 的安全回收与非生成器目录拒绝。
//
// 纯 Node ESM、零第三方依赖。

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createSession,
  reserveLoopbackPort,
  samePath,
  waitForCondition,
} from '../../common/localinst/index.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const TESTDATA_CLI = path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'cli.mjs')
const HARNESS_SCRIPT = path.join(REPO_ROOT, 'scripts', 'dev-web-harness.mjs')

const IS_WINDOWS = process.platform === 'win32'
const SIDECAR_EXE_NAME = IS_WINDOWS ? 'everything-backend.exe' : 'everything-backend'
const DEV_ENDPOINT_ROUTE = '/__everything_dev_endpoint'
const CHANNEL = 'dev'
const E2E_KEY_NAME = 'td-injected-e2e'
const E2E_KEY_VALUE = 'td-ev-key-injected-e2e'
const LEGACY_VARIANTS = Object.freeze(['corrupt-access', 'invalid-port', 'corrupt-meta'])

const BACKEND_BUILD_TIMEOUT_MS = 180_000
const SIDECAR_READY_TIMEOUT_MS = 20_000
const DEV_ENDPOINT_TIMEOUT_MS = 60_000
const DEV_ENDPOINT_REQUEST_TIMEOUT_MS = 5_000
const RPC_CONNECT_TIMEOUT_MS = 10_000
const RPC_REQUEST_TIMEOUT_MS = 10_000
const STOP_CHILD_TIMEOUT_MS = 5_000

function log(message) {
  process.stdout.write(`[verify-testdata] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[verify-testdata] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function compactOutput(text, limit = 3000) {
  const value = String(text || '').trim()
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function runProcess(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? 60_000,
    maxBuffer: 32 * 1024 * 1024,
    env: options.env ?? process.env,
  })
  if (result.error) throw new Error(`无法执行 ${command}：${errorText(result.error)}`)
  return result
}

export function parseJsonOutput(stdout, label = '命令输出') {
  const text = String(stdout ?? '').trim()
  assert(text !== '', `${label}为空，无法解析 JSON`)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}不是合法 JSON：${errorText(error)}\n原文：${compactOutput(text)}`)
  }
}

function runTestdata(args, label) {
  const result = runProcess(process.execPath, [TESTDATA_CLI, ...args], { timeoutMs: 120_000 })
  if (result.status !== 0) {
    throw new Error(
      `${label}失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr || result.stdout)}`,
    )
  }
  return parseJsonOutput(result.stdout, label)
}

// ---------------------------------------------------------------------------
// 可独立测试的断言与解析
// ---------------------------------------------------------------------------

export function assertHealthPayload(result, expected) {
  assert(isPlainObject(result), 'everything.health 结果不是对象')
  assert(
    result.channel === expected.channel,
    `everything.health channel 应为 ${expected.channel}，实际 ${String(result.channel)}`,
  )
  assert(isPlainObject(result.setup), 'everything.health 缺少 setup 对象')
  const instanceName = String(result.setup.instanceName || '')
  assert(
    instanceName === expected.instanceName,
    `everything.health 隔离实例名应为 ${expected.instanceName}，实际 ${instanceName || '(空)'}`,
  )
  assert(
    instanceName !== 'fast-window-everything-release' && instanceName !== 'fast-window-everything-dev',
    `everything.health 命中了宿主机默认实例名：${instanceName}`,
  )
  const serviceName = String(result.setup.serviceName || '')
  assert(
    serviceName === expected.serviceName,
    `everything.health 隔离服务名应为 ${expected.serviceName}，实际 ${serviceName || '(空)'}`,
  )
  assert(
    typeof result.dataDir === 'string' && samePath(result.dataDir, expected.dataDir),
    `everything.health dataDir 与隔离目录不一致：${String(result.dataDir)} ≠ ${expected.dataDir}`,
  )
  return {
    channel: result.channel,
    instanceName,
    serviceName,
    dataDir: result.dataDir,
    ok: result.ok === true,
  }
}

function canonicalKeyEntries(keys) {
  return [...keys]
    .map((entry) => ({
      name: String(entry?.name ?? ''),
      key: String(entry?.key ?? ''),
      createdAtMs: Number(entry?.createdAtMs),
    }))
    .sort((left, right) => left.key.localeCompare(right.key))
}

export function assertAccessPayload(result, expected) {
  assert(isPlainObject(result), 'everything.access.load 结果不是对象')
  assert(
    result.version === expected.accessVersion,
    `everything.access.load version 应为 ${expected.accessVersion}，实际 ${String(result.version)}`,
  )
  assert(result.port === 0, `everything.access.load port 应为 0，实际 ${String(result.port)}`)
  assert(result.listening === false, 'everything.access.load listening 应为 false')
  assert(result.listeningPort === 0, `everything.access.load listeningPort 应为 0，实际 ${String(result.listeningPort)}`)
  assert(Array.isArray(result.keys), 'everything.access.load keys 不是数组')

  const actual = canonicalKeyEntries(result.keys)
  const wanted = canonicalKeyEntries(expected.keys)
  assert(
    actual.length === wanted.length,
    `everything.access.load 密钥数量应为 ${wanted.length}，实际 ${actual.length}`,
  )
  assert(
    JSON.stringify(actual) === JSON.stringify(wanted),
    `everything.access.load 密钥内容与生成结果不一致：${JSON.stringify(actual)} ≠ ${JSON.stringify(wanted)}`,
  )
  return {
    version: result.version,
    port: result.port,
    listening: result.listening,
    keyCount: actual.length,
    names: actual.map((entry) => entry.name),
  }
}

export function assertSetupPayload(result, expected) {
  assert(isPlainObject(result), 'everything.setup.get 结果不是对象')
  assert(result.configured === false, 'everything.setup.get configured 应为 false（隔离实例尚未授权）')
  assert(isPlainObject(result.state), 'everything.setup.get 缺少 state 对象')
  const state = result.state
  assert(
    state.instanceName === expected.instanceName,
    `everything.setup.get 隔离实例名应为 ${expected.instanceName}，实际 ${String(state.instanceName)}`,
  )
  assert(
    state.serviceName === expected.serviceName,
    `everything.setup.get 隔离服务名应为 ${expected.serviceName}，实际 ${String(state.serviceName)}`,
  )
  assert(state.mode === 'global', `everything.setup.get state.mode 应为 global，实际 ${String(state.mode)}`)
  return {
    configured: result.configured,
    instanceName: state.instanceName,
    serviceName: state.serviceName,
    mode: state.mode,
  }
}

export function assertCorruptAccessError(frame) {
  assert(isPlainObject(frame), 'everything.access.load 响应帧不是对象')
  assert(frame.ok === false, 'corrupt-access 下 everything.access.load 必须显式返回错误')
  const message = String(frame?.error?.message || '').trim()
  assert(message !== '', 'corrupt-access 下 everything.access.load 错误缺少 message')
  assert(
    message.includes('读取外部访问配置失败'),
    `corrupt-access 错误文案未指向外部访问配置读取失败：${message}`,
  )
  return { message }
}

export function assertInvalidPortNormalized(result, expectedVersion) {
  assert(isPlainObject(result), 'invalid-port 下 everything.access.load 结果不是对象')
  assert(
    result.version === expectedVersion,
    `invalid-port 下 version 应为 ${expectedVersion}，实际 ${String(result.version)}`,
  )
  assert(result.port === 0, `invalid-port 下 port 应归一化为 0，实际 ${String(result.port)}`)
  assert(result.listening === false, 'invalid-port 下 listening 应为 false')
  assert(Array.isArray(result.keys) && result.keys.length === 0, 'invalid-port 下 keys 应为空数组')
  return { version: result.version, port: result.port, listening: result.listening }
}

// ---------------------------------------------------------------------------
// 真实 WebSocket 帧客户端
// ---------------------------------------------------------------------------

class SidecarRpcClient {
  constructor(ws, timeoutMs) {
    this.ws = ws
    this.timeoutMs = timeoutMs
    this.pending = new Map()
    this.nextId = 1
    this.closed = false
    ws.addEventListener('message', (event) => this.handleMessage(event))
    ws.addEventListener('close', () => this.handleClose())
  }

  static connect(url, token, timeoutMs = RPC_CONNECT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const target = `${url}?token=${encodeURIComponent(token)}`
      const ws = new WebSocket(target)
      let settled = false
      let timer = null

      const onOpen = () => settle(null)
      const onError = () => settle(new Error(`无法连接侧车 WebSocket：${url}`))
      const settle = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
        if (error) {
          try {
            ws.close()
          } catch {
            // Ignore close error on failed connection.
          }
          reject(error)
          return
        }
        resolve(new SidecarRpcClient(ws, RPC_REQUEST_TIMEOUT_MS))
      }

      timer = setTimeout(() => settle(new Error(`连接侧车 WebSocket 超时（${timeoutMs}ms）：${url}`)), timeoutMs)
      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
    })
  }

  handleMessage(event) {
    const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')
    let frame = null
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!isPlainObject(frame) || frame.type !== 'response' || typeof frame.id !== 'string') return
    const entry = this.pending.get(frame.id)
    if (!entry) return
    this.pending.delete(frame.id)
    clearTimeout(entry.timer)
    entry.resolve(frame)
  }

  handleClose() {
    this.closed = true
    const error = new Error('侧车 WebSocket 已关闭')
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('侧车 WebSocket 已关闭'))
    const id = `verify-testdata-${this.nextId}`
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`RPC 超时（${this.timeoutMs}ms）：${method}`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, type: 'request', method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`发送 RPC 失败：${errorText(error)}`))
      }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // Ignore already-closed socket.
    }
    this.handleClose()
  }
}

async function requestOk(rpc, method, params, label) {
  const frame = await rpc.request(method, params)
  if (frame.ok !== true) {
    const code = frame.error?.code || 'UNKNOWN'
    const message = frame.error?.message || '(无错误信息)'
    throw new Error(`${label} 返回错误：${code} ${message}`)
  }
  return frame.result
}

const checks = []

function recordCheck(name, detail) {
  checks.push({ name, detail })
  log(`PASS ${name}：${JSON.stringify(detail)}`)
}

// ---------------------------------------------------------------------------
// 场景 A：自隔离会话 + dev-web-harness + 真实本地侧车 IPC
// ---------------------------------------------------------------------------

function readGeneratedAccessDoc(dataDir, instance) {
  const accessFile = `everything-access-${CHANNEL}-${instance}.json`
  const accessPath = path.join(dataDir, accessFile)
  assert(fs.existsSync(accessPath), `生成器未落盘外部访问配置：${accessPath}`)
  return { accessFile, accessPath, doc: parseJsonOutput(fs.readFileSync(accessPath, 'utf8'), '生成的外部访问配置') }
}

function generateManagedFixtures(dataDir, instance) {
  const preset = runTestdata(
    [
      'generate',
      '--out',
      dataDir,
      '--channel',
      CHANNEL,
      '--instance',
      instance,
      '--preset',
      'access-ready',
      '--json',
    ],
    'access-ready 批次生成',
  )
  assert(preset.ok === true, 'access-ready 批次未返回 ok: true')
  assert(Array.isArray(preset.topics), 'access-ready 批次缺少 topics')
  assert(preset.topics.includes('access-keys'), 'access-ready 未展开 access-keys 主题')

  const customSpec = { keys: [{ name: E2E_KEY_NAME, key: E2E_KEY_VALUE }] }
  const append = runTestdata(
    [
      'generate',
      '--out',
      dataDir,
      '--append',
      '--channel',
      CHANNEL,
      '--instance',
      instance,
      '--topics',
      'custom-inject',
      '--custom-json',
      JSON.stringify(customSpec),
      '--json',
    ],
    'custom-inject 追加批次生成',
  )
  assert(append.ok === true, 'custom-inject 追加批次未返回 ok: true')
  assert(append.reused === true, 'custom-inject 追加批次未复用已有基底')
  assert(append.topics.includes('custom-inject'), 'custom-inject 追加批次缺少 custom-inject 主题')

  const generated = readGeneratedAccessDoc(dataDir, instance)
  assert(Array.isArray(generated.doc.keys), '生成的外部访问配置 keys 不是数组')
  assert(
    generated.doc.keys.some((entry) => entry.key === E2E_KEY_VALUE),
    '生成的外部访问配置缺少 custom-inject 注入的密钥',
  )
  return {
    presetTopics: preset.topics,
    appendTopics: append.topics,
    accessFile: generated.accessFile,
    accessVersion: generated.doc.version,
    keys: generated.doc.keys,
  }
}

async function waitForDevEndpoint(port, expectedDataDir, harnessProc) {
  const endpointUrl = `http://127.0.0.1:${port}${DEV_ENDPOINT_ROUTE}`
  return waitForCondition(
    'dev-web 开发桥接端点',
    async () => {
      if (harnessProc.exited()) {
        throw new Error(`dev-web-harness 提前退出：${compactOutput(harnessProc.stderr() || harnessProc.stdout())}`)
      }
      let response
      try {
        response = await fetch(endpointUrl, {
          cache: 'no-store',
          signal: AbortSignal.timeout(DEV_ENDPOINT_REQUEST_TIMEOUT_MS),
        })
      } catch {
        return null
      }
      if (response.status !== 200) {
        throw new Error(`开发桥接端点状态码应为 200，实际 ${response.status}`)
      }
      const cacheControl = String(response.headers.get('cache-control') || '')
      assert(
        cacheControl.toLowerCase().includes('no-store'),
        `开发桥接端点 Cache-Control 缺少 no-store：${cacheControl || '(空)'}`,
      )
      const payload = await response.json()
      const url = String(payload?.url || '').trim()
      const token = String(payload?.token || '').trim()
      const dataDir = String(payload?.dataDir || '').trim()
      assert(url.startsWith('ws://127.0.0.1:'), `开发桥接端点 url 不是本机 WebSocket 地址：${url || '(空)'}`)
      assert(token !== '', '开发桥接端点 token 为空')
      assert(dataDir !== '', '开发桥接端点 dataDir 为空')
      assert(samePath(dataDir, expectedDataDir), `开发桥接端点 dataDir 与隔离目录不一致：${dataDir} ≠ ${expectedDataDir}`)
      return { url, token, dataDir, endpointUrl, cacheControl }
    },
    { timeoutMs: DEV_ENDPOINT_TIMEOUT_MS, intervalMs: 250 },
  )
}

async function verifySidecarRpc(endpoint, expected) {
  const rpc = await SidecarRpcClient.connect(endpoint.url, endpoint.token)
  try {
    const health = await requestOk(rpc, 'everything.health', {}, 'everything.health')
    recordCheck('health', assertHealthPayload(health, expected))

    const access = await requestOk(rpc, 'everything.access.load', {}, 'everything.access.load')
    recordCheck('access-load', assertAccessPayload(access, expected.access))

    // 严格只读：只调用 everything.setup.get，绝不触发 enableGlobal 或 runtime.restart。
    const setup = await requestOk(rpc, 'everything.setup.get', {}, 'everything.setup.get')
    recordCheck('setup-get', assertSetupPayload(setup, expected))
  } finally {
    rpc.close()
  }
}

async function runManagedScenario(backendExe) {
  const session = createSession('everything-verify-testdata', { repoRoot: REPO_ROOT })
  const instance = `td-${process.pid}-${Date.now().toString(36)}`
  try {
    const webPort = session.trackPort(await reserveLoopbackPort())
    const identity = {
      channel: CHANNEL,
      instance,
      instanceName: `fast-window-everything-${CHANNEL}-${instance}`,
      serviceName: `Everything (fast-window-everything-${CHANNEL}-${instance})`,
      dataDir: session.dataDir,
    }
    const fixtures = generateManagedFixtures(session.dataDir, instance)
    recordCheck('generate-fixtures', {
      presetTopics: fixtures.presetTopics,
      appendTopics: fixtures.appendTopics,
      accessFile: fixtures.accessFile,
      keyCount: fixtures.keys.length,
    })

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
    recordCheck('instance-up', { sessionId: session.id, instance, webPort })

    const endpoint = await waitForDevEndpoint(webPort, session.dataDir, harness)
    const wsPort = Number(new URL(endpoint.url).port)
    if (Number.isInteger(wsPort) && wsPort > 0) session.trackPort(wsPort)
    recordCheck('dev-endpoint', {
      url: endpoint.url,
      dataDir: endpoint.dataDir,
      cacheControl: endpoint.cacheControl,
    })

    await verifySidecarRpc(endpoint, {
      ...identity,
      access: { accessVersion: fixtures.accessVersion, keys: fixtures.keys },
    })

    await session.stopAll()
    await session.assertTrackedPortsClosed()
    session.assertSentinelClean('verify-testdata')
    session.assertWorkspaceClean('verify-testdata')
    recordCheck('isolation-clean', { portsClosed: true, sentinelClean: true, workspaceClean: true })
  } finally {
    await session.close({ verifyPorts: false })
  }
}

// ---------------------------------------------------------------------------
// 场景 B：冻结异常样本反证与 clean 安全回收
// ---------------------------------------------------------------------------

function waitForSidecarReady(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let settled = false
    const timer = setTimeout(() => settle(new Error(`等待侧车 ready 帧超时（${timeoutMs}ms）`)), timeoutMs)

    function settle(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
      if (error) reject(error)
      else resolve(value)
    }

    function onData(chunk) {
      buffer += chunk.toString('utf8')
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (line === '') continue
        let frame = null
        try {
          frame = JSON.parse(line)
        } catch {
          continue
        }
        if (frame?.type !== 'ready') continue
        const url = String(frame?.ipc?.url || '').trim()
        if (!url.startsWith('ws://127.0.0.1:')) {
          settle(new Error(`侧车 ready 帧的 ipc.url 不合法：${url || '(空)'}`))
          return
        }
        settle(null, { url })
      }
    }

    function onExit(code, signal) {
      settle(new Error(`侧车在就绪前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`))
    }

    function onError(error) {
      settle(new Error(`侧车启动失败：${errorText(error)}`))
    }

    child.stdout.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
  })
}

function stopSidecar(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore already-exited child.
      }
    }, STOP_CHILD_TIMEOUT_MS)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      child.kill()
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

async function withBackendProbe(backendExe, dataDir, instance, probe) {
  const token = crypto.randomBytes(32).toString('hex')
  const child = spawn(
    backendExe,
    [
      '-data-dir',
      dataDir,
      '-package-dir',
      REPO_ROOT,
      '-token',
      token,
      '-channel',
      CHANNEL,
      '-instance',
      instance,
      '-port',
      '0',
    ],
    {
      cwd: REPO_ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })

  let rpc = null
  try {
    const ready = await waitForSidecarReady(child, SIDECAR_READY_TIMEOUT_MS)
    rpc = await SidecarRpcClient.connect(ready.url, token)
    return await probe(rpc)
  } catch (error) {
    throw new Error(`${errorText(error)}${stderr ? `\n侧车 stderr：${compactOutput(stderr)}` : ''}`)
  } finally {
    if (rpc) rpc.close()
    await stopSidecar(child)
  }
}

async function assertCorruptAccessRejected(backendExe, dataDir, instance) {
  const accessFile = `everything-access-${CHANNEL}-${instance}.json`
  const accessPath = path.join(dataDir, accessFile)
  assert(fs.existsSync(accessPath), `corrupt-access 缺少外部访问配置：${accessPath}`)
  const originalBytes = fs.readFileSync(accessPath)

  const frame = await withBackendProbe(backendExe, dataDir, instance, (rpc) =>
    rpc.request('everything.access.load', {}),
  )
  const summary = assertCorruptAccessError(frame)

  const afterBytes = fs.readFileSync(accessPath)
  assert(afterBytes.equals(originalBytes), 'corrupt-access 的损坏字节被侧车静默覆盖')
  return { ...summary, bytes: originalBytes.length, unchanged: true }
}

async function assertInvalidPortNormalizedOnBackend(backendExe, dataDir, instance, accessVersion) {
  const result = await withBackendProbe(backendExe, dataDir, instance, (rpc) =>
    requestOk(rpc, 'everything.access.load', {}, 'everything.access.load（invalid-port）'),
  )
  return assertInvalidPortNormalized(result, accessVersion)
}

function assertNonGeneratorDirRejected(plainDir) {
  const keepPath = path.join(plainDir, 'keep.txt')
  assert(fs.readFileSync(keepPath, 'utf8') === 'keep', '非生成器目录内的普通文件被改写')
  const result = runProcess(process.execPath, [TESTDATA_CLI, 'clean', '--out', plainDir, '--json'], {
    timeoutMs: 60_000,
  })
  assert(result.status === 1, `非生成器目录 clean 应以退出码 1 拒绝，实际 ${result.status ?? 'null'}`)
  const payload = parseJsonOutput(result.stderr, '非生成器目录拒绝输出')
  assert(payload.ok === false, '非生成器目录拒绝输出缺少 ok: false')
  assert(/清单/u.test(String(payload.error || '')), `非生成器目录拒绝文案未指向清单：${payload.error}`)
  assert(fs.existsSync(keepPath), '非生成器目录被误删')
  assert(fs.readFileSync(keepPath, 'utf8') === 'keep', '非生成器目录内的普通文件内容被改写')
  return { status: result.status, error: payload.error }
}

async function runLegacyScenario(backendExe, tempRoot) {
  const instance = `td-corrupt-${process.pid}`
  const outDir = path.join(tempRoot, 'legacy')
  const generated = runTestdata(
    [
      'generate',
      '--out',
      outDir,
      '--channel',
      CHANNEL,
      '--instance',
      instance,
      '--topics',
      'corrupt-and-legacy',
      '--json',
    ],
    'corrupt-and-legacy 生成',
  )
  assert(generated.ok === true, 'corrupt-and-legacy 生成未返回 ok: true')
  for (const variant of LEGACY_VARIANTS) {
    assert(fs.existsSync(path.join(outDir, variant)), `缺少冻结变体目录：${variant}`)
  }
  const counts = generated.counts?.['corrupt-and-legacy']
  assert(counts?.variants === LEGACY_VARIANTS.length, `冻结变体数量应为 ${LEGACY_VARIANTS.length}，实际 ${String(counts?.variants)}`)
  recordCheck('legacy-generate', {
    topics: generated.topics,
    variants: counts.variants,
    files: counts.files,
    accessFile: generated.accessFile,
  })

  const corrupt = await assertCorruptAccessRejected(
    backendExe,
    path.join(outDir, 'corrupt-access'),
    instance,
  )
  recordCheck('corrupt-access-rejected', corrupt)

  const invalidPortPath = path.join(outDir, 'invalid-port', `everything-access-${CHANNEL}-${instance}.json`)
  const invalidPortDoc = parseJsonOutput(fs.readFileSync(invalidPortPath, 'utf8'), 'invalid-port 样本')
  assert(invalidPortDoc.port === 70000, `invalid-port 样本端口应为 70000，实际 ${String(invalidPortDoc.port)}`)
  const normalized = await assertInvalidPortNormalizedOnBackend(
    backendExe,
    path.join(outDir, 'invalid-port'),
    instance,
    generated.accessVersion,
  )
  recordCheck('invalid-port-normalized', { samplePort: invalidPortDoc.port, ...normalized })

  const corruptMetaPath = path.join(outDir, 'corrupt-meta', '_meta.json')
  let corruptMetaThrew = false
  try {
    JSON.parse(fs.readFileSync(corruptMetaPath, 'utf8'))
  } catch {
    corruptMetaThrew = true
  }
  assert(corruptMetaThrew, 'corrupt-meta 样本的 _meta.json 应为截断的非法 JSON')
  recordCheck('corrupt-meta-frozen', { truncated: true })

  const cleaned = runTestdata(['clean', '--out', outDir, '--json'], '测试数据清理')
  assert(cleaned.ok === true, 'eucli-testdata clean 未返回 ok: true')
  assert(cleaned.removed === true, 'eucli-testdata clean 未返回 removed: true')
  assert(!fs.existsSync(outDir), `eucli-testdata clean 后目录仍然存在：${outDir}`)
  recordCheck('clean-removed', { outDir, removed: cleaned.removed })

  const plainDir = path.join(tempRoot, 'plain-dir')
  fs.mkdirSync(plainDir, { recursive: true })
  fs.writeFileSync(path.join(plainDir, 'keep.txt'), 'keep')
  const rejection = assertNonGeneratorDirRejected(plainDir)
  recordCheck('non-generator-rejected', rejection)
}

async function main() {
  if (process.argv.includes('-h') || process.argv.includes('--help')) {
    process.stdout.write(
      '用法：node .dev-tools/general-verification-tools/verify-testdata/run.mjs\n' +
        '说明：在仓内自隔离会话内端到端验证 eucli-testdata、真实侧车 RPC 与异常样本反证。\n',
    )
    return 0
  }
  const startedAt = Date.now()
  let tempRoot = ''

  try {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'everything-verify-testdata-bin-'))
    const backendExe = path.join(tempRoot, SIDECAR_EXE_NAME)
    log('现场编译最新 backend-go 侧车到临时目录…')
    const build = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
      timeout: BACKEND_BUILD_TIMEOUT_MS,
      env: process.env,
    })
    if (build.error) throw new Error(`无法执行 go 编译：${errorText(build.error)}`)
    if (build.status !== 0) throw new Error(`go build 失败（退出码 ${build.status ?? 'null'}）`)
    assert(fs.existsSync(backendExe) && fs.statSync(backendExe).size > 0, `go build 未产出有效侧车：${backendExe}`)
    recordCheck('backend-build', { backendExe })

    await runManagedScenario(backendExe)
    await runLegacyScenario(backendExe, tempRoot)

    log(`PASS：verify-testdata 全部 ${checks.length} 项检查通过（总耗时 ${Date.now() - startedAt}ms）`)
    return 0
  } catch (error) {
    warn(`失败：${errorText(error)}`)
    return 1
  } finally {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  }
}

const invokedUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
const isMain = IS_WINDOWS
  ? invokedUrl.toLowerCase() === import.meta.url.toLowerCase()
  : invokedUrl === import.meta.url

if (isMain) {
  main().then((code) => {
    process.exitCode = code
  })
}
