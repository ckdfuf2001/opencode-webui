import { afterEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { webuiEventBus } from '../../src/services/event-bus'
import { createEventsRoutes } from '../../src/routes/events'

const db = {
  prepare: (sql: string) => ({
    all: () => (sql.includes('session_status') ? [{ session_id: 's1', directory: 'd', repo_id: null, status: 'busy', pending_permissions: 2, is_cancelled: 0, updated_at: 1 }] : []),
  }),
} as never

describe('GET /api/events', () => {
  afterEach(() => {
    webuiEventBus.emit('opencode.health', { state: 'up' })
  })

  it('연결 즉시 snapshot을 보내고 닫으면 리스너가 0개가 된다', async () => {
    const app = new Hono()
    app.route('/events', createEventsRoutes(db, { getHealth: async () => 'up' }))
    const before = webuiEventBus.listenerCount()
    const res = await app.request('/events')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    expect(res.headers.get('x-accel-buffering')).toBe('no')
    await new Promise((r) => setTimeout(r, 20))
    expect(webuiEventBus.listenerCount()).toBe(before + 1)
    const reader = res.body!.getReader()
    let first = ''
    for (let i = 0; i < 5 && !first.includes('event: snapshot'); i++) {
      first += new TextDecoder().decode((await reader.read()).value ?? new Uint8Array())
    }
    expect(first).toContain('retry: 2000')
    expect(first).toContain('event: snapshot')
    expect(first).toContain('"pendingPermissions":2')
    await reader.cancel()
    await new Promise((r) => setTimeout(r, 20))
    expect(webuiEventBus.listenerCount()).toBe(before)
  })
})
