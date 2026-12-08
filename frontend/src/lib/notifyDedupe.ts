/** 완료 알림 소리를 울릴지: 완료는 항상, 취소는 설정, 오류는 울리지 않는다. */
export function shouldRingForTurnEnd(
  result: string,
  prefs: { completionSoundOnCancel?: boolean },
): boolean {
  if (result === 'completed') return true
  if (result === 'aborted') return prefs.completionSoundOnCancel !== false
  return false
}

/** 현재 화면이 보고 있는 세션 ID (없으면 null). */
export function sessionIdFromPath(pathname: string): string | null {
  const m = pathname.match(/\/sessions\/([^/?#]+)/) ?? pathname.match(/\/session\/([^/?#]+)/)
  return m?.[1] ?? null
}

type FaviconStateLike = 'working' | 'pending' | 'cancelled' | 'idle'

export type FaviconNotice = 'permission' | 'completed' | 'cancelled' | null

/** 탭 아이콘 색 전이에서 알림 종류를 정한다 (소리·OS 푸시 공용). */
export function faviconNotice(
  next: FaviconStateLike,
  prev: FaviconStateLike,
  prefs: { completionSoundOnCancel?: boolean },
): FaviconNotice {
  if (next === 'pending' && prev !== 'pending') return 'permission'
  if (next === 'idle' && prev === 'working') return 'completed'
  if (next === 'idle' && prev === 'cancelled') {
    return prefs.completionSoundOnCancel !== false ? 'cancelled' : null
  }
  return null
}

/** 탭 아이콘 색 전이에 맞춰 소리를 낼지: 승인 대기와 완료(취소 포함 설정)만. */
export function shouldRingForFaviconChange(
  next: FaviconStateLike,
  prev: FaviconStateLike,
  prefs: { completionSoundOnCancel?: boolean },
): boolean {
  return faviconNotice(next, prev, prefs) !== null
}

type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export const ACTIVE_TAB_KEY = 'webui-notify-active-tab'

/** 마지막으로 활성화된 탭만 알림을 처리한다 (다른 세션 탭 소리 동시 재생 방지). */
export function shouldHandleNotification(storage: StorageLike, tabId: string): boolean {
  try {
    const cur = storage.getItem(ACTIVE_TAB_KEY)
    if (!cur) {
      storage.setItem(ACTIVE_TAB_KEY, tabId)
      return true
    }
    return cur === tabId
  } catch {
    return true
  }
}

/** 여러 탭이 같은 이벤트에 동시에 알림을 내지 않도록 첫 탭만 통과시킨다. */
export function claimOnce(
  storage: StorageLike,
  key: string,
  now: number = Date.now(),
  ttlMs: number = 60_000,
): boolean {
  try {
    const raw = storage.getItem(key)
    if (raw != null) {
      const at = Number(raw)
      if (Number.isFinite(at) && now - at < ttlMs) return false
    }
    storage.setItem(key, String(now))
    return true
  } catch {
    // 저장소 접근 불가(프라이빗 모드 등)면 중복 억제 없이 동작한다.
    return true
  }
}
