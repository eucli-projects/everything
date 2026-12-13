import { describe, expect, it } from 'vitest'
import { FAST_SORTS, includesFolder, indexAction, indexChange, updateFolder, updateIndexSwitch } from './indexSettings'
import type { IndexSettings } from './types'

const saved: IndexSettings = {
  indexSize: true, indexDateModified: true,
  fastPathSort: false, fastSizeSort: false, fastDateModifiedSort: false,
  excludedFolders: ['.git', 'D:\\Workspace, 测试'],
}

describe('索引设置', () => {
  it('忽略路径大小写、斜杠与选择顺序，保留真实路径', () => {
    expect(updateFolder(saved.excludedFolders, 'd:/workspace, 测试/', true)).toBe(saved.excludedFolders)
    expect(includesFolder(saved.excludedFolders, 'D:\\Workspace, 测试子目录')).toBe(false)
    expect(indexChange(saved, { ...saved, excludedFolders: ['d:/workspace, 测试', '.git'] })).toBe('')
  })

  for (const [field, sort] of [
    ['indexSize', 'fastSizeSort'],
    ['indexDateModified', 'fastDateModifiedSort'],
  ] as const) {
    it(`关闭 ${field} 只清除并锁定 ${sort}，重新开启不恢复快速排序`, () => {
      const original = { ...saved, fastPathSort: true, fastSizeSort: true, fastDateModifiedSort: true }
      const off = updateIndexSwitch(original, field, false)
      expect(off).toEqual({ ...original, [field]: false, [sort]: false })
      expect(original[sort]).toBe(true)
      expect(FAST_SORTS.find(option => option.field === sort)?.requires).toBe(field)
      expect(updateIndexSwitch(off, sort, true)).toEqual(off)
      const on = updateIndexSwitch(off, field, true)
      expect(on).toEqual({ ...original, [sort]: false })
      expect(indexChange(original, off)).toBe('restart')
      expect(indexChange(off, on)).toBe('restart')
      expect(indexChange(original, on)).toBe('restart')
      expect(indexChange(original, updateIndexSwitch(on, sort, true))).toBe('')
    })
  }

  it('关闭两项元数据不改变搜索范围或路径排序能力', () => {
    const off = updateIndexSwitch(updateIndexSwitch(saved, 'indexSize', false), 'indexDateModified', false)
    expect(off).toEqual({ ...saved, indexSize: false, indexDateModified: false })
    expect(indexChange(saved, off)).toBe('restart')
    expect(indexChange(off, off)).toBe('')
    expect(FAST_SORTS.find(option => option.field === 'fastPathSort')?.requires).toBeNull()
    expect(indexChange(off, updateIndexSwitch(off, 'fastPathSort', true))).toBe('restart')
  })

  it('待应用设置允许原样重试，元数据变更不能覆盖尚未完成的范围重建', () => {
    expect(indexAction('', '')).toBe('')
    expect(indexAction('', 'restart')).toBe('restart')
    expect(indexAction('', 'reindex')).toBe('reindex')
    const changed = updateIndexSwitch(saved, 'indexSize', false)
    const metadata = indexChange(saved, changed)
    expect(indexAction(metadata, '')).toBe('restart')
    expect(indexAction(metadata, 'reindex')).toBe('reindex')
    const combined = indexChange(saved, { ...changed, excludedFolders: [] })
    expect(indexAction(combined, 'restart')).toBe('reindex')
  })

  it('修改任一排序仅重启，新增或取消排除都需要重建', () => {
    for (const { field } of FAST_SORTS) expect(indexChange(saved, { ...saved, [field]: true })).toBe('restart')
    const folders = updateFolder(saved.excludedFolders, 'target', true)
    expect(indexChange(saved, { ...saved, excludedFolders: folders })).toBe('reindex')
    expect(indexChange(saved, { ...saved, excludedFolders: [] })).toBe('reindex')
    expect(updateFolder(folders, 'target', false)).toEqual(saved.excludedFolders)
  })
})
