/** Zoom / crop a board image with Pillow (bundled Python) — used by the teach_zoom_image tool.
 *  Lets the AI enlarge a small part of a diagram instead of writing its own PIL scripts. */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLUGIN_DIR, dataDir, newId } from './util.js'
import { pythonCandidates } from './tts.js'
import { readAttachmentBytes, readMediaBytes } from './media.js'

const PY_SCRIPT = join(PLUGIN_DIR, 'lib', 'image_zoom.py')

function runPython(candidate, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    try {
      execFile(
        candidate.bin,
        [...candidate.args, ...args],
        {
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 16 * 1024 * 1024,
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        },
        (error, stdout, stderr) => {
          if (error) {
            reject(new Error(String(stderr || stdout || error.message || error).trim().slice(0, 500)))
            return
          }
          resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        },
      )
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/** Resolve a source reference to image bytes: sha256 attachment id, media:<id>, or a local file path. */
export function readImageSource(source) {
  const s = String(source ?? '').trim()
  if (s === '') return undefined
  if (/^media:/i.test(s)) {
    const id = s.replace(/^media:(?:sha256:)?/i, '')
    return readMediaBytes(id) || readAttachmentBytes(id)
  }
  const hex = s.replace(/^sha256:/i, '').toLowerCase()
  if (/^[0-9a-f]{64}$/.test(hex)) return readAttachmentBytes(hex)
  if (existsSync(s)) return { data: readFileSync(s), mime: 'image/*', path: s }
  return undefined
}

/** Crop (x,y,w,h in source pixels) + enlarge (scale) → returns PNG bytes and layout info. */
export async function zoomImage(args) {
  const entry = readImageSource(args?.source)
  if (!entry) throw new Error('找不到这张图：source 可以是附件 id（sha256:…）、media:<id>、或本地文件的绝对路径')
  const dir = dataDir('tmp')
  const inFile = join(dir, `${newId('zoom')}-in.bin`)
  const outFile = join(dir, `${newId('zoom')}-out.png`)
  writeFileSync(inFile, entry.data)
  try {
    const spec = JSON.stringify({
      x: args?.x, y: args?.y, w: args?.w, h: args?.h,
      scale: args?.scale ?? 2,
    })
    let lastError
    for (const candidate of pythonCandidates()) {
      try {
        const { stdout } = await runPython(candidate, [PY_SCRIPT, inFile, outFile, spec], 60000)
        const lines = String(stdout || '').trim().split('\n')
        const info = JSON.parse(lines[lines.length - 1] || '{}')
        const png = readFileSync(outFile)
        return { png, info }
      } catch (error) {
        lastError = error
      }
    }
    throw new Error('图片放大失败（没有可用的 Python + Pillow）：' + String(lastError?.message ?? lastError).slice(0, 240))
  } finally {
    try { rmSync(inFile, { force: true }) } catch { /* ignore */ }
    try { rmSync(outFile, { force: true }) } catch { /* ignore */ }
  }
}
