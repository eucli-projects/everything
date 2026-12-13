import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { analyzeIndexResources, resourceBytes, resourceShare } from './indexResources'
import type { IndexResourceDraft, IndexStats } from './indexResources'
import { IndexResourceSummary } from './pages/IndexResourcesPanel'
import { IndexSettingsPanel } from './pages/IndexSettingsPanel'
import { FAST_SORTS, METADATA_INDEXES, hasIndexSwitchChanges, indexChange } from './indexSettings'
import type { SetupState } from './types'

const draft: IndexResourceDraft = {
  savedFolders: ['.git'],
  excludedFolders: ['.git', 'target', 'Z:/work'],
  hasOtherChanges: false,
}

const stats: IndexStats = {
  instanceName: 'sample-instance',
  sampledAt: '2026-12-12T10:00:00Z',
  totalCount: 400,
  privateWorkingSetBytes: 40960,
  drives: [{ root: 'Z:', count: 350 }],
  rules: [
    { folder: '.git', count: null },
    { folder: 'target', count: 80 },
    { folder: 'Z:/work', count: 70 },
  ],
  unionCount: 100,
}

describe('索引资源统计', () => {
  const state: SetupState = {
    index: {
      excludedFolders: ['.git'], indexSize: true, indexDateModified: true,
      fastPathSort: false, fastDateModifiedSort: false, fastSizeSort: false,
    },
    pendingIndexUpdate: '', schemaVersion: 1, mode: 'global', instanceName: stats.instanceName,
    serviceName: 'test', runtimeVersion: '1.4', runtimeSha256: 'test', updatedAt: stats.sampledAt,
  }

  it('索引页挂载不请求；重建或重启待生效时不能以保存值为基线', () => {
    const onQueryStats = vi.fn(async () => stats)
    const render = (pendingIndexUpdate: SetupState['pendingIndexUpdate']) => renderToStaticMarkup(
      <IndexSettingsPanel state={{ ...state, pendingIndexUpdate }} disabled={false}
        onQueryStats={onQueryStats} onPick={async () => null} onApply={async () => undefined} />,
    )
    expect(render('')).toContain('统计资源</button>')
    for (const pending of ['restart', 'reindex'] as const) {
      const html = render(pending)
      expect(html).toContain('设置尚未生效')
      expect(html).not.toContain('统计资源</button>')
    }
    expect(onQueryStats).not.toHaveBeenCalled()
  })

  it('每一个开关变化都单独抑制净收益，即使同时新增排除导致动作只显示重建', () => {
    const saved = state.index
    for (const { field } of [...FAST_SORTS, ...METADATA_INDEXES]) {
      const switched = { ...saved, [field]: !saved[field] }
      expect(hasIndexSwitchChanges(saved, switched)).toBe(true)
      const combined = { ...switched, excludedFolders: draft.excludedFolders }
      expect(indexChange(saved, combined)).toBe('reindex')
      const hasOtherChanges = hasIndexSwitchChanges(saved, combined)
      expect(analyzeIndexResources(stats, { ...draft, hasOtherChanges }).estimatedBytes).toBeNull()
    }
    expect(hasIndexSwitchChanges(saved, { ...saved, excludedFolders: draft.excludedFolders })).toBe(false)
  })

  it('只按引擎去重并集估算，明确内存口径和样本限制', () => {
    expect(analyzeIndexResources(stats, draft)).toEqual({
      averageBytes: 102.4, share: 0.25, estimatedBytes: 10240, removed: false,
    })
    const html = renderToStaticMarkup(<IndexResourceSummary stats={stats} draft={draft} />)
    for (const text of ['进程私有工作集', 'Z: 350 条', '已排除，原条数不可查', '去重后匹配 100 条', '10.0 KB', '不等于实测']) {
      expect(html).toContain(text)
    }
    expect(html).not.toContain('150 条')
  })

  it('撤销排除、排序或元数据变化时仍可看可见条目，但不承诺净节省', () => {
    for (const change of [{ savedFolders: ['.git', 'node_modules'] }, { hasOtherChanges: true }]) {
      const changed = { ...draft, ...change }
      const result = analyzeIndexResources(stats, changed)
      expect(result.estimatedBytes).toBeNull()
      expect(result.share).toBe(0.25)
      const html = renderToStaticMarkup(<IndexResourceSummary stats={stats} draft={changed} />)
      expect(html).toContain('无法估算净节省')
      expect(html).not.toContain('预计节省')
    }
    expect(analyzeIndexResources(stats, { ...draft, savedFolders: ['.GIT', 'z:/WORK/'] }).removed).toBe(false)
  })

  it('只撤销而不新增时不声称节省为零', () => {
    const html = renderToStaticMarkup(
      <IndexResourceSummary stats={{ ...stats, rules: [], unionCount: null }} draft={{ ...draft, excludedFolders: [] }} />,
    )
    expect(html).toContain('重新纳入的条数未知')
    expect(html).not.toContain('预计节省')
  })

  it('缺少私有工作集时解释原因，保留总条数、各盘和去重命中数', () => {
    const unavailable = { ...stats, privateWorkingSetBytes: null, memoryError: '权限不足' }
    expect(analyzeIndexResources(unavailable, draft).averageBytes).toBeNull()
    const html = renderToStaticMarkup(<IndexResourceSummary stats={unavailable} draft={draft} />)
    for (const text of ['权限不足', '400 条', 'Z: 350 条', '去重后匹配 100 条']) expect(html).toContain(text)
    expect(html).not.toContain('预计节省')
  })

  it('不可见、空索引和矛盾采样不产生虚假数字，极小的有效比例不舍入到零', () => {
    for (const change of [
      { totalCount: 0 }, { privateWorkingSetBytes: 0 }, { unionCount: null },
      { unionCount: 0 }, { unionCount: -1 }, { unionCount: 401 },
    ]) {
      expect(analyzeIndexResources({ ...stats, ...change }, draft).estimatedBytes).toBeNull()
    }
    expect(resourceBytes(null)).toBe('不可用')
    expect(resourceBytes(0.4)).toBe('< 1 B')
    expect(resourceShare(1 / 1000000)).toBe('< 0.01%')
  })
})
