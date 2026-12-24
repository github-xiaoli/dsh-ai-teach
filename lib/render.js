/** Board page rendering: structured board blocks -> HTML for classroom, screenshot check and PDF. */
import katex from '../assets/katex/katex.mjs'
import { geoToSvg, geoSlider } from '../assets/geo-runtime.js'
import { escapeHtml, inlineMarkdown, str } from './util.js'

/** Block types a board page may contain. */
export const BLOCK_TYPES = ['heading', 'text', 'list', 'formula', 'svg', 'note', 'table', 'image', 'video', 'audio', 'steps', 'quiz', 'game', 'geo', 'break', 'section']

/** Shared styles for a rendered board page (classroom, screenshot and print all use them). */
export const PAGE_CSS = `
.tp-page{position:relative;box-sizing:border-box;width:100%;height:100%;display:flex;flex-direction:column;
  padding:2.1rem 3rem 2.4rem;color:#f3efdd;
  font-family:"SimSun","\u5b8b\u4f53","Songti SC","NSimSun",serif;
  font-size:clamp(17px,2.05vw,32px);line-height:1.52;
  background:radial-gradient(120% 90% at 15% 0%,rgba(255,255,255,.06),transparent 60%),
    radial-gradient(100% 80% at 100% 100%,rgba(0,0,0,.25),transparent 55%),
    linear-gradient(160deg,#22483a 0%,#1b3a2c 55%,#16301f 100%);
  border-radius:14px;overflow:hidden;box-shadow:inset 0 0 60px rgba(0,0,0,.45);}
.tp-page::after{content:"";position:absolute;inset:0;pointer-events:none;opacity:.4;
  background-image:radial-gradient(rgba(255,255,255,.05) 1px,transparent 1px);background-size:5px 5px;}
.tp-head{display:flex;align-items:baseline;justify-content:space-between;gap:16px;flex:none;margin-bottom:.3em}
.tp-ptitle{font-size:1.5em;color:#ffe9a8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tp-pno{font-size:.72em;opacity:.6;white-space:nowrap}
.tp-body{flex:1;min-height:0;display:flex;flex-direction:column;gap:.5em;overflow:hidden;position:relative;z-index:1}
.tb-block{flex:none}
.tb-abs{z-index:3}
.tp-bgimg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:.42;z-index:0;pointer-events:none;border-radius:inherit}
.tp-page.has-bg .tp-head,.tp-page.has-bg .tp-body{position:relative;z-index:1}
.tb-heading{font-size:1.22em;color:#ffe9a8}
.tb-text{margin:0}
.tb-text strong{color:#fff6d0}
.tb-list{margin:.05em 0;padding-left:1.2em}
.tb-list li{margin:.1em 0}
.tb-formula{text-align:center;padding:.2em 0}
.tb-formula .katex{font-size:1.1em;color:#fffbe9}
.tb-caption{font-size:.7em;opacity:.75;margin-top:.1em}
.tb-svg{text-align:center}
.tb-svg svg{max-width:88%;max-height:min(38vh,300px);height:auto;width:auto;display:block;margin:0 auto}
.tb-note{background:rgba(255,233,168,.12);border-left:.22em solid #ffd97a;border-radius:.3em;padding:.42em .8em;color:#fff2c8}
.tb-image{text-align:center}
.tb-image img{max-width:86%;max-height:min(40vh,320px);width:auto;height:auto;border-radius:8px;display:block;margin:0 auto;
  background:#fff;box-shadow:0 6px 20px rgba(0,0,0,.4)}
.tb-video{text-align:center}
.tb-video-frame{display:flex;justify-content:center}
.tb-video video{max-width:86%;max-height:min(40vh,320px);border-radius:8px;background:#000;display:block}
.tb-video-fallback{display:none;font-size:.82em;opacity:.85;padding:.3em .6em;border:1px dashed rgba(255,255,255,.35);border-radius:.4em}
.tb-media-missing{border:1px dashed rgba(255,120,100,.6);color:#ffb3a6;border-radius:.3em;padding:.3em .6em;font-size:.85em;text-align:center}
.tb-steps{display:flex;flex-direction:column;gap:.32em}
.tb-step{padding:.26em .6em;border-left:.2em solid rgba(255,255,255,.12);border-radius:.25em;background:rgba(255,255,255,.04)}
.tb-step-label{font-size:.92em;color:#e6e1cb}
.tb-step-text{font-size:.8em;color:#b9b29a;margin-top:.05em}
.tb-step.is-current{background:rgba(255,233,168,.13);border-left-color:#ffd97a}
.tb-step.is-current .tb-step-label{color:#ffe9a8;font-weight:700}
.tb-step.is-current .tb-step-text{font-size:.92em;color:#fff6dc}
.tb-step-detail{font-size:.92em;color:#f3efdd;margin-top:.22em;line-height:1.5}
.tb-step.is-past .tb-step-detail{font-size:.86em;color:#dcd6c0}
.tb-step.is-past .tb-step-label{opacity:.82}
.tb-step-detail .katex{color:#fffbe9}
.tb-quiz{border:1px solid rgba(255,224,138,.5);background:rgba(255,233,168,.1);border-radius:.4em;padding:.45em .8em}
.tb-quiz-tag{font-size:.72em;color:#ffd97a;letter-spacing:.02em;margin-bottom:.15em}
.tb-quiz-stem{font-size:.95em;color:#fff6dc}
.tb-quiz-opts{display:flex;flex-wrap:wrap;gap:.25em .9em;margin-top:.25em}
.tb-quiz-opt{font-size:.85em;color:#e9e3cd}
.tb-quiz-opt b{color:#ffe9a8;margin-right:.25em}
.tb-quiz-fill{font-size:.8em;color:#c9c2a8;margin-top:.2em}
.tb-game{border:1px solid rgba(127,208,255,.5);background:rgba(127,208,255,.1);border-radius:.4em;padding:.45em .8em}
.tb-game-tag{font-size:.72em;color:#9fd8ff;margin-bottom:.12em}
.tb-game-title{font-size:.95em;color:#eaf6ff}
.tb-game-hint{font-size:.72em;color:#a9c6d8;margin-top:.15em}
.tb-geo{text-align:center}
.tb-geo .tb-geo-svg{display:block;width:100%;height:auto;max-height:min(52vh,430px);margin:0 auto;border-radius:.35em;background:rgba(255,255,255,.03)}
.tb-geo-error{font-size:.78em;color:#ffb3a6}
.tb-geo-live{display:flex;flex-direction:column;gap:.35em}
.tb-geo-ctl{display:flex;align-items:center;gap:.6em;justify-content:center;font-size:.62em;color:#e9e3cd}
.tb-geo-ctl input[type=range]{width:60%;accent-color:#ffd27a;height:1.1em}
.tb-geo-ctl .tb-geo-t{color:#ffe9a8;min-width:5em;text-align:left}
.tb-geo-hint{font-size:.55em;color:#b9b3a0}
.tb-notes-slot{display:flex;flex-direction:column;gap:.34em;font-size:.98em;line-height:1.5}
.tb-notes-slot .tb-note-line{display:flex;gap:.5em;align-items:flex-start;padding-left:.2em}
.tb-notes-slot .tb-note-no{color:#ffd27a;flex:none;font-weight:700}
.tb-notes-slot .tb-note-empty{opacity:.55;font-size:.85em}
.tb-audio{border:1px solid rgba(160,220,180,.45);background:rgba(160,220,180,.1);border-radius:.4em;padding:.45em .8em}
.tb-audio-tag{font-size:.72em;color:#a8e6bf;margin-bottom:.12em}
.tb-audio-title{font-size:.95em;color:#eafff1}
.tb-audio-hint{font-size:.72em;color:#a9c6b8;margin-top:.15em}
.tb-table{margin:.1em auto;border-collapse:collapse;font-size:.86em}
.tb-table th,.tb-table td{border:1px solid rgba(243,239,221,.35);padding:.12em .7em;text-align:center}
.tb-table th{color:#ffe9a8}
.tb-block{opacity:0;clip-path:inset(0 100% 0 0);transition:clip-path var(--tb-wipe,.85s) linear,opacity .18s ease}
.tb-block.is-shown{opacity:1;clip-path:inset(0 0 0 0)}
.tp-page.tp-flow{width:max-content;height:auto;overflow:visible;border-radius:0}
.tp-flow .tp-body{flex-direction:row;align-items:flex-start;overflow:visible;gap:2.2em}
.tp-flow .tp-col{display:flex;flex-direction:column;gap:.5em;flex:none;width:1280px;box-sizing:border-box}
.tp-flow .tp-col + .tp-col{border-left:.1em solid rgba(243,239,221,.17);padding-left:2.2em;width:1354px}
.tp-flow .tb-section{opacity:1;clip-path:none;width:1280px;box-sizing:border-box;border:.06em solid rgba(243,239,221,.25);
  border-radius:.5em;padding:.3em .85em .2em;background:rgba(255,255,255,.035)}
.tp-flow .tb-section-head{display:flex;justify-content:space-between;align-items:center;gap:.6em;cursor:pointer;font-weight:700;user-select:none}
.tp-flow .tb-section-arrow{opacity:.6;font-size:.8em;flex:none;transition:transform .15s}
.tp-flow .tb-section.is-open .tb-section-arrow{transform:rotate(90deg)}
.tp-flow .tb-section > .tb-section-body{display:none;padding:.15em 0 .35em}
.tp-flow .tb-section.is-open > .tb-section-body{display:block}
.tp-flow .tb-section.is-pin > .tb-section-body{display:block}
.tp-flow .tb-section.is-pin{border-color:rgba(255,224,138,.35)}
.tp-flow .tb-section.is-pin .tb-section-head{cursor:default}
.tp-flow .tb-section-body .tb-block{opacity:1 !important;clip-path:none !important;transition:none !important}
.tp-flow .tb-section-body .tb-block.is-hidden{display:none !important}
`

/** Styles for the standalone screenshot document (1440x900). */
export const SCREEN_DOC_CSS = `
html,body{margin:0;padding:0;width:1440px;height:900px;overflow:hidden;background:#16301f}
.tp-page{width:1440px;height:900px;border-radius:0;font-size:29px}
.tb-block{opacity:1 !important;clip-path:none !important;transition:none !important}
.tb-video video{display:none !important}
.tb-video-fallback{display:block !important}
`

/** Styles for the printable (PDF) document: A4 landscape; each board page is the exact 1440×900 design, scaled to fit. */
export const PRINT_CSS = `
@page{size:A4 landscape;margin:0}
html,body{margin:0;padding:0;background:#fff}
.tp-print-page{width:297mm;height:210mm;overflow:hidden;display:flex;align-items:center;justify-content:center;background:#fff;page-break-after:always}
.tp-print-scale{width:1440px;height:900px;flex:none;transform:scale(0.779528);transform-origin:center center}
.tp-print-scale .tp-page{font-size:29px;border-radius:0}
.tp-print-scale .tb-block{opacity:1 !important;clip-path:none !important;transition:none !important}
.tp-print-scale .tb-section>.tb-section-body{display:block !important}
.tp-print-scale .tb-video video{display:none !important}
.tp-print-scale .tb-video-fallback{display:block !important}
.tp-print-scale.tp-flow-scale{width:1280px;height:auto;transform:scale(0.52);transform-origin:center center}
.tp-flow-scale .tp-page.tp-flow{width:1280px;height:auto}
.tp-flow-scale .tp-col{width:1280px}
.tp-cover{box-sizing:border-box;width:297mm;height:210mm;page-break-after:always;padding:26mm 24mm;
  font-family:"SimSun","\u5b8b\u4f53","Songti SC",serif;color:#1d1d1d;background:#fff}
.tp-cover h1{font-size:40pt;margin:0 0 8mm;color:#0b4d2c}
.tp-cover .tp-cover-sub{font-size:18pt;color:#555;margin-bottom:14mm}
.tp-cover .tp-cover-row{font-size:15pt;margin:3mm 0}
.tp-cover .tp-cover-meta{margin-top:18mm;font-size:12pt;color:#666}
`

/** Sanitize an AI-authored inline SVG chart (basic shapes only, no active content). */
export function sanitizeSvg(raw) {
  if (typeof raw !== 'string') return ''
  let s = raw.trim()
  if (!/^<svg[\s>]/i.test(s)) return ''
  s = s.replace(/<script[\s\S]*?<\/script>/gi, '')
  s = s.replace(/<foreignObject[\s\S]*?<\/foreignObject>/gi, '')
  s = s.replace(/<iframe[\s\S]*?<\/iframe>/gi, '')
  s = s.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  s = s.replace(/\s(href|xlink:href)\s*=\s*("|')\s*(?:javascript:|data:|https?:)[^"']*\2/gi, '')
  s = s.replace(/<svg\b/i, '<svg preserveAspectRatio="xMidYMid meet"')
  return s
}

function katexHtml(latex, displayMode) {
  try {
    return katex.renderToString(String(latex ?? ''), {
      displayMode,
      throwOnError: false,
      output: 'html',
      strict: 'ignore',
      trust: false,
    })
  } catch (error) {
    return `<span class="tb-katex-error">公式渲染失败: ${escapeHtml(String(error?.message ?? error))}</span>`
  }
}

/** Inline rich text: markdown + `$...$` / `$$...$$` KaTeX math. */
export function richInline(raw, max = 2000) {
  const text = str(raw, max)
  if (text === '') return ''
  const slots = []
  let out = text.replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex) => { slots.push({ tex, display: true }); return `\u0000${slots.length - 1}\u0000` })
  out = out.replace(/\$([^$\n]+?)\$/g, (_m, tex) => { slots.push({ tex, display: false }); return `\u0000${slots.length - 1}\u0000` })
  let html = inlineMarkdown(out).replace(/\n/g, '<br>')
  html = html.replace(/\u0000(\d+)\u0000/g, (_m, i) => katexHtml(slots[Number(i)].tex, slots[Number(i)].display))
  return html
}

/** Render a single block to HTML (used for the pinned problem figure). */
export function renderBlockHtml(block) {
  return blockHtml(block)
}

/** Resolve a block's media src: `media:<id>` → the classroom media route; http(s) passes through. */
export function mediaSrc(raw) {
  const src = str(raw, 2000).trim()
  if (src === '') return ''
  const m = /^media:(?:sha256:)?([A-Za-z0-9_-]{4,80})$/i.exec(src)
  if (m) return `/x-ai-teach/media/${encodeURIComponent(m[1])}`
  if (/^https?:\/\//i.test(src)) return src
  return ''
}

/** 可选自由定位：block 带 x/y（设计像素坐标，相对所在页面/板块）→ 绝对定位，不再参与流式排版。 */
function absStyle(block) {
  if (!block || block.x === undefined || block.y === undefined) return ''
  const x = Number(block.x)
  const y = Number(block.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return ''
  const w = Number(block.w ?? block.width)
  return `position:absolute;left:${Math.round(x)}px;top:${Math.round(y)}px;`
    + (Number.isFinite(w) && w > 0 ? `width:${Math.round(w)}px;` : '')
}

/** 把 geo 的黑板配色换成白纸配色（作业 / 学习任务单的 A4 白底）。 */
const GEO_PAPER_MAP = [
  ['#f3efdd', '#1a1a1a'], ['#ffd27a', '#b45309'], ['#7fd0ff', '#1d4ed8'], ['#8be28b', '#15803d'], ['#ff9b9b', '#b91c1c'],
  ['#ffe9a8', '#1a1a1a'], ['#c9c2a8', '#444444'], ['#e9e3cd', '#333333'],
  ['rgba(255,255,255,.10)', 'rgba(0,0,0,.12)'], ['rgba(127,208,255,.16)', 'rgba(29,78,216,.12)'],
]
function paperGeo(svg) {
  let out = String(svg)
  // 点的圆点：白底 + 深色描边（不能一起变白，否则点就看不见了）
  out = out.split('fill="#fff6dc" stroke="#0d1711" stroke-width="1.5"').join('fill="#ffffff" stroke="#1a1a1a" stroke-width="1.5"')
  // 文字描边（paint-order stroke 的白边）：白纸上用白边
  out = out.split('stroke="#0d1711" stroke-width="4"').join('stroke="#ffffff" stroke-width="4"')
  for (const [a, b] of GEO_PAPER_MAP) out = out.split(a).join(b)
  return out
}

function blockHtml(block, paper) {
  const html = blockHtmlCore(block, paper)
  const style = absStyle(block)
  if (!style || !html) return html
  return html.replace(/^(<(?:div|ul)[^>]*?)class="tb-block/, `$1style="${style}" class="tb-block tb-abs`)
}

function blockHtmlCore(block, paper) {
  const type = block?.type
  if (type === 'section') {
    const inner = Array.isArray(block.blocks) ? block.blocks : []
    const body = inner.map(b => blockHtml(b, paper)).join('').replace(/class="tb-block /g, 'class="tb-block tb-sub ')
    const pin = block.pin === true
    return `<div class="tb-block tb-section${pin ? ' is-pin' : ''}"><div class="tb-section-head"><span class="tb-section-title">${richInline(block.title, 400)}</span>${pin ? '' : '<span class="tb-section-arrow">\u25b8</span>'}</div><div class="tb-section-body">${body}</div></div>`
  }
  if (type === 'heading') {
    return `<div class="tb-block tb-heading">${richInline(block.text, 2000)}</div>`
  }
  if (type === 'text') {
    return `<div class="tb-block tb-text">${richInline(block.text, 4000)}</div>`
  }
  if (type === 'note') {
    return `<div class="tb-block tb-note">${richInline(block.text, 2000)}</div>`
  }
  if (type === 'list') {
    const items = Array.isArray(block.items) ? block.items : []
    return `<ul class="tb-block tb-list">${items.map(item => `<li>${richInline(item, 1000)}</li>`).join('')}</ul>`
  }
  if (type === 'formula') {
    const caption = str(block.caption, 200)
    return `<div class="tb-block tb-formula">${katexHtml(block.latex, true)}${caption ? `<div class="tb-caption">${escapeHtml(caption)}</div>` : ''}</div>`
  }
  if (type === 'svg') {
    const caption = str(block.caption, 200)
    return `<div class="tb-block tb-svg">${sanitizeSvg(block.svg)}${caption ? `<div class="tb-caption">${escapeHtml(caption)}</div>` : ''}</div>`
  }
  if (type === 'image') {
    const src = mediaSrc(block.src)
    if (src === '') return `<div class="tb-block tb-media-missing">图片缺失（缺少有效 src）</div>`
    const caption = str(block.caption, 200)
    const alt = str(block.alt ?? block.caption, 200)
    return `<div class="tb-block tb-image"><img src="${escapeHtml(src)}" alt="${escapeHtml(alt)}" loading="eager">${caption ? `<div class="tb-caption">${escapeHtml(caption)}</div>` : ''}</div>`
  }
  if (type === 'video') {
    const src = mediaSrc(block.src)
    const caption = str(block.caption, 200)
    if (src === '') return `<div class="tb-block tb-media-missing">视频缺失（缺少有效 src）</div>`
    return `<div class="tb-block tb-video"><div class="tb-video-frame"><video controls preload="metadata" playsinline src="${escapeHtml(src)}"></video></div>`
      + `<div class="tb-video-fallback">\u25b6 视频${caption ? `：${escapeHtml(caption)}` : ''}（在课堂里播放）</div>`
      + `${caption ? `<div class="tb-caption">${escapeHtml(caption)}</div>` : ''}</div>`
  }
  if (type === 'audio') {
    const caption = str(block.caption, 200)
    const dur = Number(block.seconds) > 0 ? `（约 ${Math.round(Number(block.seconds))} 秒）` : ''
    return `<div class="tb-block tb-audio"><div class="tb-audio-tag">🔊 音频</div>`
      + `<div class="tb-audio-title">${escapeHtml(caption || '听力音频')}${dur}</div>`
      + `<div class="tb-audio-hint">（课堂上显示到这一块时会自动播放）</div></div>`
  }
  if (type === 'steps') {
    const items = Array.isArray(block.items) ? block.items : []
    const current = Number(block.current)
    const rows = items.map((item, index) => {
      const isCurrent = Number.isInteger(current) && current === index + 1
      const isPast = Number.isInteger(current) && index + 1 < current
      const label = richInline(item?.label ?? `第 ${index + 1} 步`, 300)
      const text = str(item?.text, 1000)
      const detail = str(item?.detail, 4000)
      let row = `<div class="tb-step${isCurrent ? ' is-current' : ''}${isPast ? ' is-past' : ''}" data-step="${index + 1}">`
        + `<div class="tb-step-label">${label}</div>`
      if (text) row += `<div class="tb-step-text">${richInline(text, 1000)}</div>`
      // 从第 1 步到 current：每一步都展开完整过程（便于连起来读）；current 之后只留 label+text。
      if (detail && Number.isInteger(current) && index + 1 <= current) row += `<div class="tb-step-detail">${richInline(detail, 4000)}</div>`
      return row + '</div>'
    }).join('')
    return `<div class="tb-block tb-steps">${rows}</div>`
  }
  if (type === 'quiz') {
    const kind = block.kind === 'multi' ? 'multi' : block.kind === 'fill' ? 'fill' : 'single'
    const tag = kind === 'multi' ? '多选题' : kind === 'fill' ? '填空题' : '单选题'
    const stem = richInline(block.stem, 800)
    const options = Array.isArray(block.options) ? block.options : []
    const opts = options.length > 0
      ? `<div class="tb-quiz-opts">${options.map((option, i) => `<div class="tb-quiz-opt"><b>${String.fromCharCode(65 + i)}</b>${richInline(option, 300)}</div>`).join('')}</div>`
      : ''
    const fill = kind === 'fill' ? '<div class="tb-quiz-fill">（请作答）</div>' : ''
    return `<div class="tb-block tb-quiz"><div class="tb-quiz-tag">📝 随堂小测 · ${tag}</div>`
      + `<div class="tb-quiz-stem">${stem}</div>${opts}${fill}</div>`
  }
  if (type === 'game') {
    const title = str(block.title, 200) || '互动游戏'
    return `<div class="tb-block tb-game"><div class="tb-game-tag">🎮 互动游戏</div>`
      + `<div class="tb-game-title">${escapeHtml(title)}</div>`
      + `<div class="tb-game-hint">（课堂上会弹出可玩页面）</div></div>`
  }
  if (type === 'geo') {
    const caption = str(block.caption, 200)
    let inner
    try {
      inner = geoToSvg(block, geoSlider(block).value)
      if (paper) inner = paperGeo(inner)
    } catch (error) {
      inner = `<div class="tb-geo-error">动态几何渲染失败：${escapeHtml(String(error?.message ?? error))}</div>`
    }
    return `<div class="tb-block tb-geo${paper ? ' is-paper' : ''}" data-geo-spec="1">${inner}${caption ? `<div class="tb-caption">${escapeHtml(caption)}</div>` : ''}</div>`
  }
  if (type === 'table') {
    const headers = Array.isArray(block.headers) ? block.headers : []
    const rows = Array.isArray(block.rows) ? block.rows : []
    const head = headers.length > 0 ? `<thead><tr>${headers.map(cell => `<th>${richInline(cell, 200)}</th>`).join('')}</tr></thead>` : ''
    const body = `<tbody>${rows.map(row => `<tr>${(Array.isArray(row) ? row : []).map(cell => `<td>${richInline(cell, 300)}</td>`).join('')}</tr>`).join('')}</tbody>`
    return `<table class="tb-block tb-table">${head}${body}</table>`
  }
  return ''
}

/** Whether a page contains a formula or a chart (it must be screenshot-checked before class). */
export function pageNeedsCheck(page) {
  const flat = []
  const push = (list) => {
    for (const b of Array.isArray(list) ? list : []) {
      flat.push(b)
      if (b && b.type === 'section' && Array.isArray(b.blocks)) push(b.blocks)
    }
  }
  push(page?.blocks)
  return flat.some(block => ['formula', 'svg', 'image', 'video', 'quiz', 'game', 'geo'].includes(block?.type))
}

// ---------------------------------------------------------------- 讲题「无边黑板」(flow)
/** 一列的目标最大高度（设计像素，宽 1280、字号 29px 时）。超过就自动折到右边一列。 */
const FLOW_COL_H = 1400

/** 粗估一个 block 在设计尺寸下占多高——只用来决定「在哪折列」，估偏了只是列不齐，不会截断内容。 */
function flowBlockHeight(block) {
  const t = block && block.type
  const text = str(block && block.text, 4000)
  if (t === 'heading') return 76
  if (t === 'text' || t === 'note') return Math.max(50, Math.ceil(text.length / 34) * 46 + 34)
  if (t === 'list') {
    const items = Array.isArray(block && block.items) ? block.items : []
    let h = 18
    for (const it of items) h += Math.max(1, Math.ceil(str(it, 1000).length / 34)) * 46 + 10
    return h
  }
  if (t === 'formula') return 170
  if (t === 'svg') {
    const vb = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([-\d.]+)[\s,]+([-\d.]+)/i.exec(str(block && block.svg, 200000))
    if (vb) {
      const w = Number(vb[1]); const h = Number(vb[2])
      if (w > 0 && h > 0) return Math.min(430, Math.max(150, Math.round(1280 * h / w)))
    }
    return 330
  }
  if (t === 'geo') {
    const vw = Number(block?.view?.w) > 0 ? Number(block.view.w) : 960
    const vh = Number(block?.view?.h) > 0 ? Number(block.view.h) : 520
    return Math.min(450, Math.round(1280 * vh / vw))
  }
  if (t === 'image' || t === 'video') return 380
  if (t === 'audio') return 110
  if (t === 'quiz') return 240
  if (t === 'game') return 130
  if (t === 'table') {
    const rows = Array.isArray(block && block.rows) ? block.rows.length : 0
    return 80 + rows * 50
  }
  if (t === 'steps') {
    const items = Array.isArray(block && block.items) ? block.items : []
    let h = 20
    for (const it of items) h += 70 + (str(it && it.detail, 4000).length > 0 ? Math.ceil(str(it.detail, 4000).length / 34) * 40 : 0)
    return h
  }
  if (t === 'section') {
    const inner = Array.isArray(block && block.blocks) ? block.blocks : []
    let h = 90
    for (const it of inner) h += flowBlockHeight(it) + 22
    return h
  }
  return 120
}

/**
 * 把无边黑板（一页）的 blocks 按列切开：一列超过 FLOW_COL_H 就折到右边新一列；
 * AI 也可以在任意位置插 `{"type":"break"}` 自己决定分列（避免把要连着读的内容拆开）。
 */
export function flowColumnBlocks(page) {
  const blocks = Array.isArray(page?.blocks) ? page.blocks : []
  // 有「板块」(section) 的讲题 → 板块竖排一列（不自动折列，板块不拆开）
  if (blocks.some(b => b && b.type === 'section')) return [blocks.filter(b => b && b.type !== 'break')]
  const cols = [[]]
  let h = 0
  for (const b of blocks) {
    if (b && b.type === 'break') {
      if (cols[cols.length - 1].length > 0) { cols.push([]); h = 0 }
      continue
    }
    const bh = flowBlockHeight(b)
    if (h > 0 && h + bh > FLOW_COL_H) { cols.push([]); h = 0 }
    cols[cols.length - 1].push(b)
    h += bh + 22
  }
  return cols.filter(col => col.length > 0)
}

/** Render one board page to an HTML fragment (`.tp-page`). */
export function renderPageHtml(page, pageIndex, total, options = {}) {
  const flow = options.flow === true
  const bgSrc = mediaSrc(options.background ?? page?.background)
  const bgHtml = bgSrc ? `<img class="tp-bgimg" src="${escapeHtml(bgSrc)}" alt="" aria-hidden="true">` : ''
  const bgClass = bgSrc ? ' has-bg' : ''
  if (flow) {
    const cols = flowColumnBlocks(page).map(col => `<div class="tp-col">${col.map(blockHtml).join('')}</div>`).join('')
    const title = str(page?.title, 200)
    return `<div class="tp-page tp-flow${bgClass}" data-page="1">`
      + bgHtml
      + (title ? `<div class="tp-head"><span class="tp-ptitle">${escapeHtml(title)}</span></div>` : '')
      + `<div class="tp-body tp-flow-body">${cols}</div>`
      + `</div>`
  }
  const title = str(page?.title, 200)
  const blocks = Array.isArray(page?.blocks) ? page.blocks : []
  const body = blocks.map(blockHtml).join('')
  // 笔记页：客户端会把 teach_note 写下的笔记渲染进这个槽位
  const notesSlot = page?.role === 'notes' ? '<div class="tb-block tb-notes-slot"></div>' : ''
  const pno = total > 0 ? `${pageIndex + 1} / ${total}` : ''
  return `<div class="tp-page${bgClass}" data-page="${pageIndex + 1}">`
    + bgHtml
    + `<div class="tp-head"><span class="tp-ptitle">${escapeHtml(title)}</span><span class="tp-pno">${pno}</span></div>`
    + `<div class="tp-body">${body}${notesSlot}</div>`
    + `</div>`
}

/** Render every page of a lesson to HTML fragments. */
export function renderLessonPages(lesson) {
  const pages = Array.isArray(lesson?.pages) ? lesson.pages : []
  const flow = lesson?.board === 'flow'
  return pages.map((page, index) => ({
    html: renderPageHtml(page, index, pages.length, { flow, background: lesson?.background }),
    needsCheck: pageNeedsCheck(page),
    title: str(page?.title, 200),
  }))
}

/** Validate a lesson's board spec; returns errors, warnings and the pages needing a visual check. */
export function validateLesson(lesson, options = {}) {
  const requireScript = options.requireScript !== false
  const flowBoard = lesson?.board === 'flow'
  const errors = []
  const warnings = []
  const needsCheck = []
  if (lesson === null || typeof lesson !== 'object' || Array.isArray(lesson)) {
    return { errors: ['lesson 必须是一个对象'], warnings, needsCheck }
  }
  if (str(lesson.title, 200).length === 0) errors.push('缺少 lesson.title（本节标题）')
  if (lesson.background !== undefined && lesson.background !== null && String(lesson.background).trim() !== '') {
    if (mediaSrc(lesson.background) === '') errors.push('lesson.background 必须是 media:<id>（teach_background 返回的 src）或 http(s) 图片直链')
  }
  if (lesson.figure !== undefined && lesson.figure !== null) {
    if (typeof lesson.figure !== 'object' || Array.isArray(lesson.figure)) {
      errors.push('lesson.figure 必须是 {svg, caption?} 对象')
    } else {
      const svg = sanitizeSvg(lesson.figure.svg)
      if (svg === '') errors.push('lesson.figure.svg 必须是以 <svg ...> 开头的 SVG 代码')
      else if (!/viewBox\s*=/i.test(svg)) warnings.push('lesson.figure.svg 建议写 viewBox，避免图被裁剪')
      if (svg.length > 60000) warnings.push('lesson.figure.svg 过大，建议精简到 60KB 内')
    }
  }
  if (!Array.isArray(lesson.pages) || lesson.pages.length === 0) {
    errors.push('lesson.pages 必须是非空数组（pages 要传**数组**，不要传 JSON 字符串）')
    return { errors, warnings, needsCheck }
  }
  if (lesson.pages.length > 24) errors.push('lesson.pages 最多 24 页，请拆分课时')
  if (flowBoard && lesson.pages.length !== 1) {
    errors.push('讲题无边黑板（board:"flow"）只有 1 页：把全部内容都放进 pages[0].blocks，需要分列就插 {"type":"break"}')
  }
  lesson.pages.forEach((page, index) => {
    const p = index + 1
    if (page === null || typeof page !== 'object') {
      errors.push(`第 ${p} 页必须是对象`)
      return
    }
    if (requireScript && str(page.script, 4000).length === 0) errors.push(`第 ${p} 页缺少 script（这一页要讲的台词）`)
    if (requireScript && str(page.script, 4000).length > 900) warnings.push(`第 ${p} 页 script 过长（>900字），建议拆页`)
    if (page.checkin !== undefined) {
      if (typeof page.checkin !== 'string') errors.push(`第 ${p} 页 checkin 必须是字符串（例如 "这里听懂了吗？"）`)
      else if (page.checkin.length > 200) warnings.push(`第 ${p} 页 checkin 太长（>200字），建议缩短成一句话`)
    }
    const blocks = Array.isArray(page.blocks) ? page.blocks : []
    if (blocks.length === 0) errors.push(`第 ${p} 页 blocks 不能为空`)
    if (!flowBoard && blocks.length > 12) warnings.push(`第 ${p} 页有 ${blocks.length} 个 block，可能排不下，建议 ≤7`)
    let chars = 0
    let hasCheck = false
    const checkBlock = (block, label) => {
      if (block === null || typeof block !== 'object') {
        errors.push(`${label} 必须是对象`)
        return
      }
      if (!BLOCK_TYPES.includes(block.type)) {
        errors.push(`${label} 的 type "${String(block.type)}" 不受支持，可用：${BLOCK_TYPES.join(' / ')}`)
        return
      }
      if (block.type === 'break' && lesson.board !== 'flow') {
        warnings.push(`${label}（break）只对讲题无边黑板（board:"flow"）有效，分页板书里会被忽略`)
      }
      if (block.at !== undefined && block.at !== null) {
        const atValue = Number(block.at)
        if (!Number.isFinite(atValue) || atValue < 0 || atValue > 1) {
          errors.push(`${label} 的 at 必须是 0–1 的数字（这句台词之前已念字数 ÷ 整页 script 字数），当前是 ${String(block.at)}`)
        }
      }
      if (block.x !== undefined || block.y !== undefined) {
        const bx = Number(block.x); const by = Number(block.y)
        if (!Number.isFinite(bx) || !Number.isFinite(by)) errors.push(`${label} 给了 x / y 就必须两个都是数字（像素，设计坐标：新课页 1440×900，讲题板块宽 1280）`)
        else if (flowBoard && (bx < 0 || bx > 1280)) warnings.push(`${label} 的 x=${bx} 超出讲题板块宽度 1280`)
        else if (!flowBoard && (bx < 0 || bx > 1440 || by < 0 || by > 900)) warnings.push(`${label} 的 x/y=(${bx}, ${by}) 超出页面 1440×900`)
      }
      if (block.type === 'heading' || block.type === 'text' || block.type === 'note') {
        const text = str(block.text, 5000)
        if (text.length === 0) errors.push(`${label}（${block.type}）缺少 text`)
        chars += text.length
      }
      if (block.type === 'list') {
        if (!Array.isArray(block.items) || block.items.length === 0) errors.push(`${label}（list）缺少 items 数组`)
        else chars += block.items.map(item => str(item, 1000).length).join('').length
      }
      if (block.type === 'formula') {
        hasCheck = true
        if (str(block.latex, 2000).length === 0) {
          errors.push(`${label}（formula）缺少 latex`)
        } else {
          try {
            katex.renderToString(String(block.latex), { displayMode: true, throwOnError: true, output: 'html', strict: 'ignore' })
          } catch (error) {
            errors.push(`${label}（formula）LaTeX 无法渲染：${String(error?.message ?? error).split('\n')[0]}`)
          }
        }
      }
      if (block.type === 'svg') {
        hasCheck = true
        const svg = sanitizeSvg(block.svg)
        if (svg === '') errors.push(`${label}（svg）必须是以 <svg ...> 开头的 SVG 代码`)
        else {
          if (!/viewBox\s*=/i.test(svg)) warnings.push(`${label}（svg）建议写 viewBox，避免图表被裁剪`)
          if (svg.length > 60000) warnings.push(`${label}（svg）过大，建议精简到 60KB 内`)
        }
      }
      if (block.type === 'image') {
        hasCheck = true
        const raw = str(block.src, 2000).trim()
        if (raw === '') errors.push(`${label}（image）缺少 src（用 teach_save_media 返回的 media:<id>，或 https 图片直链）`)
        else if (mediaSrc(raw) === '') errors.push(`${label}（image）的 src 必须是 media:<id> 或 http(s) 直链`)
        else if (/^https?:/i.test(raw)) warnings.push(`${label}（image）用的是外链，可能加载不出来或被防盗链挡住，建议先用 teach_save_media 存到本地（media:<id>）`)
        if (str(block.caption, 200) === '') warnings.push(`${label}（image）建议写 caption 说明这张图是什么`)
      }
      if (block.type === 'video') {
        hasCheck = true
        const raw = str(block.src, 2000).trim()
        if (raw === '') errors.push(`${label}（video）缺少 src（用 teach_save_media 返回的 media:<id>，或 mp4/webm 直链）`)
        else if (mediaSrc(raw) === '') errors.push(`${label}（video）的 src 必须是 media:<id> 或 http(s) 直链`)
        else if (/^https?:/i.test(raw) && !/\.(mp4|webm)(\?|$)/i.test(raw)) warnings.push(`${label}（video）建议用 .mp4/.webm 直链，否则课堂里可能播放不了`)
        if (str(block.caption, 200) === '') warnings.push(`${label}（video）建议写 caption 说明这段视频是什么`)
      }
      if (block.type === 'audio') {
        const raw = str(block.src, 2000).trim()
        if (raw === '') errors.push(`${label}（audio）缺少 src（用 teach_tts 返回的 media:<id>）`)
        else if (mediaSrc(raw) === '') errors.push(`${label}（audio）的 src 必须是 media:<id>`)
        else if (!/^media:/.test(raw)) warnings.push(`${label}（audio）建议用 teach_tts 生成的 media:<id>`)
        if (str(block.caption, 200) === '') warnings.push(`${label}（audio）建议写 caption 说明这段音频是什么`)
      }
      if (block.type === 'steps') {
        const items = Array.isArray(block.items) ? block.items : []
        if (items.length === 0) errors.push(`${label}（steps）缺少 items 数组`)
        const cur = Number(block.current)
        if (!Number.isInteger(cur) || cur < 1 || cur > items.length) {
          errors.push(`${label}（steps）的 current 必须是 1–${Math.max(1, items.length)} 的整数（这一页正在讲第几步）`)
        }
        items.forEach((item, index) => {
          if (item === null || typeof item !== 'object') { errors.push(`${label}（steps）第 ${index + 1} 步必须是对象`); return }
          if (str(item.label, 300) === '' && str(item.text, 1000) === '') errors.push(`${label}（steps）第 ${index + 1} 步缺少 label/text`)
          const within = Number.isInteger(cur) && index + 1 <= cur
          if (within) {
            if (str(item.detail, 4000) === '' && str(item.text, 1000) === '') errors.push(`${label}（steps）当前步（第 ${index + 1} 步）请在 detail 里写完整过程`)
            else if (str(item.detail, 4000) === '' && index + 1 < cur) warnings.push(`${label}（steps）第 ${index + 1} 步（current 之前）也请写 detail：一页要把 1..current 的完整过程都展开`)
          }
          chars += str(item.label, 300).length + str(item.text, 1000).length + (within ? str(item.detail, 4000).length : 0)
        })
      }
      if (block.type === 'quiz') {
        hasCheck = true
        const kind = block.kind === 'multi' ? 'multi' : block.kind === 'fill' ? 'fill' : 'single'
        if (block.kind !== undefined && !['single', 'multi', 'fill'].includes(block.kind)) {
          errors.push(`${label}（quiz）的 kind 只能是 single / multi / fill`)
        }
        const stem = str(block.stem, 800)
        if (stem === '') errors.push(`${label}（quiz）缺少 stem（题干）`)
        const options = Array.isArray(block.options) ? block.options : []
        if ((kind === 'single' || kind === 'multi') && options.length < 2) {
          errors.push(`${label}（quiz）${kind} 题需要至少 2 个 options`)
        }
        if (block.answer === undefined || block.answer === null || block.answer === '') {
          warnings.push(`${label}（quiz）建议写 answer（正确选项下标或填空文本），否则不能即时判定对错`)
        } else if (kind === 'single') {
          const idx = Number(block.answer)
          if (typeof block.answer === 'string' && /^[A-Za-z]$/.test(block.answer.trim())) { /* letter ok */ }
          else if (!Number.isInteger(idx) || idx < 0 || idx >= options.length) {
            errors.push(`${label}（quiz）single 的 answer 必须是正确选项下标（0–${Math.max(0, options.length - 1)}）或字母 A/B/…`)
          }
        } else if (kind === 'multi') {
          if (!Array.isArray(block.answer) || block.answer.length === 0) errors.push(`${label}（quiz）multi 的 answer 必须是下标数组`)
        }
        chars += stem.length + JSON.stringify(options).length
      }
      if (block.type === 'game') {
        hasCheck = true
        if (str(block.title, 200) === '') warnings.push(`${label}（game）建议写 title（会显示为「🎮 互动游戏：标题」）`)
        const html = typeof block.html === 'string' ? block.html : ''
        if (html.trim().length < 40) errors.push(`${label}（game）缺少 html（你自己写的完整交互页面：HTML + CSS + JS）`)
        else if (html.length > 60000) errors.push(`${label}（game）html 太长（${html.length} 字符 > 60000），请精简`)
        if (html && /<script[^>]+src=/i.test(html)) warnings.push(`${label}（game）不要引用外部脚本（课堂离线，加载不到）`)
        if (html && /<img[^>]+src=["']https?:/i.test(html)) warnings.push(`${label}（game）不要引用外部图片（课堂离线，加载不到）`)
      }
      if (block.type === 'geo') {
        hasCheck = true
        const ptKeys = block.points && typeof block.points === 'object' ? Object.keys(block.points) : []
        const derived = Array.isArray(block.derived) ? block.derived : []
        const drawKeys = block.draw && typeof block.draw === 'object' ? Object.keys(block.draw).filter(k => (Array.isArray(block.draw[k]) && block.draw[k].length > 0)) : []
        if (ptKeys.length === 0 && derived.length === 0) errors.push(`${label}（geo）缺少 points / derived（没有可画的点）`)
        if (drawKeys.length === 0) warnings.push(`${label}（geo）draw 里没有任何图元（seg/poly/circle…），画不出图形`)
        for (const def of derived) {
          if (!def || typeof def !== 'object' || typeof def.name !== 'string' || def.name === '') {
            errors.push(`${label}（geo）derived 的每一项都要有 name 和 op`)
          }
        }
        try {
          const svg = geoToSvg(block, geoSlider(block).value)
          if (svg.length > 42000) warnings.push(`${label}（geo）图形元素较多（${svg.length} 字符），建议精简`)
        } catch (error) {
          errors.push(`${label}（geo）渲染失败：${String(error?.message ?? error)}`)
        }
      }
      if (block.type === 'table') {
        if (!Array.isArray(block.rows) || block.rows.length === 0) errors.push(`${label}（table）缺少 rows`)
        else chars += JSON.stringify(block.rows).length
      }
      if (block.type === 'section') {
        if (lesson.board !== 'flow') errors.push(`${label}（section）「板块」只用于讲题无边黑板（board:"flow"）`)
        if (str(block.title, 400) === '') errors.push(`${label}（section）缺少 title（板块标题 = 解题思路/路径）`)
        const inner = Array.isArray(block.blocks) ? block.blocks : []
        if (inner.length === 0) errors.push(`${label}（section）的 blocks 不能为空（板块内容 = 完整解题过程）`)
        if (inner.some(child => child && child.type === 'section')) errors.push(`${label}（section）不能再嵌套 section`)
        else inner.forEach((child, ci) => checkBlock(child, `${label} 的板块内第 ${ci + 1} 个 block`))
        chars += str(block.title, 400).length
      }
    }
    blocks.forEach((block, bi) => checkBlock(block, `第 ${p} 页第 ${bi + 1} 个 block`))
    if (flowBoard) {
      const secs = blocks.filter(b => b && b.type === 'section')
      const loose = blocks.filter(b => b && b.type !== 'section' && b.type !== 'break')
      if (loose.length > 0) errors.push(`讲题无边黑板（board:"flow"）的 pages[0].blocks 顶层**只能放 section 板块**（现在有 ${loose.length} 个零散 block：${[...new Set(loose.map(b => b.type))].join('、')}）——把题干全文、思路、每一步都装进 {"type":"section","title":"…","blocks":[…]} 里`)
      if (secs.length > 0 && secs.length < 3) errors.push(`讲题无边黑板至少 3 个 section 板块（① 原题 pin:true → ② 思路 → ③ 第(1)问 …）；现在只有 ${secs.length} 个——不能只写几条结论，要有完整过程`)
      if (!blocks.some(b => b && (b.type === 'svg' || b.type === 'geo' || (Array.isArray(b.blocks) && b.blocks.some(x => x && (x.type === 'svg' || x.type === 'geo')))))) {
        warnings.push('讲题板书里没有任何 svg/geo 图：题目带图、或涉及电路 / 几何 / 受力时，必须把图画出来（svg / geo 块），不能只有文字（也不要只贴原图 image）')
      }
      if (secs.length > 0 && secs[0].pin !== true) errors.push(`第 1 个板块必须是「原题」并加 "pin":true：{"type":"section","title":"原题（题干+图）","pin":true,"blocks":[题干全文, 原题图, …]}；其他板块排它后面`)
    }
    if (!flowBoard && chars > 430) warnings.push(`第 ${p} 页文字较多（约 ${chars} 字），可能排不下，建议精简或拆页`)
    if (hasCheck) needsCheck.push(index)
  })
  return { errors, warnings, needsCheck }
}

/** Overlay shown in the screenshot when a page overflows the board (read by the teacher model). */
const OVERFLOW_SCRIPT = `<script>
(function(){
  function check(){
    try{
      var page=document.querySelector('.tp-page'); var body=document.querySelector('.tp-body');
      if(!page||!body) return;
      var over = body.scrollHeight > body.clientHeight + 2;
      if(over){ var w=document.createElement('div');
        w.style.cssText='position:absolute;left:0;right:0;bottom:0;background:rgba(200,44,44,.92);color:#fff;font:16px system-ui,sans-serif;padding:6px 14px;z-index:99;text-align:center';
        w.textContent='\\u26a0 内容超出黑板可显示区域（请精简文字或拆成两页）'; page.appendChild(w); }
      var bounds=page.getBoundingClientRect();
      var blocks=page.querySelectorAll('.tb-block');
      for(var i=0;i<blocks.length;i++){ var r=blocks[i].getBoundingClientRect(); if(r.right > bounds.right + 2 || r.bottom > bounds.bottom + 2){ blocks[i].style.outline='3px solid #ff6b5a'; } }
    }catch(e){}
  }
  if(document.readyState === 'complete') check(); else window.addEventListener('load', check);
})();
</script>`

/** Screenshot document (loaded by headless Chrome). */
export function buildScreenshotDocument(pageHtml, origin, options = {}) {
  if (options.flow) {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">`
      + `<link rel="stylesheet" href="${origin}/x-ai-teach/assets/katex/katex.min.css">`
      + `<style>${PAGE_CSS}${FLOW_SCREEN_CSS}</style></head>`
      + `<body>${pageHtml}${FLOW_MEASURE_SCRIPT}</body></html>`
  }
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">`
    + `<link rel="stylesheet" href="${origin}/x-ai-teach/assets/katex/katex.min.css">`
    + `<style>${PAGE_CSS}${SCREEN_DOC_CSS}</style></head>`
    + `<body>${pageHtml}${OVERFLOW_SCRIPT}</body></html>`
}

/** Styles for the 「讲题无边黑板」 screenshot document: 宽高都随内容（列折到右边）。 */
export const FLOW_SCREEN_CSS = `
html,body{margin:0;padding:0;background:#16301f;overflow:visible}
.tp-page.tp-flow{font-size:29px}
.tb-block{opacity:1 !important;clip-path:none !important;transition:none !important}
.tp-flow .tb-section>.tb-section-body{display:block !important}
.tb-video video{display:none !important}
.tb-video-fallback{display:block !important}
`

/** 把整块无边黑板量出来（写进 document.title），host 用 Chrome --dump-dom 读它来定截图尺寸。 */
const FLOW_MEASURE_SCRIPT = `<script>
(function(){
  function report(){
    try{
      var d = document.documentElement;
      document.title = 'FLOWMEASURE:' + Math.ceil(d.scrollWidth) + 'x' + Math.ceil(d.scrollHeight);
    }catch(e){}
  }
  if (document.readyState === 'complete') setTimeout(report, 60);
  else window.addEventListener('load', function(){ setTimeout(report, 60); });
})();
</script>`

/** 讲题无边黑板导 PDF：每一列印一页 A4 横向。 */
function flowPrintPages(lesson) {
  const page = (Array.isArray(lesson?.pages) ? lesson.pages : [])[0]
  if (!page) return ''
  const blocks = Array.isArray(page.blocks) ? page.blocks : []
  // 板块模式（竖排一列）：按高度把板块分成几页（默认一列太长的会裁掉）
  let columns
  if (blocks.some(b => b && b.type === 'section')) {
    columns = []
    let cur = []
    let h = 0
    for (const b of blocks) {
      const bh = flowBlockHeight(b)
      if (cur.length > 0 && h + bh > 2400) { columns.push(cur); cur = []; h = 0 }
      cur.push(b)
      h += bh + 40
    }
    if (cur.length > 0) columns.push(cur)
  } else {
    columns = flowColumnBlocks(page)
  }
  const bgSrc = mediaSrc(lesson?.background)
  const bgHtml = bgSrc ? `<img class="tp-bgimg" src="${escapeHtml(bgSrc)}" alt="" aria-hidden="true">` : ''
  const bgClass = bgSrc ? ' has-bg' : ''
  return columns.map(col => `<section class="tp-print-page"><div class="tp-print-scale tp-flow-scale">`
    + `<div class="tp-page tp-flow${bgClass}">${bgHtml}<div class="tp-body tp-flow-body"><div class="tp-col">${col.map(blockHtml).join('')}</div></div></div>`
    + `</div></section>`).join('')
}

/** Printable PDF document (all pages + cover). */
export function buildPrintDocument(lesson, options = {}) {
  const origin = options.origin ?? ''
  const pages = Array.isArray(lesson?.pages) ? lesson.pages : []
  const meta = options.meta ?? {}
  const coverRows = []
  if (meta.examLabel) coverRows.push(`<div class="tp-cover-row">考试：${escapeHtml(meta.examLabel)}${meta.countdown ? `（${escapeHtml(meta.countdown)}）` : ''}</div>`)
  if (meta.goals) coverRows.push(`<div class="tp-cover-row">学习目标：${escapeHtml(meta.goals)}</div>`)
  if (meta.teacherName) coverRows.push(`<div class="tp-cover-row">授课：${escapeHtml(meta.teacherName)}</div>`)
  const cover = `<section class="tp-cover"><h1>${escapeHtml(str(lesson?.title, 200) || 'AI 课堂板书')}</h1>`
    + `<div class="tp-cover-sub">${escapeHtml(str(lesson?.subtitle, 300))}</div>${coverRows.join('')}`
    + `<div class="tp-cover-meta">导出于 ${escapeHtml(meta.exportedAt ?? '')}</div></section>`
  const flow = lesson?.board === 'flow'
  const pagesHtml = flow
    ? flowPrintPages(lesson)
    : pages.map((page, index) => `<section class="tp-print-page"><div class="tp-print-scale">${renderPageHtml(page, index, pages.length, { background: lesson?.background })}</div></section>`).join('')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(str(lesson?.title, 200) || 'AI 课堂板书')}</title>`
    + `<link rel="stylesheet" href="${origin}/x-ai-teach/assets/katex/katex.min.css">`
    + `<style>${PAGE_CSS}${PRINT_CSS}</style></head><body>${cover}${pagesHtml}</body></html>`
}

// ============================================================= Homework (A4 portrait)

/** Shared white-paper styles for one homework sheet (question PDF and answer PDF). */
const HOMEWORK_BASE_CSS = `
.hp-sheet{box-sizing:border-box;background:#fff;color:#1d1d1d;
  font-family:"SimSun","\u5b8b\u4f53","Songti SC","NSimSun",serif;
  display:flex;flex-direction:column;overflow:hidden;position:relative}
.hp-dochead{flex:none;border-bottom:2px solid #1d1d1d;padding-bottom:.5em;margin-bottom:.55em}
.hp-doc-title{font-size:1.4em;font-weight:700;color:#0b4d2c;line-height:1.3}
.hp-doc-sub{font-size:.8em;color:#333;margin-top:.28em;white-space:pre-wrap}
.hp-doc-meta{font-size:.76em;color:#444;margin-top:.32em}
.hp-pagehead{flex:none;display:flex;justify-content:space-between;align-items:baseline;gap:1em;margin-bottom:.32em;
  font-size:.84em;color:#0b4d2c;border-bottom:1px solid #9fb3a4;padding-bottom:.16em}
.hp-pageno{color:#666;font-size:.92em;white-space:nowrap}
.hp-body{flex:1;min-height:0;display:flex;flex-direction:column;gap:.55em;overflow:hidden}
.hp-sheet .tb-block{flex:none;opacity:1 !important;clip-path:none !important;transition:none !important}
.hp-sheet .tb-heading{color:#0b4d2c;font-weight:700}
.hp-sheet .tb-text strong{color:#0b4d2c}
.hp-sheet .tb-formula .katex{color:#111}
.hp-sheet .tb-note{background:#f1f7f2;border-left:.24em solid #2f7a4f;color:#1d1d1d;border-radius:.25em;padding:.4em .7em}
.hp-sheet .tb-table th,.hp-sheet .tb-table td{border:1px solid #a9b8ac}
.hp-sheet .tb-table th{color:#0b4d2c}
.hp-sheet .tb-caption{color:#555;opacity:1}
.hp-sheet .tb-svg svg{max-width:100%;max-height:78mm;height:auto;width:auto;display:block;margin:0 auto}
.hp-sheet .tb-image img{max-width:100%;max-height:72mm;border:1px solid #c8d2ca;border-radius:4px}
.hp-sheet .tb-video video{display:none}
.hp-sheet .tb-video-fallback{display:block;color:#333;border-color:#9fb3a4}
.hp-sheet .tb-list{padding-left:1.3em}
.hp-sheet .tb-step{background:#f5f8f5;border-left-color:#c9d6cc}
.hp-sheet .tb-step.is-current{background:#eef6ef;border-left-color:#2f7a4f}
.hp-sheet .tb-step-label{color:#1d1d1d}
.hp-sheet .tb-step.is-current .tb-step-label{color:#0b4d2c}
.hp-sheet .tb-step-text{color:#333}
.hp-sheet .tb-step-detail{color:#111}
.hp-sheet .tb-step-detail .katex{color:#111}
`

export const HOMEWORK_PRINT_CSS = `
@page{size:A4 portrait;margin:0}
html,body{margin:0;padding:0;background:#fff}
.hp-print-page{width:210mm;height:297mm;overflow:hidden;display:flex;align-items:center;justify-content:center;background:#fff;page-break-after:always}
.hp-print-scale{width:1240px;height:1754px;flex:none;transform:scale(0.6398);transform-origin:center center}
.hp-print-scale .hp-sheet{width:1240px;height:1754px;padding:78px 86px;font-size:24px;line-height:1.62}
${HOMEWORK_BASE_CSS}
`

export const HOMEWORK_SCREEN_CSS = `
html,body{margin:0;padding:0;width:1240px;height:1754px;overflow:hidden;background:#fff}
.hp-sheet{width:1240px;height:1754px;padding:78px 86px;font-size:24px;line-height:1.62}
${HOMEWORK_BASE_CSS}
`

const HOMEWORK_OVERFLOW_SCRIPT = `<script>
(function(){
  function check(){
    try{
      var sheet=document.querySelector('.hp-sheet'); var body=document.querySelector('.hp-body');
      if(!sheet||!body) return;
      var over = body.scrollHeight > body.clientHeight + 2 || sheet.scrollHeight > sheet.clientHeight + 2;
      if(over){ var w=document.createElement('div');
        w.style.cssText='position:absolute;left:0;right:0;bottom:0;background:rgba(200,44,44,.94);color:#fff;font:18px system-ui,sans-serif;padding:8px 14px;z-index:99;text-align:center';
        w.textContent='\\u26a0 内容超出一页 A4（请精简文字或拆成两页）'; sheet.appendChild(w); }
      var bounds=sheet.getBoundingClientRect(); var blocks=sheet.querySelectorAll('.tb-block');
      for(var i=0;i<blocks.length;i++){ var r=blocks[i].getBoundingClientRect(); if(r.right > bounds.right + 2 || r.bottom > bounds.bottom + 2){ blocks[i].style.outline='3px solid #ff6b5a'; } }
    }catch(e){}
  }
  if(document.readyState === 'complete') check(); else window.addEventListener('load', check);
})();
</script>`

function homeworkPages(homework, part) {
  const list = part === 'answer' ? homework?.answerPages : homework?.pages
  return Array.isArray(list) ? list : []
}

function homeworkDocHead(homework, part) {
  const isTask = homework?.kind === 'task'
  const title = str(homework?.title, 200) || (isTask ? '学习任务单' : '课后作业')
  const heading = part === 'answer' ? `答案与解析 · ${title}` : title
  const subBits = []
  if (str(homework?.subtitle, 300)) subBits.push(escapeHtml(str(homework.subtitle, 300)))
  if (str(homework?.instructions, 800)) subBits.push(escapeHtml(str(homework.instructions, 800)))
  const meta = homework?.meta ?? {}
  const metaBits = []
  if (meta.examLabel) metaBits.push(`考试：${escapeHtml(String(meta.examLabel))}`)
  if (meta.courseTitle) metaBits.push(`课程：${escapeHtml(String(meta.courseTitle))}`)
  if (homework?.lessonIndex) metaBits.push(`第 ${Number(homework.lessonIndex) || 1} 课`)
  if (part !== 'answer') metaBits.push('姓名：________　　日期：________')
  return `<div class="hp-dochead"><div class="hp-doc-title">${escapeHtml(heading)}</div>`
    + (subBits.length > 0 ? `<div class="hp-doc-sub">${subBits.join('<br>')}</div>` : '')
    + (metaBits.length > 0 ? `<div class="hp-doc-meta">${metaBits.join(' · ')}</div>` : '')
    + `</div>`
}

/** Render one homework sheet (question PDF or answer PDF) to an HTML fragment. */
export function renderHomeworkSheet(homework, part, pageIndex) {
  const list = homeworkPages(homework, part)
  const page = list[pageIndex] ?? {}
  const blocks = Array.isArray(page.blocks) ? page.blocks : []
  const title = str(page.title, 200)
  const label = homework?.kind === 'task' ? '学习任务单' : (part === 'answer' ? '答案与解析' : '题目')
  return `<div class="hp-sheet" data-part="${part}" data-page="${pageIndex + 1}">`
    + (pageIndex === 0 ? homeworkDocHead(homework, part) : '')
    + `<div class="hp-pagehead"><span>${escapeHtml(title || `${label}（第 ${pageIndex + 1} 页）`)}</span>`
    + `<span class="hp-pageno">${label} · ${pageIndex + 1} / ${list.length}</span></div>`
    + `<div class="hp-body">${blocks.map(b => blockHtml(b, true)).join('')}</div>`
    + `</div>`
}

/** Pages (0-based) of one homework part that contain a formula or chart and need a screenshot check. */
export function homeworkNeedsCheck(homework, part) {
  return homeworkPages(homework, part)
    .map((page, index) => (pageNeedsCheck(page) ? index : -1))
    .filter(index => index >= 0)
}

/** Validate a homework (question pages + answer pages); returns errors and warnings. */
export function validateHomework(homework) {
  const errors = []
  const warnings = []
  if (homework === null || typeof homework !== 'object' || Array.isArray(homework)) {
    return { errors: ['homework 必须是一个对象'], warnings }
  }
  if (str(homework.title, 200).length === 0) errors.push('缺少 title（作业标题）')
  for (const [key, label] of [['pages', '题目页 pages'], ['answerPages', '答案页 answerPages']]) {
    const pages = homework[key]
    if (!Array.isArray(pages) || pages.length === 0) { errors.push(`${label} 必须是非空数组`); continue }
    if (pages.length > 12) errors.push(`${label} 最多 12 页，请精简或减少题量`)
    const check = validateLesson({ title: label, pages }, { requireScript: false })
    errors.push(...check.errors.filter(line => !line.startsWith('缺少 lesson.title')))
    warnings.push(...check.warnings.map(line => `${label}：${line}`))
  }
  return { errors, warnings }
}

/** Screenshot document for one homework sheet (loaded by headless Chrome at 1240×1754). */
export function buildHomeworkScreenshotDocument(homework, part, pageIndex, origin) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">`
    + `<link rel="stylesheet" href="${origin}/x-ai-teach/assets/katex/katex.min.css">`
    + `<style>${HOMEWORK_SCREEN_CSS}</style></head>`
    + `<body>${renderHomeworkSheet(homework, part, pageIndex)}${HOMEWORK_OVERFLOW_SCRIPT}</body></html>`
}

/** Printable A4-portrait PDF document for one homework part (all sheets). */
export function buildHomeworkPrintDocument(homework, part, options = {}) {
  const origin = options.origin ?? ''
  const list = homeworkPages(homework, part)
  const sheets = list.map((_, index) => `<section class="hp-print-page"><div class="hp-print-scale">${renderHomeworkSheet(homework, part, index)}</div></section>`).join('')
  const title = `${str(homework?.title, 200) || '课后作业'}${part === 'answer' ? '（答案与解析）' : ''}`
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>`
    + `<link rel="stylesheet" href="${origin}/x-ai-teach/assets/katex/katex.min.css">`
    + `<style>${HOMEWORK_PRINT_CSS}</style></head><body>${sheets}</body></html>`
}

const NOTES_PRINT_CSS = `
@page{size:A4 portrait;margin:16mm 15mm}
body{margin:0;font-family:"SimSun","宋体","Songti SC",serif;color:#111;background:#fff}
.nt-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;border-bottom:2px solid #222;padding-bottom:6px;margin-bottom:10px}
.nt-title{font-size:22pt;font-weight:700}
.nt-meta{font-size:9.5pt;color:#444}
.nt-sub{font-size:10.5pt;color:#444;margin:0 0 12px}
ol.nt-list{margin:0;padding-left:0;list-style:none}
ol.nt-list li{display:flex;gap:8px;font-size:12.5pt;line-height:1.7;padding:5px 0;border-bottom:1px dotted #bbb}
ol.nt-list li .n{flex:none;width:2em;color:#666}
ol.nt-list li .t{flex:1;min-width:0}
.nt-empty{font-size:12pt;color:#666}
.nt-foot{margin-top:16px;font-size:9pt;color:#666;border-top:1px solid #ccc;padding-top:6px}
.nt-list .katex{font-size:1.02em}
`

/** One-page A4 notes sheet for the 「⬇ 导出笔记」 button. */
export function buildNotesPrintDocument(lesson, notes, meta = {}) {
  const list = (Array.isArray(notes) ? notes : []).filter(note => note && String(note.text ?? '').trim() !== '')
  const title = str(lesson?.title, 200) || '课堂笔记'
  const items = list.map((note, i) => `<li><span class="n">${i + 1}.</span><span class="t">${richInline(note.text, 800)}</span></li>`).join('')
  const body = list.length > 0
    ? `<ol class="nt-list">${items}</ol>`
    : `<div class="nt-empty">（这节课还没有记笔记）</div>`
  const metaLine = [meta.courseLabel, meta.exportedAt].filter(Boolean).map(x => escapeHtml(String(x))).join(' · ')
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)} · 笔记</title>`
    + `<link rel="stylesheet" href="${meta.origin ?? ''}/x-ai-teach/assets/katex/katex.min.css">`
    + `<style>${NOTES_PRINT_CSS}</style></head><body>`
    + `<div class="nt-head"><div class="nt-title">${escapeHtml(title)} · 课堂笔记</div><div class="nt-meta">${metaLine}</div></div>`
    + (str(lesson?.subtitle, 200) ? `<p class="nt-sub">${escapeHtml(str(lesson.subtitle, 200))}</p>` : '')
    + body
    + `<div class="nt-foot">共 ${list.length} 条 · ${escapeHtml(meta.teacherName ?? 'AI 老师')} · AI 讲课</div>`
    + `</body></html>`
}
