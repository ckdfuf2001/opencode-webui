import { useEffect } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, FileQuestion, Loader2 } from 'lucide-react'
import { getRepo } from '@/api/repos'
import { parseSessionFileLink, toWorkspaceFilePath } from '@/lib/sessionFileLink'

/**
 * 채팅 파일 링크가 새 탭/새 창에서 열릴 때의 진입점.
 * 미리보기 화면 대신 곧바로 세션으로 보내 파일 탐색기에서 해당 파일을 연다.
 */
export function SessionFileLink() {
  const location = useLocation()
  const navigate = useNavigate()
  const parsed = parseSessionFileLink(location.pathname)
  const sessionHref = parsed
    ? parsed.repoId != null
      ? `/repos/${parsed.repoId}/sessions/${parsed.sessionId}`
      : `/session/${parsed.sessionId}`
    : '/'

  const { data: repo, isError: repoError } = useQuery({
    queryKey: ['repo', parsed?.repoId],
    queryFn: () => getRepo(parsed!.repoId!),
    enabled: parsed?.repoId != null,
    retry: 1,
  })

  const wsPath = parsed
    ? toWorkspaceFilePath(parsed.filePath, repo?.workspaceRel ?? null)
    : undefined
  const ready = !!parsed && (parsed.repoId == null || !!repo || repoError)

  useEffect(() => {
    if (!ready || !parsed) return
    const file = wsPath ?? parsed.filePath
    navigate(`${sessionHref}?file=${encodeURIComponent(file)}&fullscreen=1`, { replace: true })
  }, [ready, parsed, wsPath, sessionHref, navigate])

  if (!parsed) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="max-w-md rounded-lg border border-border bg-card p-6 text-center space-y-3">
          <FileQuestion className="mx-auto h-8 w-8 text-muted-foreground" />
          <p className="text-sm text-foreground">올바른 파일 링크가 아닙니다.</p>
          <Link
            to="/"
            className="inline-flex items-center gap-1.5 rounded-md border border-input bg-card px-3 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
          >
            <ArrowLeft className="h-4 w-4" /> 저장소로 돌아가기
          </Link>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" /> 파일 탐색기를 여는 중…
    </div>
  )
}
