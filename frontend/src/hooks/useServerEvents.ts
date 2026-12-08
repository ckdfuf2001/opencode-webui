import { useEffect } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { API_BASE_URL } from '@/config'
import type { SessionStatusEntry } from '@/api/session-status'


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
        // 소리·OS 푸시는 탭 아이콘 색 전이(useFaviconStatus)가 담당한다.
        // 카드 목록은 /permission 폴링이 채우므로, 이벤트가 오면 즉시 재조회하게 알린다.
        if (name === 'permission.asked') {
          void queryClient.invalidateQueries({ queryKey: STATUS_KEY })
          window.dispatchEvent(new CustomEvent('webui:permission-asked', { detail: data }))
        } else if (name === 'question.asked') {
          void queryClient.invalidateQueries({ queryKey: STATUS_KEY })
          window.dispatchEvent(new CustomEvent('webui:question-asked', { detail: data }))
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
  }, [queryClient])
}
