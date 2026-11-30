import { useState, useRef, useEffect } from 'react'
import type { components } from '@/api/opencode-types'
import { useSettings } from '@/hooks/useSettings'
import { useUserBash } from '@/stores/userBashStore'
import { detectFileReferences } from '@/lib/fileReferences'
import { useDragClickGuard } from '@/lib/useDragClickGuard'
import { copyTextToClipboard } from '@/lib/clipboard'
import { Copy } from 'lucide-react'
import { showToast } from '@/lib/toast'
import { bashTimeoutMs } from '@opencode-webui/shared/lib/bashTimeouts'

function CopyButton({ content, title, className = "" }: { content: string; title: string; className?: string }) {
  const handleCopy = async (e?: React.MouseEvent) => {
    e?.stopPropagation()
    const ok = await copyTextToClipboard(content)
    if (!ok) console.error('Failed to copy content')
  }

  if (!content.trim()) {
    return null
  }

  return (
    <button
      onClick={handleCopy}
      className={`p-1.5 rounded bg-card hover:bg-card-hover text-muted-foreground hover:text-foreground ${className}`}
      title={title}
    >
      <Copy className="w-4 h-4" />
    </button>
  )
}

type ToolPart = components['schemas']['ToolPart']

/** 거대 툴 출력 렌더 상한 — 100KB+ <pre>가 폴링마다 레이아웃을 잡아먹어
 *  긴 세션에서 채팅/취소가 버벅이는 주범이다. 기본은 앞부분만 그리고
 *  펼치기/복사로는 전체에 접근한다. */
const OUTPUT_RENDER_LIMIT = 6000

export function CappedOutput({ text, red }: { text: string; red?: boolean }) {  const [expanded, setExpanded] = useState(false)
  if (text.length <= OUTPUT_RENDER_LIMIT) {
    return (
      <pre className={`bg-accent p-2 rounded text-xs overflow-x-auto whitespace-pre-wrap ${red ? 'text-red-300' : ''}`}>
        {text}
      </pre>
    )
  }
  return (
    <div>
      {/* 접힌 상태는 overflow-hidden: 안에 세로 스크롤을 만들면 휠이
          안쪽에 갇혀 바깥 채팅 스크롤이 안 되는 느낌이 든다 */}
      <pre className={`bg-accent p-2 rounded text-xs overflow-x-auto whitespace-pre-wrap ${expanded ? '' : 'max-h-[240px] overflow-hidden'} ${red ? 'text-red-300' : ''}`}>
        {expanded ? text : text.slice(0, OUTPUT_RENDER_LIMIT)}
      </pre>
      <button
        onClick={(e) => { e.stopPropagation(); setExpanded((v) => !v) }}
        className="mt-1 text-[11px] text-blue-400 hover:text-blue-300 cursor-pointer"
      >
        {expanded ? 'Collapse' : `Show full output (${text.length.toLocaleString()} chars)`}
      </button>
    </div>
  )
}

interface ToolCallPartProps {
  part: ToolPart
  onFileClick?: (filePath: string, lineNumber?: number) => void
  directory?: string
  /** B0-6: opencode idle인데 running으로 남은 고아 part — "종료됨 · 응답 없음" 표시. */
  orphaned?: boolean
  /** B1: 고아 이유. timeout이면 "타임아웃 실패"로 표시한다. */
  orphanReason?: string
}

function ClickableJson({ json, onFileClick }: { json: unknown; onFileClick?: (filePath: string) => void }) {
  const jsonString = JSON.stringify(json, null, 2)
  const references = detectFileReferences(jsonString)

  if (references.length === 0) {
    return <pre className="bg-accent p-2 rounded text-xs overflow-x-auto">{jsonString}</pre>
  }

  const parts: React.ReactNode[] = []
  let lastIndex = 0

  references.forEach((ref, index) => {
    if (ref.startIndex > lastIndex) {
      parts.push(jsonString.slice(lastIndex, ref.startIndex))
    }

    parts.push(
      <span
        key={`ref-${index}`}
        onClick={(e) => {
          e.stopPropagation()
          onFileClick?.(ref.filePath)
        }}
        className="text-blue-300 hover:text-blue-200 cursor-pointer underline decoration-dotted"
        title={`Click to open ${ref.filePath}`}
      >
        {ref.fullMatch}
      </span>
    )

    lastIndex = ref.endIndex
  })

  if (lastIndex < jsonString.length) {
    parts.push(jsonString.slice(lastIndex))
  }

  return <pre className="bg-accent p-2 rounded text-xs overflow-x-auto">{parts}</pre>
}

export function ToolCallPart({ part, onFileClick, directory, orphaned, orphanReason }: ToolCallPartProps) {
  const { preferences } = useSettings()
  const { userBashCommands } = useUserBash()
  // 툴 출력을 클릭하면 접히는데, 드래그로 텍스트를 선택하고 손을 떼도
  // click 이 올라와 읽던 내용이 닫혔다. 드래그/선택은 클릭으로 치지 않는다.
  const dragGuard = useDragClickGuard()
  const outputRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const ptyPreRef = useRef<HTMLPreElement>(null)
  const isUserBashCommand = part.tool === 'bash' && 
    (part.state.status === 'completed' || part.state.status === 'error') &&
    typeof part.state.input?.command === 'string' &&
    userBashCommands.has(part.state.input.command)
  // B0-6: 세션은 idle인데 opencode part가 running으로 고착된 고아.
  const showOrphaned = !!orphaned && part.state.status === 'running'
  const shouldAutoExpand = isUserBashCommand
  const defaultExpanded = shouldAutoExpand || (preferences?.expandToolCalls ?? false)
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [ptyOutput, setPtyOutput] = useState<string | null>(null)
  const [ptyIntervalMs, setPtyIntervalMs] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem('ptyIntervalMs') ?? '1000')
      return [1000, 3000, 5000, 10000, 60000].includes(v) ? v : 1000
    } catch { return 1000 }
  })
  // B1: 감시자와 같은 shared 상수를 쓴다 (숫자 중복 금지).
  const rawTimeout = (part.state.input as Record<string, unknown>)?.timeout as number | null | undefined
  const ptyTimeoutMs = bashTimeoutMs(rawTimeout ?? null)
  const isBashRunning = part.tool === 'bash' && part.state.status === 'running'
  const isTimeoutOrphan = showOrphaned && orphanReason === 'timeout'
  const bashStart = (part.state as unknown as { time?: { start?: number } }).time?.start ?? 0
  const partId = (part as unknown as { id?: string }).id ?? ''
  const [cardVisible, setCardVisible] = useState(false)
  const [clockMs, setClockMs] = useState(() => Date.now())
  const elapsedSec = bashStart > 0 ? Math.max(0, Math.floor((clockMs - bashStart) / 1000)) : 0
  const overLimit = elapsedSec * 1000 >= ptyTimeoutMs

  useEffect(() => {
    try { localStorage.setItem('ptyIntervalMs', String(ptyIntervalMs)) } catch {}
  }, [ptyIntervalMs])

  // D29 해석: 서버 폴링이 아니라 화면 시계다. running + 보일 때만 1초 tick,
  // 상태 변경/언마운트/화면 이탈 시 정리한다.
  useEffect(() => {
    if (!isBashRunning) {
      setCardVisible(false)
      return
    }
    const el = containerRef.current
    if (!el || typeof IntersectionObserver === 'undefined') {
      setCardVisible(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => setCardVisible(entries.some((e) => e.isIntersecting)),
      { threshold: 0.01 },
    )
    observer.observe(el)
    return () => {
      observer.disconnect()
    }
  }, [isBashRunning])

  useEffect(() => {
    if (!isBashRunning || !cardVisible) return
    setClockMs(Date.now())
    const id = setInterval(() => setClockMs(Date.now()), 1000)
    return () => clearInterval(id)
  }, [isBashRunning, cardVisible])

  useEffect(() => {
    if (!isTimeoutOrphan) return
    const key = `bash-timeout-toast:${partId}`
    try {
      if (localStorage.getItem(key)) return
      localStorage.setItem(key, '1')
    } catch {
      void 0
    }
    showToast.error(
      `bash가 제한 시간(${Math.round(ptyTimeoutMs / 1000)}s)을 넘겨 중단했습니다. 백그라운드로 띄운 프로세스는 남아 있을 수 있습니다.`,
      { duration: 6000 },
    )
  }, [isTimeoutOrphan, ptyTimeoutMs, partId])

  // PTY streaming for bash while running: only when expanded to save connection.
  // SSE off면 PTY 스트림도 열지 않는다 — metadata.output 폴링 동기화만으로 갱신.
  // B0-6 고아는 opencode 응답이 없으므로 PTY도 열지 않는다.
  const sseOn = preferences?.sseStreaming ?? false
  useEffect(() => {
    if (part.tool !== 'bash' || part.state.status !== 'running' || !expanded || !sseOn || showOrphaned) {
      if (part.tool === 'bash' && part.state.status === 'completed') setPtyOutput(null)
      return
    }
    const sid = (part as unknown as { sessionID: string }).sessionID
    const mid = (part as unknown as { messageID: string }).messageID
    const pid = (part as unknown as { id: string }).id
    if (!sid || !mid || !pid) return
    let cur = (part.state as unknown as { output?: string; metadata?: { output?: string } }).output ?? (part.state as unknown as { metadata?: { output?: string } }).metadata?.output ?? ''
    setPtyOutput(cur || null)
    const dirQs = directory ? `&directory=${encodeURIComponent(directory)}` : ''
    const url = `/api/pty/${sid}/${mid}/${pid}/stream?interval=${ptyIntervalMs}${dirQs}`
    let es: EventSource | null = null
    try {
      es = new EventSource(url)
      const onDelta = (e: MessageEvent) => {
        try {
          const d = JSON.parse((e as MessageEvent).data) as { delta?: string; output?: string }
          if (typeof d.output === 'string') {
            cur = d.output
            setPtyOutput(cur)
          } else if (typeof d.delta === 'string') {
            cur += d.delta
            setPtyOutput(cur)
          }
        } catch {}
      }
      // done 뒤에도 EventSource가 자동 재연결해서 SSE가 영원히 안 끝나므로 명시 close.
      const onDone = (e: MessageEvent) => {
        onDelta(e)
        try { es?.close() } catch {}
      }
      es.addEventListener('pty.delta', onDelta as EventListener)
      es.addEventListener('pty.done', onDone as EventListener)
    } catch {}
    return () => { try { es?.close() } catch {} }
  }, [part.tool, part.state.status, expanded, sseOn, showOrphaned, (part as unknown as { sessionID: string }).sessionID, (part as unknown as { messageID: string }).messageID, (part as unknown as { id: string }).id, ptyIntervalMs, directory])

  // Sync ptyOutput with opencode's metadata.output polling (for when SSE delta not yet arrived, or after refresh)
  useEffect(() => {
    if (part.tool !== 'bash' || part.state.status !== 'running' || !expanded) return
    const serverOut = (part.state as unknown as { output?: string; metadata?: { output?: string } }).output ?? (part.state as unknown as { metadata?: { output?: string } }).metadata?.output ?? ''
    if (serverOut && serverOut.length > (ptyOutput?.length ?? 0)) {
      setPtyOutput(serverOut)
    }
  }, [part.tool, part.state.status, expanded, (part.state as unknown as { output?: string; metadata?: { output?: string } }).output, (part.state as unknown as { metadata?: { output?: string } }).metadata?.output])

  useEffect(() => {
    if (isUserBashCommand && !expanded) {
      setExpanded(true)
    }
  }, [isUserBashCommand])



  useEffect(() => {
    if (part.tool === 'bash' && expanded) {
      const el = containerRef.current ?? outputRef.current
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'end' })
    }
  }, [expanded, part.tool])

  // follow streaming output — keep the tool card in view as new lines arrive
  useEffect(() => {
    if (part.tool !== 'bash' || part.state.status !== 'running' || !expanded || !ptyOutput) return
    const el = outputRef.current ?? containerRef.current
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    // if the bash output itself scrolls, keep it pinned to bottom
    const pre = ptyPreRef.current
    if (pre) pre.scrollTop = pre.scrollHeight
  }, [ptyOutput, part.tool, part.state.status, expanded])

  const getStatusColor = () => {
    switch (part.state.status) {
      case 'completed':
        return 'text-green-400'
      case 'error':
        return 'text-red-400'
      case 'running':
        return 'text-yellow-400'
      default:
        return 'text-zinc-400'
    }
  }

  const getStatusIcon = () => {
    switch (part.state.status) {
      case 'completed':
        return '✓'
      case 'error':
        return '✗'
      case 'running':
        return '⟳'
      default:
        return '○'
    }
  }

  const getPreviewText = () => {
    if (part.state.status === 'pending') return null
    
    const input = part.state.input as Record<string, unknown>
    if (!input) return null

    switch (part.tool) {
      case 'read':
      case 'write':
      case 'edit':
        return (input.filePath as string) || null
      case 'bash':
        return (input.command as string) || null
      case 'glob':
        return (input.pattern as string) || null
      case 'grep':
        return (input.pattern as string) || null
      case 'list':
        return (input.path as string) || '.'
      case 'task':
        return (input.description as string) || null
      default:
        return null
    }
  }

  const previewText = getPreviewText()
  const isFileTool = ['read', 'write', 'edit'].includes(part.tool)
  const inputCopyText = JSON.stringify(part.state.input ?? {}, null, 2)

  if (isUserBashCommand) {
    const command = part.state.input.command as string
    const output = (part.state as unknown as { output?: string; error?: string }).output ?? (part.state as unknown as { error?: string }).error ?? ptyOutput ?? ''
    const isError = part.state.status === 'error'
    return (
      <div ref={outputRef} className="my-2">
        <div className="flex items-center gap-2 text-sm mb-2">
          <span className={isError ? "text-red-400" : "text-green-400"}>{isError ? "✗" : "✓"}</span>
          <span className="font-medium">$</span>
          <span className="text-zinc-300">{command}</span>
          {(part.state as unknown as { time?: { start: number; end: number } }).time?.end && (
            <span className="text-muted-foreground text-xs ml-auto">
              {(((part.state as unknown as { time: { start: number; end: number } }).time.end - (part.state as unknown as { time: { start: number; end: number } }).time.start) / 1000).toFixed(2)}s
            </span>
          )}
        </div>
        <pre className="bg-accent p-3 rounded text-xs overflow-x-auto whitespace-pre-wrap cursor-pointer hover:bg-accent/80 transition-colors" 
             onClick={(e) => { e.stopPropagation(); void copyTextToClipboard(output); }}
             title="Click to copy output">
          {output}
        </pre>
      </div>
    )
  }

  return (
    <div ref={containerRef} className="border border-border rounded-lg overflow-hidden my-2">
      <button
        onClick={() => setExpanded(!expanded)}
        className="w-full px-4 py-2 bg-card hover:bg-card-hover text-left flex items-center gap-2 text-sm min-w-0"
      >
        <span className={isTimeoutOrphan ? 'text-red-400' : showOrphaned ? 'text-zinc-500' : getStatusColor()}>
          {isTimeoutOrphan ? '✗' : showOrphaned ? '○' : getStatusIcon()}
        </span>
        <span className="font-medium">{part.tool}</span>
        {previewText && isFileTool ? (
          <span
            onClick={(e) => {
              e.stopPropagation()
              if (onFileClick) {
                onFileClick(previewText)
              }
            }}
            className="text-blue-300 text-xs truncate hover:text-blue-200 cursor-pointer underline decoration-dotted"
            title={`Click to open ${previewText}`}
          >
            {previewText}
          </span>
        ) : previewText ? (
          <span className="text-zinc-400 text-xs truncate">{previewText}</span>
        ) : null}
        <span data-testid={isTimeoutOrphan ? 'bash-timeout-failed' : undefined} className={`text-xs ml-auto ${isTimeoutOrphan ? 'text-red-400 font-medium' : 'text-muted-foreground'}`}>
          {isTimeoutOrphan
            ? `타임아웃 실패 (${Math.round(ptyTimeoutMs / 1000)}s 초과로 중단됨)`
            : showOrphaned ? '(종료됨 · 응답 없음)' : `(${part.state.status})`}
        </span>
      </button>

      {expanded && (
        <div
          className="bg-card space-y-2 p-2 cursor-pointer"
          onPointerDown={dragGuard.onPointerDown}
          onClick={(e) => dragGuard.clickUnlessDrag(e, () => setExpanded(false))}
        >
          {part.state.status === 'running' && (
            (part.tool === 'bash' || part.tool === 'shell' || part.tool === 'terminal') ? (
              <div className={`rounded border bg-black/50 p-2 ${isTimeoutOrphan ? 'border-red-500/40' : 'border-yellow-500/20'}`}>
                {showOrphaned && (
                  <div className={`text-[11px] mb-1 ${isTimeoutOrphan ? 'text-red-400' : 'text-zinc-400'}`}>
                    {isTimeoutOrphan
                      ? `타임아웃 실패 — 제한 시간(${Math.round(ptyTimeoutMs / 1000)}s)을 넘겨 세션 턴을 중단했습니다. 백그라운드 프로세스는 남아 있을 수 있습니다.`
                      : '종료됨 · 응답 없음 — 세션은 idle인데 이 작업이 running으로 남아 있습니다 (opencode 재시작·kill 잔재).'}
                  </div>
                )}
                <div className={`text-[11px] mb-1 flex items-center justify-between gap-2 ${overLimit && !showOrphaned ? 'text-red-400' : 'text-yellow-400'}`}>
                  <span className="flex items-center gap-1">
                    <span className="animate-pulse">●</span>
                    {overLimit && !showOrphaned ? '시간 초과 — 중단 중…' : 'Streaming'}
                    {(part.state.input as Record<string, unknown>)?.command ? ` — ${(part.state.input as Record<string, unknown>).command as string}` : ""}
                  </span>
                  <div className="flex items-center gap-1">
                    <span data-testid="bash-elapsed" className="text-[10px] text-zinc-400">{elapsedSec}s / {Math.round(ptyTimeoutMs / 1000)}s</span>
                    <select
                      value={ptyIntervalMs}
                      onChange={(e) => setPtyIntervalMs(Number(e.target.value))}
                      onClick={(e) => e.stopPropagation()}
                      className="bg-black border border-yellow-500/30 rounded px-1 py-0.5 text-[10px] text-yellow-300"
                      title="Refresh interval"
                    >
                      <option value={1000}>1s</option>
                      <option value={3000}>3s</option>
                      <option value={5000}>5s</option>
                      <option value={10000}>10s</option>
                      <option value={60000}>1m</option>
                    </select>
                  </div>
                </div>
                <pre ref={ptyPreRef} className="text-xs font-mono text-green-300 whitespace-pre-wrap overflow-x-auto overflow-y-auto max-h-[320px] min-h-[24px]">{(ptyOutput ?? (part.state as unknown as { output?: string; metadata?: { output?: string } }).output ?? (part.state as unknown as { metadata?: { output?: string } }).metadata?.output ?? part.state.title ?? (part.state.input as Record<string, unknown>)?.command as string) || "Running..."}</pre>
              </div>
            ) : (
              <div className="text-sm space-y-2">
                <div>
                  <div className="text-zinc-400 mb-1 flex items-center gap-2">
                    <span>Input:</span>
                    <CopyButton content={inputCopyText} title="Copy input" />
                  </div>
                  <ClickableJson json={part.state.input} onFileClick={onFileClick} />
                </div>
                {(part.state as unknown as { output?: string }).output && (
                  <div>
                    <div className="text-zinc-400 mb-1">Output (streaming):</div>
                    <pre className="bg-accent p-2 rounded text-xs overflow-x-auto whitespace-pre-wrap">{(part.state as unknown as { output: string }).output}</pre>
                  </div>
                )}
                {part.state.title && <div className="text-xs text-zinc-400">{part.state.title}</div>}
              </div>
            )
          )}

          {part.state.status === 'completed' && (
            <>
              {part.tool === 'bash' ? (
                <div className="text-sm">
                  <div className="flex items-center gap-2 mb-1">
                    <div className="text-zinc-400">Command:</div>
                    <CopyButton 
                      content={typeof part.state.input?.command === 'string' ? part.state.input.command : ''} 
                      title="Copy command" 
                    />
                  </div>
                  <div className="bg-accent p-2 rounded text-xs overflow-x-auto">
                    <span className="text-green-400">$</span> {typeof part.state.input?.command === 'string' ? part.state.input.command : ''}
                  </div>
                </div>
              ) : (
                <div className="text-sm">
                  <div className="text-zinc-400 mb-1 flex items-center gap-2">
                    <span>Input:</span>
                    <CopyButton content={inputCopyText} title="Copy input" />
                  </div>
                  <ClickableJson json={part.state.input} onFileClick={onFileClick} />
                </div>
              )}
              <div className="text-sm" ref={outputRef}>
                <div className="flex items-center gap-2 mb-1">
                  <div className="text-zinc-400">Output:</div>
                  <CopyButton content={part.state.status === 'completed' ? part.state.output : ''} title="Copy output" />
                </div>
                <CappedOutput text={part.state.status === 'completed' ? (part.state.output ?? '') : ''} />
              </div>
              {part.state.time && (
                <div className="text-xs text-zinc-500">
                  Duration: {((part.state.time.end - part.state.time.start) / 1000).toFixed(2)}s
                </div>
              )}
            </>
          )}

          {part.state.status === 'error' && (
            <>
              {part.tool === 'bash' ? (
                <div className="text-sm">
                  <div className="flex items-center gap-2 mb-1">
                    <div className="text-zinc-400">Command:</div>
                    <CopyButton 
                      content={typeof part.state.input?.command === 'string' ? part.state.input.command : ''} 
                      title="Copy command" 
                    />
                  </div>
                  <div className="bg-accent p-2 rounded text-xs overflow-x-auto">
                    <span className="text-green-400">$</span> {typeof part.state.input?.command === 'string' ? part.state.input.command : ''}
                  </div>
                </div>
              ) : (
                <div className="text-sm">
                  <div className="text-zinc-400 mb-1 flex items-center gap-2">
                    <span>Input:</span>
                    <CopyButton content={inputCopyText} title="Copy input" />
                  </div>
                  <ClickableJson json={part.state.input} onFileClick={onFileClick} />
                </div>
              )}
              <div className="text-sm">
                <div className="flex items-center gap-2 mb-1">
                  <div className="text-zinc-400">Output:</div>
                  <CopyButton content={part.state.status === 'error' ? part.state.error : ''} title="Copy output" />
                </div>
                <CappedOutput text={part.state.status === 'error' ? (part.state.error ?? '') : ''} red />
              </div>
              {part.state.time && (
                <div className="text-xs text-zinc-500">
                  Duration: {((part.state.time.end - part.state.time.start) / 1000).toFixed(2)}s
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}
