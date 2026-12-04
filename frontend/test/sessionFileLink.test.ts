import { describe, expect, it } from 'vitest'
import { parseSessionFileLink } from '../src/lib/sessionFileLink'

describe('세션 파일 링크 파싱', () => {
  it('레포 세션 URL에서 파일 경로를 뽑는다', () => {
    expect(parseSessionFileLink('/repos/2/sessions/ses_abc/scripts/test.md'))
      .toEqual({ repoId: 2, sessionId: 'ses_abc', filePath: 'scripts/test.md' })
  })

  it('레거시 세션 URL도 처리한다', () => {
    expect(parseSessionFileLink('/session/ses_abc/scripts/test.md#L10'))
      .toEqual({ repoId: null, sessionId: 'ses_abc', filePath: 'scripts/test.md' })
  })

  it('파일 경로가 없으면 null', () => {
    expect(parseSessionFileLink('/repos/2/sessions/ses_abc')).toBeNull()
    expect(parseSessionFileLink('/repos/2/sessions/ses_abc/')).toBeNull()
    expect(parseSessionFileLink('/repos/2')).toBeNull()
  })

  it('인코딩된 경로와 쿼리는 정리한다', () => {
    expect(parseSessionFileLink('/repos/2/sessions/ses_abc/a%20b/c.md?raw=1'))
      .toEqual({ repoId: 2, sessionId: 'ses_abc', filePath: 'a b/c.md' })
  })
})
