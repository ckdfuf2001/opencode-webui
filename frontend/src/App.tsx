import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BrowserRouter, Routes, Route, useLocation } from 'react-router-dom'
import { useMemo } from 'react'
import { isE2EFlag } from './lib/e2eFlag'
import { Toaster } from 'sonner'
import { Repos } from './pages/Repos'
import { RepoDetail } from './pages/RepoDetail'
import { SessionDetail } from './pages/SessionDetail'
import { SessionFileLink } from './pages/SessionFileLink'
import { Search } from './pages/Search'
import { ExposeCommands } from './pages/ExposeCommands'
import EditPage from './pages/EditPage'
import { SettingsDialog } from './components/settings/SettingsDialog'
import { useSettingsDialog } from './hooks/useSettingsDialog'
import { useTheme } from './hooks/useTheme'
import { useSettings } from './hooks/useSettings'
import { useNotifyMigration } from './hooks/useNotifyOverrides'
import { useReleaseCacheOnHidden } from './hooks/useOpenCode'
import { installMemProbe } from './lib/memProbe'
import { installMemCounters } from './lib/memCounters'
import { Pollers } from './components/Pollers'
import { isPushSupported, ensurePushPermission, sendPushNotification } from './lib/notifications'
import { useState, useEffect } from 'react'
import { Button } from './components/ui/button'
import { Bell } from 'lucide-react'
import { BUILD_LABEL, logBuildInfo } from './lib/build-info'
import { HtmlViewerMenu } from './components/html/HtmlViewerMenu'
import { FavoriteSessionsPanel } from './components/favorites/FavoriteSessionsPanel'

// 자동승인은 백단이 전담한다 (세션 룰 포함 — 탭 닫힘과 무관).

function PushPrompt() {
  const { preferences, isLoading, updateSettings } = useSettings()
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (isLoading || !preferences) return
    if (!isPushSupported()) return
    // 이미 앱에서 허용됨 — 배너 표시 안 함
    if (preferences.pushNotificationEnabled === true) { setVisible(false); return }
    // 브라우저에서 이미 허용/거부됨 — 배너 표시 안 함
    if (typeof Notification !== 'undefined' && Notification.permission !== 'default') { setVisible(false); return }
    if (localStorage.getItem('opencode-push-prompt-dismissed')) return
    // 즉시 표시 (유튜브처럼 첫 방문 시 배너)
    setVisible(true)
  }, [isLoading, preferences])
  // 렌더 시점에서도 허용 상태면 즉시 숨김 (effect 지연으로 인한 깜빡임 방지)
  if (preferences?.pushNotificationEnabled === true) return null
  if (typeof window !== 'undefined' && typeof Notification !== 'undefined' && Notification.permission !== 'default') return null
  if (!visible) return null
  return (
    <div className="fixed top-0 left-0 right-0 z-[100] bg-amber-500 border-b border-amber-600 px-4 py-3 flex items-center justify-between gap-3 shadow-lg">
      <div className="flex items-center gap-2 text-sm text-white">
        <Bell className="w-4 h-4" />
        <span>PC 알림을 허용하면 응답 완료·권한 요청을 OS 알림으로 받을 수 있습니다. 브라우저 허용 팝업이 뜹니다.</span>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <Button variant="outline" size="sm" className="h-7 text-xs bg-white text-amber-700 hover:bg-amber-50" onClick={() => { localStorage.setItem('opencode-push-prompt-dismissed','1'); setVisible(false); }}>나중에</Button>
        <Button size="sm" className="h-7 text-xs bg-white text-amber-700 hover:bg-amber-100 font-bold" onClick={async () => {
          const perm = await ensurePushPermission()
          if (perm === 'granted') {
            updateSettings({ pushNotificationEnabled: true })
            void sendPushNotification('알림 허용됨', { body: '이제 PC 알림을 받을 수 있습니다.', tag: 'push-enabled' })
            setVisible(false)
          } else if (perm === 'denied') {
            localStorage.setItem('opencode-push-prompt-dismissed','1')
            setVisible(false)
          } else {
            setVisible(false)
          }
        }}>허용</Button>
      </div>
    </div>
  )
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000 * 10,
      // 미사용 쿼리는 10초 뒤 메모리에서 제거 — pnpm 등 대량 툴 출력이 30초 동안 힙을 잡아 3GB까지 가던 원인, 프론트만 돌려도 동일
      gcTime: 1000 * 10,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
    },
  },
})
// M4 진단(측정 전용): memProbe 가 queryCache 크기를 읽을 수 있게 한다.
if (typeof window !== 'undefined') {
  ;(window as unknown as Record<string, unknown>).__queryClient = queryClient
}

function AppContent() {
  const { isOpen, close } = useSettingsDialog()
  useTheme()
  useReleaseCacheOnHidden()
  // M5: ?memDebug=1 로 켠다(기본 off). prod exe에서도 동작한다.
  useEffect(() => {
    installMemProbe()
    // M7-2: 생성 카운터(캔버스·이미지·DOM 변경). ?memDebug=1 일 때만.
    installMemCounters()
  }, [])
  // 레거시 localStorage 알림 설정을 백단으로 1회 이전
  useNotifyMigration()
  useEffect(() => { logBuildInfo() }, [])
  // 전역 Esc: 채팅창 외에서는 열려있는 패널(즐찾/html/workspace/탐색기 등) 모두 닫기 — 레포/세션 리스트에서도 동작해야 하므로 App 레벨에서 처리
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
      if (e.defaultPrevented) return
      const ae = document.activeElement as HTMLElement | null
      if (ae?.getAttribute('data-prompt-input') === 'true') return
      const editor = document.querySelector('[data-file-editor="true"]')
      if (editor && document.activeElement === editor) return
      window.dispatchEvent(new CustomEvent('global-escape-close'))
      e.preventDefault()
    }
    document.addEventListener('keydown', h)
    return () => document.removeEventListener('keydown', h)
  }, [])

  return (
    <BrowserRouter>
      <AppRoutesWithPanels isOpen={isOpen} close={close} />
    </BrowserRouter>
  )
}

function AppRoutesWithPanels({ isOpen, close }: { isOpen: boolean; close: () => void }) {
  const location = useLocation()
  const isExpose = location.pathname === '/expose'
  // C5-4 (D64): /edit/* 편집 페이지는 사이드바·탐색기·채팅을 렌더하지 않는다.
  const isEditPage = location.pathname === '/edit' || location.pathname.startsWith('/edit/')
  // M9/6절: E2E 하네스 복구용 앱 플래그.
  // 토스트/오버레이(알림·배너)가 클릭을 가로채면 Playwright 액션이 타임아웃한다.
  // ?e2e=1 일 때만 표시 요소를 끈다(프로덕션 동작은 그대로).
  const isE2E = useMemo(() => isE2EFlag(), [location.search])
  return (
    <>
      {!isE2E && !isEditPage && <PushPrompt />}
      {/* M7-4 (d): 세션 상태/헬스 폴링은 이 한 곳에서만 한다.
          P0-6: 편집 탭에는 채팅·세션 목록이 없어 폴링이 낭비이므로 렌더하지 않는다
          (편집기는 WS+직접 fetch만 쓴다). */}
      {!isEditPage && <Pollers />}
      <div className="pointer-events-none fixed bottom-1 right-2 z-[5] text-[10px] text-muted-foreground/50 select-none" title="build">
        {BUILD_LABEL}
      </div>
      <Routes>
        <Route path="/" element={<Repos />} />
        <Route path="/search" element={<Search />} />
        <Route path="/expose" element={<ExposeCommands />} />
        <Route path="/repos/:id" element={<RepoDetail />} />
        <Route path="/repos/:id/sessions/:sessionId" element={<SessionDetail />} />
        <Route path="/repos/:id/sessions/:sessionId/*" element={<SessionFileLink />} />
        <Route path="/session/:sessionId" element={<SessionDetail />} />
        <Route path="/session/:sessionId/*" element={<SessionFileLink />} />
        <Route path="/edit/*" element={<EditPage />} />
      </Routes>
      <SettingsDialog open={isOpen} onOpenChange={close} />
      {!isExpose && !isE2E && !isEditPage && <FavoriteSessionsPanel />}
      {!isExpose && !isE2E && !isEditPage && <HtmlViewerMenu />}
      {/* C3: E2E에서도 Toaster DOM은 유지해 토스트 횟수를 단언한다. E2E에서는
          보이지 않게(클릭 가로챔 없음)만 한다. */}
      <Toaster
        position="bottom-right"
        expand={false}
        richColors
        closeButton
        toastOptions={isE2E ? { style: { display: 'none', pointerEvents: 'none' } } : undefined}
      />
    </>
  )
}

function App() {

  return (
    <QueryClientProvider client={queryClient}>
      <AppContent />
    </QueryClientProvider>
  )
}

export default App
