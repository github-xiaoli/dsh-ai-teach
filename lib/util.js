/** Small shared helpers for the AI teach Host half. */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Absolute path of this bundle directory. */
export const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)))

/** DSH home (where profile-level plugin data lives). */
export function dshHome() {
  const fromEnv = process.env.DSH_HOME
  return fromEnv && fromEnv.length > 0 ? fromEnv : join(homedir(), '.dsh')
}

/** Plugin-owned data directory (settings, tts cache, temp render files). */
export function dataDir(...parts) {
  const dir = join(dshHome(), 'ai-teach', ...parts)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function sha1(text) {
  return createHash('sha1').update(text).digest('hex')
}

export function newId(prefix = 'id') {
  return `${prefix}-${randomUUID().slice(0, 8)}`
}

export function readJson(file, fallback = undefined) {
  try {
    const raw = readFileSync(file, 'utf8')
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, file)
}

export function exists(file) {
  return existsSync(file)
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Escape then apply minimal inline markdown (`**bold**`, `` `code` ``). */
export function inlineMarkdown(value) {
  let html = escapeHtml(value)
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
  html = html.replace(/`([^`]+)`/g, '<code>$1</code>')
  return html
}

/** Clamp a string field. */
export function str(value, max = 2000) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed
}

/** Safe identifier for course ids (also used as a folder name). */
export function safeSlug(value, fallback = 'course') {
  const raw = String(value ?? '').trim().toLowerCase()
  const slug = raw.replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60)
  return slug.length > 0 ? slug : fallback
}

/** Extract plain text from an AssistantMessage content array. */
export function assistantText(message) {
  if (message === null || typeof message !== 'object') return ''
  const content = Array.isArray(message.content) ? message.content : []
  const parts = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/** Local-time text for an ISO-ish datetime string. */
export function parseExamTime(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? undefined : d
}

/** Human exam countdown for the board header. */
export function examInfo(settings, now = Date.now()) {
  const name = str(settings?.examName, 60)
  const when = parseExamTime(settings?.examTime)
  if (when === undefined) {
    return { name, examTime: '', label: name ? `${name}：未设置时间` : '', countdown: '' }
  }
  const diff = when.getTime() - now
  let countdown
  if (diff <= 0) {
    const passedDays = Math.floor(-diff / 86400000)
    countdown = passedDays === 0 ? '今天考试' : `考试已结束 ${passedDays} 天`
  } else {
    const days = Math.floor(diff / 86400000)
    const hours = Math.floor((diff % 86400000) / 3600000)
    countdown = days >= 1 ? `还有 ${days} 天` : hours >= 1 ? `还有 ${hours} 小时` : '不到 1 小时'
  }
  const stamp = `${when.getMonth() + 1} 月 ${when.getDate()} 日 ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
  return {
    name,
    examTime: settings?.examTime ?? '',
    label: `${name || '考试'} · ${stamp}`,
    countdown,
  }
}

/** JSON body reader for our plain Node routes. */
export function readJsonBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text.length === 0) return resolve({})
      try {
        const parsed = JSON.parse(text)
        resolve(parsed && typeof parsed === 'object' ? parsed : {})
      } catch {
        reject(new Error('request body is not valid JSON'))
      }
    })
    req.on('error', reject)
  })
}

export function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(body))
}
