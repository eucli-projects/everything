import { describe, expect, it } from 'vitest'
import type { SearchRequest, SearchResponse } from '../types'
import { pageOffsets, SearchSession } from './searchSession'

type Request = {
  params: SearchRequest
  signal: AbortSignal
  finish: (total: number) => Promise<void>
  fail: (message: string) => Promise<void>
}

function fixture() {
  const queued = new Set<() => void>()
  const errors: unknown[] = []
  const requests: Request[] = []
  const search = new SearchSession(20, run => {
    queued.add(run)
    return () => queued.delete(run)
  }, error => {
    if (error !== null) errors.push(error)
  })
  // Deliberately ignore abort in the fake backend: stale results and errors
  // must be harmless even when they have already crossed the wire.
  const attach = () => search.attach((params, signal) => new Promise<SearchResponse>((resolve, reject) => {
    requests.push({
      params,
      signal,
      async finish(total) {
        const length = Math.max(0, Math.min(params.limit, total - params.offset))
        const results = Array.from({ length }, (_, i) => ({
          name: String(i), path: '', fullPath: String(i), kind: 'file' as const, size: '1', modifiedAt: '',
        }))
        resolve({ ...params, total, results })
        await Promise.resolve()
      },
      async fail(message) {
        reject(new Error(message))
        await Promise.resolve()
      },
    })
  }))
  const detach = attach()
  const flush = () => { for (const run of [...queued]) run() }
  return { search, flush, queued, requests, errors, attach, detach }
}

describe('即时搜索', () => {
  it('连续输入只保留最后一次，Enter 立即执行且与计时器、进行中的同一搜索去重', () => {
    const { search, queued, requests, flush } = fixture()
    search.edit('f')
    search.edit('foo ')
    expect(queued.size).toBe(1)
    expect(requests).toHaveLength(0)
    search.submit()
    search.submit()
    flush()
    expect(queued.size).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].params).toEqual({ query: 'foo', scopePath: '', offset: 0, limit: 20 })
  })

  it('合成开始即撤销旧搜索，合成中输入和回车都不查询，结束与末次 input 合并', () => {
    const { search, requests, flush } = fixture()
    search.publish('old')
    search.beginComposition()
    expect(requests[0].signal.aborted).toBe(true)
    search.edit('zhong')
    search.submit()
    flush()
    expect(requests).toHaveLength(1)
    search.endComposition('中')
    search.edit('中')
    flush()
    expect(requests.map(r => r.params.query)).toEqual(['old', '中'])
  })

  it('新输入即中止在途请求；仅接纳最新结果，忽略迟到的成功和失败', async () => {
    const { search, requests, errors, flush } = fixture()
    search.publish('a')
    search.edit('b')
    expect(requests[0].signal.aborted).toBe(true)
    flush()
    search.publish('c')
    await requests[0].finish(10)
    expect(search.snapshot()).toMatchObject({ searching: true, page: null })
    await requests[2].finish(0)
    await requests[1].fail('过期错误')
    expect(search.snapshot()).toMatchObject({ searching: false, page: { query: 'c', total: 0, results: [] } })
    expect(errors).toEqual([])
    search.submit()
    await requests[3].fail('本次失败')
    expect(errors).toEqual([new Error('本次失败')])
    expect(search.snapshot().searching).toBe(false)
  })

  it.each(['清空', '设置', '卸载', '修改索引'])('%s 会撤销排队和在途搜索', async action => {
    const { search, requests, detach, flush } = fixture()
    function cancel() {
      if (action === '清空') search.publish('')
      if (action === '设置') search.pause()
      if (action === '卸载') detach()
      if (action === '修改索引') search.invalidate()
    }
    search.publish('a')
    cancel()
    expect(requests[0].signal.aborted).toBe(true)
    await requests[0].finish(100)
    expect(search.snapshot()).toMatchObject({ searching: false, page: null })
    search.edit('b')
    cancel()
    flush()
    expect(requests).toHaveLength(1)
    expect(search.snapshot().searching).toBe(false)
  })

  it('宿主在连接前或设置页发布，仅执行最新查询，空白发布清空结果', async () => {
    const { search, requests, attach, detach } = fixture()
    detach()
    search.publish('first')
    search.publish('second')
    expect(requests).toHaveLength(0)
    const pause = attach()
    expect(requests.map(r => r.params.query)).toEqual(['second'])
    await requests[0].finish(1)
    pause()
    search.publish('second')
    attach()
    expect(requests).toHaveLength(2)
    search.publish('  ')
    expect(requests[1].signal.aborted).toBe(true)
    expect(search.snapshot()).toMatchObject({ page: null, searching: false })
  })
})

describe('搜索分页', () => {
  it('前后翻页按保存的上限移动，整页和非整页都不会越过尾页', async () => {
    const { search, requests } = fixture()
    search.publish('name')
    await requests[0].finish(41)
    search.move('previous')
    search.move('next')
    search.move('next')
    expect(requests).toHaveLength(2)
    await requests[1].finish(41)
    search.move('next')
    await requests[2].finish(41)
    const last = search.snapshot().page!
    expect(last.results).toHaveLength(1)
    expect(pageOffsets(last)).toEqual({ previous: 20, next: null })
    search.move('next')
    search.move('previous')
    await requests[3].finish(40)
    search.move('next')
    expect(requests.map(r => r.params.offset)).toEqual([0, 20, 40, 20])
  })

  it('范围切换立即替换排队与翻页请求；调整上限后重新从 0 开始', async () => {
    const { search, requests, flush, detach, attach } = fixture()
    search.edit('name')
    search.setScope('D:/工作')
    flush()
    expect(requests).toHaveLength(1)
    expect(requests[0].params.scopePath).toBe('D:/工作')
    await requests[0].finish(100)
    search.move('next')
    search.setScope('')
    expect(requests[1].signal.aborted).toBe(true)
    expect(requests[2].params).toMatchObject({ scopePath: '', offset: 0 })
    await requests[2].finish(100)
    await requests[1].finish(2)
    expect(search.snapshot().scopePath).toBe('')
    detach()
    search.setLimit(60)
    attach()
    expect(requests[3].params).toMatchObject({ offset: 0, limit: 60 })
  })

  it('翻页时命中缩减则回到有效末页，全部消失时退回空首页', async () => {
    const { search, requests } = fixture()
    search.publish('name')
    await requests[0].finish(100)
    search.move('next')
    await requests[1].finish(100)
    search.move('next')
    await requests[2].finish(22)
    expect(requests[3].params.offset).toBe(20)
    await requests[3].finish(22)
    expect(search.snapshot().page?.results).toHaveLength(2)
    search.move('previous')
    await requests[4].finish(22)
    search.move('next')
    await requests[5].finish(0)
    expect(search.snapshot().page).toMatchObject({ offset: 0, total: 0, results: [] })
    search.move('next')
    expect(requests).toHaveLength(6)
  })
})
