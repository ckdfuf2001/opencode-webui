import { describe, expect, it } from 'vitest'
import { handleMcpPayload, proxyCollabApi, type CollabMcpDeps } from '../../src/services/collab-mcp'

function depsWithFetch() {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  const deps: CollabMcpDeps = { baseUrl: 'http://127.0.0.1:5002', fetchImpl }
  return { deps, calls }
}

function resultOf(response: unknown): Record<string, unknown> {
  return (response as { result?: Record<string, unknown> }).result ?? {}
}

describe('collab MCP', () => {
  it('initialize는 요청한 protocolVersion을 되돌려준다', async () => {
    const res = await handleMcpPayload({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
    })
    expect(resultOf(res)).toMatchObject({
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'opencode-webui-collab' },
    })
  })

  it('tools/list는 collab 도구를 노출한다', async () => {
    const res = await handleMcpPayload({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const tools = resultOf(res).tools as Array<{ name: string }>
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'collab_api',
        'collab_open',
        'collab_save',
        'collab_lock_status',
        'collab_list_rooms',
        'doc_extract',
        'doc_edit',
        'doc_pdf',
        'doc_attachment',
        'office_op',
        'office_list_ops',
      ]),
    )
  })

  it('collab_list_rooms는 /api/collab/rooms로 프록시한다', async () => {
    const { deps, calls } = depsWithFetch()
    const res = await handleMcpPayload(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'collab_list_rooms', arguments: {} } },
      deps,
    )
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://127.0.0.1:5002/api/collab/rooms')
    expect(calls[0]!.init?.method).toBe('GET')
    const content = resultOf(res).content as Array<{ text: string }>
    expect(JSON.parse(content[0]!.text)).toMatchObject({ status: 200, ok: true })
  })

  it('collab_open은 세션 오픈 body를 POST한다', async () => {
    const { deps, calls } = depsWithFetch()
    await handleMcpPayload(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'collab_open', arguments: { path: 'a/b.docx', knownHash: 'h1' } } },
      deps,
    )
    expect(calls[0]!.url).toBe('http://127.0.0.1:5002/api/collab/session')
    expect(calls[0]!.init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ path: 'a/b.docx', knownHash: 'h1' })
  })

  it('doc_extract는 /api/preview/extract로 프록시한다', async () => {
    const { deps, calls } = depsWithFetch()
    await handleMcpPayload(
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'doc_extract', arguments: { path: 'img.png' } } },
      deps,
    )
    expect(calls[0]!.url).toBe('http://127.0.0.1:5002/api/preview/extract')
    expect(calls[0]!.init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ path: 'img.png', refresh: false })
  })

  it('doc_pdf는 refresh를 query로 전달한다', async () => {
    const { deps, calls } = depsWithFetch()
    await handleMcpPayload(
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'doc_pdf', arguments: { path: 'a.docx', refresh: true } } },
      deps,
    )
    const url = new URL(calls[0]!.url)
    expect(url.pathname).toBe('/api/preview/pdf')
    expect(url.searchParams.get('path')).toBe('a.docx')
    expect(url.searchParams.get('refresh')).toBe('1')
  })

  it('office_op는 /api/preview/office로 op와 params를 보낸다', async () => {
    const { deps, calls } = depsWithFetch()
    await handleMcpPayload(
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'office_op', arguments: { path: 'a.pptx', op: 'ppt_add_slide', params: { title: 'T' } } },
      },
      deps,
    )
    expect(calls[0]!.url).toBe('http://127.0.0.1:5002/api/preview/office')
    expect(calls[0]!.init?.method).toBe('POST')
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      path: 'a.pptx',
      op: 'ppt_add_slide',
      params: { title: 'T' },
      force: false,
    })
  })

  it('collab_api는 /api/collab 밖으로 나가는 path를 거부한다', async () => {
    const { deps, calls } = depsWithFetch()
    const res = await handleMcpPayload(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'collab_api', arguments: { path: '/../health' } } },
      deps,
    )
    expect(calls).toEqual([])
    expect(resultOf(res)).toMatchObject({ isError: true })
  })

  it('query와 허용 헤더만 전달한다', async () => {
    const { deps, calls } = depsWithFetch()
    await proxyCollabApi(
      {
        method: 'GET',
        path: '/lock',
        query: { path: 'a.docx' },
        headers: { 'x-collab-room': 'r1', authorization: 'secret', host: 'evil' },
      },
      deps,
    )
    const url = new URL(calls[0]!.url)
    expect(url.pathname).toBe('/api/collab/lock')
    expect(url.searchParams.get('path')).toBe('a.docx')
    expect(calls[0]!.init?.headers).toEqual({ 'x-collab-room': 'r1' })
  })

  it('알 수 없는 method는 -32601, notification은 응답하지 않는다', async () => {
    const unknown = await handleMcpPayload({ jsonrpc: '2.0', id: 6, method: 'nope' })
    expect(unknown).toMatchObject({ error: { code: -32601 } })
    const notification = await handleMcpPayload({ jsonrpc: '2.0', method: 'notifications/initialized' })
    expect(notification).toBeNull()
  })
})
