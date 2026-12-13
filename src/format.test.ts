import { describe, expect, it } from 'vitest'
import { formatResultSize } from './format'

describe('搜索结果大小', () => {
  it('目录的零值表示未索引，零字节文件仍显示 0', () => {
    expect(formatResultSize('folder', '0')).toBe('-')
    expect(formatResultSize('file', '0')).toBe('0')
  })

  it.each(['folder', 'file'] as const)('%s 缺失或空值显示占位符，正值保留单位换算', kind => {
    expect(formatResultSize(kind)).toBe('-')
    expect(formatResultSize(kind, '')).toBe('-')
    expect(formatResultSize(kind, '1')).toBe('1 B')
    expect(formatResultSize(kind, '1536')).toBe('1.5 KB')
  })
})
