import { describe, expect, it } from 'vitest'
import { formatRetryBanner, retrySummary } from '../src/lib/retryBanner'

const at = (iso: string) => new Date(iso).getTime()

describe('retry 배너 문구', () => {
  it('무료 한도 소진은 초기화 예정 시각을 표시한다', () => {
    const now = at('2026-12-05T23:30:00+09:00')
    const next = at('2026-12-06T00:15:00+09:00')
    expect(formatRetryBanner('Free usage exceeded, add credits https://opencode.ai/zen', next, 2, now))
      .toContain('오늘의 무료 한도를 소진했습니다')
    expect(formatRetryBanner('Free usage exceeded', next, 2, now)).toContain('내일 00:15')
  })

  it('같은 날이면 HH:MM만 표시한다', () => {
    const now = at('2026-12-05T10:00:00+09:00')
    const next = at('2026-12-05T11:30:00+09:00')
    expect(formatRetryBanner('Free usage limit reached', next, 1, now)).toContain('11:30에 초기화될 예정입니다')
  })

  it('배너 요약은 한 줄에 원인·시각·횟수·모델 안내를 담는다', () => {
    const now = at('2026-12-05T23:30:00+09:00')
    const next = at('2026-12-06T00:15:00+09:00')
    expect(retrySummary('Free usage exceeded', next, 2, now))
      .toBe('무료 한도 소진 — 내일 00:15 초기화 · 다른 모델 추천 (#2)')
    const socket = 'Cannot connect to API: The socket connection was closed unexpectedly.'
    expect(retrySummary(socket, now + 60_000, 1, now))
      .toBe('연결 끊김 — 23:31 재시도 · 다른 모델 추천 (#1)')
  })

  it('그 외 메시지는 재시도 시각과 횟수를 표시한다', () => {
    const now = at('2026-12-05T10:00:00+09:00')
    const next = now + 60_000
    const text = formatRetryBanner('Rate limit exceeded', next, 3, now)
    expect(text).toContain('Rate limit exceeded')
    expect(text).toContain('#3')
  })
})
