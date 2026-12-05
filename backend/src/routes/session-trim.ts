import { Hono } from 'hono'
import type { Database } from 'bun:sqlite'
import { z } from 'zod'
import { trimSessionMessagesBefore } from '../services/opencode-db'
import { opencodeServerManager } from '../services/opencode-single-server'
import { logger } from '../utils/logger'

const TrimSchema = z.object({
  messageID: z.string().min(1),
  directory: z.string().optional(),
})

/** 오래된 히스토리를 잘라 같은 세션 ID로 계속 대화할 수 있게 한다. */
export function createSessionTrimRoutes(_db: Database) {
  const app = new Hono()

  app.post('/:sessionId', async (c) => {
    const sessionId = c.req.param('sessionId')
    const parsed = TrimSchema.safeParse(await c.req.json().catch(() => undefined))
    if (!parsed.success) return c.json({ error: 'messageID is required' }, 400)
    try {
      const result = await trimSessionMessagesBefore(sessionId, parsed.data.messageID)
      if (!result) return c.json({ error: 'opencode DB not found' }, 500)
      const directory = parsed.data.directory
      let instanceReloaded = false
      if (directory && result.messagesRemoved > 0) {
        try {
          instanceReloaded = await opencodeServerManager.reloadAndVerify(directory)
        } catch (e) {
          logger.warn('Session trim instance reload failed:', e instanceof Error ? e.message : e)
        }
      }
      return c.json({ trimmed: true, ...result, instanceReloaded })
    } catch (e) {
      logger.error('Session trim failed:', e instanceof Error ? e.message : e)
      return c.json({ error: (e as Error)?.message ?? 'trim failed' }, 500)
    }
  })

  return app
}
