import { useEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { API_BASE_URL } from '@/config'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import type { MessageListItem } from '@/hooks/useOpenCode'
import { searchMessages, reindexMessages, expandMessage, type MessageSearchHit, type MessageExpandRow } from '@/api/search'
import { toggleTurn } from '@/lib/turnSelection'
import { groupSearchHits, groupTurnItems, idsInRangeWithTurns, sliceTurnRows } from '@opencode-webui/shared/lib/searchTurns'
import { SelectedExportButtons } from '@/components/session/SelectedExportButtons'
import { formatChatTime } from '@/lib/chatTime'

interface SessionJumpDialogProps {
  open: boolean
  onClose: () => void
  sessionId: string | undefined
  onJump: (messageID: string) => void
}

const ENTRY_PAGE = 100
const SEARCH_PAGE = 50
const EMPTY_TEXT = '내용 없음'

const cx = (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(' ')

export function SessionJumpDialog({ open, onClose, sessionId, onJump }: SessionJumpDialogProps) {
  const [q, setQ] = useState('')
  const needle = q.trim()
  const queryClient = useQueryClient()
  useEffect(() => {
    if (!open) {
      queryClient.removeQueries({ queryKey: ['message-list-all'] })
      queryClient.removeQueries({ queryKey: ['message-search-all'] })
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

  const { data: entryAll, isLoading: entryLoading, isFetching: entryFetching } = useQuery({
    queryKey: ['message-list-all', sessionId],
    queryFn: async ({ signal }) => {
      const items: MessageListItem[] = []
      let total = 0
      let offset = 0
      for (;;) {
        const params = new URLSearchParams({ limit: String(ENTRY_PAGE), offset: String(offset), order: 'asc' })
        const res = await fetch(`${API_BASE_URL}/api/session-messages/${sessionId!}/list?${params.toString()}`, { signal })
        if (!res.ok) throw new Error('Failed to load message list')
        const page = (await res.json()) as { total: number; items: MessageListItem[] }
        total = page.total
        const seen = new Set(items.map((m) => m.id))
        const fresh = page.items.filter((m) => !seen.has(m.id))
        items.push(...fresh)
        if (items.length >= total || fresh.length === 0) break
        offset += ENTRY_PAGE
      }
      return { total, items }
    },
    enabled: open && !!sessionId && needle.length === 0,
    staleTime: 15_000,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const entryItems = useMemo(() => entryAll?.items ?? [], [entryAll])
  const entryTotal = entryAll?.total ?? 0

  const { data: searchAll, isLoading: searchLoading, isFetching: searchFetching } = useQuery({
    queryKey: ['message-search-all', sessionId, needle],
    queryFn: async ({ signal }) => {
      const hits: MessageSearchHit[] = []
      const seen = new Set<string>()
      let offset = 0
      let total = 0
      for (;;) {
        const page = await searchMessages({ q: needle, k: SEARCH_PAGE, offset, sessionId: sessionId!, signal })
        total = page.total
        let added = 0
        for (const h of page.hits) {
          if (!h.messageId || seen.has(h.messageId)) continue
          seen.add(h.messageId)
          hits.push(h)
          added++
        }
        if (!page.hasMore || added === 0) break
        offset += SEARCH_PAGE
      }
      return { total, hits }
    },
    enabled: open && !!sessionId && needle.length > 0 && indexReady,
    staleTime: 15_000,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const searchItems = useMemo(() => searchAll?.hits ?? [], [searchAll])
  const total = needle.length === 0 ? entryTotal : (searchAll?.total ?? 0)

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [rangeMode, setRangeMode] = useState(false)
  const [rangeStart, setRangeStart] = useState<string | null>(null)
  const [expandedTurnKey, setExpandedTurnKey] = useState<string | null>(null)
  const [expandedEntryKeys, setExpandedEntryKeys] = useState<Set<string>>(new Set())
  const [entryLoadingIds, setEntryLoadingIds] = useState<Set<string>>(new Set())
  const [entryAllIds, setEntryAllIds] = useState<Set<string>>(new Set())
  const [detailTurnKey, setDetailTurnKey] = useState<string | null>(null)
  const [detailLoadingKey, setDetailLoadingKey] = useState<string | null>(null)
  const detailCache = useRef(new Map<string, MessageExpandRow[]>())
  const entryTurnCache = useRef(new Map<string, MessageExpandRow[]>())
  const entryLoadingRef = useRef(new Set<string>())
  useEffect(() => {
    setSelectedIds(new Set())
    setRangeMode(false)
    setRangeStart(null)
    setExpandedTurnKey(null)
    setExpandedEntryKeys(new Set())
    setEntryLoadingIds(new Set())
    setEntryAllIds(new Set())
    setDetailTurnKey(null)
    entryTurnCache.current.clear()
    entryLoadingRef.current.clear()
  }, [sessionId])

  const visibleIds = useMemo(() => {
    return needle.length === 0
      ? entryItems.map((m) => m.id)
      : searchItems.map((h) => h.messageId)
  }, [needle, entryItems, searchItems])

  const entryGroups = useMemo(
    () => groupTurnItems(entryItems.map((m) => ({ ...m }))),
    [entryItems],
  )

  const turnGroups = useMemo(
    () => (needle.length === 0 ? [] : groupSearchHits(searchItems)),
    [needle, searchItems],
  )
  const entryUserNumbers = useMemo(() => {
    const map = new Map<string, number>()
    let n = 0
    for (const m of entryItems) if (m.role === 'user') map.set(m.id, ++n)
    return map
  }, [entryItems])
  const searchTurnNumbers = useMemo(() => {
    const map = new Map<string, number>()
    let n = 0
    for (const g of turnGroups) {
      const hits = g.hitIndexes.map((i) => searchItems[i]).filter((h): h is MessageSearchHit => !!h)
      if (hits.some((h) => h.role === 'user')) map.set(g.key, ++n)
    }
    return map
  }, [turnGroups, searchItems])
  const turnKeys = useMemo(() => turnGroups.map((g) => g.key), [turnGroups])
  const turnOf = (key: string): MessageSearchHit[] => {
    const g = turnGroups.find((x) => x.key === key)
    if (!g) return []
    return g.hitIndexes.map((i) => searchItems[i]).filter((h): h is MessageSearchHit => !!h)
  }
  const turnUserOf = (key: string): { messageId: string; text: string } | null => {
    for (const h of turnOf(key)) {
      if (h.turnUser) return { messageId: h.turnUser.messageId, text: h.turnUser.text }
    }
    const firstUser = turnOf(key).find((h) => h.role === 'user')
    if (firstUser) return { messageId: firstUser.messageId, text: firstUser.snippet }
    return null
  }

  const toggleSelect = (id: string) => {
    const ids = visibleIds
    const roles =
      needle.length === 0
        ? entryItems.map((m) => m.role as string | undefined)
        : searchItems.map((h) => h.role as string | undefined)
    const index = ids.indexOf(id)
    if (index === -1) {
      setSelectedIds((prev) => {
        const next = new Set(prev)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        return next
      })
      return
    }
    setSelectedIds((prev) => toggleTurn(prev, ids, roles, index))
  }

  const handleRowClick = (id: string) => {
    if (!rangeMode) return
    if (rangeStart == null) {
      setRangeStart(id)
      return
    }
    const a = visibleIds.indexOf(rangeStart)
    const b = visibleIds.indexOf(id)
    if (a === -1 || b === -1) {
      setRangeStart(id)
      return
    }
    const roles = needle.length === 0
      ? entryItems.map((m) => m.role as string | undefined)
      : searchItems.map((h) => h.role as string | undefined)
    const ids = idsInRangeWithTurns(visibleIds, roles, a, b)
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const id of ids) next.add(id)
      return next
    })
    setRangeStart(null)
    setRangeMode(false)
  }

  const toggleSelectTurn = (key: string): void => {
    const ids = turnOf(key).map((h) => h.messageId).filter(Boolean)
    if (ids.length === 0) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (ids.every((k) => next.has(k))) for (const k of ids) next.delete(k)
      else for (const k of ids) next.add(k)
      return next
    })
  }

  const toggleEntryTurn = (key: string): void => {
    const group = entryGroups.find((g) => g.key === key)
    if (!group) return
    const ids = [group.user, ...group.replies].flatMap((m) => (m ? [m.id] : []))
    if (ids.length === 0) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (ids.every((id) => next.has(id))) for (const id of ids) next.delete(id)
      else for (const id of ids) next.add(id)
      return next
    })
  }

  const handleTurnRowClick = (key: string): void => {
    if (rangeMode) {
      if (rangeStart == null) {
        setRangeStart(key)
        return
      }
      const a = turnKeys.indexOf(rangeStart)
      const b = turnKeys.indexOf(key)
      if (a === -1 || b === -1) {
        setRangeStart(key)
        return
      }
      const [from, to] = a <= b ? [a, b] : [b, a]
      setSelectedIds((prev) => {
        const next = new Set(prev)
        for (let i = from; i <= to; i++) for (const h of turnOf(turnKeys[i]!)) next.add(h.messageId)
        return next
      })
      setRangeStart(null)
      setRangeMode(false)
      return
    }
    setDetailTurnKey(null)
    setExpandedTurnKey((prev) => (prev === key ? null : key))
  }

  const loadTurnDetail = async (key: string): Promise<void> => {
    if (detailTurnKey === key) {
      setDetailTurnKey(null)
      return
    }
    const cached = detailCache.current.get(key)
    if (cached) {
      setDetailTurnKey(key)
      return
    }
    const tu = turnUserOf(key)
    if (!tu) return
    setDetailLoadingKey(key)
    try {
      const d = await expandMessage(tu.messageId, 20)
      const sorted = [...d.rows].sort((a, b) => a.turnIndex - b.turnIndex)
      const startIdx = sorted.findIndex((r) => r.messageId === tu.messageId)
      const from = startIdx >= 0 ? startIdx : 0
      const out: MessageExpandRow[] = []
      for (let i = from; i < sorted.length; i++) {
        const r = sorted[i]!
        if (i > from && r.role === 'user') break
        out.push(r)
      }
      detailCache.current.set(key, out.length > 0 ? out : sorted)
      setDetailTurnKey(key)
    } catch {
      setDetailLoadingKey(null)
    } finally {
      setDetailLoadingKey(null)
    }
  }

  const loadEntryTurn = (messageId: string): void => {
    if (entryTurnCache.current.has(messageId) || entryLoadingRef.current.has(messageId)) return
    entryLoadingRef.current.add(messageId)
    setEntryLoadingIds((prev) => new Set(prev).add(messageId))
    void expandMessage(messageId, 20)
      .then((d) => {
        entryTurnCache.current.set(messageId, sliceTurnRows(d.rows, messageId))
      })
      .catch(() => {
        entryTurnCache.current.set(messageId, [])
      })
      .finally(() => {
        entryLoadingRef.current.delete(messageId)
        setEntryLoadingIds((prev) => {
          const next = new Set(prev)
          next.delete(messageId)
          return next
        })
      })
  }

  const statusText = rangeMode
    ? (rangeStart ? '끝 행을 누르세요' : '시작 행을 누르세요')
    : selectedIds.size > 0 ? `${selectedIds.size}개 선택됨` : ''

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent
        className="flex max-h-[80vh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[640px]"
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <div className="space-y-3 border-b border-border px-5 pb-3 pt-4">
          <DialogTitle className="text-base font-semibold">
            메시지 검색 / 이동
            {total > 0 && <span className="ml-1.5 text-sm font-normal text-muted-foreground">{total}</span>}
          </DialogTitle>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="메시지 검색 (내용 · 사용자 / AI)"
            autoFocus
            className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-2 focus:ring-ring/40"
          />
        </div>

        <div className="flex h-10 items-center gap-1 border-b border-border px-4 text-xs">
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{statusText}</span>
          <ToolbarButton
            active={rangeMode}
            title="시작 행과 끝 행을 차례로 누르면 그 사이가 선택됩니다"
            onClick={() => { setRangeMode((v) => !v); setRangeStart(null) }}
          >
            {rangeMode ? (rangeStart ? '끝 행 선택 중' : '시작 행 선택 중') : '범위 선택'}
          </ToolbarButton>
          {selectedIds.size > 0 && (
            <ToolbarButton onClick={() => setSelectedIds(new Set())}>선택 해제</ToolbarButton>
          )}
          {selectedIds.size > 0 && (
            <SelectedExportButtons
              ids={[...selectedIds]}
              title={sessionId ? `선택 출력 ${selectedIds.size}개` : undefined}
            />
          )}
        </div>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-2">
          {(entryLoading || searchLoading || entryFetching || searchFetching) && searchItems.length === 0 && entryItems.length === 0 && (
            <StatusLine><InlineSpinner /> 전체 불러오는 중…{total > 0 ? ` (${total})` : ''}</StatusLine>
          )}
          {!indexReady && needle.length > 0 && (
            <StatusLine><InlineSpinner /> 색인 생성 중…</StatusLine>
          )}
          {!entryLoading && !searchLoading && needle.length === 0 && entryItems.length === 0 && (
            <StatusLine>메시지가 없습니다</StatusLine>
          )}
          {indexReady && !searchLoading && needle.length > 0 && searchItems.length === 0 && (
            <StatusLine>메시지가 없습니다</StatusLine>
          )}

          {needle.length === 0
            ? entryGroups.map((g) => {
                if (!g.user) {
                  const m = g.replies[0]!
                  return (
                    <div key={m.id} className="rounded-md border border-border/60 p-1">
                      <Row
                        isUser={m.role === 'user'}
                        meta={formatChatTime(m.created)}
                        checked={selectedIds.has(m.id)}
                        active={rangeMode && rangeStart === m.id}
                        onCheck={() => toggleSelect(m.id)}
                        onOpen={() => handleRowClick(m.id)}
                        onMove={() => onJump(m.id)}
                      >
                        <p className="line-clamp-2 break-words">{m.preview || EMPTY_TEXT}</p>
                      </Row>
                    </div>
                  )
                }

                const userId = g.user.id
                const all = [g.user, ...g.replies]
                const allChecked = all.length > 0 && all.every((m) => selectedIds.has(m.id))
                const expanded = expandedEntryKeys.has(g.key)
                const rows = entryTurnCache.current.get(userId) ?? null
                const loading = entryLoadingIds.has(userId)
                const fullUserText = rows?.find((r) => r.messageId === userId)?.text || g.user.preview
                const replies = rows?.filter((r) => r.role !== 'user') ?? []
                const lastReply = replies.length > 0 ? replies[replies.length - 1]! : null
                const allOpen = entryAllIds.has(userId)

                return (
                  <div key={g.key} data-testid="jump-entry-turn" data-turn-key={g.key} className="rounded-md border border-border/60 p-1">
                    <Row
                      isUser
                      userNo={entryUserNumbers.get(userId)}
                      meta={formatChatTime(g.user.created)}
                      checked={allChecked}
                      active={rangeMode && rangeStart === userId}
                      onCheck={() => toggleEntryTurn(g.key)}
                      onOpen={() => {
                        if (rangeMode) {
                          handleRowClick(userId)
                          return
                        }
                        setExpandedEntryKeys((prev) => {
                          const next = new Set(prev)
                          if (next.has(g.key)) next.delete(g.key)
                          else next.add(g.key)
                          return next
                        })
                        if (!expanded) loadEntryTurn(userId)
                      }}
                      onMove={() => onJump(userId)}
                    >
                      <p className={expanded ? 'max-h-24 overflow-y-auto whitespace-pre-wrap break-words' : 'line-clamp-2 break-words'}>
                        {fullUserText || EMPTY_TEXT}
                      </p>
                      {expanded && (loading || replies.length > 1) && (
                        <button
                          type="button"
                          data-testid="jump-entry-load-all"
                          onClick={(e) => {
                            e.stopPropagation()
                            setEntryAllIds((prev) => {
                              const next = new Set(prev)
                              if (next.has(userId)) next.delete(userId)
                              else next.add(userId)
                              return next
                            })
                          }}
                          className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-input px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
                        >
                          {loading && <InlineSpinner />}
                          {allOpen ? '전체 접기' : loading ? '전체 불러오는 중…' : `전체 불러오기${rows ? ` (${replies.length})` : ''}`}
                        </button>
                      )}
                    </Row>

                    {expanded && (
                      <div
                        className="ml-4 mt-2 space-y-2 border-l-2 border-border pl-4"
                        data-testid={allOpen ? 'jump-entry-all' : 'jump-entry-last'}
                      >
                        {allOpen ? (
                          replies.length > 0
                            ? replies.map((row) => (
                                <MessageBlock
                                  key={row.messageId}
                                  row={row}
                                  checked={selectedIds.has(row.messageId)}
                                  created={row.ts}
                                  onCheck={() => toggleSelect(row.messageId)}
                                  onMove={() => onJump(row.messageId)}
                                  onOpen={() => handleRowClick(row.messageId)}
                                />
                              ))
                            : <div className="px-2 py-1 text-xs text-muted-foreground">{loading ? '전체 불러오는 중…' : 'AI 답변이 없습니다'}</div>
                        ) : lastReply ? (
                          <MessageBlock
                            row={lastReply}
                            checked={selectedIds.has(lastReply.messageId)}
                            created={lastReply.ts}
                            onCheck={() => toggleSelect(lastReply.messageId)}
                            onMove={() => onJump(lastReply.messageId)}
                            onOpen={() => handleRowClick(lastReply.messageId)}
                          />
                        ) : (
                          <div className="px-2 py-1 text-xs text-muted-foreground">{loading ? '전체 불러오는 중…' : 'AI 답변이 없습니다'}</div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })
            : searchItems.length === 0 ? null : turnGroups.map((g) => {
                const hits = turnOf(g.key)
                if (hits.length === 0) return null
                const first = hits[0]!
                const tu = turnUserOf(g.key)
                const respOnly = hits.every((h) => h.role !== 'user')
                const last = hits.map((h) => h.turnLast).find((x) => !!x) ?? null
                const allIds = hits.map((h) => h.messageId)
                const allChecked = allIds.length > 0 && allIds.every((k) => selectedIds.has(k))
                return (
                  <TurnRow
                    key={g.key}
                    turnKey={g.key}
                    userNo={searchTurnNumbers.get(g.key)}
                    userText={tu?.text ?? first.snippet}
                    created={first.ts}
                    respOnly={respOnly}
                    expanded={expandedTurnKey === g.key}
                    lastText={last?.text ?? null}
                    lastId={last?.messageId}
                    selectedIds={selectedIds}
                    onCheckMessage={(id) => toggleSelect(id)}
                    onMoveMessage={(id) => onJump(id)}
                    onOpenMessage={(id) => handleRowClick(id)}
                    detailOpen={detailTurnKey === g.key}
                    detailLoading={detailLoadingKey === g.key}
                    detailRows={detailCache.current.get(g.key) ?? null}
                    checked={allChecked}
                    rangeStart={rangeMode && rangeStart === g.key}
                    onCheck={() => toggleSelectTurn(g.key)}
                    onToggleExpand={() => handleTurnRowClick(g.key)}
                    onToggleDetail={() => void loadTurnDetail(g.key)}
                    onJump={() => onJump(tu?.messageId ?? first.messageId)}
                  />
                )
              })}

          {(entryFetching || searchFetching) && (searchItems.length > 0 || entryItems.length > 0) && (
            <StatusLine><InlineSpinner /> 불러오는 중… ({Math.max(searchItems.length, entryItems.length)}{total > 0 ? ` / ${total}` : ''})</StatusLine>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function InlineSpinner() {
  return (
    <span
      aria-hidden="true"
      className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-muted border-t-primary"
    />
  )
}

function StatusLine({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-center justify-center gap-2 py-10 text-xs text-muted-foreground">
      {children}
    </div>
  )
}

function ToolbarButton({ active = false, className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }) {
  return (
    <button
      type="button"
      {...props}
      className={cx(
        'shrink-0 rounded-md px-2 py-1 transition-colors',
        active ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:bg-accent hover:text-foreground',
        className,
      )}
    />
  )
}

interface RowProps {
  isUser: boolean
  userNo?: number
  meta?: string
  extra?: ReactNode
  checked: boolean
  active?: boolean
  testId?: string
  turnKey?: string
  onCheck: () => void
  onOpen: () => void
  onMove: () => void
  children: ReactNode
}

function Row({ isUser, userNo, meta, extra, checked, active = false, testId, turnKey, onCheck, onOpen, onMove, children }: RowProps) {
  return (
    <div
      role="button"
      tabIndex={0}
      data-testid={testId}
      data-turn-key={turnKey}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen()
        }
      }}
      className={cx(
        'cursor-pointer rounded-md px-2 py-1.5 outline-none transition-colors hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring',
        checked && 'bg-primary/5',
        active && 'ring-1 ring-primary/50',
      )}
    >
      <div className="flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={checked}
          onChange={onCheck}
          onClick={(e) => e.stopPropagation()}
          aria-label="선택"
          className="h-3.5 w-3.5 shrink-0 accent-primary"
        />
        <span className={cx('shrink-0', isUser ? 'font-semibold text-foreground' : 'font-medium text-muted-foreground')}>
          {isUser ? (userNo ? `사용자 #${userNo}` : '사용자') : 'AI'}
        </span>
        {extra}
        {meta && <span className="shrink-0 text-muted-foreground">{meta}</span>}
        <span className="flex-1" />
        <button
          type="button"
          data-testid="jump-row-move"
          onClick={(e) => { e.stopPropagation(); onMove() }}
          className="shrink-0 rounded border border-input px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          이동
        </button>
      </div>
      <div className="mt-1 pl-[22px] text-sm leading-relaxed">{children}</div>
    </div>
  )
}

function MessageBlock({ row, checked, created, onCheck, onMove, onOpen }: { row: MessageExpandRow; checked: boolean; created?: number; onCheck: () => void; onMove?: () => void; onOpen?: () => void }) {
  const isUser = row.role === 'user'
  const text = (row.text ?? '').trim()
  const card = (
    <div
      role={onOpen ? 'button' : undefined}
      tabIndex={onOpen ? 0 : undefined}
      onClick={onOpen}
      onKeyDown={(e) => {
        if (!onOpen || e.target !== e.currentTarget) return
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen()
        }
      }}
      className={cx('rounded-md bg-muted/40 px-3 py-2', onOpen && 'cursor-pointer hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring')}
    >
      <div className="mb-1 flex items-center gap-2 text-xs">
        <input
          type="checkbox"
          checked={checked}
          onChange={onCheck}
          onClick={(e) => e.stopPropagation()}
          aria-label={isUser ? '사용자 메시지 선택' : 'AI 답변 선택'}
          className="h-3.5 w-3.5 shrink-0 accent-primary"
        />
        <span className={cx(isUser ? 'font-semibold text-foreground' : 'font-medium text-muted-foreground')}>
          {isUser ? '사용자' : 'AI'}
        </span>
        {created ? <span className="text-muted-foreground">{formatChatTime(created)}</span> : null}
        <span className="flex-1" />
        {onMove && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onMove() }}
            className="shrink-0 rounded border border-input px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            이동
          </button>
        )}
      </div>
      <div className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words pr-1 text-sm leading-relaxed">
        {text || <span className="text-muted-foreground">{EMPTY_TEXT}</span>}
      </div>
    </div>
  )
  return card
}

function TurnRow({ turnKey, userNo, userText, created, respOnly, expanded, lastText, lastId, selectedIds, onCheckMessage, onMoveMessage, onOpenMessage, detailOpen, detailLoading, detailRows, checked, rangeStart, onCheck, onToggleExpand, onToggleDetail, onJump }: {
  turnKey: string
  userNo?: number
  userText: string
  created: number
  respOnly: boolean
  expanded: boolean
  lastText: string | null
  lastId?: string
  selectedIds: Set<string>
  onCheckMessage: (id: string) => void
  onMoveMessage: (id: string) => void
  onOpenMessage: (id: string) => void
  detailOpen: boolean
  detailLoading: boolean
  detailRows: MessageExpandRow[] | null
  checked: boolean
  rangeStart: boolean
  onCheck: () => void
  onToggleExpand: () => void
  onToggleDetail: () => void
  onJump: () => void
}) {
  return (
    <div className="rounded-md border border-border/60 p-1">
      <Row
        isUser
        userNo={userNo}
        testId="jump-turn-row"
        turnKey={turnKey}
        meta={created ? formatChatTime(created) : undefined}
        extra={respOnly ? (
          <span className="shrink-0 rounded bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-600 dark:text-amber-400" title="검색어가 답변에만 있어 속한 턴을 보여줍니다">
            답변에서 일치
          </span>
        ) : undefined}
        checked={checked}
        active={rangeStart}
        onCheck={onCheck}
        onOpen={onToggleExpand}
        onMove={onJump}
      >
        <p className={expanded ? 'whitespace-pre-wrap break-words' : 'line-clamp-2 break-words'}>
          {userText || EMPTY_TEXT}
        </p>
      </Row>

      {expanded && (
        <div className="ml-4 mt-2 space-y-2 border-l-2 border-border pl-4" data-testid="jump-turn-last">
          <div
            role={lastId ? 'button' : undefined}
            tabIndex={lastId ? 0 : undefined}
            onClick={lastId ? () => onOpenMessage(lastId) : undefined}
            onKeyDown={(e) => {
              if (!lastId || e.target !== e.currentTarget) return
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                onOpenMessage(lastId)
              }
            }}
            className={cx('rounded-md bg-muted/40 px-3 py-2', lastId && 'cursor-pointer hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring')}
          >
            <div className="mb-1 flex items-center gap-2 text-xs font-medium text-muted-foreground">
              {lastId && (
                <input
                  type="checkbox"
                  checked={selectedIds.has(lastId)}
                  onChange={() => onCheckMessage(lastId)}
                  onClick={(e) => e.stopPropagation()}
                  aria-label="AI 답변 선택"
                  className="h-3.5 w-3.5 shrink-0 accent-primary"
                />
              )}
              AI · 마지막 답변
              {created ? <span className="text-muted-foreground">{formatChatTime(created)}</span> : null}
              <span className="flex-1" />
              {lastId && (
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); onMoveMessage(lastId) }}
                  className="shrink-0 rounded border border-input px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  이동
                </button>
              )}
            </div>
            <div className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words pr-1 text-sm leading-relaxed">
              {lastText?.trim() || <span className="text-muted-foreground">아직 답변이 없습니다</span>}
            </div>
          </div>
          <button
            type="button"
            data-testid="jump-turn-detail-btn"
            onClick={(e) => { e.stopPropagation(); onToggleDetail() }}
            className="inline-flex items-center gap-1.5 text-xs text-primary hover:underline"
          >
            {detailLoading && <InlineSpinner />}
            {detailOpen ? '상세 접기' : detailLoading ? '불러오는 중…' : '상세 보기 (턴 전체)'}
          </button>
        </div>
      )}

      {expanded && detailOpen && (
        <div className="ml-4 mt-2 space-y-2 border-l-2 border-border pl-4" data-testid="jump-turn-detail">
          {(detailRows ?? []).filter((row) => row.role !== 'user').map((row) => (
            <MessageBlock
              key={row.messageId}
              row={row}
              checked={selectedIds.has(row.messageId)}
              created={row.ts}
              onCheck={() => onCheckMessage(row.messageId)}
              onMove={() => onMoveMessage(row.messageId)}
              onOpen={() => onOpenMessage(row.messageId)}
            />
          ))}
        </div>
      )}
    </div>
  )
}
