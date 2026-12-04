const BLOCKED_ATTACHMENT_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'application/x-msdownload',
  'application/x-msdos-program',
  'application/x-sh',
  'application/x-csh',
  'application/x-bat',
  'application/x-executable',
])

const BLOCKED_ATTACHMENT_EXTENSIONS = new Set([
  '.html',
  '.htm',
  '.xhtml',
  '.shtml',
  '.svg',
  '.svgz',
  '.js',
  '.mjs',
  '.cjs',
  '.exe',
  '.dll',
  '.bat',
  '.cmd',
  '.com',
  '.msi',
  '.ps1',
  '.vbs',
  '.vbe',
  '.hta',
  '.scr',
  '.pif',
  '.sh',
])

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.avif',
  '.ico',
])

const AUDIO_EXTENSIONS = new Set(['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.aac', '.opus'])

const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mov', '.mkv', '.ogv'])

/** Empty string lets the OS file picker show all file types, like Obsidian. */
export const noteMediaAccept = ''

function extractExtension(name?: string): string {
  if (!name) return ''
  const idx = name.lastIndexOf('.')
  if (idx <= 0 || idx === name.length - 1) return ''
  return name.slice(idx).toLowerCase()
}

export function noteMediaType(
  file: Pick<File, 'type' | 'size'> & { name?: string }
): 'image' | 'audio' | 'video' | 'file' {
  const mime = (file.type || '').split(';')[0].trim().toLowerCase()
  const ext = extractExtension(file.name)

  if (
    BLOCKED_ATTACHMENT_MIMES.has(mime) ||
    BLOCKED_ATTACHMENT_EXTENSIONS.has(ext) ||
    (!mime && !ext)
  ) {
    throw new Error('Unsupported attachment type')
  }
  if (!file.size || file.size > 25 * 1024 * 1024) {
    throw new Error('Attachments must be between 1 byte and 25 MB')
  }
  if ((mime.startsWith('image/') && mime !== 'image/svg+xml') || IMAGE_EXTENSIONS.has(ext)) {
    return 'image'
  }
  if (mime.startsWith('audio/') || AUDIO_EXTENSIONS.has(ext)) {
    return 'audio'
  }
  if (mime.startsWith('video/') || VIDEO_EXTENSIONS.has(ext)) {
    return 'video'
  }
  return 'file'
}
