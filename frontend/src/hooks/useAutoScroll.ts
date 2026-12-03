import { useRef, useEffect, useCallback } from 'react'

const SCROLL_LOCK_MS = 300
// 히스테리시스: 확실히 멀어져야(>FAR) 추종 해제, 진짜 맨 아래(<=REENGAGE)에
// 닿아야 복귀. 중간 읽기 구간에서는 현상 유지 — 특히 휠-업 해제 직후 이어지는
// 스크롤 이벤트가 NEAR(120) 안에 있다고 복귀해버리면, 다음 폴링에 맨 아래로
// 끌려가는 yank 루프가 된다 (작게 올리기 2~3번 반복 증상).
const NEAR_BOTTOM_PX = 120
const FAR_BOTTOM_PX = 200
const REENGAGE_BOTTOM_PX = 8

interface MessageInfo {
  role: string
}

interface Message {
  info: MessageInfo
}

interface UseAutoScrollOptions<T extends Message> {
  containerRef?: React.RefObject<HTMLDivElement | null>
  // 콜백 ref로 추적한 실제 노드 (로딩 후 마운트/리마운트 시 재부착용)
  containerNode?: HTMLDivElement | null
  messages?: T[]
  sessionId?: string
  enabled?: boolean
  onScrollStateChange?: (isScrolledUp: boolean) => void
}

interface UseAutoScrollReturn {
  scrollToBottom: () => void
  markDisengaged: () => void
  holdFollow: () => void
  releaseFollowHold: () => void
  isDisengaged: () => boolean
}

export function useAutoScroll<T extends Message>({
  containerRef,
  containerNode,
  messages,
  sessionId,
  enabled = true,
  onScrollStateChange
}: UseAutoScrollOptions<T>): UseAutoScrollReturn {
  const lastMessageCountRef = useRef(0)
  const hasInitialScrolledRef = useRef(false)
  const userScrolledAtRef = useRef(0)
  const userDisengagedRef = useRef(false)
  // 점프/딥링크로 과거 메시지에 착지한 뒤 폴링이 하단으로 끌어당기는 것을 막는 홀드.
  // 사용자가 하단으로 스크롤하거나 scrollToBottom을 호출하면 해제된다.
  const followHoldRef = useRef(false)
  const pointerStartYRef = useRef<number | null>(null)
  const nodeRef = useRef<HTMLDivElement | null>(null)
  nodeRef.current = containerNode ?? containerRef?.current ?? null
  // 리스너에서 최신 enabled를 읽기 위한 미러 (ON이면 해제 금지, OFF일 때만 해제)
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled

  const scrollToBottom = useCallback(() => {
    const el = containerRef?.current ?? nodeRef.current
    if (!el) return
    followHoldRef.current = false
    userScrolledAtRef.current = 0
    userDisengagedRef.current = false
    el.scrollTop = el.scrollHeight
    onScrollStateChange?.(false)
  }, [containerRef, onScrollStateChange])

  // 점프 이동은 스크롤 이벤트를 내지만 enabled=true의 handleScroll이
  // disengage를 즉시 되돌려 다음 폴링에 하단으로 yank된다. 홀드는 그 사이를 막는다.
  const holdFollow = useCallback(() => {
    followHoldRef.current = true
    userScrolledAtRef.current = Date.now()
    userDisengagedRef.current = true
    onScrollStateChange?.(true)
  }, [onScrollStateChange])

  const releaseFollowHold = useCallback(() => {
    followHoldRef.current = false
    userScrolledAtRef.current = 0
    userDisengagedRef.current = false
    onScrollStateChange?.(false)
  }, [onScrollStateChange])

  // 히스토리 열람(Load more·검색 이동 등) 시 자동 추종이 하단으로
  // 끌어당기지 않도록 사용자가 위를 본 것으로 표시한다.
  const markDisengaged = useCallback(() => {
    userScrolledAtRef.current = Date.now()
    userDisengagedRef.current = true
    onScrollStateChange?.(true)
  }, [onScrollStateChange])

  // 진단용: 현재 추종 해제 여부 (리렌더 없이 읽는다)
  const isDisengaged = useCallback(() => userDisengagedRef.current, [])

  useEffect(() => {
    lastMessageCountRef.current = 0
    hasInitialScrolledRef.current = false
    userScrolledAtRef.current = 0
    userDisengagedRef.current = false
    followHoldRef.current = false
  }, [sessionId])

  useEffect(() => {
    const container = containerNode ?? containerRef?.current
    if (!container) return
    
    const markDisengaged = () => {
      // ON이면 해제 금지: 새 내용이 오면 항상 따라간다. 해제는 OFF일 때만.
      if (enabledRef.current) return
      userScrolledAtRef.current = Date.now()
      userDisengagedRef.current = true
      onScrollStateChange?.(true)
    }

    const handlePointerDown = (e: PointerEvent) => {
      pointerStartYRef.current = e.clientY
    }

    const handlePointerMove = (e: PointerEvent) => {
      if (pointerStartYRef.current === null) return
      // hover 드리프트는 무시: 버튼 눌림(드래그/터치) 중에만 판단한다.
      // 마우스를 입력창 쪽으로 내리는 것만으로 추종이 풀리던 버그 수정.
      if (e.pointerType === 'mouse' && e.buttons === 0) return
      // 위로 드래그 = 과거 보기 → 추종 해제. 아래로는 추종 유지.
      if (e.clientY < pointerStartYRef.current) {
        markDisengaged()
      }
    }

    const handlePointerUp = () => {
      pointerStartYRef.current = null
    }

    const handleWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        markDisengaged()
      } else if (e.deltaY > 0) {
        // 아래로 미는데 이미 맨 아래 근처면 추종 복귀 (스크롤 이벤트에서 재확인)
        const dist = container.scrollHeight - (container.scrollTop + container.clientHeight)
        if (dist <= NEAR_BOTTOM_PX) {
          followHoldRef.current = false
          userScrolledAtRef.current = 0
          userDisengagedRef.current = false
          onScrollStateChange?.(false)
        }
      }
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (['PageUp', 'ArrowUp', 'Home'].includes(e.key)) {
        markDisengaged()
      }
    }

    // ON이면 위치와 무관하게 항상 추종(해제 금지). OFF일 때만 위치로 판단한다.
    // OFF + 히스테리시스: 진짜 맨 아래(REENGAGE 이하)에서만 복귀,
    // FAR을 넘어야 해제, 사이 읽기 구간은 현상 유지(명시적 해제를 뒤집지 않는다).
    const handleScroll = () => {
      if (enabledRef.current) {
        // 점프 착지 직후의 프로그램 스크롤은 홀드를 풀지 않는다.
        if (followHoldRef.current) return
        if (userDisengagedRef.current) {
          userDisengagedRef.current = false
          onScrollStateChange?.(false)
        }
        userScrolledAtRef.current = 0
        return
      }
      const distToBottom = container.scrollHeight - (container.scrollTop + container.clientHeight)
      if (distToBottom <= REENGAGE_BOTTOM_PX) {
        if (userDisengagedRef.current) {
          userDisengagedRef.current = false
          onScrollStateChange?.(false)
        }
        userScrolledAtRef.current = 0
      } else if (distToBottom > FAR_BOTTOM_PX) {
        if (!userDisengagedRef.current) {
          userDisengagedRef.current = true
          onScrollStateChange?.(true)
        }
      }
    }
    
    container.addEventListener('pointerdown', handlePointerDown, { passive: true })
    container.addEventListener('pointermove', handlePointerMove, { passive: true })
    container.addEventListener('pointerup', handlePointerUp, { passive: true })
    container.addEventListener('pointercancel', handlePointerUp, { passive: true })
    container.addEventListener('wheel', handleWheel, { passive: true })
    container.addEventListener('keydown', handleKeyDown)
    container.addEventListener('scroll', handleScroll, { passive: true })

    return () => {
      container.removeEventListener('pointerdown', handlePointerDown)
      container.removeEventListener('pointermove', handlePointerMove)
      container.removeEventListener('pointerup', handlePointerUp)
      container.removeEventListener('pointercancel', handlePointerUp)
      container.removeEventListener('wheel', handleWheel)
      container.removeEventListener('keydown', handleKeyDown)
      container.removeEventListener('scroll', handleScroll)
    }
    // 컨테이너가 key={sessionId}로 리마운트 + 로딩 후 마운트되므로
    // 실제 노드 기준으로 리스너 재부착
  }, [containerRef, containerNode, onScrollStateChange, sessionId])

  // ResizeObserver + MutationObserver: streaming 중 카드가 길어질 때(allow 버튼 등)도 하단까지 따라가게 한다
  // permission/question 카드가 길어져도 버튼이 보이도록 모든 자식의 크기 변화를 감지한다
  useEffect(() => {
    const container = containerNode ?? containerRef?.current
    if (!container || !enabled) return
    let raf = 0
    const maybeScroll = () => {
      if (followHoldRef.current) return
      if (userDisengagedRef.current) return
      if (Date.now() - userScrolledAtRef.current < SCROLL_LOCK_MS) return
      const nearBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 120
      if (!nearBottom) return
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => {
        container.scrollTop = container.scrollHeight
      })
    }
    const ro = new ResizeObserver(maybeScroll)
    ro.observe(container)
    for (const child of Array.from(container.children)) ro.observe(child as Element)
    const mo = new MutationObserver(() => {
      for (const child of Array.from(container.children)) {
        try { ro.observe(child as Element) } catch {}
      }
      maybeScroll()
    })
    mo.observe(container, { childList: true, subtree: true, characterData: true })
    return () => {
      cancelAnimationFrame(raf)
      ro.disconnect()
      mo.disconnect()
    }
  }, [containerRef, containerNode, enabled, sessionId])

  useEffect(() => {
    const el = containerRef?.current ?? nodeRef.current
    // 컨테이너가 로딩 스피너 뒤에 마운트되면 messages 변화 없이도 재실행되도록
    // containerNode를 deps에 포함한다 (초기 1회 하단 고정이 스킵되던 원인)
    if (!el || !messages || !enabled) return

    const currentCount = messages.length
    const prevCount = lastMessageCountRef.current
    lastMessageCountRef.current = currentCount

    if (!hasInitialScrolledRef.current && currentCount > 0) {
      hasInitialScrolledRef.current = true
      // 초기 진입도 하단으로
      requestAnimationFrame(() => scrollToBottom())
      return
    }

    if (currentCount > prevCount) {
      const newMessage = messages[currentCount - 1]
      if (newMessage?.info.role === 'user') {
        requestAnimationFrame(() => scrollToBottom())
        return
      }
    }

    const timeSinceUserScroll = Date.now() - userScrolledAtRef.current
    const recentlyScrolled = timeSinceUserScroll < SCROLL_LOCK_MS
    
    if (followHoldRef.current || recentlyScrolled || userDisengagedRef.current) {
      return
    }

    requestAnimationFrame(() => scrollToBottom())
  }, [messages, containerRef, containerNode, scrollToBottom, enabled])

  return { scrollToBottom, markDisengaged, holdFollow, releaseFollowHold, isDisengaged }
}
