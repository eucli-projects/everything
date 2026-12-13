import * as React from 'react'
import { formatResultSize } from '../format'
import { nextSearchLayout } from '../searchPreferences'
import { pageOffsets } from '../search/searchSession'
import type { SearchLayout, SearchResponse, SearchResult } from '../types'

type SearchPageProps = {
  searching: boolean
  layout: SearchLayout
  page: SearchResponse | null
  onMove: (direction: 'previous' | 'next') => void
  onCycleLayout: () => void
  onOpenPath: (path: string) => void
  onCopyPath: (path: string) => void
  onRevealPath: (path: string) => void
}

type LayoutCopy = {
  label: string
  icon: string
}

const LAYOUT_COPY: Record<SearchLayout, LayoutCopy> = {
  list: { label: '列表', icon: 'L1' },
  compact: { label: '紧凑', icon: 'L2' },
  detail: { label: '详情', icon: 'L3' },
  grid: { label: '网格', icon: 'L4' },
}

function emptyResultText(page: SearchResponse | null, searching: boolean) {
  if (searching) return '正在搜索…'
  if (page) return '没有结果。若刚启用索引，请等 Everything 建库完成后再试。'
  return '输入关键词自动搜索，按 Enter 立即搜索。'
}

function resultCount(page: SearchResponse | null, searching: boolean) {
  if (searching) return '搜索中…'
  if (!page) return ''
  const { offset, total, results } = page
  const range = total > results.length ? `${offset + 1}–${offset + results.length} · ` : ''
  return `${range}共 ${total} 项`
}

function Pagination({ page, searching, onMove }: Pick<SearchPageProps, 'page' | 'searching' | 'onMove'>) {
  if (!page || page.total <= page.limit) return null
  const { previous, next } = pageOffsets(page)
  const current = Math.floor(page.offset / page.limit) + 1
  const pages = Math.ceil(page.total / page.limit)
  return (
    <nav className="everything-pagination" aria-label="搜索结果分页" aria-busy={searching}>
      <button
        type="button" disabled={previous === null} aria-disabled={searching || previous === null}
        title="上一页 (Alt + Page Up)" aria-keyshortcuts="Alt+PageUp" onClick={() => onMove('previous')}
      >上一页</button>
      <span aria-label={`第 ${current} 页，共 ${pages} 页`}>{current} / {pages}</span>
      <button
        type="button" disabled={next === null} aria-disabled={searching || next === null}
        title="下一页 (Alt + Page Down)" aria-keyshortcuts="Alt+PageDown" onClick={() => onMove('next')}
      >下一页</button>
    </nav>
  )
}

function resultKindLabel(kind: SearchResult['kind']) {
  if (kind === 'folder') return 'DIR'
  if (kind === 'file') return 'FILE'
  return 'ITEM'
}

function IconFolder() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18">
      <path fill="currentColor" d="M3 6.75A2.75 2.75 0 0 1 5.75 4h4.08c.73 0 1.43.29 1.94.8l1.2 1.2h5.28A2.75 2.75 0 0 1 21 8.75v8.5A2.75 2.75 0 0 1 18.25 20H5.75A2.75 2.75 0 0 1 3 17.25v-10.5Zm2.75-1.25c-.69 0-1.25.56-1.25 1.25v.75h15v-.75c0-.69-.56-1.25-1.25-1.25h-5.9l-1.64-1.64a1.25 1.25 0 0 0-.88-.36H5.75ZM4.5 9v8.25c0 .69.56 1.25 1.25 1.25h12.5c.69 0 1.25-.56 1.25-1.25V9h-15Z" />
    </svg>
  )
}

function IconCopy() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" width="18" height="18">
      <path fill="currentColor" d="M8 3.75A2.75 2.75 0 0 1 10.75 1h6.5A2.75 2.75 0 0 1 20 3.75v9.5A2.75 2.75 0 0 1 17.25 16h-6.5A2.75 2.75 0 0 1 8 13.25v-9.5Zm2.75-1.25c-.69 0-1.25.56-1.25 1.25v9.5c0 .69.56 1.25 1.25 1.25h6.5c.69 0 1.25-.56 1.25-1.25v-9.5c0-.69-.56-1.25-1.25-1.25h-6.5ZM4 7.75A2.75 2.75 0 0 1 6.75 5H7v1.5h-.25c-.69 0-1.25.56-1.25 1.25v11.5c0 .69.56 1.25 1.25 1.25h8.5c.69 0 1.25-.56 1.25-1.25V19H18v.25A2.75 2.75 0 0 1 15.25 22h-8.5A2.75 2.75 0 0 1 4 19.25V7.75Z" />
    </svg>
  )
}

export function SearchPage(props: SearchPageProps) {
  const {
    searching,
    layout,
    page,
    onMove,
    onCycleLayout,
    onOpenPath,
    onCopyPath,
    onRevealPath,
  } = props
  const currentLayout = LAYOUT_COPY[layout]
  const nextLayoutCopy = LAYOUT_COPY[nextSearchLayout(layout)]

  return (
    <section className="everything-page everything-search-page" aria-label="Everything 搜索">
      <article className="everything-results-region">
        <div className="everything-panel-title-row">
          <div className="everything-results-heading">
            <h2>搜索结果</h2>
            <span className="everything-results-count" role="status">{resultCount(page, searching)}</span>
          </div>
          <div className="everything-results-toolbar">
            <Pagination page={page} searching={searching} onMove={onMove} />
            <button
              type="button"
              className="everything-layout-switch"
              onClick={onCycleLayout}
              aria-label={`当前布局：${currentLayout.label}。点击切换为${nextLayoutCopy.label}`}
              title={`切换为${nextLayoutCopy.label}`}
            >
              <span className="everything-layout-switch-icon" aria-hidden="true">{currentLayout.icon}</span>
              <span>{currentLayout.label}</span>
            </button>
          </div>
        </div>
        {!page?.results.length ? (
          <div className="everything-empty-state">{emptyResultText(page, searching)}</div>
        ) : (
          <div
            key={`${layout}:${page.offset}:${page.limit}:${page.scopePath}:${page.query}`}
            className={`everything-results-list everything-results-layout-${layout}`}
            role="list"
            aria-busy={searching}
          >
            {page.results.map(item => (
              <div className="everything-result-row" role="listitem" key={`${item.fullPath}-${item.modifiedAt}`}>
                <button type="button" className="everything-result-open" onClick={() => onOpenPath(item.fullPath)}>
                  <span className={`everything-result-icon everything-kind-${item.kind}`}>{resultKindLabel(item.kind)}</span>
                  <span className="everything-result-main">
                    <span className="everything-result-name">{item.name}</span>
                    <span className="everything-result-path">{item.path}</span>
                  </span>
                </button>
                <div className="everything-result-meta" aria-label="文件信息">
                  <span>{formatResultSize(item.kind, item.size)}</span>
                  <span>{item.modifiedAt || '-'}</span>
                </div>
                <div className="everything-result-actions" aria-label="文件操作">
                  <button type="button" className="everything-result-action-button" onClick={() => onCopyPath(item.fullPath)} aria-label={`复制 ${item.name}`} title="复制文件">
                    <IconCopy />
                  </button>
                  <button type="button" className="everything-result-action-button" onClick={() => onRevealPath(item.fullPath)} aria-label={`在文件夹中显示 ${item.name}`} title="在文件夹中显示">
                    <IconFolder />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </article>
    </section>
  )
}
