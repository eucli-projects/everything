import { formatSize } from './format'
import { includesFolder } from './indexSettings'

export type IndexStats = {
  instanceName: string
  sampledAt: string
  totalCount: number
  privateWorkingSetBytes: number | null
  memoryError?: string
  drives: { root: string; count: number }[]
  drivesError?: string
  rules: { folder: string; count: number | null }[]
  unionCount: number | null
}

export type IndexStatsQuery = (params: { excludedFolders: string[] }) => Promise<IndexStats>

export type IndexResourceDraft = {
  savedFolders: string[]
  excludedFolders: string[]
  hasOtherChanges: boolean
}

export function analyzeIndexResources(stats: IndexStats, draft: IndexResourceDraft) {
  const { privateWorkingSetBytes: bytes, totalCount, unionCount } = stats
  const removed = draft.savedFolders.some(folder => !includesFolder(draft.excludedFolders, folder))
  const averageBytes = bytes !== null && bytes > 0 && totalCount > 0 ? bytes / totalCount : null
  // Rule counts overlap. Only the engine's union of *visible* entries can be
  // used, and it tells us nothing about entries that would be restored.
  const share = unionCount !== null && unionCount > 0 && unionCount <= totalCount ? unionCount / totalCount : null
  const estimatedBytes = !removed && !draft.hasOtherChanges && share !== null && bytes !== null && bytes > 0
    ? bytes * share : null
  return { averageBytes, share, estimatedBytes, removed }
}

export function resourceBytes(bytes: number | null) {
  if (bytes === null || bytes <= 0) return '不可用'
  return bytes < 1 ? '< 1 B' : formatSize(String(Math.round(bytes)))
}

export function resourceShare(share: number) {
  return share < 0.0001 ? '< 0.01%' : `${(share * 100).toFixed(2)}%`
}
