import * as React from 'react'
import {
  FAST_SORTS, FOLDER_PRESETS, METADATA_INDEXES, hasIndexSwitchChanges, includesFolder,
  indexAction, indexChange, updateFolder, updateIndexSwitch,
  type IndexSwitch,
} from '../indexSettings'
import type { IndexStatsQuery } from '../indexResources'
import type { IndexSettings, SetupState } from '../types'
import { IndexResourcesPanel } from './IndexResourcesPanel'
import './indexSettings.css'

type Props = {
  state: SetupState
  disabled: boolean
  onPick: () => Promise<string | null>
  onApply: (settings: IndexSettings) => Promise<void>
  onQueryStats: IndexStatsQuery
}

export function IndexSettingsPanel({ state, disabled, onPick, onApply, onQueryStats }: Props) {
  const saved = state.index
  const [draft, setDraft] = React.useState(saved)
  const [note, setNote] = React.useState('')
  const [picking, setPicking] = React.useState(false)
  const locked = disabled || picking
  const change = indexChange(saved, draft)
  const pending = state.pendingIndexUpdate
  const action = indexAction(change, pending)
  const rebuild = action === 'reindex'
  const paths = draft.excludedFolders.filter(item => !FOLDER_PRESETS.some(preset => preset === item))

  function setSwitch(field: IndexSwitch, checked: boolean) {
    setDraft(current => updateIndexSwitch(current, field, checked))
  }

  function setFolder(path: string, checked: boolean) {
    setNote('')
    setDraft(current => ({ ...current, excludedFolders: updateFolder(current.excludedFolders, path, checked) }))
  }

  async function addFolder() {
    setPicking(true)
    setNote('')
    try {
      const path = await onPick()
      if (!path) return
      if (includesFolder(draft.excludedFolders, path)) setNote('此文件夹已在排除列表中。')
      else setFolder(path, true)
    } finally {
      setPicking(false)
    }
  }

  return (
    <article className="everything-panel everything-index-panel" aria-label="索引与内存">
      <div className="everything-panel-title-row">
        <h2>索引与内存</h2>
        <span>{change ? '尚未保存' : pending ? '待应用' : '已应用'}</span>
      </div>
      <fieldset disabled={locked}>
        <legend>元数据索引</legend>
        <p className="everything-muted">默认开启。关闭可节省内存，不会缩小搜索范围，但按相应字段大范围筛选或排序可能明显变慢。最近变更索引始终开启。</p>
        <div className="everything-index-options">
          {METADATA_INDEXES.map(({ field, label }) => (
            <label key={field}>
              <input type="checkbox" aria-label={`索引${label}`} checked={draft[field]} onChange={e => setSwitch(field, e.target.checked)} />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset disabled={locked}>
        <legend>额外快速排序</legend>
        <p className="everything-muted">默认关闭以节省内存。关闭某项元数据索引时，对应的快速排序会同时取消并禁用。</p>
        <div className="everything-index-options">
          {FAST_SORTS.map(({ field, label, requires }) => (
            <label key={field}>
              <input type="checkbox" aria-label={`${label}快速排序`} checked={draft[field]}
                disabled={requires !== null && !draft[requires]} onChange={e => setSwitch(field, e.target.checked)} />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset disabled={locked}>
        <legend>排除目录</legend>
        <p className="everything-muted">默认不排除任何目录。勾选后，所有磁盘中同名的目录及其内容都不再出现在应用和外部搜索中，不会删除原文件。仅排除指定路径，请添加文件夹。</p>
        <div className="everything-index-options">
          {FOLDER_PRESETS.map(name => (
            <label key={name}>
              <input type="checkbox" checked={includesFolder(draft.excludedFolders, name)} onChange={e => setFolder(name, e.target.checked)} />
              {name}
            </label>
          ))}
        </div>
        {paths.length > 0 && (
          <ul className="everything-index-paths" aria-label="排除的指定文件夹">
            {paths.map(path => (
              <li key={path}>
                <span>{path}</span>
                <button type="button" disabled={locked} aria-label={`取消排除 ${path}`} onClick={() => setFolder(path, false)}>取消排除</button>
              </li>
            ))}
          </ul>
        )}
        <button type="button" disabled={locked} onClick={() => void addFolder()}>＋ 添加排除文件夹</button>
        {note && <p className="everything-muted" role="status">{note}</p>}
      </fieldset>
      {pending ? (
        <p className="everything-muted">索引设置尚未生效，应用后可统计资源。</p>
      ) : (
        <IndexResourcesPanel
          savedFolders={saved.excludedFolders}
          excludedFolders={draft.excludedFolders}
          hasOtherChanges={hasIndexSwitchChanges(saved, draft)}
          disabled={locked}
          onQuery={onQueryStats}
        />
      )}
      <div className="everything-index-apply">
        <p className="everything-muted" role="status">
          {rebuild ? '排除范围变更需要重启本应用的搜索引擎并重建索引。重建期间搜索暂不可用。'
            : pending && !change ? '设置将在下次启动本应用的搜索引擎时生效，也可点击“应用并重启”立即应用。'
            : '修改元数据索引或快速排序只需重启本应用的搜索引擎，不影响其他 Everything 实例。'}
        </p>
        <div className="everything-actions">
          <button type="button" className="everything-setup-primary" disabled={locked || !action}
            onClick={() => void onApply(draft)}>{rebuild ? '应用并重建索引' : '应用并重启'}</button>
          <button type="button" disabled={locked || !change} onClick={() => { setDraft(saved); setNote('') }}>撤销修改</button>
        </div>
      </div>
    </article>
  )
}
