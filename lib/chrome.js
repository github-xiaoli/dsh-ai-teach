/** Headless Chrome helper: board page screenshot (self-check) and PDF export. */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { dataDir, newId } from './util.js'

const CANDIDATES = [
  process.env.AI_TEACH_CHROME,
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  join(process.env.LOCALAPPDATA ?? '', 'Microsoft\\Edge\\Application\\msedge.exe'),
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
  '/snap/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
]

let cachedChrome

/** Absolute path of an installed Chromium-based browser, or undefined. */
export function findChrome() {
  if (cachedChrome !== undefined) return cachedChrome
  cachedChrome = ''
  for (const candidate of CANDIDATES) {
    if (typeof candidate === 'string' && candidate.length > 0 && existsSync(candidate)) {
      cachedChrome = candidate
      break
    }
  }
  return cachedChrome || undefined
}

function runChrome(executable, args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`Chrome 无头运行失败：${(stderr || error.message || String(error)).toString().trim().slice(0, 500)}`))
        return
      }
      resolve({ stdout, stderr })
    })
  })
}

function chromeArgs(profileDir) {
  return [
    '--headless=new',
    '--disable-gpu',
    '--no-sandbox',
    '--hide-scrollbars',
    '--disable-extensions',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    `--user-data-dir=${profileDir}`,
  ]
}

/** Screenshot a URL to PNG; returns the PNG bytes. */
export async function screenshotUrl(url, width = 1440, height = 900, options = {}) {
  const chrome = findChrome()
  if (chrome === undefined) throw new Error('未找到 Chrome/Edge（无法截图检查板书）')
  const tmp = dataDir('tmp')
  const runId = newId('shot')
  const outFile = join(tmp, `${runId}.png`)
  const profileDir = join(tmp, `${runId}-profile`)
  mkdirSync(profileDir, { recursive: true })
  try {
    const scale = Number(options.scale) > 0 ? Number(options.scale) : 1
    await runChrome(chrome, [
      ...chromeArgs(profileDir),
      `--window-size=${width},${height}`,
      `--force-device-scale-factor=${scale}`,
      '--virtual-time-budget=2500',
      `--screenshot=${outFile}`,
      url,
    ])
    const data = readFileSync(outFile)
    if (data.length === 0) throw new Error('Chrome 截图输出为空')
    return data
  } finally {
    rmSync(outFile, { force: true })
    rmSync(profileDir, { recursive: true, force: true })
  }
}

/** Load a URL headlessly and read the page's self-reported size (`document.title = FLOWMEASURE:WxH`). */
export async function measureDocument(url) {
  const chrome = findChrome()
  if (chrome === undefined) throw new Error('未找到 Chrome/Edge（无法截图检查板书）')
  const tmp = dataDir('tmp')
  const runId = newId('measure')
  const profileDir = join(tmp, `${runId}-profile`)
  mkdirSync(profileDir, { recursive: true })
  try {
    const { stdout } = await runChrome(chrome, [
      ...chromeArgs(profileDir),
      '--window-size=1440,900',
      '--virtual-time-budget=2500',
      '--dump-dom',
      url,
    ])
    const m = /FLOWMEASURE:(\d+)x(\d+)/.exec(String(stdout ?? ''))
    if (!m) throw new Error('测量无边黑板尺寸失败（页面没有报告尺寸）')
    return { width: Math.max(320, Number(m[1])), height: Math.max(200, Number(m[2])) }
  } finally {
    rmSync(profileDir, { recursive: true, force: true })
  }
}

/** Print a URL to PDF; returns the PDF bytes. */
export async function printUrlToPdf(url) {
  const chrome = findChrome()
  if (chrome === undefined) throw new Error('未找到 Chrome/Edge（无法导出 PDF）')
  const tmp = dataDir('tmp')
  const runId = newId('pdf')
  const outFile = join(tmp, `${runId}.pdf`)
  const profileDir = join(tmp, `${runId}-profile`)
  mkdirSync(profileDir, { recursive: true })
  try {
    await runChrome(chrome, [
      ...chromeArgs(profileDir),
      '--virtual-time-budget=2500',
      '--no-pdf-header-footer',
      `--print-to-pdf=${outFile}`,
      url,
    ])
    const data = readFileSync(outFile)
    if (data.length === 0) throw new Error('Chrome PDF 输出为空')
    return data
  } finally {
    rmSync(outFile, { force: true })
    rmSync(profileDir, { recursive: true, force: true })
  }
}
