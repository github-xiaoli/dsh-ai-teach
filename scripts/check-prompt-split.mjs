// Prompt-split assertions (B+C): run with: node scripts/check-prompt-split.mjs
// Verifies the subject-filtered `ai-teach:rules` section + the separate `ai-teach:state` section.
import { buildTeachRulesPrompt, buildTeachStatePrompt } from '../lib/prompt.js'

const base = {
  active: true, phase: 'prep', topic: '', mode: 'new', assessAt: 1,
  checked: {}, prepRevision: 1, liveSeq: 0, lesson: null, homework: null,
}
let failed = 0
function check(name, cond) {
  if (cond) { console.log('ok  -', name) } else { console.error('FAIL-', name); failed += 1 }
}

const rules = (subject, extra = {}) => buildTeachRulesPrompt({ ...base, subject, ...extra }, {})
const hasCircuit = (t) => t.includes('## 电路图（课本风')
const hasGeo = (t) => t.includes('## 动态几何')
const hasTts = (t) => t.includes('## 课前课文朗读音频')
const hasDraw = (t) => t.includes('## 画图要求')
const hasNet = (t) => t.includes('## 上课可以联网')

// 物理 / 化学 → 电路图
check('物理 rules 必含 电路图', hasCircuit(rules('物理')))
check('化学 rules 必含 电路图', hasCircuit(rules('化学')))
check('物理 rules 必含 geo + 画图要求', hasGeo(rules('物理')) && hasDraw(rules('物理')))
check('物理 rules 不含语文教学法 bullet', !rules('物理').includes('- **语文（古诗文）**'))
// 数学 → geo，不带电路图
check('数学 rules 含 geo 不含电路图', hasGeo(rules('数学')) && !hasCircuit(rules('数学')))
// 语文 / 英语 → TTS
check('语文 rules 含 TTS', hasTts(rules('语文')))
check('英语 rules 含 TTS', hasTts(rules('英语')))
check('语文 rules 不含电路图', !hasCircuit(rules('语文')))
// 未定 / 其他 → 全量兜底
check('学科未定 rules = 全量', hasCircuit(rules('')) && hasGeo(rules('')) && hasTts(rules('')))
check('其他学科 rules = 全量', hasCircuit(rules('其他')) && hasGeo(rules('其他')) && hasTts(rules('其他')))
// 关键词兜底：未定学科时 topic 提到电路 → 带电路图
check('关键词兜底：topic=电路的题 → 带电路图', hasCircuit(rules('', { mode: 'single', topic: '一道电路题：求电阻' })))
// 模式过滤
check('讲题 mode → 不带 新课 section', !rules('数学', { mode: 'single' }).includes('## 新课（mode 2）'))
check('讲题 mode → 带 讲题 section', rules('数学', { mode: 'single' }).includes('## 讲题（mode 1）的硬性要求'))
check('新课 mode → 带 新课 section、不带讲题 section', rules('数学', { mode: 'new' }).includes('## 新课（mode 2）的硬性要求') && !rules('数学', { mode: 'new' }).includes('## 讲题（mode 1）的硬性要求'))
// 新课 rules 里有学习任务单 + 先选学科 + 学科硬性要求
check('新课 rules 含 teach_tasksheet', rules('数学').includes('teach_tasksheet'))
check('新课 rules 含 先选学科', rules('数学').includes('先选学科'))
check('学科硬性要求：数学 定义后做课本例题', rules('数学').includes('给出定义之后，必须让学生完成课本例题'))
check('学科硬性要求：语文 TTS + 朗读', rules('语文').includes('必须有「听 TTS 音频」的任务') && rules('语文').includes('布置学生朗读'))
check('学科硬性要求：理化 实验用 game', rules('物理').includes('用小游戏（`game` 块）完成'))
// state 段独立、量小
const st = buildTeachStatePrompt({ ...base, subject: '物理' }, {})
check('state 段含 当前课堂状态 + 学科', st.includes('## 当前课堂状态') && st.includes('学科：物理'))
check('state 段不带规则（不含 电路图）', !hasCircuit(st))
check('state 段比 rules 小很多', st.length < rules('物理').length / 4)

if (failed > 0) { console.error(`\n${failed} assertion(s) failed`); process.exit(1) }
console.log('\nall prompt-split assertions passed')
