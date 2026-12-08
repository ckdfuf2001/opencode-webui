import { describe, expect, it, vi } from 'vitest'
import { applyServerEvent, retryKey } from '../src/hooks/useServerEvents'

function fakeClient(initial: Record<string, unknown> = {}) {
  const data = new Map<string, unknown>(Object.entries(initial))
  const invalidated: unknown[][] = []
  return {
    data,
    invalidated,
    setQueryData: (key: unknown, updater: unknown) => {
      const k = JSON.stringify(key)
      const prev = data.get(k)
      const next = typeof updater === 'function' ? (updater as (p: unknown) => unknown)(prev) : updater
      data.set(k, next)
      return next
    },
    invalidateQueries: (opts: unknown) => { invalidated.push([opts]) },
  }
}

const key = ['session-status-db']

describe('server event apply', () => {
  it('session.status busy는 배지 캐시를 갱신한다', () => {
    const qc = fakeClient()
    applyServerEvent(qc as never, 'session.status', { sessionId: 's1', status: 'busy' })
    expect(qc.data.get(JSON.stringify(key))).toEqual([expect.objectContaining({ sessionId: 's1', status: 'busy' })])
  })

  it('session.status idle은 기존 행을 idle로 바꾼다', () => {
    const qc = fakeClient({ [JSON.stringify(key)]: [{ sessionId: 's1', status: 'busy', pendingPermissions: 2 }] })
    applyServerEvent(qc as never, 'session.status', { sessionId: 's1', status: 'idle' })
    expect(qc.data.get(JSON.stringify(key))).toEqual([expect.objectContaining({ sessionId: 's1', status: 'idle', pendingPermissions: 0 })])
  })

  it('session.turn-end와 tool.ended는 해당 세션 메시지를 무효화한다', () => {
    for (const name of ['session.turn-end', 'tool.ended'] as const) {
      const qc = fakeClient()
      applyServerEvent(qc as never, name, { sessionId: 's1' })
      const opts = qc.invalidated[0]?.[0] as { predicate?: (q: { queryKey: unknown[] }) => boolean }
      expect(opts.predicate?.({ queryKey: ['opencode', 'messages', 'url', 's1', '/repo', 60] })).toBe(true)
      expect(opts.predicate?.({ queryKey: ['opencode', 'messages', 'url', 's2', '/repo', 60] })).toBe(false)
    }
  })

  it('session.retry는 캐시에 저장하고 idle이 지운다', () => {
    const qc = fakeClient()
    applyServerEvent(qc as never, 'session.retry', { sessionId: 's1', attempt: 2, message: 'Free usage exceeded', next: 1234 })
    expect(qc.data.get(JSON.stringify(retryKey('s1')))).toMatchObject({ attempt: 2, message: 'Free usage exceeded' })
    applyServerEvent(qc as never, 'session.status', { sessionId: 's1', status: 'idle' })
    expect(qc.data.get(JSON.stringify(retryKey('s1')))).toBeNull()
  })

  it('file.changed는 파일 쿼리를 무효화한다', () => {
    const qc = fakeClient()
    applyServerEvent(qc as never, 'file.changed' as never, { path: '/x/y.docx' })
    const opts = qc.invalidated[0]?.[0] as { predicate?: (q: { queryKey: unknown[] }) => boolean }
    expect(opts.predicate?.({ queryKey: ['file', 'a'] })).toBe(true)
    expect(opts.predicate?.({ queryKey: ['files'] })).toBe(true)
    expect(opts.predicate?.({ queryKey: ['opencode', 'messages'] })).toBe(false)
  })

  it('snapshot은 상태 목록 전체를 교체한다', () => {
    const qc = fakeClient()
    applyServerEvent(qc as never, 'snapshot', { sessions: [{ sessionId: 's1', status: 'busy' }] })
    expect(qc.data.get(JSON.stringify(key))).toEqual([{ sessionId: 's1', status: 'busy' }])
  })
})
