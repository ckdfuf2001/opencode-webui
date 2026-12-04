import { describe, expect, it } from 'vitest'
import { isRelativeFileHref, resolveMarkdownHref } from '../src/lib/markdownLink'

describe('markdown 상대 링크 해석', () => {
  it('세션 URL 기준으로 상대 경로를 붙인다', () => {
    const pathname = '/repos/2/sessions/ses_dcb7b7418ffedXp6bWST1ZjYVn'
    expect(resolveMarkdownHref('scripts/test.md', pathname))
      .toBe('/repos/2/sessions/ses_dcb7b7418ffedXp6bWST1ZjYVn/scripts/test.md')
  })

  it('이미 세션 경로가 있으면 중복하지 않는다', () => {
    const pathname = '/repos/2/sessions/ses_dcb7b7418ffedXp6bWST1ZjYVn/'
    expect(resolveMarkdownHref('scripts/test.md', pathname))
      .toBe('/repos/2/sessions/ses_dcb7b7418ffedXp6bWST1ZjYVn/scripts/test.md')
  })

  it('절대 URL·해시·?session= 링크는 그대로 둔다', () => {
    const pathname = '/repos/2/sessions/ses_x'
    expect(resolveMarkdownHref('https://example.com/a', pathname)).toBe('https://example.com/a')
    expect(resolveMarkdownHref('#section', pathname)).toBe('#section')
    expect(resolveMarkdownHref('?session=ses_y', pathname)).toBe('?session=ses_y')
    expect(resolveMarkdownHref('/repos/2/sessions/ses_x/a.md', pathname)).toBe('/repos/2/sessions/ses_x/a.md')
  })

  it('쿼리·프래그먼트가 붙은 상대 링크도 유지한다', () => {
    expect(resolveMarkdownHref('scripts/test.md#L10', '/repos/2/sessions/ses_x'))
      .toBe('/repos/2/sessions/ses_x/scripts/test.md#L10')
  })
})

describe('상대 파일 링크 판별', () => {
  it('레포 상대 파일 경로는 탐색기로 연다', () => {
    expect(isRelativeFileHref('scripts/test.md')).toBe(true)
    expect(isRelativeFileHref('./docs/a.md')).toBe(true)
  })

  it('외부·앵커·세션·절대 링크는 제외한다', () => {
    expect(isRelativeFileHref('https://example.com/a')).toBe(false)
    expect(isRelativeFileHref('#top')).toBe(false)
    expect(isRelativeFileHref('?session=ses_x')).toBe(false)
    expect(isRelativeFileHref('/repos/2/sessions/ses_x/a.md')).toBe(false)
    expect(isRelativeFileHref(undefined)).toBe(false)
  })
})
