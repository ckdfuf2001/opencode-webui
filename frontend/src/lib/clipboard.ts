import { toast } from 'sonner'
import { containsTruncationNotice } from './truncation'

/** 잘린 내용(툴 출력·스트림 cap)을 복사했으면 사용자에게 알린다. */
export function notifyIfTruncated(text: string): void {
  if (containsTruncationNotice(text)) {
    toast.warning('잘린 내용을 복사했습니다. 전체 내용은 세션 원본에서 확인하세요.')
  }
}

/** 화면에 일부만 표시된(long text 미확장) 상태에서 복사했을 때 호출. */
export function notifyTruncatedViewCopy(): void {
  toast.warning('화면에 표시된 앞부분만 복사되었습니다. 전체 보기에서 확인하세요.')
}

/**
 * 클립보드 복사. navigator.clipboard는 보안 컨텍스트(https/localhost)에서만
 * 존재하므로 http IP 접속 등에서는 구방식(textarea+execCommand)으로 폴백한다.
 * 성공 여부를 반환 — 호출 측에서 토스트를 띄운다.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      notifyIfTruncated(text)
      return true
    }
  } catch {
    // 권한 거부 등은 아래 폴백으로 이어간다
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.style.position = 'fixed'
    ta.style.top = '0'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    if (ok) notifyIfTruncated(text)
    return ok
  } catch {
    return false
  }
}
