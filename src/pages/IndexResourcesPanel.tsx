import * as React from 'react'
import { analyzeIndexResources, resourceBytes, resourceShare } from '../indexResources'
import type { IndexResourceDraft, IndexStats, IndexStatsQuery } from '../indexResources'
import './indexResources.css'

type Props = IndexResourceDraft & {
  disabled: boolean
  onQuery: IndexStatsQuery
}

type QueryState =
  | { status: 'idle' | 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; stats: IndexStats }

function entries(count: number) {
  return `${count.toLocaleString('zh-CN')} 条`
}

export function IndexResourcesPanel(props: Props) {
  // A request belongs to one draft and one runtime state. Even A → B → A
  // mounts a fresh view, so late responses cannot repopulate the new draft.
  const key = JSON.stringify([props.savedFolders, props.excludedFolders, props.hasOtherChanges, props.disabled])
  return <ResourceRequest key={key} {...props} />
}

function ResourceRequest(props: Props) {
  const [state, setState] = React.useState<QueryState>({ status: 'idle' })
  const loading = state.status === 'loading'

  async function query() {
    const request = { status: 'loading' } as const
    setState(request)
    const finish = (next: QueryState) => setState(current => current === request ? next : current)
    try {
      const stats = await props.onQuery({ excludedFolders: [...props.excludedFolders] })
      finish({ status: 'ready', stats })
    } catch (error) {
      finish({ status: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }

  return (
    <section className="everything-index-resources" aria-label="索引资源统计" aria-busy={loading}>
      <div className="everything-panel-title-row">
        <h3>资源与排除收益</h3>
        <button type="button" disabled={props.disabled || loading} onClick={() => void query()}>
          {loading ? '正在统计…' : state.status === 'idle' ? '统计资源' : '重新统计'}
        </button>
      </div>
      {state.status === 'idle' && (
        <p className="everything-muted">按当前勾选项分析专属实例的索引，不扫描磁盘，也不应用设置。</p>
      )}
      {state.status === 'error' && <p className="everything-error-text" role="alert">统计失败：{state.message}</p>}
      {state.status === 'ready' && <IndexResourceSummary stats={state.stats} draft={props} />}
    </section>
  )
}

export function IndexResourceSummary({ stats, draft }: { stats: IndexStats; draft: IndexResourceDraft }) {
  const { averageBytes, estimatedBytes, share, removed } = analyzeIndexResources(stats, draft)
  const driveList = stats.drives.map(({ root, count }) => `${root} ${entries(count)}`).join(' · ')
  return (
    <div className="everything-resource-summary" role="status">
      <dl className="everything-resource-metrics">
        <div><dt>索引总条数</dt><dd>{entries(stats.totalCount)}</dd></div>
        <div><dt>进程私有工作集</dt><dd>{resourceBytes(stats.privateWorkingSetBytes)}</dd></div>
        <div><dt>平均每条</dt><dd>{resourceBytes(averageBytes)}</dd></div>
      </dl>
      {stats.memoryError && <p className="everything-muted">无法获取私有工作集：{stats.memoryError}</p>}
      <p className="everything-muted">本机固定盘：{stats.drivesError || driveList || '未识别到固定盘'}</p>
      <p className="everything-muted">
        {new Date(stats.sampledAt).toLocaleString('zh-CN')} · 专属实例 {stats.instanceName} · 各项分次取样
      </p>
      {stats.rules.length > 0 ? (
        <>
          <h4>排除项在当前索引中的匹配</h4>
          <ul aria-label="排除项可见条数">
            {stats.rules.map(({ folder, count }) => (
              <li key={folder}>
                <span>{folder}</span>
                <span>{count === null ? '已排除，原条数不可查' : count === 0 ? '当前无匹配' : entries(count)}</span>
              </li>
            ))}
          </ul>
          {share !== null && stats.unionCount !== null && (
            <p className="everything-resource-total">
              去重后匹配 {entries(stats.unionCount)}（{resourceShare(share)}）
              {estimatedBytes !== null && <strong> · 预计节省约 {resourceBytes(estimatedBytes)}</strong>}
            </p>
          )}
          {stats.unionCount === 0 && <p className="everything-muted">当前索引中没有新增匹配项。</p>}
          <p className="everything-muted">只统计当前可见的条目，交叠范围只计一次。已排除的条目无法从索引反推。</p>
        </>
      ) : <p className="everything-muted">未勾选排除目录。</p>}
      {removed && <p className="everything-muted">撤销排除后，重新纳入的条数未知，无法估算净节省。</p>}
      {draft.hasOtherChanges && <p className="everything-muted">排序或元数据设置也有变化，无法估算净节省。</p>}
      {estimatedBytes !== null && (
        <p className="everything-muted">按进程私有工作集 × 去重条数占比估算，包含进程固定开销，不等于实测节省。</p>
      )}
    </div>
  )
}
