import { Hono } from 'hono'
import type { Database } from 'bun:sqlite'
import { webuiEventBus, type WebuiEvent } from '../services/event-bus'
import { listSessionStatus } from '../db/session-status-queries'
import { opencodeServerManager } from '../services/opencode-single-server'
import { listRetries } from '../lib/retry-store'

type PingSink = () => void
const pingSinks = new Set<PingSink>()
let pingTimer: ReturnType<typeof setInterval> | null = null

function ensurePingTimer(): void {
  if (pingTimer) return
  pingTimer = setInterval(() => {
    for (const sink of pingSinks) {
      try { sink() } catch {}
    }
  }, 20_000)
  if (typeof pingTimer === 'object' && 'unref' in pingTimer) {
    ;(pingTimer as { unref: () => void }).unref()
  }
}

function frame(event: string, data: unknown, id?: number): Uint8Array {
  const encoder = new TextEncoder()
  const lines = [`event: ${event}`]
  if (id != null) lines.push(`id: ${id}`)
  lines.push(`data: ${JSON.stringify(data)}`)
  return encoder.encode(`${lines.join('\n')}\n\n`)
}

export interface EventsRouteOptions {
  getHealth?: () => Promise<'up' | 'down' | 'restarting'>
}

export function createEventsRoutes(db: Database, opts: EventsRouteOptions = {}) {
  const app = new Hono()

  const buildSnapshot = async () => {
    const sessions = listSessionStatus(db)
    const health = opts.getHealth
      ? await opts.getHealth()
      : (await opencodeServerManager.checkHealth()) ? 'up' as const : 'down' as const
    return {
      sessions,
      pendingPermissions: sessions.reduce((sum, s) => sum + (s.pendingPermissions ?? 0), 0),
      retries: listRetries(),
      health,
    }
  }

  app.get('/', async (c) => {
    const encoder = new TextEncoder()
    let off: (() => void) | null = null
    const ping: PingSink = () => {
      try { controller.enqueue(encoder.encode(': ping\n\n')) } catch {}
    }
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        controller = ctrl
        ctrl.enqueue(encoder.encode('retry: 2000\n\n'))
        ctrl.enqueue(frame('snapshot', await buildSnapshot()))
        off = webuiEventBus.on((event: WebuiEvent) => {
          try { ctrl.enqueue(frame(event.name, event.payload, event.id)) } catch {}
        })
        pingSinks.add(ping)
        ensurePingTimer()
      },
      cancel() {
        off?.()
        off = null
        pingSinks.delete(ping)
      },
    })
    c.req.raw.signal.addEventListener('abort', () => {
      off?.()
      off = null
      pingSinks.delete(ping)
    })
    return c.newResponse(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    })
  })

  return app
}

export function eventStreamStats() {
  return { listeners: webuiEventBus.listenerCount(), connections: pingSinks.size }
}
