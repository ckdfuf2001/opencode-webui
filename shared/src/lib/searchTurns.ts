/**
 * F1-2: 검색 결과 턴 그룹화 (user → 다음 user, 세션별).
 * turnSelection.ts의 체크박스 규칙과 같은 턴 경계를 쓴다.
 * JumpDialog(/search 아님)의 3단계 펼침과 공유한다.
 */

export interface TurnHitLike {
  sessionId: string
  messageId: string
  role?: string
  turnIndex?: number
}

export interface TurnGroup {
  /** "sessionId:turnUserMessageId" (user 없으면 첫 hit id). */
  key: string
  sessionId: string
  hitIndexes: number[]
}

export function isResponseHit(hit: Pick<TurnHitLike, 'role'>): boolean {
  return hit.role !== undefined && hit.role !== 'user'
}

export interface TurnRowLike {
  messageId: string
  role?: string
  turnIndex?: number
}

export function sliceTurnRows<T extends TurnRowLike>(rows: T[], userMessageId: string): T[] {
  const sorted = [...rows].sort((a, b) => (a.turnIndex ?? 0) - (b.turnIndex ?? 0))
  const start = sorted.findIndex((r) => r.messageId === userMessageId)
  if (start < 0) return sorted
  const out: T[] = []
  for (let i = start; i < sorted.length; i++) {
    const row = sorted[i]!
    if (i > start && row.role === 'user') break
    out.push(row)
  }
  return out
}

export function idsInRangeWithTurns(
  ids: string[],
  roles: (string | undefined)[],
  from: number,
  to: number,
): string[] {
  const lo = Math.min(from, to)
  const hi = Math.max(from, to)
  const indexes = new Set<number>()
  for (let i = lo; i <= hi; i++) indexes.add(i)
  for (const boundary of [lo, hi]) {
    let userIndex = boundary
    while (userIndex >= 0 && roles[userIndex] !== 'user') userIndex--
    if (userIndex < 0) continue
    let end = userIndex + 1
    while (end < ids.length && roles[end] !== 'user') end++
    for (let i = userIndex; i < end; i++) indexes.add(i)
  }
  return [...indexes].sort((a, b) => a - b).map((i) => ids[i]!).filter(Boolean)
}

export function groupSearchHits(hits: TurnHitLike[]): TurnGroup[] {
  const groups: TurnGroup[] = []
  let cur: TurnGroup | null = null
  hits.forEach((h, i) => {
    if (h.role === 'user' || cur == null || cur.sessionId !== h.sessionId) {
      cur = { key: `${h.sessionId}:${h.messageId}`, sessionId: h.sessionId, hitIndexes: [] }
      groups.push(cur)
    }
    cur.hitIndexes.push(i)
  })
  return groups
}

export interface ExportTurnRow {
  id: string
  role: string
  text: string
}

export interface TurnItemGroup<T> {
  key: string
  user: T | null
  replies: T[]
}

export function groupTurnItems<T extends { id: string; role?: string }>(items: T[]): TurnItemGroup<T>[] {
  const groups: TurnItemGroup<T>[] = []
  let cur: TurnItemGroup<T> | null = null
  for (const item of items) {
    if (item.role === 'user' || cur == null) {
      cur = { key: item.id, user: item.role === 'user' ? item : null, replies: [] }
      groups.push(cur)
      if (item.role !== 'user') cur.replies.push(item)
    } else {
      cur.replies.push(item)
    }
  }
  return groups
}

export type ExportTurnGroup = TurnItemGroup<ExportTurnRow>

export function groupExportTurns(rows: ExportTurnRow[]): ExportTurnGroup[] {
  return groupTurnItems(rows)
}

export function buildTurnTreeText(groups: ExportTurnGroup[]): string[] {
  const lines: string[] = []
  for (const group of groups) {
    if (!group.user) {
      for (const reply of group.replies) lines.push(...prefixLines(`${labelOf(reply.role)}: `, '', reply.text))
      continue
    }
    lines.push(...prefixLines('You: ', '', group.user.text))
    group.replies.forEach((reply, i) => {
      const branch = i === group.replies.length - 1 ? '└ ' : '├ '
      lines.push(...prefixLines(`${labelOf(reply.role)}: `, `  ${branch}`, reply.text))
    })
  }
  return lines
}

function labelOf(role: string): string {
  return role === 'user' ? 'You' : role === 'assistant' ? 'Assistant' : role
}

function prefixLines(head: string, prefix: string, text: string): string[] {
  const parts = text.split('\n')
  if (parts.length === 0) return [`${prefix}${head}`]
  const continuation = ' '.repeat(prefix.length + head.length)
  return parts.map((part, i) => (i === 0 ? `${prefix}${head}${part}` : `${continuation}${part}`))
}
