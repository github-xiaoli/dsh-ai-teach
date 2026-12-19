/** Global AI-teach settings persisted under <DSH_HOME>/ai-teach/settings.json. */
import { join } from 'node:path'
import { dataDir, readJson, str, writeJsonAtomic } from './util.js'

/** Curated edge-tts voices exposed by the Settings page. */
export const VOICES = [
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓 · 女声（推荐）' },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊 · 女声' },
  { id: 'zh-CN-YunxiNeural', name: '云希 · 男声' },
  { id: 'zh-CN-YunjianNeural', name: '云健 · 男声' },
  { id: 'zh-CN-YunyangNeural', name: '云扬 · 男声（新闻）' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', name: '晓北 · 东北女声' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', name: '晓妮 · 陕西女声' },
  { id: 'zh-HK-HiuGaaiNeural', name: '晓佳 · 粤语女声' },
  { id: 'zh-TW-HsiaoChenNeural', name: '晓臻 · 台湾女声' },
  { id: 'en-US-AriaNeural', name: 'Aria · English' },
]

export const VOICE_IDS = new Set(VOICES.map(v => v.id))

export const RATES = ['-15%', '-10%', '+0%', '+10%', '+20%']

export const DEFAULT_SETTINGS = {
  examName: '',
  examTime: '',
  goals: '',
  userName: '',
  aiName: '',
  voice: 'zh-CN-XiaoxiaoNeural',
  rate: '+0%',
  sttEnabled: true,
}

const settingsFile = () => join(dataDir(), 'settings.json')

function normalize(raw) {
  const value = raw && typeof raw === 'object' ? raw : {}
  const voice = str(value.voice, 80)
  const rate = str(value.rate, 8)
  return {
    examName: str(value.examName, 60),
    examTime: str(value.examTime, 40),
    goals: str(value.goals, 1000),
    userName: str(value.userName, 40),
    aiName: str(value.aiName, 40),
    voice: VOICE_IDS.has(voice) ? voice : DEFAULT_SETTINGS.voice,
    rate: RATES.includes(rate) ? rate : DEFAULT_SETTINGS.rate,
    sttEnabled: value.sttEnabled !== false,
  }
}

/** Read current settings (never throws). */
export function readSettings() {
  return normalize(readJson(settingsFile(), {}))
}

/** Merge a partial patch into settings and persist; returns the complete settings. */
export function writeSettings(patch) {
  const current = readSettings()
  const clean = {}
  if (patch && typeof patch === 'object') {
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) clean[key] = patch[key]
    }
  }
  const next = normalize({ ...current, ...clean })
  writeJsonAtomic(settingsFile(), next)
  return next
}

/** Lines describing the settings that the teacher model should respect. */
export function settingsPromptLines(settings, exam) {
  const lines = []
  const user = settings.userName || '同学'
  const ai = settings.aiName || 'AI 老师'
  lines.push(`- 称呼：你叫「${ai}」，称呼学生为「${user}」。`)
  if (exam.name || exam.countdown) {
    lines.push(`- 考试：${exam.name || '考试'}${exam.label ? `（${exam.label}）` : ''}${exam.countdown ? `，${exam.countdown}` : ''}。`)
  }
  if (settings.goals) lines.push(`- 学习目标：${settings.goals}`)
  return lines
}
