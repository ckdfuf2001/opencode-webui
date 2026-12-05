/** opencode 게이트웨이가 히스토리 거부로 내는 generic 400 판별. */
export function isProviderContext400(status: number | undefined, detail: string | undefined): boolean {
  if (status !== 400) return false
  const text = detail ?? ''
  return /provider returned error|context length|maximum context|too many messages|too large/i.test(text)
}
