import { describe, expect, it } from 'vitest'
import { isProviderContext400 } from '../../src/lib/provider-error'

describe('provider context 400 판별', () => {
  it('generic provider 400을 잡는다', () => {
    expect(isProviderContext400(400, 'Upstream request failed: [400] Provider returned error')).toBe(true)
    expect(isProviderContext400(400, '{"error":{"message":"maximum context length exceeded"}}')).toBe(true)
  })

  it('다른 상태/메시지는 제외한다', () => {
    expect(isProviderContext400(500, 'Provider returned error')).toBe(false)
    expect(isProviderContext400(400, 'encrypted_content was not issued to this caller')).toBe(false)
    expect(isProviderContext400(400, 'Rate limit exceeded')).toBe(false)
    expect(isProviderContext400(undefined, 'Provider returned error')).toBe(false)
  })
})
