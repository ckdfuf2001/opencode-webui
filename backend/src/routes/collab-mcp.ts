import { Hono } from 'hono'
import { handleMcpPayload } from '../services/collab-mcp'

export function createCollabMcpRoutes() {
  const app = new Hono()

  app.get('/', (c) => {
    if ((c.req.header('accept') ?? '').includes('text/event-stream')) return c.body(null, 405)
    return c.json({ ok: true, name: 'opencode-webui-collab', transport: 'streamable-http', post: true })
  })

  app.post('/', async (c) => {
    let payload: unknown
    try {
      payload = await c.req.json()
    } catch {
      return c.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    }
    const response = await handleMcpPayload(payload)
    if (response === null) return c.body(null, 202)
    return c.json(response)
  })

  app.delete('/', (c) => c.body(null, 200))

  return app
}
