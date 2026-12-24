/** Workspace persistence for courses, prepared lessons and progress (under <cwd>/teach). */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readJson, safeSlug, str, writeJsonAtomic } from './util.js'

export const TEACH_DIR = 'teach'
export const EXPORT_DIR = 'teach-exports'

export function coursesRoot(cwd) {
  return join(cwd, TEACH_DIR, 'courses')
}

export function courseDir(cwd, courseId) {
  return join(coursesRoot(cwd), safeSlug(courseId, 'course'))
}

export function lessonFile(cwd, courseId, lessonIndex) {
  return join(courseDir(cwd, courseId), 'lessons', `${Number(lessonIndex)}.json`)
}

export function previewDir(cwd, courseId) {
  return join(courseDir(cwd, courseId), 'previews')
}

/** All downloads (lesson PDF, homework PDFs) go to the Desktop; override with AI_TEACH_EXPORT_DIR. */
export function exportDir(_cwd) {
  const candidates = []
  if (process.env.AI_TEACH_EXPORT_DIR) candidates.push(process.env.AI_TEACH_EXPORT_DIR)
  candidates.push(join(homedir(), 'Desktop'), join(homedir(), 'OneDrive', 'Desktop'), homedir())
  for (const dir of candidates) {
    try {
      if (existsSync(dir)) { mkdirSync(dir, { recursive: true }); return dir }
    } catch { /* try next */ }
  }
  const fallback = join(homedir(), 'Desktop')
  mkdirSync(fallback, { recursive: true })
  return fallback
}

// ---------------------------------------------------------------- homework

export function homeworkDir(cwd, courseId) {
  return join(courseDir(cwd, courseId), 'homework')
}

export function homeworkFile(cwd, courseId, lessonIndex) {
  return join(homeworkDir(cwd, courseId), `${Number(lessonIndex) || 1}.json`)
}

export function homeworkPreviewDir(cwd, courseId) {
  return join(homeworkDir(cwd, courseId), 'previews')
}

/** Save (or replace) a lesson's homework: question pages + answer pages. */
export function saveHomework(cwd, rawHomework, meta = {}) {
  const courseId = safeSlug(rawHomework.courseId ?? meta.courseId, 'course')
  const lessonIndex = Number(rawHomework.lessonIndex) > 0 ? Number(rawHomework.lessonIndex) : 1
  const dir = homeworkDir(cwd, courseId)
  mkdirSync(dir, { recursive: true })
  const file = homeworkFile(cwd, courseId, lessonIndex)
  const previous = readJson(file, {})
  const record = {
    courseId,
    lessonIndex,
    title: str(rawHomework.title, 200),
    subtitle: str(rawHomework.subtitle, 300),
    instructions: str(rawHomework.instructions, 1200),
    pages: Array.isArray(rawHomework.pages) ? rawHomework.pages : [],
    answerPages: Array.isArray(rawHomework.answerPages) ? rawHomework.answerPages : [],
    meta: {
      examLabel: str(meta.examLabel, 200),
      courseTitle: str(meta.courseTitle, 200),
    },
    revision: (Number(previous.revision) || 0) + 1,
    createdAt: previous.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  // A rebuilt homework keeps an already submitted/graded record instead of erasing the student's work.
  if (previous.submission) record.submission = previous.submission
  if (previous.grading) record.grading = previous.grading
  writeJsonAtomic(file, record)
  return record
}

/** Read one saved homework. */
export function loadHomework(cwd, courseId, lessonIndex) {
  return readJson(homeworkFile(cwd, courseId, lessonIndex))
}

/** Learning task sheet (学习任务单) file — sits next to the homework file. */
export function taskSheetFile(cwd, courseId, lessonIndex) {
  return join(homeworkDir(cwd, courseId), `${Number(lessonIndex) || 1}.tasksheet.json`)
}

/** Save (or replace) one lesson's learning task sheet: A4 pages, 任务1/任务2… */
export function saveTaskSheet(cwd, raw, meta = {}) {
  const courseId = safeSlug(raw.courseId ?? meta.courseId, 'course')
  const lessonIndex = Number(raw.lessonIndex) > 0 ? Number(raw.lessonIndex) : 1
  const dir = homeworkDir(cwd, courseId)
  mkdirSync(dir, { recursive: true })
  const file = taskSheetFile(cwd, courseId, lessonIndex)
  const previous = readJson(file, {})
  const record = {
    kind: 'task',
    courseId,
    lessonIndex,
    title: str(raw.title, 200) || '学习任务单',
    subtitle: str(raw.subtitle, 300),
    instructions: str(raw.instructions, 1200),
    tasks: Array.isArray(raw.tasks) ? raw.tasks.map(t => str(t, 200)).filter(Boolean).slice(0, 40) : [],
    pages: Array.isArray(raw.pages) ? raw.pages : [],
    meta: {
      examLabel: str(meta.examLabel, 200),
      courseTitle: str(meta.courseTitle, 200),
    },
    revision: (Number(previous.revision) || 0) + 1,
    createdAt: previous.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  if (Array.isArray(previous.submissions)) record.submissions = previous.submissions
  writeJsonAtomic(file, record)
  return record
}

/** Read one saved learning task sheet. */
export function loadTaskSheet(cwd, courseId, lessonIndex) {
  return readJson(taskSheetFile(cwd, courseId, lessonIndex))
}

/** Normalize and save a teaching plan. */
export function savePlan(cwd, rawPlan) {
  const courseId = safeSlug(rawPlan.courseId, 'course')
  const dir = courseDir(cwd, courseId)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'course.json')
  const previous = readJson(file, {})
  const lessons = Array.isArray(rawPlan.lessons) ? rawPlan.lessons : []
  const plan = {
    courseId,
    title: str(rawPlan.title, 200),
    mode: str(rawPlan.mode, 20) || 'course',
    overview: str(rawPlan.overview, 2000),
    goals: Array.isArray(rawPlan.goals) ? rawPlan.goals.map(g => str(g, 300)).filter(Boolean) : [],
    lessons: lessons.map((lesson, index) => ({
      index: index + 1,
      title: str(lesson?.title, 200) || `第 ${index + 1} 课`,
      focus: str(lesson?.focus, 500),
      durationMin: Number.isFinite(Number(lesson?.durationMin)) ? Number(lesson.durationMin) : undefined,
    })),
    createdAt: previous.createdAt ?? new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  writeJsonAtomic(file, plan)
  const progressFile = join(dir, 'progress.json')
  if (!existsSync(progressFile)) {
    writeJsonAtomic(progressFile, {
      courseId,
      currentLessonIndex: 1,
      completedLessons: [],
      notes: [],
      updatedAt: new Date().toISOString(),
    })
  }
  return plan
}

/** Save a prepared lesson (board pages + scripts) into the course folder. */
export function saveLesson(cwd, rawLesson, fallbackCourseId, fallbackIndex) {
  const courseId = safeSlug(rawLesson.courseId ?? fallbackCourseId, 'course')
  const lessonIndex = Number.isInteger(Number(rawLesson.lessonIndex)) && Number(rawLesson.lessonIndex) > 0
    ? Number(rawLesson.lessonIndex)
    : (Number.isInteger(fallbackIndex) && fallbackIndex > 0 ? fallbackIndex : 1)
  const dir = courseDir(cwd, courseId)
  mkdirSync(join(dir, 'lessons'), { recursive: true })
  const lesson = {
    courseId,
    lessonIndex,
    title: str(rawLesson.title, 200),
    subtitle: str(rawLesson.subtitle, 300),
    pages: Array.isArray(rawLesson.pages) ? rawLesson.pages : [],
    savedAt: new Date().toISOString(),
  }
  const rawFigure = rawLesson.figure
  if (rawFigure && typeof rawFigure === 'object' && !Array.isArray(rawFigure) && typeof rawFigure.svg === 'string' && rawFigure.svg.trim() !== '') {
    lesson.figure = {
      svg: rawFigure.svg,
      ...(typeof rawFigure.caption === 'string' && rawFigure.caption ? { caption: rawFigure.caption.slice(0, 200) } : {}),
    }
  }
  writeJsonAtomic(lessonFile(cwd, courseId, lessonIndex), lesson)
  const courseFile = join(dir, 'course.json')
  const course = readJson(courseFile)
  if (course !== undefined && Array.isArray(course.lessons) && course.lessons.length === 0) {
    course.lessons = [{ index: lessonIndex, title: lesson.title, focus: '' }]
    writeJsonAtomic(courseFile, course)
  }
  return { courseId, lessonIndex, lesson }
}

/** Read summary of all saved courses and their progress. */
export function listCourses(cwd) {
  const root = coursesRoot(cwd)
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return []
  }
  const result = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    const course = readJson(join(dir, 'course.json'))
    if (course === undefined) continue
    const progress = readJson(join(dir, 'progress.json'), {})
    let lessonFiles = []
    try {
      lessonFiles = readdirSync(join(dir, 'lessons')).filter(name => /^\d+\.json$/.test(name))
        .map(name => Number(name.replace('.json', ''))).sort((a, b) => a - b)
    } catch { /* none yet */ }
    result.push({
      courseId: course.courseId ?? entry.name,
      title: course.title ?? '',
      mode: course.mode ?? 'course',
      overview: course.overview ?? '',
      goals: course.goals ?? [],
      lessons: Array.isArray(course.lessons) ? course.lessons : [],
      currentLessonIndex: progress.currentLessonIndex ?? 1,
      completedLessons: Array.isArray(progress.completedLessons) ? progress.completedLessons : [],
      preparedLessons: lessonFiles,
      updatedAt: course.updatedAt ?? '',
    })
  }
  result.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return result
}

/** Read one saved lesson JSON. */
export function loadLesson(cwd, courseId, lessonIndex) {
  return readJson(lessonFile(cwd, courseId, lessonIndex))
}

/** Update progress for a course; returns the stored progress. */
export function updateProgress(cwd, raw) {
  const courseId = safeSlug(raw.courseId, 'course')
  const dir = courseDir(cwd, courseId)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'progress.json')
  const previous = readJson(file, {
    courseId,
    currentLessonIndex: 1,
    completedLessons: [],
    notes: [],
    updatedAt: '',
  })
  const lessonIndex = Number.isInteger(Number(raw.lessonIndex)) && Number(raw.lessonIndex) > 0
    ? Number(raw.lessonIndex)
    : previous.currentLessonIndex ?? 1
  const completed = new Set(Array.isArray(previous.completedLessons) ? previous.completedLessons : [])
  if (raw.status === 'completed') completed.add(lessonIndex)
  const notes = Array.isArray(previous.notes) ? previous.notes.slice(-30) : []
  const note = str(raw.note, 500)
  if (note) notes.push({ lessonIndex, text: note, at: new Date().toISOString() })
  const next = {
    courseId,
    currentLessonIndex: raw.status === 'completed' ? lessonIndex + 1 : lessonIndex,
    completedLessons: [...completed].sort((a, b) => a - b),
    notes,
    updatedAt: new Date().toISOString(),
  }
  writeJsonAtomic(file, next)
  return next
}

/** Write a text snapshot of a lesson board (helper for debugging). */
export function writeText(file, text) {
  try { writeFileSync(file, text, 'utf8') } catch { /* ignore */ }
}
