import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { API_BASE_URL } from '@/config'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import type { MessageListItem } from '@/hooks/useOpenCode'
import { searchMessages, reindexMessages, expandMessage, type MessageSearchHit, type MessageExpandRow } from '@/api/search'
import { toggleTurn } from '@/lib/turnSelection'
import { groupSearchHits, groupTurnItems, sliceTurnRows } from '@opencode-webui/shared/lib/searchTurns'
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

export function SessionJumpDialog({ open, onClose, sessionId, onJump }: SessionJumpDialogProps) {
  const [q, setQ] = useState('')
  const needle = q.trim()
  const queryClient = useQueryClient()
  // 다이얼로그는 닫혀도 마운트가 유지돼 observer가 남아 캐시가 안 비워진다.
  // close 시점에 쿼리를 직접 제거해 전체 로드분을 즉시 반납한다 (진행 중 루프는 signal abort).
  useEffect(() => {
    if (!open) {
      queryClient.removeQueries({ queryKey: ['message-list-all'] })
      queryClient.removeQueries({ queryKey: ['message-search-all'] })
    }
  }, [open, queryClient])

  // 진입 시 FTS 인덱스를 증분 동기화 (화끈한 전체 rebuild가 아님) 후 목록 조회.
  // FTS 검색은 동기화 완료 후에만 켠다 — 동시에 쏘면 stale 인덱스로 빗나간다.
  // 같은 세션 재입장에서는 상태(검색어·목록·선택)를 유지하고, 60초 이내 동기화는 건너뛴다.
  // 매번 비우고 다시 로딩하면 깜빡이고 느리다.
  const [indexReady, setIndexReady] = useState(false)
  const lastSessionRef = useRef<string | null>(null)
  const lastSyncRef = useRef(0)
  useEffect(() => {
    if (!open || !sessionId) return
    const switched = lastSessionRef.current !== sessionId
    lastSessionRef.current = sessionId
    if (switched) {
      setQ('')
    }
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

  // 검색어 없음: 전체를 오래된 것부터 미리보기만 자동 로드 (200자 cap, parts 없음).
  // 검색어 있음: FTS 전체 자동 로드. 닫으면 캐시가 반납되므로 열려 있는 동안만 전체를 들고 있는다.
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

  // 리스트 선택: 체크·범위 → 선택 출력 드롭다운 (md/txt/html/pdf/json)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [rangeMode, setRangeMode] = useState(false)
  const [rangeStart, setRangeStart] = useState<string | null>(null)
  // F1-2: 3단계 펼침 상태 (턴 키 기준). 상세 내용은 턴 단위로 불러와 캐시한다.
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
    () => groupTurnItems(entryItems.map((m, index) => ({ ...m, index }))),
    [entryItems],
  )

  // F1-2: 검색 결과는 턴 단위로 묶어 보여준다 (user → 다음 user).
  const turnGroups = useMemo(
    () => (needle.length === 0 ? [] : groupSearchHits(searchItems)),
    [needle, searchItems],
  )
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

  // 체크 토글: user면 다음 user 전까지 턴 단위, assistant는 낱개 (해제도 낱개 가능)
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
    const [from, to] = a <= b ? [a, b] : [b, a]
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (let i = from; i <= to; i++) next.add(visibleIds[i]!)
      return next
    })
    setRangeStart(null)
    setRangeMode(false)
  }

  // F1-2: 턴 단위 선택 토글 (턴 안 메시지 전체를 한 번에).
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
    // 1단계: 그 턴의 마지막 assistant 응답을 펼친다.
    setDetailTurnKey(null)
    setExpandedTurnKey((prev) => (prev === key ? null : key))
  }

  // F1-2: 2단계 상세 — 턴 전체(도구 호출·중간 응답 포함)를 그때 불러와 캐시한다.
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
      // 턴 사용자 메시지부터 다음 사용자 전까지가 한 턴이다.
      // 히트 최소 turnIndex가 아니라 사용자 메시지 기준으로 자른다 —
      // 검색어가 응답에만 있어도 사용자 행이 상세에 포함된다.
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
      /* 무시 — 다음 클릭에 재시도 */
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

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent
        className="max-w-2xl max-h-[85vh] flex flex-col"
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <DialogTitle>메시지 검색 / 이동{total != null && total > 0 ? ` (${total})` : ''}</DialogTitle>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search (content · user / assistant)…"
          autoFocus
          className="h-9 w-full px-3 rounded-md bg-muted/40 border border-border text-sm focus:border-primary focus:outline-none"
        />
        <div className="flex items-center gap-2">
          {(rangeMode || selectedIds.size > 0) && (
            <span className="text-xs text-muted-foreground">
              {rangeMode
                ? (rangeStart ? '종료 행을 선택하세요' : '시작 행을 선택하세요')
                : `${selectedIds.size}개 선택됨`}
            </span>
          )}
          <span className="flex-1" />
          <button
            onClick={() => { setRangeMode((v) => !v); setRangeStart(null) }}
            title="행 클릭: 펼치기 · 체크: 선택 · 범위 선택: 시작 행 → 종료 행"
            className={`rounded-md border px-2 py-1 text-xs ${rangeMode ? 'border-primary bg-primary/10 text-primary' : 'border-input text-muted-foreground hover:bg-accent hover:text-foreground'}`}
          >
            범위 선택{rangeMode ? (rangeStart ? ' (종료)' : ' (시작)') : ''}
          </button>
          {selectedIds.size > 0 && (
            <button
              onClick={() => setSelectedIds(new Set())}
              className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              선택 해제
            </button>
          )}
          {selectedIds.size > 0 && (
            <SelectedExportButtons
              ids={[...selectedIds]}
              title={sessionId ? `선택 출력 ${selectedIds.size}개` : undefined}
            />
          )}
        </div>
        <div className="overflow-y-auto min-h-0 flex-1 -mx-1 px-1">
          {(entryLoading || searchLoading || entryFetching || searchFetching) && searchItems.length === 0 && entryItems.length === 0 && (
            <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
              <InlineSpinner /> 전체 불러오는 중…{total > 0 ? ` (${total})` : ''}
            </div>
          )}
          {!indexReady && needle.length > 0 && (
            <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
              <InlineSpinner /> 색인 생성 중…
            </div>
          )}
          {!entryLoading && !searchLoading && needle.length === 0 && entryItems.length === 0 && (
            <div className="py-6 text-center text-xs text-muted-foreground">메시지가 없습니다</div>
          )}
          {indexReady && !searchLoading && needle.length > 0 && searchItems.length === 0 && (
            <div className="py-6 text-center text-xs text-muted-foreground">메시지가 없습니다</div>
          )}
          {needle.length === 0
            ? entryGroups.map((g) => {
                if (!g.user) {
                  const m = g.replies[0]!
                  return (
                    <JumpRow
                      key={m.id}
                      role={m.role}
                      preview={m.preview}
                      created={m.created}
                      checked={selectedIds.has(m.id)}
                      rangeStart={rangeMode && rangeStart === m.id}
                       onCheck={() => toggleSelect(m.id)}
                       onRowClick={() => handleRowClick(m.id)}
                       onJump={() => onJump(m.id)}
                     />
                  )
                }
                const userId = g.user.id
                const all = [g.user, ...g.replies]
                const allChecked = all.length > 0 && all.every((m) => selectedIds.has(m.id))
                const expanded = expandedEntryKeys.has(g.key)
                const rows = entryTurnCache.current.get(userId) ?? null
                const loading = entryLoadingIds.has(userId)
                const fullUserText = rows?.find((r) => r.messageId === userId)?.text || g.user.preview
                const allOpen = entryAllIds.has(userId)
                return (
                  <div key={g.key} data-testid="jump-entry-turn" data-turn-key={g.key}>
                    <JumpRow
                      role="user"
                      preview={fullUserText}
                      full={expanded}
                      created={g.user.created}
                      checked={allChecked}
                      rangeStart={rangeMode && rangeStart === userId}
                      onCheck={() => toggleEntryTurn(g.key)}
                      onRowClick={() => {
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
                      onJump={() => onJump(userId)}
                      allRows={rows}
                      allOpen={allOpen}
                      allLoading={loading}
                      onToggleAll={expanded ? () => setEntryAllIds((prev) => {
                        const next = new Set(prev)
                        if (next.has(userId)) next.delete(userId)
                        else next.add(userId)
                        return next
                      }) : undefined}
                    />
                  </div>
                )
              })
            : searchItems.length === 0 ? null : turnGroups.map((g) => {
                const hits = turnOf(g.key)
                if (hits.length === 0) return null
                const first = hits[0]!
                const tu = turnUserOf(g.key)
                const respOnly = hits.length > 0 && hits.every((h) => h.role !== 'user')
                const last = hits.map((h) => h.turnLast).find((x) => !!x) ?? null
                const allIds = hits.map((h) => h.messageId)
                const allChecked = allIds.length > 0 && allIds.every((k) => selectedIds.has(k))
                return (
                  <TurnRow
                    key={g.key}
                    turnKey={g.key}
                    userText={tu?.text ?? first.snippet}
                    created={first.ts}
                    respOnly={respOnly}
                    expanded={expandedTurnKey === g.key}
                    lastText={last?.text ?? null}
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
            <div className="flex items-center justify-center gap-2 px-2 py-2 text-xs text-muted-foreground">
              <InlineSpinner /> 불러오는 중… ({Math.max(searchItems.length, entryItems.length)}{total > 0 ? ` / ${total}` : ''})
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}

type BadgeTone = 'user' | 'assistant' | 'warn'

const BADGE_TONE: Record<BadgeTone, string> = {
  user: 'bg-primary/10 text-primary',
  assistant: 'bg-muted text-muted-foreground',
  warn: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
}

function InlineSpinner() {
  return (
    <span
      aria-hidden="true"
      className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-muted border-t-primary"
    />
  )
}

interface JumpRowShellProps {
  checked: boolean
  active?: boolean
  badge: { label: string; tone: BadgeTone }
  extra?: ReactNode
  meta?: string
  nested?: boolean
  testId?: string
  turnKey?: string
  onCheck: () => void
  onOpen: () => void
  onMove: () => void
  children: ReactNode
}

function JumpRowShell({ checked, active = false, badge, extra, meta, nested = false, testId, turnKey, onCheck, onOpen, onMove, children }: JumpRowShellProps) {
  return (
    <div className={nested ? 'ml-5 border-l border-border pl-4' : ''}>
      <div
        role="button"
        tabIndex={0}
        data-testid={testId}
        data-turn-key={turnKey}
        onClick={onOpen}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onOpen()
          }
        }}
        className={[
          'rounded-lg border border-transparent px-3 py-2 cursor-pointer transition-colors',
          'hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
          checked ? 'border-primary/40 bg-primary/5' : '',
          active ? 'ring-1 ring-primary/50' : '',
        ].join(' ')}
      >
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={checked}
            onChange={onCheck}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
            aria-label="선택"
            className="h-3.5 w-3.5 shrink-0 accent-primary"
          />
          <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${BADGE_TONE[badge.tone]}`}>
            {badge.label}
          </span>
          {extra}
          {meta && <span className="text-xs text-muted-foreground">{meta}</span>}
          <span className="flex-1" />
          <button
            type="button"
            data-testid="jump-row-move"
            onClick={(e) => { e.stopPropagation(); onMove() }}
            onKeyDown={(e) => e.stopPropagation()}
            className="rounded-md border border-input px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            이동
          </button>
        </div>
        <div className="mt-1 pl-6 text-sm text-foreground/90">{children}</div>
      </div>
    </div>
  )
}

function TurnRow({ turnKey, userText, created, respOnly, expanded, lastText, detailOpen, detailLoading, detailRows, checked, rangeStart, onCheck, onToggleExpand, onToggleDetail, onJump }: {
  turnKey: string
  userText: string
  created: number
  respOnly: boolean
  expanded: boolean
  lastText: string | null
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
    <div className="mb-2">
      <JumpRowShell
        testId="jump-turn-row"
        turnKey={turnKey}
        badge={{ label: '질문', tone: 'user' }}
        extra={respOnly ? (
          <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${BADGE_TONE.warn}`} title="검색어가 응답에만 있어 속한 턴을 보여줍니다">
            응답에서 일치
          </span>
        ) : undefined}
        meta={formatChatTime(created)}
        checked={checked}
        active={rangeStart}
        onCheck={onCheck}
        onOpen={onToggleExpand}
        onMove={onJump}
      >
        <p className={expanded ? 'whitespace-pre-wrap break-words' : 'line-clamp-2'}>
          {userText || '(빈 메시지)'}
        </p>
      </JumpRowShell>
      {expanded && (
        <div className="ml-5 border-l border-border pl-4 py-2 space-y-2" data-testid="jump-turn-last">
          <div className="rounded-md bg-muted/40 p-3 text-sm whitespace-pre-wrap break-words">
            {lastText || <span className="text-muted-foreground">아직 응답이 없습니다</span>}
          </div>
          <button
            type="button"
            data-testid="jump-turn-detail-btn"
            onClick={(e) => { e.stopPropagation(); onToggleDetail() }}
            className="text-xs text-primary hover:underline"
          >
            {detailOpen ? '상세 접기' : detailLoading ? '불러오는 중…' : '상세 보기 (턴 전체)'}
          </button>
        </div>
      )}
      {expanded && detailOpen && (
        <div className="ml-5 border-l border-border pl-4 mt-2 max-h-64 overflow-y-auto rounded-md border border-border bg-background/90 p-3 space-y-2" data-testid="jump-turn-detail">
          {(detailRows ?? []).map((row) => (
            <div key={row.messageId} className="rounded-md bg-muted/30 p-2 text-sm">
              <div className="text-xs text-muted-foreground mb-1">
                {row.role === 'user' ? '질문' : '답변'} #{row.turnIndex ?? ''}
              </div>
              <div className="whitespace-pre-wrap break-words">{row.text || '(빈 메시지)'}</div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

function JumpRow({ role, preview, created, checked, rangeStart, full = false, allRows = null, allOpen = false, allLoading = false, onCheck, onRowClick, onJump, onToggleAll }: {
  role: string
  preview: string
  created: number
  checked: boolean
  rangeStart: boolean
  full?: boolean
  allRows?: MessageExpandRow[] | null
  allOpen?: boolean
  allLoading?: boolean
  onCheck: () => void
  onRowClick: () => void
  onJump: () => void
  onToggleAll?: () => void
}) {
  const isUser = role === 'user'
  return (
    <JumpRowShell
      badge={{ label: isUser ? '질문' : '답변', tone: isUser ? 'user' : 'assistant' }}
      meta={formatChatTime(created)}
      checked={checked}
      active={rangeStart}
      onCheck={onCheck}
      onOpen={onRowClick}
      onMove={onJump}
    >
      {onToggleAll ? (
        <button
          type="button"
          data-testid="jump-entry-load-all"
          onClick={(e) => { e.stopPropagation(); onToggleAll() }}
          className="mb-2 inline-flex items-center gap-1.5 rounded-md border border-input px-2 py-0.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {allLoading && <InlineSpinner />}
          {allOpen ? '전체 닫기' : allLoading ? '전체 불러오는 중…' : `전체 불러오기${allRows ? ` (${allRows.length})` : ''}`}
        </button>
      ) : null}
      {allOpen ? (
        allRows && allRows.length > 0 ? (
          <div className="max-h-72 overflow-y-auto space-y-2 pr-1" data-testid="jump-entry-all">
            {allRows.map((row) => {
              const card = (
                <div className="rounded-md border border-border bg-muted/30 p-2 text-sm">
                  <div className="text-xs text-muted-foreground mb-1">
                    {row.role === 'user' ? '질문' : '답변'} #{row.turnIndex ?? ''}
                  </div>
                  <div className="whitespace-pre-wrap break-words">{row.text || '(빈 메시지)'}</div>
                </div>
              )
              return row.role === 'user'
                ? <div key={row.messageId}>{card}</div>
                : <div key={row.messageId} className="ml-5 border-l border-border pl-4">{card}</div>
            })}
          </div>
        ) : (
          <div className="rounded-md bg-muted/40 p-3 text-sm text-muted-foreground">
            {allLoading ? '전체 불러오는 중…' : '(빈 메시지)'}
          </div>
        )
      ) : (
        <p className={full ? 'max-h-24 overflow-y-auto whitespace-pre-wrap break-words' : 'line-clamp-2'}>
          {preview || '(빈 메시지)'}
        </p>
      )}
    </JumpRowShell>
  )
}
