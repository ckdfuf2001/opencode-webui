/** 채팅의 상대 파일 링크 여부. 일반 클릭은 세션 파일 탐색기로 보낸다. */
export function isRelativeFileHref(href: string | undefined | null): boolean {
  if (!href) return false
  return !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\?session=|\/)/i.test(href)
}

/**
 * 채팅 마크다운의 상대 링크를 현재 세션 경로 기준으로 해석한다.
 * `/repos/2/sessions/ses_x`에서 `scripts/test.md`를 누르면
 * `/repos/2/sessions/ses_x/scripts/test.md`로 열려야 한다 (기본 브라우저 해석은
 * 세션 ID를 파일명으로 착각해 `sessions/scripts/test.md`를 만든다).
 */
export function resolveMarkdownHref(
  href: string | undefined | null,
  pathname: string,
): string | undefined {
  if (!href) return href ?? undefined
  // 외부 URL, 프로토콜 링크, 앵커, 세션 복사 링크, 루트 절대경로는 그대로.
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\?session=|\/)/i.test(href)) return href
  const basePath = pathname.endsWith('/') ? pathname : `${pathname}/`
  try {
    const url = new URL(href, `http://local${basePath}`)
    return `${url.pathname}${url.search}${url.hash}`
  } catch {
    return href
  }
}
