import { useEffect, useMemo, useRef, useState } from 'react'
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query'
import { API_BASE_URL } from '@/config'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import type { MessageListItem } from '@/hooks/useOpenCode'
import { searchMessages, reindexMessages, expandMessage, type MessageSearchHit, type MessageExpandRow } from '@/api/search'
import { groupSearchHits } from '@opencode-webui/shared/lib/searchTurns'
import { SelectedExportButtons } from '@/components/session/SelectedExportButtons'
import { formatChatTime } from '@/lib/chatTime'

interface SessionJumpDialogProps {
  open: boolean
  onClose: () => void
  sessionId: string | undefined
  onJump: (messageID: string) => void
}

interface TurnRowData {
  key: string
  userId: string
  text: string
  created: number
  respOnly: boolean
  messageIds: string[]
  lastText: string | null
  hits: MessageSearchHit[]
}

interface TurnCacheEntry {
  last?: string | null
  detail?: MessageExpandRow[]
}

const ENTRY_PAGE = 100
const SEARCH_PAGE = 50

function rowsFromFullMessages(messages: Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }>): MessageExpandRow[] {
  return messages.map((m, idx) => {
    const parts = Array.isArray(m.parts) ? m.parts : []
    const chunks: string[] = []
    for (const p of parts) {
      if (p.type === 'text' && typeof p.text === 'string') chunks.push(p.text)
      else if (p.type === 'tool') {
        const state = (p.state ?? {}) as { output?: string; metadata?: { output?: string }; title?: string }
        chunks.push(`[tool:${String(p.tool ?? 'tool')}] ${state.output ?? state.metadata?.output ?? state.title ?? ''}`.trim())
      } else if (p.type === 'file') chunks.push('[file]')
    }
    return {
      messageId: String(m.info.id ?? ''),
      role: String(m.info.role ?? 'unknown'),
      turnIndex: idx,
      ts: Number((m.info.time as { created?: number } | undefined)?.created ?? 0),
      text: chunks.join('\n'),
    }
  })
}

export function SessionJumpDialog({ open, onClose, sessionId, onJump }: SessionJumpDialogProps) {
  const [q, setQ] = useState('')
  const needle = q.trim()
  const queryClient = useQueryClient()
  const sentinelRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) {
      queryClient.removeQueries({ queryKey: ['message-list-pages'] })
      queryClient.removeQueries({ queryKey: ['message-search-pages'] })
    }
  }, [open, queryClient])

  const [indexReady, setIndexReady] = useState(false)
  const lastSessionRef = useRef<string | null>(null)
  const lastSyncRef = useRef(0)
  useEffect(() => {
    if (!open || !sessionId) return
    const switched = lastSessionRef.current !== sessionId
    lastSessionRef.current = sessionId
    if (switched) setQ('')
    const fresh = Date.now() - lastSyncRef.current < 60_000 && !switched
    if (fresh) {
      setIndexReady(true)
      return
    }
    if (switched) setIndexReady(false)
    let cancelled = false
    void reindexMessages(sessionId)
      .catch(() => {})
      .finally(() => {
        if (cancelled) return
        lastSyncRef.current = Date.now()
        setIndexReady(true)
      })
    return () => { cancelled = true }
  }, [open, sessionId])

  const entryPages = useInfiniteQuery({
    queryKey: ['message-list-pages', sessionId],
    queryFn: async ({ pageParam, signal }) => {
      const params = new URLSearchParams({
        role: 'user',
        limit: String(ENTRY_PAGE),
        offset: String(pageParam),
        order: 'asc',
      })
      const res = await fetch(`${API_BASE_URL}/api/session-messages/${sessionId!}/list?${params.toString()}`, { signal })
      if (!res.ok) throw new Error('Failed to load message list')
      return (await res.json()) as { total: number; items: MessageListItem[] }
    },
    initialPageParam: 0,
    getNextPageParam: (last, allPages) =>
      last.items.length === ENTRY_PAGE ? allPages.length * ENTRY_PAGE : undefined,
    enabled: open && !!sessionId && needle.length === 0,
    staleTime: 15_000,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  })

  const searchPages = useInfiniteQuery({
    queryKey: ['message-search-pages', sessionId, needle],
    queryFn: async ({ pageParam, signal }) =>
      await searchMessages({ q: needle, k: SEARCH_PAGE, offset: pageParam, sessionId: sessionId!, signal }),
    initialPageParam: 0,
    getNextPageParam: (last, allPages) => last.hasMore ? allPages.length * SEARCH_PAGE : undefined,
    enabled: open && !!sessionId && needle.length > 0 && indexReady,
    staleTime: 15_000,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  })

  const entryItems = useMemo(
    () => entryPages.data?.pages.flatMap((p) => p.items) ?? [],
    [entryPages.data],
  )
  const searchHits = useMemo(() => {
    const seen = new Set<string>()
    const hits: MessageSearchHit[] = []
    for (const page of searchPages.data?.pages ?? []) {
      for (const h of page.hits) {
        if (!h.messageId || seen.has(h.messageId)) continue
        seen.add(h.messageId)
        hits.push(h)
      }
    }
    return hits
  }, [searchPages.data])

  const isBusy = entryPages.isLoading || searchPages.isLoading || entryPages.isFetchingNextPage || searchPages.isFetchingNextPage
  const total = needle.length === 0
    ? (entryPages.data?.pages[0]?.total ?? 0)
    : (searchPages.data?.pages[0]?.total ?? 0)

  const searchRows = useMemo<TurnRowData[]>(() => {
    if (needle.length === 0) return []
    return groupSearchHits(searchHits).map((g) => {
      const hits = g.hitIndexes.map((i) => searchHits[i]!).filter(Boolean)
      const tuRef = hits.find((h) => h.turnUser)?.turnUser
      const tuHit = hits.find((h) => h.role === 'user')
      const last = hits.find((h) => h.turnLast)?.turnLast ?? null
      return {
        key: g.key,
        userId: tuRef?.messageId ?? tuHit?.messageId ?? hits[0]?.messageId ?? g.key,
        text: tuRef?.text ?? tuHit?.snippet ?? hits[0]?.snippet ?? '(empty)',
        created: hits[0]?.ts ?? 0,
        respOnly: hits.length > 0 && hits.every((h) => h.role !== 'user'),
        messageIds: [...new Set([
          ...(tuRef?.messageId ? [tuRef.messageId] : []),
          ...(tuHit?.messageId ? [tuHit.messageId] : []),
          ...hits.map((h) => h.messageId),
        ])],
        lastText: last?.text ?? null,
        hits,
      }
    })
  }, [needle, searchHits])

  const entryRows = useMemo<TurnRowData[]>(() => needle.length === 0
    ? entryItems.map((m) => ({
        key: `${sessionId}:${m.id}`,
        userId: m.id,
        text: m.preview,
        created: m.created,
        respOnly: false,
        messageIds: [m.id],
        lastText: null,
        hits: [],
      }))
    : [], [needle, entryItems, sessionId])

  const rows = needle.length === 0 ? entryRows : searchRows
  const [selectedTurnIds, setSelectedTurnIds] = useState<Set<string>>(new Set())
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [rangeMode, setRangeMode] = useState(false)
  const [rangeStart, setRangeStart] = useState<string | null>(null)
  const [expandedKey, setExpandedKey] = useState<string | null>(null)
  const [detailKey, setDetailKey] = useState<string | null>(null)
  const [loadingKey, setLoadingKey] = useState<string | null>(null)
  const [, setCacheVersion] = useState(0)
  const turnCache = useRef(new Map<string, TurnCacheEntry>())

  useEffect(() => {
    setSelectedTurnIds(new Set())
    setSelectedIds(new Set())
    setRangeMode(false)
    setRangeStart(null)
    setExpandedKey(null)
    setDetailKey(null)
    turnCache.current.clear()
  }, [sessionId])

  useEffect(() => {
    if (!open) turnCache.current.clear()
  }, [open])

  const hasNext = needle.length === 0 ? entryPages.hasNextPage : searchPages.hasNextPage
  const fetchNext = needle.length === 0 ? entryPages.fetchNextPage : searchPages.fetchNextPage
  const isFetchingNext = needle.length === 0 ? entryPages.isFetchingNextPage : searchPages.isFetchingNextPage
  useEffect(() => {
    const el = sentinelRef.current
    if (!open || !el || !hasNext || isFetchingNext || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) void fetchNext()
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [open, hasNext, isFetchingNext, fetchNext])

  const toggleTurnSelection = (row: TurnRowData): void => {
    if (selectedTurnIds.has(row.userId)) {
      setSelectedTurnIds((prev) => {
        const next = new Set(prev)
        next.delete(row.userId)
        return next
      })
      setSelectedIds((prev) => {
        const next = new Set(prev)
        for (const id of row.messageIds) next.delete(id)
        return next
      })
      return
    }
    setSelectedTurnIds((prev) => new Set(prev).add(row.userId))
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const id of row.messageIds) next.delete(id)
      return next
    })
  }

  const toggleIndividual = (id: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const loadLast = async (row: TurnRowData): Promise<void> => {
    const cached = turnCache.current.get(row.key)
    if (cached?.last !== undefined) return
    if (needle.length > 0 && row.lastText !== null) {
      turnCache.current.set(row.key, { ...cached, last: row.lastText })
      setCacheVersion((v) => v + 1)
      return
    }
    setLoadingKey(row.key)
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/session-messages/${sessionId!}/turn?user=${encodeURIComponent(row.userId)}&mode=last`,
      )
      if (!res.ok) throw new Error('turn load failed')
      const data = await res.json() as { text?: string }
      turnCache.current.set(row.key, { ...cached, last: data.text ?? '' })
      setCacheVersion((v) => v + 1)
    } catch {
      turnCache.current.set(row.key, { ...cached, last: '' })
      setCacheVersion((v) => v + 1)
    } finally {
      setLoadingKey(null)
    }
  }

  const loadDetail = async (row: TurnRowData): Promise<void> => {
    const cached = turnCache.current.get(row.key)
    if (cached?.detail) return
    setLoadingKey(row.key)
    try {
      let rows: MessageExpandRow[]
      if (needle.length > 0) {
        const firstId = row.messageIds.find((id) => id !== row.userId) ?? row.userId
        const d = await expandMessage(firstId, 20)
        const sorted = [...d.rows].sort((a, b) => a.turnIndex - b.turnIndex)
        const startIdx = sorted.findIndex((r) => r.messageId === row.userId)
        const from = startIdx >= 0 ? startIdx : 0
        const out: MessageExpandRow[] = []
        for (let i = from; i < sorted.length; i++) {
          const r = sorted[i]!
          if (i > from && r.role === 'user') break
          out.push(r)
        }
        rows = out.length > 0 ? out : sorted
      } else {
        const res = await fetch(
          `${API_BASE_URL}/api/session-messages/${sessionId!}/turn?user=${encodeURIComponent(row.userId)}&mode=full`,
        )
        if (!res.ok) throw new Error('turn detail failed')
        const data = await res.json() as { messages?: Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }> }
        rows = rowsFromFullMessages(data.messages ?? [])
      }
      turnCache.current.set(row.key, { ...cached, detail: rows })
      setCacheVersion((v) => v + 1)
    } catch {
      turnCache.current.set(row.key, { ...cached, detail: [] })
      setCacheVersion((v) => v + 1)
    } finally {
      setLoadingKey(null)
    }
  }

  const handleRowClick = (row: TurnRowData): void => {
    if (rangeMode) {
      if (rangeStart == null) {
        setRangeStart(row.key)
        return
      }
      const a = rows.findIndex((r) => r.key === rangeStart)
      const b = rows.findIndex((r) => r.key === row.key)
      if (a === -1 || b === -1) {
        setRangeStart(row.key)
        return
      }
      const [from, to] = a <= b ? [a, b] : [b, a]
      setSelectedTurnIds((prev) => {
        const next = new Set(prev)
        for (let i = from; i <= to; i++) next.add(rows[i]!.userId)
        return next
      })
      setRangeStart(null)
      setRangeMode(false)
      return
    }
    if (expandedKey === row.key) {
      setExpandedKey(null)
      setDetailKey(null)
      return
    }
    setExpandedKey(row.key)
    setDetailKey(null)
    void loadLast(row)
  }

  const cacheOf = (key: string): TurnCacheEntry => turnCache.current.get(key) ?? {}
  const selectedCount = selectedTurnIds.size + selectedIds.size

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent
        className="max-w-lg max-h-[80vh] flex flex-col"
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <DialogTitle>Search / Go to message{total > 0 ? ` (${total})` : ''}</DialogTitle>
        <div className="flex items-center gap-2">
          <span className="text-[11px] text-muted-foreground">
            {rangeMode
              ? (rangeStart ? '종료점을 누르세요' : '시작점을 누르세요')
              : selectedCount > 0 ? `${selectedCount}개 선택됨` : '행 클릭: 펼치기 · 체크: 턴 선택'}
          </span>
          <span className="flex-1" />
          <button
            onClick={() => { setRangeMode((v) => !v); setRangeStart(null) }}
            title="범위 선택: 시작 행 → 종료 행"
            className={`text-[11px] px-2 py-1 rounded border ${rangeMode ? 'border-primary bg-primary/10 text-primary' : 'border-input hover:bg-accent text-muted-foreground'}`}
          >
            범위 선택{rangeMode ? (rangeStart ? ' (종료점…)' : ' (시작점…)') : ''}
          </button>
          {selectedCount > 0 && (
            <button
              onClick={() => { setSelectedTurnIds(new Set()); setSelectedIds(new Set()) }}
              className="text-[11px] px-2 py-1 rounded hover:bg-accent text-muted-foreground"
            >
              선택 해제
            </button>
          )}
          <SelectedExportButtons
            ids={[...selectedIds]}
            turnIds={[...selectedTurnIds]}
            sessionId={sessionId ?? undefined}
            title={sessionId ? `선택 출력 ${selectedCount}개` : undefined}
          />
        </div>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search (content · user / assistant)…"
          autoFocus
          className="h-8 px-2 rounded-md bg-muted/40 border border-border text-xs focus:border-primary focus:outline-none"
        />
        <div className="overflow-y-auto min-h-0 flex-1 -mx-1 px-1">
          {isBusy && rows.length === 0 && (
            <div className="text-xs text-muted-foreground py-6 text-center">Loading…{total > 0 ? ` (${total})` : ''}</div>
          )}
          {!indexReady && needle.length > 0 && (
            <div className="text-xs text-muted-foreground py-6 text-center">Indexing…</div>
          )}
          {!isBusy && rows.length === 0 && (
            <div className="text-xs text-muted-foreground py-6 text-center">No messages found</div>
          )}
          {rows.map((row) => {
            const cache = cacheOf(row.key)
            const checked = selectedTurnIds.has(row.userId)
            const partial = !checked && row.messageIds.some((id) => selectedIds.has(id))
            return (
              <TurnRow
                key={row.key}
                row={row}
                checked={checked}
                partial={partial}
                rangeStart={rangeMode && rangeStart === row.key}
                expanded={expandedKey === row.key}
                lastText={cache.last ?? null}
                detailOpen={detailKey === row.key}
                detailLoading={loadingKey === row.key}
                detailRows={cache.detail ?? null}
                onCheck={() => toggleTurnSelection(row)}
                onToggleExpand={() => handleRowClick(row)}
                onToggleDetail={() => {
                  if (detailKey === row.key) setDetailKey(null)
                  else {
                    setDetailKey(row.key)
                    void loadDetail(row)
                  }
                }}
                onJump={() => onJump(row.userId)}
                onIndividualCheck={toggleIndividual}
                selectedIds={selectedIds}
              />
            )
          })}
          <div ref={sentinelRef} className="h-1" />
          {isFetchingNext && rows.length > 0 && (
            <div className="w-full text-center px-2 py-2 text-xs text-muted-foreground">Loading…</div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function TurnRow({ row, checked, partial, rangeStart, expanded, lastText, detailOpen, detailLoading, detailRows, onCheck, onToggleExpand, onToggleDetail, onJump, onIndividualCheck, selectedIds }: {
  row: TurnRowData
  checked: boolean
  partial: boolean
  rangeStart: boolean
  expanded: boolean
  lastText: string | null
  detailOpen: boolean
  detailLoading: boolean
  detailRows: MessageExpandRow[] | null
  onCheck: () => void
  onToggleExpand: () => void
  onToggleDetail: () => void
  onJump: () => void
  onIndividualCheck: (id: string) => void
  selectedIds: Set<string>
}) {
  return (
    <div
      data-testid="jump-turn-row"
      data-turn-key={row.key}
      onClick={onToggleExpand}
      className={`w-full text-left px-2 py-1.5 rounded-md hover:bg-accent cursor-pointer ${checked || partial ? 'bg-primary/5 ring-1 ring-primary/30' : ''} ${rangeStart ? 'ring-1 ring-primary/60 bg-primary/10' : ''}`}
    >
      <div className="flex items-baseline gap-2">
        <input
          type="checkbox"
          checked={checked}
          data-indeterminate={partial ? 'true' : undefined}
          onChange={onCheck}
          onClick={(e) => e.stopPropagation()}
          className="h-3.5 w-3.5 shrink-0 accent-primary"
          title="선택 (이 턴 전체)"
        />
        <span className="text-[10px] font-medium w-14 shrink-0 text-blue-500">You</span>
        <span className="text-xs truncate flex-1">{row.text || '(empty)'}</span>
        {row.respOnly && (
          <span className="text-[10px] rounded bg-amber-500/15 text-amber-500 px-1 shrink-0" title="검색어가 응답에만 있어 속한 턴을 보여줍니다">응답에서 일치</span>
        )}
        {row.created ? (
          <span className="text-[10px] text-muted-foreground shrink-0">{formatChatTime(row.created)}</span>
        ) : null}
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onJump() }}
          className="text-[10px] px-1.5 py-0.5 rounded border border-input hover:bg-accent text-muted-foreground shrink-0"
          title="이 메시지로 이동"
        >
          이동
        </button>
      </div>
      {expanded && (
        <div className="mt-1.5 ml-6 rounded bg-muted/30 p-2 text-xs" data-testid="jump-turn-last">
          {lastText ? (
            <div className="whitespace-pre-wrap break-words">{lastText}</div>
          ) : (
            <div className="text-muted-foreground">{detailLoading ? '불러오는 중…' : '아직 응답 없음'}</div>
          )}
          <div className="mt-1.5 flex gap-1">
            <button
              type="button"
              data-testid="jump-turn-detail-btn"
              onClick={(e) => { e.stopPropagation(); onToggleDetail() }}
              className="text-[11px] px-2 py-0.5 rounded border border-input hover:bg-accent text-muted-foreground"
            >
              {detailOpen ? '상세 닫기' : detailLoading ? '불러오는 중…' : '상세'}
            </button>
          </div>
        </div>
      )}
      {expanded && detailOpen && (
        <div className="mt-1.5 ml-6 max-h-64 overflow-y-auto rounded border border-input bg-background/90 p-2 space-y-1.5" data-testid="jump-turn-detail">
          {(detailRows ?? []).map((r) => (
            <div key={r.messageId} className="text-xs">
              <div className="flex gap-2 text-[10px] text-muted-foreground mb-0.5">
                {r.role !== 'user' ? (
                  <input
                    type="checkbox"
                    checked={selectedIds.has(r.messageId)}
                    onChange={() => onIndividualCheck(r.messageId)}
                    onClick={(e) => e.stopPropagation()}
                    className="h-3 w-3 accent-primary"
                    title="이 메시지만 선택"
                  />
                ) : null}
                <span>{r.role}</span>
                <span>#{r.turnIndex}</span>
              </div>
              <div className="whitespace-pre-wrap break-words">{r.text || '(empty)'}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
