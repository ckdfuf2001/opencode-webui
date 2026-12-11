import { spawn, type ChildProcess } from 'child_process'
import fs from 'fs/promises'
import path from 'path'
import { logger } from '../utils/logger'
import { resolveWorkspaceFile } from './files'
import { resolveDocConverterCommand } from './doc-tools'

const CONVERTER_PORT = parseInt(process.env.DOC_CONVERTER_PORT || '8765', 10)
const CONVERTER_BASE = `http://127.0.0.1:${CONVERTER_PORT}`
const SUPPORTED_EXTENSIONS = new Set(['.docx', '.doc', '.docm', '.dotm', '.xlsx', '.xls', '.xlsm', '.xltx', '.xltm', '.xlsb', '.pptx', '.ppt', '.pptm', '.ppsx', '.potx'])
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.bmp', '.tiff', '.tif', '.webp'])

let converterProcess: ChildProcess | null = null
let starting: Promise<boolean> | null = null

export function isConvertibleDocument(userPath: string): boolean {
  return SUPPORTED_EXTENSIONS.has(path.extname(userPath).toLowerCase())
}

async function fetchJson(url: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const res = await fetch(url, init)
  const text = await res.text()
  let body: any = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  return { status: res.status, body }
}

function startConverterProcess(): Promise<boolean> {
  return new Promise((resolve) => {
    const converter = resolveDocConverterCommand()
    const child = spawn(converter.command, converter.args, {
      cwd: process.cwd(),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // 설치 루트 명시 (exe CWD·opencode 스폰 CWD와 무관하게 번들 tesseract 확정)
      env: { ...process.env, OPCODE_WEBUI_ROOT: process.cwd() },
    })
    converterProcess = child
    child.stdout?.on('data', (data) => logger.debug(`[doc-converter] ${data}`))
    child.stderr?.on('data', (data) => logger.debug(`[doc-converter] ${data}`))
    child.on('exit', () => {
      if (converterProcess === child) converterProcess = null
    })

    let attempts = 0
    // 438MB 번들 cold start(압축 해제+Defender 스캔+soffice init)는 20초를 넘긴다.
    // 10초 예산이면 기동 직전 kill이 반복돼 영원히 503이다 — 90초까지 기다린다.
    const MAX_ATTEMPTS = 180
    const POLL_MS = 500
    const poll = async () => {
      attempts += 1
      try {
        const { status } = await fetchJson(`${CONVERTER_BASE}/health`)
        if (status === 200) {
          logger.info('Document converter ready')
          return resolve(true)
        }
      } catch {
        // not up yet
      }
      if (attempts >= MAX_ATTEMPTS) {
        logger.warn('Document converter failed to start (90s budget exceeded)')
        child.kill()
        if (converterProcess === child) converterProcess = null
        return resolve(false)
      }
      if (attempts === 1) logger.info('Starting document converter (first boot may take ~30s)')
      setTimeout(poll, POLL_MS)
    }
    setTimeout(poll, 400)
  })
}

async function ensureConverter(): Promise<boolean> {
  if (converterProcess) return true
  if (starting) return starting
  try {
    const { status } = await fetchJson(`${CONVERTER_BASE}/health`)
    if (status === 200) return true
  } catch {
    // converter not running
  }
  starting = startConverterProcess()
  try {
    return await starting
  } finally {
    starting = null
  }
}

/** 백단 기동 직후 백그라운드 예열 — 첫 미리보기에서 1분 대기를 없앤다. */
export function prewarmDocConverter(): void {
  void ensureConverter().catch(() => {})
}

// 같은 파일 동시 변환은 하나로 합친다 (이동 중 재요청·재시도 중복 방지).
const inflightConverts = new Map<string, Promise<Buffer>>()

export async function convertToPdf(userPath: string, refresh = false): Promise<Buffer> {
  const validatedPath = await resolveWorkspaceFile(userPath)
  if (!isConvertibleDocument(validatedPath)) {
    throw { message: 'Unsupported document type', statusCode: 400 }
  }

  if (!refresh) {
    const inflight = inflightConverts.get(validatedPath)
    if (inflight) return inflight
  }
  const task = (async (): Promise<Buffer> => {
    const ready = await ensureConverter()
    if (!ready) {
      throw { message: 'Document conversion service is unavailable', statusCode: 503 }
    }

    const { status, body } = await fetchJson(`${CONVERTER_BASE}/convert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: validatedPath, refresh }),
    })

    if (status !== 200 || !body?.pdfPath) {
      const message = body?.error || 'Document conversion failed'
      logger.error(`Document conversion failed for ${userPath}: ${message}`)
      throw { message, statusCode: 500 }
    }

    return fs.readFile(body.pdfPath)
  })()
  inflightConverts.set(validatedPath, task)
  try {
    return await task
  } finally {
    if (inflightConverts.get(validatedPath) === task) inflightConverts.delete(validatedPath)
  }
}

export type ExtractedMessage = {
  html?: string
  attachments?: Array<{ name: string; size: number; cid: string; mime: string }>
}

export async function extractDocumentText(
  userPath: string,
  refresh = false
): Promise<{ text: string; fileName: string; msg?: ExtractedMessage; ocr?: { text: string; lang?: string; boxes: Array<{ text: string; left: number; top: number; width: number; height: number; conf: number }> } }> {
  // 채팅 상대경로(aaa/chat_uploads/..., chat_uploads/...)·MCP workspace형 절대경로까지 해석
  let resolved = await resolveWorkspaceFile(userPath)

  const ext = path.extname(resolved).toLowerCase()
  if (!SUPPORTED_EXTENSIONS.has(ext) && !IMAGE_EXTS.has(ext) && ext !== '.pdf' && ext !== '.msg') {
    throw { message: 'Unsupported document type', statusCode: 400 }
  }

  let isFile = false
  try {
    const stat = await fs.stat(resolved)
    isFile = stat.isFile()
  } catch {
    isFile = false
  }
  if (!isFile) {
    throw { message: 'File not found', statusCode: 404 }
  }

  const ready = await ensureConverter()
  if (!ready) {
    throw { message: 'Document conversion service is unavailable', statusCode: 503 }
  }

  const { status, body } = await fetchJson(`${CONVERTER_BASE}/extract`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: resolved, refresh }),
  })

  if (status !== 200 || typeof body?.text !== 'string') {
    const message = body?.error || 'Document text extraction failed'
    logger.error(`Document text extraction failed for ${userPath}: ${message}`)
    throw { message, statusCode: 500 }
  }

  return { text: body.text, fileName: body.fileName || path.basename(resolved), msg: body.msg, ocr: body.ocr }
}

export interface OfficeOpSpec {
  name: string
  description: string
  readOnly: boolean
}

export async function listOfficeOps(): Promise<OfficeOpSpec[]> {
  const ready = await ensureConverter()
  if (!ready) {
    throw { message: 'Document conversion service is unavailable', statusCode: 503 }
  }
  const res = await fetch(`${CONVERTER_BASE}/office/ops`)
  const body = (await res.json().catch(() => null)) as { ops?: OfficeOpSpec[] } | null
  if (!res.ok || !Array.isArray(body?.ops)) {
    throw { message: 'Failed to list office ops', statusCode: 500 }
  }
  return body.ops
}

export async function officeOp(
  userPath: string,
  op: string,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  const resolved = await resolveWorkspaceFile(userPath)
  const ready = await ensureConverter()
  if (!ready) {
    throw { message: 'Document conversion service is unavailable', statusCode: 503 }
  }
  const { status, body } = await fetchJson(`${CONVERTER_BASE}/office`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: resolved, op, params }),
  })
  if (status !== 200 || body?.ok !== true) {
    const message = body?.error || 'Office operation failed'
    logger.error(`Office op ${op} failed for ${userPath}: ${message}`)
    throw { message, statusCode: status === 200 ? 500 : status }
  }
  return body.result
}

export async function editDocument(
  userPath: string,
  operations: Array<Record<string, unknown>>
): Promise<{ fileName: string; results: Array<Record<string, unknown>> }> {
  const resolved = await resolveWorkspaceFile(userPath)

  const ext = path.extname(resolved).toLowerCase()
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    throw { message: 'Unsupported document type', statusCode: 400 }
  }

  let isFile = false
  try {
    const stat = await fs.stat(resolved)
    isFile = stat.isFile()
  } catch {
    isFile = false
  }
  if (!isFile) {
    throw { message: 'File not found', statusCode: 404 }
  }

  const ready = await ensureConverter()
  if (!ready) {
    throw { message: 'Document conversion service is unavailable', statusCode: 503 }
  }

  const { status, body } = await fetchJson(`${CONVERTER_BASE}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: resolved, operations }),
  })

  if (status !== 200 || body?.edited !== true) {
    const message = body?.error || 'Document edit failed'
    logger.error(`Document edit failed for ${userPath}: ${message}`)
    throw { message, statusCode: 500 }
  }

  return { fileName: body.fileName || path.basename(resolved), results: body.results || [] }
}

export async function extractAttachment(
  userPath: string,
  index: number
): Promise<{ data: Buffer; fileName: string; mimeType: string }> {
  const resolved = await resolveWorkspaceFile(userPath)

  let isFile = false
  try {
    const stat = await fs.stat(resolved)
    isFile = stat.isFile()
  } catch {
    isFile = false
  }
  if (!isFile) {
    throw { message: 'File not found', statusCode: 404 }
  }

  const ready = await ensureConverter()
  if (!ready) {
    throw { message: 'Document conversion service is unavailable', statusCode: 503 }
  }

  const res = await fetch(`${CONVERTER_BASE}/attachment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: resolved, index }),
  })

  if (!res.ok) {
    let message = 'Attachment extraction failed'
    try {
      const body = (await res.json()) as { error?: string }
      if (body?.error) message = body.error
    } catch {
      // not JSON
    }
    logger.error(`Attachment extraction failed for ${userPath}: ${message}`)
    throw { message, statusCode: res.status === 404 ? 404 : 500 }
  }

  const data = Buffer.from(await res.arrayBuffer())
  const disposition = res.headers.get('Content-Disposition') || ''
  const fileName = decodeURIComponent(disposition.split("filename*=UTF-8''")[1] || '') || path.basename(resolved)
  const mimeType = res.headers.get('Content-Type') || 'application/octet-stream'
  return { data, fileName, mimeType }
}

export function stopConverter(): void {
  if (converterProcess) {
    converterProcess.kill()
    converterProcess = null
  }
}
