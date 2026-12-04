import React from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import rehypeRaw from 'rehype-raw'
import { rehypeSafeHtml } from '@/lib/rehypeSafeHtml'
import { Copy, Check } from 'lucide-react'
import { toast } from 'sonner'
import { copyTextToClipboard, notifyTruncatedViewCopy } from '@/lib/clipboard'
import { isRelativeFileHref, resolveMarkdownHref } from '@/lib/markdownLink'
import type { components } from '@/api/opencode-types'
import 'highlight.js/styles/github-dark.css'

type TextPart = components['schemas']['TextPart']

interface TextPartProps {
  part: TextPart
}

interface CodeBlockProps {
  children?: React.ReactNode
  className?: string
  [key: string]: unknown
}

function CodeBlock({ children, className, ...props }: CodeBlockProps) {
  const [copied, setCopied] = React.useState(false)
  
  const extractTextContent = (node: React.ReactNode): string => {
    if (typeof node === 'string') return node
    if (typeof node === 'number') return node.toString()
    if (Array.isArray(node)) return node.map(extractTextContent).join('')
    if (React.isValidElement(node)) {
      const element = node as React.ReactElement<any, any>
      if (element.props.children) {
        return extractTextContent(element.props.children as React.ReactNode)
      }
    }
    return ''
  }
  
  const codeContent = extractTextContent(children)
  
  const handleCopyCode = async () => {
    const ok = await copyTextToClipboard(codeContent)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } else {
      toast.error('코드 복사에 실패했습니다')
    }
  }

  return (
    <div className="relative">
      <pre className={`bg-accent p-1 rounded-lg overflow-x-auto border border-border my-4 ${className || ''}`} {...props}>
        {children}
      </pre>
      <button
        onClick={handleCopyCode}
        className="absolute top-2 right-2 p-1.5 rounded bg-card hover:bg-card-hover text-muted-foreground hover:text-foreground"
        title="Copy code"
      >
        {copied ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
      </button>
    </div>
  )
}

export function TextPart({ part }: TextPartProps) {
  // 초대용량 텍스트는 자르고 펼치기 버튼을 둔다. 긴 세션에서 마크다운
  // 전체 파싱이 힙을 계속 불리는 주범이라 500KB 넘으면 150KB만 렌더한다.
  const [expanded, setExpanded] = React.useState(false)
  const text = part.text || ''
  const tooLong = text.length > 500_000
  const shown = !tooLong || expanded ? text : text.slice(0, 150_000)
  // 렌더러 정의는 mount당 1회 고정한다. inline 정의는 매 렌더마다 새 컴포넌트
  // 타입이 되어 스트리밍 델타마다 마크다운 전체가 리마운트되고, 코드블록 복사
  // 버튼 상태·드래그 선택이 날아간다 ("카피가 제대로 안됨"의 원인).
  const components = React.useMemo<Components>(() => ({
    code({ className, children, ...props }) {
      const isInline = !className || !className.includes('language-')
      if (isInline) {
        return (
          <code className={className || "bg-accent px-1.5 py-0.5 rounded text-sm text-foreground"} {...props}>
            {children}
          </code>
        )
      }
      return (
        <code className={className} {...props}>
          {children}
        </code>
      )
    },
    pre({ children }) {
      return (
        <CodeBlock>
          {children}
        </CodeBlock>
      )
    },
    p({ children }) {
      return <p className="text-foreground my-0.5 md:my-1">{children}</p>
    },
    strong({ children }) {
      return <strong className="font-semibold text-foreground">{children}</strong>
    },
    ul({ children }) {
      return <ul className="list-disc text-foreground my-0.5 md:my-1">{children}</ul>
    },
    ol({ children }) {
      return <ol className="list-decimal text-foreground my-0.5 md:my-1">{children}</ol>
    },
    li({ children }) {
      return <li className="text-foreground my-0.5 md:my-1">{children}</li>
    },
    table({ children }) {
      return (
        <div className="my-3 overflow-x-auto rounded-lg border border-border">
          <table className="w-full border-collapse text-sm">{children}</table>
        </div>
      )
    },
    thead({ children }) {
      return <thead className="bg-muted/70">{children}</thead>
    },
    tbody({ children }) {
      return <tbody className="[&>tr:nth-child(even)]:bg-muted/30">{children}</tbody>
    },
    tr({ children }) {
      return <tr className="border-b border-border last:border-0">{children}</tr>
    },
    th({ children, style }) {
      return <th style={style} className="border-r border-border px-3 py-2 text-left font-semibold text-foreground last:border-r-0">{children}</th>
    },
    td({ children, style }) {
      return <td style={style} className="border-r border-border px-3 py-2 align-top text-foreground last:border-r-0">{children}</td>
    },
    a({ children, href }) {
      const isSessionLink = typeof href === 'string' && href.startsWith('?session=')
      if (isSessionLink) {
        const session = href!.slice('?session='.length)
        return (
          <a
            href={href}
            onClick={(e) => {
              e.preventDefault()
              void copyTextToClipboard(session).then((ok) => {
                if (ok) toast.success(`Copied session: ${session}`)
                else toast.info(`Session: ${session}`)
              })
              // Also dispatch to fill chat input if present
              window.dispatchEvent(new CustomEvent('agent-browser:fill-session', { detail: session }))
            }}
            className="text-primary underline hover:text-primary/80 cursor-pointer"
          >
            {children}
          </a>
        )
      }
      const resolvedHref = resolveMarkdownHref(href, typeof window !== 'undefined' ? window.location.pathname : '')
      // 일반 클릭=현재 세션의 파일 탐색기. 수정키 클릭=새 탭에 링크 URL을 열고,
      // 그 라우트가 곧바로 세션 탐색기로 리다이렉트한다.
      const openInExplorer = isRelativeFileHref(href)
      return (
        <a
          href={resolvedHref ?? href}
          onClick={openInExplorer ? (e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
            e.preventDefault()
            window.dispatchEvent(new CustomEvent('webui:open-file', { detail: href }))
          } : undefined}
          target="_blank"
          rel="noopener noreferrer"
          className="text-primary underline hover:text-primary/80"
          title={openInExplorer ? '클릭하면 파일 탐색기에서 열립니다 (새 탭에서도 탐색기)' : undefined}
        >
          {children}
        </a>
      )
    }
  }), [])

  if (!part.text || part.text.trim() === '') {
    return (
      <div className="text-muted-foreground italic text-sm">
        [Empty message content]
      </div>
    )
  }

  return (
    <div
      className="prose prose-invert prose-enhanced max-w-none text-foreground overflow-hidden break-words leading-snug"
      onCopy={() => { if (tooLong && !expanded) notifyTruncatedViewCopy() }}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeRaw, rehypeSafeHtml, rehypeHighlight]}
        components={components}
      >
        {shown}
      </ReactMarkdown>
      {tooLong && (
        <button
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 text-xs px-2 py-1 rounded border bg-card text-muted-foreground hover:text-foreground hover:bg-accent transition-colors"
        >
          {expanded ? '접기' : `전체 보기 (${(text.length / 1024).toFixed(0)}KB)`}
        </button>
      )}
    </div>
  )
}
