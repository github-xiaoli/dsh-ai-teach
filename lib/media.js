/** Classroom media store: web images / videos saved by teach_save_media, under <DSH_HOME>/ai-teach/media. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir, dshHome, readJson, sha1, writeJsonAtomic } from './util.js'

export function mediaDir() {
  const dir = dataDir('media')
  mkdirSync(dir, { recursive: true })
  return dir
}

function indexPath() {
  return join(mediaDir(), 'index.json')
}

export function readMediaIndex() {
  return readJson(indexPath(), {})
}

/** Look up one saved media item by id; returns its file path and metadata (or undefined). */
export function findMedia(id) {
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(String(id ?? ''))) return undefined
  const index = readMediaIndex()
  const entry = index[id]
  if (!entry || typeof entry.file !== 'string') return undefined
  const file = join(mediaDir(), entry.file)
  if (!existsSync(file)) return undefined
  return { ...entry, path: file }
}

const EXT_BY_MIME = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
}

/** Store raw media bytes (content-addressed) and return its `media:<id>` reference. */
export function saveMedia(bytes, mime, name = '') {
  const id = sha1(bytes)
  const ext = EXT_BY_MIME[mime] ?? 'bin'
  const file = `${id}.${ext}`
  writeFileSync(join(mediaDir(), file), bytes)
  const index = readMediaIndex()
  index[id] = { file, mime, name: String(name ?? '').slice(0, 200), bytes: bytes.length, at: new Date().toISOString() }
  writeJsonAtomic(indexPath(), index)
  return { id, file, mime, name: String(name ?? ''), bytes: bytes.length, src: `media:${id}` }
}

export function readMediaBytes(id) {
  const entry = findMedia(id)
  if (!entry) return undefined
  return { ...entry, data: readFileSync(entry.path) }
}

function sniffMime(data) {
  if (data.length > 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e) return 'image/png'
  if (data.length > 2 && data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg'
  if (data.length > 3 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) return 'image/gif'
  if (data.length > 12 && data[0] === 0x52 && data[1] === 0x49 && data[8] === 0x57 && data[9] === 0x45) return 'image/webp'
  if (data.length > 4 && data[0] === 0x1a && data[1] === 0x45 && data[2] === 0xdf && data[3] === 0xa3) return 'video/webm'
  return 'application/octet-stream'
}

/**
 * 兜底：AI 有时会把 /teach 附件（DSH attachment store 的 sha256）直接写成 `media:<sha256>`。
 * 这里按 DSH 的存放规则（<DSH_HOME>/attachments/v1/objects/<aa>/<sha256>）读出来，让 image 块照常显示。
 */
export function readAttachmentBytes(id) {
  const hex = String(id ?? '').replace(/^sha256:/i, '').toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(hex)) return undefined
  const file = join(dshHome(), 'attachments', 'v1', 'objects', hex.slice(0, 2), hex)
  if (!existsSync(file)) return undefined
  const data = readFileSync(file)
  return { id: hex, file, mime: sniffMime(data), data, bytes: data.length, name: `attachment-${hex.slice(0, 8)}` }
}
