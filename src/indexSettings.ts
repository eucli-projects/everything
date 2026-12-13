import type { IndexSettings } from './types'

export const FOLDER_PRESETS = ['node_modules', '.git', 'target'] as const

export const FAST_SORTS = [
  { field: 'fastSizeSort', label: '大小' },
  { field: 'fastDateModifiedSort', label: '修改时间' },
  { field: 'fastPathSort', label: '路径' },
] as const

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

export function indexChange(saved: IndexSettings, draft: IndexSettings) {
  if (saved.excludedFolders.length !== draft.excludedFolders.length ||
      saved.excludedFolders.some(item => !includesFolder(draft.excludedFolders, item))) return 'reindex'
  return FAST_SORTS.some(({ field }) => saved[field] !== draft[field]) ? 'restart' : ''
}
