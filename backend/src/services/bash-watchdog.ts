import type { Database } from 'bun:sqlite'
import { listBusySessionStatus, markPartOrphan, markSessionStatusIdle } from '../db/session-status-queries'
import { abortQueueInFlight } from './chat-queue'
import { resolveLiveDirectory } from './command-runs'
import { opencodeServerManager } from './opencode-single-server'
import { ensureServerAuth } from './opencode-auth'
import { sweepAbortTracked } from './proxy-turn-end'
import { listRunningBashDetails, type RunningBashDetail } from './session-message-db'
import { logger } from '../utils/logger'
import { BASH_GRACE_MS, bashTimeoutMs } from '@opencode-webui/shared/lib/bashTimeouts'

export {
  BASH_DEFAULT_TIMEOUT_MS,
  BASH_MAX_TIMEOUT_MS,
  BASH_GRACE_MS,
  bashTimeoutMs,
} from '@opencode-webui/shared/lib/bashTimeouts'

/**
 * B1: bash part가 timeout+grace를 넘겨 running이면 opencode 상태와 무관하게
 * 세션 턴을 abort하고 우리 DB를 정리한다. opencode API에는 tool 단위 kill이
 * 없으므로 세션 전체 abort가 유일한 방법이다(문서화된 비용).
 *
 * - 5s 전역 타이머 1개, 세션별 타이머 없음. unref + 종료 시 정리.
 * - 승인 대기 중인 세션은 제외.
 * - partId별 abort 기록으로 같은 part에 POST를 두 번 보내지 않는다.
 * - abort 성패와 무관하게 markPartOrphan/idle/abortInFlight/sweep는 반드시 수행.
 */
const WATCHDOG_INTERVAL_MS = 5_000
const ABORT_TIMEOUT_MS = 5_000

export interface BashWatchdogPart extends RunningBashDetail {}

export function bashStartAt(p: RunningBashDetail): number {
  if (typeof p.rawStart === 'number' && p.rawStart > 0) return p.rawStart
  if (typeof p.messageCreated === 'number' && p.messageCreated > 0) return p.messageCreated
  return p.timeUpdated
}

/** timeout+grace를 넘겼으면 true. nowMs는 테스트용(기본 Date.now()). */
export function isBashTimedOut(p: RunningBashDetail, nowMs?: number): boolean {
  const now = nowMs ?? Date.now()
  const start = bashStartAt(p)
  if (!start || now < start) return false
  return now - start >= bashTimeoutMs(p.rawTimeout) + BASH_GRACE_MS
}

export interface BashWatchdogDeps {
  listBusySessions(): Array<{ sessionId: string; directory: string; pendingPermissions: number }>
  listBashParts(): Promise<BashWatchdogPart[]> | BashWatchdogPart[]
  markIdle(sessionId: string): void
  markOrphan(p: BashWatchdogPart, reason: string): void
  abortInFlight(sessionId: string): void
  abortPart(sessionId: string, partId: string): Promise<boolean>
  logInfo(message: string): void
  logWarn(message: string): void
  now(): number
}

export interface BashWatchdogOpts {
  intervalMs?: number
}

export function createBashWatchdog(deps: BashWatchdogDeps, opts: BashWatchdogOpts = {}) {
  const intervalMs = opts.intervalMs ?? WATCHDOG_INTERVAL_MS
  let timer: ReturnType<typeof setInterval> | null = null
  let running = false
  const abortedParts = new Set<string>()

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
      if (parts.length === 0) return cleared

      const activeKeys = new Set(parts.map((p) => `${p.sessionId}/${p.partId}`))
      for (const key of [...abortedParts]) {
        if (!activeKeys.has(key)) abortedParts.delete(key)
      }

      const bySession = new Map<string, BashWatchdogPart[]>()
      for (const p of parts) {
        const list = bySession.get(p.sessionId) ?? []
        list.push(p)
        bySession.set(p.sessionId, list)
      }
      const now = deps.now()
      for (const row of busy) {
        if ((row.pendingPermissions ?? 0) > 0) continue
        const sessParts = bySession.get(row.sessionId)
        if (!sessParts || sessParts.length === 0) continue
        const timedOut = sessParts.filter((p) => isBashTimedOut(p, now))
        if (timedOut.length === 0) continue

        const fresh = timedOut.filter((p) => !abortedParts.has(`${row.sessionId}/${p.partId}`))
        if (fresh.length === 0) continue
        let abortOk = true
        for (const p of fresh) {
          const key = `${row.sessionId}/${p.partId}`
          abortedParts.add(key)
          let ok = false
          try {
            ok = await deps.abortPart(row.sessionId, p.partId)
          } catch {
            ok = false
          }
          if (!ok) abortOk = false
          const elapsedSec = Math.max(0, Math.round((now - bashStartAt(p)) / 1000))
          const limitSec = Math.round(bashTimeoutMs(p.rawTimeout) / 1000)
          try {
            deps.logInfo(
              `[bash-watchdog] timeout abort sid=${row.sessionId} part=${p.partId} elapsed=${elapsedSec}s limit=${limitSec}s abort=${ok ? 'ok' : 'fail'}`,
            )
          } catch {}
        }

        try {
          deps.markIdle(row.sessionId)
        } catch {}
        for (const p of timedOut) {
          try {
            deps.markOrphan(p, 'timeout')
          } catch {}
        }
        try {
          deps.abortInFlight(row.sessionId)
        } catch {}
        try {
          deps.logWarn(
            `[bash-watchdog] timeout cleanup sid=${row.sessionId} parts=[${timedOut.map((p) => p.partId).join(',')}] abort=${abortOk ? 'ok' : 'fail'}`,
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
    if (timer) return
    timer = setInterval(() => {
      void runOnce()
    }, intervalMs)
    const t = timer as unknown as { unref?: () => void }
    if (typeof t.unref === 'function') t.unref()
  }

  function stop(): void {
    if (timer) clearInterval(timer)
    timer = null
    abortedParts.clear()
  }

  return { runOnce, start, stop }
}

// ---- 실제 배선 ----

let watchdog: ReturnType<typeof createBashWatchdog> | null = null

async function abortPartAtOpencode(sessionId: string, directory: string, partId: string): Promise<boolean> {
  const baseUrl = opencodeServerManager.getUrl()
  const qs = directory ? `?directory=${encodeURIComponent(directory)}` : ''
  const url = `${baseUrl}/session/${encodeURIComponent(sessionId)}/abort${qs}`
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: ensureServerAuth({}) as Record<string, string>,
      signal: AbortSignal.timeout(ABORT_TIMEOUT_MS),
    })
    void partId
    return res.ok
  } catch {
    return false
  }
}

export function startBashWatchdog(db: Database): void {
  if (watchdog) return
  watchdog = createBashWatchdog({
    listBusySessions: () =>
      listBusySessionStatus(db).map((r) => ({
        sessionId: r.sessionId,
        directory: resolveLiveDirectory(db, r.directory, r.repoId),
        pendingPermissions: r.pendingPermissions ?? 0,
      })),
    listBashParts: () => listRunningBashDetails(),
    markIdle: (sid) => markSessionStatusIdle(db, sid, Date.now()),
    markOrphan: (p, reason) =>
      markPartOrphan(db, {
        sessionId: p.sessionId,
        messageId: p.messageId,
        partId: p.partId,
        tool: p.tool,
        command: p.command,
        reason,
      }),
    abortInFlight: (sid) => {
      try {
        abortQueueInFlight(sid)
      } catch {}
      try {
        sweepAbortTracked(sid)
      } catch {}
    },
    abortPart: (sid, partId) => {
      const row = listBusySessionStatus(db).find((r) => r.sessionId === sid)
      const directory = row ? resolveLiveDirectory(db, row.directory, row.repoId) : ''
      return abortPartAtOpencode(sid, directory, partId)
    },
    logInfo: (msg) => logger.info(msg),
    logWarn: (msg) => logger.warn(msg),
    now: () => Date.now(),
  })
  watchdog.start()
  logger.info(`Bash watchdog started (${WATCHDOG_INTERVAL_MS / 1000}s)`)
}

export function stopBashWatchdog(): void {
  watchdog?.stop()
  watchdog = null
}

export function resetBashWatchdogForTest(): void {
  watchdog = null
}
