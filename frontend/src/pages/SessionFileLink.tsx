import { Link, useLocation } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, FileQuestion, FolderOpen, Loader2 } from 'lucide-react'
import { useFile, isNotFoundError } from '@/api/files'
import { getRepo } from '@/api/repos'
import { parseSessionFileLink, toWorkspaceFilePath } from '@/lib/sessionFileLink'

export function SessionFileLink() {
  const location = useLocation()
  const parsed = parseSessionFileLink(location.pathname)
  const sessionHref = parsed
    ? parsed.repoId != null
      ? `/repos/${parsed.repoId}/sessions/${parsed.sessionId}`
      : `/session/${parsed.sessionId}`
    : '/'
  const { data: repo } = useQuery({
    queryKey: ['repo', parsed?.repoId],
    queryFn: () => getRepo(parsed!.repoId!),
    enabled: parsed?.repoId != null,
    retry: 1,
  })
  // 레포 상대 경로(`scripts/test.md`)는 워크스페이스 기준 `repoName/scripts/test.md`여야 열린다.
  // repo 정보를 받기 전에는 조회하지 않아 잘못된 404가 뜨지 않게 한다.
  const wsPath = parsed ? toWorkspaceFilePath(parsed.filePath, repo?.workspaceRel ?? null) : undefined
  const repoReady = parsed?.repoId == null || !!repo
  const { data, error, isLoading } = useFile(repoReady ? wsPath : undefined)
  const explorerLink = wsPath ? `${sessionHref}?file=${encodeURIComponent(wsPath)}` : sessionHref

  const backLink = (
    <Link
      to={sessionHref}
      className="inline-flex items-center gap-1.5 rounded-md border border-input bg-card px-3 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
    >
      <ArrowLeft className="h-4 w-4" /> 세션으로 돌아가기
    </Link>
  )

  if (!parsed) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="max-w-md rounded-lg border border-border bg-card p-6 text-center space-y-3">
          <FileQuestion className="mx-auto h-8 w-8 text-muted-foreground" />
          <p className="text-sm text-foreground">올바른 파일 링크가 아닙니다.</p>
          {backLink}
        </div>
      </div>
    )
  }

  if (!repoReady || isLoading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> 파일을 불러오는 중…
      </div>
    )
  }

  if (error) {
    const missing = isNotFoundError(error)
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="w-full max-w-lg rounded-lg border border-border bg-card p-6 space-y-4 shadow-sm">
          <div className="flex items-center gap-2">
            <FileQuestion className="h-5 w-5 text-amber-500" />
            <h1 className="text-base font-semibold text-foreground">
              {missing ? '파일을 찾을 수 없습니다' : '파일을 열 수 없습니다'}
            </h1>
          </div>
          <p className="break-all rounded-md bg-muted/50 px-3 py-2 font-mono text-xs text-muted-foreground">
            {wsPath ?? parsed.filePath}
          </p>
          <p className="text-sm text-muted-foreground">
            {missing
              ? '파일이 삭제되었거나 경로가 바뀌었을 수 있습니다. 세션으로 돌아가 다시 확인해 주세요.'
              : error.message}
          </p>
          <div className="flex flex-wrap gap-2 pt-1">
            {backLink}
            <Link
              to={explorerLink}
              className="inline-flex items-center gap-1.5 rounded-md border border-input bg-card px-3 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
            >
              <FolderOpen className="h-4 w-4" /> 파일 탐색기에서 열기
            </Link>
          </div>
        </div>
      </div>
    )
  }

  if (data?.isDirectory) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="max-w-lg rounded-lg border border-border bg-card p-6 text-center space-y-3">
          <p className="text-sm text-foreground">폴더 링크입니다: <span className="font-mono">{parsed.filePath}</span></p>
          <div className="pt-1">{backLink}</div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col gap-3 overflow-hidden p-4">
      <div className="flex items-center justify-between gap-3">
        <p className="min-w-0 flex-1 truncate font-mono text-sm text-muted-foreground" title={wsPath}>
          {wsPath ?? parsed.filePath}
        </p>
        <div className="flex shrink-0 gap-2">
          <Link
            to={explorerLink}
            className="inline-flex items-center gap-1.5 rounded-md border border-input bg-card px-3 py-1.5 text-sm text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
          >
            <FolderOpen className="h-4 w-4" /> 파일 탐색기에서 열기
          </Link>
          {backLink}
        </div>
      </div>
      <pre className="flex-1 overflow-auto rounded-lg border border-border bg-muted/30 p-4 text-xs leading-relaxed text-foreground">
        {data?.content ?? ''}
      </pre>
    </div>
  )
}
