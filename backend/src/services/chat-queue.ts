import type { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { opencodeServerManager } from './opencode-single-server'
import { ensureServerAuth } from './opencode-auth'
import { isReasoningMismatchText, healReasoningTail, sweepPollutedStubs, asOutgoingModel, preSendStripIfMismatch, findNewMismatch } from './reasoning-heal'
import { stripAllReasoningParts, truncateSessionMessages, deleteSessionMessage } from './opencode-db'
import { recentSessionMessages } from './session-message-db'
import { getWorkspacePath } from '@opencode-webui/shared'
import { getSessionStatusRow, setSessionCancelled, markSessionStatusIdle } from '../db/session-status-queries'
import { resolveLiveDirectory, resolveRepoId } from './command-runs'
import { buildRecall, readRecallPrefs } from './recall'
import { logger } from '../utils/logger'
import { formatErrorDetail } from '../utils/error-detail'
import { isProviderContext400 } from '../lib/provider-error'

let queueDb: Database | null = null
export function setChatQueueDb(db: Database): void {
  queueDb = db
}

/** 큐 아이템 종류. chat=채팅 발송, 나머지는 파괴적 op(순서 보장 실행). */
export type QueueItemKind = 'chat' | 'truncate' | 'delete' | 'compact'

export interface QueuedChat {
  id: string
  kind: QueueItemKind
  text: string
  /** truncate/delete 대상 메시지 ID (op 아이템만). */
  messageID?: string
  createdAt: number
  status: 'queued' | 'sending' | 'failed'
  model?: { providerID: string; modelID: string }
  agent?: string
  /** 세션 리뷰/자동변경 오버라이드 스냅샷 (undefined면 상속 = 레포 DB 설정). */
  reviewWanted?: boolean
  autoApply?: boolean
  /** sending으로 바뀐 시각. 장시간 sending 고착(nw오류·장시간 턴) 감지용. */
  sendingSince?: number
  /** failed로 바뀐 시각. 일시적 네트워크 오류 후 자동 재시도 쿨다운용. */
  failedAt?: number
  /** 누적 실패 횟수(타임아웃 제외). 영구 failed 판정용. */
  attempts?: number
}

export interface EnqueueOptions {
  model?: { providerID: string; modelID: string }
  agent?: string
  reviewWanted?: boolean
  autoApply?: boolean
  kind?: QueueItemKind
  /** truncate/delete 대상 메시지 ID (op 아이템 필수). */
  messageID?: string
  /** true면 맨 앞(발송 중 헤드 뒤)에 넣는다 — compact 등 우선 op용. */
  toTop?: boolean
}

/** op 아이템 표시 라벨 (strip 렌더용 — text 필드에 저장). */
export function opItemLabel(kind: QueueItemKind, messageID?: string): string {
  if (kind === 'compact') return 'Compact summary'
  const short = messageID && messageID.length > 8 ? `…${messageID.slice(-8)}` : (messageID ?? '')
  return kind === 'truncate' ? `Truncate from ${short}` : `Delete ${short}`
}

export type CompactionSlashName = 'compact' | 'summarize'

export function matchCompactionSlash(commandName: string): CompactionSlashName | null {
  const name = commandName.trim()
  if (name === 'compact' || name === 'summarize') return name
  return null
}

const MAX_QUEUE_LENGTH = 20
const REQUEST_TIMEOUT_MS = 1_500
// opencode는 턴이 끝나야 응답 헤더를 보낸다. SAP 분석 같은 장시간 턴(로그상 9분+)이
// 90초에 항상 TimeoutError가 나서 sending limbo가 반복되므로 proxy long-running(600s)에 맞춘다.
const SEND_HEADERS_TIMEOUT_MS = 600_000
const FLUSH_RETRY_BACKOFF_MS = 2_000
// sending이 이 시간을 넘겨도 idle이 관측되지 않으면 고착 의심으로 warn을 남긴다
// (자동 제거는 중복 전송 위험이 있어 하지 않는다 — 사용자가 retry/requeue로 해제).
const SENDING_STUCK_WARN_MS = 10 * 60_000

// In-memory, per-session FIFO of user messages typed while the assistant was
// still generating. The session status poller (2s) flushes them one at a time
// whenever the session is idle again. Lost on backend restart by design.
const queues = new Map<string, QueuedChat[]>()
const failedUntil = new Map<string, number>()
// 연속 실패 횟수. 상한을 넘기면 failed로 고정한다
// (폴더명 변경 등으로 디렉터리가 깨졌을 때 수십 번 중복 발송 방지).
// failed 헤드는 순서 유지를 위해 다음 항목을 막는다. 사용자가 X로 지우거나
// 수동 재시도(retry)하면 해제. 자동 재시도는 하지 않는다 (retry storm 방지).
const failCount = new Map<string, number>()
const MAX_CONSECUTIVE_FAILURES = 1
// 타임아웃은 failed로 고정하지 않는다. 5분 턴이 끊겼다고 failed가 되면
// 장시간 작업이 무조건 큐를 멈추므로, queued 유지 + 백오프로 계속 자동
// 재시도한다. 독성 메시지는 사용자가 X로 지우거나 수동 retry한다.
const TIMEOUT_RETRY_BACKOFF_MS = 10_000
const inFlight = new Set<string>()
// dispatchHead 동시 진입 가드. 폴러(1s) + proxy 완료 콜백(150ms)이 같은 세션에
// fire-and-forget으로 들어오면, sending 확정 분기의 await 사이로 두 호출이
// 겹쳐 head를 두 번 splice하고 대기 중이던 다음 메시지를 유실한다
// (idle 관측 7ms 간격 double-confirm). 한 호출이 끝나면 다음 틱이 이어받는다.
const dispatchActive = new Set<string>()
// 발송 중 fetch를 취소하기 위한 세션별 AbortController.
// clearSendingOnAbort/clearQueuedChats(중단 버튼)가 이것을 abort한다.
// 없으면 600s 타임아웃 fetch가 살아남아 취소 후에도 실패 accounting/재발송을 일으킨다.
const inFlightControllers = new Map<string, AbortController>()
function abortInFlight(sessionID: string): void {
  const ac = inFlightControllers.get(sessionID)
  if (!ac) return
  try { ac.abort() } catch {}
  inFlightControllers.delete(sessionID)
}
// 턴 종료(idle 관측)로 우리가 직접 끊은 세션 — 오류가 아니라 정상 종료다.
const idleReleasedSessions = new Set<string>()
// 발송 이후 "세션이 busy 였음"을 확인한 시각. idle 로 판단해 요청을 끊을 때의
// 안전장치로 쓴다(발송 직후 opencode 가 아직 busy 로 안 올라온 시점의 오발 방지).
const busyObservedAt = new Map<string, number>()
/**
 * 턴이 끝났는데 업스트림 응답이 안 온 경우, 붙어 있는 요청을 끊는다.
 *
 * 문제: opencode 는 턴이 끝나면 응답을 돌려주지만, 회선이 끊기거나 응답이
 * 유실되면 백단은 최대 600초(SEND_HEADERS_TIMEOUT_MS) 동안 계속 대기한다.
 * ⇒ 서버가 스스로 "턴 종료"를 감지해 대기를 끝낸다.
 */
function releaseInFlightOnIdle(sessionID: string): void {
  const ac = inFlightControllers.get(sessionID)
  if (!ac) return
  idleReleasedSessions.add(sessionID)
  try { ac.abort() } catch {}
}
const QUOTA_BODY_PATTERNS = [
  'insufficient_quota',
  'insufficient balance',
  'quota exceeded',
  'exceeded your current quota',
  'freeusagelimit',
  'subscriptionusagelimit',
  'usage_not_included',
  'payment required',
  'add credits',
]
/** 결제/쿼터 거부는 재시도해도 성공하지 않는다 → 즉시 failed (5회 재시도 스톰 방지). */
export function isQuotaRejection(status?: number, bodyText?: string): boolean {
  if (status === 402) return true
  if (!bodyText) return false
  const lower = bodyText.toLowerCase()
  if (!QUOTA_BODY_PATTERNS.some((p) => lower.includes(p))) return false
  if (status === undefined) return true
  return status === 429 || status === 400 || status === 402 || status === 403
}
/**
 * opencode 내부 타임아웃(300s/5분) 등 시간 초과 실패 판정.
 * 장시간 턴이 서버에서 끊기면 504(또는 timeout 문구의 5xx)로 돌아오는데,
 * 기존에는 일반 실패로 세어 MAX_CONSECUTIVE_FAILURES=1에 즉시 failed가 되고
 * failed 헤드가 큐 전체를 막았다. 일시적(transient)으로 보고 queued 유지 +
 * 백오프로 자동 재시도한다. proxy.ts의 isTimeoutResponse와 같은 기준.
 */
export function isTimeoutFailure(status?: number, bodyText?: string): boolean {
  if (status === 504 || status === 408) return true
  if (status !== undefined && status >= 500 && status <= 599 && bodyText) {
    const lower = bodyText.toLowerCase()
    return (
      lower.includes('timeout') ||
      lower.includes('timed out') ||
      lower.includes('deadline exceeded') ||
      lower.includes('deadline')
    )
  }
  return false
}
// 세션별 opencode 디렉터리. busy 체크·발송을 세션의 실제 디렉터리로 조회해야
// workspace 기준으로 조회해 repo 세션을 idle 로 오판하지 않는다.
const queueDirs = new Map<string, string>()
// 마지막으로 busy 가 관측된 시각. generation이 끝나는 순간이 아니라 working
// 표시가 꺼진 뒤에 발송되도록 idle grace를 둔다 (상태 전이·폴러 지연 흡수).
const lastBusyAt = new Map<string, number>()
const IDLE_GRACE_MS = 250
const quickModeSessions = new Set<string>()
export function setQuickMode(sessionID: string, enabled: boolean): void {
  if (enabled) quickModeSessions.add(sessionID)
  else quickModeSessions.delete(sessionID)
}
export function isQuickMode(sessionID: string): boolean {
  return quickModeSessions.has(sessionID)
}
// 일시정지(Stop): 이 세션의 큐 신규 발송만 멈춘다 (세션별).
// 이미 sending으로 넘어간 항목은 건드리지 않는다 — pause로 opencode 턴을
// 끊을 수 없어 queued로 되돌리면 표기만 멈춘 것처럼 되고 resume 시 중복
// 발송된다. 중단(Stop)의 턴 취소는 /abort 경로(clearSendingOnAbort)가 담당.
const pausedSessions = new Set<string>()
export function setQueuePaused(sessionID: string, paused: boolean): void {
  if (paused) pausedSessions.add(sessionID)
  else pausedSessions.delete(sessionID)
  logger.info(`Queue ${paused ? 'paused' : 'resumed'} for session ${sessionID}`)
}
export function isQueuePaused(sessionID: string): boolean {
  return pausedSessions.has(sessionID)
}
export function hasAnyQueuedChats(): boolean {
  return queues.size > 0
}
export function hasQueuedChatsForSession(sessionID: string): boolean {
  const q = queues.get(sessionID)
  return !!q && q.length > 0
}

export function listQueuedChats(sessionID: string): QueuedChat[] {
  return queues.get(sessionID) ?? []
}

/**
 * B0-6: 임계값을 넘게 sending에 머문 큐 헤드 목록 (재시작 시 소멸 — 인메모리).
 * 항목을 지우지 않는다 — idle 확정은 기존 경로(dispatchHead)가 처리한다.
 */
export function listStaleSending(thresholdMs: number): Array<{ sessionId: string; since: number; directory?: string }> {
  const now = Date.now()
  const out: Array<{ sessionId: string; since: number; directory?: string }> = []
  for (const [sid, queue] of queues) {
    const head = queue[0]
    if (head?.status === 'sending' && head.sendingSince && now - head.sendingSince >= thresholdMs) {
      out.push({ sessionId: sid, since: head.sendingSince, directory: queueDirs.get(sid) })
    }
  }
  return out
}

/** B0-6: 임계값을 넘긴 큐 경로 in-flight (발송 시각은 sendingSince). */
export function listStaleQueueInFlight(thresholdMs: number): Array<{ sessionId: string; since: number; directory?: string }> {
  const now = Date.now()
  const out: Array<{ sessionId: string; since: number; directory?: string }> = []
  for (const sid of inFlight) {
    const since = queues.get(sid)?.[0]?.sendingSince ?? 0
    if (since && now - since >= thresholdMs) out.push({ sessionId: sid, since, directory: queueDirs.get(sid) })
  }
  return out
}

/**
 * B0-6 sweep용 — 컨트롤러만 끊고 큐 항목은 남긴다.
 * 항목 제거·확정은 기존 idle 관찰 경로가 맡는다(유실 방지).
 */
export function abortQueueInFlight(sessionId: string): void {
  abortInFlight(sessionId)
}

export function enqueueQueuedChat(sessionID: string, text: string, directory?: string, opts?: EnqueueOptions): QueuedChat[] {
  const kind = opts?.kind ?? 'chat'
  let trimmed: string
  let messageID: string | undefined
  if (kind === 'chat') {
    trimmed = text.trim()
    if (!trimmed) throw new Error('text is required for chat queue items')
  } else if (kind === 'compact') {
    if (!opts?.model?.providerID || !opts?.model?.modelID) throw new Error('model is required for compact queue items')
    trimmed = text?.trim() || opItemLabel(kind)
  } else {
    if (!opts?.messageID) throw new Error(`messageID is required for ${kind} queue items`)
    messageID = opts.messageID
    trimmed = text?.trim() || opItemLabel(kind, messageID)
  }
  const queue = queues.get(sessionID) ?? []
  const item: QueuedChat = {
    id: crypto.randomUUID(),
    kind,
    text: trimmed,
    ...(messageID ? { messageID } : {}),
    createdAt: Date.now(),
    status: 'queued',
    ...(opts?.model ? { model: opts.model } : {}),
    ...(opts?.agent ? { agent: opts.agent } : {}),
    ...(opts?.reviewWanted !== undefined ? { reviewWanted: opts.reviewWanted } : {}),
    ...(opts?.autoApply !== undefined ? { autoApply: opts.autoApply } : {}),
  }
  if (opts?.toTop) {
    // 발송 중 헤드는 슬롯이라 건드리지 않는다 — 그 뒤(1번)에 넣는다.
    const headLocked = queue[0]?.status === 'sending'
    queue.splice(headLocked ? 1 : 0, 0, item)
    while (queue.length > MAX_QUEUE_LENGTH) queue.pop()
  } else {
    queue.push(item)
    while (queue.length > MAX_QUEUE_LENGTH) queue.shift()
  }
  queues.set(sessionID, queue)
  if (directory) queueDirs.set(sessionID, directory)
  logger.info(`Queued ${kind} for session ${sessionID} (position ${queue.length})`)
  return [...queue]
}

/**
 * edit-resend 원자 삽입: [truncate, 본문]을 한 번에 큐 맨앞(발송 중 헤드 뒤)에 넣는다.
 * 두 번 나눠 넣으면 사이 폴링에 본문이 먼저 발송돼 send -> truncate이 된다.
 * 동기 splice라 중간 발송이 끼어들 수 없고, 호출부(route)가 한 번만 flush한다.
 */
export function enqueueResend(
  sessionID: string,
  text: string,
  messageID: string,
  directory?: string,
  opts?: Pick<EnqueueOptions, 'model' | 'agent' | 'reviewWanted' | 'autoApply'>,
): QueuedChat[] {
  const trimmed = text.trim()
  if (!trimmed) throw new Error('text is required for chat queue items')
  if (!messageID) throw new Error('messageID is required for truncate queue items')
  const queue = queues.get(sessionID) ?? []
  const now = Date.now()
  const trunc: QueuedChat = {
    id: crypto.randomUUID(),
    kind: 'truncate',
    text: opItemLabel('truncate', messageID),
    messageID,
    createdAt: now,
    status: 'queued',
  }
  const body: QueuedChat = {
    id: crypto.randomUUID(),
    kind: 'chat',
    text: trimmed,
    createdAt: now,
    status: 'queued',
    ...(opts?.model ? { model: opts.model } : {}),
    ...(opts?.agent ? { agent: opts.agent } : {}),
    ...(opts?.reviewWanted !== undefined ? { reviewWanted: opts.reviewWanted } : {}),
    ...(opts?.autoApply !== undefined ? { autoApply: opts.autoApply } : {}),
  }
  // 발송 중 헤드는 슬롯이라 건드리지 않는다 — 그 뒤(1번)에 [truncate, 본문] 순서로 넣는다.
  const headLocked = queue[0]?.status === 'sending'
  queue.splice(headLocked ? 1 : 0, 0, trunc, body)
  while (queue.length > MAX_QUEUE_LENGTH) queue.pop()
  queues.set(sessionID, queue)
  if (directory) queueDirs.set(sessionID, directory)
  logger.info(`Queued resend (truncate+chat) for session ${sessionID} (position ${queue.length})`)
  return [...queue]
}

export function removeQueuedChat(sessionID: string, id: string): boolean {
  const queue = queues.get(sessionID)
  if (!queue) return false
  const index = queue.findIndex((item) => item.id === id)
  if (index === -1) return false
  const [removed] = queue.splice(index, 1)
  if (removed?.status === 'sending') {
    // 발송 중 항목을 X로 지우면 진행 중 fetch도 끊는다 — 아니면 settle 시
    // 실패 accounting/backoff가 걸려 다음 전송이 막힌다.
    abortInFlight(sessionID)
    markRecentlyAborted(sessionID)
  }
  if (queue.length === 0) {
    queues.delete(sessionID)
    queueDirs.delete(sessionID)
    failCount.delete(sessionID)
    failedUntil.delete(sessionID)
  }
  return true
}

/**
 * 세션 모델 변경 시 큐에 스냅샷된 모델을 새 모델로 동기화한다.
 * enqueue 시점에 박아둔 model 때문에 세션 모델을 바꿔도 stale 모델로
 * 발송되던 버그 대응. 발송 중(sending)은 이미 opencode로 넘어가 회수
 * 불가이므로 건드리지 않고, 발송 대기(queued)·실패(failed)만 갱신한다.
 * failed도 갱신해야 재시도가 깨진 모델로 반복 실패하지 않는다.
 * 큐가 없으면 null (호출자는 no-op 성공으로 취급).
 */
export function updateQueuedChatsModel(
  sessionID: string,
  model: { providerID: string; modelID: string },
): QueuedChat[] | null {
  const queue = queues.get(sessionID)
  if (!queue) return null
  for (const item of queue) {
    // op(truncate/delete)는 모델과 무관 — 건드리지 않는다 (failed op도 수동 retry까지 유지).
    if (item.status === 'sending' || item.kind !== 'chat') continue
    item.model = { ...model }
    // 모델이 바뀌었으니 이전 실패 카운트/시각은 무효 — 새 모델로 즉시 재시도 가능하게
    if (item.status === 'failed') {
      item.status = 'queued'
      delete item.failedAt
      delete item.sendingSince
    }
  }
  failCount.delete(sessionID)
  failedUntil.delete(sessionID)
  logger.info(`Updated queued chat model for session ${sessionID} to ${model.providerID}/${model.modelID}`)
  return [...queue]
}

/**
 * 대기열 순서 변경. toTop 이면 맨 앞(최우선)으로, 아니면 한 칸 위로.
 * 이미 첫 항목이거나 id 를 못 찾으면 현재 큐를 그대로 돌려준다(변화 없음).
 * 전송 중(sending)인 헤드는 발송 슬롯이라 건드리지 않는다: sending 항목
 * 자체는 이동 불가, 다른 항목도 헤드 앞으로 못 간다 (최소 index 1).
 */
export function moveQueuedChat(sessionID: string, id: string, toTop: boolean): QueuedChat[] | null {
  const queue = queues.get(sessionID)
  if (!queue) return null
  const index = queue.findIndex((item) => item.id === id)
  if (index <= 0) return [...queue]
  if (queue[index]?.status === 'sending') return [...queue]
  const headLocked = queue[0]?.status === 'sending'
  const removed = queue.splice(index, 1)
  const item = removed[0]
  if (!item) return [...queue]
  if (toTop) queue.splice(headLocked ? 1 : 0, 0, item)
  else queue.splice(Math.max(index - 1, headLocked ? 1 : 0), 0, item)
  return [...queue]
}

const recentlyAbortedBackend = new Set<string>()

function markRecentlyAborted(sessionID: string): void {
  recentlyAbortedBackend.add(sessionID)
  setTimeout(() => recentlyAbortedBackend.delete(sessionID), 5000)
}

/** 중단(abort) 시 호출: 세션의 대기열 전체를 비운다. */
export function clearQueuedChats(sessionID: string): number {
  abortInFlight(sessionID)
  markRecentlyAborted(sessionID)
  const queue = queues.get(sessionID)
  if (!queue) return 0
  const count = queue.length
  queues.delete(sessionID)
  queueDirs.delete(sessionID)
  failCount.delete(sessionID)
  failedUntil.delete(sessionID)
  logger.info(`Cleared ${count} queued chat(s) for session ${sessionID}`)
  return count
}

export function clearSendingOnAbort(sessionID: string): void {
  abortInFlight(sessionID)
  const queue = queues.get(sessionID)
  if (queue) {
    const idx = queue.findIndex((item) => item.status === 'sending')
    if (idx !== -1) {
      queue.splice(idx, 1)
      if (queue.length === 0) {
        queues.delete(sessionID)
        queueDirs.delete(sessionID)
      }
      logger.info(`Cleared sending item for session ${sessionID} on abort`)
    }
  }
  lastBusyAt.delete(sessionID)
  failedUntil.delete(sessionID)
  failCount.delete(sessionID)
  markRecentlyAborted(sessionID)
}

/**
 * Sends the head of every idle session's queue. Only one message per session
 * per cycle: sending starts a new turn, so the rest wait until the poller sees
 * the session idle again. Dispatch failures re-queue the item at the front
 * with a backoff so a broken OpenCode server cannot spin the flusher.
 *
 * Removal is confirm-based: the head is marked `sending` and STAYS visible
 * until the turn is confirmed — HTTP 2xx (opencode answers after the turn)
 * removes it immediately, a timeout keeps it `sending` until the session
 * goes idle again (turn finished), and only connect errors go back to queued.
 *
 * Idle gate: opens a /session/status check BEFORE handing the message to
 * OpenCode so the next queued message is not pushed while the previous
 * answer is still generating. While busy the head stays queued and the
 * status poller retries once the session goes idle.
 */
async function dispatchHead(base: string, sessionID: string): Promise<void> {
  if (dispatchActive.has(sessionID)) return
  dispatchActive.add(sessionID)
  try {
  if ((failedUntil.get(sessionID) ?? 0) > Date.now()) return
  const queue = queues.get(sessionID)
  if (!queue || queue.length === 0) return
  const next = queue[0]
  if (!next) return
  // failed는 수동 retry/X까지 유지한다 — 자동 재시도 없음.
  // 폴러·쿨다운에 의한 자동 재전송이 동일 텍스트를 새 턴으로 반복 생성해
  // 세션을 도배하던(retry storm) 문제 대응. 일시적 nw오류는 connect-error
  // 분기(queued 유지 + 백오프)가 담당하고, 진짜 실패는 사용자가 직접 재시도한다.
  if (next.status === 'failed') {
    return
  }
  if (next.status === 'sending') {
    // 전송은 됐는데 응답 미확인 상태. 세션이 idle이면 턴이 끝난 것으로 보고 제거(확정).
    // (발송 중이어도 이 분기에 들어온다 — 턴 종료 감지로 붙어 있는 요청을 끊어야 해서)
    if (await isSessionBusy(sessionID)) {
      lastBusyAt.set(sessionID, Date.now())
      busyObservedAt.set(sessionID, Date.now())
      // 장시간 sending 고착(nw오류·장시간 턴) 경고 — 자동 제거는 중복 전송 위험이 있어 안 한다.
      const since = next.sendingSince ?? 0
      if (since && Date.now() - since > SENDING_STUCK_WARN_MS) {
        logger.warn(`Queued chat for session ${sessionID} stuck in sending for ${Math.round((Date.now() - since) / 60000)}min (still busy). User can abort or POST /api/chat-queue/${sessionID}/${next.id}/retry to requeue.`)
        // warn 스팸 방지: 다음 warn은 한 쿨다운 뒤에
        next.sendingSince = Date.now()
      }
      return
    }
    // idle = 턴 종료 확인.
    const dispatchedAt = next.sendingSince ?? 0
    if (inFlight.has(sessionID)) {
      // 발송 중 — 턴 종료가 확인됐다면(발송 이후 busy 관측 후 idle) 붙어 있는
      // 요청을 끊는다(백단이 최대 600초 계속 대기하는 문제).
      // (busy 를 한 번도 못 봤으면 끊지 않는다 — 오발 방지)
      if ((busyObservedAt.get(sessionID) ?? 0) >= dispatchedAt) {
        releaseInFlightOnIdle(sessionID)
      }
      // 확정은 아래 'idle 관찰' 경로가 맡는다 — 지금 제거하면 발송 실패 시 유실된다.
      return
    }
    // 위 await들(isSessionBusy) 사이로 다른 발송 경로가 끼어들 수 있어 확정 직전
    // head를 재확인한다. stale `next`로 splice하면 대기 중이던 다음 메시지가
    // 조용히 삭제된다 (idle 7ms 간격 double-confirm 유실 버그).
    const live = queues.get(sessionID)
    if (!live || live[0]?.id !== next.id || live[0]?.status !== 'sending') return
    live.splice(0, 1)
    if (live.length === 0) {
      queues.delete(sessionID)
      queueDirs.delete(sessionID)
    }
    failedUntil.delete(sessionID)
    failCount.delete(sessionID)
    logger.info(`Confirmed queued chat delivered to session ${sessionID} (idle observed)`)
    return
  }
  // 일시정지 중에는 신규 발송만 멈춘다 (위 sending 확정 분기는 그대로 통과).
  if (pausedSessions.has(sessionID)) return
  if (await isSessionBusy(sessionID)) {
    lastBusyAt.set(sessionID, Date.now())
    return
  }
  // generation 종료 직후가 아니라 working 표시가 꺼진 뒤에 발송한다.
  // 상태 전이·폴러 지연 동안의 플래핑 발송을 막는다.
  if (Date.now() - (lastBusyAt.get(sessionID) ?? 0) < IDLE_GRACE_MS) return

  // await 동안 다른 발송 경로(폴러 / proxy flush)가 이 slot 을 선점했을 수 있으므로 재검사.
  // 일시정지된 세션은 여기서도 멈춘다 (busy 대기 중 pause가 끼어든 TOCTOU 대응).
  if (pausedSessions.has(sessionID)) return
  if (inFlight.has(sessionID)) return
  if ((failedUntil.get(sessionID) ?? 0) > Date.now()) return
  const current = queues.get(sessionID)
  if (!current || current.length === 0 || current[0]?.id !== next.id) return

  // 파괴적 op(truncate/delete/compact): 채팅과 같은 FIFO 슬롯으로 순서 보장 실행한다.
  // busy·pause·backoff 게이트는 위에서 이미 통과했다.
  if (next.kind === 'truncate' || next.kind === 'delete' || next.kind === 'compact') {
    next.status = 'sending'
    next.sendingSince = Date.now()
    inFlight.add(sessionID)
    logger.info(`Dispatching queued ${next.kind} op to session ${sessionID}; ${listQueuedChats(sessionID).length} remaining`)
    void dispatchOpItem(sessionID, next)
      .then((result) => {
        if (recentlyAbortedBackend.has(sessionID)) {
          failedUntil.delete(sessionID)
          return
        }
        if (result === true) {
          removeHeadIf(sessionID, next.id)
          failedUntil.delete(sessionID)
          failCount.delete(sessionID)
          logger.info(`Flushed queued ${next.kind} op to session ${sessionID}; ${listQueuedChats(sessionID).length} remaining`)
        } else if (result === 'transient') {
          recordTransientTimeout(sessionID, next.id)
        } else {
          recordFailure(sessionID, next.id)
        }
      })
      .catch((error) => {
        if (recentlyAbortedBackend.has(sessionID)) {
          failedUntil.delete(sessionID)
          return
        }
        logger.warn(`Queued ${next.kind} op errored for session ${sessionID}:`, error)
        recordTransientTimeout(sessionID, next.id)
      })
      .finally(() => {
        inFlight.delete(sessionID)
        inFlightControllers.delete(sessionID)
      })
    return
  }

  // 제거는 확정 후에만: sending 표시 후 응답 확인(HTTP 2xx 즉시, 타임아웃은 idle 관찰) 시 제거.
  // 실패(연결 에러·거부)는 queued로 되돌리고 backoff.
  next.status = 'sending'
  next.sendingSince = Date.now()
  // 이번 발송의 busy 관측 기록을 초기화한다 (이전 턴 관측을 재사용하지 않는다).
  busyObservedAt.delete(sessionID)

  inFlight.add(sessionID)
  logger.info(`Dispatching queued chat to session ${sessionID}; ${listQueuedChats(sessionID).length} remaining`)

  const dispatchStartedAt = Date.now()
  void dispatchQueuedChat(base, sessionID, next)
    .then((result) => {
      // 중단 직후 도착한 결과는 무시한다 — 취소된 슬롯에 실패 accounting/backoff를
      // 걸면 다음 전송까지 막혀 "취소 안됨"처럼 보인다.
      if (recentlyAbortedBackend.has(sessionID)) {
        failedUntil.delete(sessionID)
        return
      }
      if (result.sent) {
        removeHeadIf(sessionID, next.id)
        failedUntil.delete(sessionID)
        failCount.delete(sessionID)
        // 같은 텍스트의 뒤쪽 중복(더블 전송 등)은 이번 성공으로 전달된 것으로 보고 제거.
        // sending은 drop 대상에서 제외된다 (이미 opencode로 넘어감).
        dropDeliveredDuplicates(sessionID, next.text)
        logger.info(`Flushed queued chat to session ${sessionID}; ${listQueuedChats(sessionID).length} remaining`)
      } else if (result.nonRetryable) {
        // reasoning encrypted_content 불일치 같은 결정적 400은 재시도해도 절대
        // 성공하지 않는다. 5회 쿨다운 재시도로 시간만 끌지 말고 즉시 failed로
        // 고정해 사용자가 가위(truncate)·모델 원복으로 복구하게 한다.
        recordDeterministicFailure(sessionID, next.id, result.detail)
      } else if (result.timeout) {
        // opencode 확정 타임아웃(504): 턴은 이미 죽었다. 같은 메시지를 새 턴으로
        // 다시 보내면 매번 시간초과되므로 재시도 없이 즉시 failed로 끊는다 —
        // 그래야 세션이 풀리고 opencode가 다음 작업으로 이어간다.
        recordTimeoutFailure(sessionID, next.id, result.detail)
      } else if (result.transient) {
        // opencode 타임아웃(5분 내부 타임아웃 등): failed로 고정하지 않고
        // queued 유지 + 백오프로 자동 재시도한다.
        recordTransientTimeout(sessionID, next.id)
      } else {
        recordFailure(sessionID, next.id)
      }
    })
    .catch((error) => {
      // 사용자 중단으로 끊긴 fetch는 에러가 아니다 — 실패로 세지 않는다.
      if (recentlyAbortedBackend.has(sessionID)) {
        failedUntil.delete(sessionID)
        return
      }
      // 우리가 "턴 종료 확인"으로 직접 끊은 요청 — 오류가 아니라 정상 종료다.
      if (idleReleasedSessions.delete(sessionID)) {
        failedUntil.delete(sessionID)
        logger.info(
          `Queued chat for session ${sessionID} upstream released after turn end (idle observed) ` +
          `after ${Math.round((Date.now() - dispatchStartedAt) / 1000)}s (${formatErrorDetail(error)})`,
        )
        return
      }
      logger.warn(
        `Queued chat flush errored for session ${sessionID}: ${formatErrorDetail(error, Date.now() - dispatchStartedAt)}`,
      )
      // OpenCode는 턴이 끝나야 응답 헤더를 보낼 수 있어 타임아웃은 거의 확실히
      // 전달됐다는 뜻이다. sending 유지 → idle 관찰 시 제거(확정). 타임아웃은 실패로 세지 않는다.
      const name = (error as { name?: string })?.name
      const code = ((error as { cause?: { code?: unknown } })?.cause?.code
        ?? (error as { code?: unknown })?.code) as string | undefined
      const connectError = typeof code === 'string'
        && ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED'].includes(code.toUpperCase())
      if (connectError) {
        // NW 단절: failed로 고정하지 않고 queued 유지 + 백오프만 — 네트워크 회복 시 자동 재개
        markHeadQueued(sessionID, next.id)
        failedUntil.set(sessionID, Date.now() + FLUSH_RETRY_BACKOFF_MS)
        logger.info(`Queued chat for session ${sessionID} connect error (${code}), keep queued for auto-retry after NW recovery`)
        return
      }
      if (name === 'TimeoutError' || name === 'AbortError') {
        failedUntil.set(sessionID, Date.now() + FLUSH_RETRY_BACKOFF_MS)
        logger.warn(
          `Queued chat for session ${sessionID} send aborted/timeout after ${Math.round((Date.now() - dispatchStartedAt) / 1000)}s ` +
          `(${formatErrorDetail(error)}) — item stays 'sending' until idle is observed`,
        )
        return
      }
      // 그 외 전송 오류(HTTP 응답 없이 fetch가 죽은 경우 — 5분 턴 중 서버측
      // 타임아웃으로 연결이 끊긴 형태 포함): 턴의 생사를 알 수 없으므로 failed로
      // 고정하지 않고 transient로 queued 유지 + 백오프한다. 서버가 정말 죽었으면
      // 다음 발송 전 busy 게이트(상태 조회 실패=busy 취급)가 발송을 막는다.
      recordTransientTimeout(sessionID, next.id)
    })
    .finally(() => {
      inFlight.delete(sessionID)
      inFlightControllers.delete(sessionID)
      idleReleasedSessions.delete(sessionID)
    })
  } finally {
    dispatchActive.delete(sessionID)
  }
}

function recordFailure(sessionID: string, id: string): void {
  const count = (failCount.get(sessionID) ?? 0) + 1
  failCount.set(sessionID, count)
  const queue = queues.get(sessionID)
  const head = queue?.[0]?.id === id ? queue[0] : undefined
  if (head) {
    head.attempts = (head.attempts ?? 0) + 1
    head.failedAt = Date.now()
  }
  if (count >= MAX_CONSECUTIVE_FAILURES) {
    if (head) {
      head.status = 'failed'
    }
    logger.error(`Queued chat for session ${sessionID} failed ${count} times in a row; marked failed, auto-retry stopped`)
    // 서버 응답 없음 등으로 큐가 failed가 되면 Cancelled 배찌가 다음 채팅 전까지 유지되게 DB에도 저장
    try { if (queueDb) setSessionCancelled(queueDb, sessionID) } catch {}
    return
  }
  markHeadQueued(sessionID, id)
  failedUntil.set(sessionID, Date.now() + FLUSH_RETRY_BACKOFF_MS)
}

/**
 * 타임아웃(5분 opencode 내부 타임아웃 등) 기록. failed로 고정하지 않고
 * queued 유지 + 백오프로 계속 자동 재시도한다.
 */
export function recordTransientTimeout(sessionID: string, id: string): void {
  markHeadQueued(sessionID, id)
  failedUntil.set(sessionID, Date.now() + TIMEOUT_RETRY_BACKOFF_MS)
  logger.warn(`Queued chat for session ${sessionID} hit opencode timeout; keep queued for auto-retry`)
}

/**
 * opencode가 턴을 죽였다는 확정 타임아웃(504 등) 기록. 같은 메시지를 새 턴으로
 * 다시 보내도 매번 시간초과되므로 재시도하지 않고 즉시 failed로 고정해
 * 백단이 끊는다 — 그래야 세션이 풀리고 opencode가 다음 작업으로 이어간다.
 * X로 지우거나 수동 retry하면 해제.
 */
export function recordTimeoutFailure(sessionID: string, id: string, detail?: string): void {
  const queue = queues.get(sessionID)
  const head = queue?.[0]?.id === id ? queue[0] : undefined
  if (head) {
    head.status = 'failed'
    head.attempts = (head.attempts ?? 0) + 1
    head.failedAt = Date.now()
  }
  try {
    if (queueDb) {
      setSessionCancelled(queueDb, sessionID)
      // 턴은 죽었고 세션은 비었다 — 폴러를 기다리지 말고 즉시 idle로 정정해
      // 스피너를 멈추고 다음 발송 길을 연다.
      markSessionStatusIdle(queueDb, sessionID, Date.now())
    }
  } catch {}
  logger.error(
    `Queued chat for session ${sessionID} hit opencode timeout — turn is dead, marked failed without retry (backend cut the loop so the session can continue; truncate/split the work or retry manually)` +
    (detail ? ` Detail: ${detail.slice(0, 200)}` : ''),
  )
}

/**
 * provider가 히스토리의 reasoning 암호문을 거부한 경우
 * (Anthropic `encrypted_content was not issued to this caller` 등).
 * 모델 전환·중간 네트워크 실패 뒤 이전 모델의 reasoning 블록이 히스토리에
 * 남아 있으면 발생한다. 같은 요청을 반복해도 절대 성공하지 않으므로
 * 쿨다운 재시도를 건너뛰고 즉시 failed로 고정한다. 복구는 사용자가
 * 가위(truncate)로 마지막 턴을 잘라내거나 원래 모델로 되돌린 뒤 수동 retry.
 */
export function isReasoningEncryptedMismatch(bodyText: string): boolean {
  return isReasoningMismatchText(bodyText)
}

function recordDeterministicFailure(sessionID: string, id: string, detail?: string): void {
  failCount.set(sessionID, MAX_CONSECUTIVE_FAILURES)
  const queue = queues.get(sessionID)
  const head = queue?.[0]?.id === id ? queue[0] : undefined
  if (head) {
    head.status = 'failed'
    head.attempts = (head.attempts ?? 0) + 1
    head.failedAt = Date.now()
  }
  logger.error(
    `Queued chat for session ${sessionID} rejected (non-retryable provider error). ` +
    (detail && isQuotaRejection(undefined, detail)
      ? `Free quota/balance exhausted — add credits or switch provider/model. `
      : `Stale reasoning blocks? Pick one: (a) switch back to the model that owns the latest good turn, (b) truncate back before the model switch with the per-message scissors, or (c) start a new session. ` +
        `Manual deep-clean: POST /api/session-heal/${sessionID}. `) +
    `Then retry manually.${detail ? ` Detail: ${detail.slice(0, 200)}` : ''}`,
  )
  try { if (queueDb) setSessionCancelled(queueDb, sessionID) } catch {}
}

function removeHeadIf(sessionID: string, id: string): void {
  const queue = queues.get(sessionID)
  if (!queue || queue[0]?.id !== id) return
  queue.splice(0, 1)
  if (queue.length === 0) {
    queues.delete(sessionID)
    queueDirs.delete(sessionID)
  }
}

function markHeadQueued(sessionID: string, id: string): void {
  const queue = queues.get(sessionID)
  if (!queue || queue[0]?.id !== id) return
  queue[0]!.status = 'queued'
}

function normalizeQueueText(text: string): string {
  return text.trim()
}

/**
 * 직접전송(proxy) 성공 시 동일 텍스트의 고아 항목을 제거한다.
 * 큐 제거가 confirm-based(자기 디스패치 성공 때만 제거)라 직접전송으로
 * 이미 전달된 텍스트의 큐 복사본이 failed 배지·X/재시도로 영원히 남거나,
 * 다음 idle에 중복 턴으로 재전송되던 문제 대응. 발송 중(sending)은 이미
 * opencode로 넘어가 회수 불가이므로 제외한다.
 * 제거된 항목 수를 돌려준다.
 */
export function dropDeliveredDuplicates(sessionID: string, text: string): number {
  const norm = normalizeQueueText(text ?? '')
  if (!norm) return 0
  const queue = queues.get(sessionID)
  if (!queue || queue.length === 0) return 0
  let removed = 0
  for (let i = queue.length - 1; i >= 0; i--) {
    const item = queue[i]
    // op(truncate/delete)는 채팅 중복 판정에서 제외 — 라벨이 달라도 지우면 안 된다.
    if (!item || item.status === 'sending' || item.kind !== 'chat') continue
    if (normalizeQueueText(item.text) === norm) {
      queue.splice(i, 1)
      removed++
    }
  }
  if (queue.length === 0) {
    queues.delete(sessionID)
    queueDirs.delete(sessionID)
  }
  if (removed > 0) {
    // 고아를 치웠으니 실패 카운트·백오프도 초기화 — 남은 항목이 있으면
    // 다음 폴러에 바로 재시도된다 (stale 실패 상태 고착 방지).
    failCount.delete(sessionID)
    failedUntil.delete(sessionID)
    logger.info(`Dropped ${removed} delivered duplicate(s) for session ${sessionID} after direct-send success`)
  }
  return removed
}

/** 수동 재시도: sending/failed 항목을 queued로 되돌리고 즉시 발송 시도.
 *  sending 고착(nw오류 후 limbo)·상한 초과 failed 모두 대상. 순서 유지를 위해
 *  헤드가 아니면 queued로만 되돌리고, 헤드면 dispatchHead 즉시 호출. */
export function retryQueuedChat(sessionID: string, id: string): QueuedChat[] | null {
  const queue = queues.get(sessionID)
  if (!queue) return null
  const item = queue.find((entry) => entry.id === id)
  if (!item) return null
  if (item.status !== 'sending' && item.status !== 'failed') return [...queue]
  if (item.status === 'sending') {
    // 고착된 발송을 재시도하기 전 진행 중 fetch를 끊는다 — 중복 턴 방지.
    abortInFlight(sessionID)
  }
  item.status = 'queued'
  delete item.failedAt
  delete item.sendingSince
  failedUntil.delete(sessionID)
  failCount.delete(sessionID)
  logger.info(`Manual retry of queued chat for session ${sessionID} (id ${id})`)
  if (queue[0]?.id === id) {
    void dispatchHead(opencodeServerManager.getUrl(), sessionID)
  }
  return [...queue]
}

/**
 * 세션이 실제 working 중인지 확인한다. 이전 답변이 끝나기 전에 큐 헤드를 미리
 * 밀어넣지 않도록 dispatchHead 가 매 발송 전 호출한다.
 * - 세션의 실제 디렉터리로 조회한다 (workspace 고정 조회는 repo 세션을 idle 로 오판).
 * - generation(busy)뿐 아니라 승인 대기(permission/question)도 working 으로 취급해
 *   working이 끝난 뒤에 발송한다.
 * - 상태를 확인할 수 없으면 보수적으로 busy 로 취급해 발송을 보류한다
 *   (상태 폴러가 idle 전환 후 재시도).
 */
/** 큐 저장 → DB(session_status) → workspace 순으로 세션의 실제 디렉터리를 구한다.
 *  프론트가 구버전이라 directory 없이 enqueue해도 DB에서 찾아 오판을 막는다.
 *  저장된 절대경로는 resolveLiveDirectory 로 현재 기준으로 재해석한다
 *  (프로젝트 폴더명 변경 후 stale 경로로 opencode 를 때리는 것을 방지). */
function resolveQueueDir(sessionID: string): string {
  const remembered = queueDirs.get(sessionID)
  if (remembered) {
    try {
      if (existsSync(remembered)) return remembered
    } catch {
      return remembered
    }
  }
  try {
    if (queueDb) {
      const row = getSessionStatusRow(queueDb, sessionID)
      if (row?.directory) return resolveLiveDirectory(queueDb, row.directory, row.repoId)
    }
  } catch {}
  return remembered ?? getWorkspacePath()
}

async function checkOpencodeBusy(base: string, directoryParam: string, sessionID: string): Promise<boolean> {
  try {
    const res = await fetch(`${base}/session/status?directory=${directoryParam}`, {
      headers: ensureServerAuth({}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (!res.ok) return true // 보수적: 상태 불명확 시 busy로 가정해 발송 보류 (NW 단절 시 idle 오판 방지)
    const map = (await res.json()) as Record<string, { type?: string }>
    return map[sessionID]?.type === 'busy'
  } catch {
    return true // NW 단절·타임아웃 시 busy로 가정해 sending을 제거하지 않고 queued 발송도 보류
  }
}

async function isSessionBusy(sessionID: string): Promise<boolean> {
  if (quickModeSessions.has(sessionID)) return false
  if (recentlyAbortedBackend.has(sessionID)) return false
  const base = opencodeServerManager.getUrl()
  const directory = resolveQueueDir(sessionID)
  const directoryParam = encodeURIComponent(directory)
  // status/permission/question을 병렬 조회 — 순차 3연속 타임아웃(최대 6s)이
  // cancel 직후 opencode가 느릴 때 큐를 장시간 묶어두던 원인
  const [opencodeBusy, pending] = await Promise.all([
    checkOpencodeBusy(base, directoryParam, sessionID),
    hasPendingInteraction(base, directory, sessionID),
  ])
  if (opencodeBusy || pending) return true
  // Quick mode: generation 끝마다 큐 투입 — DB busy(working 전체)는 무시
  if (quickModeSessions.has(sessionID)) return false
  // Normal mode도 opencode가 idle이면 바로 발송 — DB staleness로 sending이 남아 working 계속 뜨던 버그 방지
  return false
}

/** 승인 대기(permission/question) 중인 세션은 생성 중이 아니어도 working 으로 취급한다. */
async function hasPendingInteraction(base: string, directory: string, sessionID: string): Promise<boolean> {
  const directoryParam = encodeURIComponent(directory)
  const results = await Promise.all((['permission', 'question'] as const).map(async (kind) => {
    try {
      const res = await fetch(`${base}/${kind}?directory=${directoryParam}`, {
        headers: ensureServerAuth({}),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
      if (!res.ok) return true // 보수적: 조회 실패 시 working으로 가정
      const list = (await res.json()) as Array<{ sessionID?: string }>
      return Array.isArray(list) && list.some((item) => item?.sessionID === sessionID)
    } catch {
      return true // NW 단절 시 working으로 가정해 발송 보류
    }
  }))
  return results.some(Boolean)
}

/** 세션 상태 폴러(1s)가 매 틱 호출한다. idle 세션의 큐 헤드를 순차 발송한다. */
export function flushReadyQueues(busySessions: Set<string>): void {
  pruneIdleSessionState()
  if (queues.size === 0) return
  const base = opencodeServerManager.getUrl()

  for (const [sessionID] of [...queues]) {
    // 일시정지된 세션은 폴러에서 건너뛴다 — dispatchHead의 sending-확정 분기가
    // paused를 무시하고 네트워크 조회까지 하던 것을 막는다 (세션별 정지).
    if (pausedSessions.has(sessionID)) continue
    if (busySessions.has(sessionID)) {
      lastBusyAt.set(sessionID, Date.now())
      // 폴러가 "이 세션은 턴 진행 중"이라고 본 순간 → 턴 종료 감지의 기준점.
      if (inFlight.has(sessionID)) busyObservedAt.set(sessionID, Date.now())
      continue
    }
    void dispatchHead(base, sessionID)
  }
}

/** 큐가 사라진 세션의 보조 상태는 정리한다 (세션ID별 무한 누적 방지).
 *  숫자 몇 개 수준이지만 장시간 uptime에서 쌓인다. */
const IDLE_STATE_TTL_MS = 60 * 60 * 1000
function pruneIdleSessionState(): void {
  const now = Date.now()
  for (const [sid, until] of failedUntil) {
    if (!queues.has(sid) && until <= now) failedUntil.delete(sid)
  }
  for (const [sid, at] of lastBusyAt) {
    if (!queues.has(sid) && now - at > IDLE_STATE_TTL_MS) lastBusyAt.delete(sid)
  }
}

/** 채팅 완료 이벤트로 1개 세션의 큐를 즉시 발송한다. 세션이 여전히 working 중이면 발송을 건너뛰고 폴러가 이어받는다. */
export function flushQueueForSession(sessionId: string, directory?: string): void {
  if (!queues.has(sessionId)) return
  // 일시정지 중 enqueue·proxy 완료 콜백이 깨우지 못하게 입구 차단 (세션별 정지).
  if (pausedSessions.has(sessionId)) {
    if (directory) queueDirs.set(sessionId, directory)
    return
  }
  if (inFlight.has(sessionId)) return
  if ((failedUntil.get(sessionId) ?? 0) > Date.now()) return
  if (directory) queueDirs.set(sessionId, directory)
  void dispatchHead(opencodeServerManager.getUrl(), sessionId)
}

interface DispatchResult {
  sent: boolean
  /** true면 재시도해도 절대 성공하지 않는 결정적 provider 거부 (reasoning 암호문 불일치 등) */
  nonRetryable?: boolean
  /** true면 opencode 타임아웃 등 일시적 실패 — queued 유지 + 백오프 자동 재시도 */
  transient?: boolean
  /** true면 opencode가 턴을 죽였다는 확정 타임아웃(504 등) — 재시도 없이 즉시 failed */
  timeout?: boolean
  status?: number
  detail?: string
}

/**
 * 슬래시 커맨드/스킬 발송용 <memory-recall> 블록. preCommand 훅은 기록용이라
 * 여기서 만든 블록을 프롬프트에 붙일 수 없어 발송 직전에 직접 만든다
 * (원래 proxy에서 하던 주입이 큐 경로에서는 유실됐던 것 복구).
 * 없거나 꺼져 있으면 '' — 호출부가 원문 그대로 보낸다.
 */
async function recallBlockForSlash(directory: string, cmd: string, args: string, fullText: string): Promise<string> {
  try {
    if (!queueDb) return ''
    // 재시도 재진입 시 chat.text에는 블록이 있지만 args에는 없을 수 있어 전체 기준으로 검사
    if (fullText.includes('<memory-recall>')) return ''
    const { enabled, topK } = readRecallPrefs(queueDb)
    if (!enabled) return ''
    // 커맨드명은 가장 강한 컨텍스트 신호라 항상 포함 (preCommand의 쿼리와 동일)
    const q = `${cmd} ${args}`.trim().slice(0, 500)
    if (q.length < 2) return ''
    const repoId = directory ? resolveRepoId(queueDb, directory) : null
    const { block, hits } = buildRecall(queueDb, q, { k: topK, repoId: repoId ?? undefined, exactK: true })
    if (!block) return ''
    logger.info(`memory recall injected (queue command /${cmd}): ${hits.length} hit(s)`)
    return `${block}\n\n`
  } catch (e) {
    logger.debug('memory recall injection (queue command) skipped:', e)
    return ''
  }
}

/**
 * 스킬 템플릿 조회 — opencode /command 목록에서 같은 이름의 skill 항목을 찾는다.
 * 프론트가 보는 목록과 동일한 원천이라 템플릿이 항상 일치한다.
 * 없으면 '' — 호출부는 `/스킬 인자`만 보낸다.
 */
async function getSkillTemplate(base: string, directory: string, name: string): Promise<string> {
  try {
    const res = await fetch(`${base}/command?directory=${encodeURIComponent(directory)}`, {
      headers: ensureServerAuth({}),
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return ''
    const list = (await res.json()) as Array<{ name?: string; source?: string; template?: string }>
    if (!Array.isArray(list)) return ''
    const hit = list.find((e) => e?.name === name && e?.source === 'skill')
      ?? list.find((e) => e?.name === name)
    return hit?.template ?? ''
  } catch {
    return ''
  }
}

/**
 * 턴 결과 판정 (2층) — 전달(HTTP 2xx)과 별개로 턴이 실제로 에러로 끝났는지 본다.
 * opencode는 provider 400을 HTTP 200 + 메시지 error로 저장하는 경로가 있어
 * 응답 코드만 보면 실패를 놓친다. 발송 시작 이후 생성된 마지막 assistant
 * 메시지의 info.error 존재 여부로 판정한다.
 * 조회 실패·이번 턴 산출 없음이면 null (fail-open — 전달 기준으로 유지).
 * 사용자 취소(MessageAbortedError)는 실패가 아니다.
 * 툴 호출 실패는 일부러 안 본다: 재시도·부분 실패는 정상 작업 과정이라
 * 실패로 세면 거의 모든 run이 실패가 된다.
 */
type TurnCheck =
  | { kind: 'error'; name: string; detail?: string }
  | { kind: 'clean' }
  | { kind: 'no-turn' }
  | { kind: 'unknown' }

/** info.error에서 토스트·로그에 쓸 사유문을 뽑는다 (APIError data.message 등). */
function turnErrorDetail(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined
  const e = err as { name?: unknown; data?: unknown; message?: unknown }
  const data = e.data as { message?: unknown; error?: unknown } | undefined
  const raw =
    (typeof data?.message === 'string' && data.message) ||
    (typeof data?.error === 'string' && data.error) ||
    (typeof e.message === 'string' && e.message) ||
    undefined
  return raw?.slice(0, 300)
}

async function checkTurnOnce(sessionID: string, sinceMs: number): Promise<TurnCheck> {
  try {
    const tail = await recentSessionMessages(sessionID, 5)
    // ASC 정렬(오래된 것 먼저)이라 뒤쪽이 이번 턴이다
    const msgs = (tail?.messages ?? []) as Array<{ info?: Record<string, unknown> }>
    for (let i = msgs.length - 1; i >= 0; i--) {
      const info = msgs[i]?.info
      if (info?.role !== 'assistant') continue
      const created = (info.time as { created?: number } | undefined)?.created ?? 0
      // 이번 턴 산물이 아니면 증거 없음으로 본다 (오래된 에러 턴 오탐 방지)
      if (created < sinceMs - 5_000) return { kind: 'no-turn' }
      const err = info.error as { name?: string } | undefined
      if (!err) return { kind: 'clean' }
      const name = typeof err.name === 'string' && err.name ? err.name : 'UnknownError'
      if (name === 'MessageAbortedError') return { kind: 'clean' }
      return { kind: 'error', name, detail: turnErrorDetail(err) }
    }
    return { kind: 'no-turn' }
  } catch {
    return { kind: 'unknown' }
  }
}

async function checkTurnError(sessionID: string, sinceMs: number): Promise<string | null> {
  let r = await checkTurnOnce(sessionID, sinceMs)
  // 2xx 직후라 opencode가 DB 커밋을 안 끝냈을 수 있다 — 이번 턴 메시지가
  // 없으면 500ms 쉬고 한 번만 재조회한다. 조회 실패(unknown)는 재시도 없이 fail-open.
  if (r.kind === 'no-turn') {
    await new Promise((res) => setTimeout(res, 500))
    r = await checkTurnOnce(sessionID, sinceMs)
  }
  return r.kind === 'error' ? r.name : null
}

/** 일반 채팅용 2층 판정 — 이름 + provider 사유문을 함께 돌려준다. */
async function checkTurnErrorDetail(
  sessionID: string,
  sinceMs: number,
): Promise<{ name: string; detail?: string } | null> {
  let r = await checkTurnOnce(sessionID, sinceMs)
  if (r.kind === 'no-turn') {
    await new Promise((res) => setTimeout(res, 500))
    r = await checkTurnOnce(sessionID, sinceMs)
  }
  return r.kind === 'error' ? { name: r.name, detail: r.detail } : null
}

/**
 * 큐 op(truncate/delete/compact) 실행. proxy.ts 핸들러들과 같은 본체 —
 * 순서 보장을 위해 큐 슬롯에서 돈다. true=성공, false=결정적 실패,
 * 'transient'=일시적 실패(queued 유지 + 백오프).
 * 대상이 이미 없으면 멱등 성공(true). 전송 계열 예외는 transient.
 */
interface SummarizeOutcome {
  ok: boolean
  transient: boolean
  status?: number
  detail?: string
}

async function postSessionSummarize(
  base: string,
  sessionID: string,
  directory: string,
  model: { providerID: string; modelID: string },
): Promise<SummarizeOutcome> {
  const res = await fetch(`${base}/session/${sessionID}/summarize?directory=${encodeURIComponent(directory)}`, {
    method: 'POST',
    headers: ensureServerAuth({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ providerID: model.providerID, modelID: model.modelID }),
    signal: AbortSignal.timeout(600_000),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    return { ok: false, transient: res.status >= 500, status: res.status, detail: body.slice(0, 300) }
  }
  void res.text().catch(() => {})
  return { ok: true, transient: false }
}

async function dispatchOpItem(sessionID: string, item: QueuedChat): Promise<boolean | 'transient'> {
  const directory = resolveQueueDir(sessionID)
  try {
    if (item.kind === 'compact') {
      if (!item.model) {
        logger.warn(`Queued compact op for session ${sessionID} has no model — marked failed`)
        return false
      }
      const base = opencodeServerManager.getUrl()
      const outcome = await postSessionSummarize(base, sessionID, directory, item.model)
      if (!outcome.ok && outcome.transient) {
        logger.warn(`Queued compact op hit opencode 5xx HTTP ${outcome.status} for session ${sessionID} — keep queued for auto-retry`)
        return 'transient'
      }
      if (!outcome.ok) {
        logger.warn(`Queued compact op rejected HTTP ${outcome.status} for session ${sessionID}: ${(outcome.detail ?? '').slice(0, 200)}`)
        return false
      }
      logger.info(`Queued compact op succeeded for session ${sessionID}`)
      return true
    }
    if (!item.messageID) {
      logger.warn(`Queued ${item.kind} op for session ${sessionID} has no messageID — marked failed`)
      return false
    }
    if (item.kind === 'truncate') {
      const result = await truncateSessionMessages(sessionID, item.messageID)
      if (!result) return false
      if ((result.messagesRemoved ?? 0) > 0 && directory) {
        try {
          const reloaded = await opencodeServerManager.reloadAndVerify(directory)
          logger.info(`Queued truncate op for session ${sessionID}: removed ${result.messagesRemoved} message(s), instance reload ${reloaded ? 'verified' : 'NOT verified'}`)
        } catch (e) {
          logger.warn(`Queued truncate op instance reload threw for session ${sessionID}:`, e)
        }
      } else {
        logger.info(`Queued truncate op for session ${sessionID}: nothing removed (idempotent success)`)
      }
      return true
    }
    if (item.kind === 'delete') {
      const result = await deleteSessionMessage(sessionID, item.messageID)
      if (!result) {
        // 대상이 이미 없으면(null) 이미 지워진 것과 같아 성공으로 본다.
        logger.warn(`Queued delete op target missing for session ${sessionID} — treated as idempotent success`)
        return true
      }
      if (directory) {
        try {
          const reloaded = await opencodeServerManager.reloadAndVerify(directory)
          logger.info(`Queued delete op for session ${sessionID}: instance reload ${reloaded ? 'verified' : 'NOT verified'}`)
        } catch (e) {
          logger.warn(`Queued delete op instance reload threw for session ${sessionID}:`, e)
        }
      }
      return true
    }
    return false
  } catch (e) {
    // 전송 계열 예외(연결 끊김 등): 턴 생사를 알 수 없으므로 failed 대신 transient.
    logger.warn(`Queued ${item.kind} op errored for session ${sessionID} — keep queued for auto-retry:`, e)
    return 'transient'
  }
}

async function dispatchCompactionSlash(
  base: string,
  sessionID: string,
  directory: string,
  chat: QueuedChat,
  args: string,
  name: CompactionSlashName,
): Promise<DispatchResult> {
  if (args.trim()) {
    logger.info(`Queued /${name} ignores arguments for session ${sessionID}: ${args.trim().slice(0, 120)}`)
  }
  let runId: string | null = null
  try {
    if (queueDb) {
      const { recordRunStartSafe, resolveRepoId } = await import('./command-runs')
      const run = await recordRunStartSafe(queueDb, {
        sessionId: sessionID,
        commandName: name,
        args: args.trim() || null,
        directory,
        repoId: resolveRepoId(queueDb, directory),
        origin: 'chat',
        kind: 'command',
        reviewWanted: chat.reviewWanted,
        autoApply: chat.autoApply,
      })
      runId = run?.id ?? null
    }
  } catch (e) {
    logger.debug(`Compaction run record skipped for /${name}:`, e)
  }
  const finishCompactionRun = async (status: 'completed' | 'failed'): Promise<void> => {
    try {
      if (queueDb && runId) {
        const { finishRunSafe } = await import('./command-runs')
        await finishRunSafe(queueDb, runId, status)
      }
    } catch (e) {
      logger.debug(`Compaction run finish skipped for /${name}:`, e)
    }
  }
  if (!chat.model) {
    logger.warn(`Queued /${name} has no model for session ${sessionID} — marked failed`)
    await finishCompactionRun('failed')
    return { sent: false, nonRetryable: true, status: 400, detail: 'Summarize requires providerID/modelID — select a model first.' }
  }
  let outcome: SummarizeOutcome
  try {
    outcome = await postSessionSummarize(base, sessionID, directory, chat.model)
  } catch (e) {
    logger.warn(`Queued /${name} summarize threw for session ${sessionID} — keep queued for auto-retry:`, e)
    await finishCompactionRun('failed')
    return { sent: false, transient: true, detail: 'summarize request failed before responding — queued for auto-retry' }
  }
  if (outcome.ok) {
    logger.info(`Queued /${name} summarized session ${sessionID} via /summarize`)
    await finishCompactionRun('completed')
    return { sent: true }
  }
  if (outcome.transient) {
    logger.warn(`Queued /${name} hit opencode 5xx HTTP ${outcome.status} for session ${sessionID} — keep queued for auto-retry`)
    await finishCompactionRun('failed')
    return { sent: false, transient: true, status: outcome.status, detail: outcome.detail }
  }
  if (isQuotaRejection(outcome.status, outcome.detail)) {
    logger.warn(`Queued /${name} rejected with quota/billing HTTP ${outcome.status} for session ${sessionID} — marked failed without retry`)
    await finishCompactionRun('failed')
    return { sent: false, nonRetryable: true, status: outcome.status, detail: outcome.detail }
  }
  logger.warn(`Queued /${name} rejected HTTP ${outcome.status} for session ${sessionID}: ${outcome.detail ?? ''}`)
  await finishCompactionRun('failed')
  return { sent: false, nonRetryable: true, status: outcome.status, detail: outcome.detail }
}

async function dispatchQueuedChat(
  base: string,
  sessionID: string,
  chat: QueuedChat,
): Promise<DispatchResult> {
  const headers = ensureServerAuth({})
  const directory = resolveQueueDir(sessionID)
  const directoryParam = encodeURIComponent(directory)
  const outgoing = asOutgoingModel(chat.model)
  // 턴 판정 기준시각 — 이 이후 생성된 assistant 메시지만 이번 턴 산물로 본다
  const dispatchStartMs = Date.now()
  // 중단 버튼이 이 발송을 실제로 끊을 수 있게 세션별 컨트롤러를 등록한다.
  // clearSendingOnAbort/clearQueuedChats가 abort하면 아래 fetch들이 즉시 취소된다.
  const dispatchAborter = new AbortController()
  inFlightControllers.set(sessionID, dispatchAborter)
  const combineSendSignal = (): AbortSignal => {
    const timeout = AbortSignal.timeout(SEND_HEADERS_TIMEOUT_MS)
    const maybeAny = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any
    if (typeof maybeAny === 'function') return maybeAny([timeout, dispatchAborter.signal])
    if (dispatchAborter.signal.aborted) return dispatchAborter.signal
    timeout.addEventListener('abort', () => { try { dispatchAborter.abort(timeout.reason) } catch {} }, { once: true })
    return dispatchAborter.signal
  }

  // 발송 직전: 꼬리가 mismatch 에러면 strip-only 클렌징 (truncate 없음).
  // opencode가 provider 400을 HTTP 200 + 메시지 error로 저장하는 경로가 있어
  // 응답-기준 heal만으로는 복구가 안 된다. strip 후에는 인스턴스 reload로
  // opencode 메모리 캐시를 비워야 strip이 실제 전송에 반영된다.
  // knownIds: 발송 전 꼬리 id — 발송 후 fresh 판별용 (시계 대신 존재 비교).
  let knownIds = new Set<string>()
  try {
    const pre = await preSendStripIfMismatch(base, sessionID, directory, outgoing)
    knownIds = new Set(pre.tailIds ?? [])
    if ((pre.strippedParts ?? 0) > 0 || (pre.strippedAllParts ?? 0) > 0 || (pre.stubsRemoved ?? 0) > 0) {
      let reloaded = false
      try {
        reloaded = await opencodeServerManager.reloadAndVerify(directory)
      } catch (e) {
        logger.warn(`Pre-send strip instance reload threw for session ${sessionID}:`, e)
      }
      const kept = pre.keep ? `${pre.keep.providerID}/${pre.keep.modelID}` : 'unknown'
      logger.warn(`Pre-send strip for session ${sessionID}: stripped ${pre.strippedParts} reasoning part(s) in ${pre.strippedMessages} message(s), strip-all ${pre.strippedAllParts} part(s) in ${pre.strippedAllMessages} message(s), removed ${pre.stubsRemoved} stub(s), kept ${kept} — instance reload ${reloaded ? 'verified' : 'NOT verified, sending anyway'}`)
    }
  } catch (e) {
    logger.warn(`Pre-send strip check failed for session ${sessionID}:`, e)
  }

  // 저장된 mismatch 확인: HTTP 200으로 응답해도 provider 400이 메시지로 남을
  // 수 있다. 발송 전 꼬리에 없던 mismatch면 이번 턴 산물이다 (id 존재 비교 —
  // created 시계 오차에 영향받지 않는다).
  const checkStoredMismatch = async (): Promise<string | undefined> => {
    try {
      const tail = await recentSessionMessages(sessionID, 10)
      const msgs = (tail?.messages ?? []) as unknown as Parameters<typeof findNewMismatch>[0]
      const fresh = findNewMismatch(msgs, knownIds)
      if (!fresh) return undefined
      try {
        return JSON.stringify((fresh as { info?: { error?: unknown } }).info?.error ?? '')
      } catch {
        return 'reasoning mismatch (unserializable)'
      }
    } catch (e) {
      logger.warn(`Stored-mismatch check failed for session ${sessionID}:`, e)
      return undefined
    }
  };

  // 슬래시 커맨드는 /command 엔드포인트로 실행해야 실제 수행이 된다 — /message 로 보내면 LLM이 설명만 한다
  const trimmed = chat.text.trim()
  const cmdMatch = trimmed.match(/^\/([^\s/]+)(?:\s+([\s\S]*))?$/)
  // /command 실패 시 /message 폴백에 붙일 recall (/command에는 arguments에 직접 붙인다)
  let slashRecall = ''
  // skill 합성문(`/스킬 인자` + skill-template 마커) — 있으면 /message 본문으로 쓴다.
  // 전송용 합성문(`/스킬 인자` + skill-template 마커) — 있으면 /message 본문으로 쓴다.
  // 스킬 run id — 아래 /message 결과에 따라 finish (post 훅·리뷰자식 연결).
  let messageTextOverride: string | null = null
  let pendingSkillRunId: string | null = null
  const finishPendingSkillRun = (delivered: boolean): void => {
    if (!pendingSkillRunId) return
    const id = pendingSkillRunId
    pendingSkillRunId = null
    const db = queueDb
    if (!db) return
    void import('./command-runs')
      .then(async ({ finishRunSafe }) => {
        // 2층 판정: 전달됐어도 턴이 에러로 끝났으면 failed
        let status: 'completed' | 'failed' = delivered ? 'completed' : 'failed'
        if (delivered) {
          const turnError = await checkTurnError(sessionID, dispatchStartMs)
          if (turnError) {
            status = 'failed'
            logger.warn(`Queued skill run ${id} delivered but turn errored (${turnError}) — marking failed`)
          }
        }
        return finishRunSafe(db, id, status)
      })
      .catch((e) => logger.debug('Skill run finish skipped:', e))
  }
  // 스킬 선처리: opencode /command로 스킬을 실행할 수 없다 (실측 500 UnknownError + 메시지 0건).
  // 템플릿을 직접 합성해 아래 공통 /message 꼬리로 보낸다. 첫 줄 `/스킬 인자`는
  // 채팅에 먼저 보이고, 템플릿은 skill-template 마커로 감싸 렌더러가 접힘 md 블록으로 그린다.
  if (cmdMatch) {
    const probe = (cmdMatch[1] ?? '').trim()
    if (probe) {
      try {
        const { resolveCommandKind } = await import('./command-hooks')
        if (resolveCommandKind(directory, probe) === 'skill') {
          const args = cmdMatch[2] ?? ''
          let recall = ''
          try {
            recall = await recallBlockForSlash(directory, probe, args, trimmed)
          } catch (e) {
            logger.debug(`Skill recall skipped for /${probe}:`, e)
          }
          const template = await getSkillTemplate(base, directory, probe)
          const head = args ? `/${probe} ${args}` : `/${probe}`
          const composed = template
            ? `${head}\n\n<!-- skill-template:${probe} -->\n${template.trim()}\n<!-- /skill-template -->`
            : head
          messageTextOverride = recall ? `${recall}${composed}` : composed
          // run 생애주기 소유권은 디스패치에 있다 — 스냅샷을 실어 기록한다.
          // 후크는 관측만 하며, idle 스캔 중복은 messageId로 걸러진다.
          try {
            if (queueDb) {
              const { recordRunStartSafe, resolveRepoId } = await import('./command-runs')
              const run = await recordRunStartSafe(queueDb, {
                sessionId: sessionID,
                commandName: probe,
                args: args.trim() || null,
                directory,
                repoId: resolveRepoId(queueDb, directory),
                origin: 'chat',
                kind: 'skill',
                reviewWanted: chat.reviewWanted,
                autoApply: chat.autoApply,
              })
              pendingSkillRunId = run?.id ?? null
            }
          } catch (e) {
            logger.debug(`Skill run record skipped for /${probe}:`, e)
          }
          logger.info(`Queued skill /${probe} composed for /message (template ${template ? `${template.length} chars` : 'missing'})`)
        }
      } catch (e) {
        logger.debug('Skill pre-resolve skipped:', e)
      }
      const compactionName = matchCompactionSlash(probe)
      if (!messageTextOverride && compactionName) {
        return dispatchCompactionSlash(base, sessionID, directory, chat, cmdMatch[2] ?? '', compactionName)
      }
    }
  }
  if (cmdMatch && !messageTextOverride) {
    const cmd = cmdMatch[1] ?? ''
    const args = cmdMatch[2] ?? ''
    try {
      const { TODO_PROTOCOL, resolveCommandKind } = await import('./command-hooks')
      const kind = resolveCommandKind(directory, cmd)
      // todo 프로토콜은 command에만 덧붙인다. skill은 자체 실행 흐름이 있어
      // 프로토콜을 붙이면 간섭한다.
      const withProtocol = kind === 'command'
      let argsWithProtocol = !withProtocol
        ? args
        : args.trim() ? `${args.trim()}\n\n${TODO_PROTOCOL}` : TODO_PROTOCOL
      // 메모리 주입: preCommand 훅은 기록용이라 블록을 버리므로 발송 직전에 직접 주입
      // (command/skill 공통 — TODO 프로토콜과 달리 recall은 스킬에도 간섭 없음).
      // arguments에 붙여야 /command 실행이 컨텍스트를 본다.
      const recall = await recallBlockForSlash(directory, cmd, args, trimmed)
      if (recall) {
        argsWithProtocol = `${recall}${argsWithProtocol}`
        slashRecall = recall
      }
      // run 생애주기 소유권은 디스패치에 있다 — 스냅샷을 실어 기록한다.
      // 후크는 관측만 하며, 외부 실행은 origin='external'로 따로 기록한다.
      let runId: string | null = null
      try {
        if (queueDb) {
          const { recordRunStartSafe, resolveRepoId } = await import('./command-runs')
          const run = await recordRunStartSafe(queueDb, {
            sessionId: sessionID,
            commandName: cmd,
            args: args.trim() || null,
            directory,
            repoId: resolveRepoId(queueDb, directory),
            origin: 'chat',
            kind,
            reviewWanted: chat.reviewWanted,
            autoApply: chat.autoApply,
          })
          runId = run?.id ?? null
        }
      } catch (e) {
        logger.debug(`Command run record skipped for /${cmd}:`, e)
      }
      const cmdBody: Record<string, unknown> = { command: cmd, arguments: argsWithProtocol }
      if (chat.agent) cmdBody.agent = chat.agent
      if (chat.model) cmdBody.model = `${chat.model.providerID}/${chat.model.modelID}`
      const cmdRes = await fetch(`${base}/session/${sessionID}/command?directory=${directoryParam}`, {
        method: 'POST',
        headers: ensureServerAuth({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(cmdBody),
        signal: combineSendSignal(),
      })
      if (cmdRes.ok) {
        void cmdRes.text().catch(() => {})
        logger.info(`Queued command /${cmd} dispatched via /command for session ${sessionID}`)
        try {
          if (queueDb && runId) {
            const { finishRunSafe } = await import('./command-runs')
            // 2층 판정: 2xx여도 턴이 에러로 끝났으면 failed (provider 400 저장 경로 대응)
            const turnError = await checkTurnError(sessionID, dispatchStartMs)
            if (turnError) {
              logger.warn(`Queued command /${cmd} accepted but turn errored (${turnError}) — marking failed`)
            }
            await finishRunSafe(queueDb, runId, turnError ? 'failed' : 'completed')
          }
        } catch (e) {
          logger.debug(`Command run finish skipped for /${cmd}:`, e)
        }
        return { sent: true }
      }
      const body = await cmdRes.text().catch(() => '')
      // quota/결제 거부는 /message로 폴백해도 같은 결과라 즉시 failed로 고정한다.
      if (isQuotaRejection(cmdRes.status, body)) {
        try {
          if (queueDb && runId) {
            const { finishRunSafe } = await import('./command-runs')
            await finishRunSafe(queueDb, runId, 'failed')
          }
        } catch {}
        finishPendingSkillRun(false)
        logger.warn(`Queued command /${cmd} rejected with quota/billing HTTP ${cmdRes.status} — marked failed without retry`)
        return { sent: false, nonRetryable: true, status: cmdRes.status, detail: body.slice(0, 300) }
      }
      // opencode 확정 타임아웃(5분): 턴은 이미 죽었다. /message 폴백으로
      // 즉시 재탕하지 않고 timeout으로 돌려보내 즉시 failed로 끊는다.
      if (isTimeoutFailure(cmdRes.status, body)) {
        try {
          if (queueDb && runId) {
            const { finishRunSafe } = await import('./command-runs')
            await finishRunSafe(queueDb, runId, 'failed')
          }
        } catch {}
        finishPendingSkillRun(false)
        logger.warn(`Queued command /${cmd} hit opencode timeout HTTP ${cmdRes.status} — turn is dead, cut without retry`)
        return { sent: false, timeout: true, status: cmdRes.status, detail: body.slice(0, 300) }
      }
      try {
        if (queueDb && runId) {
          const { finishRunSafe } = await import('./command-runs')
          await finishRunSafe(queueDb, runId, 'failed')
        }
      } catch {}
      // mismatch여도 여기서 끝내지 않고 /message로 폴백한다 — 아래 /message 경로에서
      // heal(꼬리 절단)+1회 재시도를 탄다. 커맨드가 아니면 어차피 폴백하던 경로.
      // 커맨드가 아니거나 서버가 모르면 /message 로 폴백
      logger.warn(`Queued command /${cmd} via /command rejected HTTP ${cmdRes.status} ${body.slice(0, 200)} — fallback to /message`)
    } catch (e) {
      logger.warn(`Queued command /${cmdMatch[1]} dispatch error, fallback to /message:`, e)
    }
  }

  // 직전 스킬/커맨드 완료에 대한 부모 skill-memory-check (pending이 있을 때만 1회 주입).
  // 리뷰 자식이 생성됐으면 spawn 시점에 consume되므로 여기서는 붙지 않는다.
  // 슬래시 호출에만 붙인다 — 일반 채팅에 붙으면 무관한 턴을 스킬 평가로 오염시킨다.
  // pending은 유지되므로 다음 슬래시 호출 때 전달된다 (TTL 5분).
  // /command 실패 폴백용 recall을 먼저 붙이고 skill을 그 앞에 — proxy와 같은 순서.
  let outgoingText = messageTextOverride ?? chat.text
  if (slashRecall && !outgoingText.includes('<memory-recall>')) {
    outgoingText = `${slashRecall}${outgoingText}`
  }
  const isSlashSend = trimmed.startsWith('/')
  try {
    const { buildSkillCheckBlock } = await import('./command-hooks')
    const { resolveRepoId } = await import('./command-runs')
    if (queueDb && isSlashSend) {
      const block = buildSkillCheckBlock({
        sessionId: sessionID,
        repoId: resolveRepoId(queueDb, directory),
        db: queueDb,
      })
      if (block) outgoingText = `${block}${outgoingText}`
    }
  } catch (e) {
    logger.debug(`Skill-check injection skipped for session ${sessionID}:`, e)
  }
  const messageBody: Record<string, unknown> = { parts: [{ type: 'text', text: outgoingText }] }
  if (chat.agent) messageBody.agent = chat.agent
  if (chat.model) messageBody.model = chat.model

  // security/reasoning 암호문 거부 때만 자동 정리 후 1회 재전송.
  // 정책: 정리(마지막 턴 절단 + 외국 strip + strip-all + sweep)가 실제로
  // 일어났을 때만 정확히 1회 재전송하고, 그래도 같은 400이면 failed로 남긴다.
  // 자동 deep-truncate·연속 재시도 없음 — 동일 텍스트가 새 턴으로 반복 생성돼
  // 세션을 도배하던 retry storm 대응. 그 이상은 사용자 가위·수동 retry 영역.
  // DB만 자르면 opencode 메모리 캐시가 오염 part를 그대로 보내므로
  // 재전송 전에 해당 directory 인스턴스를 dispose해 캐시를 비운다.
  // providerDetail 출처 2가지: HTTP 400 본문, 또는 HTTP 200 + 저장된 메시지 error.
  const healMismatchAndRetryOnce = async (providerDetail: string): Promise<DispatchResult> => {
    const url = `${base}/session/${sessionID}/message?directory=${directoryParam}`
    const sendOnce = async () => fetch(url, {
      method: 'POST',
      headers: ensureServerAuth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(messageBody),
      signal: combineSendSignal(),
    })
    const reloadTag = async (tag: string) => {
      try {
        const reloaded = await opencodeServerManager.reloadAndVerify(directory)
        logger.warn(`Reasoning heal ${tag}: session ${sessionID} — instance reload ${reloaded ? 'verified' : 'NOT verified, retrying anyway'}`)
      } catch (e) {
        logger.warn(`Reasoning heal ${tag}: instance reload threw for session ${sessionID}, retrying anyway:`, e)
      }
    }
    // HTTP 200이어도 provider 400이 메시지로 저장될 수 있어, 발송 성공으로
    // 단정하지 않고 방금 턴의 저장된 mismatch를 확인한다. 있으면 그 본문을 돌려준다.
    const storedMismatchAfterOk = async (res: Response): Promise<string | undefined> => {
      void res.text().catch(() => {})
      return checkStoredMismatch()
    }
    const mismatchDetailOf = async (res: Response): Promise<string | undefined> => {
      if (res.ok) return storedMismatchAfterOk(res)
      const body = await res.text().catch(() => '')
      if (res.status === 400 && isReasoningEncryptedMismatch(body)) return body
      return undefined
    }
    try {
      const heal = await healReasoningTail(base, sessionID, directory, [messageTextOverride ?? chat.text], { force: true, outgoingModel: outgoing })
      if (!heal.healed && heal.kind === 'cross-model') {
        // keep(보내려는 모델)을 못 정해 strip 없이 끝난 경우 — truncate+재시도로
        // 해결 불가이므로 안내만 돌려주고 끝낸다 (자동 원복 없음: 모델 선택은 사용자 몫).
        const names = (heal.models ?? []).map((m) => `${m.providerID}/${m.modelID}`).join(', ')
        const back = heal.suggestedModel ? `${heal.suggestedModel.providerID}/${heal.suggestedModel.modelID}` : null
        const guidance =
          `Cross-model reasoning history [${names}]. Truncating cannot help — pick one:` +
          (back ? ` (a) switch back to ${back},` : ` (a) switch back to the model that owns the latest good turn,`) +
          ` (b) truncate back before the model switch (per-message scissors), or (c) start a new session.` +
          ` Manual deep-clean: POST /api/session-heal/${sessionID}.`
        logger.warn(`Queued chat cross-model mismatch for session ${sessionID}: ${guidance}`)
        return { sent: false, nonRetryable: true, status: 400, detail: (providerDetail.slice(0, 300) + ' ' + guidance) }
      }
      if (!heal.healed) {
        logger.warn(`Reasoning heal skipped for queued chat (session ${sessionID}): ${heal.reason}`)
        return { sent: false, nonRetryable: true, status: 400, detail: providerDetail.slice(0, 300) }
      }
      // 단일 정리 추가분: 동일모델 stale 대응 strip-all + sweep (최신 턴은 보존).
      // 남은 stub이 있으면 재전송이 같은 400을 맞을 수 있어 명시한다.
      let strippedAllParts = 0
      try {
        const stripAll = await stripAllReasoningParts(sessionID)
        strippedAllParts = stripAll?.partsRemoved ?? 0
      } catch (e) {
        logger.warn(`Reasoning heal strip-all threw for session ${sessionID}:`, e)
      }
      const sweep2 = await sweepPollutedStubs(sessionID)
      const pending = [...(heal.stubsPending ?? []), ...sweep2.pending]
      const stubsRemoved = (heal.stubsRemoved ?? 0) + sweep2.removed
      await reloadTag(`cleanup (truncated ${heal.truncatedMessageId}, stripped ${heal.strippedParts ?? 0}, strip-all ${strippedAllParts}, stubs removed ${stubsRemoved}, pending ${pending.length})`)
      const retryRes = await sendOnce()
      if (!retryRes.ok) {
        // 본문은 한 번만 읽힌다 — quota 판정과 mismatch 판정에 같은 본문을 쓴다.
        const retryBody = await retryRes.text().catch(() => '')
        if (isQuotaRejection(retryRes.status, retryBody)) {
          logger.warn(`Queued chat heal-retry hit quota/billing HTTP ${retryRes.status} for session ${sessionID} — leaving failed`)
          return { sent: false, nonRetryable: true, status: retryRes.status, detail: retryBody.slice(0, 300) }
        }
        if (retryRes.status >= 500) {
          if (isTimeoutFailure(retryRes.status, retryBody)) {
            logger.warn(`Queued chat heal-retry hit opencode timeout HTTP ${retryRes.status} for session ${sessionID} — turn is dead, cut without retry`)
            return { sent: false, timeout: true, status: retryRes.status, detail: retryBody.slice(0, 300) }
          }
          logger.warn(`Queued chat heal-retry hit opencode 5xx HTTP ${retryRes.status} for session ${sessionID} — keep queued for auto-retry`)
          return { sent: false, transient: true, status: retryRes.status, detail: retryBody.slice(0, 300) }
        }
        if (retryRes.status !== 400 || !isReasoningEncryptedMismatch(retryBody)) {
          return { sent: false, status: retryRes.status }
        }
        logger.warn(`Queued chat cleanup+retry hit the same mismatch for session ${sessionID} — leaving failed (no further auto-retry)`)
        return { sent: false, nonRetryable: true, status: 400, detail: retryBody.slice(0, 300) }
      }
      const retryMismatch = await mismatchDetailOf(retryRes)
      if (!retryMismatch) {
        logger.info(`Reasoning heal: cleanup and queue retry succeeded for session ${sessionID}`)
        return { sent: true }
      }
      logger.warn(`Queued chat cleanup+retry hit the same mismatch for session ${sessionID} — leaving failed (no further auto-retry)`)
      return { sent: false, nonRetryable: true, status: 400, detail: retryMismatch.slice(0, 300) }
    } catch (e) {
      logger.warn(`Reasoning heal attempt failed for queued chat (session ${sessionID}):`, e)
    }
    return { sent: false, nonRetryable: true, status: 400, detail: providerDetail.slice(0, 300) }
  };

  // provider가 히스토리를 거부한 400: 실패 assistant 스텁을 지우고 compact한 뒤 1회만 재시도.
  const healProvider400AndRetryOnce = async (providerDetail: string): Promise<DispatchResult> => {
    try {
      const recent = await recentSessionMessages(sessionID, 10)
      const bad = recent?.messages.find((m) => {
        const err = m.info.error as { data?: { message?: unknown } } | undefined
        return !!err && isProviderContext400(400, String(err.data?.message ?? ''))
      })
      const badId = bad?.info.id
      if (typeof badId === 'string') {
        try { await deleteSessionMessage(sessionID, badId) } catch {}
      }
      if (chat.model) {
        const summary = await postSessionSummarize(base, sessionID, directory, chat.model)
        if (!summary.ok) {
          logger.warn(`Queued chat provider-400 compact failed for session ${sessionID}: ${summary.detail?.slice(0, 200) ?? summary.status}`)
        }
      }
      const retryRes = await fetch(`${base}/session/${sessionID}/message?directory=${directoryParam}`, {
        method: 'POST',
        headers: ensureServerAuth({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(messageBody),
        signal: combineSendSignal(),
      })
      const retryBody = await retryRes.text().catch(() => '')
      if (!retryRes.ok) {
        return { sent: false, nonRetryable: true, status: retryRes.status, detail: retryBody.slice(0, 300) }
      }
      logger.info(`Queued chat provider-400 heal+compact+retry succeeded for session ${sessionID}`)
      return { sent: true }
    } catch (e) {
      logger.warn(`Queued chat provider-400 heal failed for session ${sessionID}:`, e)
      return { sent: false, nonRetryable: true, status: 400, detail: providerDetail.slice(0, 300) }
    }
  }

  const sendRes = await fetch(`${base}/session/${sessionID}/message?directory=${directoryParam}`, {
    method: 'POST',
    headers: ensureServerAuth({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(messageBody),
    signal: combineSendSignal(),
  })

  if (!sendRes.ok) {
    const body = await sendRes.text().catch(() => '')
    logger.warn(`Queued chat flush rejected for session ${sessionID}: HTTP ${sendRes.status} ${body.slice(0, 200)}`)
    if (isQuotaRejection(sendRes.status, body)) {
      logger.warn(`Queued chat hit quota/billing HTTP ${sendRes.status} for session ${sessionID} — marked failed without retry`)
      finishPendingSkillRun(false)
      return { sent: false, nonRetryable: true, status: sendRes.status, detail: body.slice(0, 300) }
    }
    // 5xx는 서버측 실패로 간주해 failed로 고정하지 않는다. 단, 타임아웃 확정
    // (5분 내부 타임아웃의 504 등)은 턴이 이미 죽었으므로 즉시 failed로 끊어
    // 같은 죽음을 반복하지 않는다. 타임아웃 문구 없는 500은 transient 유지.
    // 4xx(클라이언트 오류)는 그대로 failed.
    if (sendRes.status >= 500) {
      if (isTimeoutFailure(sendRes.status, body)) {
        logger.warn(`Queued chat hit opencode timeout HTTP ${sendRes.status} for session ${sessionID} — turn is dead, cut without retry`)
        finishPendingSkillRun(false)
        return { sent: false, timeout: true, status: sendRes.status, detail: body.slice(0, 300) }
      }
      logger.warn(`Queued chat hit opencode 5xx HTTP ${sendRes.status} for session ${sessionID} — keep queued for auto-retry`)
      finishPendingSkillRun(false)
      return { sent: false, transient: true, status: sendRes.status, detail: body.slice(0, 300) }
    }
    if (sendRes.status === 400 && isReasoningEncryptedMismatch(body)) {
      const healed = await healMismatchAndRetryOnce(body)
      finishPendingSkillRun(healed.sent)
      return healed
    }
    if (isProviderContext400(sendRes.status, body)) {
      const healed = await healProvider400AndRetryOnce(body)
      finishPendingSkillRun(healed.sent)
      return healed
    }
    finishPendingSkillRun(false)
    return { sent: false, status: sendRes.status }
  }
  // Drain the body so the socket is released even if the server keeps it open.
  void sendRes.text().catch(() => {})
  // HTTP 200이어도 provider 400이 메시지로 저장될 수 있다 — 꼬리 확인 후 heal+1회 재시도.
  const stored = await checkStoredMismatch()
  if (stored && isReasoningEncryptedMismatch(stored)) {
    logger.warn(`Queued chat send returned 2xx but stored a provider mismatch for session ${sessionID} — running heal+retry once`)
    const healed = await healMismatchAndRetryOnce(stored)
    finishPendingSkillRun(healed.sent)
    return healed
  }
  // 2층 판정: 전달(HTTP 2xx)과 별개로 턴이 에러로 끝났으면(예: APIError Cannot
  // connect) 조용히 성공으로 넘기지 말고 사유를 남긴다. 큐는 전달됐으므로
  // 비우고, 에러 표시는 메시지(info.error) + 프론트 토스트가 맡는다.
  // 같은 컨텍스트로 즉시 재시도하면 같은 실패가 반복되므로 자동 재시도 없음.
  const turnError = await checkTurnErrorDetail(sessionID, dispatchStartMs)
  if (turnError && isProviderContext400(400, turnError.detail)) {
    const healed = await healProvider400AndRetryOnce(turnError.detail ?? '')
    finishPendingSkillRun(healed.sent)
    return healed
  }
  if (turnError) {
    logger.warn(
      `Queued chat for session ${sessionID} delivered but turn errored (${turnError.name})` +
      (turnError.detail ? ` — ${turnError.detail}` : ''),
    )
  }
  finishPendingSkillRun(true)
  return { sent: true }
}
