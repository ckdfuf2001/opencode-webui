import { describe, expect, it } from 'vitest'
import { parseSessionFileLink, toWorkspaceFilePath } from '../src/lib/sessionFileLink'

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

describe('레포 상대 경로 → 워크스페이스 경로', () => {
  it('레포명을 앞에 붙여 실제 파일 경로를 만든다', () => {
    expect(toWorkspaceFilePath('scripts/test.md', 'sap docker')).toBe('sap docker/scripts/test.md')
  })

  it('이미 레포명이 붙어 있거나 repos/로 시작하면 중복하지 않는다', () => {
    expect(toWorkspaceFilePath('sap docker/scripts/test.md', 'sap docker')).toBe('sap docker/scripts/test.md')
    expect(toWorkspaceFilePath('repos/sap docker/scripts/test.md', 'sap docker')).toBe('sap docker/scripts/test.md')
  })

  it('레포 정보가 없으면 원 경로를 유지한다', () => {
    expect(toWorkspaceFilePath('scripts/test.md', null)).toBe('scripts/test.md')
  })
})
