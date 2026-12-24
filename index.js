/**
 * AI 讲课 — Host half.
 *
 * Registers:
 *  - `/teach [主题]` human command (starts the classroom; logs command/run so the projection activates)
 *  - the `aiTeach` session projection (classroom state folded from the log)
 *  - the teach_* model tools (assessment, plan, prepare, screenshot check, status, progress, done)
 *  - the dynamic system-prompt section describing the classroom workflow and formats
 *  - Host web routes under /x-ai-teach for the browser classroom: settings, board HTML, answers,
 *    confirmation, interruptions, edge-tts synthesis, STT transcription and PDF export.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, resolve as resolvePath, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createTeachProjection } from './lib/projection.js'
import {
  PLUGIN_DIR, examInfo, newId, readJsonBody, sendJson, str, writeJsonAtomic,
} from './lib/util.js'
import { readSettings, writeSettings, VOICES, VOICE_IDS, RATES } from './lib/settings.js'
import {
  PAGE_CSS, buildHomeworkPrintDocument, buildHomeworkScreenshotDocument, buildNotesPrintDocument, buildPrintDocument,
  buildScreenshotDocument, homeworkNeedsCheck, pageNeedsCheck, renderBlockHtml, renderLessonPages,
  renderPageHtml, validateHomework, validateLesson,
} from './lib/render.js'
import {
  courseDir, exportDir, homeworkFile, homeworkPreviewDir, lessonFile, listCourses, loadHomework, loadTaskSheet,
  previewDir, saveHomework, saveLesson, savePlan, saveTaskSheet, taskSheetFile, updateProgress,
} from './lib/store.js'
import {
  askMessage, buildTeachPrompt, buildTeachRulesPrompt, buildTeachStatePrompt, checkinNoMessage, describeAnswers, endClassMessage, gameScoreMessage,
  homeworkSubmittedMessage, liveNextMessage, liveStartMessage, parseTeachInput, planConfirmMessage,
  planFeedbackMessage, prepFeedbackMessage, startMessage,
} from './lib/prompt.js'
import { readAttachmentBytes, readMediaBytes, saveMedia } from './lib/media.js'
import { synthesize } from './lib/tts.js'
import { zoomImage } from './lib/imageops.js'
import { findChrome, measureDocument, printUrlToPdf, screenshotUrl } from './lib/chrome.js'

export const name = 'ai-teach'
export const inject = ['commands', 'tools', 'systemPrompt', 'sessionProjections', 'webServer', 'agents']

const ROUTE_PREFIX = '/x-ai-teach'

/** Session ids we accept from the browser (the Host remains the authority inside each route). */
const SESSION_ID = /^[A-Za-z0-9._:-]{1,160}$/

export async function apply(ctx) {
  const projection = await ctx.sessionProjections.register(createTeachProjection())
  const renderToken = newId('tk')

  const web = ctx.webServer
  const origin = () => {
    try { return web.getOrigin() } catch { return '' }
  }

  // --- 无头 Chrome 用的「本地 html 文件」------------------------------------------------
  // DSH 0.3 起 web 路由要登录（cookie）→ 无头 Chrome 没 cookie，访问 /x-ai-teach/* 会 401。
  // 所以截图/打印时改为：把要渲染的 HTML 写到本地临时文件，用 file:// URL 交给 Chrome；
  // 同时把引用的 KaTeX css 内联（并设 base 让字体走本地文件）、把 media 图片转成 data URL。
  const assetsDir = resolvePath(PLUGIN_DIR, 'assets')
  let katexKit
  function katexInline() {
    if (katexKit) return katexKit
    try {
      const dir = join(assetsDir, 'katex')
      const css = readFileSync(join(dir, 'katex.min.css'), 'utf8')
      katexKit = { css, base: pathToFileURL(dir).href + '/' }
    } catch { katexKit = { css: '', base: '' } }
    return katexKit
  }
  function localizeHtml(rawHtml) {
    let html = String(rawHtml ?? '')
    const kit = katexInline()
    if (kit.css) {
      html = html.replace(/<link[^>]*x-ai-teach\/assets\/katex\/katex\.min\.css[^>]*>/g, `<base href="${kit.base}"><style>${kit.css}</style>`)
    }
    html = html.replace(/(src|href)="\/x-ai-teach\/media\/([A-Za-z0-9_-]{4,80})"/g, (m, attr, id) => {
      try {
        const e = readMediaBytes(id) || readAttachmentBytes(id)
        if (!e) return m
        return `${attr}="data:${e.mime};base64,${e.data.toString('base64')}"`
      } catch { return m }
    })
    return html
  }
  function tempHtmlFile(html) {
    const file = join(tmpdir(), `${newId('render')}.html`)
    writeFileSync(file, localizeHtml(html), 'utf8')
    return { file, url: pathToFileURL(file).href }
  }
  async function printHtmlToPdf(html) {
    const t = tempHtmlFile(html)
    try { return await printUrlToPdf(t.url) } finally { try { rmSync(t.file, { force: true }) } catch { /* ignore */ } }
  }

  // ---------------------------------------------------------------- helpers
  const stateOfAgent = (agent) => projection.stateOf(agent.session)

  function agentOf(sessionId) {
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return undefined
    return ctx.agents.get(sessionId)
  }

  async function cwdOf(exec) {
    const wd = ctx.get('workingDirectory')
    if (wd && exec?.agent) {
      try {
        const ensured = await wd.ensure(exec.agent, exec.signal)
        if (typeof ensured === 'string' && ensured.length > 0) return ensured
      } catch { /* fall through */ }
      try {
        const found = wd.get(exec.agent.session)
        if (typeof found === 'string' && found.length > 0) return found
      } catch { /* fall through */ }
    }
    return process.cwd()
  }

  async function cwdOfAgent(agent) {
    const wd = ctx.get('workingDirectory')
    if (wd && agent) {
      try {
        const ensured = await wd.ensure(agent)
        if (typeof ensured === 'string' && ensured.length > 0) return ensured
      } catch { /* fall through */ }
      try {
        const found = wd.get(agent.session)
        if (typeof found === 'string' && found.length > 0) return found
      } catch { /* fall through */ }
    }
    return process.cwd()
  }

  /**
   * Build one model-visible user message for the teacher agent.
   * IMPORTANT: a `user/message` session event is the message object itself, and the session log
   * validator requires `id` (non-empty string), `role: "user"` and `source.kind` — without them the
   * stored session fails to load ("… lacks an identified message").
   */
  function teacherUserMessage(text, source = { kind: 'user' }) {
    return {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source,
    }
  }

  /** Queue one model-visible user message for the teacher agent. */
  function sendToTeacher(agent, text) {
    try { stepGate.delete(String(agent.id)) } catch { /* ignore */ }
    return agent.followup(teacherUserMessage(text))
  }

  function settingsPayload() {
    const settings = readSettings()
    return { settings, exam: examInfo(settings), voices: VOICES, rates: RATES }
  }

  // --- 上课期间的工具锁：开始讲课 → 作业布置完（teach_done）之间只允许教学流程工具 ---------
  const CLASS_TOOLS_ALLOWED = new Set([
    'teach_step', 'teach_end_class', 'teach_progress', 'teach_tasksheet', 'teach_check_tasksheet_page', 'teach_view_task_submission', 'teach_homework', 'teach_check_homework_page',
    'teach_homework_grade', 'teach_view_submission', 'teach_done', 'teach_export_pack', 'teach_status',
    'teach_load_pack', 'teach_note', 'teach_zoom_image', 'ask_user_question',
  ])
  /** Sessions where the student explicitly allowed other tools during class. */
  const classToolsUnlocked = new Set()
  /** teach_step(hold:true) 之后：等学生（听完/继续/作答/提问/结束）才允许下一次 teach_step。 */
  const stepGate = new Set()

  try {
    ctx.tools.guard((execution) => {
      try {
        const agent = execution?.agent
        const name = execution?.name
        if (!agent || typeof name !== 'string') return undefined
        // teach_step 之后这一轮必须结束：别抢着再调别的工具（尤其别在 hold:true 还在等学生时就 teach_end_class 下课）
        if (stepGate.has(String(agent.id)) && name !== 'teach_step' && name !== 'teach_note') {
          return { reason: `⛔ 上一段 teach_step 刚说完，还在等学生（「学生听完了这一段」/点「继续」）：本轮请直接结束，不要调用「${name}」。等学生回应后的下一轮再继续（下一段 teach_step；确认讲完了才 teach_end_class 下课）。` }
        }
        if (CLASS_TOOLS_ALLOWED.has(name)) return undefined
        if (classToolsUnlocked.has(String(agent.id))) return undefined
        const state = stateOfAgent(agent)
        if (!state || state.classLocked !== true) return undefined
        return {
          reason: `上课期间（已开始讲课 → 作业布置完成前）不允许调用「${name}」：只允许教学流程工具（teach_step / teach_end_class / teach_progress / ask_user_question / teach_homework / teach_check_homework_page / teach_homework_grade / teach_done …）。如果确实需要，请先向学生说明，并请学生点课堂里的「🔒 只允许教学工具」开关放行。`,
        }
      } catch {
        return undefined
      }
    })
  } catch { /* older DSH without tool guards: prompt rule still applies */ }

  // ---------------------------------------------------------------- /teach command
  /** Attachments submitted with /teach, kept per Session until teach_view_attachments reads them. */
  const pendingTeachAttachments = new Map()
  /** Homework submissions kept per Session until teach_view_submission reads them. */
  const pendingSubmissions = new Map()

  ctx.commands.register({
    name: 'teach',
    description: 'AI 讲课：打开黑板课堂（先评估，再讲课）',
    input: { hint: '<主题>（可加参数 mode 1 讲题 / mode 2 新课，如：/teach mode 2 高一化学 物质的量；也可附带图片/文件）', attachments: true },
    handler: async ({ agent, rawInput, attachments }) => {
      classToolsUnlocked.delete(String(agent.id))
      const parsed = parseTeachInput(rawInput)
      const topic = parsed.topic
      const mode = parsed.mode
      const extra = Array.isArray(attachments) ? attachments : []
      const images = extra.filter(block => block && block.type === 'image' && block.attachment).map(block => block.attachment)
      const files = extra.filter(block => block && block.type === 'file' && block.attachment).map(block => block.attachment)
      if (images.length > 0 || files.length > 0) {
        pendingTeachAttachments.set(agent.id, { images, files })
      }
      const hints = []
      if (images.length > 0) hints.push(`学生随 /teach 附带了 ${images.length} 张图片，请先调用 teach_view_attachments 查看图片内容再开始。`)
      if (files.length > 0) hints.push(`学生随 /teach 附带了 ${files.length} 个文件（${files.map(file => file.name || '未命名文件').join('、')}），请调用 teach_view_attachments 查看附件。`)
      const body = topic.length > 0
        ? startMessage(topic)
        : extra.length > 0
          ? '我发了一些图片/文件，请先看懂附件里的内容，再根据它给我讲课。'
          : startMessage('')
      const modeNote = mode === 'new'
        ? '〔本次课堂类型：新课（mode 2）〕'
        : mode === 'single'
          ? '〔本次课堂类型：讲题（mode 1）〕'
          : ''
      const text = [body, modeNote, hints.length > 0 ? `（${hints.join(' ')}）` : ''].filter(Boolean).join('\n')
      try {
        // Attachment bytes stay in the attachment store: the teacher reads them through
        // teach_view_attachments (image blocks in a user message are not accepted by every adapter).
        await agent.followup(teacherUserMessage(text))
      } catch (error) {
        return { kind: 'error', text: `AI 讲课启动失败：${String(error?.message ?? error)}` }
      }
      const modeLabel = mode === 'new' ? '（新课）' : mode === 'single' ? '（讲题）' : ''
      return {
        kind: 'success',
        text: topic
          ? `AI 课堂已开始：${topic}${modeLabel}${extra.length > 0 ? `（含 ${extra.length} 个附件）` : ''}`
          : extra.length > 0
            ? `AI 课堂已开始：老师会先看你的 ${extra.length} 个附件`
            : 'AI 课堂已开始：请告诉老师你想学什么。',
      }
    },
  })

  // ---------------------------------------------------------------- system prompt sections
  // 规则段（静态：按学科 / 模式按需拼接；同一节课文本不变 → DSH 只发一次）
  ctx.systemPrompt.section({
    name: 'ai-teach:rules',
    order: 420,
    text: (context) => {
      try {
        const agent = context?.agent
        if (!agent) return ''
        const state = projection.stateOf(agent.session)
        if (!state || state.active !== true) return ''
        return buildTeachRulesPrompt(state, readSettings())
      } catch {
        return ''
      }
    },
  })
  // 状态段（动态：每步变 → 只重发这一小段）
  ctx.systemPrompt.section({
    name: 'ai-teach:state',
    order: 421,
    text: (context) => {
      try {
        const agent = context?.agent
        if (!agent) return ''
        const state = projection.stateOf(agent.session)
        if (!state || state.active !== true) return ''
        return buildTeachStatePrompt(state, readSettings())
      } catch {
        return ''
      }
    },
  })

  // ---------------------------------------------------------------- tools
  ctx.tools.register({
    name: 'teach_assess',
    description: 'Show a short pre-class assessment on the AI classroom blackboard (1–4 short questions: single / multi / fill). '
      + 'Call this before teaching to gauge the student\'s level; end your turn after calling and wait for the student\'s submitted answers.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '评估标题，如「课前小测」' },
        intro: { type: 'string', description: '一句引导语' },
        questions: {
          type: 'array', description: '1–4 道评估题',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '题目 id（可省略，默认 q1、q2…）' },
              type: { type: 'string', enum: ['single', 'multi', 'fill'], description: 'single 单选；multi 多选；fill 填空' },
              stem: { type: 'string', description: '题干（可含 `$...$` LaTeX 数学公式；≤300 字）' },
              options: { type: 'array', items: { type: 'string' }, description: 'single/multi 的选项文字（2–6 个，不要带 A. 前缀；可含 `$...$` 公式）' },
              image: { type: 'string', description: '可选：题目配图（media:<id>，先用 teach_save_media 存图）' },
              answer: { description: '参考答案（可选）：single 写选项下标或字母；multi 写数组；fill 写文字' },
              explanation: { type: 'string', description: '答案解析（可选）' },
              placeholder: { type: 'string', description: 'fill 填空提示（可选）' },
            },
            required: ['type', 'stem'],
          },
        },
      },
      required: ['questions'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, count: { type: 'integer' }, message: { type: 'string' } },
        required: ['ok', 'count', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const questions = Array.isArray(args.questions) ? args.questions : []
      if (questions.length === 0 || questions.length > 8) throw new Error('teach_assess 需要 1–8 道题')
      const seen = new Set()
      questions.forEach((question, index) => {
        const label = `第 ${index + 1} 题`
        if (question === null || typeof question !== 'object') throw new Error(`${label} 必须是对象`)
        if (!['single', 'multi', 'fill'].includes(question.type)) throw new Error(`${label} 的 type 只能是 single / multi / fill`)
        if (str(question.stem, 300).length === 0) throw new Error(`${label} 缺少 stem 题干`)
        if (question.type === 'single' || question.type === 'multi') {
          if (!Array.isArray(question.options) || question.options.length < 2) throw new Error(`${label} 是选择题，需要至少 2 个 options`)
        }
        const id = str(question.id, 40) || `q${index + 1}`
        if (seen.has(id)) throw new Error(`题目 id 重复：${id}`)
        seen.add(id)
        if (question.image !== undefined && question.image !== null && question.image !== '') {
          const raw = str(question.image, 300).trim()
          if (!/^media:[A-Za-z0-9_-]{4,80}$/.test(raw)) throw new Error(`${label} 的 image 必须是 media:<id>（先用 teach_save_media 存图片）`)
        }
      })
      return {
        ok: true,
        count: questions.length,
        message: `评估题（${questions.length} 题）已显示在黑板上。请结束本轮，等待学生提交答案（系统会把学生的作答转给你）。`,
      }
    },
  })

  ctx.tools.register({
    name: 'teach_plan',
    description: 'Show a systematic-course teaching plan on the classroom blackboard and wait for the student to confirm it. '
      + 'Use only for systematic subjects (e.g. a whole book or a chapter system); for a single problem skip this tool. End your turn after calling.',
    parameters: {
      type: 'object',
      properties: {
        courseId: { type: 'string', description: '英文短横线标识，如 chem-required-1（用作工作区文件夹名）' },
        title: { type: 'string', description: '课程名，如「高一化学 必修一」' },
        mode: { type: 'string', enum: ['course', 'single'], description: '通常为 course' },
        overview: { type: 'string', description: '2–4 句话的课程思路' },
        goals: { type: 'array', items: { type: 'string' }, description: '本课程学习目标（2–4 条）' },
        lessons: {
          type: 'array', description: '课时列表',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              focus: { type: 'string', description: '本课重点（一句话）' },
              durationMin: { type: 'integer', description: '预计分钟数' },
            },
            required: ['title'],
          },
        },
      },
      required: ['courseId', 'title', 'overview', 'lessons'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, courseId: { type: 'string' }, lessons: { type: 'integer' }, message: { type: 'string' } },
        required: ['ok', 'courseId', 'lessons', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      if (str(args.title, 200).length === 0) throw new Error('teach_plan 缺少 title')
      if (str(args.courseId, 80).length === 0) throw new Error('teach_plan 缺少 courseId')
      if (!Array.isArray(args.lessons) || args.lessons.length === 0) throw new Error('teach_plan 的 lessons 必须是非空数组')
      if (args.lessons.length > 40) throw new Error('teach_plan 的 lessons 最多 40 节')
      const before = exec.agent ? stateOfAgent(exec.agent) : undefined
      if (before && before.assessAt === 0) {
        throw new Error('还没有做过课前评估：请先调用 teach_assess 出评估题，等学生提交答案并点评之后再给出教学方案。')
      }
      const cwd = await cwdOf(exec)
      const plan = savePlan(cwd, args)
      return {
        ok: true,
        courseId: plan.courseId,
        lessons: plan.lessons.length,
        message: `教学方案《${plan.title}》（共 ${plan.lessons.length} 课）已显示在黑板上并保存到工作区 teach/courses/${plan.courseId}/。`
          + '请结束本轮，等待学生确认教学方案（系统会转来「学生确认了教学方案」的消息）。',
      }
    },
  })

  ctx.tools.register({
    name: 'teach_prepare',
    description: 'Prepare one lesson: several blackboard pages (structured blocks) plus a spoken script per page. '
      + 'Saves the lesson to the workspace and shows it on the classroom blackboard for the student to start. '
      + 'Returns the page indices that contain formulas/charts — those pages MUST each be checked with teach_check_page before class.',
    parameters: {
      type: 'object',
      properties: {
        courseId: { type: 'string', description: '课程标识（与 teach_plan 一致；单题可写 single-problem）' },
        lessonIndex: { type: 'integer', description: '第几课（从 1 开始；单题写 1）' },
        subject: { type: 'string', enum: ['语文', '数学', '英语', '物理', '化学', '生物', '其他'], description: '学科（新课先选学科后填）：决定发给模型的学科教学法与画图片段（物理/化学带电路图，数学带 geo，语文/英语带 TTS）' },
        title: { type: 'string', description: '本节标题' },
        subtitle: { type: 'string', description: '副标题（可选）' },
        board: { type: 'string', enum: ['flow', 'pages'], description: '讲题（mode 1）必须写 "flow"：无边黑板——pages 只有 1 页、内容不分页、自动分列；分页板书（新课）不用写' },
        background: { type: 'string', description: '可选：黑板背景图（teach_background 返回的 media:<id>）——新课美化用，整节课所有页通用' },
        figure: {
          type: 'object',
          description: '可选：题目的原图（带数据标注的 SVG），放到没有图的页面时系统会把它钉在黑板一角，保证图始终可见',
          properties: { svg: { type: 'string' }, caption: { type: 'string' } },
          required: ['svg'],
        },
        pages: {
          type: 'array', description: '板书页（每页）',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: '页标题' },
              role: { type: 'string', enum: ['intro', 'content', 'summary', 'notes'], description: '新课第 1 页写 intro（课前导入），最后一页写 summary（本课总结），课堂笔记页写 notes' },
              blocks: { type: 'array', description: '板书块（heading/text/list/formula/svg/note/table/image/video/steps/quiz/game/geo/break/section）；任何块可加 x/y 自由定位（讲题板块见 prompt）' },
              script: { type: 'string', description: '已废弃（现场讲课用 teach_step，不再播放 script）；可省略' },
            },
            required: ['title', 'blocks'],
          },
        },
      },
      required: ['title', 'pages'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          courseId: { type: 'string' },
          lessonIndex: { type: 'integer' },
          pages: { type: 'integer' },
          needsCheck: { type: 'array', items: { type: 'integer' } },
          message: { type: 'string' },
        },
        required: ['ok', 'courseId', 'lessonIndex', 'pages', 'needsCheck', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      // 模型有时把 pages 传成 JSON 字符串 / 漏 title —— 自动纠正，别让整个备课白跑（每次重试都烧 token）
      let pagesStringError = ''
      if (args && typeof args.pages === 'string') {
        try {
          const parsed = JSON.parse(args.pages)
          if (Array.isArray(parsed)) args = { ...args, pages: parsed }
        } catch {
          pagesStringError = `你把 pages 写成了字符串，而且这段字符串不是合法 JSON（长度 ${args.pages.length}，多半是内容太长被截断了）。→ 直接把 pages 写成数组对象（不要是字符串）：teach_prepare({ ..., pages: [ { title, blocks: [...] } ] })。内容太多就精简：讲题 3–6 个板块、每块文字简短（≤120 字）。`
        }
      }
      if (pagesStringError) throw new Error('板书校验未通过：\n- ' + pagesStringError)
      if (args && (typeof args.title !== 'string' || args.title.trim() === '')) {
        const t = Array.isArray(args.pages) && args.pages[0] && typeof args.pages[0].title === 'string' ? args.pages[0].title : ''
        if (t.trim() !== '') args = { ...args, title: t.trim() }
      }
      try { if (exec.agent) stepGate.delete(String(exec.agent.id)) } catch { /* ignore */ }
      const stateBefore = exec.agent ? stateOfAgent(exec.agent) : undefined
      const check = validateLesson(args, { requireScript: false })
      if (check.errors.length > 0) {
        throw new Error(`板书校验未通过，请修正后重新调用 teach_prepare：\n- ${check.errors.slice(0, 20).join('\n- ')}`)
      }
      if (stateBefore && stateBefore.assessAt === 0 && stateBefore.mode !== 'single') {
        throw new Error('还没有做过课前评估：请先调用 teach_assess 出评估题，等学生提交答案之后再备课。')
      }
      if (stateBefore && stateBefore.mode === 'single') {
        if (args.board !== 'flow') {
          throw new Error('讲题（mode 1）用「无边黑板」：teach_prepare 里要加 "board":"flow"，pages 只有 1 页——把题干（全文）+ 题图 + 完整过程都放进 pages[0].blocks（要分列就插 {"type":"break"}）。')
        }
        const page0 = Array.isArray(args.pages) ? args.pages[0] : undefined
        const blocks0 = Array.isArray(page0?.blocks) ? page0.blocks : []
        if (blocks0.length < 3) {
          throw new Error('讲题无边黑板内容太少：pages[0].blocks 里至少要有「题目（题干全文）→ 过程 → 答案」几块；请补全再 teach_prepare。')
        }
      }
      if (stateBefore && stateBefore.mode === 'new') {
        const pages = Array.isArray(args.pages) ? args.pages : []
        const isIntro = page => page && (page.role === 'intro' || /导入/.test(String(page.title || '')))
        const isSummary = page => page && (page.role === 'summary' || /总结|小结/.test(String(page.title || '')))
        const missing = []
        if (!pages.some(isIntro)) missing.push('缺「课前导入」页：把第 1 页加上 role:"intro"（或标题含「导入」），内容要有情境/问题引入 + 本课目标')
        if (!pages.some(isSummary)) missing.push('缺「本课总结」页：把最后一页加上 role:"summary"（或标题含「总结」），内容要有知识结构 + 易错点 + 作业预告')
        if (missing.length > 0) {
          throw new Error(`新课（mode 2）课件还缺东西：\n- ${missing.join('\n- ')}\n补好后重新调用 teach_prepare。`)
        }
      }
      if (stateBefore && stateBefore.plan && stateBefore.planAt > 0 && stateBefore.lessonAt === 0) {
        // first lesson after the plan: fine only when the student confirmed (we rely on the steer message)
      }
      const cwd = await cwdOf(exec)
      const state = exec.agent ? stateOfAgent(exec.agent) : undefined
      const saved = saveLesson(cwd, args, state?.plan?.courseId ?? args.courseId, args.lessonIndex ?? 1)
      const needsCheck = check.needsCheck
      const notes = check.warnings.slice(0, 8)
      let message = saved.lesson.board === 'flow'
        ? `讲题无边黑板《${saved.lesson.title}》已生成（1 块长黑板 / ${(saved.lesson.pages[0]?.blocks || []).length} 个 block），已保存到工作区 teach/courses/${saved.courseId}/lessons/${saved.lessonIndex}.json。`
        : `板书《${saved.lesson.title}》已生成（共 ${saved.lesson.pages.length} 页），已保存到工作区 teach/courses/${saved.courseId}/lessons/${saved.lessonIndex}.json。`
      if (needsCheck.length > 0) {
        message += `\n以下页面含公式/图表，必须逐页调用 teach_check_page 查看渲染截图，确认没有乱码、错位或溢出：`
          + needsCheck.map(index => `第 ${index + 1} 页（pageIndex=${index}）`).join('、') + '。'
      } else {
        message += '\n本课不含公式/图表，无需截图检查。可以直接请学生点击「开始上课」。'
      }
      if (notes.length > 0) message += `\n排版提醒：${notes.join('；')}`
      if (state && state.mode === 'new') {
        const pages = Array.isArray(args.pages) ? args.pages : []
        let interactions = 0
        for (const page of pages) {
          for (const block of (Array.isArray(page?.blocks) ? page.blocks : [])) {
            if (block && (block.type === 'quiz' || block.type === 'game')) interactions += 1
          }
        }
        message += `\n新课提示：当前互动块（quiz/game）${interactions} 个（要求互动点合计 ≥3，含 hold 提问）；目标 35–45 分钟——上课时用 teach_step 一段段说满。`
      }
      message += '\n检查通过后告诉学生「检查完毕，点击开始上课」；学生点开始后你会收到「【开始上课】」，再用 teach_step 现场讲（不再播放提前写的 script）。'
      return {
        ok: true,
        courseId: saved.courseId,
        lessonIndex: saved.lessonIndex,
        pages: saved.lesson.pages.length,
        needsCheck,
        message,
      }
    },
  })

  ctx.tools.register({
    name: 'teach_check_page',
    description: 'Render prepared board pages exactly as the classroom shows them (headless Chrome screenshot) and return the PNG images plus layout notes. '
      + 'Pass one page (pageIndex) or several pages at once (pageIndices:[0,1,2]) — batching saves a lot of time and tokens. '
      + 'Use it for every page that contains formulas/charts/quiz/game; fix the lesson and re-prepare if anything is broken.',
    parameters: {
      type: 'object',
      properties: {
        pageIndex: { type: 'integer', description: '要检查的页序号（0 起始）' },
        pageIndices: { type: 'array', items: { type: 'integer' }, description: '可选：一次查多页（如 [0,1,2]），比逐页调用省很多时间/token' },
        confirm: { type: 'boolean', description: '可选：截图失败时，老师已自行核对（或用其它办法看过）并确认这一页没问题 → 传 true 直接把该页记为已检查（不截图）' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          pageIndex: { type: 'integer' },
          notes: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' },
          image: {
            type: 'object',
            properties: {
              attachmentId: { type: 'string' },
              mediaType: { type: 'string' },
              bytes: { type: 'integer' },
              width: { type: 'integer' },
              height: { type: 'integer' },
              name: { type: 'string' },
            },
            required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
          },
          images: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                attachmentId: { type: 'string' },
                mediaType: { type: 'string' },
                bytes: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
                name: { type: 'string' },
              },
              required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
            },
          },
        },
        required: ['ok', 'pageIndex', 'notes', 'message'],
      },
      render: (_args, value) => {
        const blocks = [{ type: 'text', text: value.message }]
        const list = Array.isArray(value.images) ? value.images : (value.image ? [value.image] : [])
        for (const image of list) {
          blocks.push({
            type: 'image',
            attachment: {
              attachmentId: image.attachmentId,
              mediaType: image.mediaType,
              bytes: image.bytes,
              width: image.width,
              height: image.height,
              ...(image.name === undefined ? {} : { name: image.name }),
            },
          })
        }
        return blocks
      },
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('teach_check_page 需要在一个会话中调用')
      const state = stateOfAgent(agent)
      const lesson = state?.lesson
      const pages = Array.isArray(lesson?.pages) ? lesson.pages : []
      const rawIdx = Array.isArray(args.pageIndices) ? args.pageIndices : [args.pageIndex]
      const indices = [...new Set(rawIdx.map(Number).filter(i => Number.isInteger(i) && i >= 0 && i < pages.length))].sort((a, b) => a - b)
      if (indices.length === 0) {
        throw new Error(`pageIndex 无效：当前板书共 ${pages.length} 页（0–${Math.max(0, pages.length - 1)}）`)
      }
      const cwd = await cwdOf(exec)
      const allNotes = []
      const chunks = []
      const images = []
      const warningsAll = validateLesson(lesson, { requireScript: false }).warnings
      for (const pageIndex of indices) {
        const page = pages[pageIndex]
        const notes = []
        const pageCheck = validateLesson({ ...lesson, pages: [page] }, { requireScript: false })
        const pageErrors = pageCheck.errors.filter(line => line.startsWith('第 1 页'))
        notes.push(...pageErrors.map(line => line.replace('第 1 页', `第 ${pageIndex + 1} 页`)))
        notes.push(...warningsAll.filter(line => line.startsWith(`第 ${pageIndex + 1} 页`)))
        if (pageNeedsCheck(page)) notes.push('本页含公式/图表：请重点核对公式符号、上下标与图形标注是否正确。')

        let imageMeta
        let screenshotNote = ''
        let shotW = 1440
        let shotH = 900
        try {
          if (args.confirm === true) {
            screenshotNote = '（老师已自行核对并确认，未截图）'
          } else {
            const base = origin()
            const flow = lesson?.board === 'flow'
            const tmpHtml = tempHtmlFile(buildScreenshotDocument(renderPageHtml(page, pageIndex, pages.length, { flow, background: lesson?.background }), base, { flow }))
            let png
            try {
              if (flow) {
                // 无边黑板：先量出整块黑板（宽×全高），再按这个尺寸截图
                const size = await measureDocument(tmpHtml.url)
                shotW = size.width
                shotH = Math.min(size.height, 12000)
              }
              const flowScale = flow && shotW > 3000 ? 3000 / shotW : 1
              png = await screenshotUrl(tmpHtml.url, shotW, shotH, { scale: flowScale })
            } finally {
              try { rmSync(tmpHtml.file, { force: true }) } catch { /* ignore */ }
            }
            // Persist a preview copy next to the lesson for the user.
            try {
              const dir = previewDir(cwd, state?.lesson?.courseId ?? 'course')
              mkdirSync(dir, { recursive: true })
              writeFileSync(join(dir, `lesson-${state?.lesson?.lessonIndex ?? 1}-page-${pageIndex + 1}.png`), png)
            } catch { /* preview copy is best effort */ }
            const attachments = ctx.get('attachments')
            if (attachments && typeof attachments.saveImage === 'function') {
              const ref = await attachments.saveImage({ data: new Uint8Array(png), mediaType: 'image/png', name: `teach-page-${pageIndex + 1}.png` })
              imageMeta = {
                attachmentId: ref.attachmentId,
                mediaType: ref.mediaType,
                bytes: ref.bytes,
                width: ref.width,
                height: ref.height,
                ...(ref.name === undefined ? {} : { name: ref.name }),
              }
            } else {
              screenshotNote = '（当前未挂载附件服务，截图未随工具结果返回）'
            }
          }
        } catch (error) {
          notes.push(`截图失败：${String(error?.message ?? error)}`)
        }

        let chunk = args.confirm === true
          ? `第 ${pageIndex + 1} 页：老师已确认（未截图）→ 记为已检查。${screenshotNote}`
          : `第 ${pageIndex + 1} 页渲染截图${imageMeta ? '如下' : '获取失败'}（${shotW}×${shotH}）。${screenshotNote}`
        if (notes.length > 0) chunk += `\n版面提示：${notes.join('；')}`
        chunks.push(chunk)
        allNotes.push(...notes)
        if (imageMeta) images.push(imageMeta)
      }
      const message = `${chunks.join('\n')}\n请对照截图确认：公式是否乱码/缺失、图表是否错位或被裁剪、文字是否溢出黑板（截图底部红条表示溢出）。确认无误后再继续检查或请学生开始上课；有问题就修改并重新调用 teach_prepare。`
      return { ok: true, pageIndex: indices[0], notes: allNotes, message, ...(images.length > 0 ? { image: images[0], images } : {}) }
    },
  })

  ctx.tools.register({
    name: 'teach_view_attachments',
    description: 'Load the images/files the student attached to /teach. Returns the images as image content blocks so you can read '
      + 'problem screenshots and diagrams before teaching; call it first whenever the /teach message mentions attachments.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          images: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                attachmentId: { type: 'string' },
                mediaType: { type: 'string' },
                bytes: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
                name: { type: 'string' },
              },
              required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
            },
          },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: { name: { type: 'string' }, bytes: { type: 'integer' } },
              required: ['name', 'bytes'],
            },
          },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => {
        const blocks = [{ type: 'text', text: value.message }]
        for (const image of value.images || []) {
          blocks.push({
            type: 'image',
            attachment: {
              attachmentId: image.attachmentId,
              mediaType: image.mediaType,
              bytes: image.bytes,
              width: image.width,
              height: image.height,
              ...(image.name === undefined ? {} : { name: image.name }),
            },
          })
        }
        return blocks
      },
    },
    async execute(_args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('teach_view_attachments 需要在一个会话中调用')
      const pending = pendingTeachAttachments.get(agent.id)
      if (!pending || (pending.images.length === 0 && pending.files.length === 0)) {
        return { ok: true, message: '当前没有待查看的 /teach 附件。', images: [], files: [] }
      }
      const images = pending.images.map(image => ({
        attachmentId: String(image.attachmentId),
        mediaType: String(image.mediaType),
        bytes: Number(image.bytes) || 0,
        width: Number(image.width) || 0,
        height: Number(image.height) || 0,
        ...(image.name ? { name: String(image.name) } : {}),
      }))
      const files = pending.files.map(file => ({ name: String(file.name || '未命名文件'), bytes: Number(file.bytes) || 0 }))
      const fileNote = files.length > 0 ? `另有 ${files.length} 个文件：${files.map(file => `${file.name}（${file.bytes} 字节）`).join('、')}。` : ''
      const message = images.length > 0
        ? `学生随 /teach 附带的 ${images.length} 张图片如下。${fileNote}请据此判断题目与知识点；讲题时必须把原图画到板书上，并尽量与原图一致。`
          + `\n要把原图贴到黑板上，直接写 image 块：{"type":"image","src":"media:${images[0].attachmentId}"}（attachmentId 就是上面每个图片的 attachmentId，如 sha256:…；原样用就行）。`
        : `学生随 /teach 附带了 ${files.length} 个文件：${files.map(file => `${file.name}（${file.bytes} 字节）`).join('、')}。当前只能看到文件名与大小；需要内容时请让学生在对话里贴出文本内容或说明文件要点。`
      // Images are consumed after this view; file metadata stays available for repeat calls.
      pendingTeachAttachments.set(agent.id, { images: [], files: pending.files })
      return { ok: true, message, images, files }
    },
  })

  ctx.tools.register({
    name: 'teach_save_media',
    description: 'Download an image or video from the web (a direct URL found with web_search / web_fetch) into the classroom media store and return a '
      + '`media:<id>` src for an `image` or `video` block of a teach_prepare page. Images ≤ 10MB, videos ≤ 60MB (mp4/webm direct files only).',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '图片或视频的 http(s) 直链' },
        kind: { type: 'string', enum: ['image', 'video'], description: '可选：image 或 video（默认按响应类型判断）' },
        caption: { type: 'string', description: '可选：给这张图/视频的一句话说明' },
      },
      required: ['url'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          mediaId: { type: 'string' },
          src: { type: 'string' },
          kind: { type: 'string' },
          mime: { type: 'string' },
          bytes: { type: 'integer' },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const raw = str(args.url, 2000).trim()
      if (!/^https?:\/\//i.test(raw)) throw new Error('url 必须是 http(s) 链接')
      const kindHint = args.kind === 'video' ? 'video' : args.kind === 'image' ? 'image' : ''
      let response
      try {
        response = await fetch(raw, {
          redirect: 'follow',
          signal: AbortSignal.timeout(30000),
          headers: { 'user-agent': 'Mozilla/5.0 (dsh-ai-teach media)' },
        })
      } catch (error) {
        throw new Error(`下载失败：${String(error?.message ?? error)}`)
      }
      if (!response.ok) throw new Error(`下载失败：HTTP ${response.status}`)
      const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
      const kind = mime.startsWith('video/') ? 'video' : mime.startsWith('image/') ? 'image' : kindHint
      if (!kind) {
        throw new Error(`该链接不是可用的图片/视频（Content-Type: ${mime || '未知'}）。请换成图片直链（.jpg/.png/.webp/.svg）或视频直链（.mp4/.webm）。`)
      }
      if (kind === 'image' && !['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml'].includes(mime)) {
        throw new Error(`不支持的图片格式：${mime || '未知'}`)
      }
      if (kind === 'video' && !['video/mp4', 'video/webm'].includes(mime)) {
        throw new Error(`不支持的视频格式：${mime || '未知'}（只支持 mp4 / webm 直链）`)
      }
      const limit = kind === 'video' ? 60 * 1024 * 1024 : 10 * 1024 * 1024
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.length === 0) throw new Error('下载到的内容为空')
      if (bytes.length > limit) throw new Error(`${kind === 'video' ? '视频' : '图片'}太大（${Math.round(bytes.length / 1048576)}MB），请换更小的素材`)
      let name = ''
      try { name = decodeURIComponent(new URL(raw).pathname.split('/').pop() || '') } catch { /* ignore */ }
      const saved = saveMedia(bytes, mime, name)
      const caption = str(args.caption, 200)
      const example = kind === 'video'
        ? `{"type":"video","src":"${saved.src}","caption":"${caption || '…'}"}`
        : `{"type":"image","src":"${saved.src}","caption":"${caption || '…'}"}`
      return {
        ok: true,
        mediaId: saved.id,
        src: saved.src,
        kind,
        mime,
        bytes: saved.bytes,
        message: `已保存${kind === 'video' ? '视频' : '图片'}（${Math.round(saved.bytes / 1024)}KB，${mime}）：${saved.src}。在 teach_prepare 的页面 blocks 里用 ${example} 引用它；含图片/视频的页会进入截图自检。`,
      }
    },
  })

  ctx.tools.register({
    name: 'teach_background',
    description: 'Generate a background image for the board with the public text-to-image service Pollinations (free, no key): builds '
      + 'https://image.pollinations.ai/prompt/<prompt>?width=&height=&seed=&model=&nologo=true, downloads the picture into the classroom media store and returns '
      + '`media:<id>`. Pass it to teach_prepare as `background: "media:<id>"` (applies to every page of the lesson, dimmed behind the text). For 新课 beautification only.',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '画面描述——建议英文、具体（主题+场景+风格+色调，如 "a serene sunlit forest with tall trees and a misty path"）；不要要求画面里出现文字' },
        width: { type: 'integer', description: '宽（默认 1024，256–1600）' },
        height: { type: 'integer', description: '高（默认 1024，256–1600）' },
        seed: { type: 'integer', description: '可选随机种子（固定它，微调提示词时构图基本不变）' },
        model: { type: 'string', description: '可选模型（默认 flux，也可 turbo）' },
      },
      required: ['prompt'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          mediaId: { type: 'string' },
          src: { type: 'string' },
          mime: { type: 'string' },
          bytes: { type: 'integer' },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args) {
      const prompt = str(args.prompt, 400).trim()
      if (prompt === '') throw new Error('prompt 不能为空（写下画面描述）')
      const clamp = (v, d) => { const n = Math.round(Number(v)); return Number.isFinite(n) && n > 0 ? Math.min(1600, Math.max(256, n)) : d }
      const width = clamp(args.width, 1024)
      const height = clamp(args.height, 1024)
      const seed = Number.isInteger(Number(args.seed)) && Number(args.seed) >= 0 ? Number(args.seed) : Math.floor(Math.random() * 1000000000)
      const model = str(args.model, 40).trim() || 'flux'
      const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=${width}&height=${height}&seed=${seed}&model=${encodeURIComponent(model)}&nologo=true`
      let response
      try {
        response = await fetch(url, {
          redirect: 'follow',
          signal: AbortSignal.timeout(120000),
          headers: { 'user-agent': 'Mozilla/5.0 (dsh-ai-teach background)' },
        })
      } catch (error) {
        throw new Error(`文生图请求失败：${String(error?.message ?? error)}`)
      }
      if (response.status === 429) throw new Error('文生图接口限流（匿名约每 45 秒一张）：等 40–60 秒再试一次，别连续重试。')
      if (!response.ok) throw new Error(`文生图失败：HTTP ${response.status}`)
      const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
      if (!mime.startsWith('image/')) throw new Error(`文生图没返回图片（Content-Type: ${mime || '未知'}）`)
      const bytes = Buffer.from(await response.arrayBuffer())
      if (bytes.length === 0) throw new Error('文生图返回了空内容，请换个 prompt 再试')
      if (bytes.length > 10 * 1024 * 1024) throw new Error('背景图太大（>10MB）：把 width/height 调小一点')
      const saved = saveMedia(bytes, mime, `background-${seed}.png`)
      return {
        ok: true,
        mediaId: saved.id,
        src: saved.src,
        mime,
        bytes: saved.bytes,
        message: `已生成背景图（${Math.round(saved.bytes / 1024)}KB，${mime}）：${saved.src}。`
          + `写进 teach_prepare 的 background 字段（整节课所有页通用，会自动压暗垫在文字下面）：teach_prepare({ ..., background: "${saved.src}" })。`
          + '同一节课最多生成 1–2 张背景；接口匿名限流约每 45 秒一张，被 429 就等一会儿。',
      }
    },
  })

  ctx.tools.register({
    name: 'teach_zoom_image',
    description: 'Crop and enlarge part of an image (a /teach attachment, a media:<id>, or a local file) with Pillow, and return the zoomed picture '
      + '(shown to you as an image, also saved as media:<id>). Use this to read tiny numbers/labels on a diagram — do NOT write your own Python/PIL scripts. '
      + 'At most 1–2 zooms per picture.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: '图片来源：附件的 attachmentId（sha256:…）、media:<id>、或本地绝对路径' },
        x: { type: 'integer', description: '裁剪区左上角 x（原图像素，默认 0）' },
        y: { type: 'integer', description: '裁剪区左上角 y（原图像素，默认 0）' },
        w: { type: 'integer', description: '裁剪区宽（原图像素；默认到右边缘）' },
        h: { type: 'integer', description: '裁剪区高（原图像素；默认到底边缘）' },
        scale: { type: 'number', description: '放大倍数（默认 2，1–6）' },
      },
      required: ['source'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          src: { type: 'string' },
          mediaId: { type: 'string' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => {
        const blocks = [{ type: 'text', text: value.message }]
        if (value.image) blocks.push({ type: 'image', attachment: value.image })
        return blocks
      },
    },
    async execute(args) {
      const zoomed = await zoomImage(args || {})
      const { png, info } = zoomed
      const saved = saveMedia(png, 'image/png', `zoom-${info.width}x${info.height}.png`)
      let imageMeta
      try {
        const attachments = ctx.get('attachments')
        if (attachments && typeof attachments.saveImage === 'function') {
          const ref = await attachments.saveImage({ data: new Uint8Array(png), mediaType: 'image/png', name: `zoom-${info.width}x${info.height}.png` })
          imageMeta = {
            attachmentId: ref.attachmentId,
            mediaType: ref.mediaType,
            bytes: ref.bytes,
            width: ref.width,
            height: ref.height,
            ...(ref.name === undefined ? {} : { name: ref.name }),
          }
        }
      } catch { /* image preview is best effort */ }
      const crop = Array.isArray(info.crop) ? info.crop.join(', ') : ''
      return {
        ok: true,
        src: saved.src,
        mediaId: saved.id,
        width: info.width,
        height: info.height,
        ...(imageMeta ? { image: imageMeta } : {}),
        message: `已放大图片：原图 ${info.sourceWidth}×${info.sourceHeight}，裁剪 [${crop}]，放大 ${info.scale}× → ${info.width}×${info.height}。`
          + `放大图见下；要贴到黑板上：{"type":"image","src":"${saved.src}"}。`,
      }
    },
  })

  ctx.tools.register({
    name: 'teach_tasksheet',
    description: 'Create the learning task sheet (学习任务单) for this lesson: A4-portrait pages whose items are labelled 「任务1」「任务2」… . '
      + 'Call it during preparation (after teach_prepare, before the student starts class). Blocks use the same types as board pages; geo/svg allowed. '
      + 'Returns which pages need a screenshot check (teach_check_tasksheet_page).',
    parameters: {
      type: 'object',
      properties: {
        courseId: { type: 'string' },
        lessonIndex: { type: 'integer' },
        title: { type: 'string', description: '任务单标题，如「第 1 课 学习任务单：物质的量」' },
        subtitle: { type: 'string' },
        instructions: { type: 'string', description: '任务说明（可选）' },
        tasks: {
          type: 'array',
          items: { type: 'string' },
          description: '任务清单（每条一句话，如「听课文朗读音频」「完成课本第 3 页例 1」）——课堂上会同步显示在黑板任务页',
        },
        pages: {
          type: 'array',
          description: 'A4 任务单页面（每个任务的题号写「任务1」「任务2」… 在 blocks 里）',
          items: {
            type: 'object',
            properties: { title: { type: 'string' }, blocks: { type: 'array', items: { type: 'object' } } },
            required: ['blocks'],
          },
        },
      },
      required: ['title', 'pages'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          courseId: { type: 'string' },
          lessonIndex: { type: 'integer' },
          pages: { type: 'integer' },
          needsCheck: { type: 'array', items: { type: 'integer' } },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const cwd = await cwdOf(exec)
      const state = exec.agent ? stateOfAgent(exec.agent) : undefined
      const lesson = state?.lesson
      if (!lesson) throw new Error('还没有备课：先 teach_prepare，再出学习任务单')
      const givenCourseId = typeof args.courseId === 'string' && args.courseId.trim() !== ''
        ? args.courseId.trim()
        : (lesson.courseId ?? state?.plan?.courseId ?? 'course')
      const lessonIndex = Number(args.lessonIndex) > 0 ? Number(args.lessonIndex) : (Number(lesson.lessonIndex) || 1)
      const check = validateLesson({ title: args.title || '学习任务单', pages: args.pages }, { requireScript: false })
      if (check.errors.length > 0) {
        throw new Error(`学习任务单格式有误：${check.errors.slice(0, 12).join('；')}`)
      }
      let flat = ''
      try { flat = JSON.stringify(args.pages ?? []) } catch { flat = '' }
      if (!/任务\s*1/.test(flat)) {
        throw new Error('学习任务单里必须出现「任务1」字样：每个任务开头用 heading 或 text 写「任务1：…」「任务2：…」（不是 1. 2.）')
      }
      const courses = listCourses(cwd)
      const found = courses.find(course => course.courseId === givenCourseId)
      const exam = examInfo(readSettings())
      const record = saveTaskSheet(cwd, {
        courseId: givenCourseId,
        lessonIndex,
        title: args.title,
        subtitle: args.subtitle,
        instructions: args.instructions,
        tasks: args.tasks,
        pages: args.pages,
      }, {
        examLabel: exam.label,
        courseTitle: found?.title || lesson.title || state?.plan?.title || '',
      })
      const needsCheck = homeworkNeedsCheck(record, 'question')
      let message = `学习任务单《${record.title}》已保存：${record.pages.length} 页（A4 竖版 PDF），任务 ${record.tasks.length} 条。`
      if (needsCheck.length === 0) {
        message += '\n所有页面都不含公式/图形，无需截图自检。'
      } else {
        message += `\n需要逐页截图自检的页：${needsCheck.map(i => `第${i + 1}页`).join('、')}。`
        message += '\n请调用 teach_check_tasksheet_page({pageIndex}) 逐页检查截图（pageIndex 0 起始）：公式有没有乱码、**图形有没有错位**（尤其自己画的 svg：重叠 / 穿线 / 压字 / 出界）、有没有超出一页（截图底部红条=溢出）。全部通过后才能告诉学生「学习任务单已生成，可以下载 / 开始上课」；发现问题就改 → 重新 teach_tasksheet → 重查。'
      }
      if (check.warnings.length > 0) message += `\n排版提醒：${check.warnings.slice(0, 10).join('；')}`
      message += '\n别忘了：**黑板也要有任务页**（在 teach_prepare 的课件里留一页/一板块，写「完成任务1：…」「完成任务2：…」，与任务单一致）。'
      return {
        ok: true,
        courseId: record.courseId,
        lessonIndex: record.lessonIndex,
        pages: record.pages.length,
        needsCheck,
        message,
      }
    },
  })

  ctx.tools.register({
    name: 'teach_check_tasksheet_page',
    description: 'Render one learning-task-sheet page exactly as the A4 PDF will show it (headless Chrome screenshot, 1240×1754) and return the PNG image plus layout notes. '
      + 'Use it for every page that contains formulas or charts — confirm geo/svg figures are NOT misaligned before class starts.',
    parameters: {
      type: 'object',
      properties: {
        pageIndex: { type: 'integer', description: '页序号（0 起始）' },
        confirm: { type: 'boolean', description: '可选：截图失败时老师已自行核对 → 传 true 直接记为已检查（不截图）' },
      },
      required: ['pageIndex'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          pageIndex: { type: 'integer' },
          notes: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' },
          image: {
            type: 'object',
            properties: {
              attachmentId: { type: 'string' },
              mediaType: { type: 'string' },
              bytes: { type: 'integer' },
              width: { type: 'integer' },
              height: { type: 'integer' },
              name: { type: 'string' },
            },
            required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
          },
        },
        required: ['ok', 'pageIndex', 'notes', 'message'],
      },
      render: (_args, value) => {
        const blocks = [{ type: 'text', text: value.message }]
        if (value.image) {
          blocks.push({
            type: 'image',
            attachment: {
              attachmentId: value.image.attachmentId,
              mediaType: value.image.mediaType,
              bytes: value.image.bytes,
              width: value.image.width,
              height: value.image.height,
              ...(value.image.name === undefined ? {} : { name: value.image.name }),
            },
          })
        }
        return blocks
      },
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('teach_check_tasksheet_page 需要在一个会话中调用')
      const state = stateOfAgent(agent)
      const tsMeta = state?.taskSheet
      if (!tsMeta) throw new Error('还没有学习任务单（先调用 teach_tasksheet）')
      const cwd = await cwdOf(exec)
      const record = loadTaskSheet(cwd, tsMeta.courseId, tsMeta.lessonIndex)
      if (!record) throw new Error('找不到已保存的学习任务单文件，请重新调用 teach_tasksheet')
      const list = Array.isArray(record.pages) ? record.pages : []
      const pageIndex = Number(args.pageIndex)
      if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= list.length) {
        throw new Error(`pageIndex 无效：学习任务单共 ${list.length} 页（0–${Math.max(0, list.length - 1)}）`)
      }
      const notes = []
      const pageCheck = validateLesson({ title: '任务单', pages: [list[pageIndex]] }, { requireScript: false })
      const relabel = (line) => line.replace('第 1 页', `第 ${pageIndex + 1} 页`)
      notes.push(...pageCheck.errors.map(relabel), ...pageCheck.warnings.map(relabel))
      if (pageNeedsCheck(list[pageIndex])) notes.push('本页含公式/图表：请重点核对公式符号、上下标与图形（尤其 svg 是否错位：重叠/穿线/压字/出界）。')

      let imageMeta
      let screenshotNote = ''
      if (args.confirm === true) {
        screenshotNote = '（老师已自行确认，未截图）'
      } else {
        try {
          const base = origin()
          const tmpHtml = tempHtmlFile(buildHomeworkScreenshotDocument(record, 'question', pageIndex, base))
          let png
          try { png = await screenshotUrl(tmpHtml.url, 1240, 1754) } finally { try { rmSync(tmpHtml.file, { force: true }) } catch { /* ignore */ } }
          try {
            const dir = homeworkPreviewDir(cwd, record.courseId)
            mkdirSync(dir, { recursive: true })
            writeFileSync(join(dir, `lesson-${record.lessonIndex}-tasksheet-page-${pageIndex + 1}.png`), png)
          } catch { /* preview copy is best effort */ }
          const attachments = ctx.get('attachments')
          if (attachments && typeof attachments.saveImage === 'function') {
            const ref = await attachments.saveImage({ data: new Uint8Array(png), mediaType: 'image/png', name: `tasksheet-page-${pageIndex + 1}.png` })
            imageMeta = {
              attachmentId: ref.attachmentId,
              mediaType: ref.mediaType,
              bytes: ref.bytes,
              width: ref.width,
              height: ref.height,
              ...(ref.name === undefined ? {} : { name: ref.name }),
            }
          } else {
            screenshotNote = '（当前未挂载附件服务，截图未随工具结果返回）'
          }
        } catch (error) {
          notes.push(`截图失败：${String(error?.message ?? error)}`)
        }
      }

      let message = `学习任务单 第 ${pageIndex + 1} 页渲染截图${imageMeta ? '如下' : '获取失败'}（A4 竖版 1240×1754）。${screenshotNote}`
      if (notes.length > 0) message += `\n版面提示：${notes.join('；')}`
      message += '\n请对照截图确认：公式是否乱码/缺字、**图形有没有错位**（尤其 svg：元件/线/字有没有重叠、穿线、出界）、文字有没有溢出一页（截图底部红条=溢出）。OK 后继续检查下一页；全查完才能让学生开始上课；有问题就修改后重新调用 teach_tasksheet。'
      return { ok: true, pageIndex, notes, message, ...(imageMeta ? { image: imageMeta } : {}) }
    },
  })

  ctx.tools.register({
    name: 'teach_homework',
    description: 'Create the after-class homework for a lesson: A4-portrait question pages (题目 PDF) and answer/explanation pages (答案与解析 PDF, '
      + 'shown only after the student submits). Blocks use the same types as board pages (formulas, SVG charts). Returns which pages need a screenshot check.',
    parameters: {
      type: 'object',
      properties: {
        courseId: { type: 'string' },
        lessonIndex: { type: 'integer' },
        title: { type: 'string', description: '作业标题，如「第 1 课作业：物质的量」' },
        subtitle: { type: 'string' },
        instructions: { type: 'string', description: '答题说明（可选）' },
        pages: {
          type: 'array', description: '题目 PDF 的 A4 页面（题号自己写在 blocks 里）',
          items: {
            type: 'object',
            properties: { title: { type: 'string' }, blocks: { type: 'array', items: { type: 'object' } } },
            required: ['blocks'],
          },
        },
        answerPages: {
          type: 'array', description: '答案与解析 PDF 的 A4 页面（答案 + 解析步骤 + 考点/易错点）',
          items: {
            type: 'object',
            properties: { title: { type: 'string' }, blocks: { type: 'array', items: { type: 'object' } } },
            required: ['blocks'],
          },
        },
      },
      required: ['courseId', 'lessonIndex', 'title', 'pages', 'answerPages'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          courseId: { type: 'string' },
          lessonIndex: { type: 'integer' },
          questionPages: { type: 'integer' },
          answerPages: { type: 'integer' },
          needsCheckQuestion: { type: 'array', items: { type: 'integer' } },
          needsCheckAnswer: { type: 'array', items: { type: 'integer' } },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const cwd = await cwdOf(exec)
      const state = exec.agent ? stateOfAgent(exec.agent) : undefined
      const givenCourseId = typeof args.courseId === 'string' && args.courseId.trim() !== ''
        ? args.courseId.trim()
        : (state?.lesson?.courseId ?? state?.homework?.courseId ?? 'course')
      const lessonIndex = Number(args.lessonIndex) > 0 ? Number(args.lessonIndex) : (state?.lesson?.lessonIndex ?? 1)
      const check = validateHomework({ title: args.title, pages: args.pages, answerPages: args.answerPages })
      if (check.errors.length > 0) {
        throw new Error(`作业格式有误：${check.errors.slice(0, 12).join('；')}`)
      }
      const courses = listCourses(cwd)
      const found = courses.find(course => course.courseId === givenCourseId)
      const settings = readSettings()
      const exam = examInfo(settings)
      const record = saveHomework(cwd, {
        courseId: givenCourseId,
        lessonIndex,
        title: args.title,
        subtitle: args.subtitle,
        instructions: args.instructions,
        pages: args.pages,
        answerPages: args.answerPages,
      }, {
        examLabel: exam.label,
        courseTitle: found?.title || state?.lesson?.title || state?.plan?.title || '',
      })
      const needsCheckQuestion = homeworkNeedsCheck(record, 'question')
      const needsCheckAnswer = homeworkNeedsCheck(record, 'answer')
      let message = `作业《${record.title}》已保存：题目 ${record.pages.length} 页，答案与解析 ${record.answerPages.length} 页（A4 竖版 PDF）。`
      if (needsCheckQuestion.length === 0 && needsCheckAnswer.length === 0) {
        message += '\n所有页面都不含公式/图形，无需截图自检。请告诉学生「作业已生成：可在右侧栏下载题目 PDF，完成后上传照片或在线填答案提交」，然后调用 teach_done。'
      } else {
        const list = (values) => (values.length === 0 ? '无' : values.map(i => `第${i + 1}页`).join('、'))
        message += `\n需要逐页截图自检的页：题目页 ${list(needsCheckQuestion)}；答案页 ${list(needsCheckAnswer)}。`
        message += '\n请调用 teach_check_homework_page({part:"question"|"answer", pageIndex}) 逐页检查（pageIndex 0 起始）：公式有没有乱码、图形是否与题目一致且没错位、有没有超出一页（截图底部红条=溢出）。全部通过后告诉学生「作业已生成，可在右侧栏下载题目 PDF 并提交作业」，再调用 teach_done；发现问题就修改后重新调用 teach_homework（会重置检查状态）。'
      }
      if (check.warnings.length > 0) message += `\n排版提醒：${check.warnings.slice(0, 10).join('；')}`
      return {
        ok: true,
        courseId: record.courseId,
        lessonIndex: record.lessonIndex,
        questionPages: record.pages.length,
        answerPages: record.answerPages.length,
        needsCheckQuestion,
        needsCheckAnswer,
        message,
      }
    },
  })

  ctx.tools.register({
    name: 'teach_check_homework_page',
    description: 'Render one homework page (question or answer) exactly as the A4 PDF will show it (headless Chrome screenshot, 1240×1754) and return the '
      + 'PNG image plus layout notes. Use it for every homework page that contains formulas or charts before telling the student the homework is ready.',
    parameters: {
      type: 'object',
      properties: {
        part: { type: 'string', enum: ['question', 'answer'], description: 'question=题目 PDF，answer=答案与解析 PDF' },
        pageIndex: { type: 'integer', description: '页序号（0 起始）' },
      },
      required: ['part', 'pageIndex'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          part: { type: 'string' },
          pageIndex: { type: 'integer' },
          notes: { type: 'array', items: { type: 'string' } },
          message: { type: 'string' },
          image: {
            type: 'object',
            properties: {
              attachmentId: { type: 'string' },
              mediaType: { type: 'string' },
              bytes: { type: 'integer' },
              width: { type: 'integer' },
              height: { type: 'integer' },
              name: { type: 'string' },
            },
            required: ['attachmentId', 'mediaType', 'bytes', 'width', 'height'],
          },
        },
        required: ['ok', 'part', 'pageIndex', 'notes', 'message'],
      },
      render: (_args, value) => {
        const blocks = [{ type: 'text', text: value.message }]
        if (value.image) {
          blocks.push({
            type: 'image',
            attachment: {
              attachmentId: value.image.attachmentId,
              mediaType: value.image.mediaType,
              bytes: value.image.bytes,
              width: value.image.width,
              height: value.image.height,
              ...(value.image.name === undefined ? {} : { name: value.image.name }),
            },
          })
        }
        return blocks
      },
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('teach_check_homework_page 需要在一个会话中调用')
      const state = stateOfAgent(agent)
      const hwMeta = state?.homework
      if (!hwMeta) throw new Error('还没有布置作业（先调用 teach_homework）')
      const cwd = await cwdOf(exec)
      const record = loadHomework(cwd, hwMeta.courseId, hwMeta.lessonIndex)
      if (!record) throw new Error('找不到已保存的作业文件，请重新调用 teach_homework')
      const part = args.part === 'answer' ? 'answer' : 'question'
      const pages = part === 'answer' ? record.answerPages : record.pages
      const list = Array.isArray(pages) ? pages : []
      const pageIndex = Number(args.pageIndex)
      if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= list.length) {
        throw new Error(`pageIndex 无效：${part === 'answer' ? '答案页' : '题目页'}共 ${list.length} 页（0–${Math.max(0, list.length - 1)}）`)
      }
      const notes = []
      const pageCheck = validateLesson({ title: part, pages: [list[pageIndex]] }, { requireScript: false })
      const relabel = (line) => line.replace('第 1 页', `第 ${pageIndex + 1} 页`)
      notes.push(...pageCheck.errors.map(relabel), ...pageCheck.warnings.map(relabel))
      if (pageNeedsCheck(list[pageIndex])) notes.push('本页含公式/图表：请重点核对公式符号、上下标与图形标注是否正确。')

      let imageMeta
      let screenshotNote = ''
      try {
        const base = origin()
        const tmpHtml = tempHtmlFile(buildHomeworkScreenshotDocument(record, part, pageIndex, base))
        let png
        try { png = await screenshotUrl(tmpHtml.url, 1240, 1754) } finally { try { rmSync(tmpHtml.file, { force: true }) } catch { /* ignore */ } }
        try {
          const dir = homeworkPreviewDir(cwd, record.courseId)
          mkdirSync(dir, { recursive: true })
          writeFileSync(join(dir, `lesson-${record.lessonIndex}-${part}-page-${pageIndex + 1}.png`), png)
        } catch { /* preview copy is best effort */ }
        const attachments = ctx.get('attachments')
        if (attachments && typeof attachments.saveImage === 'function') {
          const ref = await attachments.saveImage({ data: new Uint8Array(png), mediaType: 'image/png', name: `homework-${part}-${pageIndex + 1}.png` })
          imageMeta = {
            attachmentId: ref.attachmentId,
            mediaType: ref.mediaType,
            bytes: ref.bytes,
            width: ref.width,
            height: ref.height,
            ...(ref.name === undefined ? {} : { name: ref.name }),
          }
        } else {
          screenshotNote = '（当前未挂载附件服务，截图未随工具结果返回）'
        }
      } catch (error) {
        notes.push(`截图失败：${String(error?.message ?? error)}`)
      }

      let message = `作业${part === 'answer' ? '答案与解析' : '题目'} 第 ${pageIndex + 1} 页渲染截图${imageMeta ? '如下' : '获取失败'}（A4 竖版 1240×1754）。${screenshotNote}`
      if (notes.length > 0) message += `\n版面提示：${notes.join('；')}`
      message += '\n请对照截图确认：公式是否乱码/缺字、图形是否与题目一致且没错位、文字有没有溢出一页（截图底部红条=溢出）。OK 后继续检查下一页；全部检查完告诉学生作业已生成并可下载，再调用 teach_done；有问题就修改后重新调用 teach_homework。'
      return { ok: true, part, pageIndex, notes, message, ...(imageMeta ? { image: imageMeta } : {}) }
    },
  })

  ctx.tools.register({
    name: 'teach_view_submission',
    description: 'View what the student submitted for the homework: their uploaded homework photos (returned as image content blocks) and the text answers '
      + 'they typed online. Call it before grading.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          text: { type: 'string' },
          images: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                attachmentId: { type: 'string' },
                mediaType: { type: 'string' },
                bytes: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
                name: { type: 'string' },
              },
              required: ['attachmentId', 'mediaType', 'bytes'],
            },
          },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => {
        const blocks = [{ type: 'text', text: value.message }]
        if (value.text) blocks.push({ type: 'text', text: `学生的在线答案：\n${value.text}` })
        for (const image of value.images || []) {
          blocks.push({
            type: 'image',
            attachment: {
              attachmentId: image.attachmentId,
              mediaType: image.mediaType,
              bytes: image.bytes,
              ...(image.width === undefined ? {} : { width: image.width }),
              ...(image.height === undefined ? {} : { height: image.height }),
              ...(image.name === undefined ? {} : { name: image.name }),
            },
          })
        }
        return blocks
      },
    },
    async execute(_args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('teach_view_submission 需要在一个会话中调用')
      let pending = pendingSubmissions.get(agent.id)
      if (!pending || ((pending.images?.length ?? 0) === 0 && !pending.text)) {
        const hw = stateOfAgent(agent)?.homework
        if (hw) {
          const cwd = await cwdOf(exec)
          const record = loadHomework(cwd, hw.courseId, hw.lessonIndex)
          if (record?.submission) {
            pending = { text: record.submission.text ?? '', images: record.submission.images ?? [] }
          }
        }
      }
      if (!pending || ((pending.images?.length ?? 0) === 0 && !pending.text)) {
        return { ok: true, message: '当前没有学生提交的作业（学生还没提交）。', text: '', images: [] }
      }
      const images = Array.isArray(pending.images) ? pending.images : []
      const text = String(pending.text ?? '')
      const message = `学生提交的作业：${images.length} 张照片${text ? ' + 在线填写的答案' : ''}。${images.length > 0 ? '照片如下。' : ''}`
        + '请逐题批改：每题给 verdict（correct / partial / wrong / unanswered）与简短 comment，再给总评 summary 与错题讲解（不打分），然后调用 teach_homework_grade 保存批改结果。'
      return { ok: true, message, text, images }
    },
  })

  ctx.tools.register({
    name: 'teach_view_task_submission',
    description: 'View what the student submitted for a classroom task (学习任务单): the text answer and the photos. '
      + 'Call it right after a 【学生提交了任务N】 message when you need to look at the photos before commenting.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          text: { type: 'string' },
          images: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                attachmentId: { type: 'string' },
                mediaType: { type: 'string' },
                bytes: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
                name: { type: 'string' },
              },
              required: ['attachmentId', 'mediaType', 'bytes'],
            },
          },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => {
        const blocks = [{ type: 'text', text: value.message }]
        if (value.text) blocks.push({ type: 'text', text: `学生写的任务答案：\n${value.text}` })
        for (const image of value.images || []) {
          blocks.push({
            type: 'image',
            attachment: {
              attachmentId: image.attachmentId,
              mediaType: image.mediaType,
              bytes: image.bytes,
              ...(image.width === undefined ? {} : { width: image.width }),
              ...(image.height === undefined ? {} : { height: image.height }),
              ...(image.name === undefined ? {} : { name: image.name }),
            },
          })
        }
        return blocks
      },
    },
    async execute(_args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('teach_view_task_submission 需要在一个会话中调用')
      const state = stateOfAgent(agent)
      const ts = state?.taskSheet
      if (!ts) return { ok: true, message: '当前没有学习任务单。', text: '', images: [] }
      let list = pendingTaskSubmissions.get(agent.id) || []
      if (list.length === 0) {
        const cwd = await cwdOf(exec)
        const record = loadTaskSheet(cwd, ts.courseId, ts.lessonIndex)
        const subs = Array.isArray(record?.submissions) ? record.submissions : []
        list = subs.slice(-3)
      }
      const latest = list[list.length - 1]
      if (!latest) return { ok: true, message: '当前没有学生提交的任务（学生还没提交）。', text: '', images: [] }
      const images = Array.isArray(latest.images) ? latest.images : []
      const text = String(latest.text ?? '')
      const message = `学生提交了任务${latest.task}：${images.length} 张照片${text ? ' + 文字答案' : ''}。${images.length > 0 ? '照片如下。' : ''}请点评（对 / 错、正确思路），然后继续上课。`
      return { ok: true, message, text, images }
    },
  })

  ctx.tools.register({
    name: 'teach_homework_grade',
    description: 'Save the grading result of the submitted homework (per-question verdict + short comment, overall summary; no scores).',
    parameters: {
      type: 'object',
      properties: {
        courseId: { type: 'string' },
        lessonIndex: { type: 'integer' },
        summary: { type: 'string', description: '总评（几句话，指出整体掌握情况与错题）' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '题号，如 "1"' },
              verdict: { type: 'string', enum: ['correct', 'partial', 'wrong', 'unanswered'] },
              comment: { type: 'string', description: '简短批注：错因 / 正确思路要点' },
            },
            required: ['id', 'verdict'],
          },
        },
      },
      required: ['summary', 'items'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, message: { type: 'string' } },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const state = exec.agent ? stateOfAgent(exec.agent) : undefined
      const cwd = await cwdOf(exec)
      const hw = state?.homework
      const courseId = typeof args.courseId === 'string' && args.courseId.trim() !== '' ? args.courseId.trim() : hw?.courseId
      const lessonIndex = Number(args.lessonIndex) > 0 ? Number(args.lessonIndex) : (hw?.lessonIndex ?? 1)
      if (!courseId) throw new Error('找不到课程（缺少 courseId）')
      const record = loadHomework(cwd, courseId, lessonIndex)
      if (!record) throw new Error('找不到作业文件，请确认 courseId / lessonIndex')
      const items = (Array.isArray(args.items) ? args.items : []).slice(0, 60).map(item => ({
        id: str(item?.id, 40) || '?',
        verdict: ['correct', 'partial', 'wrong', 'unanswered'].includes(item?.verdict) ? item.verdict : 'wrong',
        comment: str(item?.comment, 600),
      }))
      record.grading = { summary: str(args.summary, 2000), items, at: new Date().toISOString() }
      record.updatedAt = new Date().toISOString()
      writeJsonAtomic(homeworkFile(cwd, courseId, lessonIndex), record)
      return {
        ok: true,
        message: `批改结果已保存（${items.length} 题）。请告诉学生：可在右侧栏查看批改结果，并下载「答案与解析 PDF」。`,
      }
    },
  })

  ctx.tools.register({
    name: 'teach_step',
    description: 'Live teaching step: say the next segment (synthesized to speech in ~30-char chunks right away) and control which lesson page and how many blocks are shown on the board. '
      + 'Use hold:true to stop and wait for the student. After each step you receive a "【学生听完了这一段】" message with the elapsed class minutes.',
    parameters: {
      type: 'object',
      properties: {
        say: { type: 'string', description: '这一轮要说的话（口语化、可多句，约 150–400 字；最多 2000 字）' },
        pageIndex: { type: 'integer', description: '显示第几页（0 起始；默认当前页）' },
        shown: { type: 'integer', description: '只显示这一页的前几个 block（默认整页）' },
        hold: { type: 'boolean', description: 'true = 说完停下来，等学生点「继续」' },
        reveal: { type: 'integer', description: '可选：讲题板块内逐块显示——reveal=N 表示 shown 指到的那个板块只显示前 N 个内块（不写 = 整个板块全显示）' },
        t: { type: 'number', description: '可选：把本页 geo 动态几何的动点推到 t（滑块值，例如 0.5）' },
      },
      required: ['say'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          seq: { type: 'integer' },
          pageIndex: { type: 'integer' },
          shown: { type: 'integer' },
          message: { type: 'string' },
        },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('teach_step 需要在一个会话中调用')
      if (stepGate.has(String(agent.id))) {
        throw new Error('⛔ 一次只能调用一个 teach_step：上一段（hold:true）还在等学生点「继续」/听完。**本轮请直接结束**（不要再调用任何工具、不要重试）——等系统转来「学生听完了这一段」或学生点「继续」后，再讲下一段。')
      }
      const state = stateOfAgent(agent)
      const lesson = state?.lesson
      const pages = Array.isArray(lesson?.pages) ? lesson.pages : []
      if (pages.length === 0) throw new Error('还没有课件：先调用 teach_prepare')
      // 没截图检查完不许开讲：第一次 teach_step 之前，needsCheck 的页必须都已用 teach_check_page 查过（state.checked[i] === state.prepRevision）
      if (Number(state.liveSeq) === 0) {
        const need = []
        for (let i = 0; i < pages.length; i += 1) { try { if (pageNeedsCheck(pages[i])) need.push(i) } catch { /* ignore */ } }
        const doneChecked = state.checked || {}
        const missing = need.filter(i => doneChecked[i] !== state.prepRevision)
        if (missing.length > 0) {
          throw new Error(`还没截图检查完，不能开始上课：第 ${missing.map(i => i + 1).join('、')} 页含公式/图表（needsCheck）。先调 teach_check_page({pageIndices:[${missing.join(', ')}]}) 看真实截图，逐项确认「图有没有错位（重叠 / 导线穿元件 / 文字压线 / 出界 / 标注压点）、公式有没有乱码、有没有溢出」——确认没问题才准 teach_step 开讲。`)
        }
      }
      if (Number(state.liveSeq) === 0 && state.taskSheet) {
        const tsNeed = Array.isArray(state.taskSheet.needsCheck) ? state.taskSheet.needsCheck : []
        const tsChecked = state.taskSheetChecked || {}
        const tsMissing = tsNeed.filter(i => tsChecked[i] !== state.taskSheetRevision)
        if (tsMissing.length > 0) {
          throw new Error(`学习任务单还没截图检查完，不能开始上课：第 ${tsMissing.map(i => i + 1).join('、')} 页。先调 teach_check_tasksheet_page({pageIndex: ${tsMissing[0]}}) 看截图，确认「图形有没有错位（尤其 svg）、公式有没有乱码、有没有出界」——查完才准 teach_step 开讲。`)
        }
      }
      const say = str(args.say, 4000)
      if (say === '') throw new Error('say 不能为空：写这一轮要讲的 150–400 字')
      const startedAt = Number(state.liveStartedAt) || 0
      if (startedAt > 0 && Date.now() - startedAt > 50 * 60 * 1000) {
        throw new Error('这节课已经上了 50 分钟以上：不要再 teach_step，立刻调用 teach_end_class 下课，然后：3–5 句总结 → teach_progress(completed) → ask_user_question 问作业量 → teach_homework → teach_done。')
      }
      const prev = state.live || {}
      let pageIndex = Number(args.pageIndex)
      if (!Number.isInteger(pageIndex)) pageIndex = Number.isInteger(prev.pageIndex) ? prev.pageIndex : 0
      if (pageIndex < 0 || pageIndex >= pages.length) {
        throw new Error(`pageIndex 无效：课件共 ${pages.length} 页（0–${pages.length - 1}）`)
      }
      const blocks = Array.isArray(pages[pageIndex].blocks) ? pages[pageIndex].blocks : []
      let shown = Number(args.shown)
      if (!Number.isInteger(shown)) shown = blocks.length
      if (shown < 1 || shown > Math.max(1, blocks.length)) {
        throw new Error(`shown 无效：第 ${pageIndex + 1} 页共 ${blocks.length} 个 block（1–${blocks.length}）`)
      }
      let reveal
      if (args.reveal !== undefined && args.reveal !== null) {
        const target = blocks[shown - 1]
        const innerCount = target && target.type === 'section' && Array.isArray(target.blocks) ? target.blocks.length : 0
        if (innerCount === 0) throw new Error('reveal 只能用在讲题「板块」(section) 上：shown 要指向一个 section 块')
        reveal = Number(args.reveal)
        if (!Number.isInteger(reveal) || reveal < 0 || reveal > innerCount) {
          throw new Error(`reveal 无效：第 ${shown} 个 block（板块）共 ${innerCount} 个内块（0–${innerCount}）`)
        }
      }
      try {
        const cwd = await cwdOf(exec)
        appendSay(cwd, lesson.courseId, lesson.lessonIndex ?? 1, {
          pageIndex, shown, say, hold: args.hold === true, at: new Date().toISOString(),
        })
      } catch { /* 讲稿记录失败不影响上课 */ }
      // 一次只允许一个 teach_step：学生听完（live-next）/点继续/作答/提问后（sendToTeacher）才会解除
      stepGate.add(String(agent.id))
      return {
        ok: true,
        seq: state.liveSeq + 1,
        pageIndex,
        shown,
        message: `第 ${pageIndex + 1} 页 · 显示 ${shown}/${blocks.length} 个 block${reveal === undefined ? '' : ` · 板块内显示前 ${reveal} 块`} · 开始说这一段（约 ${say.length} 字）${args.hold === true ? '，说完停下来等学生' : ''}。**本轮到此结束**：不要再调用 teach_step（一次只能一个）——等「学生听完了这一段」/学生点「继续」的系统消息再讲下一段。`,
      }
    },
  })

  // --- 备课时合成音频：多段/多音色 → 一个 mp3（朗读、对话效果） ----------------
  function parseTtsSegments(args) {
    const list = []
    const segs = Array.isArray(args?.segments) ? args.segments : []
    for (const seg of segs) {
      const text = str(seg?.text, 3000)
      if (text === '') continue
      list.push({ text, read: str(seg?.read, 3000) || text, voice: str(seg?.voice, 80), rate: str(seg?.rate, 12) })
    }
    const xml = typeof args?.xml === 'string' ? args.xml : ''
    if (list.length === 0 && xml.trim() !== '') {
      const re = /<seg\b([^>]*)>([\s\S]*?)<\/seg>/gi
      let m
      while ((m = re.exec(xml)) !== null) {
        const attrs = m[1] || ''
        const inner = str(String(m[2]).replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim(), 3000)
        if (inner === '') continue
        const attr = (key) => {
          const found = new RegExp(`${key}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs) || new RegExp(`${key}\\s*=\\s*'([^']*)'`, 'i').exec(attrs)
          return found ? found[1] : ''
        }
        list.push({ text: inner, read: str(attr('read'), 3000) || inner, voice: str(attr('voice'), 80), rate: str(attr('rate'), 12) })
      }
    }
    return list
  }

  ctx.tools.register({
    name: 'teach_tts',
    description: '备课时用 edge-tts 合成音频：用 segments（或 xml）写多段文字，每段可选音色/语速 → 合并成一段音频（课文朗读、分角色对话）。'
      + '每段可写 read = 喂给 TTS 的读音文本（多音字用同音字或拼音），text 是显示用的原文。返回 media:<id>，用 audio 块放进页面。',
    parameters: {
      type: 'object',
      properties: {
        segments: {
          type: 'array',
          description: '段落列表：[{text:"显示原文", read:"读音文本(可选)", voice:"zh-CN-YunxiNeural"(可选), rate:"+0%"(可选)}]',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string', description: '这一段要念的原文（也用于记录/字幕）' },
              read: { type: 'string', description: '可选：喂给 TTS 的读音文本（多音字→同音字如「掌大」，或拼音 shàng hǎi）' },
              voice: { type: 'string', description: '可选：这一段音色。可用 id：zh-CN-XiaoxiaoNeural 晓晓 / zh-CN-XiaoyiNeural 晓伊 / zh-CN-YunxiNeural 云希 / zh-CN-YunjianNeural 云健 / zh-CN-YunyangNeural 云扬 / zh-CN-liaoning-XiaobeiNeural 晓北 / zh-CN-shaanxi-XiaoniNeural 晓妮 / zh-HK-HiuGaaiNeural 晓佳(粤) / zh-TW-HsiaoChenNeural 晓臻(台) / en-US-AriaNeural Aria；不在表里的会被忽略' },
              rate: { type: 'string', description: '可选：语速（-10% / +0% / +10%）' },
            },
            required: ['text'],
          },
        },
        xml: { type: 'string', description: '可选：用 <seg voice="…" rate="…" read="…">显示文本</seg> 形式代替 segments' },
        name: { type: 'string', description: '音频名字（素材库/说明用）' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, src: { type: 'string' }, mediaId: { type: 'string' }, seconds: { type: 'integer' }, message: { type: 'string' } },
        required: ['ok', 'src', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args) {
      const segs = parseTtsSegments(args)
      if (segs.length === 0) throw new Error('没有可合成的文字：请给 segments:[{text, read?, voice?, rate?}] 或 xml:"<seg>…</seg>"')
      if (segs.length > 80) throw new Error('段落太多（最多 80 段），请合并')
      const settings = readSettings()
      const fallbackVoice = VOICE_IDS.has(settings.voice) ? settings.voice : VOICES[0].id
      const fallbackRate = RATES.includes(settings.rate) ? settings.rate : '+0%'
      const parts = []
      for (const seg of segs) {
        const voice = VOICE_IDS.has(seg.voice) ? seg.voice : fallbackVoice
        const rate = RATES.includes(seg.rate) ? seg.rate : fallbackRate
        const { buffer } = await synthesize(seg.read || seg.text, voice, rate)
        parts.push(buffer)
      }
      const buffer = Buffer.concat(parts)
      const name = str(args.name, 120) || `音频-${segs.length}段`
      const saved = saveMedia(buffer, 'audio/mpeg', name)
      const seconds = Math.max(1, Math.round(buffer.length / 6000))
      return {
        ok: true,
        src: saved.src,
        mediaId: saved.id,
        seconds,
        message: `音频已合成：${saved.src}（${segs.length} 段 · 约 ${seconds} 秒 · ${Math.round(buffer.length / 1024)} KB）。`
          + `\n在页面里插入音频块：{"type":"audio","src":"${saved.src}","caption":"…","seconds":${seconds}}；课堂里它被 teach_step 的 shown 显示出来时会自动播放，播完自动继续（该步 send hold:true 则停下等你点继续）。`,
      }
    },
  })

  ctx.tools.register({
    name: 'teach_end_class',
    description: '下课：结束现场讲课（学生端立刻停止，不用等学生点「结束课堂」）。之后按「课堂结束」流程：总结 → teach_progress → ask_user_question 问作业量 → teach_homework → teach_done。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, message: { type: 'string' } },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(_args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('teach_end_class 需要在一个会话中调用')
      const state = stateOfAgent(agent)
      if (!state?.lesson) throw new Error('还没有课堂可结束')
      return {
        ok: true,
        message: '✅ 已下课：学生端的现场讲课已停止。请接着完成下课流程：1) 用 3–5 句话总结本课（在聊天里说，并给下一步建议）；2) 调用 teach_progress 记录进度（status:"completed"）；3) 用 ask_user_question 问课后作业量（options：["少量（3 题）","适中（5 题）","较多（8 题）","不需要作业"]）——问完结束本轮等学生回答；之后按回答 teach_homework → 逐页 teach_check_homework_page → teach_done。',
      }
    },
  })

  ctx.tools.register({
    name: 'teach_note',
    description: '在「课堂笔记页」里写一条笔记（AI 讲到要点时调用）：先把这一页切到笔记页（teach_step 的 pageIndex 指到笔记页），再 teach_note 写一条；学生黑板上即时出现，下课后可「⬇ 导出笔记」成单页 PDF。',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '这一条笔记（一句话；可含 $...$ 公式）' },
      },
      required: ['text'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, count: { type: 'integer' }, message: { type: 'string' } },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('teach_note 需要在一个会话中调用')
      const state = stateOfAgent(agent)
      if (!state?.lesson) throw new Error('还没有备课：先 teach_prepare')
      const text = str(args?.text, 800).trim()
      if (text === '') throw new Error('teach_note 需要 text（这一条笔记的内容）')
      // 笔记流程：teach_step(笔记页) → teach_note → teach_step(回原页) 允许连着来（写完笔记放开一次）
      stepGate.delete(String(agent.id))
      const count = (Array.isArray(state.notes) ? state.notes.length : 0) + 1
      return {
        ok: true,
        count,
        message: `📝 已写下第 ${count} 条笔记（学生黑板的笔记页上已显示）。`,
      }
    },
  })

  ctx.tools.register({
    name: 'teach_export_pack',
    description: '导出备课：把当前课件（全部 blocks / quiz / game / 图）+ 现场讲稿记录导出成「课件包」JSON 和「讲稿」Markdown，保存到桌面（工作区里也留一份稳定副本），下次可让 AI 直接载入再讲。',
    parameters: { type: 'object', properties: {}, required: [] },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, path: { type: 'string' }, mdPath: { type: 'string' }, message: { type: 'string' } },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(_args, exec) {
      const agent = exec.agent
      if (!agent) throw new Error('teach_export_pack 需要在一个会话中调用')
      const state = stateOfAgent(agent)
      const lesson = state?.lesson
      if (!lesson) throw new Error('还没有备课：先 teach_prepare')
      const cwd = await cwdOf(exec)
      const says = Array.isArray(state.liveSays) && state.liveSays.length > 0
        ? state.liveSays
        : loadSays(cwd, lesson.courseId, lesson.lessonIndex ?? 1)
      const pack = buildLessonPack(state, lesson, says)
      const files = writePackFiles(cwd, pack)
      return {
        ok: true,
        path: files.jsonFile,
        mdPath: files.mdFile,
        message: '已导出备课：\n- 课件包（可再讲）：' + files.jsonFile + '\n- 讲稿：' + files.mdFile
          + (files.resources.length > 0 ? `\n- 资源（${files.resources.length} 个）：${join(exportDir(cwd), files.resourceDirName)}` : '')
          + `\n（${pack.meta.pageCount} 页 / 互动点 ${pack.meta.interactions} / 讲稿 ${pack.meta.says} 段）`
          + '\n下次要讲这一节：学生 /teach 同主题 → 评估后调用 teach_load_pack（courseId=' + pack.courseId + '，lessonIndex=' + pack.lessonIndex + '）拿到 pages，再 teach_prepare 提交即可。',
      }
    },
  })

  ctx.tools.register({
    name: 'teach_load_pack',
    description: '载入以前导出的「课件包」（courseware + 讲稿），返回 lesson JSON：可直接把它的 pages 交给 teach_prepare 重新发布再讲，不用重新生成课件。',
    parameters: {
      type: 'object',
      properties: {
        courseId: { type: 'string', description: '课程标识（不填则用当前课堂 / 上次的）' },
        lessonIndex: { type: 'integer', description: '第几课（默认 1）' },
        file: { type: 'string', description: '课件包 json 的完整路径（可选；默认读工作区里的 <lessonIndex>.pack.json）' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, message: { type: 'string' }, pages: { type: 'integer' } },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const cwd = await cwdOf(exec)
      const state = exec.agent ? stateOfAgent(exec.agent) : undefined
      let file = str(args.file, 600)
      if (!file) {
        const courseId = str(args.courseId, 80) || state?.lesson?.courseId || state?.plan?.courseId || state?.topic || ''
        const lessonIndex = Number(args.lessonIndex) > 0 ? Number(args.lessonIndex) : (Number(state?.lesson?.lessonIndex) > 0 ? Number(state.lesson.lessonIndex) : 1)
        if (!courseId) throw new Error('请给出 courseId 或 file')
        file = join(courseDir(cwd, courseId), 'lessons', `${lessonIndex}.pack.json`)
      }
      let pack
      try {
        pack = JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        throw new Error(`读不到课件包：${file}（先让老师 teach_export_pack 导出，或给出正确的 file 路径）`)
      }
      if (!pack || pack.format !== 'dsh-ai-teach/lesson-pack' || !Array.isArray(pack.pages)) {
        throw new Error('这不是 dsh-ai-teach 课件包（缺少 format/pages）')
      }
      const pages = pack.pages
      const lessonArgs = {
        courseId: pack.courseId || str(args.courseId, 80) || 'course',
        lessonIndex: Number(pack.lessonIndex) > 0 ? Number(pack.lessonIndex) : 1,
        title: pack.title || '复讲',
        ...(pack.subtitle ? { subtitle: pack.subtitle } : {}),
        ...(pack.figure ? { figure: pack.figure } : {}),
        pages,
      }
      const says = Array.isArray(pack.says) ? pack.says : []
      // 资源恢复：把导出包旁边的资源文件重新存回素材库（内容寻址 → media:<id> 不变）
      let restored = 0
      try {
        const resources = Array.isArray(pack.resources) ? pack.resources : []
        if (resources.length > 0 && pack.resourceDir) {
          const folder = join(dirname(file), pack.resourceDir)
          for (const res of resources) {
            if (!res || !res.file) continue
            try {
              const bytes = readFileSync(join(folder, res.file))
              saveMedia(bytes, res.mime || 'application/octet-stream', res.name || res.file)
              restored += 1
            } catch { /* 资源文件不在旁边就跳过 */ }
          }
        }
      } catch { /* ignore */ }
      const sayLines = says.slice(0, 40).map(item => `[第${(Number(item.pageIndex) || 0) + 1}页] ${String(item.say || '').trim()}`).filter(line => line.length > 6)
      return {
        ok: true,
        pages: pages.length,
        lessonArgs,
        message: `已载入课件包《${pack.title || ''}》（${pages.length} 页，讲稿 ${says.length} 段${restored > 0 ? `，恢复资源 ${restored} 个` : ''}）。\n`
          + '请把下面这份 lesson JSON 直接交给 teach_prepare（可先按需要小改）：\n'
          + JSON.stringify(lessonArgs)
          + (sayLines.length > 0 ? `\n\n上次的讲稿（现场说过的话，供你再次 teach_step 时参考）：\n${sayLines.join('\n')}` : ''),
      }
    },
  })

  ctx.tools.register({
    name: 'teach_status',
    description: 'Read the workspace teaching progress: saved courses, lessons, prepared lesson files and the next lesson to teach. '
      + 'Use it to resume a course across sessions.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, text: { type: 'string' } },
        required: ['ok', 'text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(_args, exec) {
      const cwd = await cwdOf(exec)
      const courses = listCourses(cwd)
      if (courses.length === 0) {
        return { ok: true, text: '工作区 teach/ 下还没有保存的课程。' }
      }
      const lines = []
      for (const course of courses.slice(0, 12)) {
        lines.push(`- courseId: ${course.courseId} | 《${course.title}》 | mode: ${course.mode} | 已备课时: ${course.preparedLessons.join(',') || '无'} | 当前课时: ${course.currentLessonIndex} | 已完成: ${course.completedLessons.join(',') || '无'}`)
        if (course.lessons.length > 0) {
          lines.push(`  课时列表: ${course.lessons.slice(0, 30).map(lesson => `${lesson.index}.${lesson.title}${lesson.focus ? `（${lesson.focus}）` : ''}`).join('；')}`)
        }
      }
      return { ok: true, text: lines.join('\n') }
    },
  })

  ctx.tools.register({
    name: 'teach_progress',
    description: 'Record teaching progress for a saved course (current lesson, completed status, optional note).',
    parameters: {
      type: 'object',
      properties: {
        courseId: { type: 'string' },
        lessonIndex: { type: 'integer' },
        status: { type: 'string', enum: ['in_progress', 'completed'] },
        note: { type: 'string', description: '进度备注（可选）' },
      },
      required: ['courseId'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, message: { type: 'string' } },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      const cwd = await cwdOf(exec)
      const next = updateProgress(cwd, args)
      return {
        ok: true,
        message: `进度已保存：课程 ${next.courseId}，当前课时 ${next.currentLessonIndex}，已完成 ${next.completedLessons.join(',') || '无'}。`,
      }
    },
  })

  ctx.tools.register({
    name: 'teach_done',
    description: 'Close the AI classroom for this session (clears the blackboard overlay). Call after wrapping up a finished lesson.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, message: { type: 'string' } },
        required: ['ok', 'message'],
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute() {
      return { ok: true, message: '课堂已结束。' }
    },
  })

  // ---------------------------------------------------------------- HTTP routes
  function isTrustedPost(req) {
    if (req.headers['x-ai-teach'] !== '1') return false
    const originHeader = req.headers.origin
    if (originHeader === undefined) return true
    try {
      const { hostname } = new URL(originHeader)
      return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
    } catch {
      return false
    }
  }

  function postRoute(path, action, options = {}) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/${path}`,
      handler: async (req, res) => {
        if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
        if (!isTrustedPost(req)) { sendJson(res, 403, { ok: false, message: '请从 DSH 页面调用此接口' }); return }
        try {
          const body = await readJsonBody(req, options.maxBytes ?? 512 * 1024)
          const result = await action(body)
          sendJson(res, 200, { ok: true, ...(result ?? {}) })
        } catch (error) {
          sendJson(res, 200, { ok: false, message: String(error?.message ?? error) })
        }
      },
    }), `ai-teach route ${path}`)
  }

  postRoute('state', (body) => {
    const agent = agentOf(body.sessionId)
    const state = agent ? stateOfAgent(agent) : undefined
    return { state: state ?? null, ...settingsPayload() }
  })

  postRoute('board', (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const lesson = state?.lesson
    if (!lesson) return { pages: [], title: '', subtitle: '', figureHtml: '' }
    const pages = renderLessonPages(lesson).map(entry => ({ html: entry.html, needsCheck: entry.needsCheck, title: entry.title }))
    const figure = lesson.figure && typeof lesson.figure === 'object' ? lesson.figure : null
    const figureHtml = figure && str(figure.svg, 60000).trim() !== ''
      ? renderBlockHtml({ type: 'svg', svg: figure.svg, caption: figure.caption })
      : ''
    return { pages, title: str(lesson.title, 200), subtitle: str(lesson.subtitle, 300), figureHtml }
  })

  postRoute('assess-answer', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    if (!state?.assessment) throw new Error('当前没有评估题')
    const answers = body.answers && typeof body.answers === 'object' ? body.answers : {}
    const detail = describeAnswers(state.assessment, answers)
    if (detail.trim() === '') throw new Error('还没有作答')
    await sendToTeacher(agent, `【学生提交了答案】\n${detail}\n请结合学生作答点评（先给结论与薄弱点），再决定下一步（继续评估或进入教学方案/备课）。`)
    return { message: '答案已提交，老师正在看…' }
  })

  postRoute('skip-assess', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    await sendToTeacher(agent, '【学生跳过了课前评估】学生不想做评估题。请不要再调用 teach_assess：直接按主题继续——系统课程先调用 teach_plan 给出教学方案，单题直接调用 teach_prepare 备课。')
    return { message: '已跳过评估' }
  })

  postRoute('confirm', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const kind = String(body.kind ?? '')
    if (kind === 'plan') {
      await sendToTeacher(agent, planConfirmMessage(state))
      return { message: '已确认教学方案' }
    }
    if (kind === 'plan-feedback') {
      await sendToTeacher(agent, planFeedbackMessage(body.text))
      return { message: '已提交对教学方案的意见' }
    }
    if (kind === 'prep-feedback') {
      await sendToTeacher(agent, prepFeedbackMessage(body.text))
      return { message: '已提交对板书的意见' }
    }
    throw new Error(`未知的确认类型：${kind}`)
  })

  postRoute('ask', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const question = str(body.question, 1000)
    if (question.length === 0) throw new Error('问题是空的')
    const before = stateOfAgent(agent)
    const base = before?.assistantCount ?? 0
    await sendToTeacher(agent, askMessage(question))
    return { message: '已发送给老师', base }
  })

  postRoute('end', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    await sendToTeacher(agent, endClassMessage())
    return { message: '课堂已结束' }
  })

  // --- classroom checkin ("听懂了吗" → 没太懂) ---------------------------------
  postRoute('checkin', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const lesson = state?.lesson
    const pageIndex = Number(body.pageIndex)
    if (!lesson || !Number.isInteger(pageIndex)) throw new Error('当前没有课堂')
    const base = state?.assistantCount ?? 0
    await sendToTeacher(agent, checkinNoMessage(lesson, pageIndex))
    return { message: '已告诉老师', base }
  })

  // --- classroom interactive quiz blocks ("随堂小测") --------------------------
  function quizKindOf(block) {
    return block?.kind === 'multi' ? 'multi' : block?.kind === 'fill' ? 'fill' : 'single'
  }
  function quizOptionIndex(raw) {
    if (typeof raw === 'number' && Number.isInteger(raw)) return raw
    const text = String(raw ?? '').trim()
    if (/^\d+$/.test(text)) return Number(text)
    if (/^[A-Za-z]$/.test(text)) return text.toUpperCase().charCodeAt(0) - 65
    return null
  }
  function quizVerdictOf(block, answer) {
    const kind = quizKindOf(block)
    const ref = block?.answer
    if (ref === undefined || ref === null || ref === '') return undefined
    if (kind === 'single') {
      const index = quizOptionIndex(ref)
      if (index === null) return undefined
      return Number(answer) === index
    }
    if (kind === 'multi') {
      const refs = (Array.isArray(ref) ? ref : [ref]).map(quizOptionIndex).filter(value => value !== null)
      if (refs.length === 0) return undefined
      const picked = (Array.isArray(answer) ? answer : [answer]).map(Number).filter(Number.isFinite)
      const a = [...new Set(refs)].sort((x, y) => x - y).join(',')
      const b = [...new Set(picked)].sort((x, y) => x - y).join(',')
      return a === b
    }
    const norm = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, '')
    if (Array.isArray(ref)) return ref.some(item => norm(item) === norm(answer))
    return norm(ref) === norm(answer)
  }

  postRoute('quiz-answer', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const lesson = state?.lesson
    const pageIndex = Number(body.pageIndex)
    const blockIndex = Number(body.blockIndex)
    if (!lesson || !Number.isInteger(pageIndex) || !Number.isInteger(blockIndex)) throw new Error('当前没有课堂')
    const page = Array.isArray(lesson.pages) ? lesson.pages[pageIndex] : undefined
    const block = page && Array.isArray(page.blocks) ? page.blocks[blockIndex] : undefined
    if (!block || block.type !== 'quiz') throw new Error('找不到这个随堂小测')
    const kind = quizKindOf(block)
    const answer = kind === 'multi' ? (Array.isArray(body.answer) ? body.answer : []) : body.answer
    const verdict = quizVerdictOf(block, answer)
    const base = state?.assistantCount ?? 0
    let detail = ''
    try {
      detail = describeAnswers({ questions: [{ ...block, id: 'q1', type: kind }] }, { q1: answer })
    } catch { detail = `学生答：${String(JSON.stringify(answer))}` }
    const verdictLine = verdict === true ? '（答对了）' : verdict === false ? '（答错了）' : '（没有标准答案，请你判断）'
    await sendToTeacher(agent, `【学生回答了随堂提问】第 ${pageIndex + 1} 页的随堂小测：\n${detail}\n${verdictLine}\n请用 1–2 句话点评（答对：一句肯定 + 点拨；答错：指出错在哪、给正确思路）；不要调用任何工具，不要重讲整页。`)
    return { message: '已提交', base, correct: verdict === undefined ? null : verdict }
  })

  // --- live teaching (teach_step loop) ---------------------------------------
  postRoute('live-start', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    if (!state?.lesson) throw new Error('还没有课件（先让老师备课）')
    await sendToTeacher(agent, liveStartMessage(state.lesson, state))
    return { message: '已通知老师开始上课', minutes: 0 }
  })

  postRoute('live-next', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    if (!state?.lesson) throw new Error('当前没有课堂')
    // 老师正等着学生回答问题（ask_user_question 还在挂起）时别插话：新消息会把提问框取消掉。
    const pendingList = state.pending && typeof state.pending === 'object' ? Object.values(state.pending) : []
    if (pendingList.some(entry => entry && entry.name === 'ask_user_question')) {
      return { message: '老师正在等你回答问题', waiting: true }
    }
    // 已经下课 / 已经布置作业：不要再给老师发「学生听完了这一段」。
    if (state.phase !== 'live') {
      return { message: '当前不在现场讲课', ignored: true }
    }
    const minutes = state.liveStartedAt
      ? Math.max(0, Math.round((Date.now() - state.liveStartedAt) / 6000) / 10)
      : 0
    await sendToTeacher(agent, liveNextMessage(state, minutes))
    return { message: '已通知老师', minutes }
  })

  postRoute('game-score', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const lesson = state?.lesson
    const pageIndex = Number(body.pageIndex)
    const blockIndex = Number(body.blockIndex)
    if (!lesson || !Number.isInteger(pageIndex) || !Number.isInteger(blockIndex)) throw new Error('当前没有课堂')
    const page = Array.isArray(lesson.pages) ? lesson.pages[pageIndex] : undefined
    const block = page && Array.isArray(page.blocks) ? page.blocks[blockIndex] : undefined
    if (!block || block.type !== 'game') throw new Error('找不到这个互动游戏')
    const minutes = state.liveStartedAt
      ? Math.max(0, Math.round((Date.now() - state.liveStartedAt) / 6000) / 10)
      : 0
    const score = {
      correct: Math.max(0, Number(body.correct) || 0),
      total: Math.max(0, Number(body.total) || 0),
      seconds: Math.max(0, Number(body.seconds) || 0),
    }
    await sendToTeacher(agent, gameScoreMessage(block, score, minutes, body.skipped === true))
    return { message: '已把成绩告诉老师', minutes }
  })

  // --- homework -------------------------------------------------------------
  postRoute('homework-state', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const hw = state?.homework
    if (!hw) return { homework: null }
    const cwd = await cwdOfAgent(agent)
    const record = loadHomework(cwd, hw.courseId, hw.lessonIndex)
    const submission = record?.submission ?? null
    return {
      homework: {
        title: record?.title ?? hw.title,
        submitted: !!submission,
        submission: submission
          ? {
              at: submission.at ?? '',
              mode: submission.mode ?? '',
              imageCount: Array.isArray(submission.images) ? submission.images.length : 0,
              text: String(submission.text ?? '').slice(0, 2000),
            }
          : null,
        grading: record?.grading ?? null,
      },
    }
  })

  postRoute('homework-submit', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const hw = state?.homework
    if (!hw) throw new Error('当前没有待提交的作业')
    const cwd = await cwdOfAgent(agent)
    const record = loadHomework(cwd, hw.courseId, hw.lessonIndex)
    if (!record) throw new Error('作业文件不存在，请让老师重新布置作业')
    const text = str(body.text, 8000)
    const images = Array.isArray(body.images) ? body.images.slice(0, 12) : []
    const refs = []
    if (images.length > 0) {
      const attachments = ctx.get('attachments')
      if (!attachments || typeof attachments.saveImage !== 'function') throw new Error('当前无法保存图片，请改用在线填写答案')
      for (const raw of images) {
        const value = String(raw ?? '')
        const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(value)
        const hinted = match ? match[1].toLowerCase().replace('image/jpg', 'image/jpeg') : ''
        const mediaType = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(hinted) ? hinted : 'image/png'
        const base64 = (match ? match[2] : value).replace(/\s+/g, '')
        let bytes
        try { bytes = Buffer.from(base64, 'base64') } catch { continue }
        if (bytes.length === 0) continue
        if (bytes.length > 8 * 1024 * 1024) throw new Error('单张作业照片太大（最多 8MB）')
        const ref = await attachments.saveImage({ data: new Uint8Array(bytes), mediaType, name: `homework-photo-${refs.length + 1}.png` })
        refs.push({
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
          ...(ref.name === undefined ? {} : { name: ref.name }),
        })
      }
    }
    if (refs.length === 0 && text.trim() === '') throw new Error('请上传作业照片，或在线填写答案')
    const at = new Date().toISOString()
    record.submission = {
      at,
      mode: text.trim() ? (refs.length > 0 ? 'both' : 'text') : 'images',
      text,
      images: refs,
    }
    record.grading = null
    record.updatedAt = at
    writeJsonAtomic(homeworkFile(cwd, record.courseId, record.lessonIndex), record)
    pendingSubmissions.set(agent.id, record.submission)
    await sendToTeacher(agent, homeworkSubmittedMessage({ title: record.title, imageCount: refs.length, text }))
    return { message: '作业已提交，老师正在批改…', submittedAt: at, imageCount: refs.length }
  }, { maxBytes: 60 * 1024 * 1024 })

  postRoute('homework-pdf', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const hw = state?.homework
    if (!hw) throw new Error('当前没有作业')
    const part = body.part === 'answer' ? 'answer' : 'question'
    const cwd = await cwdOfAgent(agent)
    const record = loadHomework(cwd, hw.courseId, hw.lessonIndex)
    if (!record) throw new Error('作业文件不存在')
    if (part === 'answer' && !record.submission) throw new Error('提交作业后才能查看答案与解析')
    const checked = state.homeworkChecked ?? { question: {}, answer: {} }
    const need = (part === 'answer' ? hw.needsCheckAnswer : hw.needsCheckQuestion) ?? []
    const done = checked[part] ?? {}
    const missing = need.filter(index => done[index] !== state.homeworkRevision)
    if (missing.length > 0) {
      throw new Error(`老师还在检查作业排版（未检查：${missing.map(index => `第${index + 1}页`).join('、')}），请稍后再试`)
    }
    const pdf = await printHtmlToPdf(buildHomeworkPrintDocument(record, part, { origin: origin() }))
    const dir = exportDir(cwd)
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13)
    const label = part === 'answer' ? '答案与解析' : '题目'
    const name = `${str(record.courseId, 40) || 'course'}-lesson${record.lessonIndex}-homework-${label}-${stamp}.pdf`.replace(/[\\/:*?"<>|]/g, '_')
    const file = join(dir, name)
    writeFileSync(file, pdf)
    return { path: file, name, message: `已导出 PDF：${file}` }
  })

  // --- learning task sheet (学习任务单) --------------------------------------
  postRoute('tasksheet-state', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const ts = state?.taskSheet
    if (!ts) return { taskSheet: null }
    const cwd = await cwdOfAgent(agent)
    const record = loadTaskSheet(cwd, ts.courseId, ts.lessonIndex)
    return {
      taskSheet: {
        title: record?.title ?? ts.title,
        tasks: ts.tasks ?? [],
        pages: ts.pages ?? 0,
        submissions: (record?.submissions ?? []).map(s => ({
          task: s.task, at: s.at ?? '',
          text: String(s.text ?? '').slice(0, 2000),
          imageCount: Array.isArray(s.images) ? s.images.length : 0,
        })),
      },
    }
  })

  postRoute('tasksheet-pdf', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const ts = state?.taskSheet
    if (!ts) throw new Error('当前没有学习任务单')
    const cwd = await cwdOfAgent(agent)
    const record = loadTaskSheet(cwd, ts.courseId, ts.lessonIndex)
    if (!record) throw new Error('学习任务单文件不存在')
    const checked = state.taskSheetChecked ?? {}
    const need = ts.needsCheck ?? []
    const missing = need.filter(index => checked[index] !== state.taskSheetRevision)
    if (missing.length > 0) {
      throw new Error(`老师还在检查学习任务单排版（未检查：${missing.map(index => `第${index + 1}页`).join('、')}），请稍后再试`)
    }
    const pdf = await printHtmlToPdf(buildHomeworkPrintDocument(record, 'question', { origin: origin() }))
    const dir = exportDir(cwd)
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13)
    const name = `${str(record.courseId, 40) || 'course'}-lesson${record.lessonIndex}-tasksheet-${stamp}.pdf`.replace(/[\\/:*?"<>|]/g, '_')
    const file = join(dir, name)
    writeFileSync(file, pdf)
    return { path: file, name, message: `已导出学习任务单 PDF：${file}` }
  })

  postRoute('tasksheet-submit', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const ts = state?.taskSheet
    if (!ts) throw new Error('当前没有学习任务单')
    const cwd = await cwdOfAgent(agent)
    const record = loadTaskSheet(cwd, ts.courseId, ts.lessonIndex)
    if (!record) throw new Error('学习任务单文件不存在，请让老师重新生成')
    const taskNo = Math.max(1, Math.min(99, Math.floor(Number(body.task) || 0) || 1))
    const text = str(body.text, 8000)
    const images = Array.isArray(body.images) ? body.images.slice(0, 12) : []
    const refs = []
    if (images.length > 0) {
      const attachments = ctx.get('attachments')
      if (!attachments || typeof attachments.saveImage !== 'function') throw new Error('当前无法保存图片，请改用文字或语音')
      for (const raw of images) {
        const value = String(raw ?? '')
        const match = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(value)
        const hinted = match ? match[1].toLowerCase().replace('image/jpg', 'image/jpeg') : ''
        const mediaType = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(hinted) ? hinted : 'image/png'
        const base64 = (match ? match[2] : value).replace(/\s+/g, '')
        let bytes
        try { bytes = Buffer.from(base64, 'base64') } catch { continue }
        if (bytes.length === 0) continue
        if (bytes.length > 8 * 1024 * 1024) throw new Error('单张任务照片太大（最多 8MB）')
        const ref = await attachments.saveImage({ data: new Uint8Array(bytes), mediaType, name: `tasksheet-task${taskNo}-photo-${refs.length + 1}.png` })
        refs.push({
          attachmentId: ref.attachmentId,
          mediaType: ref.mediaType,
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
          ...(ref.name === undefined ? {} : { name: ref.name }),
        })
      }
    }
    if (refs.length === 0 && text.trim() === '') throw new Error('请写出答案 / 上传照片 / 用语音说答案')
    const at = new Date().toISOString()
    const submissions = Array.isArray(record.submissions) ? record.submissions : []
    const entry = { task: taskNo, at, text, images: refs }
    submissions.push(entry)
    record.submissions = submissions.slice(-80)
    record.updatedAt = at
    writeJsonAtomic(taskSheetFile(cwd, record.courseId, record.lessonIndex), record)
    const pending = pendingTaskSubmissions.get(agent.id) || []
    pending.push(entry)
    pendingTaskSubmissions.set(agent.id, pending.slice(-20))
    const parts = []
    if (text.trim() !== '') parts.push(`文字：${text.trim().slice(0, 600)}`)
    if (refs.length > 0) parts.push(`照片 ${refs.length} 张`)
    await sendToTeacher(agent, `【学生提交了任务${taskNo}】${parts.join('；')}。\n请点评这份回答（对/错、怎么改），然后接着讲。若要查看学生上传的照片，调用 teach_view_task_submission。`)
    return { message: '任务已提交，老师正在看…', submittedAt: at, imageCount: refs.length }
  }, { maxBytes: 60 * 1024 * 1024 })

  postRoute('settings-get', () => settingsPayload())

  postRoute('settings-set', (body) => {
    const patch = body.patch && typeof body.patch === 'object' ? body.patch : {}
    writeSettings(patch)
    return settingsPayload()
  })

  postRoute('class-tools', (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const allow = body.allow === true
    if (allow) classToolsUnlocked.add(String(agent.id))
    else classToolsUnlocked.delete(String(agent.id))
    return { allow, message: allow ? '已允许老师使用其他工具（本次课堂）' : '已恢复限制：只允许教学工具' }
  })

  // --- 备课导出（课件包 + 讲稿） ----------------------------------------------
  function saysFilePath(cwd, courseId, lessonIndex) {
    return join(courseDir(cwd, courseId), 'lessons', `${Number(lessonIndex) || 1}.says.json`)
  }

  function loadSays(cwd, courseId, lessonIndex) {
    try {
      const data = JSON.parse(readFileSync(saysFilePath(cwd, courseId, lessonIndex), 'utf8'))
      return Array.isArray(data) ? data : []
    } catch {
      return []
    }
  }

  function appendSay(cwd, courseId, lessonIndex, entry) {
    try {
      const list = loadSays(cwd, courseId, lessonIndex)
      list.push(entry)
      const dir = join(courseDir(cwd, courseId), 'lessons')
      mkdirSync(dir, { recursive: true })
      writeFileSync(saysFilePath(cwd, courseId, lessonIndex), JSON.stringify(list.slice(-400)), 'utf8')
    } catch { /* ignore */ }
  }

  function blockDigest(block) {
    if (!block || typeof block !== 'object') return ''
    const type = String(block.type || '')
    const text = (value) => str(value, 300).replace(/\s+/g, ' ').trim()
    if (type === 'heading' || type === 'text' || type === 'note') return text(block.text)
    if (type === 'list') return (Array.isArray(block.items) ? block.items : []).map(text).join('；')
    if (type === 'formula') return `公式：${text(block.latex)}${block.caption ? `（${text(block.caption)}）` : ''}`
    if (type === 'svg') return `图：${text(block.caption) || '（无说明）'}`
    if (type === 'image') return `图片：${text(block.caption) || ''}`
    if (type === 'video') return `视频：${text(block.caption) || ''}`
    if (type === 'table') return `表：${(Array.isArray(block.headers) ? block.headers : []).map(text).join(' / ')}`
    if (type === 'steps') return `步骤：${(Array.isArray(block.items) ? block.items : []).map(item => text(item?.label || '')).join(' → ')}`
    if (type === 'quiz') return `${block.kind === 'multi' ? '多选' : block.kind === 'fill' ? '填空' : '单选'}：${text(block.stem)}`
    if (type === 'game') return `互动游戏：${text(block.title)}`
    return type
  }

  function buildLessonPack(state, lesson, says) {
    const pages = Array.isArray(lesson.pages) ? lesson.pages : []
    let quizCount = 0
    let gameCount = 0
    for (const page of pages) {
      for (const block of (Array.isArray(page?.blocks) ? page.blocks : [])) {
        if (block?.type === 'quiz') quizCount += 1
        if (block?.type === 'game') gameCount += 1
      }
    }
    const list = (Array.isArray(says) ? says : []).map(item => ({
      pageIndex: Number(item?.pageIndex) || 0,
      shown: item?.shown ?? null,
      hold: item?.hold === true,
      say: String(item?.say || ''),
      at: item?.at ?? '',
    }))
    return {
      format: 'dsh-ai-teach/lesson-pack',
      version: 1,
      exportedAt: new Date().toISOString(),
      courseId: lesson.courseId ?? '',
      lessonIndex: lesson.lessonIndex ?? 1,
      mode: state?.mode ?? '',
      title: lesson.title ?? '',
      subtitle: lesson.subtitle ?? '',
      ...(lesson.figure ? { figure: lesson.figure } : {}),
      pages,
      says: list,
      meta: { pageCount: pages.length, quizCount, gameCount, interactions: quizCount + gameCount, says: list.length },
    }
  }

  function buildPackMarkdown(pack) {
    const lines = []
    lines.push(`# 《${pack.title || '未命名'}》备课讲稿`)
    if (pack.subtitle) lines.push(`> ${pack.subtitle}`)
    lines.push('')
    lines.push(`- 课程：${pack.courseId} · 第 ${pack.lessonIndex} 课 · 模式：${pack.mode || '未指定'}`)
    lines.push(`- 页数 ${pack.meta.pageCount} · 互动点 ${pack.meta.interactions}（quiz ${pack.meta.quizCount} + game ${pack.meta.gameCount}） · 讲稿记录 ${pack.meta.says} 段`)
    lines.push(`- 导出时间：${pack.exportedAt}`)
    lines.push('')
    lines.push('> 生成方式：教案 / 课件可直接用 `/teach mode 2 主题` → 评估后 `teach_load_pack` 载入再讲；课堂里老师用 `teach_step` 逐段说，这里记录的就是现场说过的话。')
    lines.push('')
    for (let i = 0; i < pack.pages.length; i += 1) {
      const page = pack.pages[i] || {}
      lines.push(`## 第 ${i + 1} 页 · ${page.title || ''}`)
      lines.push('')
      lines.push('**板书**：')
      for (const block of (Array.isArray(page.blocks) ? page.blocks : [])) {
        const digest = blockDigest(block)
        if (digest) lines.push(`- ${digest}`)
      }
      lines.push('')
      const said = pack.says.filter(item => Number(item.pageIndex) === i && String(item.say || '').trim())
      if (said.length > 0) {
        lines.push('**讲稿（现场说过的话）**：')
        lines.push('')
        for (const item of said) lines.push(String(item.say))
      } else if (page.script) {
        lines.push('**讲稿**：')
        lines.push('')
        lines.push(String(page.script))
      } else {
        lines.push('（这一页还没有讲稿记录）')
      }
      lines.push('')
    }
    return lines.join('\n')
  }

  function collectMediaIds(pages) {
    const ids = []
    const seen = new Set()
    const add = (raw) => {
      const text = String(raw || '')
      if (!text.startsWith('media:')) return
      const id = text.slice(6)
      if (!id || seen.has(id)) return
      seen.add(id)
      ids.push(id)
    }
    for (const page of (Array.isArray(pages) ? pages : [])) {
      for (const block of (Array.isArray(page?.blocks) ? page.blocks : [])) {
        if (!block) continue
        if (block.type === 'image' || block.type === 'video' || block.type === 'audio') add(block.src)
      }
    }
    return ids
  }

  function writePackFiles(cwd, pack) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13)
    const base = `${str(pack.courseId, 40) || 'course'}-lesson${pack.lessonIndex}`.replace(/[\\/:*?"<>|]/g, '_')
    const dir = exportDir(cwd)
    const jsonName = `${base}-课件包-${stamp}.json`
    const mdName = `${base}-讲稿-${stamp}.md`
    const jsonFile = join(dir, jsonName)
    const mdFile = join(dir, mdName)
    // 资源：把 pages 里用到的 media（音频/图片/视频）也一起导出到桌面文件夹
    const resources = []
    const resourceDirName = `${base}-资源-${stamp}`
    const ids = collectMediaIds(pack.pages)
    if (ids.length > 0) {
      const resDir = join(dir, resourceDirName)
      try { mkdirSync(resDir, { recursive: true }) } catch { /* ignore */ }
      ids.forEach((id, i) => {
        try {
          const media = readMediaBytes(id)
          if (!media) return
          const ext = String(media.file || '').split('.').pop() || 'bin'
          const safeName = (str(media.name, 60) || id).replace(/[\\/:*?"<>|\s]+/g, '_')
          const fileName = `${String(i + 1).padStart(2, '0')}-${safeName}.${ext}`
          writeFileSync(join(resDir, fileName), media.data)
          resources.push({
            id,
            src: `media:${id}`,
            name: media.name || fileName,
            mime: media.mime || '',
            bytes: media.bytes || media.data.length,
            file: fileName,
          })
        } catch { /* ignore one file */ }
      })
    }
    pack.resources = resources
    if (resources.length > 0) pack.resourceDir = resourceDirName
    writeFileSync(jsonFile, JSON.stringify(pack, null, 2), 'utf8')
    writeFileSync(mdFile, buildPackMarkdown(pack), 'utf8')
    try {
      const keep = join(courseDir(cwd, pack.courseId), 'lessons', `${Number(pack.lessonIndex) || 1}.pack.json`)
      mkdirSync(join(courseDir(cwd, pack.courseId), 'lessons'), { recursive: true })
      writeFileSync(keep, JSON.stringify(pack), 'utf8')
    } catch { /* ignore */ }
    return { jsonFile, mdFile, jsonName, mdName, resources, resourceDirName: resources.length > 0 ? resourceDirName : '' }
  }

  postRoute('export-pack', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const lesson = state?.lesson
    if (!lesson) throw new Error('还没有备课，无法导出')
    const cwd = await cwdOfAgent(agent)
    const says = Array.isArray(state.liveSays) && state.liveSays.length > 0
      ? state.liveSays
      : loadSays(cwd, lesson.courseId, lesson.lessonIndex ?? 1)
    const pack = buildLessonPack(state, lesson, says)
    const files = writePackFiles(cwd, pack)
    return {
      path: files.jsonFile,
      mdPath: files.mdFile,
      name: files.jsonName,
      resources: files.resources.length,
      resourceDir: files.resourceDirName,
      message: `已导出课件包：${files.jsonFile}\n讲稿：${files.mdFile}`
        + (files.resources.length > 0 ? `\n资源（${files.resources.length} 个，音频/图片/视频）：${join(exportDir(cwd), files.resourceDirName)}` : ''),
    }
  })

  postRoute('export-pdf', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const lesson = state?.lesson
    if (!lesson) throw new Error('还没有备课，无法导出')
    const cwd = await cwdOfAgent(agent)
    const settings = readSettings()
    const exam = examInfo(settings)
    const pdf = await printHtmlToPdf(buildPrintDocument(lesson, {
      origin: origin(),
      meta: {
        examLabel: exam.label,
        countdown: exam.countdown,
        goals: settings.goals,
        teacherName: settings.aiName || 'AI 老师',
        exportedAt: new Date().toLocaleString('zh-CN'),
      },
    }))
    const dir = exportDir(cwd)
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13)
    const name = `${str(lesson.courseId, 40) || 'course'}-lesson${lesson.lessonIndex ?? 1}-${stamp}.pdf`.replace(/[\\/:*?"<>|]/g, '_')
    const file = join(dir, name)
    writeFileSync(file, pdf)
    return {
      path: file,
      name,
      message: `已导出 PDF：${file}`,
      meta: { examLabel: exam.label, countdown: exam.countdown },
    }
  })

  postRoute('export-notes', async (body) => {
    const agent = agentOf(body.sessionId)
    if (!agent) throw new Error('会话不在运行')
    const state = stateOfAgent(agent)
    const lesson = state?.lesson
    if (!lesson) throw new Error('还没有备课，无法导出笔记')
    const notes = Array.isArray(state.notes) ? state.notes : []
    if (notes.length === 0) throw new Error('这节课还没有笔记：先让老师用 teach_note 写几条')
    const cwd = await cwdOfAgent(agent)
    const notesSettings = readSettings()
    const pdf = await printHtmlToPdf(buildNotesPrintDocument(lesson, state.notes ?? [], {
      origin: origin(),
      teacherName: notesSettings.aiName || 'AI 老师',
      exportedAt: new Date().toLocaleString('zh-CN'),
      courseLabel: `${str(lesson.courseId, 40)} · 第 ${lesson.lessonIndex ?? 1} 节`,
    }))
    const dir = exportDir(cwd)
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13)
    const name = `${str(lesson.courseId, 40) || 'course'}-lesson${lesson.lessonIndex ?? 1}-notes-${stamp}.pdf`.replace(/[\\/:*?"<>|]/g, '_')
    const file = join(dir, name)
    writeFileSync(file, pdf)
    return { path: file, name, count: notes.length, message: `已导出笔记 PDF：${file}` }
  })

  // --- edge-tts -------------------------------------------------------------
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/tts`,
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return }
      if (!isTrustedPost(req)) { sendJson(res, 403, { ok: false, message: '请从 DSH 页面调用此接口' }); return }
      try {
        const body = await readJsonBody(req)
        const { buffer } = await synthesize(body.text, body.voice, body.rate)
        res.writeHead(200, {
          'content-type': 'audio/mpeg',
          'content-length': buffer.length,
          'cache-control': 'no-store',
        })
        res.end(buffer)
      } catch (error) {
        sendJson(res, 200, { ok: false, message: String(error?.message ?? error) })
      }
    },
  }), 'ai-teach route tts')

  // --- STT (DSH built-in speechToText, SenseVoice local) ----------------------
  function sttSnapshot() {
    const svc = ctx.get('speechToText')
    if (!svc || typeof svc.snapshot !== 'function') return undefined
    try { return { svc, snapshot: svc.snapshot() } } catch { return undefined }
  }

  postRoute('stt-status', () => {
    const found = sttSnapshot()
    if (!found) return { available: false, ready: false, phase: 'missing', message: '未启用内置语音识别（speechToText 服务不可用）' }
    const { snapshot } = found
    const selection = snapshot.selection ?? {}
    const provider = (snapshot.providers ?? []).find(p => p.id === selection.providerId)
    const preparation = provider?.preparation ?? {}
    const phase = preparation.phase ?? 'unprepared'
    const ready = phase === 'ready' || phase === 'standby'
    const busy = phase === 'downloading' || phase === 'checking' || phase === 'loading' || phase === 'waking' || phase === 'cancelling'
    return {
      available: true,
      ready,
      phase,
      completedBytes: preparation.completedBytes ?? 0,
      totalBytes: preparation.totalBytes ?? 0,
      providerId: selection.providerId ?? '',
      providerName: provider?.name ?? '',
      detail: phase === 'failed' ? String(preparation.message ?? '') : undefined,
      message: phase === 'ready'
        ? `语音识别就绪（${provider?.name ?? selection.providerId}）`
        : phase === 'standby'
          ? `语音识别已准备（${provider?.name ?? selection.providerId}，首次识别会自动唤醒模型）`
          : busy
            ? '语音识别模型准备中…'
            : phase === 'failed'
              ? `语音识别模型准备失败：${String(preparation.message ?? '')}`
              : phase === 'cancelled'
                ? '语音识别模型准备已取消，可重新准备'
                : '首次使用需要下载本地语音识别模型（约 240MB）',
    }
  })

  postRoute('stt-prepare', () => {
    const found = sttSnapshot()
    if (!found) throw new Error('未启用内置语音识别')
    const { svc, snapshot } = found
    const providerId = snapshot.selection?.providerId
    if (!providerId) throw new Error('没有可用的语音识别提供者')
    svc.prepare(providerId)
    return { message: '已开始准备语音识别模型' }
  })

  postRoute('stt-cancel', async () => {
    const found = sttSnapshot()
    if (!found) throw new Error('未启用内置语音识别')
    const providerId = found.snapshot.selection?.providerId
    if (providerId) await found.svc.cancelPreparation(providerId)
    return { message: '已取消语音识别模型准备' }
  })

  postRoute('stt', async (body) => {
    const found = sttSnapshot()
    if (!found) throw new Error('未启用内置语音识别')
    const { svc } = found
    const base64 = String(body.audio ?? '')
    if (base64.length === 0) throw new Error('缺少音频数据')
    const bytes = Buffer.from(base64, 'base64')
    let spec
    try {
      spec = svc.resolve({ audio: new Uint8Array(bytes), language: str(body.language, 10) || 'zh' })
    } catch (error) {
      throw new Error(`语音识别不可用：${String(error?.message ?? error)}`)
    }
    const transcript = await svc.transcribe(spec, AbortSignal.timeout(120000))
    return { text: str(transcript?.text, 2000) }
  }, { maxBytes: 16 * 1024 * 1024 })

  // --- static assets + render/print pages (GET, token-guarded) ---------------
  const assetsRoot = resolvePath(PLUGIN_DIR, 'assets')
  const MIME = {
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
    '.ttf': 'font/ttf',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
  }
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: `${ROUTE_PREFIX}/assets`,
    handler: (req, res) => {
      try {
        const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
        const rel = pathname.slice(`${ROUTE_PREFIX}/assets/`.length)
        const file = resolvePath(join(assetsRoot, normalize(rel)))
        if (!file.startsWith(assetsRoot + sep) || !existsSync(file)) {
          res.writeHead(404); res.end('not found'); return
        }
        const ext = file.slice(file.lastIndexOf('.'))
        res.writeHead(200, {
          'content-type': MIME[ext] ?? 'application/octet-stream',
          'cache-control': 'public, max-age=86400',
          'x-content-type-options': 'nosniff',
        })
        res.end(readFileSync(file))
      } catch {
        res.writeHead(400); res.end('bad request')
      }
    },
  }), 'ai-teach assets')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/board.css`,
    handler: (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' })
      res.end(PAGE_CSS)
    },
  }), 'ai-teach board css')

  // classroom media store (images / videos saved by teach_save_media)
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: `${ROUTE_PREFIX}/media`,
    handler: (req, res) => {
      try {
        const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
        const id = pathname.slice(`${ROUTE_PREFIX}/media/`.length)
        const entry = readMediaBytes(id) || readAttachmentBytes(id)
        if (!entry) { res.writeHead(404); res.end('not found'); return }
        res.writeHead(200, {
          'content-type': entry.mime,
          'content-length': entry.data.length,
          'cache-control': 'public, max-age=86400',
          'x-content-type-options': 'nosniff',
        })
        res.end(entry.data)
      } catch {
        res.writeHead(400); res.end('bad request')
      }
    },
  }), 'ai-teach media store')

  function checkToken(req) {
    const url = new URL(req.url ?? '/', 'http://x')
    return url.searchParams.get('token') === renderToken ? url : undefined
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/render`,
    handler: (req, res) => {
      try {
        const url = checkToken(req)
        if (!url) { res.writeHead(403); res.end('forbidden'); return }
        const agent = agentOf(url.searchParams.get('sessionId') ?? '')
        const state = agent ? stateOfAgent(agent) : undefined
        const lesson = state?.lesson
        const pages = Array.isArray(lesson?.pages) ? lesson.pages : []
        const index = Number(url.searchParams.get('page'))
        if (!Number.isInteger(index) || index < 0 || index >= pages.length) { res.writeHead(404); res.end('page not found'); return }
        const flow = lesson?.board === 'flow'
        const html = buildScreenshotDocument(renderPageHtml(pages[index], index, pages.length, { flow, background: lesson?.background }), origin(), { flow })
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
      } catch (error) {
        res.writeHead(500); res.end(String(error?.message ?? error))
      }
    },
  }), 'ai-teach render page')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/print`,
    handler: (req, res) => {
      try {
        const url = checkToken(req)
        if (!url) { res.writeHead(403); res.end('forbidden'); return }
        const agent = agentOf(url.searchParams.get('sessionId') ?? '')
        const state = agent ? stateOfAgent(agent) : undefined
        const lesson = state?.lesson
        if (!lesson) { res.writeHead(404); res.end('no lesson'); return }
        const settings = readSettings()
        const exam = examInfo(settings)
        const html = buildPrintDocument(lesson, {
          origin: origin(),
          meta: {
            examLabel: exam.label,
            countdown: exam.countdown,
            goals: settings.goals,
            teacherName: settings.aiName || 'AI 老师',
            exportedAt: new Date().toLocaleString('zh-CN'),
          },
        })
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
      } catch (error) {
        res.writeHead(500); res.end(String(error?.message ?? error))
      }
    },
  }), 'ai-teach print page')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/notes-print`,
    handler: (req, res) => {
      try {
        const url = checkToken(req)
        if (!url) { res.writeHead(403); res.end('forbidden'); return }
        const agent = agentOf(url.searchParams.get('sessionId') ?? '')
        const state = agent ? stateOfAgent(agent) : undefined
        const lesson = state?.lesson
        if (!lesson) { res.writeHead(404); res.end('no lesson'); return }
        const settings = readSettings()
        const html = buildNotesPrintDocument(lesson, state.notes ?? [], {
          origin: origin(),
          teacherName: settings.aiName || 'AI 老师',
          exportedAt: new Date().toLocaleString('zh-CN'),
          courseLabel: `${str(lesson.courseId, 40)} · 第 ${lesson.lessonIndex ?? 1} 节`,
        })
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
      } catch (error) {
        res.writeHead(500); res.end(String(error?.message ?? error))
      }
    },
  }), 'ai-teach notes print page')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/homework-render`,
    handler: async (req, res) => {
      try {
        const url = checkToken(req)
        if (!url) { res.writeHead(403); res.end('forbidden'); return }
        const agent = agentOf(url.searchParams.get('sessionId') ?? '')
        const state = agent ? stateOfAgent(agent) : undefined
        const hw = state?.homework
        if (!agent || !hw) { res.writeHead(404); res.end('no homework'); return }
        const cwd = await cwdOfAgent(agent)
        const record = loadHomework(cwd, hw.courseId, hw.lessonIndex)
        if (!record) { res.writeHead(404); res.end('no homework'); return }
        const part = url.searchParams.get('part') === 'answer' ? 'answer' : 'question'
        const pages = part === 'answer' ? record.answerPages : record.pages
        const index = Number(url.searchParams.get('page'))
        if (!Array.isArray(pages) || !Number.isInteger(index) || index < 0 || index >= pages.length) {
          res.writeHead(404); res.end('page not found'); return
        }
        const html = buildHomeworkScreenshotDocument(record, part, index, origin())
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
      } catch (error) {
        res.writeHead(500); res.end(String(error?.message ?? error))
      }
    },
  }), 'ai-teach homework render page')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/homework-print`,
    handler: async (req, res) => {
      try {
        const url = checkToken(req)
        if (!url) { res.writeHead(403); res.end('forbidden'); return }
        const agent = agentOf(url.searchParams.get('sessionId') ?? '')
        const state = agent ? stateOfAgent(agent) : undefined
        const hw = state?.homework
        if (!agent || !hw) { res.writeHead(404); res.end('no homework'); return }
        const cwd = await cwdOfAgent(agent)
        const record = loadHomework(cwd, hw.courseId, hw.lessonIndex)
        if (!record) { res.writeHead(404); res.end('no homework'); return }
        const part = url.searchParams.get('part') === 'answer' ? 'answer' : 'question'
        const html = buildHomeworkPrintDocument(record, part, { origin: origin() })
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(html)
      } catch (error) {
        res.writeHead(500); res.end(String(error?.message ?? error))
      }
    },
  }), 'ai-teach homework print page')

  ctx.logger?.info?.(`AI 讲课已就绪：/teach；Chrome：${findChrome() ?? '未找到（截图/PDF 不可用）'}`)
}
