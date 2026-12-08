import { describe, expect, it, vi, beforeEach } from 'vitest'
import type { Database } from 'bun:sqlite'

const mocks = vi.hoisted(() => ({
  upsert: vi.fn(),
  idle: vi.fn(),
  row: vi.fn(() => ({ status: 'idle' })),
  arm: vi.fn(),
  clear: vi.fn(),
  emit: vi.fn(),
}))

vi.mock('../../src/db/session-status-queries', () => ({
  upsertSessionStatus: mocks.upsert,
  markSessionStatusIdle: mocks.idle,
  getSessionStatusRow: mocks.row,
}))
vi.mock('../../src/services/bash-watchdog', () => ({
  armBashWatchdog: mocks.arm,
  clearBashWatchdog: mocks.clear,
}))
vi.mock('../../src/services/event-bus', () => ({
  emitWebuiEvent: mocks.emit,
}))
vi.mock('../../src/services/permission-auto-approver', () => ({
  subscribeOpencodeEvents: vi.fn(() => ({ stop: vi.fn() })),
  resolveWatchDirectories: vi.fn(() => []),
  refreshWatchedDirectories: vi.fn(),
}))
vi.mock('../../src/services/opencode-single-server', () => ({
  opencodeServerManager: { checkHealth: vi.fn(async () => true) },
  flushPendingInstanceReloads: vi.fn(async () => {}),
}))
vi.mock('../../src/services/chat-queue', () => ({ flushReadyQueues: vi.fn() }))
vi.mock('../../src/services/fts-indexer', () => ({ indexSessionMessages: vi.fn(async () => {}) }))
vi.mock('../../src/services/session-message-db', () => ({ countSessionMessages: vi.fn(async () => 1) }))
vi.mock('../../src/db/command-run-queries', () => ({ listCommandRunsBySession: vi.fn(() => []) }))
vi.mock('../../src/services/command-runs', () => ({ resolveRepoId: vi.fn(() => null) }))

import { handleSessionEvent } from '../../src/services/session-events'
import { clearRetry, listRetries } from '../../src/lib/retry-store'

const db = {} as Database
const deps = { now: () => 1000 }

function payload(type: string, properties: Record<string, unknown>) {
  return { type, properties }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.row.mockReturnValue({ status: 'idle' })
  clearRetry('s1')
})

describe('session-events 핸들러', () => {
  it('session.status busy는 DB를 busy로 갱신하고 이벤트를 발행한다', () => {
    handleSessionEvent(db, 'session.status', payload('session.status', { sessionID: 's1', status: { type: 'busy' } }), '/repo', deps)
    expect(mocks.upsert).toHaveBeenCalledWith(db, expect.objectContaining({ sessionId: 's1', status: 'busy' }))
    expect(mocks.emit).toHaveBeenCalledWith('session.status', { sessionId: 's1', status: 'busy' })
  })

  it('session.status idle은 이전 busy였으면 turn-end를 발행하고 idle로 정리한다', () => {
    mocks.row.mockReturnValue({ status: 'busy' })
    handleSessionEvent(db, 'session.status', payload('session.status', { sessionID: 's1', status: { type: 'idle' } }), '/repo', deps)
    expect(mocks.idle).toHaveBeenCalledWith(db, 's1', 1000)
    expect(mocks.emit).toHaveBeenCalledWith('session.turn-end', { sessionId: 's1', result: 'completed' })
  })

  it('busy가 아니었던 idle은 turn-end를 발행하지 않는다', () => {
    handleSessionEvent(db, 'session.idle', payload('session.idle', { sessionID: 's1' }), '/repo', deps)
    expect(mocks.emit).not.toHaveBeenCalledWith('session.turn-end', expect.anything())
  })

  it('bash part running은 watchdog을 무장하고 완료는 해제 + tool.ended를 발행한다', () => {
    const base = {
      id: 'p1', messageID: 'm1', type: 'tool', tool: 'bash',
      state: { status: 'running', input: { command: 'sleep 5', timeout: 1000 }, time: { start: 100 } },
    }
    handleSessionEvent(db, 'message.part.updated', payload('message.part.updated', { sessionID: 's1', part: base }), '/repo', deps)
    expect(mocks.arm).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', partId: 'p1' }))
    const done = { ...base, state: { ...base.state, status: 'completed' } }
    handleSessionEvent(db, 'message.part.updated', payload('message.part.updated', { sessionID: 's1', part: done }), '/repo', deps)
    expect(mocks.clear).toHaveBeenCalledWith('s1', 'p1')
    expect(mocks.emit).toHaveBeenCalledWith('tool.ended', { sessionId: 's1', partId: 'p1', tool: 'bash', status: 'completed' })
  })

  it('session.status retry는 보관하고 이벤트로 발행한다', () => {
    handleSessionEvent(db, 'session.status', payload('session.status', {
      sessionID: 's1',
      status: { type: 'retry', attempt: 2, message: 'Free usage exceeded', next: 1234 },
    }), '/repo', deps)
    const retry = { sessionId: 's1', attempt: 2, message: 'Free usage exceeded', next: 1234 }
    expect(mocks.emit).toHaveBeenCalledWith('session.retry', retry)
    expect(listRetries()).toEqual([retry])
  })

  it('v2 retry part도 배너용 retry로 저장한다', () => {
    handleSessionEvent(db, 'message.part.updated', payload('message.part.updated', {
      sessionID: 's1',
      part: {
        id: 'prt_retry', messageID: 'm1', type: 'retry', attempt: 3,
        error: { name: 'APIError', data: { message: 'Free usage exceeded, add credits https://opencode.ai/zen', responseHeaders: { 'retry-after': '3600' } } },
        time: { created: 1000 },
      },
    }), '/repo', deps)
    expect(listRetries()).toEqual([{
      sessionId: 's1', attempt: 3,
      message: 'Free usage exceeded, add credits https://opencode.ai/zen',
      next: 1000 + 3_600_000,
    }])
  })

  it('idle이 오면 retry를 비운다', () => {
    handleSessionEvent(db, 'session.status', payload('session.status', {
      sessionID: 's1', status: { type: 'retry', attempt: 1, message: 'Rate limit', next: 1234 },
    }), '/repo', deps)
    handleSessionEvent(db, 'session.idle', payload('session.idle', { sessionID: 's1' }), '/repo', deps)
    expect(listRetries()).toEqual([])
  })

  it('permission/question 도착도 WebUI 이벤트로 발행한다 (v1 permission.updated 포함)', () => {
    handleSessionEvent(db, 'permission.asked', payload('permission.asked', { sessionID: 's1', id: 'per_1' }), '/repo', deps)
    handleSessionEvent(db, 'permission.updated', payload('permission.updated', { sessionID: 's1', id: 'per_2' }), '/repo', deps)
    handleSessionEvent(db, 'question.v2.asked', payload('question.v2.asked', { sessionID: 's1' }), '/repo', deps)
    expect(mocks.emit).toHaveBeenCalledWith('permission.asked', { sessionId: 's1', id: 'per_1' })
    expect(mocks.emit).toHaveBeenCalledWith('permission.asked', { sessionId: 's1', id: 'per_2' })
    expect(mocks.emit).toHaveBeenCalledWith('question.asked', { sessionId: 's1' })
  })

  it('doc-reader 툴 running도 워치독에 무장한다', () => {
    handleSessionEvent(db, 'message.part.updated', payload('message.part.updated', {
      sessionID: 's1',
      part: {
        id: 'p9', messageID: 'm9', type: 'tool', tool: 'doc-reader_office_status',
        state: { status: 'running', input: {}, time: { start: 100 } },
      },
    }), '/repo', deps)
    expect(mocks.arm).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1', partId: 'p9', tool: 'doc-reader_office_status' }))
  })

  it('message.updated assistant 완료는 messages.changed를 발행한다', async () => {
    handleSessionEvent(db, 'message.updated', payload('message.updated', { sessionID: 's1', info: { role: 'assistant', time: { completed: 999 } } }), '/repo', deps)
    await Promise.resolve()
    expect(mocks.emit).toHaveBeenCalledWith('messages.changed', { sessionId: 's1' })
  })
})
