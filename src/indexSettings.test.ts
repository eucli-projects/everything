import { describe, expect, it } from 'vitest'
import { FAST_SORTS, includesFolder, indexChange, updateFolder } from './indexSettings'
import type { IndexSettings } from './types'

const saved: IndexSettings = {
  fastPathSort: false, fastSizeSort: false, fastDateModifiedSort: false,
  excludedFolders: ['.git', 'D:\\Workspace, 测试'],
}

describe('索引设置', () => {
  it('忽略路径大小写、斜杠与选择顺序，保留真实路径', () => {
    expect(updateFolder(saved.excludedFolders, 'd:/workspace, 测试/', true)).toBe(saved.excludedFolders)
    expect(includesFolder(saved.excludedFolders, 'D:\\Workspace, 测试子目录')).toBe(false)
    expect(indexChange(saved, { ...saved, excludedFolders: ['d:/workspace, 测试', '.git'] })).toBe('')
  })

  it('修改任一排序仅重启，新增或取消排除都需要重建', () => {
    for (const { field } of FAST_SORTS) expect(indexChange(saved, { ...saved, [field]: true })).toBe('restart')
    const folders = updateFolder(saved.excludedFolders, 'target', true)
    expect(indexChange(saved, { ...saved, excludedFolders: folders })).toBe('reindex')
    expect(indexChange(saved, { ...saved, excludedFolders: [] })).toBe('reindex')
    expect(updateFolder(folders, 'target', false)).toEqual(saved.excludedFolders)
  })
})
