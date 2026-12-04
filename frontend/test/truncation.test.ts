import { describe, expect, it } from 'vitest'
import { containsTruncationNotice } from '../src/lib/truncation'

describe('잘림 표시 감지', () => {
  it('툴 출력 cap 문구를 찾는다', () => {
    expect(containsTruncationNotice('abc…[output truncated for memory — see full log in session] (123 chars omitted)')).toBe(true)
    expect(containsTruncationNotice('…[stream truncated, showing last 20000 chars]')).toBe(true)
  })

  it('텍스트 cap 문구를 찾는다', () => {
    expect(containsTruncationNotice('abc\n\n…[text truncated 999 chars]')).toBe(true)
  })

  it('잘리지 않은 내용은 false', () => {
    expect(containsTruncationNotice('전체 내용')).toBe(false)
    expect(containsTruncationNotice('')).toBe(false)
  })
})
