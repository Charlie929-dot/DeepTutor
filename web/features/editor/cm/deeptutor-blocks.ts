import { EditorSelection, RangeSet, StateEffect, StateField, type EditorState } from '@codemirror/state'
import { Decoration, EditorView, WidgetType } from '@codemirror/view'
import type { NoteBlock } from '@/lib/notes-api'
import { blockTrackerField, getSpanForBlockId } from './block-tracker'
import {
  DEEPTUTOR_BLOCK_FENCE_LANG,
  parseDeepTutorBlockJson,
  serializeDeepTutorBlockFence,
} from '../model/document-bridge'
import type { DeepTutorPortalSlot } from '../model/types'

export interface DeepTutorBlockEntry extends DeepTutorPortalSlot {
  from: number
  to: number
}

export const setDeepTutorLiveModeEffect = StateEffect.define<boolean>()

let portalSeq = 0
function nextPortalId(): string {
  portalSeq += 1
  return `dt-portal-${portalSeq}`
}

function createSlotDomNode(blockId: string, portalId: string): HTMLElement {
  const el = document.createElement('div')
  el.className = 'cm-dt-rich-block'
  el.setAttribute('contenteditable', 'false')
  el.setAttribute('data-note-block-id', blockId)
  el.setAttribute('data-dt-portal-id', portalId)
  return el
}

class DeepTutorBlockWidget extends WidgetType {
  constructor(readonly entry: DeepTutorBlockEntry) {
    super()
  }

  override eq(other: DeepTutorBlockWidget): boolean {
    return (
      other.entry.portalId === this.entry.portalId &&
      other.entry.blockId === this.entry.blockId &&
      other.entry.domNode === this.entry.domNode
    )
  }

  override toDOM(): HTMLElement {
    return this.entry.domNode
  }

  override ignoreEvent(): boolean {
    return true
  }
}

function scanDeepTutorBlocks(
  doc: EditorState['doc'],
  previous: DeepTutorBlockEntry[] = []
): DeepTutorBlockEntry[] {
  const prevByBlockId = new Map<string, DeepTutorBlockEntry>()
  for (const item of previous) {
    prevByBlockId.set(item.blockId, item)
  }

  const entries: DeepTutorBlockEntry[] = []
  let lineNo = 1
  const totalLines = doc.lines

  while (lineNo <= totalLines) {
    const line = doc.line(lineNo)
    const openMatch = /^\s*(`{3,}|~{3,})\s*deeptutor-block\s*$/.exec(line.text)
    if (!openMatch) {
      lineNo += 1
      continue
    }

    const fenceChar = openMatch[1][0]
    const fenceLen = openMatch[1].length
    const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`)

    let endLineNo = lineNo + 1
    while (endLineNo <= totalLines && !closeRe.test(doc.line(endLineNo).text)) {
      endLineNo += 1
    }

    if (endLineNo > totalLines) {
      break
    }

    const from = line.from
    const closeLine = doc.line(endLineNo)
    const to = closeLine.to
    const rawText =
      endLineNo > lineNo + 1
        ? doc.sliceString(doc.line(lineNo + 1).from, doc.line(endLineNo - 1).to)
        : ''
    const parsed = parseDeepTutorBlockJson(rawText)
    const blockId = parsed?.id || `dt-block-${lineNo}`
    const reused = prevByBlockId.get(blockId)
    const portalId = reused?.portalId || nextPortalId()
    const domNode = reused?.domNode || createSlotDomNode(blockId, portalId)
    domNode.setAttribute('data-note-block-id', blockId)
    domNode.setAttribute('data-dt-portal-id', portalId)

    entries.push({
      from,
      to,
      portalId,
      blockId,
      payload: parsed ? (parsed as unknown as Record<string, unknown>) : null,
      rawText,
      domNode,
    })

    lineNo = endLineNo + 1
  }

  return entries
}

export interface DeepTutorFieldState {
  live: boolean
  entries: DeepTutorBlockEntry[]
}

export const deepTutorBlocksField = StateField.define<DeepTutorFieldState>({
  create(state) {
    return {
      live: true,
      entries: scanDeepTutorBlocks(state.doc),
    }
  },
  update(value, tr) {
    let live = value.live
    for (const effect of tr.effects) {
      if (effect.is(setDeepTutorLiveModeEffect)) {
        live = effect.value
      }
    }
    if (tr.docChanged) {
      return {
        live,
        entries: scanDeepTutorBlocks(tr.state.doc, value.entries),
      }
    }
    if (live !== value.live) {
      return {
        live,
        entries: value.entries,
      }
    }
    return value
  },
  provide(field) {
    return [
      EditorView.decorations.compute([field], state => {
        const { live, entries } = state.field(field)
        if (!live || !entries.length) return Decoration.none
        return Decoration.set(
          entries.map(entry =>
            Decoration.replace({
              widget: new DeepTutorBlockWidget(entry),
              block: true,
            }).range(entry.from, entry.to)
          ),
          true
        )
      }),
      EditorView.atomicRanges.of(view => {
        const { live, entries } = view.state.field(field)
        if (!live || !entries.length) return RangeSet.empty
        return RangeSet.of(
          entries.map(entry => Decoration.mark({}).range(entry.from, entry.to)),
          true
        )
      }),
    ]
  },
})

export function getDeepTutorPortalSlots(state: EditorState): DeepTutorPortalSlot[] {
  const field = state.field(deepTutorBlocksField, false)
  if (!field || !field.live) return []
  return field.entries.map(({ portalId, blockId, payload, rawText, domNode }) => ({
    portalId,
    blockId,
    payload,
    rawText,
    domNode,
  }))
}

export function updateDeepTutorBlockInView(
  view: EditorView,
  blockId: string,
  payloadOrBlock: NoteBlock | Record<string, unknown>
): boolean {
  const field = view.state.field(deepTutorBlocksField, false)
  if (!field) return false
  const target = field.entries.find(entry => entry.blockId === blockId)
  if (!target) return false

  const nextBlock: NoteBlock = {
    id: blockId,
    type: String((payloadOrBlock as NoteBlock).type || target.payload?.type || 'paragraph'),
    props:
      (payloadOrBlock as NoteBlock).props &&
      typeof (payloadOrBlock as NoteBlock).props === 'object'
        ? (payloadOrBlock as NoteBlock).props
        : ((target.payload?.props as Record<string, unknown>) || {}),
    ...((payloadOrBlock as NoteBlock).content !== undefined
      ? { content: (payloadOrBlock as NoteBlock).content }
      : target.payload?.content !== undefined
        ? { content: target.payload.content }
        : {}),
    children: Array.isArray((payloadOrBlock as NoteBlock).children)
      ? (payloadOrBlock as NoteBlock).children
      : Array.isArray(target.payload?.children)
        ? (target.payload.children as NoteBlock[])
        : [],
  }

  const nextFence = serializeDeepTutorBlockFence(nextBlock)
  const currentSlice = view.state.doc.sliceString(target.from, target.to)
  if (currentSlice === nextFence) return true

  view.dispatch({
    changes: {
      from: target.from,
      to: target.to,
      insert: nextFence,
    },
  })
  return true
}

export function isDeepTutorFenceLine(text: string): boolean {
  return new RegExp(`^\\s*(\`{3,}|~{3,})\\s*${DEEPTUTOR_BLOCK_FENCE_LANG}\\s*$`).test(text)
}

export function insertMarkdownAtBlockInView(
  view: EditorView,
  anchorBlockId: string | null,
  snippet: string,
  mode: 'after' | 'replaceSlash' | 'atCursor' = 'after'
): boolean {
  if (view.state.readOnly) return false
  const doc = view.state.doc

  const replaceLineWithPadding = (lineNo: number): boolean => {
    const line = doc.line(lineNo)
    const needsLeadingBlank =
      lineNo > 1 && doc.line(lineNo - 1).text.trim().length > 0
    const needsTrailingBlank =
      lineNo < doc.lines && doc.line(lineNo + 1).text.trim().length > 0
    const prefix = needsLeadingBlank ? '\n' : ''
    const suffix = needsTrailingBlank ? '\n' : ''
    const insert = `${prefix}${snippet}${suffix}`
    view.dispatch({
      changes: { from: line.from, to: line.to, insert },
      selection: EditorSelection.cursor(line.from + prefix.length + snippet.length),
      scrollIntoView: true,
    })
    return true
  }

  if (mode === 'replaceSlash') {
    const head = view.state.selection.main.head
    const line = doc.lineAt(head)
    if (/^[/、]\S*$/.test(line.text)) {
      return replaceLineWithPadding(line.number)
    }
    return insertMarkdownAtBlockInView(view, anchorBlockId, snippet, 'atCursor')
  }

  if (mode === 'atCursor') {
    const head = view.state.selection.main.head
    const line = doc.lineAt(head)
    if (!line.text.trim() || /^[/、]\S*$/.test(line.text)) {
      return replaceLineWithPadding(line.number)
    }
    const insert = `\n\n${snippet}`
    view.dispatch({
      changes: { from: line.to, to: line.to, insert },
      selection: EditorSelection.cursor(line.to + insert.length),
      scrollIntoView: true,
    })
    return true
  }

  const span = anchorBlockId ? getSpanForBlockId(view.state, anchorBlockId) : null
  if (span) {
    const endLine = doc.line(Math.max(1, Math.min(doc.lines, span.toLine)))
    const insert = `\n\n${snippet}`
    view.dispatch({
      changes: { from: endLine.to, to: endLine.to, insert },
      selection: EditorSelection.cursor(endLine.to + insert.length),
      scrollIntoView: true,
    })
    return true
  }

  if (!doc.toString().trim()) {
    view.dispatch({
      changes: { from: 0, to: doc.length, insert: snippet },
      selection: EditorSelection.cursor(snippet.length),
      scrollIntoView: true,
    })
    return true
  }

  const insert = `\n\n${snippet}`
  const endPos = doc.length
  view.dispatch({
    changes: { from: endPos, to: endPos, insert },
    selection: EditorSelection.cursor(endPos + insert.length),
    scrollIntoView: true,
  })
  return true
}

export function replaceDeepTutorBlockWithMarkdownInView(
  view: EditorView,
  blockId: string,
  markdownSnippet: string
): boolean {
  if (view.state.readOnly) return false
  const field = view.state.field(deepTutorBlocksField, false)
  const target = field?.entries.find(entry => entry.blockId === blockId)
  if (!target) return false
  view.dispatch({
    changes: { from: target.from, to: target.to, insert: markdownSnippet },
    selection: EditorSelection.cursor(target.from + markdownSnippet.length),
    scrollIntoView: true,
  })
  return true
}

export function removeBlockInView(view: EditorView, blockId: string): boolean {
  if (view.state.readOnly) return false
  const doc = view.state.doc
  const field = view.state.field(deepTutorBlocksField, false)
  const entry = field?.entries.find(item => item.blockId === blockId)
  const span = entry ? null : getSpanForBlockId(view.state, blockId)
  if (!entry && !span) return false

  const fromLine = entry ? doc.lineAt(entry.from).number : span!.fromLine
  const toLine = entry ? doc.lineAt(entry.to).number : span!.toLine

  let from = doc.line(Math.max(1, Math.min(doc.lines, fromLine))).from
  let to = doc.line(Math.max(1, Math.min(doc.lines, toLine))).to

  if (from === 0) {
    if (to < doc.length && doc.sliceString(to, to + 1) === '\n') {
      to += 1
      if (to < doc.length && doc.sliceString(to, to + 1) === '\n') {
        to += 1
      }
    }
  } else if (to < doc.length && doc.sliceString(to, to + 1) === '\n') {
    to += 1
    if (
      to < doc.length &&
      doc.sliceString(to, to + 1) === '\n' &&
      fromLine > 1 &&
      !doc.line(fromLine - 1).text.trim()
    ) {
      to += 1
    }
  } else {
    if (from > 0 && doc.sliceString(from - 1, from) === '\n') {
      from -= 1
      if (from > 0 && doc.sliceString(from - 1, from) === '\n') {
        from -= 1
      }
    }
  }

  view.dispatch({
    changes: { from, to, insert: '' },
    selection: EditorSelection.cursor(Math.max(0, from)),
  })
  return true
}

export function moveBlockInView(
  view: EditorView,
  blockId: string,
  direction: 'up' | 'down'
): boolean {
  if (view.state.readOnly) return false
  const track = view.state.field(blockTrackerField, false)
  if (!track || track.spans.length < 2) return false
  const idx = track.spans.findIndex(span => span.block.id === blockId)
  if (idx < 0) return false
  const targetIdx = direction === 'up' ? idx - 1 : idx + 1
  if (targetIdx < 0 || targetIdx >= track.spans.length) return false

  const first = track.spans[Math.min(idx, targetIdx)]
  const second = track.spans[Math.max(idx, targetIdx)]
  const doc = view.state.doc
  const firstFrom = doc.line(first.fromLine).from
  const firstTo = doc.line(first.toLine).to
  const secondFrom = doc.line(second.fromLine).from
  const secondTo = doc.line(second.toLine).to

  const firstText = doc.sliceString(firstFrom, firstTo)
  const middle = doc.sliceString(firstTo, secondFrom)
  const secondText = doc.sliceString(secondFrom, secondTo)
  const replacement = `${secondText}${middle}${firstText}`
  const nextCursor =
    direction === 'up' ? firstFrom : firstFrom + secondText.length + middle.length

  view.dispatch({
    changes: { from: firstFrom, to: secondTo, insert: replacement },
    selection: EditorSelection.cursor(nextCursor),
    scrollIntoView: true,
  })
  return true
}
