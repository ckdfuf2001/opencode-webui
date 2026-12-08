import { useEffect } from 'react'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { NavigationTree } from './NavigationTree'

interface NavigationPanelProps {
  open: boolean
  onClose: () => void
  onNewRepo?: () => void
  /** true면 레이아웃에 붙는 좌측 패널(오버레이/백드롭 없음). */
  docked?: boolean
}

export function NavigationPanel({ open, onClose, onNewRepo, docked = false }: NavigationPanelProps) {
  useEffect(() => {
    const h = () => { if (open) onClose() }
    window.addEventListener('global-escape-close', h as EventListener)
    return () => window.removeEventListener('global-escape-close', h as EventListener)
  }, [open, onClose])
  if (!open) return null

  const body = (
    <>
      <div className="flex items-center justify-between px-3 py-3 border-b border-border flex-shrink-0">
        <h2 className="text-sm font-semibold">Workspace</h2>
        <Button variant="ghost" size="icon" onClick={onClose} className="h-8 w-8">
          <X className="w-4 h-4" />
        </Button>
      </div>
      <div className="flex-1 overflow-y-auto">
        <NavigationTree onNavigate={onClose} onNewRepo={onNewRepo} />
      </div>
    </>
  )

  if (docked) {
    return (
      <>
        {/* 데스크톱은 레이아웃에 붙는 도크, 모바일은 기존 전체 화면 워크리스트 오버레이 */}
        <aside className="hidden h-full w-[320px] shrink-0 flex-col border-r border-border bg-background sm:flex">
          {body}
        </aside>
        <div className="fixed inset-0 z-40 sm:hidden">
          <div className="absolute inset-0 bg-black/30" onClick={onClose} />
          <div className="absolute inset-y-0 left-0 flex w-full max-w-[85vw] flex-col bg-background border-r border-border shadow-2xl">
            {body}
          </div>
        </div>
      </>
    )
  }

  return (
    <div className="fixed inset-0 z-40" style={{ pointerEvents: open ? 'auto' : 'none' }}>
      <div className="absolute inset-0 bg-black/30" onClick={onClose} />
      <div className="absolute top-0 left-0 bottom-0 w-full sm:w-[380px] sm:max-w-[85vw] flex flex-col bg-background border-r sm:border-r border-border shadow-2xl">
        <div className="flex items-center justify-between px-3 py-3 border-b border-border flex-shrink-0">
          <h2 className="text-sm font-semibold">Workspace</h2>
          <Button variant="ghost" size="icon" onClick={onClose} className="h-8 w-8">
            <X className="w-4 h-4" />
          </Button>
        </div>
        <div className="flex-1 overflow-y-auto">
          <NavigationTree onNavigate={onClose} onNewRepo={onNewRepo} />
        </div>
      </div>
    </div>
  )
}
