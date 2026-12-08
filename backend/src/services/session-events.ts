import type { Database } from 'bun:sqlite'
import { emitWebuiEvent } from './event-bus'
import {
  refreshWatchedDirectories,
  resolveWatchDirectories,
  subscribeOpencodeEvents,
  type SseSubscriber,
} from './permission-auto-approver'
import { resolveRepoId } from './command-runs'
import { armBashWatchdog, clearBashWatchdog } from './bash-watchdog'
import { getSessionStatusRow, markSessionStatusIdle, upsertSessionStatus } from '../db/session-status-queries'
import { logger } from '../utils/logger'
import { clearRetry, setRetry, type RetryState } from '../lib/retry-store'

export type { SseSubscriber }

export interface SessionEventDeps {
  now(): number
}

type Props = Record<string, unknown>

function propsOf(payload: unknown): Props {
  return payload && typeof payload === 'object' ? payload as Props : {}
}

function eventProps(payload: unknown): Props {
  const outer = propsOf(payload)
  return propsOf(outer.properties ?? payload)
}

function sessionIdOf(props: Props): string {
  const value = props.sessionID ?? props.sessionId
  return typeof value === 'string' ? value : ''
}

function directoryOf(props: Props, directory?: string): string {
  if (typeof directory === 'string' && directory) return directory
  if (typeof props.directory === 'string' && props.directory) return props.directory
  const info = props.info
  if (info && typeof info === 'object' && typeof (info as { directory?: unknown }).directory === 'string') {
    return (info as { directory: string }).directory
  }
  return 'global'
}

function statusTypeOf(props: Props): string {
  const status = props.status
  if (typeof status === 'string') return status
  if (status && typeof status === 'object') {
    const type = (status as { type?: unknown }).type
    if (typeof type === 'string') return type
  }
  return ''
}

const lastIdleAt = new Map<string, number>()
const pendingResults = new Map<string, string>()

function retryFrom(props: Props): RetryState | null {
  const raw = props.status && typeof props.status === 'object'
    ? props.status as Record<string, unknown>
    : props
  const attempt = Number(raw.attempt)
  const next = Number(raw.next)
  const message = typeof raw.message === 'string' ? raw.message : ''
  const sessionId = sessionIdOf(props)
  if (!sessionId || !Number.isFinite(attempt) || !Number.isFinite(next)) return null
  return { sessionId, attempt, message, next }
}

/** v2는 retry를 part(type:"retry", attempt, error, time.created)로 보낸다. */
function retryFromPart(part: Record<string, unknown>, sessionId: string): RetryState | null {
  if (part.type !== 'retry') return null
  const attempt = Number(part.attempt)
  const err = (part.error ?? {}) as {
    message?: unknown
    data?: { message?: unknown; responseHeaders?: Record<string, string> }
  }
  const message = String(err.data?.message ?? err.message ?? '')
  const created = Number((part.time as { created?: unknown } | undefined)?.created ?? Date.now())
  const headers = err.data?.responseHeaders ?? {}
  const ms = Number(headers['retry-after-ms'])
  const seconds = Number(headers['retry-after'])
  const wait = Number.isFinite(ms) ? ms : Number.isFinite(seconds) ? seconds * 1000 : 0
  return { sessionId, attempt, message, next: created + wait }
}

/** opencode /event payload를 받아 DB 배지 상태와 WebUI 이벤트를 갱신한다. */
export function handleSessionEvent(
  db: Database,
  type: string,
  payload: unknown,
  directory: string | undefined,
  deps: SessionEventDeps,
): void {
  const props = eventProps(payload)
  if (type === 'server.connected') {
    emitWebuiEvent('opencode.health', { state: 'up' })
    return
  }
  if (type === 'session.created') {
    refreshWatchedDirectories()
    return
  }
  const sessionId = sessionIdOf(props)
  if (!sessionId) return
  const dir = directoryOf(props, directory)
  const statusType = statusTypeOf(props)

  if (type === 'session.status' && statusType === 'retry') {
    const retry = retryFrom(props)
    if (retry) {
      // busy는 유지한 채 retry 정보를 따로 보관한다. idle/error/abort에서 비운다.
      setRetry(retry)
      emitWebuiEvent('session.retry', retry)
    }
    return
  }

  if (type === 'session.status' && statusType === 'busy') {
    const existing = getSessionStatusRow(db, sessionId)
    upsertSessionStatus(db, {
      sessionId,
      directory: dir || existing?.directory || 'global',
      repoId: dir && dir !== 'global' ? resolveRepoId(db, dir) : existing?.repoId ?? null,
      status: 'busy',
      pendingPermissions: existing?.pendingPermissions ?? 0,
      updatedAt: deps.now(),
    })
    pendingResults.delete(sessionId)
    emitWebuiEvent('session.status', { sessionId, status: 'busy' })
    return
  }

  if (type === 'permission.asked' || type === 'permission.v2.asked' || type === 'permission.updated' || type === 'permission.v2.updated') {
    const id = typeof props.id === 'string' ? props.id : typeof props.permissionID === 'string' ? props.permissionID : undefined
    emitWebuiEvent('permission.asked', id ? { sessionId, id } : { sessionId })
    return
  }
  if (type === 'permission.replied' || type === 'permission.v2.replied') {
    emitWebuiEvent('permission.resolved', { sessionId })
    return
  }
  if (type === 'question.asked' || type === 'question.v2.asked') {
    const id = typeof props.id === 'string' ? props.id : typeof props.questionID === 'string' ? props.questionID : undefined
    emitWebuiEvent('question.asked', id ? { sessionId, id } : { sessionId })
    return
  }
  if (type === 'question.replied' || type === 'question.v2.replied') {
    emitWebuiEvent('question.resolved', { sessionId })
    return
  }

  if (type === 'session.error') {
    clearRetry(sessionId)
    const error = props.error as { name?: unknown } | undefined
    pendingResults.set(sessionId, error?.name === 'MessageAbortedError' ? 'aborted' : 'error')
    return
  }

  if (type === 'message.part.updated') {
    const part = props.part as {
      id?: unknown; messageID?: unknown; tool?: unknown; type?: unknown
      state?: { status?: unknown; input?: { command?: unknown; timeout?: unknown }; time?: { start?: unknown } }
    } | undefined
    const partId = typeof part?.id === 'string' ? part.id : ''
    const messageId = typeof part?.messageID === 'string' ? part.messageID : ''
    const v2Retry = part ? retryFromPart(part as Record<string, unknown>, sessionId) : null
    if (v2Retry) {
      setRetry(v2Retry)
      emitWebuiEvent('session.retry', v2Retry)
      return
    }
    const isWatchableTool = typeof part?.tool === 'string' && (part.tool === 'bash' || part.tool.startsWith('doc-reader_'))
    if (partId && messageId && isWatchableTool && part.type === 'tool') {
      const status = part.state?.status
      if (status === 'running') {
        armBashWatchdog({
          sessionId,
          messageId,
          partId,
          tool: String(part.tool),
          command: typeof part.state?.input?.command === 'string' ? part.state.input.command : '',
          rawTimeout: typeof part.state?.input?.timeout === 'number' ? part.state.input.timeout : null,
          rawStart: typeof part.state?.time?.start === 'number' ? part.state.time.start : null,
          timeUpdated: deps.now(),
          messageCreated: null,
        })
      } else if (status === 'completed' || status === 'error') {
        clearBashWatchdog(sessionId, partId)
        emitWebuiEvent('tool.ended', { sessionId, partId, tool: String(part.tool), status })
      }
    }
    return
  }

  if (type === 'message.updated') {
    const info = props.info as { role?: unknown; time?: { completed?: unknown } } | undefined
    if (info?.role === 'assistant' && info.time?.completed) {
      emitWebuiEvent('messages.changed', { sessionId })
    }
    return
  }

  const idleEvent = type === 'session.idle' || (type === 'session.status' && statusType === 'idle')
  if (!idleEvent) return
  const now = deps.now()
  const previousStatus = getSessionStatusRow(db, sessionId)?.status ?? 'idle'
  clearRetry(sessionId)
  const last = lastIdleAt.get(sessionId)
  if (previousStatus === 'idle' && last != null && now - last < 2_000) return
  const wasBusy = previousStatus === 'busy'
  lastIdleAt.set(sessionId, now)
  markSessionStatusIdle(db, sessionId, now)
  emitWebuiEvent('session.status', { sessionId, status: 'idle' })
  if (wasBusy) {
    const result = pendingResults.get(sessionId) ?? 'completed'
    pendingResults.delete(sessionId)
    emitWebuiEvent('session.turn-end', { sessionId, result })
  }
}

export function startSessionStatusEvents(db: Database): SseSubscriber {
  const subscriber = subscribeOpencodeEvents(db, {
    getDirectories: () => resolveWatchDirectories(db),
    onPayload: (type, payload, directory) => {
      try {
        handleSessionEvent(db, type, payload, directory, { now: () => Date.now() })
      } catch (error) {
        logger.warn('Session event handler failed:', error instanceof Error ? error.message : error)
      }
    },
  })
  return subscriber
}

export function stopSessionStatusEvents(subscriber: SseSubscriber | null): void {
  try { subscriber?.stop() } catch {}
}
