import * as React from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import {
  createDirectClient,
  errorMessage,
  isTauriRuntime,
  readEverythingDevEndpoint,
  type DirectClient,
} from './backendClient'
import { OperationBanner } from './components/OperationBanner'
import { SetupConsentDialog } from './components/SetupConsentDialog'
import { TopBar } from './components/TopBar'
import { SearchPage } from './pages/SearchPage'
import { SettingsPage } from './pages/SettingsPage'
import {
  DEFAULT_LAUNCH_INFO,
  DEFAULT_SEARCH_LIMIT,
  type AppPhase,
  type AppView,
  type DataDirStatus,
  type ExternalAccessState,
  type FwLaunchInfo,
  type HealthInfo,
  type IndexSettings,
  type RuntimeStatus,
  type SearchResponse,
  type SearchResult,
  type SetupInfo,
} from './types'
import {
  normalizeSearchLayout,
  normalizeSearchLimit,
  nextSearchLayout,
  SEARCH_LIMIT_MAX,
  SEARCH_LIMIT_MIN,
  SEARCH_LIMIT_STEP,
} from './searchPreferences'
import { UI_OPERATIONS, type UiOperation } from './uiOperations'

type SafeTauriWindow = {
  startDragging: () => Promise<void>
  minimize: () => Promise<void>
  toggleMaximize: () => Promise<void>
}

// 浏览器开发模式下不存在 Tauri 窗口对象：所有窗口动作安全降级为空操作。
function getTauriWindowSafe(): SafeTauriWindow {
  if (!isTauriRuntime()) {
    return {
      startDragging: () => Promise.resolve(),
      minimize: () => Promise.resolve(),
      toggleMaximize: () => Promise.resolve(),
    }
  }
  return getCurrentWindow()
}

const appWindow = getTauriWindowSafe()
const SEARCH_LIMIT_STORAGE_KEY = 'everything.searchLimit'
const SEARCH_LAYOUT_STORAGE_KEY = 'everything.searchLayout'

type FwRuntimeCommandPayload = {
  command?: string
  searchQuery?: string
}

type RunSearchOptions = {
  queryOverride?: string
  scopePathOverride?: string
}

function readStoredSearchLimit() {
  const raw = window.localStorage.getItem(SEARCH_LIMIT_STORAGE_KEY)
  if (!raw) return DEFAULT_SEARCH_LIMIT
  return normalizeSearchLimit(Number(raw))
}

function readStoredSearchLayout() {
  return normalizeSearchLayout(window.localStorage.getItem(SEARCH_LAYOUT_STORAGE_KEY))
}

export function App() {
  const [view, setView] = React.useState<AppView>('search')
  const [launchInfo, setLaunchInfo] = React.useState<FwLaunchInfo>(DEFAULT_LAUNCH_INFO)
  const [initialCommand, setInitialCommand] = React.useState<string | null>(null)
  const [runtimeCommand, setRuntimeCommand] = React.useState<string | null>(null)
  const [status, setStatus] = React.useState<DataDirStatus | null>(null)
  const [health, setHealth] = React.useState<HealthInfo | null>(null)
  const [setup, setSetup] = React.useState<SetupInfo | null>(null)
  const [access, setAccess] = React.useState<ExternalAccessState | null>(null)
  const [accessError, setAccessError] = React.useState<string | null>(null)
  const [client, setClient] = React.useState<DirectClient | null>(null)
  const [query, setQuery] = React.useState('')
  const [searchScopePath, setSearchScopePath] = React.useState('')
  const [searchLimit, setSearchLimit] = React.useState(readStoredSearchLimit)
  const [searchLayout, setSearchLayout] = React.useState(readStoredSearchLayout)
  const [lastSearchedQuery, setLastSearchedQuery] = React.useState('')
  const [results, setResults] = React.useState<SearchResult[]>([])
  const [phase, setPhase] = React.useState<AppPhase>('starting')
  const [operation, setOperation] = React.useState<UiOperation | null>(null)
  const [searching, setSearching] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const readyRef = React.useRef(false)
  const queryRef = React.useRef<HTMLInputElement | null>(null)
  const searchRunIdRef = React.useRef(0)
  const busy = Boolean(operation)
  const setupConsentOpen = Boolean(setup && !setup.configured)

  const markAppReady = React.useCallback(() => {
    if (readyRef.current) return
    readyRef.current = true
    if (!isTauriRuntime()) return
    void invoke('app_ready').catch(() => {})
  }, [])

  const refreshStatus = React.useCallback(async () => {
    let next: DataDirStatus | null = null
    if (isTauriRuntime()) {
      next = await invoke<DataDirStatus>('data_dir_status').catch(() => null)
    } else {
      const endpoint = await readEverythingDevEndpoint().catch(() => null)
      next = endpoint ? { dataDir: endpoint.dataDir, defaultDataDir: endpoint.dataDir, writable: true } : null
    }
    setStatus(next)
    return next
  }, [])

  const refreshBackendState = React.useCallback(async (active: DirectClient) => {
    const [nextHealth, nextSetup] = await Promise.all([
      active.request<HealthInfo>('everything.health'),
      active.request<SetupInfo>('everything.setup.get'),
    ])
    setHealth(nextHealth)
    setSetup(nextSetup)
    return { health: nextHealth, setup: nextSetup }
  }, [])

  const refreshAccess = React.useCallback(async (active: DirectClient) => {
    try {
      const next = await active.request<ExternalAccessState>('everything.access.load')
      setAccess(next)
      setAccessError(null)
    } catch (e) {
      setAccessError(errorMessage(e, '加载外部访问信息失败'))
    }
  }, [])

  const runOperation = React.useCallback(async <T,>(nextOperation: UiOperation, action: () => Promise<T>): Promise<T> => {
    setOperation(nextOperation)
    setError(null)
    try {
      return await action()
    } finally {
      setOperation(null)
    }
  }, [])

  const startRuntimeAfterConnect = React.useCallback(async (active: DirectClient) => {
    await runOperation(UI_OPERATIONS.runtimeStart, async () => {
      await active.request<RuntimeStatus>('everything.runtime.restart')
      await refreshBackendState(active)
    }).catch(e => {
      setError(errorMessage(e, '启动 Everything runtime 失败'))
      void refreshBackendState(active).catch(() => {})
    })
  }, [refreshBackendState, runOperation])

  const connect = React.useCallback(async () => {
    setError(null)
    setPhase('starting')
    client?.close()
    setClient(null)
    try {
      const nextClient = await createDirectClient()
      const state = await refreshBackendState(nextClient)
      setClient(nextClient)
      setPhase('ready')
      await refreshStatus()
      void refreshAccess(nextClient)
      if (state.setup.configured && !state.health.runtime.ready) {
        void startRuntimeAfterConnect(nextClient)
      }
    } catch (e) {
      setPhase('failed')
      setError(errorMessage(e, '启动 Everything 后台失败'))
      await refreshStatus()
    }
  }, [client, refreshBackendState, refreshStatus, refreshAccess, startRuntimeAfterConnect])

  React.useEffect(() => {
    markAppReady()
  }, [markAppReady])

  React.useEffect(() => {
    let cancelled = false
    void (async () => {
      let nextLaunchInfo: FwLaunchInfo = DEFAULT_LAUNCH_INFO
      let nextInitialCommand: string | null = null
      if (isTauriRuntime()) {
        const [launchInfo, initialCommand] = await Promise.all([
          invoke<FwLaunchInfo>('fw_launch_info').catch(() => DEFAULT_LAUNCH_INFO),
          invoke<string | null>('fw_initial_command').catch(() => null),
        ])
        nextLaunchInfo = launchInfo
        nextInitialCommand = initialCommand
      }
      if (cancelled) return
      setLaunchInfo(nextLaunchInfo)
      setInitialCommand(nextInitialCommand)
      if (nextInitialCommand === 'show-setup') setView('settings')
      await refreshStatus()
      if (!cancelled) await connect()
    })()
    return () => {
      cancelled = true
    }
  }, [])

  React.useEffect(() => () => client?.close(), [client])

  const runSearch = React.useCallback(async (options: RunSearchOptions = {}) => {
    if (!client) return
    if (operation) {
      setError(`${operation.title}，完成后再搜索。`)
      return
    }
    if (setup && !setup.configured) {
      setView('settings')
      setError('请先在设置页启用 Everything 全局索引。')
      return
    }
    const nextQuery = options.queryOverride ?? query
    const nextScopePath = options.scopePathOverride ?? searchScopePath
    const trimmed = nextQuery.trim()
    if (!trimmed) {
      searchRunIdRef.current += 1
      setResults([])
      setLastSearchedQuery('')
      setSearching(false)
      return
    }
    const runId = searchRunIdRef.current + 1
    searchRunIdRef.current = runId
    setSearching(true)
    setError(null)
    try {
      const response = await client.request<SearchResponse>('everything.search', { query: trimmed, limit: searchLimit, scopePath: nextScopePath })
      if (searchRunIdRef.current !== runId) return
      setSearchScopePath(response.scopePath || nextScopePath)
      setLastSearchedQuery(response.query)
      setResults(response.results)
    } catch (e) {
      if (searchRunIdRef.current !== runId) return
      setError(errorMessage(e, 'Everything 搜索失败'))
    } finally {
      if (searchRunIdRef.current === runId) setSearching(false)
    }
  }, [client, operation, query, searchLimit, searchScopePath, setup])

  const handleRuntimeCommand = React.useCallback((payload: FwRuntimeCommandPayload = {}) => {
    const command = String(payload.command || '').trim()
    if (!command) return
    setRuntimeCommand(command)
    if (command === 'show-setup') {
      setView('settings')
      return
    }
    if (command === 'open-search' || command === 'focus-query') {
      setView('search')
      window.setTimeout(() => queryRef.current?.focus(), 0)
      return
    }
    if (command === 'publish') {
      const nextQuery = typeof payload.searchQuery === 'string' ? payload.searchQuery : ''
      setView('search')
      setQuery(nextQuery)
      window.setTimeout(() => queryRef.current?.focus(), 0)
      if (nextQuery.trim()) {
        void runSearch({ queryOverride: nextQuery })
        return
      }
      searchRunIdRef.current += 1
      setResults([])
      setSearching(false)
      setLastSearchedQuery('')
    }
  }, [runSearch])

  React.useEffect(() => {
    if (!isTauriRuntime()) return
    let unlisten: (() => void) | null = null
    let cancelled = false
    void listen<FwRuntimeCommandPayload>('fw-app-command', event => {
      handleRuntimeCommand(event.payload)
    })
      .then(nextUnlisten => {
        if (cancelled) nextUnlisten()
        else unlisten = nextUnlisten
      })
      .catch(() => {})
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [handleRuntimeCommand])

  const runTopbarSearch = React.useCallback(() => {
    setView('search')
    void runSearch()
  }, [runSearch])

  const clearQuery = React.useCallback(() => {
    searchRunIdRef.current += 1
    setQuery('')
    setResults([])
    setLastSearchedQuery('')
    setSearching(false)
    setError(null)
    window.setTimeout(() => queryRef.current?.focus(), 0)
  }, [])

  const pickFolder = React.useCallback(() => {
    return invoke<string | null>('pick_search_folder').catch(e => {
      setError(errorMessage(e, '选择文件夹失败'))
      return null
    })
  }, [])

  const pickSearchScope = React.useCallback(async () => {
    const picked = await pickFolder()
    if (!picked) return
    setView('search')
    setSearchScopePath(picked)
    if (query.trim()) void runSearch({ scopePathOverride: picked })
    else window.setTimeout(() => queryRef.current?.focus(), 0)
  }, [pickFolder, query, runSearch])

  const clearSearchScope = React.useCallback(() => {
    setSearchScopePath('')
    if (query.trim()) void runSearch({ scopePathOverride: '' })
    else window.setTimeout(() => queryRef.current?.focus(), 0)
  }, [query, runSearch])

  const updateSearchLimit = React.useCallback((value: number) => {
    const next = normalizeSearchLimit(value)
    setSearchLimit(next)
    window.localStorage.setItem(SEARCH_LIMIT_STORAGE_KEY, String(next))
  }, [])

  const cycleSearchLayout = React.useCallback(() => {
    setSearchLayout(current => {
      const next = nextSearchLayout(current)
      window.localStorage.setItem(SEARCH_LAYOUT_STORAGE_KEY, next)
      return next
    })
  }, [])

  const enableGlobal = React.useCallback(async () => {
    if (!client) return
    await runOperation(UI_OPERATIONS.globalSetup, async () => {
      const next = await client.request<SetupInfo>('everything.setup.enableGlobal')
      setSetup(next)
      await refreshBackendState(client)
      setView('search')
      window.setTimeout(() => queryRef.current?.focus(), 0)
    }).catch(e => {
      setError(errorMessage(e, '启用 Everything 全局索引失败'))
    })
  }, [client, refreshBackendState, runOperation])

  const applyIndex = React.useCallback(async (settings: IndexSettings) => {
    if (!client || operation) return
    await runOperation(UI_OPERATIONS.applyIndex, async () => {
      // Invalidate earlier responses before switching to a different search scope.
      searchRunIdRef.current += 1
      setSearching(false)
      setResults([])
      setLastSearchedQuery('')
      try {
        const updated = await client.request<SetupInfo>('everything.setup.applyIndex', settings)
        setSetup(updated)
      } catch (e) {
        setError(errorMessage(e, '应用索引设置失败'))
      }
      await refreshBackendState(client)
    }).catch(e => setError(errorMessage(e, '刷新索引状态失败')))
  }, [client, operation, refreshBackendState, runOperation])

  const restartRuntime = React.useCallback(async () => {
    if (!client) return
    await runOperation(UI_OPERATIONS.runtimeRestart, async () => {
      await client.request<RuntimeStatus>('everything.runtime.restart')
      await refreshBackendState(client)
    }).catch(e => {
      setError(errorMessage(e, '重启 Everything runtime 失败'))
    })
  }, [client, refreshBackendState, runOperation])

  const openPath = React.useCallback(async (path: string) => {
    if (!client) return
    await client.request('everything.openPath', { path }).catch(e => setError(errorMessage(e, '打开文件失败')))
  }, [client])

  const copyPath = React.useCallback(async (path: string) => {
    if (!client) return
    await client.request('everything.copyPath', { path }).catch(e => setError(errorMessage(e, '复制文件失败')))
  }, [client])

  const revealPath = React.useCallback(async (path: string) => {
    if (!client) return
    await client.request('everything.revealPath', { path }).catch(e => setError(errorMessage(e, '打开所在位置失败')))
  }, [client])

  const saveAccessPort = React.useCallback(async (port: number) => {
    if (!client) throw new Error('后台未连接')
    const next = await client.request<ExternalAccessState>('everything.access.savePort', { port })
    setAccess(next)
    setAccessError(null)
  }, [client])

  const createAccessKey = React.useCallback(async (name: string) => {
    if (!client) throw new Error('后台未连接')
    const next = await client.request<ExternalAccessState>('everything.access.createKey', { name })
    setAccess(next)
    setAccessError(null)
  }, [client])

  const updateAccessKey = React.useCallback(async (key: string, name: string) => {
    if (!client) throw new Error('后台未连接')
    const next = await client.request<ExternalAccessState>('everything.access.updateKey', { key, name })
    setAccess(next)
    setAccessError(null)
  }, [client])

  const deleteAccessKey = React.useCallback(async (key: string) => {
    if (!client) throw new Error('后台未连接')
    const next = await client.request<ExternalAccessState>('everything.access.deleteKey', { key })
    setAccess(next)
    setAccessError(null)
  }, [client])

  const copyText = React.useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
    } catch (e) {
      setError(errorMessage(e, '复制失败'))
    }
  }, [])

  const hideToTray = React.useCallback(async () => {
    if (!isTauriRuntime()) return
    await invoke('hide_to_tray')
  }, [])

  return (
    <main className="everything-app">
      <TopBar
        view={view}
        phase={phase}
        query={query}
        searchScopePath={searchScopePath}
        queryRef={queryRef}
        searching={searching}
        busy={busy}
        clientReady={Boolean(client)}
        onViewChange={setView}
        onQueryChange={setQuery}
        onClearQuery={clearQuery}
        onPickSearchScope={() => void pickSearchScope()}
        onClearSearchScope={clearSearchScope}
        onSearch={runTopbarSearch}
        onStartDrag={() => appWindow.startDragging()}
        standalone={launchInfo.standalone}
        onMinimize={() => appWindow.minimize()}
        onToggleMaximize={() => appWindow.toggleMaximize()}
        onCloseToTray={hideToTray}
      />

      <div className="everything-main">
        <OperationBanner operation={operation} />
        {view === 'settings' ? (
          <SettingsPage
            status={status}
            health={health}
            setup={setup}
            busy={busy}
            clientReady={Boolean(client)}
            initialCommand={initialCommand}
            runtimeCommand={runtimeCommand}
            searchLimit={searchLimit}
            searchLimitRange={{ min: SEARCH_LIMIT_MIN, max: SEARCH_LIMIT_MAX, step: SEARCH_LIMIT_STEP }}
            access={access}
            accessError={accessError}
            onPickIndexFolder={pickFolder}
            onApplyIndex={applyIndex}
            onEnableGlobal={enableGlobal}
            onRestartRuntime={restartRuntime}
            onSearchLimitChange={updateSearchLimit}
            onSaveAccessPort={saveAccessPort}
            onCreateAccessKey={createAccessKey}
            onUpdateAccessKey={updateAccessKey}
            onDeleteAccessKey={deleteAccessKey}
            onCopyText={text => void copyText(text)}
          />
        ) : (
          <SearchPage
            searching={searching}
            layout={searchLayout}
            results={results}
            lastSearchedQuery={lastSearchedQuery}
            onCycleLayout={cycleSearchLayout}
            onOpenPath={path => void openPath(path)}
            onCopyPath={path => void copyPath(path)}
            onRevealPath={path => void revealPath(path)}
          />
        )}
      </div>

      {error ? <section className="everything-error-card" role="alert">{error}</section> : null}
      <SetupConsentDialog
        open={setupConsentOpen}
        busy={Boolean(operation?.key === 'globalSetup')}
        clientReady={Boolean(client)}
        error={error}
        onAuthorize={enableGlobal}
      />
    </main>
  )
}
