/** 백단/프론트 cap이 남기는 잘림 문구 감지. 복사 시 사용자에게 알려주는 데 쓴다. */
const TRUNCATION_NOTICES = [
  /…\[output truncated/i,
  /…\[text truncated/i,
  /\[stream truncated/i,
  /chars omitted\)/i,
]

export function containsTruncationNotice(text: string): boolean {
  return TRUNCATION_NOTICES.some((re) => re.test(text))
}
