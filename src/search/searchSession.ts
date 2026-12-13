import type { SearchRequest, SearchResponse } from '../types'

export type SearchState = {
  query: string
  scopePath: string
  limit: number
  page: SearchResponse | null
  searching: boolean
}

type LoadPage = (request: SearchRequest, signal: AbortSignal) => Promise<SearchResponse>
type Schedule = (run: () => void) => () => void

export function pageOffsets({ offset, limit, total }: SearchResponse) {
  return {
    previous: offset > 0 ? Math.max(0, offset - limit) : null,
    next: offset + limit < total ? offset + limit : null,
  }
}

// Text, scope and page size identify a result set. Changing any of them invalidates
// the old page synchronously, before the next debounce interval even starts.
export class SearchSession {
  private state: SearchState
  private readonly listeners = new Set<() => void>()
  private readonly schedule: Schedule
  private readonly reportError: (error: unknown) => void
  private load: LoadPage | null = null
  private composing = false
  private unschedule: (() => void) | null = null
  private active: { offset: number; controller: AbortController } | null = null

  constructor(limit: number, schedule: Schedule, reportError: (error: unknown) => void) {
    this.state = { query: '', scopePath: '', limit, page: null, searching: false }
    this.schedule = schedule
    this.reportError = reportError
  }

  snapshot = () => this.state

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private update(change: Partial<SearchState>) {
    this.state = { ...this.state, ...change }
    for (const listener of this.listeners) listener()
  }

  // Host commands can arrive before startup completes or while settings are open.
  // Only the latest input is eligible when the search view becomes available.
  attach(load: LoadPage) {
    this.load = load
    if (!this.unschedule && (!this.state.page || this.state.searching)) this.submit()
    return () => {
      this.load = null
      this.pause()
    }
  }

  private stop() {
    this.unschedule?.()
    this.unschedule = null
    this.active?.controller.abort()
    this.active = null
  }

  pause = () => {
    this.stop()
    this.composing = false
    if (this.state.searching) this.update({ searching: false })
  }

  invalidate = () => {
    this.stop()
    this.update({ page: null, searching: false })
  }

  setLimit(limit: number) {
    if (limit === this.state.limit) return
    this.stop()
    this.update({ limit, page: null, searching: false })
  }

  beginComposition = () => {
    this.composing = true
    this.invalidate()
  }

  endComposition = (query: string) => {
    if (!this.composing) return
    this.composing = false
    this.replaceQuery(query, true)
  }

  edit = (query: string) => {
    // WebView can emit the final input event on either side of compositionend.
    if (query === this.state.query) return
    if (query.trim() === this.state.query.trim()) {
      this.update({ query })
      return
    }
    this.replaceQuery(query, true)
  }

  publish = (query: string) => {
    this.composing = false
    if (query.trim() && query.trim() === this.state.query.trim()) {
      this.update({ query })
      this.submit()
      return
    }
    this.replaceQuery(query, false)
  }

  private replaceQuery(query: string, debounce: boolean) {
    this.stop()
    this.reportError(null)
    const ready = !this.composing && Boolean(query.trim())
    this.update({ query, page: null, searching: ready })
    if (!ready) return
    if (debounce) this.unschedule = this.schedule(this.submit)
    else this.submit()
  }

  setScope = (scopePath: string) => {
    if (scopePath === this.state.scopePath) return
    this.stop()
    this.update({ scopePath, page: null, searching: false })
    this.submit()
  }

  submit = () => {
    if (this.composing) return
    void this.run(0)
  }

  move = (direction: 'previous' | 'next') => {
    const { page, searching } = this.state
    if (!page || searching) return
    const offset = pageOffsets(page)[direction]
    if (offset !== null) void this.run(offset)
  }

  private async run(offset: number): Promise<void> {
    const { query, scopePath, limit } = this.state
    if (!query.trim() || this.active?.offset === offset) return
    this.stop()
    if (!this.load) {
      this.update({ searching: true })
      return
    }
    const controller = new AbortController()
    this.active = { offset, controller }
    this.reportError(null)
    this.update({ searching: true })
    try {
      const page = await this.load({ query: query.trim(), scopePath, limit, offset }, controller.signal)
      if (controller.signal.aborted) return
      if (!Number.isSafeInteger(page.total) || page.total < 0 || !Number.isSafeInteger(page.offset) || page.offset < 0) {
        throw new Error('后台返回的搜索分页信息无效')
      }
      // Files may disappear between pages. Seek strictly backwards to the last
      // available page rather than displaying a positive total with no rows.
      if (offset > 0 && page.total > 0 && offset >= page.total) {
        this.active = null
        return this.run(Math.floor((page.total - 1) / limit) * limit)
      }
      this.active = null
      this.update({
        scopePath: page.scopePath || scopePath,
        page: page.total === 0 ? { ...page, offset: 0 } : page,
        searching: false,
      })
    } catch (error) {
      if (controller.signal.aborted) return
      this.active = null
      this.update({ searching: false })
      this.reportError(error)
    }
  }
}
