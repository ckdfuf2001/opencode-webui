import { Hono } from 'hono'
import { z } from 'zod'
import { convertToPdf, extractDocumentText, editDocument, extractAttachment, officeOp, listOfficeOps } from '../services/doc-converter'
import { lockInfo, markAiBlocked } from '../services/collab-rooms'
import { OOXML_OP_SPECS, runOoxmlOp } from '../services/ooxml-ops'

const EDIT_OPERATIONS_SCHEMA = z.object({
  path: z.string().min(1),
  operations: z
    .array(
      z.object({
        op: z.enum(['replace', 'insert_after', 'insert_before', 'append', 'prepend', 'delete']),
        find: z.string().optional(),
        replace: z.string().optional(),
        text: z.string().optional(),
        occurrence: z.number().int().positive().optional(),
      })
    )
    .min(1),
})

const OFFICE_OP_SCHEMA = z.object({
  path: z.string().min(1),
  op: z.string().min(1).max(128),
  params: z.record(z.string(), z.unknown()).optional(),
  force: z.boolean().optional(),
})

const READ_ONLY_OFFICE_OP = /(^|_)(get|list|info|outline|values)(_|$)/

export function createPreviewRoutes() {
  const app = new Hono()

  app.post('/edit', async (c) => {
    let parsed: z.infer<typeof EDIT_OPERATIONS_SCHEMA>
    try {
      parsed = EDIT_OPERATIONS_SCHEMA.parse(await c.req.json())
    } catch (error: any) {
      return c.json({ error: 'Invalid request body', details: error?.issues || [] }, 400)
    }
    try {
      // 공동편집 중 AI 직접 편집은 금지 — owner 저장을 덮어쓴다.
      const lock = await lockInfo(parsed.path)
      if (lock.active) {
        // 차단 사실을 room에 기록한다 (참가자 화면의 AI-blocked 칩용).
        if (lock.roomId) markAiBlocked(lock.roomId)
        return c.json(
          { error: '사용자가 공동편집 중입니다. 편집을 마친 뒤 다시 요청하세요', roomId: lock.roomId },
          409,
        )
      }
      const result = await editDocument(parsed.path, parsed.operations)
      return c.json(result)
    } catch (error: any) {
      return c.json({ error: error.message || 'Edit failed' }, error.statusCode || 500)
    }
  })

  app.get('/office/ops', async (c) => {
    try {
      const ops = await listOfficeOps()
      const names = new Set(ops.map((op) => op.name))
      return c.json({ ops: [...OOXML_OP_SPECS.filter((op) => !names.has(op.name)), ...ops] })
    } catch (error: any) {
      return c.json({ error: error.message || 'Failed to list office ops' }, error.statusCode || 500)
    }
  })

  app.post('/office', async (c) => {
    let parsed: z.infer<typeof OFFICE_OP_SCHEMA>
    try {
      parsed = OFFICE_OP_SCHEMA.parse(await c.req.json())
    } catch (error: any) {
      return c.json({ error: 'Invalid request body', details: error?.issues || [] }, 400)
    }
    try {
      const readOnly = READ_ONLY_OFFICE_OP.test(parsed.op)
      if (!readOnly && !parsed.force) {
        const lock = await lockInfo(parsed.path)
        if (lock.active) {
          if (lock.roomId) markAiBlocked(lock.roomId)
          return c.json(
            { error: '사용자가 공동편집 중입니다. 편집을 마친 뒤 다시 요청하세요', roomId: lock.roomId },
            409,
          )
        }
      }
      const ooxmlResult = await runOoxmlOp(parsed.path, parsed.op, parsed.params ?? {})
      if (ooxmlResult !== undefined) return c.json(ooxmlResult)
      return c.json(await officeOp(parsed.path, parsed.op, parsed.params ?? {}))
    } catch (error: any) {
      return c.json({ error: error.message || 'Office operation failed' }, error.statusCode || 500)
    }
  })

  app.post('/extract', async (c) => {
    let userPath: string
    let refresh = false
    try {
      const body = await c.req.json()
      userPath = body.path || ''
      refresh = body.refresh === true
    } catch {
      return c.json({ error: 'Invalid request body' }, 400)
    }
    if (!userPath) {
      return c.json({ error: 'Missing path' }, 400)
    }
    try {
      const result = await extractDocumentText(userPath, refresh)
      return c.json(result)
    } catch (error: any) {
      return c.json({ error: error.message || 'Extraction failed' }, error.statusCode || 500)
    }
  })

  app.get('/attachment', async (c) => {
    const userPath = c.req.query('path') || ''
    const index = Number(c.req.query('index') ?? '')
    if (!userPath || !Number.isInteger(index) || index < 0) {
      return c.json({ error: 'Invalid request' }, 400)
    }
    try {
      const { data, fileName, mimeType } = await extractAttachment(userPath, index)
      return new Response(data, {
        headers: {
          'Content-Type': mimeType,
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`,
          'Content-Length': String(data.length),
        },
      })
    } catch (error: any) {
      return c.json({ error: error.message || 'Attachment extraction failed' }, error.statusCode || 500)
    }
  })

  app.get('/pdf', async (c) => {
    const userPath = c.req.query('path') || ''
    if (!userPath) {
      return c.json({ error: 'Missing path' }, 400)
    }

    try {
      const refresh = c.req.query('refresh') === '1'
      const pdf = await convertToPdf(userPath, refresh)
      return new Response(pdf, {
        headers: {
          'Content-Type': 'application/pdf',
          'Cache-Control': 'no-store',
        },
      })
    } catch (error: any) {
      return c.json({ error: error.message || 'Conversion failed' }, error.statusCode || 500)
    }
  })

  return app
}