import { describe, expect, it, vi } from 'vitest'
import { noteMediaType } from '@/features/notes/model/media'
import { learningConfig, learningMode, visibleNotePrompt } from '@/features/notes/model/ai-request'
import { resultLearningBlock } from '@/features/notes/model/results'
import { noteConceptMap } from '@/features/notes/model/concept-map'

it('sends note animations through Visualize with explicit Manim settings', () => {
  expect(learningMode('animation')).toBe('visualize')
  expect(learningConfig('animation')).toEqual({ render_mode: 'manim_video' })
  expect(learningConfig('animation', { output_mode: 'image', quality: 'high', style_hint: 'blue' }))
    .toEqual({ render_mode: 'manim_image', quality: 'high', style_hint: 'blue' })
  expect(learningConfig('animation', { render_mode: 'manim_image' }))
    .toEqual({ render_mode: 'manim_image' })
  expect(learningConfig('audio', { target_minutes: 2 })).toEqual({ target_minutes: 2 })
  expect(learningMode('audio')).toBe('audio_overview')
})

it('keeps rendered Visualize Manim artifacts as animation learning blocks', () => {
  const payload = {
    render_type: 'manim_video',
    output_mode: 'video',
    artifacts: [{ type: 'video', url: '/files/animation.mp4' }],
    response: 'A rotating vector traces a sine wave.',
  }
  const block = resultLearningBlock(payload)!
  expect(block.props.kind).toBe('animation')
  expect(JSON.parse(String(block.props.data))).toEqual(payload)
})

it('validates media and general attachments like Obsidian while blocking active HTML/executable types', () => {
  expect(noteMediaType({ type: 'application/pdf', size: 100 })).toBe('file')
  expect(noteMediaType({ type: 'text/markdown', size: 100, name: 'notes.md' })).toBe('file')
  expect(noteMediaType({ type: '', size: 100, name: 'notes.md' })).toBe('file')
  expect(noteMediaType({ type: 'application/octet-stream', size: 100, name: 'archive.zip' })).toBe('file')
  expect(noteMediaType({ type: 'text/plain', size: 100, name: 'readme.txt' })).toBe('file')
  expect(noteMediaType({ type: '', size: 100, name: 'report.docx' })).toBe('file')
  expect(noteMediaType({ type: 'audio/wav', size: 100 })).toBe('audio')
  expect(noteMediaType({ type: 'video/mp4', size: 100 })).toBe('video')
  expect(() => noteMediaType({ type: 'text/html', size: 100 })).toThrow('Unsupported')
  expect(() => noteMediaType({ type: 'image/svg+xml', size: 100, name: 'bad.svg' })).toThrow('Unsupported')
  expect(() => noteMediaType({ type: '', size: 100, name: 'payload.html' })).toThrow('Unsupported')
  expect(() => noteMediaType({ type: '', size: 100, name: 'run.exe' })).toThrow('Unsupported')
  expect(() => noteMediaType({ type: 'image/png', size: 0 })).toThrow('25 MB')
  expect(() => noteMediaType({ type: 'image/png', size: 26 * 1024 * 1024 })).toThrow('25 MB')
})
it('keeps hidden generation context out of restored conversation bubbles', () => {
  expect(
    visibleNotePrompt(
      '画一个图\n\n<note-generation-context>\nblock-secret\n</note-generation-context>\n\n<notebook-source>\nsource'
    )
  ).toBe('画一个图')
  expect(visibleNotePrompt('ordinary\nmultiline')).toBe('ordinary\nmultiline')
})
it('renders generated concept-map edge aliases and labels', () => {
  const graph = noteConceptMap({
    nodes: [
      { id: 'a', label: '光' },
      { id: 'b', label: '糖' },
    ],
    edges: [{ source: 'a', target: 'b', label: '提供能量' }],
  })
  expect(graph).toContain('光')
  expect(graph).toContain('糖')
  expect(graph).toContain('提供能量')
  expect(graph).toContain('-->')
})

it('shows an actionable provider error without exposing the raw account response', async () => {
  const { noteGenerationError } = await import('@/features/notes/model/generation-error')
  expect(
    noteGenerationError('HTTP 402: {"error":"Insufficient credits","user_id":"private"}')
  ).toBe(
    'The generation provider has insufficient credits. Add credits in its settings, then retry.'
  )
})

it('uses research defaults and preserves explicit outline confirmation', async () => {
  const { noteGenerationConfig, researchOutline } = await import('@/features/notes/model/research')
  expect(noteGenerationConfig('deep_research')).toEqual({ mode: 'notes', depth: 'quick' })
  const outline = [{ title: 'Energy', overview: 'Explain the role of light' }]
  expect(noteGenerationConfig('deep_research', { confirmed_outline: outline })).toMatchObject({
    confirmed_outline: outline,
  })
  const block = resultLearningBlock({
    outline_preview: true,
    topic: 'Light',
    sub_topics: outline,
    research_config: { mode: 'notes', depth: 'quick' },
  })!
  expect(block.props.kind).toBe('research')
  expect(
    researchOutline({ blocks: [block] } as import('@/lib/notes-api').NoteSuggestion)?.sub_topics
  ).toEqual(outline)
})

it('uses the GeoGebra color API for style commands without an algebra result', async () => {
  const { runGeoGebraCommand } = await import('@/lib/geogebra-commands')
  const calls: unknown[][] = []
  const api = {
    evalCommand: () => false,
    setColor: (...args: unknown[]) => calls.push(args),
    exists: () => true,
  }
  expect(runGeoGebraCommand(api, 'SetColor(tri, 0.15, 0.45, 0.75)')).toBe(true)
  expect(calls).toEqual([['tri', 38, 115, 191]])
  expect(runGeoGebraCommand({ ...api, exists: () => false }, 'SetColor(missing, 0, 0, 1)')).toBe(
    false
  )
})
it('applies line styling through the geometry API without treating it as a failed construction', async () => {
  const { runGeoGebraCommand } = await import('@/lib/geogebra-commands')
  const api = { evalCommand: vi.fn(() => false), setLineThickness: vi.fn(), exists: () => true }
  expect(runGeoGebraCommand(api, 'SetLineThickness(tri, 3)')).toBe(true)
  expect(api.setLineThickness).toHaveBeenCalledWith('tri', 3)
  expect(api.evalCommand).not.toHaveBeenCalled()
  expect(runGeoGebraCommand({ ...api, exists: () => false }, 'SetLineThickness(missing, 3)')).toBe(
    false
  )
  expect(runGeoGebraCommand(api, 'SetLineThickness(tri, 14)')).toBe(false)
})
