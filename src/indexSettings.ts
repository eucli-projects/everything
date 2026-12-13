import type { IndexSettings, SetupState } from './types'

type IndexUpdate = SetupState['pendingIndexUpdate']

export const FOLDER_PRESETS = ['node_modules', '.git', 'target'] as const

export const METADATA_INDEXES = [
  { field: 'indexSize', sort: 'fastSizeSort', label: '文件大小' },
  { field: 'indexDateModified', sort: 'fastDateModifiedSort', label: '修改时间' },
] as const

export const FAST_SORTS = [
  ...METADATA_INDEXES.map(({ field, sort, label }) => ({ field: sort, requires: field, label })),
  { field: 'fastPathSort', requires: null, label: '路径' },
] as const

export type IndexSwitch = (typeof METADATA_INDEXES)[number]['field'] | (typeof FAST_SORTS)[number]['field']

export function updateIndexSwitch(settings: IndexSettings, field: IndexSwitch, checked: boolean) {
  const next = { ...settings, [field]: checked }
  for (const { field: index, sort } of METADATA_INDEXES) {
    if (!next[index]) next[sort] = false
  }
  return next
}

export function folderKey(path: string) {
  return path.trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

export function includesFolder(folders: string[], path: string) {
  const key = folderKey(path)
  return folders.some(item => folderKey(item) === key)
}

export function updateFolder(folders: string[], path: string, checked: boolean) {
  if (checked) return includesFolder(folders, path) ? folders : [...folders, path]
  const key = folderKey(path)
  return folders.filter(item => folderKey(item) !== key)
}

export function indexAction(change: IndexUpdate, pending: IndexUpdate): IndexUpdate {
  return pending === 'reindex' ? pending : change || pending
}

export function indexChange(saved: IndexSettings, draft: IndexSettings): IndexUpdate {
  if (saved.excludedFolders.length !== draft.excludedFolders.length ||
      saved.excludedFolders.some(item => !includesFolder(draft.excludedFolders, item))) return 'reindex'
  return hasIndexSwitchChanges(saved, draft) ? 'restart' : ''
}

// A scope change takes precedence in indexChange, but the resource estimate
// also needs to know about simultaneous metadata and sorting changes.
export function hasIndexSwitchChanges(saved: IndexSettings, draft: IndexSettings) {
  return METADATA_INDEXES.some(({ field }) => saved[field] !== draft[field]) ||
    FAST_SORTS.some(({ field }) => saved[field] !== draft[field])
}
