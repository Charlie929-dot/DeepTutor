import {
  deleteMarkupBackward,
  insertNewlineContinueMarkupCommand,
} from '@codemirror/lang-markdown'
import { syntaxTree } from '@codemirror/language'
import {
  EditorSelection,
  RangeSet,
  RangeValue,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
} from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { getBlockIdAtPos } from './block-tracker'
import type {
  EditorBlockAction,
  EditorFormatType,
  EditorSelectionInfo,
} from '../model/types'

const WRAP_PAIRS: Record<string, [string, string]> = {
  '(': ['(', ')'],
  '[': ['[', ']'],
  '{': ['{', '}'],
  '"': ['"', '"'],
  "'": ["'", "'"],
  '`': ['`', '`'],
  '*': ['*', '*'],
  _: ['_', '_'],
  '~': ['~', '~'],
  $: ['$', '$'],
  '=': ['=', '='],
}

const OPEN_CLOSE_BRACKETS: Record<string, string> = {
  '(': ')',
  '[': ']',
  '{': '}',
}
const QUOTE_PAIRS = new Set(['"', "'"])
const SINGLE_MD_PAIRS = new Set(['*', '_', '$'])
const DOUBLE_MD_PAIRS = new Set(['~', '='])
const OPEN_BEFORE_CHARS = new Set([')', ']', '}', ':', ';', '>'])

class ClosePairMarker extends RangeValue {
  override startSide = 1
  override endSide = -1
}
const closePairMarker = new ClosePairMarker()

const setClosePairEffect = StateEffect.define<{
  from: number
  to: number
  replaceOverlap?: boolean
}>({
  map: (val, change) => ({
    from: change.mapPos(val.from, 1),
    to: change.mapPos(val.to, -1),
    replaceOverlap: val.replaceOverlap,
  }),
})

const closePairState = StateField.define<RangeSet<ClosePairMarker>>({
  create: () => RangeSet.empty,
  update(set, tr) {
    let next = set.map(tr.changes)
    for (const effect of tr.effects) {
      if (effect.is(setClosePairEffect) && effect.value.from < effect.value.to) {
        const { from, to, replaceOverlap } = effect.value
        next = next.update({
          ...(replaceOverlap
            ? { filter: (rFrom, rTo) => rTo <= from || rFrom >= to }
            : {}),
          add: [closePairMarker.range(from, to)],
        })
      }
    }
    if (tr.selection && next.size > 0) {
      const maxHead = Math.max(...tr.selection.ranges.map(r => r.head))
      next = next.update({
        filter: (from, to) => maxHead <= to && from < to,
      })
    }
    return next
  },
})

function getTrackedClose(
  state: EditorState,
  pos: number,
  char: string
): { from: number; to: number } | null {
  if (pos >= state.doc.length) return null
  if (state.doc.sliceString(pos, pos + 1) !== char) return null
  let hit: { from: number; to: number } | null = null
  state.field(closePairState).between(pos, pos + 1, (from, to) => {
    if (pos >= from && pos < to) {
      hit = { from, to }
    }
  })
  return hit
}

function isEscapedAt(doc: EditorState['doc'], pos: number): boolean {
  let slashes = 0
  let cursor = pos
  while (cursor > 0 && doc.sliceString(cursor - 1, cursor) === '\\') {
    slashes += 1
    cursor -= 1
  }
  return slashes % 2 === 1
}

function isInsideCodeContext(state: EditorState, pos: number): boolean {
  let node: ReturnType<ReturnType<typeof syntaxTree>['resolveInner']> | null = syntaxTree(
    state
  ).resolveInner(pos, -1)
  while (node) {
    if (
      node.name === 'FencedCode' ||
      node.name === 'InlineCode' ||
      node.name === 'CodeBlock' ||
      node.name === 'CodeText'
    ) {
      return true
    }
    node = node.parent
  }
  return false
}

/**
 * Unified Obsidian-style auto-pairing, selection wrapping, overtype, and
 * paired deletion extension backed by a single `StateField` (`closePairState`)
 * and multi-cursor `changeByRange` transactions.
 */
export const bracketAndWrapExtension: Extension = [
  closePairState,
  EditorView.inputHandler.of((view, from, to, text) => {
    if (view.state.readOnly || view.composing) return false

    const state = view.state
    const doc = state.doc
    const wrapPair = WRAP_PAIRS[text]
    const isTrackedCloseCandidate =
      text === ')' ||
      text === ']' ||
      text === '}' ||
      text === '`' ||
      QUOTE_PAIRS.has(text) ||
      SINGLE_MD_PAIRS.has(text) ||
      DOUBLE_MD_PAIRS.has(text)

    if (!wrapPair && !isTrackedCloseCandidate) return false

    // When all ranges are non-empty, wrap every selected range uniformly
    const ranges = state.selection.ranges
    if (from < to && wrapPair && ranges.every(r => !r.empty)) {
      const tr = state.changeByRange(range => {
        const selected = doc.sliceString(range.from, range.to)
        return {
          changes: {
            from: range.from,
            to: range.to,
            insert: `${wrapPair[0]}${selected}${wrapPair[1]}`,
          },
          range: EditorSelection.range(
            range.from + wrapPair[0].length,
            range.to + wrapPair[0].length
          ),
        }
      })
      view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: 'input.type' }))
      return true
    }

    if (from !== to) return false

    let handledAny = false
    const tr = state.changeByRange(range => {
      if (!range.empty) return { range }
      const pos = range.head
      const prevChar = pos > 0 ? doc.sliceString(pos - 1, pos) : ''
      const prevChar2 = pos > 1 ? doc.sliceString(pos - 2, pos - 1) : ''
      const nextChar = pos < doc.length ? doc.sliceString(pos, pos + 1) : ''
      const inCode = isInsideCodeContext(state, pos)
      const escaped = isEscapedAt(doc, pos)
      const tracked = isTrackedCloseCandidate ? getTrackedClose(state, pos, text) : null

      // 1. Mid-way through overtyping a multi-char closing delimiter (`**bold*|*`, `[[link|]]`)
      if (tracked && pos > tracked.from) {
        handledAny = true
        return { range: EditorSelection.cursor(pos + 1) }
      }

      // 2. Upgrade `[|]` -> `[[|]]` outside code
      if (
        !inCode &&
        !escaped &&
        text === '[' &&
        prevChar === '[' &&
        nextChar === ']' &&
        prevChar2 !== '['
      ) {
        handledAny = true
        return {
          changes: { from: pos, to: pos, insert: '[]' },
          effects: setClosePairEffect.of({
            from: pos + 1,
            to: pos + 3,
            replaceOverlap: true,
          }),
          range: EditorSelection.cursor(pos + 1),
        }
      }

      // 3. Upgrade single Markdown pair (`*|*`, `_|_`, `$|$`) -> double (`**|**`, `__|__`, `$$|$$`)
      if (
        !inCode &&
        !escaped &&
        SINGLE_MD_PAIRS.has(text) &&
        prevChar === text &&
        nextChar === text &&
        prevChar2 !== text &&
        (!tracked || tracked.to - tracked.from === 1)
      ) {
        handledAny = true
        return {
          changes: { from: pos, to: pos, insert: `${text}${text}` },
          effects: setClosePairEffect.of({
            from: pos + 1,
            to: pos + 3,
            replaceOverlap: true,
          }),
          range: EditorSelection.cursor(pos + 1),
        }
      }

      // 4. Triple backtick fence (`` ``| `` -> `` ```|``` ``)
      if (!escaped && text === '`' && prevChar === '`' && prevChar2 === '`' && nextChar !== '`') {
        const lineStart = doc.lineAt(pos).from
        if (pos - 2 === lineStart) {
          handledAny = true
          return {
            changes: { from: pos, to: pos, insert: '````' },
            effects: setClosePairEffect.of({
              from: pos + 1,
              to: pos + 4,
              replaceOverlap: true,
            }),
            range: EditorSelection.cursor(pos + 1),
          }
        }
      }

      // 5. Overtype tracked closing token (`)`, `]`, `}`, `"`, `'`, `` ` ``, `*`, `_`, `$`, `~`, `=`)
      if (tracked) {
        handledAny = true
        return { range: EditorSelection.cursor(pos + 1) }
      }

      if (escaped) return { range }

      // 6. Standard asymmetric brackets (`(`, `[`, `{`)
      const closeBracket = OPEN_CLOSE_BRACKETS[text]
      if (closeBracket) {
        if (!nextChar || /\s/.test(nextChar) || OPEN_BEFORE_CHARS.has(nextChar)) {
          handledAny = true
          return {
            changes: { from: pos, to: pos, insert: `${text}${closeBracket}` },
            effects: setClosePairEffect.of({ from: pos + 1, to: pos + 2 }),
            range: EditorSelection.cursor(pos + 1),
          }
        }
        return { range }
      }

      // 7. Double-prefix Markdown pairs (`~~|~~`, `==|==`) outside code
      if (
        !inCode &&
        DOUBLE_MD_PAIRS.has(text) &&
        prevChar === text &&
        nextChar !== text &&
        prevChar2 !== text
      ) {
        handledAny = true
        return {
          changes: { from: pos, to: pos, insert: `${text}${text}${text}` },
          effects: setClosePairEffect.of({ from: pos + 1, to: pos + 3 }),
          range: EditorSelection.cursor(pos + 1),
        }
      }

      // 8. Quotes, backtick, and single Markdown pairs (`"`, `'`, `` ` ``, `*`, `_`, `$`)
      const isSinglePair =
        QUOTE_PAIRS.has(text) || text === '`' || (!inCode && SINGLE_MD_PAIRS.has(text))
      if (isSinglePair) {
        const prevIsWord = /[\p{L}\p{N}_]/u.test(prevChar)
        const nextIsWord = /[\p{L}\p{N}]/u.test(nextChar)
        if (!prevIsWord && !nextIsWord) {
          handledAny = true
          return {
            changes: { from: pos, to: pos, insert: `${text}${text}` },
            effects: setClosePairEffect.of({ from: pos + 1, to: pos + 2 }),
            range: EditorSelection.cursor(pos + 1),
          }
        }
      }

      return { range }
    })

    if (!handledAny) return false
    view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: 'input.type' }))
    return true
  }),
]

const FORMAT_MARKERS: Record<
  Exclude<EditorFormatType, 'link' | 'clear'>,
  [string, string]
> = {
  strong: ['**', '**'],
  em: ['*', '*'],
  u: ['<u>', '</u>'],
  del: ['~~', '~~'],
  mark: ['==', '=='],
  inline_code: ['`', '`'],
  inline_math: ['$', '$'],
}

function stripInlineFormatting(text: string): string {
  return text
    .replaceAll(/<\/?(?:u|mark)>/gi, '')
    .replace(/\*\*([\s\S]*?)\*\*/g, '$1')
    .replace(/__([\s\S]*?)__/g, '$1')
    .replace(/~~([\s\S]*?)~~/g, '$1')
    .replace(/==([^=\n]+)==/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/_([^_\n]+)_/g, '$1')
    .replace(/\$([^$\n]+)\$/g, '$1')
}

function toggleWrapperRange(
  view: EditorView,
  targetFrom: number,
  targetTo: number,
  prefix: string,
  suffix: string,
  preserveCaretPos: number | null
): void {
  const doc = view.state.doc

  // Check if already wrapped immediately outside target range
  if (
    targetFrom >= prefix.length &&
    targetTo + suffix.length <= doc.length &&
    doc.sliceString(targetFrom - prefix.length, targetFrom) === prefix &&
    doc.sliceString(targetTo, targetTo + suffix.length) === suffix
  ) {
    const nextSel =
      preserveCaretPos !== null
        ? EditorSelection.cursor(Math.max(0, preserveCaretPos - prefix.length))
        : EditorSelection.range(targetFrom - prefix.length, targetTo - prefix.length)
    view.dispatch({
      changes: [
        { from: targetFrom - prefix.length, to: targetFrom, insert: '' },
        { from: targetTo, to: targetTo + suffix.length, insert: '' },
      ],
      selection: nextSel,
    })
    view.focus()
    return
  }

  const targetText = doc.sliceString(targetFrom, targetTo)
  // Check if target range itself includes wrapper
  if (
    targetText.startsWith(prefix) &&
    targetText.endsWith(suffix) &&
    targetText.length >= prefix.length + suffix.length
  ) {
    const inner = targetText.slice(prefix.length, targetText.length - suffix.length)
    const nextSel =
      preserveCaretPos !== null
        ? EditorSelection.cursor(
            Math.max(
              targetFrom,
              Math.min(targetFrom + inner.length, preserveCaretPos - prefix.length)
            )
          )
        : EditorSelection.range(targetFrom, targetFrom + inner.length)
    view.dispatch({
      changes: { from: targetFrom, to: targetTo, insert: inner },
      selection: nextSel,
    })
    view.focus()
    return
  }

  const nextSel =
    preserveCaretPos !== null
      ? EditorSelection.cursor(preserveCaretPos + prefix.length)
      : EditorSelection.range(targetFrom + prefix.length, targetTo + prefix.length)
  view.dispatch({
    changes: { from: targetFrom, to: targetTo, insert: `${prefix}${targetText}${suffix}` },
    selection: nextSel,
  })
  view.focus()
}

export function toggleInlineFormat(view: EditorView, type: EditorFormatType): void {
  if (view.state.readOnly) return
  const sel = view.state.selection.main
  const { from, to, head } = sel
  const doc = view.state.doc

  if (type === 'clear') {
    let targetFrom = from
    let targetTo = to
    if (from === to) {
      const word = view.state.wordAt(head)
      if (word) {
        targetFrom = word.from
        targetTo = word.to
      } else {
        const line = doc.lineAt(head)
        targetFrom = line.from
        targetTo = line.to
      }
    }
    const raw = doc.sliceString(targetFrom, targetTo)
    const cleaned = stripInlineFormatting(raw)
    if (cleaned === raw) return
    view.dispatch({
      changes: { from: targetFrom, to: targetTo, insert: cleaned },
      selection:
        from === to
          ? EditorSelection.cursor(Math.min(targetFrom + cleaned.length, head))
          : EditorSelection.range(targetFrom, targetFrom + cleaned.length),
    })
    view.focus()
    return
  }

  if (type === 'link') {
    applyLink(view, 'https://')
    return
  }

  const [prefix, suffix] = FORMAT_MARKERS[type]

  if (from < to) {
    toggleWrapperRange(view, from, to, prefix, suffix, null)
    return
  }

  // Collapsed cursor directly between empty paired markers `**|**`
  if (
    head >= prefix.length &&
    head + suffix.length <= doc.length &&
    doc.sliceString(head - prefix.length, head) === prefix &&
    doc.sliceString(head, head + suffix.length) === suffix
  ) {
    view.dispatch({
      changes: { from: head - prefix.length, to: head + suffix.length, insert: '' },
      selection: EditorSelection.cursor(head - prefix.length),
    })
    view.focus()
    return
  }

  // Word under cursor
  const word = view.state.wordAt(head)
  if (word && word.from < word.to) {
    toggleWrapperRange(view, word.from, word.to, prefix, suffix, head)
    return
  }

  // Empty spot: insert marker pair and place caret inside
  view.dispatch({
    changes: { from: head, to: head, insert: `${prefix}${suffix}` },
    selection: EditorSelection.cursor(head + prefix.length),
  })
  view.focus()
}

export function applyLink(
  view: EditorView,
  href: string,
  customLabel?: string
): void {
  if (view.state.readOnly) return
  const sel = view.state.selection.main
  if (sel.from < sel.to) {
    const selected = view.state.doc.sliceString(sel.from, sel.to)
    const label = customLabel !== undefined ? customLabel || href : selected || href
    const insert = `[${label}](${href})`
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: EditorSelection.cursor(sel.from + insert.length),
    })
    view.focus()
    return
  }

  const existingLink = getLinkAtPos(view.state, sel.head)
  if (existingLink) {
    const label = customLabel !== undefined ? customLabel || href : existingLink.label || href
    const insert = `[${label}](${href})`
    view.dispatch({
      changes: { from: existingLink.from, to: existingLink.to, insert },
      selection: EditorSelection.cursor(existingLink.from + insert.length),
    })
    view.focus()
    return
  }

  const word = view.state.wordAt(sel.head)
  if (word && word.from < word.to) {
    const wordText = view.state.doc.sliceString(word.from, word.to)
    const label = customLabel !== undefined ? customLabel || href : wordText
    const insert = `[${label}](${href})`
    view.dispatch({
      changes: { from: word.from, to: word.to, insert },
      selection: EditorSelection.cursor(word.from + insert.length),
    })
    view.focus()
    return
  }

  const label = customLabel !== undefined ? customLabel : href === 'https://' ? '' : href
  const insert = `[${label}](${href})`
  const caretOffset = label ? insert.length : 1
  view.dispatch({
    changes: { from: sel.head, to: sel.head, insert },
    selection: EditorSelection.cursor(sel.head + caretOffset),
  })
  view.focus()
}

const LINE_ACTION_PREFIX_MATCHERS: Partial<Record<EditorBlockAction, RegExp>> = {
  'heading-1': /^#\s/,
  'heading-2': /^##\s/,
  'heading-3': /^###\s/,
  'heading-4': /^####\s/,
  'heading-5': /^#####\s/,
  'heading-6': /^######\s/,
  'bullet-list': /^\s*[-*+]\s+(?!\[[ xX]\])/,
  'order-list': /^\s*\d+[.)]\s+/,
  'task-list': /^\s*[-*+]\s+\[[ xX]\]\s+/,
  'block-quote': /^\s*>\s?/,
}

const STRIP_LINE_PREFIX_RE =
  /^\s*(?:#{1,6}\s+|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/

export function actionToMarkdownSnippet(action: EditorBlockAction): string {
  switch (action) {
    case 'heading-1':
      return '# '
    case 'heading-2':
      return '## '
    case 'heading-3':
      return '### '
    case 'heading-4':
      return '#### '
    case 'heading-5':
      return '##### '
    case 'heading-6':
      return '###### '
    case 'bullet-list':
      return '- '
    case 'order-list':
      return '1. '
    case 'task-list':
      return '- [ ] '
    case 'block-quote':
      return '> '
    case 'callout':
      return '> [!note] Note\n> '
    case 'code-block':
      return '```\n\n```'
    case 'math-block':
      return '$$\n\n$$'
    case 'mermaid':
      return '```mermaid\nflowchart TD\n  A[Start] --> B[End]\n```'
    case 'table':
      return '| Column 1 | Column 2 |\n| --- | --- |\n|  |  |'
    case 'thematic-break':
      return '---'
    case 'paragraph':
    default:
      return ''
  }
}

export function transformActiveBlock(view: EditorView, action: EditorBlockAction): void {
  if (view.state.readOnly) return
  const doc = view.state.doc
  const sel = view.state.selection.main
  const startLineNo = doc.lineAt(sel.from).number
  const endPos = sel.to > sel.from && doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to
  const endLineNo = Math.max(startLineNo, doc.lineAt(endPos).number)

  if (action === 'footnote') {
    const fullText = doc.toString()
    let maxNum = 0
    for (const match of fullText.matchAll(/\[\^(\d+)\]/g)) {
      const n = Number(match[1])
      if (Number.isFinite(n) && n > maxNum) maxNum = n
    }
    const nextNum = maxNum + 1
    const refMarker = `[^${nextNum}]`
    const defText = `\n\n[^${nextNum}]: `
    const insertAtEnd = doc.length
    view.dispatch({
      changes: [
        { from: sel.head, to: sel.head, insert: refMarker },
        { from: insertAtEnd, to: insertAtEnd, insert: defText },
      ],
      selection: EditorSelection.cursor(insertAtEnd + refMarker.length + defText.length),
    })
    view.focus()
    return
  }

  if (action === 'callout') {
    const firstLine = doc.line(startLineNo)
    const lastLine = doc.line(endLineNo)
    const bodyLines: string[] = []
    for (let ln = startLineNo; ln <= endLineNo; ln += 1) {
      const cleaned = doc
        .line(ln)
        .text.replace(/^[/、]\S*$/, '')
        .replace(/^\s*>\s?/, '')
      if (cleaned) bodyLines.push(`> ${cleaned}`)
    }
    const snippet =
      bodyLines.length > 0
        ? `> [!note] Note\n${bodyLines.join('\n')}`
        : '> [!note] Note\n> '
    view.dispatch({
      changes: { from: firstLine.from, to: lastLine.to, insert: snippet },
      selection: EditorSelection.cursor(firstLine.from + snippet.length),
    })
    view.focus()
    return
  }

  const prefixMatcher = LINE_ACTION_PREFIX_MATCHERS[action]
  if (prefixMatcher || action === 'paragraph') {
    const targetLines = Array.from(
      { length: endLineNo - startLineNo + 1 },
      (_, idx) => doc.line(startLineNo + idx)
    )
    const shouldToggleOff =
      action !== 'paragraph' &&
      Boolean(prefixMatcher) &&
      targetLines.every(l => prefixMatcher!.test(l.text))

    const nextLines = targetLines.map((l, idx) => {
      const strippedSlash =
        targetLines.length === 1 ? l.text.replace(/^[/、]\S*$/, '') : l.text
      const clean = strippedSlash.replace(STRIP_LINE_PREFIX_RE, '').trimEnd()
      if (shouldToggleOff || action === 'paragraph') {
        return clean
      }
      const prefix =
        action === 'order-list' ? `${idx + 1}. ` : actionToMarkdownSnippet(action)
      return `${prefix}${clean}`
    })

    const firstFrom = targetLines[0].from
    const lastTo = targetLines[targetLines.length - 1].to
    const replacement = nextLines.join('\n')
    view.dispatch({
      changes: { from: firstFrom, to: lastTo, insert: replacement },
      selection:
        targetLines.length > 1
          ? EditorSelection.range(firstFrom, firstFrom + replacement.length)
          : EditorSelection.cursor(firstFrom + replacement.length),
    })
    view.focus()
    return
  }

  const line = doc.lineAt(sel.head)
  const replacement = actionToMarkdownSnippet(action)
  const cursorOffset =
    action === 'code-block'
      ? 4
      : action === 'math-block'
        ? 3
        : replacement.length
  view.dispatch({
    changes: { from: line.from, to: line.to, insert: replacement },
    selection: EditorSelection.cursor(line.from + cursorOffset),
  })
  view.focus()
}

export function toggleTaskCheckboxOnActiveLines(view: EditorView): void {
  if (view.state.readOnly) return
  const doc = view.state.doc
  const sel = view.state.selection.main
  const startLineNo = doc.lineAt(sel.from).number
  const endPos = sel.to > sel.from && doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to
  const endLineNo = Math.max(startLineNo, doc.lineAt(endPos).number)

  const lines = Array.from(
    { length: endLineNo - startLineNo + 1 },
    (_, idx) => doc.line(startLineNo + idx)
  )
  const nextLines = lines.map(l => {
    const uncheckedMatch = /^(\s*[-*+]\s+)\[ \](\s+.*)$/.exec(l.text)
    if (uncheckedMatch) return `${uncheckedMatch[1]}[x]${uncheckedMatch[2]}`
    const checkedMatch = /^(\s*[-*+]\s+)\[[xX]\](\s+.*)$/.exec(l.text)
    if (checkedMatch) return `${checkedMatch[1]}[ ]${checkedMatch[2]}`
    const clean = l.text.replace(STRIP_LINE_PREFIX_RE, '').trimEnd()
    return `- [ ] ${clean}`
  })

  const firstFrom = lines[0].from
  const lastTo = lines[lines.length - 1].to
  const replacement = nextLines.join('\n')
  view.dispatch({
    changes: { from: firstFrom, to: lastTo, insert: replacement },
    selection: EditorSelection.cursor(firstFrom + replacement.length),
  })
  view.focus()
}

export interface HeadingSectionInfo {
  level: number
  title: string
  lineFrom: number
  lineTo: number
  titleFrom: number
  titleTo: number
  sectionFrom: number
  sectionTo: number
}

export function getHeadingSectionRange(
  state: EditorState,
  pos: number
): HeadingSectionInfo | null {
  const doc = state.doc
  const line = doc.lineAt(Math.max(0, Math.min(pos, doc.length)))
  const match = /^(#{1,6})\s+(.*)$/.exec(line.text)
  if (!match) return null
  const level = match[1].length
  const title = match[2].trim()
  const titleOffset = match[1].length + 1
  const titleFrom = Math.min(line.to, line.from + titleOffset)
  const titleTo = line.to

  let sectionEndLineNo = doc.lines
  for (let ln = line.number + 1; ln <= doc.lines; ln += 1) {
    const candidate = doc.line(ln).text
    const headingMatch = /^(#{1,6})\s+/.exec(candidate)
    if (headingMatch && headingMatch[1].length <= level) {
      sectionEndLineNo = ln - 1
      break
    }
  }
  const sectionTo = doc.line(Math.max(line.number, sectionEndLineNo)).to

  return {
    level,
    title,
    lineFrom: line.from,
    lineTo: line.to,
    titleFrom,
    titleTo,
    sectionFrom: line.from,
    sectionTo,
  }
}

export interface LinkRangeInfo {
  label: string
  href: string
  from: number
  to: number
}

export function getLinkAtPos(state: EditorState, pos: number): LinkRangeInfo | null {
  const safePos = Math.max(0, Math.min(pos, state.doc.length))
  const tree = syntaxTree(state)
  let found: LinkRangeInfo | null = null
  tree.iterate({
    from: safePos,
    to: safePos,
    enter(node) {
      if (node.name === 'Link') {
        const urlNode = node.node.getChild('URL')
        const href = urlNode ? state.doc.sliceString(urlNode.from, urlNode.to) : ''
        const raw = state.doc.sliceString(node.from, node.to)
        const labelMatch = /^\[([^\]]*)\]/.exec(raw)
        found = {
          label: labelMatch ? labelMatch[1] : raw,
          href,
          from: node.from,
          to: node.to,
        }
        return false
      }
    },
  })
  return found
}

export function getActiveBlockKind(state: EditorState, pos: number): EditorBlockAction {
  const doc = state.doc
  const line = doc.lineAt(Math.max(0, Math.min(pos, doc.length)))
  const text = line.text
  const hMatch = /^(#{1,6})\s/.exec(text)
  if (hMatch) {
    return `heading-${hMatch[1].length}` as EditorBlockAction
  }
  if (/^\s*>\s*\[![A-Za-z0-9_-]+\]/.test(text)) return 'callout'
  if (/^\s*>\s?/.test(text)) return 'block-quote'
  if (/^\s*[-*+]\s+\[[ xX]\]\s/.test(text)) return 'task-list'
  if (/^\s*[-*+]\s/.test(text)) return 'bullet-list'
  if (/^\s*\d+[.)]\s/.test(text)) return 'order-list'
  return 'paragraph'
}

export function getActiveInlineFormats(
  state: EditorState,
  from: number,
  to: number
): string[] {
  const formats = new Set<string>()
  const tree = syntaxTree(state)
  tree.iterate({
    from,
    to,
    enter(node) {
      if (node.name === 'StrongEmphasis') formats.add('strong')
      else if (node.name === 'Emphasis') formats.add('em')
      else if (node.name === 'Strikethrough') formats.add('del')
      else if (node.name === 'InlineCode') formats.add('inline_code')
      else if (node.name === 'Link') formats.add('link')
    },
  })

  const rawSlice = state.doc.sliceString(
    Math.max(0, from - 6),
    Math.min(state.doc.length, to + 7)
  )
  if (/<u>[\s\S]*<\/u>/i.test(rawSlice)) formats.add('u')
  if (/<mark>[\s\S]*<\/mark>|==[^=\n]+==/i.test(rawSlice)) formats.add('mark')
  if (/\$[^$\n]+\$/.test(rawSlice)) formats.add('inline_math')
  return [...formats]
}

export function completePageLinkInView(
  view: EditorView,
  title: string,
  href: string
): void {
  if (view.state.readOnly) return
  const head = view.state.selection.main.head
  const line = view.state.doc.lineAt(head)
  const relOffset = head - line.from
  const before = line.text.slice(0, relOffset)
  const rawAfter = line.text.slice(relOffset)
  const trailingBracketMatch = /^(?:\]\s*\]|\])/.exec(rawAfter)
  const extraDelete = trailingBracketMatch ? trailingBracketMatch[0].length : 0

  const match = /\[\[([^\[\]\n]*)$/.exec(before)
  const insertion = `[${title}](${href}) `
  if (!match) {
    view.dispatch({
      changes: { from: head, to: head + extraDelete, insert: insertion },
      selection: EditorSelection.cursor(head + insertion.length),
    })
  } else {
    const triggerFrom = head - match[0].length
    view.dispatch({
      changes: { from: triggerFrom, to: head + extraDelete, insert: insertion },
      selection: EditorSelection.cursor(triggerFrom + insertion.length),
    })
  }
  view.focus()
}

export function consumeAtTriggerInView(view: EditorView, replacement = ''): void {
  if (view.state.readOnly) return
  const head = view.state.selection.main.head
  const line = view.state.doc.lineAt(head)
  const before = line.text.slice(0, head - line.from)
  const match = /(?:^|\s)(@[^\s\n]*)$/.exec(before)

  if (match) {
    const atFrom = head - match[1].length
    view.dispatch({
      changes: { from: atFrom, to: head, insert: replacement },
      selection: EditorSelection.cursor(atFrom + replacement.length),
    })
  } else if (replacement) {
    view.dispatch({
      changes: { from: head, to: head, insert: replacement },
      selection: EditorSelection.cursor(head + replacement.length),
    })
  }
  view.focus()
}

export function insertInlineTextInView(view: EditorView, snippet: string): void {
  if (view.state.readOnly) return
  const sel = view.state.selection.main
  const line = view.state.doc.lineAt(sel.head)
  if (/^[/、]\S*$/.test(line.text)) {
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: snippet },
      selection: EditorSelection.cursor(line.from + snippet.length),
    })
  } else {
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: snippet },
      selection: EditorSelection.cursor(sel.from + snippet.length),
    })
  }
  view.focus()
}

export function insertImageMarkdownInView(
  view: EditorView,
  alt: string,
  url: string
): void {
  if (view.state.readOnly) return
  const snippet = `![${alt}](${url})`
  const head = view.state.selection.main.head
  const line = view.state.doc.lineAt(head)
  const cleanCur = line.text.replace(/^[/、]\S*$/, '').trim()
  if (!cleanCur) {
    view.dispatch({
      changes: { from: line.from, to: line.to, insert: snippet },
      selection: EditorSelection.cursor(line.from + snippet.length),
    })
  } else {
    const insert = `\n\n${snippet}`
    view.dispatch({
      changes: { from: line.to, to: line.to, insert },
      selection: EditorSelection.cursor(line.to + insert.length),
    })
  }
  view.focus()
}

export function getCaretRect(view: EditorView, pos?: number): DOMRect {
  const targetPos = pos ?? view.state.selection.main.head
  try {
    const coords = view.coordsAtPos(targetPos)
    if (coords) {
      return new DOMRect(
        coords.left,
        coords.top,
        Math.max(1, coords.right - coords.left),
        Math.max(18, coords.bottom - coords.top)
      )
    }
  } catch {
    /* ignore coordsAtPos errors in jsdom */
  }
  return view.dom.getBoundingClientRect()
}

export function getSelectionInfoFromView(view: EditorView): EditorSelectionInfo | null {
  const sel = view.state.selection.main
  if (sel.empty || view.state.readOnly) return null

  const text = view.state.doc.sliceString(sel.from, sel.to).trim()
  if (!text) return null

  let rect: DOMRect
  try {
    const startCoords = view.coordsAtPos(sel.from)
    const endCoords = view.coordsAtPos(sel.to)
    if (startCoords && endCoords) {
      const left = Math.min(startCoords.left, endCoords.left)
      const right = Math.max(startCoords.right, endCoords.right)
      const top = Math.min(startCoords.top, endCoords.top)
      const bottom = Math.max(startCoords.bottom, endCoords.bottom)
      rect = new DOMRect(left, top, Math.max(1, right - left), Math.max(18, bottom - top))
    } else {
      rect = getCaretRect(view, sel.from)
    }
  } catch {
    rect = view.dom.getBoundingClientRect()
  }

  const formats = getActiveInlineFormats(view.state, sel.from, sel.to)
  const linkInfo = getLinkAtPos(view.state, sel.from)
  const isLink = Boolean(linkInfo) || formats.includes('link')
  const linkHref = linkInfo?.href ?? ''

  return {
    blockId: getBlockIdAtPos(view.state, sel.from),
    text,
    from: sel.from,
    to: sel.to,
    rect,
    formats,
    isLink,
    linkHref,
  }
}

const continueMarkdownListOrNewline = insertNewlineContinueMarkupCommand({
  nonTightLists: false,
})

const EMPTY_PAIR_TOKENS: ReadonlyArray<[string, string]> = [
  ['**', '**'],
  ['__', '__'],
  ['~~', '~~'],
  ['==', '=='],
  ['$$', '$$'],
  ['[[', ']]'],
  ['*', '*'],
  ['_', '_'],
  ['$', '$'],
  ['`', '`'],
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
  ['"', '"'],
  ["'", "'"],
]

function deleteEmptyMarkdownPairBackward(view: EditorView): boolean {
  if (view.state.readOnly) return false
  const state = view.state
  const doc = state.doc
  let deletedAny = false

  const tr = state.changeByRange(range => {
    if (!range.empty) return { range }
    const pos = range.head
    for (const [open, close] of EMPTY_PAIR_TOKENS) {
      if (
        pos >= open.length &&
        pos + close.length <= doc.length &&
        doc.sliceString(pos - open.length, pos) === open &&
        doc.sliceString(pos, pos + close.length) === close
      ) {
        deletedAny = true
        return {
          changes: { from: pos - open.length, to: pos + close.length, insert: '' },
          range: EditorSelection.cursor(pos - open.length),
        }
      }
    }
    return { range }
  })

  if (deletedAny) {
    view.dispatch(state.update(tr, { scrollIntoView: true, userEvent: 'delete.backward' }))
    return true
  }

  return deleteMarkupBackward(view)
}

export function createMarkdownKeymap(): Extension {
  const headingBindings = ([1, 2, 3, 4, 5, 6] as const).map(level => ({
    key: `Mod-${level}`,
    run: (view: EditorView) => {
      if (view.state.readOnly) return false
      transformActiveBlock(view, `heading-${level}` as EditorBlockAction)
      return true
    },
  }))

  return keymap.of([
    { key: 'Enter', run: continueMarkdownListOrNewline },
    { key: 'Backspace', run: deleteEmptyMarkdownPairBackward },
    {
      key: 'Mod-b',
      run: view => {
        if (view.state.readOnly) return false
        toggleInlineFormat(view, 'strong')
        return true
      },
    },
    {
      key: 'Mod-i',
      run: view => {
        if (view.state.readOnly) return false
        toggleInlineFormat(view, 'em')
        return true
      },
    },
    {
      key: 'Mod-u',
      run: view => {
        if (view.state.readOnly) return false
        toggleInlineFormat(view, 'u')
        return true
      },
    },
    {
      key: 'Mod-`',
      run: view => {
        if (view.state.readOnly) return false
        toggleInlineFormat(view, 'inline_code')
        return true
      },
    },
    {
      key: 'Mod-Shift-s',
      run: view => {
        if (view.state.readOnly) return false
        toggleInlineFormat(view, 'del')
        return true
      },
    },
    {
      key: 'Mod-Shift-h',
      run: view => {
        if (view.state.readOnly) return false
        toggleInlineFormat(view, 'mark')
        return true
      },
    },
    {
      key: 'Mod-k',
      run: view => {
        if (view.state.readOnly) return false
        toggleInlineFormat(view, 'link')
        return true
      },
    },
    {
      key: 'Mod-l',
      run: view => {
        if (view.state.readOnly) return false
        toggleTaskCheckboxOnActiveLines(view)
        return true
      },
    },
    {
      key: 'Mod-0',
      run: view => {
        if (view.state.readOnly) return false
        transformActiveBlock(view, 'paragraph')
        return true
      },
    },
    ...headingBindings,
  ])
}
