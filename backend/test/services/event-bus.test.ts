import { describe, expect, it } from 'vitest'
import { WebuiEventBus } from '../../src/services/event-bus'

describe('WebuiEventBus', () => {
  it('상태가 한 번 바뀌면 이벤트가 한 번만 나간다', () => {
    const bus = new WebuiEventBus()
    const seen: unknown[] = []
    const off = bus.on((event) => seen.push(event))
    bus.emit('session.status', { sessionId: 's1', status: 'idle' })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ name: 'session.status', payload: { sessionId: 's1' } })
    off()
  })

  it('구독을 해제하면 리스너가 0개가 된다', () => {
    const bus = new WebuiEventBus()
    const off = bus.on(() => {})
    expect(bus.listenerCount()).toBe(1)
    off()
    expect(bus.listenerCount()).toBe(0)
  })

  it('이벤트 id는 증가한다', () => {
    const bus = new WebuiEventBus()
    const ids: number[] = []
    bus.on((event) => ids.push(event.id))
    bus.emit('opencode.health', { state: 'up' })
    bus.emit('opencode.health', { state: 'down' })
    expect(ids).toEqual([1, 2])
  })
})
