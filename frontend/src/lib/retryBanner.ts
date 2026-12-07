export interface RetryInfo {
  attempt: number
  message: string
  next: number
}

const FREE_PATTERN = /free usage|free tier|무료|credit.*limit|add credits/i

function hhmm(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function sameDay(a: number, b: number): boolean {
  const x = new Date(a)
  const y = new Date(b)
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate()
}

export function retryReason(message: string): string {
  if (FREE_PATTERN.test(message)) return '무료 한도 소진'
  if (/cannot connect|socket|connection|fetch|network|unable to connect/i.test(message)) return '연결 끊김'
  if (/rate limit|too many requests|overloaded/i.test(message)) return '요청 제한'
  return '일시적 오류'
}

/** 한 줄 요약. 긴 원문은 title 툴팁으로만 남긴다. */
export function retrySummary(message: string, next: number, attempt: number, now: number): string {
  const when = sameDay(now, next) ? hhmm(next) : `내일 ${hhmm(next)}`
  const free = FREE_PATTERN.test(message)
  return `${retryReason(message)} — ${when} ${free ? '초기화' : '재시도'} · 다른 모델 추천 (#${attempt})`
}

/** 배너 본문 한 줄. next는 retry-after 기반이라 실제 초기화 시각과 다를 수 있다. */
export function formatRetryBanner(message: string, next: number, attempt: number, now: number): string {
  const when = sameDay(now, next) ? hhmm(next) : `내일 ${hhmm(next)}`
  if (FREE_PATTERN.test(message)) {
    return `오늘의 무료 한도를 소진했습니다. ${when}에 초기화될 예정입니다.`
  }
  return `${message} — ${when}에 다시 시도합니다 (#${attempt})`
}
