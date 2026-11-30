import { Database } from 'bun:sqlite'
import { getOpenCodeDbPath } from './opencode-db'
import { logger } from '../utils/logger'
import { buildCappedToolState } from './session-message-part'

/**
 * opencode SQLite를 직접 읽는 세션 메시지 접근 계층.
 *
 * opencode HTTP API(GET /session/:id/message)는 페이지네이션을 지원하지 않아
 * 호출 한 번에 세션 전체(JSON 수 GB 가능)를 직렬화·전송·파싱한다 — 메모리
 * 누수의 근본 원인. 이 모듈의 모든 함수는 SQL 레벨에서 COUNT/LIMIT/OFFSET
 * 으로 필요한 구간만 읽으므로 전체 메시지 로드가 절대 발생하지 않는다.
 *
 * - message.data: info JSON (id/sessionID 없음 — 컬럼에서 주입)
 * - part.data: part JSON (id/messageID/sessionID 없음 — 컬럼에서 주입)
 * - 인덱스: message(session_id,time_created,id), part(message_id,id) —
 *   아래 쿼리는 전부 인덱스 범위 스캌이다.
 */

export interface MessageListItem {
  id: string
  role: string
  created: number
  preview: string
}

/** opencode HTTP 응답과 동일한 모양: { info, parts }[] */
export interface DbFullMessage {
  info: Record<string, unknown>
  parts: Array<Record<string, unknown>>
}

/** 이 크기를 넘는 part 본문은 JS로 통째 파싱하지 않고 SQL에서 head만 추출한다. */
const PART_INLINE_LIMIT = 65536
const HEAD_KEEP = 20000
const TRUNCATE_NOTICE = '\n\n…[output truncated for memory — see full log in session]'

async function openOcDb(): Promise<Database | null> {
  try {
    // 컨테이너/테스트 등에서 직접 지정 가능. 없으면 opencode 바이너리로 경로 확인.
    const override = (process.env.OPENCODE_DB_PATH || '').trim()
    const dbPath = override || (await getOpenCodeDbPath())
    if (!dbPath) return null
    return new Database(dbPath, { readonly: true })
  } catch (error) {
    logger.warn('Failed to open OpenCode DB (readonly):', error)
    return null
  }
}

function safeParse(json: string | null | undefined): Record<string, unknown> {
  if (!json) return {}
  try {
    const v = JSON.parse(json) as unknown
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** 1. 개수 전용 — 메시지 본문을 일절 읽지 않는다 (상단 표기용). */
export async function countSessionMessages(sessionId: string): Promise<number | null> {
  const oc = await openOcDb()
  if (!oc) return null
  try {
    const row = oc
      .query('SELECT COUNT(*) AS c FROM message WHERE session_id = ?')
      .get(sessionId) as { c: number }
    return row.c
  } finally {
    oc.close()
  }
}

interface MessageRow {
  id: string
  data: string
  time_created: number
}

/** 2. 검색 메뉴 진입 시 소량 리스트 — id/role/시간/미리보기만 (parts 없음). */
export async function listSessionMessages(
  sessionId: string,
  limit = 20,
  offset = 0,
  order: 'asc' | 'desc' = 'desc',
  role?: 'user',
): Promise<{ total: number; items: MessageListItem[] } | null> {
  const lim = Math.max(1, Math.min(100, limit))
  const off = Math.max(0, offset)
  const roleClause = role === 'user' ? " AND json_extract(data,'$.role') = 'user'" : ''
  const oc = await openOcDb()
  if (!oc) return null
  try {
    const total = (
      oc.query(`SELECT COUNT(*) AS c FROM message WHERE session_id = ?${roleClause}`).get(sessionId) as { c: number }
    ).c
    const dir = order === 'asc' ? 'ASC' : 'DESC'
    const rows = oc
      .query(
        `SELECT id, data, time_created FROM message WHERE session_id = ?${roleClause} ORDER BY time_created ${dir}, rowid ${dir} LIMIT ? OFFSET ?`,
      )
      .all(sessionId, lim, off) as MessageRow[]
    if (rows.length === 0) return { total, items: [] }
    const previews = readPreviews(oc, rows.map((r) => r.id))
    const items = rows.map((r) => {
      const role = typeof safeParse(r.data).role === 'string' ? (safeParse(r.data).role as string) : 'unknown'
      return { id: r.id, role, created: r.time_created, preview: previews.get(r.id) ?? '(empty)' }
    })
    return { total, items }
  } finally {
    oc.close()
  }
}

/**
 * 같은 세션의 여러 메시지에 대한 미리보기(200자).
 * 첫 파트만 보면 step-start/reasoning(빈 텍스트) 뒤에 실제 내용이 있어도
 * (empty)가 된다. 순서대로 훑어 첫 의미 있는 파트(text → tool → reasoning → file)를 쓴다.
 */
function readPreviews(oc: Database, messageIds: string[]): Map<string, string> {
  const out = new Map<string, string>()
  if (messageIds.length === 0) return out
  const rows = oc
    .query(
      `SELECT message_id AS mid, json_extract(data,'$.type') AS ty, json_extract(data,'$.tool') AS tool,
              substr(json_extract(data,'$.text'),1,200) AS t,
              substr(COALESCE(json_extract(data,'$.state.output'), json_extract(data,'$.state.metadata.output'), ''),1,200) AS o
       FROM part WHERE message_id IN (SELECT value FROM json_each(?))
       ORDER BY message_id, time_created, rowid`,
    )
    .all(JSON.stringify(messageIds)) as Array<{ mid: string; ty: string | null; tool: string | null; t: string | null; o: string | null }>
  interface Cand { text?: string; tool?: string; reasoning?: string; file?: boolean }
  const cands = new Map<string, Cand>()
  for (const r of rows) {
    let c = cands.get(r.mid)
    if (!c) { c = {}; cands.set(r.mid, c) }
    if (r.t != null && r.t !== '') {
      if (r.ty === 'text' && c.text === undefined) c.text = r.t
      else if (r.ty === 'reasoning' && c.reasoning === undefined) c.reasoning = r.t
    } else if (r.ty === 'tool' && c.tool === undefined) {
      const marker = r.tool ? `[tool:${r.tool}]` : '[tool]'
      c.tool = r.o ? `${marker} ${r.o}` : marker
    } else if (r.ty === 'file' && c.file === undefined) {
      c.file = true
    }
  }
  for (const mid of messageIds) {
    const c = cands.get(mid)
    out.set(mid, c?.text ?? c?.tool ?? c?.reasoning ?? (c?.file ? '[file]' : '(empty)'))
  }
  return out
}

interface PartRow {
  id: string
  message_id: string
  session_id: string
  len: number
  data: string | null
  type: string | null
  tool: string | null
  callID: string | null
  timejson: string | null
  texthead: string | null
  hasenc: number | null
  status: string | null
  title: string | null
  statetime: string | null
  outhead: string | null
  metahead: string | null
  hasout: number
  inputjson: string | null
}

/** 지정된 메시지들의 part를 읽는다. 큰 part는 SQL head 추출로 JS 파싱을 피한다. */
function readCappedParts(oc: Database, messageIds: string[]): Map<string, Array<Record<string, unknown>>> {
  const out = new Map<string, Array<Record<string, unknown>>>()
  if (messageIds.length === 0) return out
  for (const id of messageIds) out.set(id, [])
  const rows = oc
    .query(
      `SELECT id, message_id, session_id, length(data) AS len,
              CASE WHEN length(data) <= ${PART_INLINE_LIMIT} THEN data ELSE NULL END AS data,
              json_extract(data,'$.type') AS type,
              json_extract(data,'$.tool') AS tool,
              json_extract(data,'$.callID') AS callID,
              json_extract(data,'$.time') AS timejson,
              substr(json_extract(data,'$.text'),1,${HEAD_KEEP}) AS texthead,
              CASE WHEN json_extract(data,'$.metadata') LIKE '%reasoningEncryptedContent%' THEN 1 ELSE 0 END AS hasenc,
              json_extract(data,'$.state.status') AS status,
              json_extract(data,'$.state.title') AS title,
              json_extract(data,'$.state.time') AS statetime,
               substr(json_extract(data,'$.state.output'),1,${HEAD_KEEP}) AS outhead,
                substr(json_extract(data,'$.state.metadata.output'),1,${HEAD_KEEP}) AS metahead,
                CASE WHEN json_extract(data,'$.state.output') IS NOT NULL THEN 1 ELSE 0 END AS hasout,
               -- B0-5: 타일 명령어 표시용 state.input (32KB 초과면 생략, 제목 폴백).
               substr(json_extract(data,'$.state.input'),1,32769) AS inputjson
       FROM part WHERE message_id IN (SELECT value FROM json_each(?))
       ORDER BY time_created, rowid`,
    )
    .all(JSON.stringify(messageIds)) as PartRow[]
  for (const r of rows) {
    const list = out.get(r.message_id)
    if (!list) continue
    list.push(buildPart(r))
  }
  return out
}

/** 암호문(security) reasoning 판별 — 평문 없이 암호 블록만 있는 파트는 UI에 패널을 그리지 않는다. */
function isEncryptedReasoning(data: string | null | undefined): boolean {
  if (!data) return false
  return data.includes('reasoningEncryptedContent')
}

function buildPart(r: PartRow): Record<string, unknown> {
  const base = { id: r.id, messageID: r.message_id, sessionID: r.session_id }
  if (r.data != null) {
    // 작은 part는 그대로 (호출자가 필요시 cap — 폴링 경로는 프론트 truncate가 2차 방어).
    // 단 암호문 reasoning은 security 플래그를 붙인다 (메타 통째 전달 대신).
    const parsed = safeParse(r.data)
    if (r.type === 'reasoning' && isEncryptedReasoning(r.data)) {
      // 암호문 blob은 프론트로 보내지 않는다 — 플래그만으로 충분하다
      const { metadata: _omit, ...rest } = parsed
      return { ...rest, ...base, security: true }
    }
    return { ...parsed, ...base }
  }
  const notice = `${TRUNCATE_NOTICE} (${Math.max(0, r.len - HEAD_KEEP)} chars omitted)`
  if (r.type === 'text' || r.type === 'reasoning') {
    // NOTE: opencode는 reasoning part를 {type,text,time}만 저장한다 (실DB 11,714건 전수 확인).
    // 서명 필드가 애초에 없으므로 heal은 서명이 아니라 완료 여부로 오염을 판별한다.
    // 암호문 reasoning(metadata에 reasoningEncryptedContent)은 security 플래그만 남긴다.
    const out: Record<string, unknown> = { ...base, type: r.type, time: safeParse(r.timejson), text: `${r.texthead ?? ''}${notice}` }
    if (r.type === 'reasoning' && r.hasenc) out.security = true
    return out
  }
  if (r.type === 'tool') {
    // B0-5: capped 경로에서도 input을 보존한다(타일 명령어 표시용, 32KB 상한).
    const state = buildCappedToolState(r)
    const part: Record<string, unknown> = { ...base, type: 'tool', state }
    if (r.tool) part.tool = r.tool
    if (r.callID) part.callID = r.callID
    return part
  }
  logger.warn(`Oversized part of unexpected type '${r.type}' omitted (id=${r.id}, ${r.len} chars)`)
  return { ...base, type: 'text', text: `[part omitted: ${r.type ?? 'unknown'} output too large (${r.len} chars) — see full log in session]` }
}

/** B0-6: opencode에서 running으로 남은 tool part (age 초과만, 최대 200건).
 * P1-1: 시간 하한을 걸어 고대 잔재(82일 등)는 대상에서 제외한다.
 * 기본 상한 24h — "손대지 않음" 원칙과 맞춘다. */
const RUNNING_PART_MAX_AGE_MS = 24 * 60 * 60_000

export interface RunningToolPart {
  sessionId: string
  messageId: string
  partId: string
  tool: string
  command: string
  updatedAt: number
}

export async function listRunningToolParts(olderThanMs: number, maxAgeMs = RUNNING_PART_MAX_AGE_MS): Promise<RunningToolPart[]> {
  const oc = await openOcDb()
  if (!oc) return []
  try {
    const now = Date.now()
    const cutoffOld = now - Math.max(0, olderThanMs)
    const cutoffNew = now - Math.max(olderThanMs, maxAgeMs)
    const rows = oc
      .query(
        `SELECT session_id AS sid, message_id AS mid, id AS pid,
                json_extract(data,'$.tool') AS tool,
                substr(json_extract(data,'$.state.input.command'),1,200) AS cmd,
                time_updated AS tu
         FROM part
         WHERE json_extract(data,'$.type') = 'tool'
           AND json_extract(data,'$.state.status') = 'running'
           AND time_updated < ?
           AND time_updated > ?
         ORDER BY time_updated ASC
         LIMIT 200`,
      )
      .all(cutoffOld, cutoffNew) as Array<{ sid: string; mid: string; pid: string; tool: string | null; cmd: string | null; tu: number }>
    return rows.map((r) => ({
      sessionId: r.sid,
      messageId: r.mid,
      partId: r.pid,
      tool: r.tool ?? 'tool',
      command: r.cmd ?? '',
      updatedAt: r.tu,
    }))
  } finally {
    oc.close()
  }
}

/**
 * bash-watchdog용: running인 bash/shell/terminal part 상세 (timeout/start 포함).
 * reconcile sweep의 120s 하한과 무관하게 전수 조회하고, 호출자가
 * input.timeout(기본 120s, 상한 600s)+grace로 만료 판정한다.
 * opencode가 kill했는데 part를 running으로 남긴 고착이 대상이다.
 * 24h 초과 고대 잔재는 제외한다.
 */
export interface RunningBashDetail {
  sessionId: string
  messageId: string
  partId: string
  tool: string
  command: string
  /** opencode state.input.timeout (ms). 없으면 120000으로 간주 — 호출자에서 정규화. */
  rawTimeout: number | null
  /** opencode state.time.start (ms). 없으면 null — 호출자가 message.time_created/time_updated로 폴백. */
  rawStart: number | null
  timeUpdated: number
  messageCreated: number | null
}

export async function listRunningBashDetails(maxAgeMs = RUNNING_PART_MAX_AGE_MS): Promise<RunningBashDetail[]> {
  const oc = await openOcDb()
  if (!oc) return []
  try {
    const cutoff = Date.now() - Math.max(0, maxAgeMs)
    const rows = oc
      .query(
        `SELECT p.session_id AS sid, p.message_id AS mid, p.id AS pid,
                json_extract(p.data,'$.tool') AS tool,
                substr(json_extract(p.data,'$.state.input.command'),1,200) AS cmd,
                json_extract(p.data,'$.state.input.timeout') AS timeout,
                json_extract(p.data,'$.state.time.start') AS st,
                p.time_updated AS tu,
                m.time_created AS mc
         FROM part p LEFT JOIN message m ON m.id = p.message_id
         WHERE json_extract(p.data,'$.type') = 'tool'
           AND json_extract(p.data,'$.state.status') = 'running'
           AND json_extract(p.data,'$.tool') IN ('bash','shell','terminal')
           AND p.time_updated > ?
         ORDER BY p.time_updated ASC
         LIMIT 200`,
      )
      .all(cutoff) as Array<{
        sid: string
        mid: string
        pid: string
        tool: string | null
        cmd: string | null
        timeout: number | string | null
        st: number | string | null
        tu: number
        mc: number | null
      }>
    return rows.map((r) => {
      const toNum = (v: number | string | null): number | null => {
        if (typeof v === 'number' && Number.isFinite(v)) return v
        if (typeof v === 'string' && v.trim() !== '') {
          const n = Number(v)
          return Number.isFinite(n) ? n : null
        }
        return null
      }
      return {
        sessionId: r.sid,
        messageId: r.mid,
        partId: r.pid,
        tool: r.tool ?? 'bash',
        command: r.cmd ?? '',
        rawTimeout: toNum(r.timeout),
        rawStart: toNum(r.st),
        timeUpdated: r.tu,
        messageCreated: typeof r.mc === 'number' && Number.isFinite(r.mc) ? r.mc : null,
      }
    })
  } finally {
    oc.close()
  }
}

/**
 * P1-1: 여러 part의 현재 상태를 한 번의 open·쿼리로 읽는다.
 * sweep이 part마다 openOcDb()를 여는 것(최대 200회)을 없애기 위한 배치 경로.
 * 행이 없으면 done(끝난 것으로 간주).
 */
export async function getToolPartStatesBatch(
  pairs: Array<{ sessionId: string; partId: string }>,
): Promise<Map<string, 'running' | 'done'>> {
  const out = new Map<string, 'running' | 'done'>()
  if (pairs.length === 0) return out
  const oc = await openOcDb()
  if (!oc) return out
  try {
    const limited = pairs.slice(0, 250)
    const conds = limited.map(() => '(session_id = ? AND id = ?)').join(' OR ')
    const params: string[] = []
    for (const p of limited) params.push(p.sessionId, p.partId)
    const rows = oc
      .query(`SELECT session_id AS sid, id AS pid, json_extract(data,'$.state.status') AS st FROM part WHERE ${conds}`)
      .all(...params) as Array<{ sid: string; pid: string; st: string | null }>
    const seen = new Set<string>()
    for (const r of rows) {
      seen.add(`${r.sid}:${r.pid}`)
      out.set(`${r.sid}:${r.pid}`, r.st === 'running' ? 'running' : 'done')
    }
    for (const p of limited) {
      const key = `${p.sessionId}:${p.partId}`
      if (!seen.has(key)) out.set(key, 'done')
    }
    return out
  } finally {
    oc.close()
  }
}

/** B0-6: 특정 part의 opencode 기준 상태. 행이 없으면 done(끝난 것으로 간주). */
export async function getToolPartState(
  sessionId: string,
  partId: string,
): Promise<'running' | 'done' | 'unknown'> {
  const oc = await openOcDb()
  if (!oc) return 'unknown'
  try {
    const row = oc
      .query(`SELECT json_extract(data,'$.state.status') AS st FROM part WHERE session_id = ? AND id = ?`)
      .get(sessionId, partId) as { st: string | null } | undefined
    if (!row) return 'done'
    return row.st === 'running' ? 'running' : 'done'
  } finally {
    oc.close()
  }
}

/** 폴링용 최근 N개 전체 메시지 (parts 포함, cap 적용). 응답 순서: 시간 오름차순. */
export async function recentSessionMessages(
  sessionId: string,
  limit = 60,
): Promise<{ total: number; messages: DbFullMessage[] } | null> {
  const lim = Math.max(1, Math.min(200, limit))
  const oc = await openOcDb()
  if (!oc) return null
  try {
    const total = (
      oc.query('SELECT COUNT(*) AS c FROM message WHERE session_id = ?').get(sessionId) as { c: number }
    ).c
    const rows = oc
      .query(
        'SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created DESC, rowid DESC LIMIT ?',
      )
      .all(sessionId, lim) as MessageRow[]
    const asc = rows.reverse()
    const partsByMessage = readCappedParts(
      oc,
      asc.map((r) => r.id),
    )
    const messages = asc.map((r) => ({
      info: { ...safeParse(r.data), id: r.id, sessionID: sessionId },
      parts: partsByMessage.get(r.id) ?? [],
    }))
    return { total, messages }
  } finally {
    oc.close()
  }
}

/**
 * ID 지정 메시지 조회 (선택 출력용). 요청 순서대로 반환, cap 적용.
 * 세션에 관계없이 읽으므로 여러 세션 선택도 한 번에 가져온다.
 */
export async function messagesByIds(ids: string[]): Promise<DbFullMessage[] | null> {
  const uniq = [...new Set((ids ?? []).filter((v) => typeof v === 'string' && v))].slice(0, 200)
  if (uniq.length === 0) return []
  const oc = await openOcDb()
  if (!oc) return null
  try {
    const rows = oc
      .query('SELECT id, session_id AS sid, data FROM message WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(uniq)) as Array<{ id: string; sid: string; data: string }>
    const byId = new Map(rows.map((r) => [r.id, r]))
    const partsByMessage = readCappedParts(
      oc,
      rows.map((r) => r.id),
    )
    const messages: DbFullMessage[] = []
    for (const id of uniq) {
      const r = byId.get(id)
      if (!r) continue
      messages.push({
        info: { ...safeParse(r.data), id: r.id, sessionID: r.sid },
        parts: partsByMessage.get(r.id) ?? [],
      })
    }
    return messages
  } finally {
    oc.close()
  }
}

interface OrderedMessageRow extends MessageRow {
  rid: number
}

/** user 메시지부터 다음 user 직전까지의 message id (shared 턴 경계 규칙과 동일). */
function turnIdsFromOrderedRows(rows: OrderedMessageRow[], userId: string): string[] {
  const start = rows.findIndex((r) => r.id === userId && safeParse(r.data).role === 'user')
  if (start < 0) return []
  let end = start + 1
  while (end < rows.length && safeParse(rows[end]!.data).role !== 'user') end++
  return rows.slice(start, end).map((r) => r.id)
}

function loadOrderedMessageRows(oc: Database, sessionId: string): OrderedMessageRow[] {
  return oc
    .query('SELECT id, data, time_created, rowid AS rid FROM message WHERE session_id = ? ORDER BY time_created, rowid')
    .all(sessionId) as OrderedMessageRow[]
}

/** 한 턴의 마지막 assistant 텍스트 또는 전체 메시지를 그때만 읽는다. */
export async function listSessionMessageTurn(
  sessionId: string,
  userId: string,
  mode: 'last' | 'full',
): Promise<{
  found: boolean
  mode: 'last' | 'full'
  text?: string
  messages: DbFullMessage[]
} | null> {
  const oc = await openOcDb()
  if (!oc) return null
  try {
    const rows = loadOrderedMessageRows(oc, sessionId)
    const ids = turnIdsFromOrderedRows(rows, userId)
    if (ids.length === 0) return { found: false, mode, messages: [] }
    if (mode === 'full') {
      const partsByMessage = readCappedParts(oc, ids)
      const messages = rows
        .filter((r) => ids.includes(r.id))
        .map((r) => ({
          info: { ...safeParse(r.data), id: r.id, sessionID: sessionId },
          parts: partsByMessage.get(r.id) ?? [],
        }))
      return { found: true, mode, messages }
    }
    const lastAssistant = rows
      .filter((r) => ids.includes(r.id) && safeParse(r.data).role === 'assistant')
      .slice(-1)[0]
    if (!lastAssistant) return { found: true, mode, text: '', messages: [] }
    const parts = readCappedParts(oc, [lastAssistant.id]).get(lastAssistant.id) ?? []
    const text = parts
      .filter((p) => p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text as string)
      .join('\n')
    return { found: true, mode, text, messages: [] }
  } finally {
    oc.close()
  }
}

/** 여러 턴을 메시지 id로 풀어 순서대로 반환한다. 턴 수 상한 200. */
export async function messagesByTurns(
  sessionId: string,
  userIds: string[],
): Promise<{ tooMany: boolean; messages: DbFullMessage[] } | null> {
  const turns = [...new Set((userIds ?? []).filter((v) => typeof v === 'string' && v))]
  if (turns.length > 200) return { tooMany: true, messages: [] }
  if (turns.length === 0) return { tooMany: false, messages: [] }
  const oc = await openOcDb()
  if (!oc) return null
  try {
    const rows = loadOrderedMessageRows(oc, sessionId)
    const ids: string[] = []
    for (const userId of turns) {
      for (const id of turnIdsFromOrderedRows(rows, userId)) {
        if (!ids.includes(id)) ids.push(id)
      }
    }
    const partsByMessage = readCappedParts(oc, ids)
    const byId = new Map(rows.map((r) => [r.id, r]))
    const messages = ids.flatMap((id) => {
      const r = byId.get(id)
      if (!r) return []
      return [{
        info: { ...safeParse(r.data), id: r.id, sessionID: sessionId },
        parts: partsByMessage.get(r.id) ?? [],
      }]
    })
    return { tooMany: false, messages }
  } finally {
    oc.close()
  }
}

export interface ReasoningModelStat {
  providerID: string
  modelID: string
  turns: number
}

/**
 * 히스토리에 reasoning을 남긴 모델 분포 (모델 스위치 탐지용).
 * parts 본문은 읽지 않고 id/type만 보므로 전체 로드 없이 집계된다.
 * reasoning이 없는 세션은 빈 배열.
 */
export async function historyReasoningModels(sessionId: string): Promise<ReasoningModelStat[] | null> {
  const oc = await openOcDb()
  if (!oc) return null
  try {
    const rows = oc
      .query(
        `SELECT json_extract(m.data,'$.providerID') AS prov,
                json_extract(m.data,'$.modelID') AS model,
                COUNT(DISTINCT m.id) AS turns
         FROM message m JOIN part p ON p.message_id = m.id
         WHERE m.session_id = ? AND json_extract(p.data,'$.type') = 'reasoning'
         GROUP BY 1, 2`,
      )
      .all(sessionId) as Array<{ prov: unknown; model: unknown; turns: number }>
    return rows
      .filter((r) => typeof r.prov === 'string' && typeof r.model === 'string')
      .map((r) => ({ providerID: r.prov as string, modelID: r.model as string, turns: r.turns }))
  } finally {
    oc.close()
  }
}

/** 점프용 윈도우: around 메시지 전후, 또는 before 방향(앵커 이전) limit개 (parts 포함, cap 적용). */
/**
 * 윈도우 상단 라벨용: anchor보다 오래된 메시지 수(전역 rank).
 * 점프 병합 뒤 캐시에 틈이 생기면 total-len 공식이 gap까지
 * 오래된 쪽으로 잡아 개수가 어긋나므로, 상단 메시지 기준으로 직접 센다.
 */
export async function rankSessionMessage(
  sessionId: string,
  messageId: string,
): Promise<{ total: number; found: boolean; older: number } | null> {
  const oc = await openOcDb()
  if (!oc) return null
  try {
    const total = (
      oc.query('SELECT COUNT(*) AS c FROM message WHERE session_id = ?').get(sessionId) as { c: number }
    ).c
    const anchor = oc
      .query('SELECT time_created AS t, rowid AS r FROM message WHERE session_id = ? AND id = ?')
      .get(sessionId, messageId) as { t: number; r: number } | undefined
    if (!anchor) return { total, found: false, older: 0 }
    const older = (
      oc
        .query(
          'SELECT COUNT(*) AS c FROM message WHERE session_id = ? AND (time_created < ? OR (time_created = ? AND rowid < ?))',
        )
        .get(sessionId, anchor.t, anchor.t, anchor.r) as { c: number }
    ).c
    return { total, found: true, older }
  } finally {
    oc.close()
  }
}
export async function windowSessionMessages(
  sessionId: string,
  aroundId: string,
  limit = 30,
  direction: 'around' | 'before' = 'around',
): Promise<{ total: number; found: boolean; messages: DbFullMessage[]; hasMore: boolean } | null> {
  const lim = Math.max(1, Math.min(100, limit))
  const oc = await openOcDb()
  if (!oc) return null
  try {
    const total = (
      oc.query('SELECT COUNT(*) AS c FROM message WHERE session_id = ?').get(sessionId) as { c: number }
    ).c
    const anchor = oc
      .query('SELECT time_created AS t, rowid AS r FROM message WHERE session_id = ? AND id = ?')
      .get(sessionId, aroundId) as { t: number; r: number } | undefined
    if (!anchor) return { total, found: false, messages: [] }
    const rank = (
      oc
        .query(
          'SELECT COUNT(*) AS c FROM message WHERE session_id = ? AND (time_created < ? OR (time_created = ? AND rowid < ?))',
        )
        .get(sessionId, anchor.t, anchor.t, anchor.r) as { c: number }
    ).c
    // around: 앵커 전후 절반씩. before: 앵커 이전 limit개만 (load-more용).
    // rank는 앵커보다 앞선 메시지 수이므로, before는 [rank-take, rank) 구간만
    // 읽어야 앵커 자신·이후가 섞이지 않는다 (rank < lim이면 앞에서부터 rank개).
    const offset = direction === 'before' ? Math.max(0, rank - lim) : Math.max(0, rank - Math.floor(lim / 2))
    const take = direction === 'before' ? rank - offset : lim
    const hasMore = offset > 0
    const rows = oc
      .query(
        'SELECT id, data, time_created FROM message WHERE session_id = ? ORDER BY time_created, rowid LIMIT ? OFFSET ?',
      )
      .all(sessionId, take, offset) as MessageRow[]
    const partsByMessage = readCappedParts(
      oc,
      rows.map((r) => r.id),
    )
    const messages = rows.map((r) => ({
      info: { ...safeParse(r.data), id: r.id, sessionID: sessionId },
      parts: partsByMessage.get(r.id) ?? [],
    }))
    return { total, found: true, messages, hasMore }
  } finally {
    oc.close()
  }
}
