import { markdownLanguage } from '@codemirror/lang-markdown'
import { ensureSyntaxTree, foldService, syntaxTree } from '@codemirror/language'
import {
  EditorSelection,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  keymap,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view'
import { getSpanForBlockId, getBlockIdAtPos } from './block-tracker'
import { getHeadingSectionRange } from './brackets-and-commands'
import { isDeepTutorFenceLine } from './deeptutor-blocks'
import {
  BulletMarkerWidget,
  CalloutWidget,
  CodeBlockToolbarWidget,
  HrWidget,
  ImageWidget,
  MathWidget,
  MermaidWidget,
  TableWidget,
  TaskCheckboxWidget,
} from './widgets'

function getMarkdownTree(state: EditorState) {
  const ensured = ensureSyntaxTree(state, state.doc.length, 50)
  if (ensured && (ensured.length > 0 || state.doc.length === 0)) {
    return ensured
  }
  const current = syntaxTree(state)
  if (current.length > 0 || state.doc.length === 0) {
    return current
  }
  return markdownLanguage.parser.parse(state.doc.toString())
}

function inRanges(ranges: { from: number; to: number }[], from: number, to: number): boolean {
  for (const r of ranges) {
    if (from < r.to && to > r.from) return true
  }
  return false
}

export const markdownFoldService = foldService.of((state, lineStart, lineEnd) => {
  const heading = getHeadingSectionRange(state, lineStart)
  if (heading && heading.sectionTo > lineEnd) {
    return { from: lineEnd, to: heading.sectionTo }
  }

  let fenceFold: { from: number; to: number } | null = null
  const tree = getMarkdownTree(state)
  tree.iterate({
    from: lineStart,
    to: lineEnd,
    enter(node) {
      if (node.name === 'FencedCode' && node.from >= lineStart && node.to > lineEnd) {
        fenceFold = { from: lineEnd, to: node.to }
        return false
      }
    },
  })
  return fenceFold
})

export const setMouseSelectingEffect = StateEffect.define<boolean>()

export const mouseSelectingField = StateField.define<boolean>({
  create() {
    return false
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setMouseSelectingEffect)) {
        return effect.value
      }
    }
    return value
  },
})

export const mouseSelectionTracker = ViewPlugin.fromClass(
  class {
    private active = false

    private readonly handleMouseDown = (event: MouseEvent) => {
      if (event.button !== 0) return
      const target = event.target as HTMLElement | null
      if (!target || !this.view.contentDOM.contains(target)) return
      if (!this.active) {
        this.active = true
        this.view.dispatch({ effects: setMouseSelectingEffect.of(true) })
      }
      window.addEventListener('mouseup', this.handleMouseEnd, { once: true })
      window.addEventListener('pointerup', this.handleMouseEnd, { once: true })
      window.addEventListener('blur', this.handleMouseEnd, { once: true })
    }

    private readonly handleMouseEnd = () => {
      window.removeEventListener('mouseup', this.handleMouseEnd)
      window.removeEventListener('pointerup', this.handleMouseEnd)
      window.removeEventListener('blur', this.handleMouseEnd)
      if (!this.active) return
      this.active = false
      if (this.view.dom.isConnected) {
        this.view.dispatch({ effects: setMouseSelectingEffect.of(false) })
      }
    }

    constructor(readonly view: EditorView) {
      this.view.dom.addEventListener('mousedown', this.handleMouseDown)
    }

    destroy() {
      this.view.dom.removeEventListener('mousedown', this.handleMouseDown)
      window.removeEventListener('mouseup', this.handleMouseEnd)
      window.removeEventListener('pointerup', this.handleMouseEnd)
      window.removeEventListener('blur', this.handleMouseEnd)
    }
  }
)

function selectionTouches(state: EditorState, from: number, to: number): boolean {
  if (state.readOnly) return false
  for (const range of state.selection.ranges) {
    if (range.from <= to && range.to >= from) {
      return true
    }
  }
  return false
}

type MarkdownSyntaxNode = ReturnType<ReturnType<typeof getMarkdownTree>['resolve']>

function extractImageInfo(
  doc: EditorState['doc'],
  node: MarkdownSyntaxNode
): { alt: string; url: string } | null {
  const urlNode = node.getChild('URL')
  const url = urlNode ? doc.sliceString(urlNode.from, urlNode.to) : ''
  if (!url) return null
  const marks = node.getChildren('LinkMark')
  const openMark = marks[0]
  const closeBracketMark = marks.find(m => doc.sliceString(m.from, m.to) === ']')
  const alt =
    openMark && closeBracketMark && closeBracketMark.from >= openMark.to
      ? doc.sliceString(openMark.to, closeBracketMark.from)
      : ''
  return { alt, url }
}

function isStandaloneImageLine(
  doc: EditorState['doc'],
  from: number,
  to: number
): { from: number; to: number } | null {
  const startLine = doc.lineAt(from)
  const endLine = doc.lineAt(to)
  if (startLine.number !== endLine.number) return null
  if (
    doc.sliceString(startLine.from, from).trim() ||
    doc.sliceString(to, endLine.to).trim()
  ) {
    return null
  }
  return { from: startLine.from, to: endLine.to }
}

function parseTableLineCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i += 1
    } else if (trimmed[i] === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += trimmed[i]
    }
  }
  cells.push(current.trim())
  return cells
}

interface BlockDecoEntry {
  from: number
  to: number
  deco: Decoration
}

function buildBlockLivePreviewDecorations(state: EditorState): DecorationSet {
  const doc = state.doc
  const tree = getMarkdownTree(state)
  const items: BlockDecoEntry[] = []
  const protectedRanges: { from: number; to: number }[] = []

  tree.iterate({
    enter(node) {
      const name = node.name

      if (name === 'FencedCode') {
        protectedRanges.push({ from: node.from, to: node.to })
        const startLine = doc.lineAt(node.from)
        const endLine = doc.lineAt(node.to)
        if (isDeepTutorFenceLine(startLine.text)) {
          return false
        }
        const infoNode = node.node.getChild('CodeInfo')
        const lang = infoNode ? doc.sliceString(infoNode.from, infoNode.to).trim().toLowerCase() : ''
        const marks = node.node.getChildren('CodeMark')
        if (lang === 'mermaid' && marks.length >= 2) {
          if (!selectionTouches(state, node.from, node.to)) {
            const code =
              endLine.number > startLine.number + 1
                ? doc.sliceString(
                    doc.line(startLine.number + 1).from,
                    doc.line(endLine.number - 1).to
                  )
                : ''
            items.push({
              from: node.from,
              to: node.to,
              deco: Decoration.replace({
                widget: new MermaidWidget(
                  code,
                  Math.min(startLine.to + 1, endLine.from)
                ),
                block: true,
              }),
            })
          }
        }
        return false
      }

      if (name === 'CodeBlock') {
        protectedRanges.push({ from: node.from, to: node.to })
        return false
      }

      if (name === 'Table') {
        protectedRanges.push({ from: node.from, to: node.to })
        if (!selectionTouches(state, node.from, node.to)) {
          const rows: string[][] = []
          let child = node.node.firstChild
          while (child) {
            if (child.name === 'TableHeader' || child.name === 'TableRow') {
              rows.push(parseTableLineCells(doc.lineAt(child.from).text))
            }
            child = child.nextSibling
          }
          if (rows.length > 0) {
            items.push({
              from: node.from,
              to: node.to,
              deco: Decoration.replace({
                widget: new TableWidget(rows, node.from),
                block: true,
              }),
            })
          }
        }
        return false
      }

      if (name === 'HorizontalRule') {
        protectedRanges.push({ from: node.from, to: node.to })
        if (!selectionTouches(state, node.from, node.to)) {
          items.push({
            from: node.from,
            to: node.to,
            deco: Decoration.replace({
              widget: new HrWidget(),
              block: true,
            }),
          })
        }
        return false
      }

      if (name === 'Blockquote') {
        const firstLine = doc.lineAt(node.from)
        const calloutMatch =
          /^\s*>\s*\[!([A-Za-z0-9_-]+)\]([+-])?(?:\s+(.*))?$/.exec(firstLine.text)
        if (calloutMatch) {
          protectedRanges.push({ from: node.from, to: node.to })
          if (!selectionTouches(state, node.from, node.to)) {
            const endLineNo = doc.lineAt(node.to).number
            const bodyLines: string[] = []
            for (let ln = firstLine.number + 1; ln <= endLineNo; ln += 1) {
              bodyLines.push(doc.line(ln).text.replace(/^\s*>\s?/, ''))
            }
            items.push({
              from: node.from,
              to: node.to,
              deco: Decoration.replace({
                widget: new CalloutWidget(
                  calloutMatch[1],
                  calloutMatch[3] || '',
                  bodyLines,
                  node.from
                ),
                block: true,
              }),
            })
          }
          return false
        }
      }

      if (name === 'Image') {
        const lineRange = isStandaloneImageLine(doc, node.from, node.to)
        if (!lineRange) return false
        const info = extractImageInfo(doc, node.node)
        if (!info) return false
        protectedRanges.push({ from: lineRange.from, to: lineRange.to })
        if (!selectionTouches(state, lineRange.from, lineRange.to)) {
          items.push({
            from: lineRange.from,
            to: lineRange.to,
            deco: Decoration.replace({
              widget: new ImageWidget(info.alt, info.url, node.from, false),
              block: true,
            }),
          })
        } else {
          items.push({
            from: lineRange.to,
            to: lineRange.to,
            deco: Decoration.widget({
              widget: new ImageWidget(info.alt, info.url, node.from, false),
              block: true,
              side: 1,
            }),
          })
        }
        return false
      }
    },
  })

  // Block math $$...$$ (no native CommonMark/Lezer node) outside code/table/callout ranges
  const totalLines = doc.lines
  let lineNo = 1
  while (lineNo <= totalLines) {
    const line = doc.line(lineNo)
    if (inRanges(protectedRanges, line.from, line.to)) {
      lineNo += 1
      continue
    }

    const singleMath = /^\s*\$\$(.+?)\$\$\s*$/.exec(line.text)
    if (singleMath) {
      const editPos = line.from + 2
      if (!selectionTouches(state, line.from, line.to)) {
        items.push({
          from: line.from,
          to: line.to,
          deco: Decoration.replace({
            widget: new MathWidget(singleMath[1], true, editPos),
            block: true,
          }),
        })
      } else {
        items.push({
          from: line.to,
          to: line.to,
          deco: Decoration.widget({
            widget: new MathWidget(singleMath[1], true, editPos),
            block: true,
            side: 1,
          }),
        })
      }
      lineNo += 1
      continue
    }

    if (/^\s*\$\$\s*$/.test(line.text)) {
      let endLineNo = lineNo + 1
      while (
        endLineNo <= totalLines &&
        !/^\s*\$\$\s*$/.test(doc.line(endLineNo).text) &&
        !inRanges(protectedRanges, doc.line(endLineNo).from, doc.line(endLineNo).to)
      ) {
        endLineNo += 1
      }
      if (endLineNo <= totalLines && /^\s*\$\$\s*$/.test(doc.line(endLineNo).text)) {
        const endLine = doc.line(endLineNo)
        const formula =
          endLineNo > lineNo + 1
            ? doc.sliceString(doc.line(lineNo + 1).from, doc.line(endLineNo - 1).to)
            : ''
        const editPos = Math.min(line.to + 1, endLine.from)
        if (!selectionTouches(state, line.from, endLine.to)) {
          items.push({
            from: line.from,
            to: endLine.to,
            deco: Decoration.replace({
              widget: new MathWidget(formula, true, editPos),
              block: true,
            }),
          })
        } else {
          items.push({
            from: endLine.to,
            to: endLine.to,
            deco: Decoration.widget({
              widget: new MathWidget(formula, true, editPos),
              block: true,
              side: 1,
            }),
          })
        }
        lineNo = endLineNo + 1
        continue
      }
    }

    lineNo += 1
  }

  items.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to)
  const builder = new RangeSetBuilder<Decoration>()
  let lastTo = -1
  for (const item of items) {
    if (item.from < lastTo) continue
    builder.add(item.from, item.to, item.deco)
    lastTo = item.to
  }
  return builder.finish()
}

export const livePreviewBlockField = StateField.define<DecorationSet>({
  create(state) {
    return buildBlockLivePreviewDecorations(state)
  },
  update(value, tr) {
    const mouseSelecting = tr.state.field(mouseSelectingField, false)
    const mouseSelectingChanged = tr.effects.some(effect =>
      effect.is(setMouseSelectingEffect)
    )
    if (mouseSelecting && !tr.docChanged) {
      return value
    }
    if (
      tr.docChanged ||
      tr.selection ||
      mouseSelectingChanged ||
      tr.state.readOnly !== tr.startState.readOnly
    ) {
      return buildBlockLivePreviewDecorations(tr.state)
    }
    return value
  },
  provide: field => EditorView.decorations.from(field),
})

interface InlineDecoItem {
  from: number
  to: number
  deco: Decoration
  isReplace?: boolean
}

function buildInlineLivePreviewDecorations(view: EditorView): DecorationSet {
  const state = view.state
  const doc = state.doc
  const items: InlineDecoItem[] = []
  const codeRanges: { from: number; to: number }[] = []

  const activeBlockId = getBlockIdAtPos(state, state.selection.main.head)
  const activeSpan = activeBlockId ? getSpanForBlockId(state, activeBlockId) : null

  const tree = getMarkdownTree(state)

  for (const { from: visFrom, to: visTo } of view.visibleRanges) {
    tree.iterate({
      from: visFrom,
      to: visTo,
      enter(node) {
        const name = node.name
        const nodeTouched = selectionTouches(state, node.from, node.to)

        if (name === 'CodeBlock') {
          codeRanges.push({ from: node.from, to: node.to })
          return false
        }

        if (name === 'FencedCode') {
          codeRanges.push({ from: node.from, to: node.to })
          const startLine = doc.lineAt(node.from).number
          const endLine = doc.lineAt(node.to).number
          const firstLineText = doc.line(startLine).text
          if (
            isDeepTutorFenceLine(firstLineText) ||
            /^\s*(`{3,}|~{3,})\s*mermaid\s*$/i.test(firstLineText)
          ) {
            return false
          }

          const marks = node.node.getChildren('CodeMark')
          const hasClosingFence = marks.length >= 2 && endLine > startLine
          const infoNode = node.node.getChild('CodeInfo')
          const lang = infoNode ? doc.sliceString(infoNode.from, infoNode.to).trim() : ''
          const innerLastLine = hasClosingFence ? endLine - 1 : endLine
          const innerCode =
            innerLastLine >= startLine + 1
              ? doc.sliceString(
                  doc.line(startLine + 1).from,
                  doc.line(innerLastLine).to
                )
              : ''
          const blockTouched = selectionTouches(state, node.from, node.to)

          for (let ln = startLine; ln <= endLine; ln += 1) {
            const l = doc.line(ln)
            const isStart = ln === startLine
            const isEnd = ln === endLine && hasClosingFence
            const hideFence = (isStart || isEnd) && hasClosingFence && !blockTouched
            const cls = isStart
              ? `cm-dt-code-line cm-dt-code-start${hideFence ? ' cm-dt-code-fence-hidden' : ''}`
              : isEnd
                ? `cm-dt-code-line cm-dt-code-end${hideFence ? ' cm-dt-code-fence-hidden' : ''}`
                : 'cm-dt-code-line'
            items.push({
              from: l.from,
              to: l.from,
              deco: Decoration.line({ class: cls }),
            })

            if (isStart && hasClosingFence) {
              if (!blockTouched && l.from < l.to) {
                items.push({
                  from: l.from,
                  to: l.to,
                  isReplace: true,
                  deco: Decoration.replace({
                    widget: new CodeBlockToolbarWidget(lang, innerCode),
                  }),
                })
              } else {
                if (l.from < l.to) {
                  items.push({
                    from: l.from,
                    to: l.to,
                    deco: Decoration.mark({ class: 'cm-dt-syntax' }),
                  })
                }
                items.push({
                  from: l.to,
                  to: l.to,
                  deco: Decoration.widget({
                    widget: new CodeBlockToolbarWidget(lang, innerCode),
                    side: 1,
                  }),
                })
              }
            } else if (isEnd) {
              if (!blockTouched && l.from < l.to) {
                items.push({
                  from: l.from,
                  to: l.to,
                  isReplace: true,
                  deco: Decoration.replace({}),
                })
              } else if (l.from < l.to) {
                items.push({
                  from: l.from,
                  to: l.to,
                  deco: Decoration.mark({ class: 'cm-dt-syntax' }),
                })
              }
            }
          }
          return false
        }

        if (name === 'InlineCode') {
          codeRanges.push({ from: node.from, to: node.to })
          items.push({
            from: node.from,
            to: node.to,
            deco: Decoration.mark({ class: 'cm-dt-inline-code' }),
          })
          return
        }

        if (name === 'Image') {
          if (!isStandaloneImageLine(doc, node.from, node.to) && !nodeTouched) {
            const info = extractImageInfo(doc, node.node)
            if (info) {
              items.push({
                from: node.from,
                to: node.to,
                isReplace: true,
                deco: Decoration.replace({
                  widget: new ImageWidget(info.alt, info.url, node.from, true),
                }),
              })
            }
          }
          return false
        }

        if (name === 'TaskMarker') {
          const raw = doc.sliceString(node.from, node.to)
          const isChecked = raw.toLowerCase() === '[x]'
          const listItem = node.node.parent?.parent
          const listMark =
            listItem?.name === 'ListItem' ? listItem.getChild('ListMark') : null
          const prefixFrom = listMark ? listMark.from : node.from

          if (!selectionTouches(state, prefixFrom, node.to)) {
            if (listMark && listMark.from < node.from) {
              items.push({
                from: listMark.from,
                to: node.from,
                deco: Decoration.replace({}),
                isReplace: true,
              })
            }
            items.push({
              from: node.from,
              to: node.to,
              isReplace: true,
              deco: Decoration.replace({
                widget: new TaskCheckboxWidget(isChecked, node.from),
              }),
            })
          }
          if (isChecked) {
            const line = doc.lineAt(node.to)
            if (node.to < line.to) {
              items.push({
                from: node.to,
                to: line.to,
                deco: Decoration.mark({ class: 'cm-dt-task-done' }),
              })
            }
          }
          return
        }

        if (name === 'ListMark') {
          const parent = node.node.parent
          const grandParent = parent?.parent
          if (
            parent?.name === 'ListItem' &&
            grandParent?.name === 'BulletList' &&
            !parent.getChild('Task') &&
            !selectionTouches(state, node.from, node.to)
          ) {
            items.push({
              from: node.from,
              to: node.to,
              isReplace: true,
              deco: Decoration.replace({
                widget: new BulletMarkerWidget(),
              }),
            })
          }
          return
        }

        if (name.startsWith('ATXHeading')) {
          const level = Number(name.slice('ATXHeading'.length)) || 1
          const line = doc.lineAt(node.from)
          const active = selectionTouches(state, line.from, line.to)
          items.push({
            from: line.from,
            to: line.from,
            deco: Decoration.line({
              class: active
                ? `cm-dt-h cm-dt-h${level} cm-dt-h-active`
                : `cm-dt-h cm-dt-h${level}`,
              attributes: active ? { 'data-heading-badge': `H${level}` } : undefined,
            }),
          })
          return
        }

        if (name === 'HeaderMark') {
          const line = doc.lineAt(node.from)
          if (!selectionTouches(state, line.from, line.to)) {
            const nextChar = doc.sliceString(node.to, node.to + 1)
            const hideTo = nextChar === ' ' ? node.to + 1 : node.to
            items.push({ from: node.from, to: hideTo, deco: Decoration.replace({}), isReplace: true })
          } else {
            items.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-dt-syntax' }) })
          }
          return
        }

        if (name === 'Blockquote') {
          const startLine = doc.lineAt(node.from).number
          const endLine = doc.lineAt(node.to).number
          for (let ln = startLine; ln <= endLine; ln += 1) {
            const l = doc.line(ln)
            items.push({
              from: l.from,
              to: l.from,
              deco: Decoration.line({ class: 'cm-dt-quote-line' }),
            })
          }
          return
        }

        if (name === 'QuoteMark') {
          const line = doc.lineAt(node.from)
          if (!selectionTouches(state, line.from, line.to)) {
            const nextChar = doc.sliceString(node.to, node.to + 1)
            const hideTo = nextChar === ' ' ? node.to + 1 : node.to
            items.push({ from: node.from, to: hideTo, deco: Decoration.replace({}), isReplace: true })
          } else {
            items.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-dt-syntax' }) })
          }
          return
        }

        if (name === 'StrongEmphasis') {
          items.push({
            from: node.from,
            to: node.to,
            deco: Decoration.mark({ class: 'cm-dt-strong' }),
          })
          return
        }

        if (name === 'Emphasis') {
          items.push({
            from: node.from,
            to: node.to,
            deco: Decoration.mark({ class: 'cm-dt-em' }),
          })
          return
        }

        if (name === 'Strikethrough') {
          items.push({
            from: node.from,
            to: node.to,
            deco: Decoration.mark({ class: 'cm-dt-strike' }),
          })
          return
        }

        if (
          name === 'EmphasisMark' ||
          name === 'StrikethroughMark' ||
          name === 'CodeMark'
        ) {
          const parent = node.node.parent
          if (parent && parent.name !== 'FencedCode') {
            if (!selectionTouches(state, parent.from, parent.to)) {
              items.push({ from: node.from, to: node.to, deco: Decoration.replace({}), isReplace: true })
            } else {
              items.push({ from: node.from, to: node.to, deco: Decoration.mark({ class: 'cm-dt-syntax' }) })
            }
          }
          return
        }

        if (name === 'Link') {
          const urlNode = node.node.getChild('URL')
          const href = urlNode ? doc.sliceString(urlNode.from, urlNode.to) : ''
          items.push({
            from: node.from,
            to: node.to,
            deco: Decoration.mark({
              class: 'cm-dt-link',
              attributes: href ? { 'data-href': href } : undefined,
            }),
          })
          let child = node.node.firstChild
          while (child) {
            if (child.name === 'LinkMark' || child.name === 'URL') {
              if (!nodeTouched) {
                items.push({ from: child.from, to: child.to, deco: Decoration.replace({}), isReplace: true })
              } else {
                items.push({ from: child.from, to: child.to, deco: Decoration.mark({ class: 'cm-dt-syntax' }) })
              }
            }
            child = child.nextSibling
          }
          return
        }
      },
    })

    // Line-level active block & non-CommonMark inline syntax (<u>, <mark>, $...$, <!--m_ULID-->) outside code ranges
    let pos = visFrom
    while (pos <= visTo) {
      const line = doc.lineAt(pos)
      if (activeSpan && line.number >= activeSpan.fromLine && line.number <= activeSpan.toLine) {
        items.push({
          from: line.from,
          to: line.from,
          deco: Decoration.line({ class: 'cm-dt-active-block' }),
        })
      }

      const lineText = line.text
      const touchedLine = selectionTouches(state, line.from, line.to)

      for (const m of lineText.matchAll(/<u>([\s\S]*?)<\/u>/g)) {
        const start = line.from + (m.index ?? 0)
        const end = start + m[0].length
        if (inRanges(codeRanges, start, end)) continue
        items.push({
          from: start + 3,
          to: end - 4,
          deco: Decoration.mark({ class: 'cm-dt-underline' }),
        })
        if (!selectionTouches(state, start, end)) {
          items.push({ from: start, to: start + 3, deco: Decoration.replace({}), isReplace: true })
          items.push({ from: end - 4, to: end, deco: Decoration.replace({}), isReplace: true })
        } else {
          items.push({ from: start, to: start + 3, deco: Decoration.mark({ class: 'cm-dt-syntax' }) })
          items.push({ from: end - 4, to: end, deco: Decoration.mark({ class: 'cm-dt-syntax' }) })
        }
      }

      for (const m of lineText.matchAll(/<mark>([\s\S]*?)<\/mark>/g)) {
        const start = line.from + (m.index ?? 0)
        const end = start + m[0].length
        if (inRanges(codeRanges, start, end)) continue
        items.push({
          from: start + 6,
          to: end - 7,
          deco: Decoration.mark({ class: 'cm-dt-highlight' }),
        })
        if (!selectionTouches(state, start, end)) {
          items.push({ from: start, to: start + 6, deco: Decoration.replace({}), isReplace: true })
          items.push({ from: end - 7, to: end, deco: Decoration.replace({}), isReplace: true })
        } else {
          items.push({ from: start, to: start + 6, deco: Decoration.mark({ class: 'cm-dt-syntax' }) })
          items.push({ from: end - 7, to: end, deco: Decoration.mark({ class: 'cm-dt-syntax' }) })
        }
      }

      for (const m of lineText.matchAll(/(?<![\\=])==([^=\n]+?)==(?!=)/g)) {
        const start = line.from + (m.index ?? 0)
        const end = start + m[0].length
        if (inRanges(codeRanges, start, end)) continue
        items.push({
          from: start + 2,
          to: end - 2,
          deco: Decoration.mark({ class: 'cm-dt-highlight' }),
        })
        if (!selectionTouches(state, start, end)) {
          items.push({ from: start, to: start + 2, deco: Decoration.replace({}), isReplace: true })
          items.push({ from: end - 2, to: end, deco: Decoration.replace({}), isReplace: true })
        } else {
          items.push({ from: start, to: start + 2, deco: Decoration.mark({ class: 'cm-dt-syntax' }) })
          items.push({ from: end - 2, to: end, deco: Decoration.mark({ class: 'cm-dt-syntax' }) })
        }
      }

      if (!/^\s*\$\$/.test(lineText)) {
        for (const m of lineText.matchAll(/(?<![\\$])\$([^$\n]+?)\$(?!\$)/g)) {
          const start = line.from + (m.index ?? 0)
          const end = start + m[0].length
          if (inRanges(codeRanges, start, end)) continue
          if (!selectionTouches(state, start, end)) {
            items.push({
              from: start,
              to: end,
              isReplace: true,
              deco: Decoration.replace({
                widget: new MathWidget(m[1], false, start + 1),
              }),
            })
          }
        }
      }

      if (!touchedLine) {
        for (const m of lineText.matchAll(/<!--\s*m_[0-9A-Za-z]+\s*-->/g)) {
          const start = line.from + (m.index ?? 0)
          const end = start + m[0].length
          if (inRanges(codeRanges, start, end)) continue
          if (!selectionTouches(state, start, end)) {
            items.push({ from: start, to: end, deco: Decoration.replace({}), isReplace: true })
          }
        }
      }

      pos = line.to + 1
    }
  }

  items.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to)
  const builder = new RangeSetBuilder<Decoration>()
  let lastReplaceTo = -1
  for (const item of items) {
    if (item.isReplace) {
      if (item.from >= item.to || item.from < lastReplaceTo) {
        continue
      }
      lastReplaceTo = item.to
    }
    builder.add(item.from, item.to, item.deco)
  }
  return builder.finish()
}

export const livePreviewInlinePlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet

    constructor(view: EditorView) {
      this.decorations = buildInlineLivePreviewDecorations(view)
    }

    update(update: ViewUpdate) {
      const mouseSelecting = update.state.field(mouseSelectingField, false)
      const mouseSelectingChanged = update.transactions.some(tr =>
        tr.effects.some(effect => effect.is(setMouseSelectingEffect))
      )
      if (mouseSelecting && !update.docChanged && !update.viewportChanged) {
        return
      }
      if (
        update.docChanged ||
        update.selectionSet ||
        update.viewportChanged ||
        mouseSelectingChanged ||
        update.state.readOnly !== update.startState.readOnly
      ) {
        this.decorations = buildInlineLivePreviewDecorations(update.view)
      }
    }
  },
  {
    decorations: v => v.decorations,
  }
)

function stepIntoReplacedBlockVertically(view: EditorView, forward: boolean): boolean {
  if (view.state.readOnly) return false
  const sel = view.state.selection.main
  if (!sel.empty) return false

  const decos = view.state.field(livePreviewBlockField, false)
  if (!decos || decos.size === 0) return false

  const doc = view.state.doc
  let movedHead: number
  try {
    movedHead = view.moveVertically(sel, forward).head
  } catch {
    const curLine = doc.lineAt(sel.head)
    if (forward) {
      movedHead = curLine.number < doc.lines ? doc.line(curLine.number + 1).to : doc.length
    } else {
      movedHead = curLine.number > 1 ? doc.line(curLine.number - 1).from : 0
    }
  }

  // Fallback for environments without DOM layout rects (e.g. jsdom) where moveVertically may stay on the same line
  if (movedHead === sel.head) {
    const curLine = doc.lineAt(sel.head)
    if (forward && curLine.number < doc.lines) {
      movedHead = doc.line(curLine.number + 1).to
    } else if (!forward && curLine.number > 1) {
      movedHead = doc.line(curLine.number - 1).from
    }
  }

  let targetPos: number | null = null
  if (forward && movedHead >= sel.head) {
    decos.between(sel.head, movedHead, (from, to) => {
      if (from < to && from >= sel.head && to <= movedHead) {
        if (targetPos === null || from < targetPos) {
          targetPos = from
        }
      }
    })
  } else if (!forward && movedHead <= sel.head) {
    decos.between(movedHead, sel.head, (from, to) => {
      if (from < to && to <= sel.head && from >= movedHead) {
        if (targetPos === null || to > targetPos) {
          targetPos = to
        }
      }
    })
  }

  if (targetPos === null) return false
  view.dispatch({
    selection: EditorSelection.cursor(targetPos),
    scrollIntoView: true,
  })
  return true
}

export const livePreviewVerticalMotionKeymap: Extension = Prec.high(
  keymap.of([
    { key: 'ArrowDown', run: view => stepIntoReplacedBlockVertically(view, true) },
    { key: 'ArrowUp', run: view => stepIntoReplacedBlockVertically(view, false) },
  ])
)
