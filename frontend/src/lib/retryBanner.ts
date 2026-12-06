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

/** 배너 본문 한 줄. next는 retry-after 기반이라 실제 초기화 시각과 다를 수 있다. */
export function formatRetryBanner(message: string, next: number, attempt: number, now: number): string {
  const when = sameDay(now, next) ? hhmm(next) : `내일 ${hhmm(next)}`
  if (FREE_PATTERN.test(message)) {
    return `오늘의 무료 한도를 소진했습니다. ${when}에 초기화될 예정입니다.`
  }
  return `${message} — ${when}에 다시 시도합니다 (#${attempt})`
}
