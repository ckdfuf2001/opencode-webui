import { describe, expect, it, vi } from 'vitest'

const {
  listSessionMessages,
  listSessionMessageTurn,
  messagesByTurns,
} = vi.hoisted(() => ({
  listSessionMessages: vi.fn(async (_sid: string, _limit: number, _offset: number, _order: string, _role?: string) => ({
    total: 2,
    items: [{ id: 'u1', role: 'user', created: 1, preview: 'hello' }],
  })),
  listSessionMessageTurn: vi.fn(async (_sid: string, _userId: string, mode: 'last' | 'full') => ({
    found: true,
    mode,
    text: mode === 'last' ? 'final answer' : undefined,
    messages: mode === 'full' ? [{ info: { id: 'u1' }, parts: [] }] : [],
  })),
  messagesByTurns: vi.fn(async (_sid: string, userIds: string[]) => ({
    tooMany: userIds.length > 200,
    messages: userIds.map((id) => ({ info: { id }, parts: [] })),
  })),
}))

vi.mock('../../src/services/session-message-db', () => ({
  countSessionMessages: vi.fn(async () => 2),
  listSessionMessages,
  listSessionMessageTurn,
  messagesByIds: vi.fn(async () => []),
  messagesByTurns,
  recentSessionMessages: vi.fn(async () => ({ total: 0, messages: [] })),
  windowSessionMessages: vi.fn(async () => ({ total: 0, found: false, messages: [], hasMore: false })),
  rankSessionMessage: vi.fn(async () => ({ total: 0, found: false, older: 0 })),
}))

vi.mock('../../src/utils/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() },
}))

import { createSessionMessageRoutes } from '../../src/routes/session-messages'

const app = createSessionMessageRoutes()

describe('S1 session message turn routes (red)', () => {
  it('list?role=user passes role to service and returns user total', async () => {
    const res = await app.request('/s1/list?role=user&limit=100&order=asc')
    expect(res.status).toBe(200)
    expect(listSessionMessages).toHaveBeenCalledWith('s1', 100, 0, 'asc', 'user')
    expect(await res.json()).toMatchObject({ total: 2 })
  })

  it('turn?mode=last returns final assistant text', async () => {
    const res = await app.request('/s1/turn?user=u1&mode=last')
    expect(res.status).toBe(200)
    expect(listSessionMessageTurn).toHaveBeenCalledWith('s1', 'u1', 'last')
    expect(await res.json()).toMatchObject({ text: 'final answer' })
  })

  it('turn?mode=full returns whole turn messages', async () => {
    const res = await app.request('/s1/turn?user=u1&mode=full')
    expect(res.status).toBe(200)
    expect(listSessionMessageTurn).toHaveBeenCalledWith('s1', 'u1', 'full')
  })

  it('by-turns rejects more than 200 turns', async () => {
    const userIds = Array.from({ length: 201 }, (_, i) => `u${i}`)
    const res = await app.request('/by-turns', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 's1', userIds }),
    })
    expect(res.status).toBe(400)
    expect((await res.json() as { error: string }).error).toContain('선택이 너무 많습니다')
  })
})
