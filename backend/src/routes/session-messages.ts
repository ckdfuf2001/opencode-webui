import { Hono } from 'hono'
import {
  countSessionMessages,
  listSessionMessages,
  rankSessionMessage,
  recentSessionMessages,
  windowSessionMessages,
  messagesByIds,
  listSessionMessageTurn,
  messagesByTurns,
} from '../services/session-message-db'
import { logger } from '../utils/logger'

// 세션 메시지 조회는 전부 opencode SQLite 직접 접근이다.
// opencode HTTP API(GET /session/:id/message)는 페이지네이션을 지원하지 않아
// 호출 한 번에 세션 전체(GB 가능)를 직렬화·전송·파싱하므로 — 전체 메시지
// 로드가 절대 발생하지 않게 이 파일에서 opencode HTTP 목록 조회를 쓰지 않는다.

function dbUnavailable(c: { json: (o: object, s?: number) => Response }) {
  return c.json({ error: 'OpenCode database unavailable' }, 503)
}

export function createSessionMessageRoutes() {
  const app = new Hono()

  // GET /api/session-messages/:sessionId/count
  // 개수 전용 — 메시지 본문을 일절 읽지 않는다 (상단 표기용). 가볍게 폴링 가능.
  app.get('/:sessionId/count', async (c) => {
    try {
      const sessionId = c.req.param('sessionId')
      const total = await countSessionMessages(sessionId)
      if (total == null) return dbUnavailable(c)
      return c.json({ total })
    } catch (error: unknown) {
      logger.error('Failed to count session messages:', error)
      return c.json({ error: error instanceof Error ? error.message : 'Failed to count messages' }, 500)
    }
  })

  // GET /api/session-messages/:sessionId/list?limit=&offset=&order=
  // 검색 메뉴 진입 시 소량 리스트 — id/role/시간/미리보기만 (parts 없음).
  // order=asc면 오래된 것부터 (다이얼로그 시간순 브라우징용), 기본 desc.
  app.get('/:sessionId/list', async (c) => {
    try {
      const sessionId = c.req.param('sessionId')
      const limitRaw = c.req.query('limit')
      const offsetRaw = c.req.query('offset')
      const limit = limitRaw ? parseInt(limitRaw, 10) || 20 : 20
      const offset = offsetRaw ? Math.max(0, parseInt(offsetRaw, 10) || 0) : 0
      const order = c.req.query('order') === 'asc' ? 'asc' : 'desc'
      const role = c.req.query('role') === 'user' ? 'user' : undefined
      const result = await listSessionMessages(sessionId, limit, offset, order, role)
      if (!result) return dbUnavailable(c)
      return c.json(result)
    } catch (error: unknown) {
      logger.error('Failed to list session messages:', error)
      return c.json({ error: error instanceof Error ? error.message : 'Failed to list messages' }, 500)
    }
  })

  // S1: 한 턴만 그때 읽는다. user 메시지 id로 경계를 잡고 mode=last|full.
  app.get('/:sessionId/turn', async (c) => {
    try {
      const sessionId = c.req.param('sessionId')
      const userId = c.req.query('user') || ''
      const mode = c.req.query('mode') === 'full' ? 'full' : 'last'
      if (!userId) return c.json({ error: 'user query parameter is required' }, 400)
      const result = await listSessionMessageTurn(sessionId, userId, mode)
      if (!result) return dbUnavailable(c)
      if (!result.found) return c.json({ error: 'Turn not found' }, 404)
      return c.json(result)
    } catch (error: unknown) {
      logger.error('Failed to load turn:', error)
      return c.json({ error: error instanceof Error ? error.message : 'Failed to load turn' }, 500)
    }
  })

  // S1: 여러 턴을 메시지 id로 풀어 출력용 전체 메시지를 한 번에 돌려준다.
  app.post('/by-turns', async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { sessionId?: unknown; userIds?: unknown }
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      const userIds = Array.isArray(body.userIds)
        ? body.userIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
        : []
      if (!sessionId) return c.json({ error: 'sessionId is required' }, 400)
      if (userIds.length > 200) return c.json({ error: '선택이 너무 많습니다 (최대 200턴)' }, 400)
      const result = await messagesByTurns(sessionId, userIds)
      if (!result) return dbUnavailable(c)
      if (result.tooMany) return c.json({ error: '선택이 너무 많습니다 (최대 200턴)' }, 400)
      return c.json({ messages: result.messages })
    } catch (error: unknown) {
      logger.error('Failed to load messages by turns:', error)
      return c.json({ error: error instanceof Error ? error.message : 'Failed to load messages' }, 500)
    }
  })

  // GET /api/session-messages/:sessionId/recent?limit=
  // 폴링용 최근 N개 전체 메시지 (parts 포함, 큰 part는 head만). 시간 오름차순.
  app.get('/:sessionId/recent', async (c) => {
    try {
      const sessionId = c.req.param('sessionId')
      const limitRaw = c.req.query('limit')
      const limit = limitRaw ? parseInt(limitRaw, 10) || 60 : 60
      const result = await recentSessionMessages(sessionId, limit)
      if (!result) return dbUnavailable(c)
      return c.json(result)
    } catch (error: unknown) {
      logger.error('Failed to load recent session messages:', error)
      return c.json({ error: error instanceof Error ? error.message : 'Failed to load recent messages' }, 500)
    }
  })

  // POST /api/session-messages/by-ids { ids: string[] } — 선택 출력용 ID 지정 조회.
  // 요청 순서대로 반환한다 (여러 세션 혼합 가능, 최대 200개).
  app.post('/by-ids', async (c) => {
    try {
      const body = (await c.req.json().catch(() => ({}))) as { ids?: unknown }
      const ids = Array.isArray(body.ids) ? body.ids.filter((v): v is string => typeof v === 'string' && v.length > 0).slice(0, 200) : []
      const messages = await messagesByIds(ids)
      if (!messages) return dbUnavailable(c)
      return c.json({ messages })
    } catch (error: unknown) {
      logger.error('Failed to load messages by ids:', error)
      return c.json({ error: error instanceof Error ? error.message : 'Failed to load messages' }, 500)
    }
  })

  // GET /api/session-messages/:sessionId/rank?messageId=
  // 윈도우 상단 메시지보다 오래된 개수 — 점프 병합 뒤 캐시 틈이 생기면
  // total-len 공식이 어긋나므로 상단 기준으로 직접 센다 (COUNT 1회).
  app.get('/:sessionId/rank', async (c) => {
    try {
      const sessionId = c.req.param('sessionId')
      const messageId = c.req.query('messageId') || ''
      if (!messageId) return c.json({ error: 'messageId query parameter is required' }, 400)
      const result = await rankSessionMessage(sessionId, messageId)
      if (!result) return dbUnavailable(c)
      if (!result.found) return c.json({ error: 'Message not found' }, 404)
      return c.json({ total: result.total, older: result.older })
    } catch (error: unknown) {
      logger.error('Failed to rank session message:', error)
      return c.json({ error: error instanceof Error ? error.message : 'Failed to rank message' }, 500)
    }
  })
  // GET /api/session-messages/:sessionId/window?around=&limit= / ?before=&limit=
  // 점프용 윈도우 — around면 전후 limit개, before면 앵커 이전 limit개만 (parts 포함, cap 적용).
  // before는 load-more(오래된 쪽 확장)용. 응답에 total/hasMore가 같이 오므로
  // 헤더의 count 폴링 없이 더보기 버튼의 잔여 계산이 된다.
  app.get('/:sessionId/window', async (c) => {
    try {
      const sessionId = c.req.param('sessionId')
      const around = c.req.query('around') || ''
      const before = c.req.query('before') || ''
      const anchor = around || before
      if (!anchor) return c.json({ error: 'around or before query parameter is required' }, 400)
      const limitRaw = c.req.query('limit')
      const limit = limitRaw ? parseInt(limitRaw, 10) || 30 : 30
      const result = await windowSessionMessages(sessionId, anchor, limit, before ? 'before' : 'around')
      if (!result) return dbUnavailable(c)
      if (!result.found) return c.json({ error: 'Message not found' }, 404)
      return c.json({ total: result.total, messages: result.messages, hasMore: result.hasMore })
    } catch (error: unknown) {
      logger.error('Failed to load session message window:', error)
      return c.json({ error: error instanceof Error ? error.message : 'Failed to load message window' }, 500)
    }
  })

  return app
}
