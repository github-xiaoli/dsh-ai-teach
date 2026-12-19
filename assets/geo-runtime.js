// assets/geo-runtime.js — 动态几何引擎（纯 JS / ESM，无 DOM 依赖）。
// host（Node）用它把 spec 渲染成静态 SVG（板书 / PDF / 截图自检）；
// 客户端（浏览器）用同一份代码在黑板里渲染可交互版本（进度条 + 拖点）。
// spec 结构见 lib/prompt.js 的「动态几何（geo 块）」一节。

const D2R = Math.PI / 180

const FUNCS = {
  sqrt: v => Math.sqrt(v),
  abs: Math.abs,
  sin: d => Math.sin(d * D2R),
  cos: d => Math.cos(d * D2R),
  tan: d => Math.tan(d * D2R),
  asin: v => Math.asin(v) / D2R,
  acos: v => Math.acos(v) / D2R,
  atan: v => Math.atan(v) / D2R,
  min: Math.min,
  max: Math.max,
  pow: Math.pow,
  round: Math.round,
  floor: Math.floor,
  ceil: Math.ceil,
}

/** 求值一个小表达式（白名单：数字、t、pi、+ - * / ^ ( )、sqrt/sin/cos/…；三角函数的角用「度」）。 */
export function evalExpr(src, scope = {}) {
  if (typeof src === 'number') return src
  const text = String(src ?? '').trim()
  if (text === '') return 0
  const tokens = text.match(/\d+\.?\d*|\.\d+|[A-Za-z_][A-Za-z_0-9]*|[+\-*/^(),]/g) ?? []
  let i = 0
  const peek = () => tokens[i]
  const next = () => tokens[i++]
  function expect(ch) {
    if (next() !== ch) throw new Error(`表达式缺少「${ch}」`)
  }
  function atom() {
    const tok = next()
    if (tok === undefined) throw new Error('表达式不完整')
    if (tok === '(') { const v = add(); expect(')'); return v }
    if (/^[\d.]/.test(tok)) return Number(tok)
    if (/^[A-Za-z_]/.test(tok)) {
      const key = tok.toLowerCase()
      if (key === 'pi') return Math.PI
      if (peek() === '(') {
        next()
        const args = [add()]
        while (peek() === ',') { next(); args.push(add()) }
        expect(')')
        const fn = FUNCS[key]
        if (!fn) throw new Error(`未知函数：${tok}`)
        return fn(...args)
      }
      if (Object.prototype.hasOwnProperty.call(scope, tok)) return Number(scope[tok])
      if (Object.prototype.hasOwnProperty.call(scope, key)) return Number(scope[key])
      throw new Error(`未知变量：${tok}`)
    }
    throw new Error(`无法解析：${tok}`)
  }
  function power() {
    let base = atom()
    while (peek() === '^') { next(); base = Math.pow(base, unary()) }
    return base
  }
  function unary() {
    if (peek() === '-') { next(); return -unary() }
    if (peek() === '+') { next(); return unary() }
    return power()
  }
  function mul() {
    let v = unary()
    while (peek() === '*' || peek() === '/') {
      const op = next()
      const r = unary()
      v = op === '*' ? v * r : v / r
    }
    return v
  }
  function add() {
    let v = mul()
    while (peek() === '+' || peek() === '-') {
      const op = next()
      const r = mul()
      v = op === '+' ? v + r : v - r
    }
    return v
  }
  const out = add()
  if (i < tokens.length) throw new Error(`表达式多余内容：${tokens[i]}`)
  if (!Number.isFinite(out)) throw new Error('表达式结果不是数字')
  return out
}

function num(v, scope) {
  return typeof v === 'number' ? v : evalExpr(v, scope)
}

function P(points, name) {
  const p = points ? points[name] : undefined
  return Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) ? p : null
}

function computeDerived(def, points, scope) {
  const op = String(def?.op ?? '')
  const N = v => num(v, scope)
  const pt = v => (typeof v === 'string' ? P(points, v) : (Array.isArray(v) ? v : null))
  if (op === 'onSeg') {
    const A = pt(def.a); const B = pt(def.b)
    if (!A || !B) return null
    const k = N(def.at ?? 't')
    return [A[0] + (B[0] - A[0]) * k, A[1] + (B[1] - A[1]) * k]
  }
  if (op === 'onCircle') {
    const C = pt(def.center)
    if (!C) return null
    const r = N(def.r)
    const ang = N(def.angle ?? 0) * D2R
    return [C[0] + r * Math.cos(ang), C[1] + r * Math.sin(ang)]
  }
  if (op === 'mid') {
    const of = def.of || []
    const A = pt(of[0]); const B = pt(of[1])
    if (!A || !B) return null
    return [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2]
  }
  if (op === 'foot') {
    const F = pt(def.from)
    const line = def.to || def.line || []
    const A = pt(line[0]); const B = pt(line[1])
    if (!F || !A || !B) return null
    const dx = B[0] - A[0]; const dy = B[1] - A[1]
    const L2 = dx * dx + dy * dy
    if (L2 === 0) return null
    const k = ((F[0] - A[0]) * dx + (F[1] - A[1]) * dy) / L2
    return [A[0] + k * dx, A[1] + k * dy]
  }
  if (op === 'interLL') {
    const la = def.a || []; const lb = def.b || []
    const A = pt(la[0]); const B = pt(la[1]); const C = pt(lb[0]); const D = pt(lb[1])
    if (!A || !B || !C || !D) return null
    const rx = B[0] - A[0]; const ry = B[1] - A[1]
    const sx = D[0] - C[0]; const sy = D[1] - C[1]
    const den = rx * sy - ry * sx
    if (Math.abs(den) < 1e-12) return null
    const qx = C[0] - A[0]; const qy = C[1] - A[1]
    const k = (qx * sy - qy * sx) / den
    return [A[0] + rx * k, A[1] + ry * k]
  }
  if (op === 'interLC') {
    const ln = def.line || []
    const A = pt(ln[0]); const B = pt(ln[1])
    const cc = def.c || def.circle || []
    const O = pt(cc[0])
    if (!A || !B || !O) return null
    const r = N(cc[1])
    const dx = B[0] - A[0]; const dy = B[1] - A[1]
    const fx = A[0] - O[0]; const fy = A[1] - O[1]
    const a = dx * dx + dy * dy
    const b = 2 * (fx * dx + fy * dy)
    const c = fx * fx + fy * fy - r * r
    const disc = b * b - 4 * a * c
    if (a === 0 || disc < 0) return null
    const sq = Math.sqrt(disc)
    const k = (Number(def.pick) === 1 ? (-b + sq) : (-b - sq)) / (2 * a)
    return [A[0] + dx * k, A[1] + dy * k]
  }
  if (op === 'interCC') {
    const c1 = def.c1 || []; const c2 = def.c2 || []
    const O1 = pt(c1[0]); const O2 = pt(c2[0])
    if (!O1 || !O2) return null
    const r1 = N(c1[1]); const r2 = N(c2[1])
    const dx = O2[0] - O1[0]; const dy = O2[1] - O1[1]
    const d = Math.hypot(dx, dy)
    if (d === 0 || d > r1 + r2 || d < Math.abs(r1 - r2)) return null
    const a = (r1 * r1 - r2 * r2 + d * d) / (2 * d)
    const h = Math.sqrt(Math.max(0, r1 * r1 - a * a))
    const mx = O1[0] + (a * dx) / d
    const my = O1[1] + (a * dy) / d
    const ox = (-dy * h) / d
    const oy = (dx * h) / d
    return Number(def.pick) === 1 ? [mx + ox, my + oy] : [mx - ox, my - oy]
  }
  if (op === 'rot') {
    const Q = pt(def.of); const C = pt(def.center)
    if (!Q || !C) return null
    const ang = N(def.angle ?? 0) * D2R
    const dx = Q[0] - C[0]; const dy = Q[1] - C[1]
    return [C[0] + dx * Math.cos(ang) - dy * Math.sin(ang), C[1] + dx * Math.sin(ang) + dy * Math.cos(ang)]
  }
  if (op === 'scale') {
    const Q = pt(def.of); const C = pt(def.center)
    if (!Q || !C) return null
    const k = N(def.k ?? 0.5)
    return [C[0] + (Q[0] - C[0]) * k, C[1] + (Q[1] - C[1]) * k]
  }
  if (op === 'reflect') {
    const Q = pt(def.of)
    const ln = def.line || []
    const A = pt(ln[0]); const B = pt(ln[1])
    if (!Q || !A || !B) return null
    const dx = B[0] - A[0]; const dy = B[1] - A[1]
    const L2 = dx * dx + dy * dy
    if (L2 === 0) return null
    const k = ((Q[0] - A[0]) * dx + (Q[1] - A[1]) * dy) / L2
    const px = A[0] + k * dx; const py = A[1] + k * dy
    return [2 * px - Q[0], 2 * py - Q[1]]
  }
  if (op === 'expr') {
    return [N(def.x ?? 0), N(def.y ?? 0)]
  }
  return null
}

/** 计算所有点（数学坐标）。t = 滑块参数；overrides = 拖动后的自由点坐标（{A:[x,y]}）。 */
export function computeGeo(spec, tRaw = 0, overrides = {}) {
  const t = Number.isFinite(Number(tRaw)) ? Number(tRaw) : 0
  const scope = { t }
  const points = {}
  const base = spec && spec.points && typeof spec.points === 'object' ? spec.points : {}
  for (const [name, raw] of Object.entries(base)) {
    const ov = overrides && Array.isArray(overrides[name]) ? overrides[name] : null
    if (ov) { points[name] = [Number(ov[0]), Number(ov[1])]; continue }
    if (Array.isArray(raw) && raw.length >= 2) {
      try { points[name] = [num(raw[0], scope), num(raw[1], scope)] } catch { points[name] = null }
    } else if (raw !== null && typeof raw === 'object' && Array.isArray(raw.xy)) {
      points[name] = [Number(raw.xy[0]), Number(raw.xy[1])]
    } else {
      points[name] = null
    }
  }
  const derived = Array.isArray(spec?.derived) ? spec.derived : []
  for (const def of derived) {
    if (!def || typeof def.name !== 'string') continue
    try { points[def.name] = computeDerived(def, points, scope) } catch { points[def.name] = null }
  }
  return points
}

/** 滑块（t）参数。 */
export function geoSlider(spec) {
  const s = (spec && spec.slider) || {}
  const min = Number.isFinite(Number(s.min)) ? Number(s.min) : 0
  const max = Number.isFinite(Number(s.max)) ? Number(s.max) : 1
  const step = Number(s.step) > 0 ? Number(s.step) : 0.005
  const value = Number.isFinite(Number(s.value)) ? Number(s.value) : min
  return { min, max, step, value, label: String(s.label ?? 't') }
}

// ----------------------------------------------------------------- svg helpers

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const f2 = n => (Math.round(n * 100) / 100).toString()

function arcPath(cx, cy, r, a1, a2) {
  let sweep = a2 - a1
  while (sweep <= -Math.PI) sweep += 2 * Math.PI
  while (sweep > Math.PI) sweep -= 2 * Math.PI
  const x1 = cx + r * Math.cos(a1)
  const y1 = cy + r * Math.sin(a1)
  const x2 = cx + r * Math.cos(a1 + sweep)
  const y2 = cy + r * Math.sin(a1 + sweep)
  const large = Math.abs(sweep) > Math.PI ? 1 : 0
  const sflag = sweep > 0 ? 1 : 0
  return `M ${f2(x1)} ${f2(y1)} A ${f2(r)} ${f2(r)} 0 ${large} ${sflag} ${f2(x2)} ${f2(y2)}`
}

const LINE = '#f3efdd'
const AUX = '#ffd27a'
const BLUE = '#7fd0ff'
const GREEN = '#8be28b'
const PINK = '#ff9b9b'

function styleOf(item, defaults = {}) {
  const o = Array.isArray(item) ? {} : (item || {})
  const color = typeof o.color === 'string' && o.color ? o.color : (defaults.color || LINE)
  return {
    color,
    width: Number(o.width) > 0 ? Number(o.width) : (defaults.width || 2.4),
    dash: o.dash === true || defaults.dash === true,
    fill: typeof o.fill === 'string' ? o.fill : '',
  }
}

function strokeAttr(style) {
  return `stroke="${esc(style.color)}" stroke-width="${f2(style.width)}"${style.dash ? ' stroke-dasharray="7 5"' : ''}`
}

/** 渲染静态 SVG（host 用）。 */
export function geoToSvg(spec, tRaw, overrides, opts = {}) {
  const S = spec && typeof spec === 'object' ? spec : {}
  const W = Number(S.view?.w) > 0 ? Number(S.view.w) : 960
  const H = Number(S.view?.h) > 0 ? Number(S.view.h) : 520
  const t = tRaw === undefined || tRaw === null ? geoSlider(S).value : Number(tRaw)
  const points = computeGeo(S, t, overrides)

  // ---- 视野（数学坐标范围）
  let xmin, xmax, ymin, ymax
  const axes = S.axes && typeof S.axes === 'object' ? S.axes : null
  if (axes && Array.isArray(axes.x) && Array.isArray(axes.y)) {
    xmin = Number(axes.x[0]); xmax = Number(axes.x[1]); ymin = Number(axes.y[0]); ymax = Number(axes.y[1])
  } else {
    const xs = []; const ys = []
    for (const p of Object.values(points)) {
      if (Array.isArray(p) && Number.isFinite(p[0])) { xs.push(p[0]); ys.push(p[1]) }
    }
    const circles = Array.isArray(S.draw?.circle) ? S.draw.circle : []
    for (const c of circles) {
      const cc = Array.isArray(c) ? { center: c[0], through: c[1] } : (c || {})
      const O = P(points, cc.center)
      const r = cc.through ? Math.hypot(...(P(points, cc.through) || [0, 0]).map((v, i) => v - (O ? O[i] : 0))) : Number(cc.r) || 0
      if (O) { xs.push(O[0] - r, O[0] + r); ys.push(O[1] - r, O[1] + r) }
    }
    if (xs.length === 0) { xmin = -5; xmax = 5; ymin = -4; ymax = 4 }
    else {
      xmin = Math.min(...xs); xmax = Math.max(...xs); ymin = Math.min(...ys); ymax = Math.max(...ys)
      const dx = Math.max(1e-6, xmax - xmin); const dy = Math.max(1e-6, ymax - ymin)
      xmin -= dx * 0.12; xmax += dx * 0.12; ymin -= dy * 0.12; ymax += dy * 0.12
    }
  }
  const pad = 34
  const scale = Math.min((W - pad * 2) / (xmax - xmin), (H - pad * 2) / (ymax - ymin))
  const cx = (xmin + xmax) / 2; const cy = (ymin + ymax) / 2
  const TX = x => W / 2 + (x - cx) * scale
  const TY = y => H / 2 - (y - cy) * scale
  const pxOf = name => {
    const p = P(points, name)
    return p ? [TX(p[0]), TY(p[1])] : null
  }
  const pxPts = {}
  for (const name of Object.keys(points)) pxPts[name] = pxOf(name)
  const pxOfAny = ref => (typeof ref === 'string' ? pxOf(ref) : (Array.isArray(ref) ? pxOf(ref) : null))

  const out = []
  out.push(`<svg class="tb-geo-svg" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" role="img">`)
  out.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="none"/>`)

  // ---- 坐标系
  if (axes) {
    const step = Number(axes.step) > 0 ? Number(axes.step) : Math.max(1, Math.round((xmax - xmin) / 10 * 2) / 2)
    const grid = axes.grid !== false
    if (grid) {
      for (let x = Math.ceil(xmin / step) * step; x <= xmax + 1e-9; x += step) {
        out.push(`<line x1="${f2(TX(x))}" y1="${f2(TY(ymax))}" x2="${f2(TX(x))}" y2="${f2(TY(ymin))}" stroke="rgba(255,255,255,.10)" stroke-width="1"/>`)
      }
      for (let y = Math.ceil(ymin / step) * step; y <= ymax + 1e-9; y += step) {
        out.push(`<line x1="${f2(TX(xmin))}" y1="${f2(TY(y))}" x2="${f2(TX(xmax))}" y2="${f2(TY(y))}" stroke="rgba(255,255,255,.10)" stroke-width="1"/>`)
      }
    }
    const y0 = Math.max(ymin, Math.min(ymax, 0))
    const x0 = Math.max(xmin, Math.min(xmax, 0))
    out.push(`<line x1="${f2(TX(xmin))}" y1="${f2(TY(y0))}" x2="${f2(TX(xmax))}" y2="${f2(TY(y0))}" stroke="#c9c2a8" stroke-width="2"/>`)
    out.push(`<line x1="${f2(TX(x0))}" y1="${f2(TY(ymin))}" x2="${f2(TX(x0))}" y2="${f2(TY(ymax))}" stroke="#c9c2a8" stroke-width="2"/>`)
    out.push(`<polygon points="${f2(TX(xmax))},${f2(TY(y0))} ${f2(TX(xmax) - 12)},${f2(TY(y0) - 6)} ${f2(TX(xmax) - 12)},${f2(TY(y0) + 6)}" fill="#c9c2a8"/>`)
    out.push(`<polygon points="${f2(TX(x0))},${f2(TY(ymax))} ${f2(TX(x0) - 6)},${f2(TY(ymax) + 12)} ${f2(TX(x0) + 6)},${f2(TY(ymax) + 12)}" fill="#c9c2a8"/>`)
    out.push(`<text x="${f2(TX(xmax) - 10)}" y="${f2(TY(y0) + 24)}" fill="#e9e3cd" font-size="18" text-anchor="end">${esc(axes.xLabel || 'x')}</text>`)
    out.push(`<text x="${f2(TX(x0) + 12)}" y="${f2(TY(ymax) + 22)}" fill="#e9e3cd" font-size="18">${esc(axes.yLabel || 'y')}</text>`)
    if (axes.labels !== false) {
      for (let x = Math.ceil(xmin / step) * step; x <= xmax + 1e-9; x += step) {
        if (Math.abs(x) < 1e-9) continue
        out.push(`<text x="${f2(TX(x))}" y="${f2(TY(y0) + 22)}" fill="#c9c2a8" font-size="15" text-anchor="middle">${f2(x)}</text>`)
      }
      for (let y = Math.ceil(ymin / step) * step; y <= ymax + 1e-9; y += step) {
        if (Math.abs(y) < 1e-9) continue
        out.push(`<text x="${f2(TX(x0) - 8)}" y="${f2(TY(y) + 5)}" fill="#c9c2a8" font-size="15" text-anchor="end">${f2(y)}</text>`)
      }
      out.push(`<text x="${f2(TX(x0) - 8)}" y="${f2(TY(y0) + 22)}" fill="#c9c2a8" font-size="15" text-anchor="end">O</text>`)
    }
  }

  const draw = S.draw && typeof S.draw === 'object' ? S.draw : {}
  const marks = S.marks && typeof S.marks === 'object' ? S.marks : {}

  // ---- 轨迹（对 t 采样）
  for (const ref of (Array.isArray(draw.traces) ? draw.traces : [])) {
    const name = typeof ref === 'string' ? ref : ref?.of
    if (!name) continue
    const sl = geoSlider(S)
    const samples = 60
    const pts = []
    for (let k = 0; k <= samples; k += 1) {
      const tt = sl.min + ((sl.max - sl.min) * k) / samples
      const pp = computeGeo(S, tt, overrides)[name]
      if (Array.isArray(pp) && Number.isFinite(pp[0])) pts.push(`${f2(TX(pp[0]))},${f2(TY(pp[1]))}`)
    }
    if (pts.length > 1) {
      out.push(`<polyline points="${pts.join(' ')}" fill="none" stroke="${AUX}" stroke-width="2" stroke-dasharray="5 5" opacity=".85"/>`)
    }
  }

  // ---- 函数曲线
  for (const item of (Array.isArray(draw.plot) ? draw.plot : [])) {
    if (!item || typeof item.expr !== 'string') continue
    const from = Number.isFinite(Number(item.from)) ? Number(item.from) : xmin
    const to = Number.isFinite(Number(item.to)) ? Number(item.to) : xmax
    const st = styleOf(item, { color: BLUE })
    const pts = []
    for (let k = 0; k <= 160; k += 1) {
      const x = from + ((to - from) * k) / 160
      try {
        const y = evalExpr(item.expr, { x, t })
        if (Number.isFinite(y) && y > ymin - (ymax - ymin) && y < ymax + (ymax - ymin)) pts.push(`${f2(TX(x))},${f2(TY(y))}`)
      } catch { /* skip */ }
    }
    if (pts.length > 1) out.push(`<polyline points="${pts.join(' ')}" fill="none" ${strokeAttr(st)}/>`)
  }

  // ---- 多边形
  for (const item of (Array.isArray(draw.poly) ? draw.poly : [])) {
    const refs = Array.isArray(item) ? item : (item?.of || item?.points || [])
    const st = styleOf(item, { color: BLUE })
    const pts = refs.map(r => pxOf(r)).filter(Boolean)
    if (pts.length < 2) continue
    const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'} ${f2(p[0])} ${f2(p[1])}`).join(' ') + ' Z'
    out.push(`<path d="${d}" fill="${st.fill || 'rgba(127,208,255,.16)'}" ${strokeAttr(st)}/>`)
  }

  // ---- 圆 / 圆弧
  for (const item of (Array.isArray(draw.circle) ? draw.circle : [])) {
    const o = Array.isArray(item) ? { center: item[0], through: item[1] } : (item || {})
    const O = pxOf(o.center)
    if (!O) continue
    let rpx = 0
    if (o.through) { const T = pxOf(o.through); if (!T) continue; rpx = Math.hypot(T[0] - O[0], T[1] - O[1]) }
    else rpx = Number(o.r) * scale
    if (!(rpx > 0)) continue
    const st = styleOf(o, { color: LINE })
    out.push(`<circle cx="${f2(O[0])}" cy="${f2(O[1])}" r="${f2(rpx)}" fill="${st.fill || 'none'}" ${strokeAttr(st)}/>`)
  }
  for (const item of (Array.isArray(draw.arc) ? draw.arc : [])) {
    if (!item) continue
    const O = pxOf(item.center)
    if (!O) continue
    const rpx = Number(item.r) * scale
    const from = Number(item.from ?? 0) * D2R
    const to = Number(item.to ?? 180) * D2R
    const st = styleOf(item, { color: LINE })
    out.push(`<path d="${arcPath(O[0], O[1], rpx, -from, -to)}" fill="none" ${strokeAttr(st)}/>`)
  }

  // ---- 直线 / 射线 / 线段
  const lineLike = (refs, kind) => {
    const refsArr = Array.isArray(refs) ? refs : []
    const A = pxOf(refsArr[0]); const B = pxOf(refsArr[1])
    if (!A || !B) return null
    const dx = B[0] - A[0]; const dy = B[1] - A[1]
    const L = Math.hypot(dx, dy) || 1
    const ux = dx / L; const uy = dy / L
    const far = 4000
    if (kind === 'seg') return [A, B]
    if (kind === 'ray') return [A, [A[0] + ux * far, A[1] + uy * far]]
    return [[A[0] - ux * far, A[1] - uy * far], [A[0] + ux * far, A[1] + uy * far]]
  }
  for (const kind of ['line', 'ray', 'seg']) {
    for (const item of (Array.isArray(draw[kind]) ? draw[kind] : [])) {
      const refs = Array.isArray(item) ? item : [item?.a ?? item?.from, item?.b ?? item?.to]
      const pair = lineLike(refs, kind)
      if (!pair) continue
      const st = styleOf(item, { color: LINE })
      out.push(`<line x1="${f2(pair[0][0])}" y1="${f2(pair[0][1])}" x2="${f2(pair[1][0])}" y2="${f2(pair[1][1])}" ${strokeAttr(st)}/>`)
    }
  }

  // ---- 关系标注（引擎自动摆放）
  const MARK = '#ffd27a'
  // 等长 tick
  ;(Array.isArray(marks.equalSides) ? marks.equalSides : []).forEach((group, gi) => {
    const n = Math.min(3, gi + 1)
    for (const pair of (Array.isArray(group) ? group : [])) {
      const A = pxOf(pair[0]); const B = pxOf(pair[1])
      if (!A || !B) continue
      const dx = B[0] - A[0]; const dy = B[1] - A[1]
      const L = Math.hypot(dx, dy) || 1
      const ux = dx / L; const uy = dy / L
      const nx = -uy; const ny = ux
      const mx = (A[0] + B[0]) / 2; const my = (A[1] + B[1]) / 2
      for (let k = 0; k < n; k += 1) {
        const off = (k - (n - 1) / 2) * 8
        const px = mx + ux * off; const py = my + uy * off
        out.push(`<line x1="${f2(px - nx * 6)}" y1="${f2(py - ny * 6)}" x2="${f2(px + nx * 6)}" y2="${f2(py + ny * 6)}" stroke="${MARK}" stroke-width="2.4"/>`)
      }
    }
  })
  // 等角弧线
  ;(Array.isArray(marks.equalAngles) ? marks.equalAngles : []).forEach((group, gi) => {
    const n = Math.min(3, gi + 1)
    for (const triple of (Array.isArray(group) ? group : [])) {
      const A = pxOf(triple[0]); const B = pxOf(triple[1]); const C = pxOf(triple[2])
      if (!A || !B || !C) continue
      const a1 = Math.atan2(A[1] - B[1], A[0] - B[0])
      const a2 = Math.atan2(C[1] - B[1], C[0] - B[0])
      for (let k = 0; k < n; k += 1) {
        out.push(`<path d="${arcPath(B[0], B[1], 24 + k * 8, a1, a2)}" fill="none" stroke="${MARK}" stroke-width="2.2"/>`)
      }
    }
  })
  // 直角
  for (const triple of (Array.isArray(marks.right) ? marks.right : [])) {
    const A = pxOf(triple[0]); const B = pxOf(triple[1]); const C = pxOf(triple[2])
    if (!A || !B || !C) continue
    const u1 = norm(A, B); const u2 = norm(C, B)
    const s = 13
    const p1 = [B[0] + u1[0] * s, B[1] + u1[1] * s]
    const p2 = [p1[0] + u2[0] * s, p1[1] + u2[1] * s]
    const p3 = [B[0] + u2[0] * s, B[1] + u2[1] * s]
    out.push(`<path d="M ${f2(p1[0])} ${f2(p1[1])} L ${f2(p2[0])} ${f2(p2[1])} L ${f2(p3[0])} ${f2(p3[1])}" fill="none" stroke="${MARK}" stroke-width="2.2"/>`)
  }
  // 平行箭头
  ;(Array.isArray(marks.parallel) ? marks.parallel : []).forEach((group, gi) => {
    const n = Math.min(3, gi + 1)
    for (const pair of (Array.isArray(group) ? group : [])) {
      const A = pxOf(pair[0]); const B = pxOf(pair[1])
      if (!A || !B) continue
      const dx = B[0] - A[0]; const dy = B[1] - A[1]
      const L = Math.hypot(dx, dy) || 1
      const ux = dx / L; const uy = dy / L
      const nx = -uy; const ny = ux
      const mx = (A[0] + B[0]) / 2; const my = (A[1] + B[1]) / 2
      for (let k = 0; k < n; k += 1) {
        const off = (k - (n - 1) / 2) * 10
        const c0 = [mx + ux * off, my + uy * off]
        const tip = [c0[0] + ux * 8, c0[1] + uy * 8]
        const l = [c0[0] + nx * 6, c0[1] + ny * 6]
        const r = [c0[0] - nx * 6, c0[1] - ny * 6]
        out.push(`<path d="M ${f2(l[0])} ${f2(l[1])} L ${f2(tip[0])} ${f2(tip[1])} L ${f2(r[0])} ${f2(r[1])}" fill="none" stroke="${MARK}" stroke-width="2.2"/>`)
      }
    }
  })
  // 中点
  for (const pair of (Array.isArray(marks.mid) ? marks.mid : [])) {
    const A = pxOf(pair[0]); const B = pxOf(pair[1])
    if (!A || !B) continue
    out.push(`<circle cx="${f2((A[0] + B[0]) / 2)}" cy="${f2((A[1] + B[1]) / 2)}" r="4.5" fill="${MARK}"/>`)
  }
  // 全等 / 相似
  const cong = (Array.isArray(marks.congruent) ? marks.congruent.map(x => ({ ...x, sym: '≌' })) : [])
    .concat(Array.isArray(marks.similar) ? marks.similar.map(x => ({ ...x, sym: '∽' })) : [])
  for (const item of cong) {
    const a = Array.isArray(item.a) ? item.a : []
    const b = Array.isArray(item.b) ? item.b : []
    if (a.length !== 3 || b.length !== 3) continue
    const map = Array.isArray(item.map) && item.map.length === 3 ? item.map : a.map((n, i) => [n, b[i]])
    const aa = map.map(pair => pair[0])
    const bb = map.map(pair => pair[1])
    for (let i = 0; i < 3; i += 1) {
      const s1 = [aa[i], aa[(i + 1) % 3]]
      const s2 = [bb[i], bb[(i + 1) % 3]]
      tickPair(s1, i + 1)
      tickPair(s2, i + 1)
      arcTriple([aa[(i + 2) % 3], aa[i], aa[(i + 1) % 3]], i + 1)
      arcTriple([bb[(i + 2) % 3], bb[i], bb[(i + 1) % 3]], i + 1)
    }
    const c = centroid(pxPts, aa)
    if (c) out.push(`<text x="${f2(c[0])}" y="${f2(c[1] + 26)}" fill="${MARK}" font-size="19" text-anchor="middle">△${esc(a.join(''))} ${item.sym} △${esc(b.join(''))}</text>`)
  }
  function tickPair(pair, n) {
    const A = pxOf(pair[0]); const B = pxOf(pair[1])
    if (!A || !B) return
    const dx = B[0] - A[0]; const dy = B[1] - A[1]
    const L = Math.hypot(dx, dy) || 1
    const ux = dx / L; const uy = dy / L
    const nx = -uy; const ny = ux
    const mx = (A[0] + B[0]) / 2; const my = (A[1] + B[1]) / 2
    for (let k = 0; k < Math.min(3, n); k += 1) {
      const off = (k - (Math.min(3, n) - 1) / 2) * 8
      const px = mx + ux * off; const py = my + uy * off
      out.push(`<line x1="${f2(px - nx * 6)}" y1="${f2(py - ny * 6)}" x2="${f2(px + nx * 6)}" y2="${f2(py + ny * 6)}" stroke="${MARK}" stroke-width="2.4"/>`)
    }
  }
  function arcTriple(triple, n) {
    const A = pxOf(triple[0]); const B = pxOf(triple[1]); const C = pxOf(triple[2])
    if (!A || !B || !C) return
    const a1 = Math.atan2(A[1] - B[1], A[0] - B[0])
    const a2 = Math.atan2(C[1] - B[1], C[0] - B[0])
    for (let k = 0; k < Math.min(3, n); k += 1) {
      out.push(`<path d="${arcPath(B[0], B[1], 26 + k * 8, a1, a2)}" fill="none" stroke="${MARK}" stroke-width="2.2"/>`)
    }
  }
  function centroid(map, names) {
    let sx = 0; let sy = 0; let n = 0
    for (const name of names) { const p = map[name]; if (p) { sx += p[0]; sy += p[1]; n += 1 } }
    return n > 0 ? [sx / n, sy / n] : null
  }
  function norm(A, B) {
    const dx = A[0] - B[0]; const dy = A[1] - B[1]
    const L = Math.hypot(dx, dy) || 1
    return [dx / L, dy / L]
  }
  // 数值标签
  for (const item of (Array.isArray(marks.values) ? marks.values : [])) {
    if (!item) continue
    let anchor = null
    let text = String(item.label ?? '')
    if (Array.isArray(item.angle) && item.angle.length === 3) {
      const A = pxOf(item.angle[0]); const B = pxOf(item.angle[1]); const C = pxOf(item.angle[2])
      if (A && B && C) {
        const a1 = Math.atan2(A[1] - B[1], A[0] - B[0])
        const a2 = Math.atan2(C[1] - B[1], C[0] - B[0])
        const mid = a1 + ((a2 - a1) > Math.PI ? ((a2 - a1) - 2 * Math.PI) : (a2 - a1) < -Math.PI ? ((a2 - a1) + 2 * Math.PI) : (a2 - a1)) / 2
        anchor = [B[0] + Math.cos(mid) * 42, B[1] + Math.sin(mid) * 42]
        if (!text && item.deg === true) {
          let deg = Math.abs((a2 - a1) / D2R) % 360
          if (deg > 180) deg = 360 - deg
          text = `${Math.round(deg * 10) / 10}°`
        }
      }
    } else if (Array.isArray(item.of) && item.of.length === 2) {
      const A = pxOf(item.of[0]); const B = pxOf(item.of[1])
      if (A && B) {
        const dx = B[0] - A[0]; const dy = B[1] - A[1]
        const L = Math.hypot(dx, dy) || 1
        const nx = -dy / L; const ny = dx / L
        anchor = [(A[0] + B[0]) / 2 + nx * 18, (A[1] + B[1]) / 2 + ny * 18 + 6]
        if (!text && item.len === true) text = `${Math.round(L / scale * 100) / 100}`
      }
    } else if (Array.isArray(item.at) && item.at.length === 2) {
      anchor = [TX(Number(item.at[0])), TY(Number(item.at[1]))]
    }
    if (!anchor || !text) continue
    out.push(`<text x="${f2(anchor[0])}" y="${f2(anchor[1])}" fill="${esc(item.color || '#ffe9a8')}" font-size="18" text-anchor="middle" paint-order="stroke" stroke="#0d1711" stroke-width="4">${esc(text)}</text>`)
  }

  // ---- 点 + 标签
  const hide = new Set(Array.isArray(S.hide) ? S.hide : [])
  const baseNames = new Set(Object.keys(S.points || {}))
  const labels = S.labels && typeof S.labels === 'object' ? S.labels : {}
  for (const [name, p] of Object.entries(pxPts)) {
    if (!p || hide.has(name)) continue
    const cfg = labels[name] || {}
    const draggable = baseNames.has(name) && S.drag !== false
    out.push(`<circle cx="${f2(p[0])}" cy="${f2(p[1])}" r="${draggable ? 6.5 : 5}" fill="#fff6dc" stroke="#0d1711" stroke-width="1.5"${draggable ? ` data-geo-pt="${esc(name)}" style="cursor:grab"` : ''}/>`)
    const labelText = cfg.text === undefined ? name : String(cfg.text)
    if (labelText !== '') {
      const dx = Number.isFinite(Number(cfg.dx)) ? Number(cfg.dx) : 9
      const dy = Number.isFinite(Number(cfg.dy)) ? Number(cfg.dy) : -9
      out.push(`<text x="${f2(p[0] + dx)}" y="${f2(p[1] + dy)}" fill="#ffe9a8" font-size="20" font-weight="600">${esc(labelText)}</text>`)
    }
  }

  out.push('</svg>')
  return out.join('')
}

/** 屏幕坐标（viewBox 像素）→ 数学坐标；客户端拖动自由点时用。 */
export function geoToMath(spec, px, py, tRaw, overrides) {
  const S = spec && typeof spec === 'object' ? spec : {}
  const W = Number(S.view?.w) > 0 ? Number(S.view.w) : 960
  const H = Number(S.view?.h) > 0 ? Number(S.view.h) : 520
  const t = tRaw === undefined || tRaw === null ? geoSlider(S).value : Number(tRaw)
  const points = computeGeo(S, t, overrides)
  const axes = S.axes && typeof S.axes === 'object' ? S.axes : null
  let xmin, xmax, ymin, ymax
  if (axes && Array.isArray(axes.x) && Array.isArray(axes.y)) {
    xmin = Number(axes.x[0]); xmax = Number(axes.x[1]); ymin = Number(axes.y[0]); ymax = Number(axes.y[1])
  } else {
    const xs = []; const ys = []
    for (const p of Object.values(points)) {
      if (Array.isArray(p) && Number.isFinite(p[0])) { xs.push(p[0]); ys.push(p[1]) }
    }
    if (xs.length === 0) { xmin = -5; xmax = 5; ymin = -4; ymax = 4 } else {
      xmin = Math.min(...xs); xmax = Math.max(...xs); ymin = Math.min(...ys); ymax = Math.max(...ys)
      const dx = Math.max(1e-6, xmax - xmin); const dy = Math.max(1e-6, ymax - ymin)
      xmin -= dx * 0.12; xmax += dx * 0.12; ymin -= dy * 0.12; ymax += dy * 0.12
    }
  }
  const pad = 34
  const scale = Math.min((W - pad * 2) / (xmax - xmin), (H - pad * 2) / (ymax - ymin))
  const cx = (xmin + xmax) / 2; const cy = (ymin + ymax) / 2
  return [cx + (px - W / 2) / scale, cy - (py - H / 2) / scale]
}

export default { evalExpr, computeGeo, geoSlider, geoToSvg, geoToMath }
