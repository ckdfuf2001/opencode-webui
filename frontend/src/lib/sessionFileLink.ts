export interface SessionFileLink {
  repoId: number | null
  sessionId: string
  filePath: string
}

/** assistant가 준 레포 상대 경로를 백엔드가 이해하는 워크스페이스 경로로 바꾼다. */
export function toWorkspaceFilePath(filePath: string, workspaceRel: string | null | undefined): string {
  const clean = filePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^repos\//, '')
  if (!workspaceRel) return clean
  const root = workspaceRel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!root || clean === root || clean.startsWith(`${root}/`)) return clean
  return `${root}/${clean}`
}

/** `/repos/2/sessions/<sid>/scripts/a.md` → 세션 ID + 파일 경로. */
export function parseSessionFileLink(pathname: string): SessionFileLink | null {
  const clean = pathname.split(/[?#]/)[0]!
  const repoMatch = clean.match(/^\/repos\/(\d+)\/sessions\/([^/]+)\/(.+)$/)
  const legacyMatch = clean.match(/^\/session\/([^/]+)\/(.+)$/)
  const match = repoMatch ?? legacyMatch
  if (!match) return null
  const repoId = repoMatch ? Number(repoMatch[1]) : null
  const sessionId = repoMatch ? repoMatch[2]! : legacyMatch![1]!
  const rawPath = repoMatch ? repoMatch[3]! : legacyMatch![2]!
  try {
    return { repoId, sessionId, filePath: decodeURIComponent(rawPath) }
  } catch {
    return { repoId, sessionId, filePath: rawPath }
  }
}
