import { ENV } from '@opencode-webui/shared'

export interface McpToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface CollabMcpDeps {
  baseUrl?: string
  fetchImpl?: typeof fetch
}

interface JsonRpcRequest {
  jsonrpc?: unknown
  id?: unknown
  method?: unknown
  params?: unknown
}

interface JsonRpcSuccess {
  jsonrpc: '2.0'
  id: string | number | null
  result: unknown
}

interface JsonRpcFailure {
  jsonrpc: '2.0'
  id: string | number | null
  error: { code: number; message: string; data?: unknown }
}

export type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure

const objectSchema = (
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']

export const COLLAB_MCP_TOOLS: McpToolDef[] = [
  {
    name: 'collab_api',
    description:
      'Call any OpenCode WebUI collab REST endpoint. The path is relative to /api/collab ' +
      '(examples: "/session", "/save", "/lock", "/rooms", "/resolve", "/suggest-name", ' +
      '"/<room>/objects", "/embed"). Use this for endpoints without a dedicated tool.',
    inputSchema: objectSchema(
      {
        method: { type: 'string', enum: HTTP_METHODS, description: 'HTTP method (default GET).' },
        path: { type: 'string', description: 'Path relative to /api/collab, starting with "/".' },
        query: { type: 'object', additionalProperties: true, description: 'Query parameters.' },
        headers: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Extra headers. Only content-type, accept and x-collab-* are forwarded.',
        },
        body: { description: 'JSON body for POST/PUT/PATCH/DELETE.' },
        bodyBase64: { type: 'string', description: 'Raw body bytes as base64 (binary or multipart).' },
        contentType: { type: 'string', description: 'Content-Type for bodyBase64.' },
      },
      ['path'],
    ),
  },
  {
    name: 'collab_open',
    description: 'Create, join or resume a collaborative editing room for a workspace file. Returns roomId, role, epoch and lastHash.',
    inputSchema: objectSchema(
      {
        path: { type: 'string', description: 'Workspace-relative file path.' },
        knownHash: { type: 'string', description: 'Hash the caller already has, to detect external changes.' },
        resumeEpoch: { type: 'string', description: 'Epoch to resume an existing room.' },
        clientId: { type: 'number', description: 'Numeric client id (optional).' },
        strict: { type: 'boolean', description: 'Ask the server to reject a stale room.' },
        part: { type: 'string', description: 'Embedded part path for a child document room.' },
      },
      ['path'],
    ),
  },
  {
    name: 'collab_save',
    description: 'Owner-only snapshot write-back for an open room. Returns saved/newHash or a 409 conflict code.',
    inputSchema: objectSchema(
      {
        roomId: { type: 'string' },
        clientId: { type: 'number' },
        bytesB64: { type: 'string', description: 'New file bytes as base64.' },
        baseHash: { type: 'string', description: 'Last known hash for optimistic locking.' },
        epoch: { type: 'string', description: 'Room epoch (required for parent rooms).' },
        allowImageLoss: { type: 'boolean', description: 'Set x-collab-allow-image-loss=1.' },
      },
      ['roomId', 'clientId', 'bytesB64'],
    ),
  },
  {
    name: 'collab_lock_status',
    description: 'Whether a path has an active collaborative editing room (roomId, owner, epoch, lastHash, externalChanged).',
    inputSchema: objectSchema({ path: { type: 'string' } }, ['path']),
  },
  {
    name: 'collab_list_rooms',
    description: 'List the currently open collaborative editing rooms.',
    inputSchema: objectSchema({}),
  },
  {
    name: 'collab_suggest_name',
    description: 'Issue a server-side user name (user1, user2, ...) for collaborative editing.',
    inputSchema: objectSchema({}),
  },
  {
    name: 'doc_extract',
    description:
      'Extract readable content from a document via /api/preview/extract. Images return OCR text with word boxes; ' +
      '.msg returns body html plus the attachment list; Office/PDF return plain text.',
    inputSchema: objectSchema(
      {
        path: { type: 'string', description: 'Workspace-relative or absolute file path.' },
        refresh: { type: 'boolean', description: 'Bypass the conversion cache.' },
      },
      ['path'],
    ),
  },
  {
    name: 'doc_edit',
    description:
      'Apply text operations to a document via /api/preview/edit. operations: ' +
      'replace, insert_after, insert_before, append, prepend, delete. Blocked while a user is co-editing.',
    inputSchema: objectSchema(
      {
        path: { type: 'string' },
        operations: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['replace', 'insert_after', 'insert_before', 'append', 'prepend', 'delete'] },
              find: { type: 'string' },
              replace: { type: 'string' },
              text: { type: 'string' },
              occurrence: { type: 'number' },
            },
            required: ['op'],
            additionalProperties: true,
          },
        },
      },
      ['path', 'operations'],
    ),
  },
  {
    name: 'doc_pdf',
    description: 'Convert a supported document to PDF via /api/preview/pdf. The PDF comes back as base64.',
    inputSchema: objectSchema(
      {
        path: { type: 'string' },
        refresh: { type: 'boolean' },
      },
      ['path'],
    ),
  },
  {
    name: 'doc_attachment',
    description: 'Extract an embedded attachment by 0-based index via /api/preview/attachment. Returns base64 bytes.',
    inputSchema: objectSchema(
      {
        path: { type: 'string' },
        index: { type: 'number', description: '0-based attachment index.' },
      },
      ['path', 'index'],
    ),
  },
  {
    name: 'office_op',
    description:
      'Run a structural Office operation on .docx/.xlsx/.pptx via /api/preview/office. ' +
      'Call office_list_ops first to see the supported op names and parameters.',
    inputSchema: objectSchema(
      {
        path: { type: 'string' },
        op: { type: 'string', description: 'Op name, e.g. ppt_add_slide or xl_set_cell.' },
        params: { type: 'object', additionalProperties: true, description: 'Op-specific parameters.' },
        force: { type: 'boolean', description: 'Skip the live co-editing lock check.' },
      },
      ['path', 'op'],
    ),
  },
  {
    name: 'office_list_ops',
    description: 'List the supported structural Office operations with descriptions and read-only flags.',
    inputSchema: objectSchema({}),
  },
]

function baseUrlOf(deps: CollabMcpDeps): string {
  return (deps.baseUrl ?? `http://127.0.0.1:${ENV.SERVER.PORT}`).replace(/\/+$/, '')
}

function assertApiPath(raw: string): string {
  if (!raw.startsWith('/') || raw.startsWith('//')) {
    throw new Error('path must start with a single "/"')
  }
  if (raw.includes('..') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    throw new Error('path must be relative to the API base')
  }
  return raw
}

function appendQuery(url: URL, query: unknown): void {
  if (!query || typeof query !== 'object') return
  for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, String(item))
    } else {
      url.searchParams.set(key, String(value))
    }
  }
}

function safeHeaders(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const lower = key.toLowerCase()
    if (lower !== 'content-type' && lower !== 'accept' && !lower.startsWith('x-collab-')) continue
    out[key] = String(value)
  }
  return out
}

async function proxyToApi(
  apiBase: string,
  args: Record<string, unknown>,
  deps: CollabMcpDeps = {},
): Promise<unknown> {
  const method = typeof args.method === 'string' ? args.method.toUpperCase() : 'GET'
  if (!HTTP_METHODS.includes(method)) throw new Error(`Unsupported method: ${method}`)
  const rawPath = assertApiPath(String(args.path ?? ''))
  const url = new URL(`${baseUrlOf(deps)}${apiBase}${rawPath}`)
  if (url.pathname !== apiBase && !url.pathname.startsWith(`${apiBase}/`)) {
    throw new Error(`path escaped ${apiBase}`)
  }
  appendQuery(url, args.query)
  const headers = safeHeaders(args.headers)
  let body: string | Uint8Array | undefined
  if (args.bodyBase64 !== undefined) {
    if (args.body !== undefined) throw new Error('body and bodyBase64 are mutually exclusive')
    const raw = String(args.bodyBase64)
    if (!/^[A-Za-z0-9+/=\s]*$/.test(raw)) throw new Error('bodyBase64 is not valid base64')
    body = Buffer.from(raw, 'base64')
    if (args.contentType && !headers['content-type'] && !headers['Content-Type']) {
      headers['content-type'] = String(args.contentType)
    }
  } else if (args.body !== undefined && method !== 'GET') {
    body = JSON.stringify(args.body)
    if (!headers['content-type'] && !headers['Content-Type']) headers['content-type'] = 'application/json'
  }
  const fetchImpl = deps.fetchImpl ?? fetch
  const res = await fetchImpl(url.toString(), {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(600_000),
  })
  const contentType = res.headers.get('content-type') ?? ''
  const bytes = Buffer.from(await res.arrayBuffer())
  const text = bytes.toString('utf8')
  if (contentType.includes('application/json')) {
    let parsed: unknown = text
    try { parsed = JSON.parse(text) } catch { /* keep text */ }
    return { status: res.status, ok: res.ok, contentType, body: parsed }
  }
  if (contentType.startsWith('text/') || contentType.includes('xml') || contentType.includes('javascript')) {
    return { status: res.status, ok: res.ok, contentType, body: text }
  }
  return { status: res.status, ok: res.ok, contentType, bodyBase64: bytes.toString('base64') }
}

export async function proxyCollabApi(
  args: Record<string, unknown>,
  deps: CollabMcpDeps = {},
): Promise<unknown> {
  return proxyToApi('/api/collab', args, deps)
}

export async function proxyPreviewApi(
  args: Record<string, unknown>,
  deps: CollabMcpDeps = {},
): Promise<unknown> {
  return proxyToApi('/api/preview', args, deps)
}

export async function callCollabTool(
  name: string,
  args: Record<string, unknown>,
  deps: CollabMcpDeps = {},
): Promise<unknown> {
  if (name === 'collab_api') return proxyCollabApi(args, deps)
  if (name === 'collab_open') {
    const body: Record<string, unknown> = { path: args.path }
    for (const key of ['knownHash', 'resumeEpoch', 'clientId', 'strict', 'part']) {
      if (args[key] !== undefined) body[key] = args[key]
    }
    return proxyCollabApi({ method: 'POST', path: '/session', body }, deps)
  }
  if (name === 'collab_save') {
    const body: Record<string, unknown> = {
      roomId: args.roomId,
      clientId: args.clientId,
      bytesB64: args.bytesB64,
    }
    if (args.baseHash !== undefined) body.baseHash = args.baseHash
    if (args.epoch !== undefined) body.epoch = args.epoch
    const headers = args.allowImageLoss === true ? { 'x-collab-allow-image-loss': '1' } : undefined
    return proxyCollabApi({ method: 'POST', path: '/save', body, headers }, deps)
  }
  if (name === 'collab_lock_status') {
    return proxyCollabApi({ method: 'GET', path: '/lock', query: { path: args.path } }, deps)
  }
  if (name === 'collab_list_rooms') return proxyCollabApi({ method: 'GET', path: '/rooms' }, deps)
  if (name === 'collab_suggest_name') return proxyCollabApi({ method: 'POST', path: '/suggest-name' }, deps)
  if (name === 'doc_extract') {
    return proxyPreviewApi(
      { method: 'POST', path: '/extract', body: { path: args.path, refresh: args.refresh === true } },
      deps,
    )
  }
  if (name === 'doc_edit') {
    return proxyPreviewApi(
      { method: 'POST', path: '/edit', body: { path: args.path, operations: args.operations } },
      deps,
    )
  }
  if (name === 'doc_pdf') {
    const query: Record<string, unknown> = { path: args.path }
    if (args.refresh === true) query.refresh = '1'
    return proxyPreviewApi({ method: 'GET', path: '/pdf', query }, deps)
  }
  if (name === 'doc_attachment') {
    return proxyPreviewApi(
      { method: 'GET', path: '/attachment', query: { path: args.path, index: args.index } },
      deps,
    )
  }
  if (name === 'office_op') {
    return proxyPreviewApi(
      {
        method: 'POST',
        path: '/office',
        body: { path: args.path, op: args.op, params: args.params ?? {}, force: args.force === true },
      },
      deps,
    )
  }
  if (name === 'office_list_ops') {
    return proxyPreviewApi({ method: 'GET', path: '/office/ops' }, deps)
  }
  throw new Error(`Unknown tool: ${name}`)
}

function responseIdOf(req: JsonRpcRequest): string | number | null {
  const id = req.id
  return typeof id === 'string' || typeof id === 'number' ? id : null
}

function success(id: string | number | null, result: unknown): JsonRpcSuccess {
  return { jsonrpc: '2.0', id, result }
}

function failure(id: string | number | null, code: number, message: string): JsonRpcFailure {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function protocolVersionOf(params: unknown): string {
  if (params && typeof params === 'object') {
    const value = (params as { protocolVersion?: unknown }).protocolVersion
    if (typeof value === 'string' && value) return value
  }
  return '2025-03-26'
}

async function handleRequest(payload: unknown, deps: CollabMcpDeps): Promise<JsonRpcResponse | null> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return failure(null, -32600, 'Invalid Request')
  }
  const req = payload as JsonRpcRequest
  if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return failure(responseIdOf(req), -32600, 'Invalid Request')
  }
  const id = responseIdOf(req)
  const isNotification = req.id === undefined
  if (isNotification) return null
  const method = req.method
  if (method === 'initialize') {
    return success(id, {
      protocolVersion: protocolVersionOf(req.params),
      capabilities: { tools: {} },
      serverInfo: { name: 'opencode-webui-collab', version: '0.1.0' },
    })
  }
  if (method === 'ping') return success(id, {})
  if (method === 'tools/list') return success(id, { tools: COLLAB_MCP_TOOLS })
  if (method === 'tools/call') {
    const params = (req.params ?? {}) as { name?: unknown; arguments?: unknown }
    if (typeof params.name !== 'string') return failure(id, -32602, 'Invalid params: name is required')
    if (!COLLAB_MCP_TOOLS.some((tool) => tool.name === params.name)) {
      return failure(id, -32602, `Unknown tool: ${params.name}`)
    }
    const args = params.arguments && typeof params.arguments === 'object'
      ? params.arguments as Record<string, unknown>
      : {}
    try {
      const result = await callCollabTool(params.name, args, deps)
      return success(id, { content: [{ type: 'text', text: JSON.stringify(result) }] })
    } catch (error) {
      return success(id, {
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      })
    }
  }
  return failure(id, -32601, `Method not found: ${method}`)
}

export async function handleMcpPayload(
  payload: unknown,
  deps: CollabMcpDeps = {},
): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
  if (Array.isArray(payload)) {
    const responses = (await Promise.all(payload.map((item) => handleRequest(item, deps)))).filter(
      (item): item is JsonRpcResponse => item !== null,
    )
    return responses.length > 0 ? responses : null
  }
  return handleRequest(payload, deps)
}
