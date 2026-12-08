import { useEffect, useRef } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { API_BASE_URL } from '@/config'
import type { SessionStatusEntry } from '@/api/session-status'
import { useSettings } from './useSettings'
import { playCompletionTick } from '@/lib/sounds'
import { sendPushNotification, shouldPlaySound, shouldPush } from '@/lib/notifications'
import { ACTIVE_TAB_KEY, claimOnce, sessionIdFromPath, shouldHandleNotification, shouldRingForTurnEnd } from '@/lib/notifyDedupe'

export type ServerEventName =
  | 'snapshot'
  | 'session.status'
  | 'session.turn-end'
  | 'session.retry'
  | 'file.changed'
  | 'permission.asked'
  | 'permission.resolved'
  | 'question.asked'
  | 'question.resolved'
  | 'tool.ended'
  | 'messages.changed'
  | 'opencode.health'

const EVENT_NAMES: ServerEventName[] = [
  'snapshot',
  'session.status',
  'session.turn-end',
  'session.retry',
  'file.changed',
  'permission.asked',
  'permission.resolved',
  'question.asked',
  'question.resolved',
  'tool.ended',
  'messages.changed',
  'opencode.health',
]
const STATUS_KEY = ['session-status-db']
const HEALTH_KEY = ['opencode-health']
export const retryKey = (sessionId: string) => ['session-retry', sessionId]
const RECONNECT_DEADLINE_MS = 45_000

type Payload = Record<string, unknown>

function payloadOf(e: Event): Payload {
  const raw = (e as MessageEvent).data
  if (typeof raw !== 'string') return {}
  try {
    const value: unknown = JSON.parse(raw)
    return value && typeof value === 'object' ? value as Payload : {}
  } catch {
    return {}
  }
}

/** 전역 이벤트로 오는 턴 종료에 소리/푸시를 붙인다 (활성 창 여부와 무관). */
type NotifyPrefs = {
  completionSoundEnabled?: boolean
  completionSoundOnCancel?: boolean
  pushNotificationEnabled?: boolean
  pushNotificationDuration?: number
}

async function notifyCompletion(
  queryClient: QueryClient,
  prefs: NotifyPrefs,
  sessionId: string,
  result: string,
): Promise<void> {
  const statuses = queryClient.getQueryData<SessionStatusEntry[]>(STATUS_KEY)
  const repoId = statuses?.find((s) => s.sessionId === sessionId)?.repoId ?? undefined
  const isCancel = result === 'aborted' || result === 'error'
  // 완료가 아닌 턴(오류 등)은 소리를 내지 않는다. 취소음은 설정을 따른다.
  if (shouldRingForTurnEnd(result, prefs) && shouldPlaySound(sessionId, isCancel, prefs, repoId)) {
    void playCompletionTick()
  }
  if (!shouldPush(sessionId, prefs, repoId)) return
  const title = isCancel ? '응답이 취소되었습니다' : '응답이 완료되었습니다'
  const body = `세션 ${sessionId.slice(0, 8)}`
  const path = repoId != null ? `/repos/${repoId}/sessions/${sessionId}` : `/session/${sessionId}`
  await sendPushNotification(title, { body, tag: sessionId }, path, prefs.pushNotificationDuration ?? 0)
}

/** 승인/질문 도착: 화면이 비활성이어도 소리·OS 알림을 울린다. */
async function notifyInputNeeded(
  queryClient: QueryClient,
  prefs: NotifyPrefs,
  sessionId: string,
  kind: 'permission' | 'question',
): Promise<void> {
  const statuses = queryClient.getQueryData<SessionStatusEntry[]>(STATUS_KEY)
  const repoId = statuses?.find((s) => s.sessionId === sessionId)?.repoId ?? undefined
  if (shouldPlaySound(sessionId, false, prefs, repoId)) void playCompletionTick()
  if (!shouldPush(sessionId, prefs, repoId)) return
  const title = kind === 'permission' ? '승인이 필요합니다' : '질문이 도착했습니다'
  const tag = kind === 'permission' ? `perm-${sessionId}` : `q-${sessionId}`
  const path = repoId != null ? `/repos/${repoId}/sessions/${sessionId}` : `/session/${sessionId}`
  await sendPushNotification(title, { body: `세션 ${sessionId.slice(0, 8)}`, tag }, path, prefs.pushNotificationDuration ?? 0)
}

function applyStatus(queryClient: QueryClient, payload: Payload): void {
  const sessionId = payload.sessionId
  if (typeof sessionId !== 'string') return
  const row: SessionStatusEntry = {
    sessionId,
    directory: typeof payload.directory === 'string' ? payload.directory : '',
    repoId: typeof payload.repoId === 'number' ? payload.repoId : null,
    status: payload.status === 'busy' ? 'busy' : 'idle',
    pendingPermissions: typeof payload.pendingPermissions === 'number' ? payload.pendingPermissions : 0,
    isCancelled: !!payload.isCancelled,
    updatedAt: typeof payload.updatedAt === 'number' ? payload.updatedAt : Date.now(),
    orphanParts: Array.isArray(payload.orphanParts) ? payload.orphanParts as string[] : [],
  }
  queryClient.setQueryData<SessionStatusEntry[]>(STATUS_KEY, (prev = []) => {
    const idx = prev.findIndex((s) => s.sessionId === sessionId)
    if (idx < 0) return [...prev, row]
    const next = [...prev]
    next[idx] = { ...next[idx], ...row }
    return next
  })
}

/** 서버 SSE 이벤트를 쿼리 캐시에 반영한다. 순수 함수라 단위 테스트가 가능하다. */
export function applyServerEvent(queryClient: QueryClient, name: ServerEventName, payload: Payload): void {
  if (name === 'snapshot') {
    if (Array.isArray(payload.sessions)) {
      queryClient.setQueryData<SessionStatusEntry[]>(STATUS_KEY, payload.sessions as SessionStatusEntry[])
    }
    if (Array.isArray(payload.retries)) {
      for (const r of payload.retries as Array<{ sessionId?: unknown; attempt?: unknown; message?: unknown; next?: unknown }>) {
        if (typeof r.sessionId !== 'string') continue
        queryClient.setQueryData(retryKey(r.sessionId), {
          sessionId: r.sessionId,
          attempt: Number(r.attempt ?? 1),
          message: String(r.message ?? ''),
          next: Number(r.next ?? Date.now()),
        })
      }
    }
    queryClient.setQueryData<boolean>(HEALTH_KEY, payload.health === 'up')
    return
  }
  if (name === 'session.retry') {
    if (typeof payload.sessionId !== 'string') return
    queryClient.setQueryData(retryKey(payload.sessionId), {
      sessionId: payload.sessionId,
      attempt: Number(payload.attempt ?? 1),
      message: String(payload.message ?? ''),
      next: Number(payload.next ?? Date.now()),
    })
    return
  }
  if (name === 'session.status') {
    applyStatus(queryClient, payload)
    if (payload.status === 'idle' && typeof payload.sessionId === 'string') {
      queryClient.setQueryData(retryKey(payload.sessionId), null)
    }
    return
  }
  if (name === 'opencode.health') {
    queryClient.setQueryData<boolean>(HEALTH_KEY, payload.state === 'up')
    return
  }
  if ((name as string) === 'file.changed') {
    queryClient.invalidateQueries({
      predicate: (q) => q.queryKey[0] === 'file' || q.queryKey[0] === 'files',
    })
    // 열린 미리보기(DOCX/XLSX 등)도 같은 파일이면 다시 불러온다. 편집 중이면 뷰어가 배너로 처리한다.
    try {
      window.dispatchEvent(
        new CustomEvent('webui:file-changed', { detail: { path: payload.path } }),
      )
    } catch {
      /* 무시 */
    }
    return
  }
  const sessionId = payload.sessionId
  if (typeof sessionId !== 'string') return
  // 턴 종료·툴 종료·메시지 갱신은 해당 세션의 메시지 캐시만 무효화한다 (전체 refetch 없음).
  queryClient.invalidateQueries({
    predicate: (q) => {
      const key = q.queryKey
      return key[0] === 'opencode' && key[1] === 'messages' && key[3] === sessionId
    },
  })
}

/** /api/events 단일 구독. 기존 상태/헬스 폴러는 그대로 두고 이벤트로 즉시 갱신만 한다. */
export function useServerEvents(): void {
  const queryClient = useQueryClient()
  const { preferences } = useSettings()
  // 탭 식별자: 같은 탭은 새로고침해도 유지된다.
  const tabIdRef = useRef('')
  if (!tabIdRef.current) {
    try {
      tabIdRef.current = sessionStorage.getItem('webui-tab-id') || crypto.randomUUID()
      sessionStorage.setItem('webui-tab-id', tabIdRef.current)
    } catch {
      tabIdRef.current = Math.random().toString(36).slice(2)
    }
  }

  // 마지막으로 포커스된 탭만 소리/푸시를 낸다. 창이 비활성이어도 이 탭이 유지된다.
  useEffect(() => {
    const activate = () => {
      try { localStorage.setItem(ACTIVE_TAB_KEY, tabIdRef.current) } catch {}
    }
    activate()
    window.addEventListener('focus', activate)
    const onVisible = () => { if (document.visibilityState === 'visible') activate() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      window.removeEventListener('focus', activate)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  useEffect(() => {
    let source: EventSource | null = null
    let deadline: ReturnType<typeof setTimeout> | null = null
    let stopped = false

    const arm = () => {
      if (deadline) clearTimeout(deadline)
      if (stopped) return
      deadline = setTimeout(() => {
        source?.close()
        source = null
        connect()
      }, RECONNECT_DEADLINE_MS)
    }

    const listeners = new Map<ServerEventName, (e: Event) => void>()
    for (const name of EVENT_NAMES) {
      listeners.set(name, (e: Event) => {
        arm()
        const data = payloadOf(e)
        applyServerEvent(queryClient, name, data)
        const isNotify = name === 'session.turn-end' || name === 'permission.asked' || name === 'question.asked'
        // 지금 화면에 열린 세션의 알림만 울린다 (다른 세션 완료까지 소리내던 문제).
        const current = typeof window !== 'undefined' ? sessionIdFromPath(window.location.pathname) : null
        if (isNotify && current && typeof data.sessionId === 'string' && data.sessionId !== current) return
        // 활성 탭이 아니면 다른 세션 탭에서 소리가 겹치지 않게 알림을 내지 않는다.
        if (isNotify && typeof window !== 'undefined' && !shouldHandleNotification(window.localStorage, tabIdRef.current)) return
        // 여러 탭이 열려 있어도 같은 이벤트는 한 탭만 소리/푸시를 낸다.
        if (isNotify && typeof window !== 'undefined') {
          // SSE id가 있으면 그걸로, 없으면 payload로 중복을 판정한다.
          const eid = (e as MessageEvent).lastEventId
          const key = `webui-notify:${name}:${eid || JSON.stringify(data)}`
          if (!claimOnce(window.localStorage, key)) return
        }
        if (name === 'session.turn-end' && typeof data.sessionId === 'string') {
          void notifyCompletion(queryClient, preferences ?? {}, data.sessionId, String(data.result ?? 'completed'))
        }
        if ((name === 'permission.asked' || name === 'question.asked') && typeof data.sessionId === 'string') {
          void queryClient.invalidateQueries({ queryKey: STATUS_KEY })
          void notifyInputNeeded(
            queryClient,
            preferences ?? {},
            data.sessionId,
            name === 'permission.asked' ? 'permission' : 'question',
          )
        }
      })
    }

    function connect() {
      if (stopped) return
      source?.close()
      const next = new EventSource(`${API_BASE_URL}/api/events`)
      source = next
      for (const name of EVENT_NAMES) next.addEventListener(name, listeners.get(name)!)
      next.onerror = () => queryClient.setQueryData<boolean>(HEALTH_KEY, false)
      arm()
    }

    const onVisible = () => {
      if (document.visibilityState === 'visible') {
        void queryClient.invalidateQueries({ queryKey: STATUS_KEY })
      }
    }
    const onOnline = () => connect()
    window.addEventListener('visibilitychange', onVisible)
    window.addEventListener('online', onOnline)
    connect()

    return () => {
      stopped = true
      if (deadline) clearTimeout(deadline)
      source?.close()
      window.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('online', onOnline)
    }
  }, [queryClient, preferences])
}
