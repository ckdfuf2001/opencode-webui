import type { Database } from 'bun:sqlite'
import { getSessionStatusRow, listBusySessionStatus, markPartOrphan, markSessionStatusIdle } from '../db/session-status-queries'
import { abortQueueInFlight, enqueueQueuedChat, flushQueueForSession } from './chat-queue'
import { resolveLiveDirectory } from './command-runs'
import { opencodeServerManager } from './opencode-single-server'
import { ensureServerAuth } from './opencode-auth'
import { sweepAbortTracked } from './proxy-turn-end'
import { listRunningBashDetails, type RunningBashDetail } from './session-message-db'
import { emitWebuiEvent } from './event-bus'
import { logger } from '../utils/logger'

/**
 * 백단 bash-watchdog: opencode가 bash를 kill했는데 우리 세션이 계속
 * busy(스피너)로 남는 고착을 백단에서 끝낸다. 프론트(MessageThread 20s
 * 토스트)는 표시만 하고 kill하지 않는다.
 *
 * - 10s 전역 타이머 1개. 세션별 타이머 없음. unref + 종료 시 정리.
 * - 후보 = 우리 DB busy 행 (우리만 대기 중인데 opencode는 끝난 경우).
 * - opencode busy 여부는 직접 fetch(/session/status?directory= + 전역)로
 *   판정한다. 폴러 스냅샷(turn-verdict) unknown 함정에 걸리지 않게 한다.
 * - stuck 판정: opencode idle + bash part가 input.timeout(상한 600s)+grace(30s)를
 *   넘겨도 running이면 고착으로 보고: 우리 DB idle + orphan 표시 + in-flight abort.
 * - part 기한 타이머: 사용자가 지정한 input.timeout을 그대로 존중한다 (30분 bash를
 *   600s에 죽이지 않는다). 기한이 오면 턴을 abort하고, 같은 세션에 timeout을 한
 *   단위 늘려 다시 하라는 영어 채팅을 넣는다 (LLM이 판단해 재시작).
 * - opencode 데이터는 읽기만 한다. opencode DB에는 쓰지 않는다(readonly open).
 * - 의존성 주입 구조 — vitest 단위 테스트용.
 */

export const BASH_DEFAULT_TIMEOUT_MS = 120_000
export const BASH_MAX_TIMEOUT_MS = 600_000
export const BASH_GRACE_MS = 30_000
/** part running 기한은 24h 이상으로 잡지 않는다 (listRunningBashDetails 상한과 동일). */
const BASH_DEADLINE_MAX_MS = 24 * 60 * 60_000
const WATCHDOG_INTERVAL_MS = 10_000
/** opencode fetch 실패 시 unknown으로 보고 손대지 않는다. */
const FETCH_TIMEOUT_MS = 5_000

export interface BashWatchdogPart extends RunningBashDetail {}

export function bashTimeoutMs(rawTimeout: number | null): number {
  const t = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : BASH_DEFAULT_TIMEOUT_MS
  return Math.min(t, BASH_MAX_TIMEOUT_MS)
}

/** stuck 판정용 상한(600s)과 달리, part 기한은 사용자가 지정한 timeout을 존중한다. */
export function bashDeadlineMs(rawTimeout: number | null): number {
  const t = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : BASH_DEFAULT_TIMEOUT_MS
  return Math.min(t, BASH_DEADLINE_MAX_MS)
}

/** timeout abort 뒤 같은 세션에 보낼 영어 재시도 채팅 (시도마다 timeout 한 단위 증가). */
export function bashRetryMessage(rawTimeout: number | null, attempt: number, command: string): string {
  const current = bashDeadlineMs(rawTimeout)
  const next = Math.min(current * (attempt + 2), BASH_DEADLINE_MAX_MS)
  const short = (command || '').replace(/\s+/g, ' ').trim().slice(0, 200) || '(unknown)'
  return `[WebUI bash timeout] The previous bash command was aborted because it exceeded its timeout (${current} ms). ` +
    `Retry the same task with a longer timeout of at least ${next} ms (about ${Math.round(next / 60_000)} minutes), ` +
    `or split the work into smaller steps. Do not repeat steps that already completed. Command: ${short}`
}

export function bashStartAt(p: RunningBashDetail): number {
  if (typeof p.rawStart === 'number' && p.rawStart > 0) return p.rawStart
  if (typeof p.messageCreated === 'number' && p.messageCreated > 0) return p.messageCreated
  return p.timeUpdated
}

/** 만료됐는데도 running이면 true. nowMs는 테스트용(기본 Date.now()). */
export function isBashTimedOut(p: RunningBashDetail, nowMs?: number): boolean {
  const now = nowMs ?? Date.now()
  const start = bashStartAt(p)
  if (!start || now < start) return false
  return now - start >= bashTimeoutMs(p.rawTimeout) + BASH_GRACE_MS
}

export interface BashWatchdogDeps {
  listBusySessions(): Array<{ sessionId: string; directory: string; pendingPermissions: number }>
  /** true=opencode가 아직 busy, false=idle. 실패 시 throw → unknown으로 스킵. */
  fetchOpencodeBusy(sessionId: string, directory: string): Promise<boolean>
  listBashParts(): Promise<BashWatchdogPart[]> | BashWatchdogPart[]
  markIdle(sessionId: string): void
  markOrphan(p: BashWatchdogPart): void
  abortInFlight(sessionId: string): void
  /** opencode 턴 자체를 abort — 안 그러면 서버가 busy로 남는다. */
  abortOpencodeSession?(sessionId: string): void | Promise<void>
  /** 사용자 승인 대기 중이면 bash 고착이 아니므로 기한을 미룬다. */
  hasPendingPermission?(sessionId: string): boolean
  /** abort 뒤 같은 세션에 재시도 채팅을 넣는다 (LLM이 timeout을 늘려 재실행). */
  enqueueRetryChat?(sessionId: string, text: string, directory: string): void
  logInfo(message: string): void
  logWarn(message: string): void
  now(): number
}

export interface BashWatchdogOpts {
  intervalMs?: number
}

export function createBashWatchdog(deps: BashWatchdogDeps, opts: BashWatchdogOpts = {}) {
  const intervalMs = opts.intervalMs ?? WATCHDOG_INTERVAL_MS
  void intervalMs
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  let running = false

  async function runOnce(): Promise<string[]> {
    if (running) return []
    running = true
    const cleared: string[] = []
    try {
      const busy = deps.listBusySessions()
      if (busy.length === 0) return cleared
      let parts: BashWatchdogPart[] = []
      try {
        parts = await deps.listBashParts()
      } catch {
        return cleared
      }
      if (parts.length === 0) {
        // bash 고착이 아니면 손대지 않는다 — 일반 busy/idle 정리는
        // session-status poller + reconcile sweep이 맡는다.
        return cleared
      }
      const bySession = new Map<string, BashWatchdogPart[]>()
      for (const p of parts) {
        const list = bySession.get(p.sessionId) ?? []
        list.push(p)
        bySession.set(p.sessionId, list)
      }
      const now = deps.now()
      for (const row of busy) {
        // 승인 대기 중이면 사용자가 답해야 하는 정상 대기 — 강제 종료 금지.
        if ((row.pendingPermissions ?? 0) > 0) continue
        const sessParts = bySession.get(row.sessionId)
        if (!sessParts || sessParts.length === 0) continue
        // 전부 만료된 것만 고착 후보. 하나라도 정상 실행 중이면 스킵.
        const timedOut = sessParts.filter((p) => isBashTimedOut(p, now))
        if (timedOut.length === 0) continue
        let opencodeBusy: boolean
        try {
          opencodeBusy = await deps.fetchOpencodeBusy(row.sessionId, row.directory)
        } catch {
          continue // unknown — 응답 부재를 idle로 보지 않는다
        }
        if (opencodeBusy) continue
        // opencode는 idle인데 만료된 bash가 running으로 남음 → 고착 확정.
        try {
          deps.markIdle(row.sessionId)
        } catch {}
        for (const p of timedOut) {
          try {
            deps.markOrphan(p)
          } catch {}
        }
        try {
          deps.abortInFlight(row.sessionId)
        } catch {}
        try {
          deps.logInfo(
            `[bash-watchdog] session=${row.sessionId} cleared parts=[${timedOut.map((p) => p.partId).join(',')}] tool=bash overdue=${Math.round((now - Math.min(...timedOut.map((p) => bashStartAt(p)))) / 1000)}s`,
          )
        } catch {}
        cleared.push(row.sessionId)
      }
      return cleared
    } finally {
      running = false
    }
  }

  function start(): void {
    // 전역 폴링 없음 — part running 이벤트가 arm()을 호출한다.
  }

  function stop(): void {
    for (const t of timers.values()) clearTimeout(t)
    timers.clear()
  }

  function schedule(sessionId: string, partId: string, delayMs: number): void {
    const key = `${sessionId}:${partId}`
    if (timers.has(key)) return
    const timer = setTimeout(() => void runDeadline(sessionId, partId), Math.max(0, delayMs))
    if (typeof (timer as unknown as { unref?: () => void }).unref === 'function') {
      ;(timer as unknown as { unref: () => void }).unref()
    }
    timers.set(key, timer)
  }

  async function runDeadline(sessionId: string, partId: string): Promise<void> {
    timers.delete(`${sessionId}:${partId}`)
    let parts: BashWatchdogPart[] = []
    try {
      parts = await deps.listBashParts()
    } catch {
      return
    }
    const part = parts.find((p) => p.sessionId === sessionId && p.partId === partId)
    if (!part) return
    // 승인 대기는 사용자의 결정을 기다리는 정상 상태다 — bash 고착으로 끊지 않는다.
    if (deps.hasPendingPermission?.(sessionId)) {
      deps.logInfo(`[bash-watchdog] deadline deferred (permission pending) session=${sessionId} part=${partId}`)
      schedule(sessionId, partId, 5 * 60_000)
      return
    }
    const retryKey = `${sessionId}:${partId}`
    const attempt = bashRetryAttempts.get(retryKey) ?? 0
    bashRetryAttempts.set(retryKey, attempt + 1)
    // markIdle 전에 디렉터리를 읽는다 — busy 행이 지워지면 경로를 잃는다.
    let directory = ''
    try {
      directory = deps.listBusySessions().find((r) => r.sessionId === sessionId)?.directory ?? ''
    } catch {}
    try { deps.markIdle(sessionId) } catch {}
    try { deps.markOrphan(part) } catch {}
    try { deps.abortInFlight(sessionId) } catch {}
    try { await deps.abortOpencodeSession?.(sessionId) } catch {}
    emitWebuiEvent('session.turn-end', { sessionId, result: 'timeout' })
    if (deps.enqueueRetryChat) {
      try {
        deps.enqueueRetryChat(sessionId, bashRetryMessage(part.rawTimeout, attempt, part.command), directory)
      } catch (error) {
        deps.logInfo(`[bash-watchdog] retry chat enqueue failed for session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    deps.logInfo(`[bash-watchdog] deadline session=${sessionId} part=${partId} tool=bash attempt=${attempt + 1}`)
  }

  function arm(part: BashWatchdogPart): void {
    const key = `${part.sessionId}:${part.partId}`
    if (timers.has(key)) return
    const start = bashStartAt(part)
    if (!start) return
    const due = start + bashDeadlineMs(part.rawTimeout) + 5_000
    schedule(part.sessionId, part.partId, due - deps.now())
  }

  function clear(sessionId: string, partId?: string): void {
    if (partId) {
      const key = `${sessionId}:${partId}`
      const timer = timers.get(key)
      if (timer) clearTimeout(timer)
      timers.delete(key)
      bashRetryAttempts.delete(key)
      return
    }
    for (const [key, timer] of [...timers]) {
      if (key.startsWith(`${sessionId}:`)) {
        clearTimeout(timer)
        timers.delete(key)
        bashRetryAttempts.delete(key)
      }
    }
  }

  return { runOnce, start, stop, arm, clear }
}

// ---- 실제 배선 ----

let watchdog: ReturnType<typeof createBashWatchdog> | null = null
/** partId별 timeout 횟수 — 재시도 채팅의 timeout 증가 폭을 정한다 (재시작 시 초기화). */
const bashRetryAttempts = new Map<string, number>()

export function armBashWatchdog(part: BashWatchdogPart): void {
  watchdog?.arm(part)
}

export function clearBashWatchdog(sessionId: string, partId?: string): void {
  watchdog?.clear(sessionId, partId)
}

async function fetchBusySet(url: string): Promise<Set<string>> {
  const res = await fetch(url, {
    headers: ensureServerAuth({}) as Record<string, string>,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`session/status ${res.status}`)
  const map = (await res.json()) as Record<string, { type?: string }>
  const out = new Set<string>()
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    for (const [sid, info] of Object.entries(map)) {
      if (info?.type === 'busy') out.add(sid)
    }
  }
  return out
}

async function fetchOpencodeBusyDirect(sessionId: string, directory: string): Promise<boolean> {
  const baseUrl = opencodeServerManager.getUrl()
  // 디렉터리 인스턴스 + 전역 둘 다 확인한다. 어느 한쪽이라도 busy면 busy.
  // 둘 다 실패하면 throw → unknown으로 스킵한다. 실패를 빈 집합으로
  // 오인하지 않는다 (fetchBusySessionIds는 실패 시 []를 돌려줘 busy를
  // idle로 오판할 수 있어 직접 fetch한다).
  const dirUrl = `${baseUrl}/session/status?directory=${encodeURIComponent(directory)}`
  const globalUrl = `${baseUrl}/session/status`
  const results = await Promise.allSettled([fetchBusySet(dirUrl), fetchBusySet(globalUrl)])
  let ok = false
  for (const r of results) {
    if (r.status !== 'fulfilled') continue
    ok = true
    if (r.value.has(sessionId)) return true
  }
  if (!ok) throw new Error('opencode status unreachable')
  return false
}

export function startBashWatchdog(db: Database): void {
  if (watchdog) return
  watchdog = createBashWatchdog(
    {
      listBusySessions: () =>
        listBusySessionStatus(db).map((r) => ({
          sessionId: r.sessionId,
          directory: resolveLiveDirectory(db, r.directory, r.repoId),
          pendingPermissions: r.pendingPermissions ?? 0,
        })),
      fetchOpencodeBusy: (sid, dir) => fetchOpencodeBusyDirect(sid, dir),
      listBashParts: () => listRunningBashDetails(),
      markIdle: (sid) => markSessionStatusIdle(db, sid, Date.now()),
      markOrphan: (p) =>
        markPartOrphan(db, {
          sessionId: p.sessionId,
          messageId: p.messageId,
          partId: p.partId,
          tool: p.tool,
          command: p.command,
        }),
      abortInFlight: (sid) => {
        try {
          abortQueueInFlight(sid)
        } catch {}
        try {
          sweepAbortTracked(sid)
        } catch {}
      },
      hasPendingPermission: (sid) => (getSessionStatusRow(db, sid)?.pendingPermissions ?? 0) > 0,
      abortOpencodeSession: async (sid) => {
        const base = opencodeServerManager.getUrl()
        await fetch(`${base}/session/${encodeURIComponent(sid)}/abort`, {
          method: 'POST',
          headers: ensureServerAuth({}) as Record<string, string>,
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        })
      },
      enqueueRetryChat: (sid, text, dir) => {
        const directory = dir || undefined
        enqueueQueuedChat(sid, text, directory, { toTop: true })
        flushQueueForSession(sid, directory)
      },
      logInfo: (msg) => logger.info(msg),
      logWarn: (msg) => logger.warn(msg),
      now: () => Date.now(),
    },
  )
  watchdog.start()
  logger.info('Bash watchdog armed by part events')
}

export function stopBashWatchdog(): void {
  watchdog?.stop()
  watchdog = null
  bashRetryAttempts.clear()
}

export function resetBashWatchdogForTest(): void {
  watchdog = null
  bashRetryAttempts.clear()
}
