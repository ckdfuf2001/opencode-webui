import { describe, expect, it } from 'vitest'
import { claimOnce, faviconNotice, sessionIdFromPath, shouldHandleNotification, shouldRingForFaviconChange, shouldRingForTurnEnd } from '../src/lib/notifyDedupe'

function fakeStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v) },
    removeItem: (k: string) => { map.delete(k) },
  }
}

describe('알림 중복·조건', () => {
  it('완료만 소리를 울리고 오류는 울리지 않는다', () => {
    expect(shouldRingForTurnEnd('completed', {})).toBe(true)
    expect(shouldRingForTurnEnd('error', {})).toBe(false)
  })

  it('취소는 설정이 꺼져 있으면 울리지 않는다', () => {
    expect(shouldRingForTurnEnd('aborted', { completionSoundOnCancel: false })).toBe(false)
    expect(shouldRingForTurnEnd('aborted', { completionSoundOnCancel: true })).toBe(true)
  })

  it('현재 화면의 세션 ID를 URL에서 읽는다', () => {
    expect(sessionIdFromPath('/repos/8/sessions/ses_abc')).toBe('ses_abc')
    expect(sessionIdFromPath('/session/ses_xyz')).toBe('ses_xyz')
    expect(sessionIdFromPath('/repos/8')).toBeNull()
  })

  it('탭 색 전이에서 알림 종류를 정한다 (소리·푸시 공용)', () => {
    expect(faviconNotice('pending', 'working', {})).toBe('permission')
    expect(faviconNotice('idle', 'working', {})).toBe('completed')
    expect(faviconNotice('idle', 'cancelled', {})).toBe('cancelled')
    expect(faviconNotice('idle', 'cancelled', { completionSoundOnCancel: false })).toBeNull()
    expect(faviconNotice('working', 'idle', {})).toBeNull()
  })

  it('탭 색 변화에 맞춰 승인 대기와 완료만 소리를 낸다', () => {
    expect(shouldRingForFaviconChange('pending', 'working', {})).toBe(true)
    expect(shouldRingForFaviconChange('idle', 'working', {})).toBe(true)
    expect(shouldRingForFaviconChange('idle', 'pending', {})).toBe(false)
    expect(shouldRingForFaviconChange('idle', 'cancelled', { completionSoundOnCancel: false })).toBe(false)
    expect(shouldRingForFaviconChange('working', 'idle', {})).toBe(false)
  })

  it('마지막으로 활성화된 탭만 알림을 처리한다', () => {
    const s = fakeStorage()
    expect(shouldHandleNotification(s, 'tab-a')).toBe(true)
    expect(shouldHandleNotification(s, 'tab-b')).toBe(false)
    s.setItem('webui-notify-active-tab', 'tab-b')
    expect(shouldHandleNotification(s, 'tab-b')).toBe(true)
    expect(shouldHandleNotification(s, 'tab-a')).toBe(false)
  })

  it('같은 이벤트는 한 탭만 처리한다', () => {
    const s = fakeStorage()
    expect(claimOnce(s, 'evt-1', 1000, 60_000)).toBe(true)
    expect(claimOnce(s, 'evt-1', 1100, 60_000)).toBe(false)
    expect(claimOnce(s, 'evt-1', 70_000, 60_000)).toBe(true)
  })
})
