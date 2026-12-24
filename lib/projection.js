/** Session projection "aiTeach": the classroom state derived from the session log. */
import { assistantText } from './util.js'
import { parseTeachInput } from './prompt.js'
import { richInline } from './render.js'

/** Assessment questions: add pre-rendered HTML (markdown + KaTeX math) for the client. */
function withAssessHtml(args) {
  const src = args && typeof args === 'object' ? args : {}
  const list = Array.isArray(src.questions) ? src.questions : []
  return {
    ...src,
    questions: list.map(question => ({
      ...question,
      stemHtml: richInline(question?.stem, 800),
      optionsHtml: (Array.isArray(question?.options) ? question.options : []).map(option => richInline(option, 400)),
    })),
  }
}

export const TEACH_PROJECTION_KEY = 'aiTeach'

/** 学科归一化：只认这几个（语文/数学/英语/物理/化学/生物/其他）。 */
function normalizeSubject(value) {
  const s = String(value ?? '').trim()
  if (!s) return ''
  if (/语文/.test(s)) return '语文'
  if (/数学/.test(s)) return '数学'
  if (/英语|英文/.test(s)) return '英语'
  if (/物理/.test(s)) return '物理'
  if (/化学/.test(s)) return '化学'
  if (/生物/.test(s)) return '生物'
  return '其他'
}

function initialState() {
  return {
    active: false,
    phase: 'idle',
    topic: '',
    mode: '',
    assessment: null,
    assessAt: 0,
    plan: null,
    planAt: 0,
    subject: '',
    lesson: null,
    lessonAt: 0,
    prepRevision: 0,
    checked: {},
    live: null,
    liveSeq: 0,
    liveStartedAt: 0,
    liveSteps: 0,
    liveSays: [],
    notes: [],
    notesAt: 0,
    classLocked: false,
    taskSheet: null,
    taskSheetRevision: 0,
    taskSheetChecked: {},
    taskSubmission: [],
    taskPassed: {},
    homework: null,
    homeworkRevision: 0,
    homeworkChecked: { question: {}, answer: {} },
    homeworkGrading: null,
    pending: {},
    lastAssistant: null,
    assistantCount: 0,
    progress: null,
    updatedAt: 0,
  }
}

function pageNeedsCheck(page) {
  const blocks = Array.isArray(page?.blocks) ? page.blocks : []
  return blocks.some(block => block && ['formula', 'svg', 'image', 'video', 'quiz', 'game', 'geo'].includes(block.type))
}

function needsCheckOf(pages) {
  const list = Array.isArray(pages) ? pages : []
  return list.map((page, index) => (pageNeedsCheck(page) ? index : -1)).filter(index => index >= 0)
}

function freshActive(topic, mode, now) {
  return {
    ...initialState(),
    active: true,
    phase: 'starting',
    topic,
    mode: mode || '',
    updatedAt: now,
  }
}

function parseArgs(raw) {
  if (typeof raw !== 'string') return undefined
  try {
    const value = JSON.parse(raw)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

function eventTime(event) {
  const t = event?.data?.timestamp ?? event?.timestamp ?? event?.time
  if (typeof t === 'number') return t
  if (typeof t === 'string') {
    const parsed = Date.parse(t)
    if (!Number.isNaN(parsed)) return parsed
  }
  return 0
}

/**
 * The projection definition for `ctx.sessionProjections.register`.
 * State changes only when a teach_* tool call succeeds (tool/result without isError).
 */
export function createTeachProjection() {
  return {
    key: TEACH_PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: { parse: value => value },
    init: () => initialState(),
    apply(state, event) {
      const type = event?.type
      const data = event?.data

      if (type === 'command/run' && data?.name === 'teach') {
        const parsed = parseTeachInput(typeof data.args === 'string' ? data.args : '')
        return freshActive(parsed.topic, parsed.mode, eventTime(event))
      }

      if (type === 'user/message') {
        // A fresh /teach-style start is not needed here; kept for future signals.
        return state
      }

      if (type === 'tool/call') {
        const name = data?.name
        if (typeof name !== 'string' || !name.startsWith('teach_')) return state
        const callId = String(data.callId ?? '')
        if (callId === '') return state
        const args = parseArgs(data.arguments)
        if (args === undefined) return state
        return {
          ...state,
          pending: { ...state.pending, [callId]: { name, args, rev: state.prepRevision, hwRev: state.homeworkRevision, tsRev: state.taskSheetRevision } },
        }
      }

      if (type === 'tool/result') {
        const message = data?.message
        const callId = String(message?.toolCallId ?? '')
        const pending = state.pending[callId]
        if (callId === '' || pending === undefined) return state
        const rest = { ...state.pending }
        delete rest[callId]
        if (message?.isError === true) {
          return { ...state, pending: rest }
        }
        const now = eventTime(event)
        const args = pending.args
        switch (pending.name) {
          case 'teach_assess':
            return {
              ...state,
              pending: rest,
              active: true,
              phase: 'assess',
              assessment: withAssessHtml(args),
              assessAt: state.assessAt + 1,
              updatedAt: now,
            }
          case 'teach_plan':
            return {
              ...state,
              pending: rest,
              active: true,
              phase: 'plan',
              plan: args,
              planAt: state.planAt + 1,
              mode: state.mode === 'new' || state.mode === 'single'
                ? state.mode
                : (typeof args.mode === 'string' ? args.mode : (state.mode || 'course')),
              updatedAt: now,
            }
          case 'teach_prepare': {
            // 已经通过截图检查、且这次内容没有变的页，保留「已检查」状态：
            // 小改一页不用把整节课的截图检查重来一遍（省时间/token）。
            const nextRevision = state.prepRevision + 1
            const prevPages = Array.isArray(state.lesson?.pages) ? state.lesson.pages : []
            const nextPages = Array.isArray(args?.pages) ? args.pages : []
            const pageKey = page => {
              try { return JSON.stringify(page ?? null) } catch { return null }
            }
            const prevChecked = state.checked && typeof state.checked === 'object' ? state.checked : {}
            const checked = {}
            for (let i = 0; i < nextPages.length; i += 1) {
              if (prevChecked[i] !== state.prepRevision) continue
              const before = pageKey(prevPages[i])
              if (before !== null && before === pageKey(nextPages[i])) checked[i] = nextRevision
            }
            return {
              ...state,
              pending: rest,
              active: true,
              phase: 'prep',
              lesson: state.mode === 'single' ? { ...args, board: 'flow' } : args,
              lessonAt: state.lessonAt + 1,
              prepRevision: nextRevision,
              checked,
              subject: normalizeSubject(args?.subject) || state.subject || '',
              live: null,
              liveSeq: 0,
              liveStartedAt: 0,
              liveSteps: 0,
              liveSays: [],
              notes: [],
              notesAt: 0,
              updatedAt: now,
            }
          }
          case 'teach_step': {
            const pages = Array.isArray(state.lesson?.pages) ? state.lesson.pages : []
            const prev = state.live || {}
            let pageIndex = Number(args.pageIndex)
            if (!Number.isInteger(pageIndex)) pageIndex = Number.isInteger(prev.pageIndex) ? prev.pageIndex : 0
            pageIndex = Math.max(0, Math.min(Math.max(0, pages.length - 1), pageIndex))
            const blocks = Array.isArray(pages[pageIndex]?.blocks) ? pages[pageIndex].blocks : []
            let shown = Number(args.shown)
            if (!Number.isInteger(shown)) shown = blocks.length
            shown = Math.max(0, Math.min(blocks.length, shown))
            const seq = state.liveSeq + 1
            const say = typeof args.say === 'string' ? args.say : ''
            return {
              ...state,
              pending: rest,
              active: true,
              phase: 'live',
              live: {
                seq,
                pageIndex,
                shown,
                say,
                hold: args.hold === true,
                ...(Number.isInteger(Number(args.reveal)) && Number(args.reveal) >= 0 ? { reveal: Number(args.reveal) } : {}),
                ...(args.t !== undefined && args.t !== null && Number.isFinite(Number(args.t)) ? { t: Number(args.t) } : {}),
              },
              liveSeq: seq,
              liveSteps: state.liveSteps + 1,
              liveStartedAt: state.liveStartedAt || now,
              liveSays: [...(Array.isArray(state.liveSays) ? state.liveSays : []), { pageIndex, shown, say, hold: args.hold === true, at: now }].slice(-400),
              classLocked: true,
              updatedAt: now,
            }
          }
          case 'teach_check_page': {
            const raw = Array.isArray(args.pageIndices) ? args.pageIndices : [args.pageIndex]
            const list = raw.map(Number).filter(i => Number.isInteger(i))
            if (list.length === 0) return { ...state, pending: rest }
            if (pending.rev !== state.prepRevision) return { ...state, pending: rest }
            const checked = { ...state.checked }
            for (const pageIndex of list) checked[pageIndex] = state.prepRevision
            return { ...state, pending: rest, checked, updatedAt: now }
          }
          case 'teach_note': {
            const text = typeof args?.text === 'string' ? args.text.trim() : ''
            if (text === '') return { ...state, pending: rest }
            const prev = Array.isArray(state.notes) ? state.notes : []
            return {
              ...state,
              pending: rest,
              notes: [...prev, { text: text.slice(0, 800), at: now }].slice(-200),
              notesAt: now,
              updatedAt: now,
            }
          }
          case 'teach_progress':
            return { ...state, pending: rest, progress: args, updatedAt: now }
          case 'teach_end_class':
            return { ...state, pending: rest, active: true, phase: 'ended', live: null, endedAt: now, classLocked: true, updatedAt: now }
          case 'teach_homework': {
            const pages = Array.isArray(args.pages) ? args.pages : []
            const answerPages = Array.isArray(args.answerPages) ? args.answerPages : []
            return {
              ...state,
              pending: rest,
              active: true,
              phase: 'homework',
              homework: {
                courseId: typeof args.courseId === 'string' ? args.courseId : '',
                lessonIndex: Number(args.lessonIndex) > 0 ? Number(args.lessonIndex) : 1,
                title: typeof args.title === 'string' ? args.title : '',
                subtitle: typeof args.subtitle === 'string' ? args.subtitle : '',
                instructions: typeof args.instructions === 'string' ? args.instructions : '',
                questionPages: pages.length,
                answerPages: answerPages.length,
                needsCheckQuestion: needsCheckOf(pages),
                needsCheckAnswer: needsCheckOf(answerPages),
              },
              homeworkRevision: state.homeworkRevision + 1,
              homeworkChecked: { question: {}, answer: {} },
              homeworkGrading: null,
              updatedAt: now,
            }
          }
          case 'teach_tasksheet': {
            const pages = Array.isArray(args.pages) ? args.pages : []
            return {
              ...state,
              pending: rest,
              taskSheet: {
                courseId: typeof args.courseId === 'string' ? args.courseId : (state.lesson?.courseId || 'course'),
                lessonIndex: Number(args.lessonIndex) > 0 ? Number(args.lessonIndex) : (Number(state.lesson?.lessonIndex) || 1),
                title: typeof args.title === 'string' ? args.title : '学习任务单',
                subtitle: typeof args.subtitle === 'string' ? args.subtitle : '',
                instructions: typeof args.instructions === 'string' ? args.instructions : '',
                tasks: Array.isArray(args.tasks) ? args.tasks.map(t => String(t)).slice(0, 40) : [],
                pages: pages.length,
                needsCheck: needsCheckOf(pages),
              },
              taskSheetRevision: (Number(state.taskSheetRevision) || 0) + 1,
              taskSheetChecked: {},
              updatedAt: now,
            }
          }
          case 'teach_check_tasksheet_page': {
            const pageIndex = Number(args.pageIndex)
            if (!Number.isInteger(pageIndex)) return { ...state, pending: rest }
            if (pending.tsRev !== state.taskSheetRevision) return { ...state, pending: rest }
            const cur = state.taskSheetChecked && typeof state.taskSheetChecked === 'object' ? state.taskSheetChecked : {}
            return { ...state, pending: rest, taskSheetChecked: { ...cur, [pageIndex]: state.taskSheetRevision }, updatedAt: now }
          }
          case 'teach_check_homework_page': {
            const part = args.part === 'answer' ? 'answer' : 'question'
            const pageIndex = Number(args.pageIndex)
            if (!Number.isInteger(pageIndex)) return { ...state, pending: rest }
            if (pending.hwRev !== state.homeworkRevision) return { ...state, pending: rest }
            const current = state.homeworkChecked && typeof state.homeworkChecked === 'object' ? state.homeworkChecked : {}
            return {
              ...state,
              pending: rest,
              homeworkChecked: {
                question: current.question ?? {},
                answer: current.answer ?? {},
                [part]: { ...(current[part] ?? {}), [pageIndex]: state.homeworkRevision },
              },
              updatedAt: now,
            }
          }
          case 'teach_homework_grade':
            return { ...state, pending: rest, homeworkGrading: args, updatedAt: now }
          case 'teach_done': {
            if (state.homework) {
              // Keep the homework panel open after the lesson closes.
              return {
                ...initialState(),
                active: true,
                phase: 'homework',
                topic: state.topic,
                homework: state.homework,
                homeworkRevision: state.homeworkRevision,
                homeworkChecked: state.homeworkChecked,
                homeworkGrading: state.homeworkGrading,
                progress: state.progress,
                updatedAt: now,
              }
            }
            return initialState()
          }
          default:
            return { ...state, pending: rest }
        }
      }

      if (type === 'assistant/message') {
        const text = assistantText(data?.message)
        if (text === '') return state
        return {
          ...state,
          lastAssistant: { text, n: state.assistantCount + 1, at: eventTime(event) },
          assistantCount: state.assistantCount + 1,
        }
      }

      return state
    },
    wire: {
      summary: false,
      viewSchema: { parse: value => value },
      view: (state) => {
        // `pending` holds in-flight tool arguments (possibly a whole lesson); keep it host-side only.
        const { pending: _pending, ...visible } = state
        return visible
      },
    },
  }
}
