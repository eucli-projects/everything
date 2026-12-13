import { invoke } from '@tauri-apps/api/core'
import type { BackendEndpoint } from './types'

type EverythingDevEndpoint = {
  url: string
  token: string
  dataDir: string
}

// Vite 在开发服务器注入 import.meta.env；显式声明避免依赖 vite/client 全局类型。
const viteEnv = (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env

// 只有运行在 Tauri WebView 里时才允许调用 @tauri-apps/* 的原生能力；
// 同一份页面在 Vite 浏览器开发模式下通过受控桥接端点连接隔离侧车。
export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && typeof (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ === 'object'
}

function usesDevEndpointBridge(): boolean {
  return Boolean(viteEnv?.DEV) && !isTauriRuntime()
}

// 读取 Vite 开发期只读桥接端点。仅限开发模式下的浏览器页面使用；
// 正式构建与 Tauri 路径必须继续走 backend_endpoint 命令。
export async function readEverythingDevEndpoint(): Promise<EverythingDevEndpoint> {
  if (!usesDevEndpointBridge()) {
    throw new Error('开发桥接端点仅在 Vite 开发模式下的浏览器环境可用')
  }
  const response = await fetch('/__everything_dev_endpoint', {
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) throw new Error(`读取开发桥接端点失败：HTTP ${response.status}`)
  const payload = (await response.json()) as Partial<EverythingDevEndpoint>
  const url = typeof payload.url === 'string' ? payload.url.trim() : ''
  const token = typeof payload.token === 'string' ? payload.token.trim() : ''
  const dataDir = typeof payload.dataDir === 'string' ? payload.dataDir.trim() : ''
  if (!url.startsWith('ws://127.0.0.1:')) throw new Error('开发桥接端点 url 必须绑定 127.0.0.1')
  if (!token) throw new Error('开发桥接端点 token 缺失')
  if (!dataDir) throw new Error('开发桥接端点 dataDir 缺失')
  return { url, token, dataDir }
}

type PendingRequest = {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  cleanup: () => void
}

type RequestOptions = {
  timeoutMs?: number
  signal?: AbortSignal
}

export type DirectClient = {
  request<T>(method: string, params?: unknown, options?: RequestOptions): Promise<T>
  close(): void
}

const OPEN_TIMEOUT_MS = 15_000
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000
const SEARCH_REQUEST_TIMEOUT_MS = 45_000
const LONG_REQUEST_TIMEOUT_MS = 300_000
const RECONNECT_DELAY_MS = 300
const RESUME_GAP_MS = 45_000
const RESUME_CHECK_INTERVAL_MS = 10_000

const REQUEST_TIMEOUTS_BY_METHOD: Record<string, number> = {
  'everything.search': SEARCH_REQUEST_TIMEOUT_MS,
  'everything.setup.enableGlobal': LONG_REQUEST_TIMEOUT_MS,
  'everything.setup.applyIndex': LONG_REQUEST_TIMEOUT_MS,
  'everything.runtime.restart': LONG_REQUEST_TIMEOUT_MS,
}

// 读取 message 与文本化异常值都可能遇到异常 getter 或无法转移的宿主对象；
// 这里统一安全降级，保证任意抛出值都能得到稳定文本，绝不反噬错误处理路径。
function safeErrorText(value: unknown): string {
  if (!value) return ''
  try {
    return String(value)
  } catch {
    return ''
  }
}

function readErrorMessage(error: unknown): unknown {
  if (error === null || error === undefined) return undefined
  try {
    return (error as { message?: unknown }).message
  } catch {
    return undefined
  }
}

export function errorMessage(error: unknown, fallback: string): string {
  const fromMessage = safeErrorText(readErrorMessage(error))
  if (fromMessage) return fromMessage
  const fromError = safeErrorText(error)
  return fromError || fallback
}

function requestTimeoutMs(method: string, options?: RequestOptions) {
  const explicit = Number(options?.timeoutMs || 0)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  return REQUEST_TIMEOUTS_BY_METHOD[method] || DEFAULT_REQUEST_TIMEOUT_MS
}

function devEndpointBackend(endpoint: EverythingDevEndpoint): BackendEndpoint {
  return {
    mode: 'direct',
    transport: 'local-websocket',
    url: endpoint.url,
    token: endpoint.token,
    protocolVersion: 1,
  }
}

function endpointUrlWithToken(endpoint: BackendEndpoint): string {
  if (endpoint.mode !== 'direct') throw new Error('后台 endpoint mode 必须是 direct')
  if (endpoint.transport !== 'local-websocket') throw new Error('后台 endpoint transport 必须是 local-websocket')
  if (endpoint.protocolVersion !== 1) throw new Error('后台 endpoint protocolVersion 必须是 1')
  if (!endpoint.url.startsWith('ws://127.0.0.1:')) throw new Error('后台 endpoint 必须绑定 127.0.0.1')
  if (!endpoint.token) throw new Error('后台 endpoint token 缺失')
  const sep = endpoint.url.includes('?') ? '&' : '?'
  return `${endpoint.url}${sep}token=${encodeURIComponent(endpoint.token)}`
}

function waitForOpen(ws: WebSocket) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('后台连接超时')), OPEN_TIMEOUT_MS)
    ws.addEventListener('open', () => {
      clearTimeout(timer)
      resolve()
    }, { once: true })
    ws.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error('后台连接失败'))
    }, { once: true })
  })
}

function installResumeTriggers(onResume: () => void) {
  let lastTick = Date.now()
  const checkResume = () => {
    const now = Date.now()
    if (now - lastTick > RESUME_GAP_MS) onResume()
    lastTick = now
  }
  const timer = window.setInterval(checkResume, RESUME_CHECK_INTERVAL_MS)
  const onVisible = () => { if (document.visibilityState === 'visible') checkResume() }
  const onFocus = () => checkResume()
  const onOnline = () => onResume()
  document.addEventListener('visibilitychange', onVisible)
  window.addEventListener('focus', onFocus)
  window.addEventListener('online', onOnline)
  return () => {
    window.clearInterval(timer)
    document.removeEventListener('visibilitychange', onVisible)
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('online', onOnline)
  }
}

class EverythingDirectClient implements DirectClient {
  private ws: WebSocket | null = null
  private connectPromise: Promise<void> | null = null
  private reconnectTimer: number | null = null
  private seq = 0
  private closed = false
  private readonly pending = new Map<string, PendingRequest>()
  private readonly cleanupResumeTriggers: () => void

  constructor() {
    this.cleanupResumeTriggers = installResumeTriggers(() => this.scheduleReconnect(true))
  }

  open = async (): Promise<void> => {
    await this.ensureConnected()
  }

  request = <T,>(method: string, params?: unknown, options?: RequestOptions): Promise<T> => {
    const signal = options?.signal
    if (signal?.aborted) return Promise.reject(signal.reason)
    const id = `everything-${Date.now()}-${++this.seq}`
    return new Promise<T>((resolve, reject) => {
      let sentTo: WebSocket | null = null
      let timer: ReturnType<typeof setTimeout> | undefined
      const cancel = (reason: unknown) => {
        if (!this.takePending(id)) return
        reject(reason)
        if (method !== 'everything.search' || !sentTo || sentTo.readyState !== WebSocket.OPEN) return
        try {
          sentTo.send(JSON.stringify({ type: 'cancel', id }))
        } catch {
          this.markDisconnected(sentTo, new Error('后台连接已关闭'))
        }
      }
      const onAbort = () => cancel(signal?.reason)
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        cleanup: () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
        },
      })
      signal?.addEventListener('abort', onAbort, { once: true })

      // The connection may still be opening. Never send a request dropped while waiting.
      void this.ensureConnected().then(() => {
        if (!this.pending.has(id)) return
        const active = this.ws
        if (!active || active.readyState !== WebSocket.OPEN) {
          this.markDisconnected(active, new Error('后台连接已关闭'))
          return
        }
        const frame = JSON.stringify({ id, type: 'request', method, params: params ?? {} })
        try {
          active.send(frame)
        } catch {
          this.markDisconnected(active, new Error('后台连接已关闭'))
          return
        }
        sentTo = active
        timer = setTimeout(() => cancel(new Error(`${method} 后台请求超时`)), requestTimeoutMs(method, options))
      }).catch(error => this.takePending(id)?.reject(error))
    })
  }

  close = () => {
    this.closed = true
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer)
    this.cleanupResumeTriggers()
    this.rejectPending(new Error('后台连接已关闭'))
    const ws = this.ws
    this.ws = null
    if (ws && ws.readyState !== WebSocket.CLOSED) ws.close()
  }

  private async ensureConnected(): Promise<void> {
    if (this.closed) throw new Error('后台连接已关闭')
    if (this.ws?.readyState === WebSocket.OPEN) return
    if (this.connectPromise) return this.connectPromise
    this.connectPromise = this.connect()
    try { await this.connectPromise } finally { this.connectPromise = null }
  }

  private async connect(): Promise<void> {
    const endpoint = usesDevEndpointBridge()
      ? devEndpointBackend(await readEverythingDevEndpoint())
      : await invoke<BackendEndpoint>('backend_endpoint')
    const ws = new WebSocket(endpointUrlWithToken(endpoint))
    this.ws = ws
    ws.addEventListener('message', event => {
      if (this.ws === ws) this.handleMessage(event)
    })
    ws.addEventListener('close', () => this.markDisconnected(ws, new Error('后台连接已关闭')))
    ws.addEventListener('error', () => this.markDisconnected(ws, new Error('后台连接异常')))
    try {
      await waitForOpen(ws)
    } catch (error) {
      if (this.ws === ws) this.ws = null
      if (ws.readyState !== WebSocket.CLOSED) ws.close()
      throw error
    }
    if (this.closed || this.ws !== ws) {
      ws.close()
      throw new Error('后台连接已关闭')
    }
  }

  private handleMessage(event: MessageEvent) {
    let frame: any = null
    try { frame = JSON.parse(String(event.data)) } catch { return }
    if (!frame || frame.type !== 'response') return
    const id = String(frame.id || '')
    const entry = this.takePending(id)
    if (!entry) return
    if (frame.ok) entry.resolve(frame.result)
    else entry.reject(new Error(String(frame.error?.message || '后台请求失败')))
  }

  private markDisconnected(ws: WebSocket | null, error: Error) {
    if (ws && this.ws !== ws) return
    this.ws = null
    this.rejectPending(error)
    if (ws && ws.readyState !== WebSocket.CLOSED) ws.close()
    if (!this.closed) this.scheduleReconnect(false)
  }

  private scheduleReconnect(force: boolean) {
    if (this.closed || this.reconnectTimer) return
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null
      void this.reconnect(force).catch(() => {})
    }, RECONNECT_DELAY_MS)
  }

  private async reconnect(force: boolean) {
    if (this.closed) return
    if (force && this.ws) {
      const ws = this.ws
      this.ws = null
      this.rejectPending(new Error('后台连接刷新中'))
      if (ws.readyState !== WebSocket.CLOSED) ws.close()
    }
    await this.ensureConnected()
  }

  private takePending(id: string) {
    const entry = this.pending.get(id)
    if (!entry) return
    this.pending.delete(id)
    entry.cleanup()
    return entry
  }

  private rejectPending(error: Error) {
    for (const id of this.pending.keys()) this.takePending(id)?.reject(error)
  }
}

export async function createDirectClient(): Promise<DirectClient> {
  const client = new EverythingDirectClient()
  try {
    await client.open()
    return client
  } catch (error) {
    client.close()
    throw error
  }
}
