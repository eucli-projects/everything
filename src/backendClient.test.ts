import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDirectClient, type DirectClient } from './backendClient'

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async () => ({
    mode: 'direct', transport: 'local-websocket', protocolVersion: 1,
    url: 'ws://127.0.0.1:1234', token: 'test',
  }),
}))

class TestSocket extends EventTarget {
  static current: TestSocket
  static OPEN = 1
  static CLOSED = 3
  readyState = TestSocket.OPEN
  frames: { type: string; id: string; method?: string }[] = []

  constructor() {
    super()
    TestSocket.current = this
    void Promise.resolve().then(() => this.dispatchEvent(new Event('open')))
  }

  send(raw: string) {
    this.frames.push(JSON.parse(raw))
  }

  reply(id: string, result: unknown) {
    const data = JSON.stringify({ type: 'response', id, ok: true, result })
    this.dispatchEvent(new MessageEvent('message', { data }))
  }

  close() {
    this.readyState = TestSocket.CLOSED
    this.dispatchEvent(new Event('close'))
  }
}

let client: DirectClient

beforeEach(async () => {
  vi.useFakeTimers()
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    __TAURI_INTERNALS__: {}, setInterval, clearInterval, setTimeout, clearTimeout,
  }))
  vi.stubGlobal('document', new EventTarget())
  vi.stubGlobal('WebSocket', TestSocket)
  client = await createDirectClient()
})

afterEach(() => {
  client.close()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('直接连接的搜索撤销', () => {
  it('发送前已中止或等待连接时中止，不发请求或取消帧', async () => {
    const socket = TestSocket.current
    const controller = new AbortController()
    const options = { signal: controller.signal }
    const waiting = client.request('everything.search', {}, options)
    controller.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    await expect(client.request('everything.search', {}, options)).rejects.toMatchObject({ name: 'AbortError' })
    expect(socket.frames).toEqual([])
  })

  it('发出后按原 ID 取消且仅一次，迟到响应不影响并发查询，已完成请求不再发送取消', async () => {
    const socket = TestSocket.current
    const old = new AbortController()
    const current = new AbortController()
    const first = client.request('everything.search', {}, { signal: old.signal })
    const second = client.request('everything.search', {}, { signal: current.signal })
    await Promise.resolve()
    const [a, b] = socket.frames
    expect(a.id).not.toBe(b.id)
    old.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    expect(socket.frames[2]).toEqual({ type: 'cancel', id: a.id })
    socket.reply(a.id, 'late')
    socket.reply(b.id, 'ok')
    await expect(second).resolves.toBe('ok')
    current.abort()
    vi.advanceTimersByTime(60_000)
    expect(socket.frames).toHaveLength(3)
  })

  it('仅超时的搜索发取消帧，普通方法不被远程取消，连接关闭时清理计时器', async () => {
    const socket = TestSocket.current
    const timed = client.request('everything.search', {}, { timeoutMs: 10 })
    const normal = client.request('everything.health', {}, { timeoutMs: 10 })
    const pending = client.request('everything.search')
    await Promise.resolve()
    vi.advanceTimersByTime(10)
    await expect(timed).rejects.toThrow('超时')
    await expect(normal).rejects.toThrow('超时')
    expect(socket.frames.slice(3)).toEqual([{ type: 'cancel', id: socket.frames[0].id }])
    client.close()
    await expect(pending).rejects.toThrow('连接已关闭')
    expect(vi.getTimerCount()).toBe(0)
  })
})
