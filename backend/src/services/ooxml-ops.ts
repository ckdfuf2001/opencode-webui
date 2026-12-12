import fs from 'node:fs/promises'
import { Presentation } from 'ooxml-core/pptx'
import {
  executeToolWithContext,
  mergePresentationT,
  setElementAnimation,
  type ExecutionContext,
} from 'ooxml-core/pptx/automation'
import { listBuiltinSmartArtLayouts } from 'ooxml-core/pptx/smartart-layouts'
import { resolveWorkspaceFile } from './files'

export interface OoxmlOpSpec {
  name: string
  description: string
  readOnly: boolean
}

export const OOXML_OP_SPECS: OoxmlOpSpec[] = [
  {
    name: 'ppt_add_animation',
    description: 'Add an entrance/exit animation to a slide element (ooxml-core).',
    readOnly: false,
  },
  {
    name: 'ppt_copy_slide_to',
    description: 'Copy one slide into another presentation (ooxml-core merge).',
    readOnly: false,
  },
  {
    name: 'ppt_list_smartart_layouts',
    description: 'List PowerPoint built-in SmartArt layouts.',
    readOnly: true,
  },
]

const executionContext: ExecutionContext = {
  filesystem: {
    readFile: async (filePath) => new Uint8Array(await fs.readFile(filePath)),
    writeFile: async (filePath, data) => {
      await fs.writeFile(filePath, data)
    },
  },
  agentName: 'opencode-webui',
}

async function readArrayBuffer(filePath: string): Promise<ArrayBuffer> {
  const buffer = await fs.readFile(filePath)
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer
}

function numberOrUndefined(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function secondsToMs(value: unknown): number | undefined {
  const number = numberOrUndefined(value)
  return number === undefined ? undefined : Math.round(number * 1000)
}

export async function runOoxmlOp(
  userPath: string,
  op: string,
  params: Record<string, unknown>,
): Promise<unknown | undefined> {
  if (op === 'ppt_list_smartart_layouts') {
    return {
      layouts: listBuiltinSmartArtLayouts().map((entry) => ({
        id: entry.id,
        title: entry.title,
        category: entry.category,
      })),
    }
  }

  if (op === 'ppt_add_animation') {
    const filePath = await resolveWorkspaceFile(userPath)
    const wanted = String(params.element_id ?? params.shape_id ?? params.shape ?? '')
    if (!wanted) throw new Error('shape_id is required')
    const exit = params.exit_effect === true
    const effect = params.effect !== undefined ? String(params.effect) : undefined
    const slideIndex = Math.max(0, (numberOrUndefined(params.slide_index) ?? 1) - 1)
    return executeToolWithContext(filePath, executionContext, (ctx) => {
      const slide = ctx.pptxData.slides[slideIndex]
      if (!slide) throw new Error(`slide index out of range: ${slideIndex + 1}`)
      const elements = slide.elements as Array<{ id?: string; shapeId?: string; name?: string }>
      const lower = wanted.toLowerCase()
      const element =
        elements.find((item) => item.id === wanted || item.shapeId === wanted || item.name === wanted) ??
        elements.find((item) => lower === 'title' && (item.name ?? '').toLowerCase().startsWith('title')) ??
        elements.find((item) => lower === 'content' && (item.name ?? '').toLowerCase().includes('content'))
      if (!element?.id) throw new Error(`element not found: ${wanted}`)
      return setElementAnimation(ctx, {
        slideIndex,
        elementId: element.id,
        entrance: exit ? undefined : effect,
        exit: exit ? effect : undefined,
        durationMs: numberOrUndefined(params.duration_ms) ?? secondsToMs(params.duration),
        delayMs: numberOrUndefined(params.delay_ms) ?? secondsToMs(params.delay),
        order: numberOrUndefined(params.order),
      })
    })
  }

  if (op === 'ppt_copy_slide_to') {
    const sourcePath = await resolveWorkspaceFile(userPath)
    const targetPath = await resolveWorkspaceFile(String(params.target_path ?? ''))
    const source = await Presentation.load(await readArrayBuffer(sourcePath))
    try {
      return await executeToolWithContext(targetPath, executionContext, (ctx) =>
        mergePresentationT(ctx, {
          sourceData: source.data,
          slideIndices: [Math.max(0, (numberOrUndefined(params.slide_index) ?? 1) - 1)],
          insertAt: params.position === undefined ? undefined : Math.max(0, Number(params.position) - 1),
        }),
      )
    } finally {
      source.dispose()
    }
  }

  return undefined
}
