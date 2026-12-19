/** edge-tts synthesis through the local Python package, with an on-disk MP3 cache.
 *  Cross-platform: finds Python 3 (python3 / python / py -3 / AI_TEACH_PYTHON) and, when the
 *  `edge_tts` package is missing, installs it with pip into a plugin-owned directory
 *  (<DSH_HOME>/ai-teach/pydeps) — no admin rights and no system environment changes.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { PLUGIN_DIR, dataDir, sha1, str } from './util.js'
import { VOICE_IDS } from './settings.js'

const PY_SCRIPT = join(PLUGIN_DIR, 'lib', 'edge_tts_synth.py')
const IS_WIN = process.platform === 'win32'

/** In-flight synthesis promises keyed by cache hash (dedupes repeat requests). */
const inflight = new Map()

/** Directory where edge-tts is pip-installed (plugin-owned; added to PYTHONPATH). */
export function pyDepsDir() {
  const dir = join(dataDir(), 'pydeps')
  mkdirSync(dir, { recursive: true })
  return dir
}

function pyEnv() {
  const deps = pyDepsDir()
  const sep = IS_WIN ? ';' : ':'
  const previous = process.env.PYTHONPATH
  return {
    ...process.env,
    PYTHONPATH: previous ? `${deps}${sep}${previous}` : deps,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
  }
}

/** Python runtimes bundled with DSH itself (dsh-runtimes/<name>/dependencies/python, resources/runtime/...). */
function bundledPython() {
  const list = []
  const dirs = []
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  dirs.push(join(home, 'dsh-runtimes'))
  try {
    const exe = process.env.DSH_NODE_EXECUTABLE || ''
    if (exe) dirs.push(join(dirname(exe), 'resources', 'runtime'))
  } catch { /* ignore */ }
  for (const base of dirs) {
    try {
      for (const name of readdirSync(base)) {
        const pyDir = join(base, name, 'dependencies', 'python')
        const bin = IS_WIN ? join(pyDir, 'python.exe') : join(pyDir, 'bin', 'python3')
        if (existsSync(bin)) list.push({ bin, args: [] })
      }
    } catch { /* ignore missing dir */ }
  }
  return list
}

/** Candidate Python interpreters, in preference order, per platform. */
export function pythonCandidates() {
  const list = []
  if (process.env.AI_TEACH_PYTHON) list.push({ bin: process.env.AI_TEACH_PYTHON, args: [] })
  // DSH's own bundled Python first: no installation needed, same version everywhere.
  for (const candidate of bundledPython()) list.push(candidate)
  if (IS_WIN) {
    list.push({ bin: 'python', args: [] }, { bin: 'python3', args: [] }, { bin: 'py', args: ['-3'] })
  } else {
    list.push({ bin: 'python3', args: [] }, { bin: 'python', args: [] })
  }
  return list
}

function execPython(candidate, scriptArgs, input, timeoutMs) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = execFile(
        candidate.bin,
        [...candidate.args, ...scriptArgs],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: pyEnv() },
        (error, stdout, stderr) => {
          if (error) {
            const message = String(stderr || stdout || error.message || error).trim().slice(0, 600)
            const wrapped = new Error(message)
            wrapped.code = error.code
            reject(wrapped)
            return
          }
          resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        },
      )
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    if (child.stdin) child.stdin.end(input ?? '', 'utf8')
  })
}

let pythonPromise

/** Resolve (once) a working Python 3 interpreter. */
function findPython() {
  if (!pythonPromise) {
    pythonPromise = (async () => {
      const candidates = pythonCandidates()
      let lastError = null
      for (const candidate of candidates) {
        try {
          const probe = await execPython(candidate, ['-c', 'import sys; print(sys.version_info[0])'], '', 8000)
          if (String(probe.stdout).trim().startsWith('3')) return candidate
        } catch (error) {
          lastError = error
        }
      }
      pythonPromise = undefined
      const detail = lastError ? `（最后一次错误：${String(lastError.message ?? lastError).slice(0, 120)}）` : ''
      throw new Error(
        '未找到 Python 3（edge-tts 需要 Python 3.8 或更高）。请先安装 Python（https://www.python.org/downloads/），'
        + `装好后会自动安装 edge-tts；也可以用环境变量 AI_TEACH_PYTHON 指向 python 可执行文件。${detail}`,
      )
    })()
  }
  return pythonPromise
}

async function hasEdgeTts(candidate) {
  try {
    await execPython(candidate, ['-c', 'import edge_tts'], '', 20000)
    return true
  } catch {
    return false
  }
}

let edgeReady

/** Make sure `import edge_tts` works; install it with pip into the plugin deps dir when missing. */
export function ensureEdgeTts(force = false) {
  if (edgeReady && !force) return edgeReady
  edgeReady = (async () => {
    const candidate = await findPython()
    if (await hasEdgeTts(candidate)) return
    const dir = pyDepsDir()
    let output = ''
    try {
      const res = await execPython(
        candidate,
        ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--upgrade', '--target', dir, 'edge-tts'],
        '',
        300000,
      )
      output = `${res.stdout}\n${res.stderr}`
    } catch (error) {
      edgeReady = undefined
      throw new Error(
        '自动安装 edge-tts 失败（需要联网 + pip）：' + String(error?.message ?? error).slice(0, 300),
      )
    }
    if (!(await hasEdgeTts(candidate))) {
      edgeReady = undefined
      throw new Error(`已尝试 pip 安装 edge-tts，但仍无法 import：${output.slice(-300)}`)
    }
  })()
  edgeReady.catch(() => { /* callers see the rejection */ })
  return edgeReady
}

async function runPython(args, input, timeoutMs = 90000) {
  const candidate = await findPython()
  try {
    return await execPython(candidate, [PY_SCRIPT, ...args], input, timeoutMs)
  } catch (error) {
    const message = String(error?.message ?? error)
    if (/No module named ['"]?edge.?tts|ModuleNotFoundError/i.test(message)) {
      await ensureEdgeTts(true)
      return execPython(candidate, [PY_SCRIPT, ...args], input, timeoutMs)
    }
    throw new Error(`edge-tts 合成失败：${message.slice(0, 400)}`)
  }
}

/**
 * Synthesize text to an MP3 buffer. Returns `{ buffer, contentType: 'audio/mpeg', cached }`.
 * voice must be one of the curated voice ids; rate is a relative edge-tts rate like "+0%".
 */
export async function synthesize(rawText, rawVoice, rawRate) {
  const text = str(rawText, 1200)
  if (text.length === 0) throw new Error('text 不能为空')
  const voice = VOICE_IDS.has(String(rawVoice)) ? String(rawVoice) : 'zh-CN-XiaoxiaoNeural'
  const rate = /^[+-]\d{1,3}%$/.test(String(rawRate ?? '')) ? String(rawRate) : '+0%'
  const key = sha1(`${voice}\n${rate}\n${text}`)
  const cacheDir = dataDir('tts-cache')
  const file = join(cacheDir, `${key}.mp3`)
  if (existsSync(file)) {
    const buffer = readFileSync(file)
    if (buffer.length > 0) return { buffer, contentType: 'audio/mpeg', cached: true }
  }
  let job = inflight.get(key)
  if (job === undefined) {
    const tmp = join(cacheDir, `${key}.${process.pid}.tmp.mp3`)
    job = (async () => {
      await ensureEdgeTts()
      await runPython([voice, rate, tmp], text)
      const buffer = readFileSync(tmp)
      rmSync(tmp, { force: true })
      if (buffer.length === 0) throw new Error('edge-tts 返回了空音频')
      // Cache write is best-effort: another process may have written the same key.
      try { writeFileSync(file, buffer) } catch { /* ignore cache write error */ }
      return buffer
    })().finally(() => { inflight.delete(key) })
    inflight.set(key, job)
  }
  const buffer = await job
  return { buffer, contentType: 'audio/mpeg', cached: false }
}
