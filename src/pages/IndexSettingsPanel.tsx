import * as React from 'react'
import { FAST_SORTS, FOLDER_PRESETS, includesFolder, indexChange, updateFolder } from '../indexSettings'
import type { IndexSettings, SetupState } from '../types'
import './indexSettings.css'

type Props = {
  state: SetupState
  disabled: boolean
  onPick: () => Promise<string | null>
  onApply: (settings: IndexSettings) => Promise<void>
}

export function IndexSettingsPanel({ state, disabled, onPick, onApply }: Props) {
  const saved = state.index
  const [draft, setDraft] = React.useState(saved)
  const [note, setNote] = React.useState('')
  const [picking, setPicking] = React.useState(false)
  const locked = disabled || picking
  const change = indexChange(saved, draft)
  const pending = state.pendingIndexUpdate
  const rebuild = change === 'reindex' || pending === 'reindex'
  const paths = draft.excludedFolders.filter(item => !FOLDER_PRESETS.some(preset => preset === item))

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
        <legend>额外快速排序</legend>
        <p className="everything-muted">默认关闭以节省内存。仍可按名称和路径搜索，文件大小和修改时间照常显示。</p>
        <div className="everything-index-options">
          {FAST_SORTS.map(({ field, label }) => (
            <label key={field}>
              <input type="checkbox" checked={draft[field]} onChange={e => setDraft({ ...draft, [field]: e.target.checked })} />
              {label}
            </label>
          ))}
        </div>
      </fieldset>
      <fieldset disabled={locked}>
        <legend>排除目录</legend>
        <p className="everything-muted">勾选后，所有磁盘中同名的目录及其内容都不再进入索引。仅排除特定路径，请添加文件夹。</p>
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
      <div className="everything-index-apply">
        <p className="everything-muted" role="status">
          {rebuild ? '将重启本应用的搜索引擎并重建索引。排除项在应用和外部搜索中均不可见，不会删除原文件。'
            : '应用设置会重启本应用的搜索引擎，不会影响其他 Everything 实例。'}
        </p>
        <div className="everything-actions">
          <button type="button" className="everything-setup-primary" disabled={locked || (!change && !pending)}
            onClick={() => void onApply(draft)}>{rebuild ? '应用并重建索引' : '应用并重启'}</button>
          <button type="button" disabled={locked || !change} onClick={() => { setDraft(saved); setNote('') }}>撤销修改</button>
        </div>
      </div>
    </article>
  )
}
