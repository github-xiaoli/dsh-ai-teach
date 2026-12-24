/**
 * AI 讲课 — browser half.
 *
 * - A session-scoped invisible bridge publishes the `aiTeach` session projection to a
 *   page-level store; the full-screen classroom overlay reads it.
 * - /teach log events and teach_* tool calls arrive through the projection, so the
 *   overlay follows the teacher's phase: assess -> plan -> prep -> class.
 * - Class playback: pre-written page scripts are synthesized on demand through the Host's
 *   edge-tts route; the board blocks are revealed in sync with the narration; students can
 *   pause, replay, page, interrupt and ask (typed or via built-in speech recognition).
 * - Settings page: exam name/time, learning goals, both names, voice and speech rate.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-ai-teach',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ROUTE = '/x-ai-teach'
    /** 本版客户端代码的「版本戳」：用来给 <link>/内联样式加 ?v= 强制刷新（插件热重载后页面样式不致变旧） */
    const BUILD_TAG = String(Date.now())
    const PORTRAIT = "'SimSun','宋体','Songti SC','NSimSun',serif"

    // ------------------------------------------------------------- tiny helpers
    async function api(path, body) {
      let response
      try {
        const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(180000) : undefined
        response = await fetch(ROUTE + '/' + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json', 'x-ai-teach': '1' },
          body: JSON.stringify(body ?? {}),
          signal,
        })
      } catch (error) {
        return { ok: false, message: '无法连接本地服务：' + String((error && error.message) || error) }
      }
      const text = await response.text()
      let payload
      try { payload = text.length > 0 ? JSON.parse(text) : {} }
      catch { payload = { ok: false, message: 'HTTP ' + response.status } }
      return payload
    }

    function mediaUrl(raw) {
      const s = String(raw || '').trim()
      const m = /^media:([A-Za-z0-9_-]{4,80})$/.exec(s)
      if (m) return `${ROUTE}/media/${encodeURIComponent(m[1])}`
      return /^https?:\/\//i.test(s) ? s : ''
    }

    function escapeText(value) {
      return String(value ?? '').replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]))
    }

    /** 🖍 黑板「哪里变化哪里冒一个」：新出现的 block 旁闪一个 🖍，1 秒后消失。 */
    function markCrayon(el) {
      if (!el || !el.classList) return
      try {
        el.classList.remove('has-crayon')
        void el.offsetWidth // 重启 CSS 动画
        el.classList.add('has-crayon')
        if (el.__crayonTimer) clearTimeout(el.__crayonTimer)
        el.__crayonTimer = setTimeout(() => { try { el.classList.remove('has-crayon') } catch {} }, 1000)
      } catch {}
    }

    /** 「一个字一个字打上去」：新出现的 block 文字逐字显现（约 22ms/字，总共 ≤4 秒）。 */
    function typewriteBlock(el) {
      if (!el || el.__twTimer || el.__twDone) return
      try {
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null)
        const parts = []
        let total = 0
        while (walker.nextNode()) {
          const node = walker.currentNode
          const text = node.nodeValue || ''
          if (text.trim() === '') continue
          parts.push({ node, text })
          total += text.length
        }
        if (total === 0) return
        const started = Date.now()
        const dur = Math.min(4000, Math.max(500, total * 22))
        for (const p of parts) p.node.nodeValue = ''
        el.__twTimer = setInterval(() => {
          const t = Math.min(1, (Date.now() - started) / dur)
          let left = Math.floor(total * t)
          for (const p of parts) {
            const n = Math.max(0, Math.min(p.text.length, left))
            if (p.node.nodeValue.length !== n) p.node.nodeValue = p.text.slice(0, n)
            left -= p.text.length
          }
          if (t >= 1) {
            clearInterval(el.__twTimer)
            el.__twTimer = null
            el.__twDone = true
          }
        }, 30)
      } catch { /* ignore */ }
    }

    // geo 引擎（同一份文件 host 也用于静态 SVG）——客户端按需加载一次
    let geoRuntimePromise
    function loadGeoRuntime() {
      if (!geoRuntimePromise) {
        geoRuntimePromise = import(ROUTE + '/assets/geo-runtime.js').catch((error) => { geoRuntimePromise = undefined; throw error })
      }
      return geoRuntimePromise
    }

    function fmtTime(value) {
      if (!value) return ''
      const d = new Date(value)
      if (Number.isNaN(d.getTime())) return ''
      return `${d.getMonth() + 1}月${d.getDate()}日 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
    }

    function normId(question, index) {
      return question && typeof question.id === 'string' && question.id ? question.id : `q${index + 1}`
    }

    function letterOf(index) { return String.fromCharCode(65 + index) }

    // ------------------------------------------------------------- page-level store
    function createStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        get: () => value,
        set: (next) => {
          if (next === value) return
          value = next
          for (const listener of Array.from(listeners)) listener()
        },
        subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
      }
    }
    const bridgeStore = createStore({ sessionId: undefined, teach: undefined })
    const settingsStore = createStore(null)
    function useStore(store) {
      const [value, setValue] = React.useState(store.get)
      React.useEffect(() => store.subscribe(() => setValue(store.get())), [store])
      return value
    }

    /**
     * Scale-to-fit 1440×900 board canvas: the sidebar renders exactly the page that was
     * screenshot-checked, scaled down as a whole (no reflow, no overflow).
     */
    function BoardCanvas(props) {
      const outerRef = React.useRef(null)
      const [scale, setScale] = React.useState(0.3)
      React.useEffect(() => {
        const el = outerRef.current
        if (!el) return undefined
        const update = () => {
          const rect = el.getBoundingClientRect()
          if (rect.width > 0 && rect.height > 0) setScale(Math.min(rect.width / 1440, rect.height / 900))
        }
        update()
        let ro
        if (typeof ResizeObserver !== 'undefined') {
          ro = new ResizeObserver(update)
          ro.observe(el)
        }
        window.addEventListener('resize', update)
        return () => {
          if (ro) ro.disconnect()
          window.removeEventListener('resize', update)
        }
      }, [])
      return h('div', { className: 'ai-teach-canvas' + (props.static ? ' ai-teach-static' : ''), ref: outerRef },
        h('div', {
          className: 'ai-teach-scaler', ref: props.innerRef,
          style: { transform: 'scale(' + scale + ')' },
          dangerouslySetInnerHTML: { __html: props.html || '' },
        }))
    }

    /**
     * 讲题「无边黑板」：一块可以拖动 / 滚轮缩放的长黑板（列自动往右折）。
     * 每次内容更新（props.fitKey 变化）→ 按已显示内容的包围盒居中、尽量放大。
     */
    function FlowBoard(props) {
      const outerRef = React.useRef(null)
      const worldRef = React.useRef(null)
      const viewRef = React.useRef({ s: 1, x: 0, y: 0 })
      const dragRef = React.useRef(null)

      const apply = React.useCallback(() => {
        const w = worldRef.current
        if (!w) return
        const v = viewRef.current
        w.style.transform = 'translate(' + v.x + 'px,' + v.y + 'px) scale(' + v.s + ')'
      }, [])

      const fit = React.useCallback(() => {
        const o = outerRef.current
        const w = worldRef.current
        if (!o || !w) return
        const cw = o.clientWidth
        const ch = o.clientHeight
        if (cw <= 0 || ch <= 0) return
        const v = viewRef.current
        const wr = w.getBoundingClientRect()
        let left = Infinity
        let top = Infinity
        let right = -Infinity
        let bottom = -Infinity
        const nodes = w.querySelectorAll('.tb-block.is-shown, .tb-section-head')
        nodes.forEach((node) => {
          const r = node.getBoundingClientRect()
          if (r.width <= 0 || r.height <= 0) return
          const x1 = (r.left - wr.left) / (v.s || 1)
          const y1 = (r.top - wr.top) / (v.s || 1)
          const x2 = (r.right - wr.left) / (v.s || 1)
          const y2 = (r.bottom - wr.top) / (v.s || 1)
          if (x1 < left) left = x1
          if (y1 < top) top = y1
          if (x2 > right) right = x2
          if (y2 > bottom) bottom = y2
        })
        let bx = 0
        let by = 0
        let bw = w.scrollWidth || w.offsetWidth || 1
        let bh = w.scrollHeight || w.offsetHeight || 1
        if (right > left && bottom > top) { bx = left; by = top; bw = right - left; bh = bottom - top }
        const pad = 16
        const s = Math.max(0.05, Math.min(2.4, Math.min((cw - pad * 2) / bw, (ch - pad * 2) / bh)))
        viewRef.current = { s, x: (cw - bw * s) / 2 - bx * s, y: (ch - bh * s) / 2 - by * s }
        apply()
      }, [apply])

      React.useEffect(() => {
        // 注意：React 跑 effect 的顺序是「子先父后」——LivePlayer 会把 is-shown 类打上是在本 effect 之后，
        // 所以这里等一帧（rAF）再量，否则量到的是「还没显示任何 block」→ 退化成整块黑板 → 缩成一条。
        const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16)
        const cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout
        const id = raf(() => { fit() })
        return () => cancel(id)
      }, [props.fitKey, props.html, fit])

      React.useEffect(() => {
        const o = outerRef.current
        if (!o) return undefined
        const onWheel = (event) => {
          event.preventDefault()
          const r = o.getBoundingClientRect()
          const mx = event.clientX - r.left
          const my = event.clientY - r.top
          const v = viewRef.current
          const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12
          const ns = Math.max(0.08, Math.min(3, v.s * factor))
          viewRef.current = { s: ns, x: mx - (mx - v.x) * (ns / v.s), y: my - (my - v.y) * (ns / v.s) }
          apply()
        }
        o.addEventListener('wheel', onWheel, { passive: false })
        let ro
        if (typeof ResizeObserver !== 'undefined') {
          ro = new ResizeObserver(() => fit())
          ro.observe(o)
        }
        return () => {
          o.removeEventListener('wheel', onWheel)
          if (ro) ro.disconnect()
        }
      }, [apply, fit])

      const zoomBy = (factor) => {
        const o = outerRef.current
        if (!o) return
        const mx = o.clientWidth / 2
        const my = o.clientHeight / 2
        const v = viewRef.current
        const ns = Math.max(0.08, Math.min(3, v.s * factor))
        viewRef.current = { s: ns, x: mx - (mx - v.x) * (ns / v.s), y: my - (my - v.y) * (ns / v.s) }
        apply()
      }

      const onPointerDown = (event) => {
        if (event.button !== 0) return
        const t = event.target
        if (t && t.closest && t.closest('input,button,[data-geo-pt],.tb-geo-ctl,.tb-section-head')) return
        dragRef.current = { x: event.clientX, y: event.clientY, vx: viewRef.current.x, vy: viewRef.current.y }
        try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* ignore */ }
      }
      const onPointerMove = (event) => {
        const d = dragRef.current
        if (!d) return
        viewRef.current = { s: viewRef.current.s, x: d.vx + (event.clientX - d.x), y: d.vy + (event.clientY - d.y) }
        apply()
      }
      const endDrag = () => { dragRef.current = null }

      const setWorld = (el) => {
        worldRef.current = el
        if (props.innerRef) props.innerRef.current = el
      }

      return h('div', {
        className: 'ai-teach-flowboard', ref: outerRef,
        onPointerDown, onPointerMove, onPointerUp: endDrag, onPointerCancel: endDrag,
        onDragStart: (e) => { try { e.preventDefault() } catch {} },
      },
        h('div', {
          className: 'ai-teach-flowworld', ref: setWorld,
          dangerouslySetInnerHTML: { __html: props.html || '' },
        }),
        h('div', { className: 'ai-teach-flowbtns' },
          h('button', { className: 'ai-teach-btn', title: '回到全景（自动居中）', onClick: () => fit() }, '⛶ 全景'),
          h('button', { className: 'ai-teach-btn', title: '放大', onClick: () => zoomBy(1.25) }, '＋'),
          h('button', { className: 'ai-teach-btn', title: '缩小', onClick: () => zoomBy(0.8) }, '－')))
    }

    // ------------------------------------------------------------- audio cache (edge-tts)
    /** Spoken/subtitle text: drop markdown decorations so TTS never reads `**` and the subtitle shows clean words. */
    function plainSpeech(value) {
      return String(value || '')
        .replace(/\r/g, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/__([^_]+)__/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/^\s{0,3}#{1,6}\s*/gm, '')
        .replace(/^\s{0,3}(?:[-*+•·]|\d+[.、)])\s+/gm, '')
        .replace(/\*\*/g, '')
        .replace(/(^|\s)[*#]+/g, ' ')
        .replace(/[*#]+(?=[\u3000-\u303f\uff00-\uffef]|$|\s)/g, '')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/^[。，、；：,.;:!?！？\s]+/, '')
        .trim()
    }

    const audioCache = new Map() // key -> Promise<string blobUrl>
    function audioKey(text, voice, rate) { return `${voice}|${rate}|${text}` }
    function getAudioUrl(text, voice, rate) {
      const spoken = plainSpeech(text)
      const key = audioKey(spoken, voice, rate)
      if (audioCache.has(key)) return audioCache.get(key)
      const job = fetch(ROUTE + '/tts', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ai-teach': '1' },
        body: JSON.stringify({ text: spoken, voice, rate }),
      }).then(async (response) => {
        if (!response.ok) throw new Error('tts http ' + response.status)
        const type = response.headers.get('content-type') || ''
        if (!type.startsWith('audio/')) {
          let msg = '语音合成失败'
          try { const data = await response.json(); if (data && data.message) msg = data.message } catch {}
          throw new Error(msg)
        }
        const blob = await response.blob()
        return URL.createObjectURL(blob)
      }).catch((error) => { audioCache.delete(key); throw error })
      audioCache.set(key, job)
      return job
    }

    function estimateDuration(script) {
      const chars = String(script || '').replace(/\s+/g, '').length
      return Math.max(2.5, Math.min(60, chars / 4.2))
    }

    function pageWeights(page) {
      const blocks = Array.isArray(page?.blocks) ? page.blocks : []
      return blocks.map((block) => {
        if (!block) return 8
        if (block.type === 'formula') return Math.max(10, String(block.latex || '').length)
        if (block.type === 'svg') return 18
        if (block.type === 'image') return 16
        if (block.type === 'video') return 20
        if (block.type === 'steps') return 26
        if (block.type === 'quiz') return 14
        if (block.type === 'list') return Array.isArray(block.items) ? block.items.join('').length + 4 : 12
        if (block.type === 'table') return 30
        return Math.max(6, String(block.text || '').length)
      })
    }

    function shownForFraction(weights, fraction) {
      if (fraction >= 1) return weights.length
      const total = weights.reduce((a, b) => a + b, 0) || 1
      let acc = 0
      let shown = 0
      for (const w of weights) {
        acc += w
        if (acc / total <= fraction + 0.02) shown += 1
        else break
      }
      return shown
    }

    /** Per-block reveal thresholds (fraction 0..1 of the page narration); a block may pin itself with `at`. */
    function pageThresholds(page) {
      const blocks = Array.isArray(page?.blocks) ? page.blocks : []
      const weights = pageWeights(page)
      const total = weights.reduce((a, b) => a + b, 0) || 1
      let acc = 0
      let prev = 0
      return blocks.map((block, index) => {
        acc += weights[index] || 1
        let t = acc / total
        const at = Number(block && block.at)
        if (Number.isFinite(at) && at >= 0 && at <= 1) t = at
        t = Math.max(prev, Math.min(1, t))
        prev = t
        return t
      })
    }

    function shownForThresholds(thresholds, fraction) {
      if (fraction >= 1) return thresholds.length
      let shown = 0
      for (const t of thresholds) {
        if (t <= fraction + 0.02) shown += 1
        else break
      }
      return shown
    }

    // ------------------------------------------------------------- WAV encoding for STT
    function encodeWav(float32, sampleRate) {
      const input = float32
      const ratio = sampleRate / 16000
      const length = Math.max(1, Math.floor(input.length / ratio))
      const out = new Int16Array(length)
      for (let i = 0; i < length; i += 1) {
        const sample = input[Math.floor(i * ratio)] || 0
        const s = Math.max(-1, Math.min(1, sample))
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff
      }
      const buffer = new ArrayBuffer(44 + out.length * 2)
      const view = new DataView(buffer)
      const writeStr = (offset, str) => { for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i)) }
      writeStr(0, 'RIFF'); view.setUint32(4, 36 + out.length * 2, true); writeStr(8, 'WAVE')
      writeStr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
      view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true)
      writeStr(36, 'data'); view.setUint32(40, out.length * 2, true)
      new Int16Array(buffer, 44).set(out)
      return new Uint8Array(buffer)
    }

    function bytesToBase64(bytes) {
      let binary = ''
      const chunk = 0x8000
      for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))
      return btoa(binary)
    }

    /** Simple microphone recorder (Float32 capture -> 16kHz PCM16 WAV). */
    function createRecorder() {
      let stream
      let context
      let source
      let processor
      let buffers = []
      let sampleRate = 44100
      let stopped = false
      const release = () => {
        stopped = true
        try { processor && processor.disconnect() } catch {}
        try { source && source.disconnect() } catch {}
        try { stream && stream.getTracks().forEach(t => t.stop()) } catch {}
        try { context && context.close() } catch {}
      }
      return {
        async start() {
          try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } })
            context = new (window.AudioContext || window.webkitAudioContext)()
            sampleRate = context.sampleRate
            source = context.createMediaStreamSource(stream)
            processor = context.createScriptProcessor(4096, 1, 1)
            buffers = []
            processor.onaudioprocess = (event) => {
              if (stopped) return
              buffers.push(new Float32Array(event.inputBuffer.getChannelData(0)))
            }
            source.connect(processor)
            processor.connect(context.destination)
          } catch (error) {
            release()
            throw error
          }
        },
        cancel() {
          release()
        },
        async stop() {
          release()
          let total = 0
          for (const b of buffers) total += b.length
          const merged = new Float32Array(total)
          let offset = 0
          for (const b of buffers) { merged.set(b, offset); offset += b.length }
          if (total === 0) return null
          return encodeWav(merged, sampleRate)
        },
      }
    }

    // ------------------------------------------------------------- bridge (session projection -> store / auto-open)
    let sidebarRightService = null
    let autoOpenedFor = ''
    function openClassroomTab() {
      try {
        const sr = sidebarRightService || null
        if (sr && typeof sr.openTab === 'function') sr.openTab('ai-teach')
      } catch {}
    }

    function TeachBridge(props) {
      const sessionId = props.sessionId
      const teach = typeof props.useProjection === 'function' ? props.useProjection('aiTeach') : undefined
      React.useEffect(() => {
        bridgeStore.set({ sessionId, teach })
      }, [sessionId, teach])
      React.useEffect(() => () => {
        const current = bridgeStore.get()
        if (current.sessionId === sessionId) bridgeStore.set({ sessionId: undefined, teach: undefined })
      }, [sessionId])

      // Auto-open the sidebar classroom tab when a new teaching stage starts on the on-screen session.
      const stage = teach && teach.active
        ? [teach.phase, teach.assessAt, teach.planAt, teach.lessonAt, teach.prepRevision].join('|')
        : ''
      React.useEffect(() => {
        if (stage === '' || stage === autoOpenedFor) return
        autoOpenedFor = stage
        try {
          const sr = sidebarRightService
          if (sr && sr.mounted && sr.mounted.getSnapshot && sr.mounted.getSnapshot() === sessionId) sr.openTab('ai-teach')
        } catch {}
      }, [sessionId, stage])

      const active = !!(teach && teach.active && teach.phase && teach.phase !== 'idle')
      if (!active) return null
      return h('button', {
        type: 'button', className: 'ai-teach-open', onClick: openClassroomTab,
        title: '在右侧栏打开 AI 课堂黑板',
      }, '📚 AI 课堂 · 打开黑板')
    }

    // ============================================================= Classroom views
    function AssessView(props) {
      const { sid, teach } = props
      const assessment = teach.assessment || {}
      const questions = Array.isArray(assessment.questions) ? assessment.questions : []
      const [answers, setAnswers] = React.useState({})
      const [submitted, setSubmitted] = React.useState(false)
      const [submittedBase, setSubmittedBase] = React.useState(0)
      const [skipped, setSkipped] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const at = teach.assessAt

      React.useEffect(() => { setAnswers({}); setSubmitted(false); setError(''); setBusy(false); setSubmittedBase(0); setSkipped(false) }, [at])

      function pick(id, value) { setAnswers(prev => ({ ...prev, [id]: value })) }

      async function skipAssessment() {
        setBusy(true); setError('')
        try {
          const base = (teach.lastAssistant && teach.lastAssistant.n) || 0
          const result = await api('skip-assess', { sessionId: sid })
          if (result.ok) { setSubmitted(true); setSkipped(true); setSubmittedBase(base) }
          else setError(result.message || '跳过失败')
        } catch (e) { setError(String(e.message || e)) }
        finally { setBusy(false) }
      }

      async function submit() {
        setBusy(true); setError('')
        try {
          const payload = {}
          questions.forEach((question, index) => {
            const id = normId(question, index)
            const value = answers[id]
            if (value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) return
            payload[id] = value
          })
          if (Object.keys(payload).length === 0) { setError('先作答再提交'); return }
          const base = (teach.lastAssistant && teach.lastAssistant.n) || 0
          const result = await api('assess-answer', { sessionId: sid, answers: payload })
          if (result.ok) { setSubmitted(true); setSubmittedBase(base) }
          else setError(result.message || '提交失败')
        } catch (e) { setError(String(e.message || e)) }
        finally { setBusy(false) }
      }

      const reply = submitted && teach.lastAssistant && teach.lastAssistant.n > submittedBase ? teach.lastAssistant.text : ''

      return h('div', { className: 'ai-teach-assess' },
        h('div', { className: 'ai-teach-assess-head' },
          h('div', { className: 'ai-teach-assess-kicker' }, '课前小测'),
          h('h2', null, assessment.title || '老师在黑板上出了几道题'),
          assessment.intro ? h('p', { className: 'ai-teach-assess-intro' }, assessment.intro) : null),
        h('div', { className: 'ai-teach-questions' },
          questions.map((question, index) => {
            const id = normId(question, index)
            const type = question.type || 'single'
            const value = answers[id]
            return h('div', { key: id, className: 'ai-teach-q' },
              h('div', { className: 'ai-teach-q-stem' },
                h('span', null, `${index + 1}. `),
                h('span', { dangerouslySetInnerHTML: { __html: question.stemHtml || escapeText(question.stem || '') } }),
                type === 'multi' ? h('span', { className: 'ai-teach-q-tag' }, '多选') : null),
              question.image ? h('img', { className: 'ai-teach-q-image', src: mediaUrl(question.image), alt: '题图' }) : null,
              type === 'fill'
                ? h('input', {
                    className: 'ai-teach-fill', type: 'text', value: value || '', 'aria-label': question.stem || '填空题',
                    placeholder: question.placeholder || '在这里写答案…', disabled: submitted,
                    onChange: (e) => pick(id, e.target.value),
                  })
                : h('div', { className: 'ai-teach-opts' },
                    (Array.isArray(question.options) ? question.options : []).map((option, oi) => {
                      const picked = type === 'multi'
                        ? (Array.isArray(value) ? value.includes(oi) : false)
                        : value === oi
                      return h('button', {
                        key: oi, type: 'button', disabled: submitted,
                        'aria-pressed': picked,
                        className: 'ai-teach-opt' + (picked ? ' is-picked' : ''),
                        onClick: () => {
                          if (type === 'multi') {
                            const set = new Set(Array.isArray(value) ? value : [])
                            if (set.has(oi)) set.delete(oi); else set.add(oi)
                            pick(id, Array.from(set).sort((a, b) => a - b))
                          } else pick(id, oi)
                        },
                      }, h('span', { className: 'ai-teach-opt-letter' }, letterOf(oi)), h('span', { dangerouslySetInnerHTML: { __html: (question.optionsHtml && question.optionsHtml[oi]) || escapeText(option) } }))
                    })))
          })),
        h('div', { className: 'ai-teach-assess-foot' },
          submitted
            ? h(React.Fragment, null,
                h('span', { className: 'ai-teach-hint' }, reply ? '老师已回复，可继续修改答案或等待下一步' : skipped ? '已跳过评估，老师会直接开始…' : '已提交，老师正在看你的答案…'),
                reply ? h('button', { className: 'ai-teach-btn', onClick: () => { setSubmitted(false); setSkipped(false); setSubmittedBase(0) } }, '修改答案') : null)
            : h(React.Fragment, null,
                h('button', { className: 'ai-teach-btn primary', onClick: submit, disabled: busy }, busy ? '提交中…' : '提交答案'),
                h('button', { className: 'ai-teach-btn ghost', onClick: skipAssessment, disabled: busy, title: '不做评估题，让老师直接按主题开讲' }, '跳过评估，直接开讲')),
          error ? h('span', { className: 'ai-teach-err' }, error) : null),
        reply
          ? h('div', { className: 'ai-teach-teacher-line' }, h('span', { className: 'ai-teach-teacher-name' }, (props.aiName || 'AI 老师') + '：'), reply)
          : null)
    }

    function PlanView(props) {
      const { sid, teach, settingsInfo } = props
      const plan = teach.plan || {}
      const lessons = Array.isArray(plan.lessons) ? plan.lessons : []
      const [feedback, setFeedback] = React.useState('')
      const [confirmed, setConfirmed] = React.useState(false)
      const [confirmedBase, setConfirmedBase] = React.useState(0)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const at = teach.planAt
      React.useEffect(() => { setConfirmed(false); setFeedback(''); setError(''); setConfirmedBase(0) }, [at])

      async function confirm() {
        setBusy(true); setError('')
        try {
          const base = (teach.lastAssistant && teach.lastAssistant.n) || 0
          const result = await api('confirm', { sessionId: sid, kind: 'plan' })
          if (result.ok) { setConfirmed(true); setConfirmedBase(base) } else setError(result.message || '提交失败')
        } finally { setBusy(false) }
      }
      async function sendFeedback() {
        if (!feedback.trim()) return
        setBusy(true); setError('')
        try {
          const result = await api('confirm', { sessionId: sid, kind: 'plan-feedback', text: feedback.trim() })
          if (result.ok) setFeedback(''); else setError(result.message || '提交失败')
        } finally { setBusy(false) }
      }
      const reply = confirmed && teach.lastAssistant && teach.lastAssistant.n > confirmedBase ? teach.lastAssistant.text : ''

      return h('div', { className: 'ai-teach-assess ai-teach-plan' },
        h('div', { className: 'ai-teach-assess-head' },
          h('div', { className: 'ai-teach-assess-kicker' }, '教学方案'),
          h('h2', null, plan.title || '教学方案'),
          plan.overview ? h('p', { className: 'ai-teach-assess-intro' }, plan.overview) : null),
        Array.isArray(plan.goals) && plan.goals.length > 0
          ? h('ul', { className: 'ai-teach-plan-goals' }, plan.goals.map((goal, i) => h('li', { key: i }, goal)))
          : null,
        h('ol', { className: 'ai-teach-plan-lessons' },
          lessons.map((lesson, i) => h('li', { key: i },
            h('span', { className: 'ai-teach-plan-ltitle' }, lesson.title || `第 ${i + 1} 课`),
            lesson.focus ? h('span', { className: 'ai-teach-plan-focus' }, '　' + lesson.focus) : null,
            lesson.durationMin ? h('span', { className: 'ai-teach-plan-min' }, `（约 ${lesson.durationMin} 分钟）`) : null))),
        h('div', { className: 'ai-teach-assess-foot' },
          h('button', { className: 'ai-teach-btn primary', onClick: confirm, disabled: busy || confirmed },
            confirmed ? '已确认，老师正在备课…' : '确认教学方案，开始备课'),
          h('input', {
            className: 'ai-teach-input ai-teach-plan-feedback', placeholder: '想改哪里？告诉老师（可选）',
            value: feedback, onChange: e => setFeedback(e.target.value), disabled: busy || confirmed,
          }),
          h('button', { className: 'ai-teach-btn', onClick: sendFeedback, disabled: busy || confirmed || !feedback.trim() }, '提意见'),
          error ? h('span', { className: 'ai-teach-err' }, error) : null),
        confirmed && reply
          ? h('div', { className: 'ai-teach-teacher-line' }, h('span', { className: 'ai-teach-teacher-name' }, (props.aiName || 'AI 老师') + '：'), reply)
          : null)
    }

    // --------------------------------------------- Player: narration + live writing
    function Player(props) {
      const { sid, teach, board, settingsInfo, onToast, onEnded, onClose, suspended } = props
      const lesson = teach.lesson || {}
      const pages = Array.isArray(lesson.pages) ? lesson.pages : []
      const boardPages = board && Array.isArray(board.pages) ? board.pages : []
      const voice = (settingsInfo && settingsInfo.settings && settingsInfo.settings.voice) || 'zh-CN-XiaoxiaoNeural'
      const rate = (settingsInfo && settingsInfo.settings && settingsInfo.settings.rate) || '+0%'

      const [pageIndex, setPageIndex] = React.useState(0)
      const [shownCount, setShownCount] = React.useState(0)
      const [status, setStatus] = React.useState('loading') // loading | playing | paused | interrupted | answering | answered | finished
      const [question, setQuestion] = React.useState('')
      const [answer, setAnswer] = React.useState('')
      const [error, setError] = React.useState('')
      const [recState, setRecState] = React.useState('idle') // idle | starting | recording | transcribing
      const [recSeconds, setRecSeconds] = React.useState(0)
      const [sttInfo, setSttInfo] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [voiceWarn, setVoiceWarn] = React.useState('')
      const [progress, setProgress] = React.useState(0)

      const stageRef = React.useRef(null)
      const audioRef = React.useRef(null)
      const statusRef = React.useRef(status)
      const pageRef = React.useRef(0)
      const elapsedRef = React.useRef(0)
      const durRef = React.useRef(0)
      const endedRef = React.useRef(false)
      const runIdRef = React.useRef(0)
      const recorderRef = React.useRef(null)
      const askBaseRef = React.useRef(0)
      const recStateRef = React.useRef('idle')
      const recTimerRef = React.useRef(null)
      const warnedRef = React.useRef(false)
      const lastTickRef = React.useRef(0)
      const posRef = React.useRef({ pageIndex: 0, elapsed: {} })
      const posKeyRef = React.useRef('')
      const saveTickRef = React.useRef(0)

      const lessonKey = 'ai-teach:pos:' + String(lesson.courseId || 'course') + ':' + String(lesson.lessonIndex || 1)
      posKeyRef.current = lessonKey

      function persistPositions() {
        try { window.localStorage.setItem(posKeyRef.current, JSON.stringify(posRef.current)) } catch {}
      }
      function rememberPosition(index) {
        posRef.current.pageIndex = index
        posRef.current.elapsed[index] = Math.round(elapsedRef.current * 10) / 10
        persistPositions()
      }

      statusRef.current = status
      pageRef.current = pageIndex
      recStateRef.current = recState

      const currentWeights = React.useMemo(() => pageWeights(pages[pageIndex]), [lesson.lessonAt, pageIndex])

      // Build the audio element once.
      React.useEffect(() => {
        const audio = new Audio()
        audio.preload = 'auto'
        audioRef.current = audio
        const onError = () => {
          // Ignore the synthetic error from clearing src between pages (only real loads matter).
          if (!audio.src) return
          if (!warnedRef.current) {
            warnedRef.current = true
            setVoiceWarn('语音播放出错，已改用静默计时')
          }
        }
        audio.addEventListener('error', onError)
        return () => {
          audio.removeEventListener('error', onError)
          try { audio.pause() } catch {}
          audio.removeAttribute('src')
        }
      }, [])

      // Stop any running recording and remember where the narration stopped when the player unmounts.
      React.useEffect(() => () => {
        if (recTimerRef.current) { clearInterval(recTimerRef.current); recTimerRef.current = null }
        try { recorderRef.current && recorderRef.current.cancel() } catch {}
        recorderRef.current = null
        try {
          const snapshot = { pageIndex: pageRef.current, elapsed: { ...posRef.current.elapsed, [pageRef.current]: Math.round(elapsedRef.current * 10) / 10 } }
          window.localStorage.setItem(posKeyRef.current, JSON.stringify(snapshot))
        } catch {}
      }, [])

      // Toggle block visibility after each render.
      React.useEffect(() => {
        const root = stageRef.current
        if (!root) return
        const blocks = root.querySelectorAll('.tb-block:not(.tb-sub)')
        blocks.forEach((node, i) => {
          const now = i < shownCount
          if (now && !node.classList.contains('is-shown')) { markCrayon(node); typewriteBlock(node) }
          node.classList.toggle('is-shown', now)
        })
      }, [shownCount, pageIndex, board])

      function computeShown(elapsed, dur, thresholds) {
        const frac = dur > 0 ? Math.min(1, elapsed / dur) : 1
        return shownForThresholds(thresholds, frac)
      }

      async function startPage(index, at = 0) {
        const runId = ++runIdRef.current
        const page = pages[index]
        if (!page) return
        const audio = audioRef.current
        if (audio) { try { audio.pause() } catch {}; audio.removeAttribute('src') }
        endedRef.current = false
        setPageIndex(index)
        pageRef.current = index
        posRef.current.pageIndex = index
        setAnswer('')
        setCheckinReply('')
        setCheckinBusy(false)
        elapsedRef.current = at
        lastTickRef.current = 0
        const thresholds = pageThresholds(page)
        const initialShown = computeShown(at, estimateDuration(page.script), thresholds)
        setShownCount(initialShown)
        resetQuiz()
        {
          const pageBlocks = Array.isArray(page.blocks) ? page.blocks : []
          for (let bi = 0; bi < initialShown && bi < pageBlocks.length; bi += 1) {
            if (pageBlocks[bi] && pageBlocks[bi].type === 'quiz') quizDoneRef.current[index + ':' + bi] = true
          }
        }
        setProgress(estimateDuration(page.script) > 0 ? Math.min(1, at / estimateDuration(page.script)) : 0)
        setStatus('loading')
        const script = String(page.script || '')
        let url = null
        try {
          url = await getAudioUrl(script, voice, rate)
        } catch (e) {
          if (!warnedRef.current) {
            warnedRef.current = true
            setVoiceWarn('语音合成不可用：' + String((e && e.message) || e))
            onToast('语音合成不可用（' + String((e && e.message) || e) + '），已改用静默计时播放板书；可在 设置 → AI 讲课 检查 edge-tts 与音色')
          }
        }
        if (runId !== runIdRef.current) return
        if (url && audio) {
          audio.src = url
          durRef.current = estimateDuration(script)
          try { audio.currentTime = at } catch {}
          let blocked = false
          try { await audio.play() } catch (e) { blocked = true }
          if (runId !== runIdRef.current) return
          if (Number.isFinite(audio.duration) && audio.duration > 0) durRef.current = audio.duration
          if (blocked) {
            setVoiceWarn('自动播放被浏览器拦截：点「▶ 继续」播放语音')
            setStatus('paused')
            return
          }
        } else {
          durRef.current = estimateDuration(script)
        }
        if (runId !== runIdRef.current) return
        setStatus('playing')
      }

      // Reveal ticks: driven by the audio clock, falling back to the wall clock when TTS is unavailable.
      React.useEffect(() => {
        const timer = setInterval(() => {
          if (statusRef.current !== 'playing') { lastTickRef.current = 0; return }
          const now = performance.now()
          const dt = lastTickRef.current > 0 ? Math.min(0.5, (now - lastTickRef.current) / 1000) : 0.06
          lastTickRef.current = now
          const audio = audioRef.current
          let elapsed = elapsedRef.current
          let dur = durRef.current
          const audioClock = audio && audio.src && !audio.error && !audio.paused && !audio.ended
          if (audioClock) {
            elapsed = audio.currentTime
            if (Number.isFinite(audio.duration) && audio.duration > 0) dur = audio.duration
          } else if (audio && audio.src && audio.ended && !audio.error) {
            elapsed = dur
          } else {
            elapsed += dt
          }
          elapsedRef.current = elapsed
          const thresholds = pageThresholds(pages[pageRef.current])
          const next = computeShown(elapsed, dur, thresholds)
          setShownCount(prev => (prev === next ? prev : next))
          // A quiz block just appeared: pause the narration and let the student answer.
          const pageBlocks = (pages[pageRef.current] && pages[pageRef.current].blocks) || []
          for (let bi = 0; bi < next && bi < pageBlocks.length; bi += 1) {
            const block = pageBlocks[bi]
            if (block && block.type === 'quiz' && !quizDoneRef.current[pageRef.current + ':' + bi]) {
              quizDoneRef.current[pageRef.current + ':' + bi] = true
              const audio = audioRef.current
              if (audio) { try { audio.pause() } catch {} }
              resetQuiz()
              setQuizState({ pageIndex: pageRef.current, blockIndex: bi })
              setStatus('quiz')
              return
            }
          }
          const frac = dur > 0 ? Math.min(1, elapsed / dur) : 1
          setProgress(prev => (Math.abs(prev - frac) > 0.01 ? frac : prev))
          saveTickRef.current += 1
          if (saveTickRef.current % 30 === 0) rememberPosition(pageRef.current)
          if (elapsed >= dur - 0.02 && !endedRef.current) {
            endedRef.current = true
            const page = pages[pageRef.current]
            const asks = !!(page && String(page.checkin || '').trim() !== '' && !checkinDoneRef.current[pageRef.current])
            if (asks) {
              setStatus('checkin')
              return
            }
            if (pageRef.current < pages.length - 1) {
              posRef.current.elapsed[pageRef.current] = 0
              startPageFromSaved(pageRef.current + 1)
            } else {
              posRef.current = { pageIndex: 0, elapsed: {} }
              persistPositions()
              setStatus('finished')
            }
          }
        }, 60)
        return () => clearInterval(timer)
      }, [lesson.lessonAt, pages.length])

      /** Start a page at its remembered offset (or from the beginning when it was finished). */
      function startPageFromSaved(index) {
        const page = pages[index]
        if (!page) return
        const est = estimateDuration(page.script)
        const saved = posRef.current.elapsed[index]
        const at = typeof saved === 'number' && saved > 0.4 && saved < est - 1 ? saved : 0
        startPage(index, at)
      }

      // Resume where the previous visit stopped (localStorage keyed by course + lesson).
      React.useEffect(() => {
        checkinDoneRef.current = {}
        setCheckinReply('')
        setCheckinBusy(false)
        quizDoneRef.current = {}
        resetQuiz()
        let saved
        try { saved = JSON.parse(window.localStorage.getItem(lessonKey) || 'null') } catch { saved = null }
        if (saved && typeof saved === 'object') {
          const elapsed = saved.elapsed && typeof saved.elapsed === 'object' ? saved.elapsed : {}
          posRef.current = { pageIndex: Number(saved.pageIndex) || 0, elapsed: { ...elapsed } }
          const startAt = Math.min(Math.max(0, Number(saved.pageIndex) || 0), Math.max(0, pages.length - 1))
          startPageFromSaved(startAt)
        } else {
          posRef.current = { pageIndex: 0, elapsed: {} }
          startPage(0, 0)
        }
      }, [lesson.lessonAt])

      // Minimising the classroom keeps the component mounted (so playback position survives) but pauses audio.
      React.useEffect(() => {
        if (!suspended) return
        const audio = audioRef.current
        if (audio && audio.src) {
          try { audio.pause() } catch {}
          if (Number.isFinite(audio.currentTime)) elapsedRef.current = audio.currentTime
        }
        rememberPosition(pageRef.current)
        if (statusRef.current === 'playing') setStatus('paused')
      }, [suspended])

      function pause() {
        const audio = audioRef.current
        if (audio && audio.src) { try { audio.pause() } catch {}; elapsedRef.current = audio.currentTime }
        rememberPosition(pageRef.current)
        setStatus('paused')
      }
      function resume() {
        const audio = audioRef.current
        if (audio && audio.src) {
          try { audio.currentTime = elapsedRef.current; audio.play() } catch {}
          setStatus('playing')
        } else {
          // TTS was unavailable when this page started: fetch the voice again (in this click's gesture).
          startPage(pageRef.current, elapsedRef.current)
        }
      }
      function replay() {
        elapsedRef.current = 0
        posRef.current.elapsed[pageRef.current] = 0
        persistPositions()
        warnedRef.current = false
        setVoiceWarn('')
        startPage(pageRef.current, 0)
      }
      function retryVoice() {
        // Re-request the narration (a failed synthesis is not cached) and continue from here.
        warnedRef.current = false
        setVoiceWarn('')
        const audio = audioRef.current
        if (audio && audio.src) { try { audio.pause() } catch {} }
        startPage(pageRef.current, elapsedRef.current)
      }
      function restartFromBeginning() {
        posRef.current = { pageIndex: 0, elapsed: {} }
        persistPositions()
        startPage(0, 0)
      }
      function goto(index) {
        if (index < 0 || index >= pages.length) return
        rememberPosition(pageRef.current)
        startPageFromSaved(index)
      }
      function interrupt() {
        const audio = audioRef.current
        if (audio && audio.src) { try { audio.pause() } catch {}; if (Number.isFinite(audio.currentTime)) elapsedRef.current = audio.currentTime }
        rememberPosition(pageRef.current)
        setError('')
        setStatus('interrupted')
        refreshStt()
      }
      function cancelRecording() {
        if (recTimerRef.current) { clearInterval(recTimerRef.current); recTimerRef.current = null }
        try { recorderRef.current && recorderRef.current.cancel() } catch {}
        recorderRef.current = null
        if (recStateRef.current !== 'idle') setRecState('idle')
      }
      function continueClass() {
        cancelRecording()
        setAnswer(''); setQuestion(''); setError(''); setRecSeconds(0)
        // Paused at a checkin ("听懂了吗") → go back to that panel instead of re-playing the page tail.
        if (endedRef.current) { setStatus('checkin'); return }
        const audio = audioRef.current
        if (audio && audio.src) {
          try { audio.currentTime = elapsedRef.current; audio.play() } catch {}
          setStatus('playing')
        } else {
          startPage(pageRef.current, elapsedRef.current)
        }
      }

      // --- checkin: the page asked "听懂了吗" at the end of its narration ---------
      const [checkinReply, setCheckinReply] = React.useState('')
      const [checkinBusy, setCheckinBusy] = React.useState(false)
      const checkinDoneRef = React.useRef({})
      const checkinAskBaseRef = React.useRef(0)

      React.useEffect(() => {
        if (!checkinBusy) return
        const assistant = teach.lastAssistant
        if (assistant && assistant.n > checkinAskBaseRef.current) {
          setCheckinReply(assistant.text || '')
          setCheckinBusy(false)
        }
      }, [checkinBusy, teach.lastAssistant])

      async function checkinNo() {
        if (checkinBusy) return
        setCheckinBusy(true)
        setCheckinReply('')
        setError('')
        checkinAskBaseRef.current = (teach.lastAssistant && teach.lastAssistant.n) || 0
        try {
          const result = await api('checkin', { sessionId: sid, pageIndex: pageRef.current })
          if (result.ok) {
            if (typeof result.base === 'number') checkinAskBaseRef.current = result.base
          } else {
            setCheckinBusy(false)
            setError(result.message || '发送失败')
          }
        } catch (e) {
          setCheckinBusy(false)
          setError(String(e.message || e))
        }
      }

      function checkinContinue() {
        checkinDoneRef.current[pageRef.current] = true
        setCheckinReply('')
        setCheckinBusy(false)
        if (pageRef.current < pages.length - 1) {
          posRef.current.elapsed[pageRef.current] = 0
          startPageFromSaved(pageRef.current + 1)
        } else {
          posRef.current = { pageIndex: 0, elapsed: {} }
          persistPositions()
          setStatus('finished')
        }
      }

      // --- interactive quiz blocks ("随堂小测"): pause when one scrolls into view ----
      const [quizState, setQuizState] = React.useState(null)
      const [quizChoice, setQuizChoice] = React.useState(null)
      const [quizReply, setQuizReply] = React.useState('')
      const [quizBusy, setQuizBusy] = React.useState(false)
      const [quizResult, setQuizResult] = React.useState(null)
      const [quizError, setQuizError] = React.useState('')
      const quizDoneRef = React.useRef({})
      const quizBaseRef = React.useRef(0)

      React.useEffect(() => {
        if (!quizBusy) return
        const assistant = teach.lastAssistant
        if (assistant && assistant.n > quizBaseRef.current) {
          setQuizReply(assistant.text || '')
          setQuizBusy(false)
        }
      }, [quizBusy, teach.lastAssistant])

      function resetQuiz() {
        setQuizState(null)
        setQuizChoice(null)
        setQuizReply('')
        setQuizBusy(false)
        setQuizResult(null)
        setQuizError('')
      }

      function quizContinue() {
        resetQuiz()
        const audio = audioRef.current
        if (audio && audio.src && !audio.ended) { try { audio.play() } catch {} }
        setStatus('playing')
      }

      async function submitQuiz() {
        if (!quizState || quizBusy) return
        const block = (((pages[quizState.pageIndex] || {}).blocks) || [])[quizState.blockIndex] || {}
        const kind = block.kind === 'multi' ? 'multi' : block.kind === 'fill' ? 'fill' : 'single'
        let answer
        if (kind === 'multi') answer = Array.isArray(quizChoice) ? quizChoice.slice().sort((a, b) => a - b) : []
        else if (kind === 'fill') answer = String(quizChoice == null ? '' : quizChoice).trim()
        else answer = quizChoice
        const empty = kind === 'fill' ? answer === '' : (answer === null || answer === undefined || (Array.isArray(answer) && answer.length === 0))
        if (empty) { setQuizError('先作答再提交'); return }
        setQuizBusy(true); setQuizError('')
        quizBaseRef.current = (teach.lastAssistant && teach.lastAssistant.n) || 0
        try {
          const result = await api('quiz-answer', { sessionId: sid, pageIndex: quizState.pageIndex, blockIndex: quizState.blockIndex, answer })
          if (result.ok) {
            if (typeof result.base === 'number') quizBaseRef.current = result.base
            setQuizResult({ correct: typeof result.correct === 'boolean' ? result.correct : null })
          } else {
            setQuizBusy(false)
            setQuizError(result.message || '提交失败')
          }
        } catch (e) {
          setQuizBusy(false)
          setQuizError(String(e.message || e))
        }
      }

      // watch for the teacher's reply while answering
      React.useEffect(() => {
        if (status !== 'answering') return
        const assistant = teach.lastAssistant
        if (assistant && assistant.n > askBaseRef.current) {
          setAnswer(assistant.text)
          setStatus('answered')
        }
      }, [status, teach.lastAssistant])

      async function sendQuestion() {
        const q = question.trim()
        if (!q) return
        cancelRecording()
        askBaseRef.current = (teach.lastAssistant && teach.lastAssistant.n) || 0
        setStatus('answering')
        setAnswer('')
        setError('')
        try {
          const result = await api('ask', { sessionId: sid, question: q })
          if (result.ok) {
            if (typeof result.base === 'number') askBaseRef.current = result.base
          } else {
            setError(result.message || '发送失败')
            setStatus('interrupted')
          }
        } catch (e) {
          setError(String(e.message || e))
          setStatus('interrupted')
        }
      }

      async function refreshStt() {
        try {
          const info = await api('stt-status', {})
          setSttInfo(info)
        } catch {}
      }
      React.useEffect(() => { refreshStt() }, [])

      async function stopRecording() {
        if (recTimerRef.current) { clearInterval(recTimerRef.current); recTimerRef.current = null }
        if (recStateRef.current !== 'recording') return
        setRecState('transcribing')
        try {
          const bytes = recorderRef.current ? await recorderRef.current.stop() : null
          recorderRef.current = null
          if (!bytes) { setError('没有录到声音'); return }
          const result = await api('stt', { audio: bytesToBase64(bytes), language: 'zh' })
          if (result.ok && result.text) setQuestion(prev => (prev ? prev + ' ' : '') + result.text)
          else setError(result.message || '语音识别失败')
        } catch (e) { setError(String(e.message || e)) }
        finally { setRecSeconds(0); setRecState('idle') }
      }

      async function toggleMic() {
        if (recStateRef.current === 'starting' || recStateRef.current === 'transcribing') return
        if (recStateRef.current === 'recording') { await stopRecording(); return }
        setRecState('starting')
        try {
          const info = sttInfo || await api('stt-status', {})
          setSttInfo(info)
          if (!info.available) { setError(info.message || '语音识别不可用'); return }
          if (!info.ready) { setError(info.message || '语音识别模型尚未就绪，请到设置页准备模型'); return }
          const recorder = createRecorder()
          await recorder.start()
          recorderRef.current = recorder
          setError('')
          setRecSeconds(0)
          setRecState('recording')
          recStateRef.current = 'recording'
          recTimerRef.current = setInterval(() => {
            setRecSeconds(prev => {
              const next = prev + 1
              if (next >= 60) {
                if (recTimerRef.current) { clearInterval(recTimerRef.current); recTimerRef.current = null }
                void stopRecording()
              }
              return next
            })
          }, 1000)
        } catch (e) {
          setError('无法使用麦克风：' + String(e.message || e))
        } finally {
          if (recStateRef.current !== 'recording') setRecState('idle')
        }
      }

      async function exportPdf() {
        setBusy('export')
        try {
          const result = await api('export-pdf', { sessionId: sid })
          if (result.ok) onToast(`已导出 PDF：${result.path}`)
          else onToast(`导出失败：${result.message}`)
        } finally { setBusy('') }
      }
      async function endClass() {
        if (!window.confirm('结束本节课堂，让老师总结并保存进度？')) return
        setBusy('end')
        try {
          const result = await api('end', { sessionId: sid })
          if (result.ok) { onEnded() }
          else onToast('结束课堂失败：' + (result.message || '未知错误'))
        } finally { setBusy('') }
      }

      const total = pages.length
      const pageHtml = (boardPages[pageIndex] && boardPages[pageIndex].html) || ''
      const figureHtml = (board && board.figureHtml) || ''
      const pageHasFigure = /tb-svg/.test(pageHtml)
      const isInterruptPanel = status === 'interrupted' || status === 'answering' || status === 'answered'
      const subtitleText = plainSpeech(String((pages[pageIndex] && pages[pageIndex].script) || ''))
      const subtitleCut = Math.floor(subtitleText.length * progress)
      const quizBlock = status === 'quiz' && quizState
        ? ((((pages[quizState.pageIndex] || {}).blocks) || [])[quizState.blockIndex] || null)
        : null
      const quizKind = quizBlock ? (quizBlock.kind === 'multi' ? 'multi' : quizBlock.kind === 'fill' ? 'fill' : 'single') : 'single'
      const quizOptions = quizBlock && Array.isArray(quizBlock.options) ? quizBlock.options : []
      const quizAnswered = quizBusy || quizReply !== '' || quizResult !== null

      return h(React.Fragment, null,
        h('div', { className: 'ai-teach-board' },
          pageHtml
            ? h(BoardCanvas, { html: pageHtml, innerRef: stageRef })
            : h('div', { className: 'ai-teach-empty' }, status === 'loading' ? '正在准备这一页…' : '老师正在写字…'),
          figureHtml && !pageHasFigure
            ? h('div', { className: 'ai-teach-pinned-figure', title: '题图（始终显示）' },
                h('div', { className: 'ai-teach-pinned-tag' }, '题图'),
                h('div', { className: 'ai-teach-pinned-body', dangerouslySetInnerHTML: { __html: figureHtml } }))
            : null,
          status === 'finished'
            ? h('div', { className: 'ai-teach-finish' },
                h('div', { className: 'ai-teach-finish-title' }, '本节讲完啦！'),
                h('div', { className: 'ai-teach-finish-actions' },
                  h('button', { className: 'ai-teach-btn', onClick: restartFromBeginning }, '再听一遍'),
                  h('button', { className: 'ai-teach-btn primary', onClick: endClass, disabled: busy === 'end' }, '结束课堂，让老师总结'),
                  h('button', { className: 'ai-teach-btn ghost', onClick: onClose }, '关闭课堂')))
            : null,
          status === 'checkin'
            ? h('div', { className: 'ai-teach-checkin' },
                h('div', { className: 'ai-teach-checkin-title' }, '🤔 ' + String((pages[pageIndex] && pages[pageIndex].checkin) || '这里听懂了吗？')),
                checkinReply ? h('div', { className: 'ai-teach-checkin-reply' }, checkinReply) : null,
                checkinBusy ? h('div', { className: 'ai-teach-ask-waiting' }, '老师正在换一种说法…') : null,
                error ? h('div', { className: 'ai-teach-err' }, error) : null,
                h('div', { className: 'ai-teach-finish-actions' },
                  h('button', { className: 'ai-teach-btn primary', onClick: checkinContinue }, '听懂了，继续'),
                  h('button', { className: 'ai-teach-btn', onClick: checkinNo, disabled: checkinBusy }, checkinBusy ? '等待老师…' : '没太懂，再讲一遍'),
                  checkinReply ? h('button', { className: 'ai-teach-btn', onClick: replay }, '再听一遍这页') : null))
            : null,
          quizBlock
            ? h('div', { className: 'ai-teach-quiz' },
                h('div', { className: 'ai-teach-quiz-tag' }, '📝 随堂小测 · ' + (quizKind === 'multi' ? '多选' : quizKind === 'fill' ? '填空' : '单选')),
                h('div', { className: 'ai-teach-quiz-stem' }, String(quizBlock.stem || '')),
                quizKind === 'fill'
                  ? h('input', {
                      className: 'ai-teach-input', type: 'text', autoFocus: true,
                      value: quizChoice == null ? '' : String(quizChoice),
                      placeholder: '写下你的答案', disabled: quizAnswered,
                      onChange: e => setQuizChoice(e.target.value),
                      onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) submitQuiz() },
                    })
                  : h('div', { className: 'ai-teach-quiz-opts' },
                      quizOptions.map((option, i) => {
                        const picked = quizKind === 'multi'
                          ? (Array.isArray(quizChoice) && quizChoice.includes(i))
                          : quizChoice === i
                        return h('button', {
                          key: 'qo' + i, type: 'button', disabled: quizAnswered,
                          className: 'ai-teach-quiz-opt' + (picked ? ' is-picked' : ''),
                          onClick: () => setQuizChoice(prev => quizKind === 'multi'
                            ? (Array.isArray(prev) ? (prev.includes(i) ? prev.filter(x => x !== i) : [...prev, i].sort((a, b) => a - b)) : [i])
                            : i),
                        }, h('b', null, String.fromCharCode(65 + i) + '.'), ' ' + String(option))
                      })),
                quizResult && quizResult.correct === true
                  ? h('div', { className: 'ai-teach-quiz-result ok' }, '✓ 答对了' + (quizBlock.explanation ? '：' + String(quizBlock.explanation) : ''))
                  : null,
                quizResult && quizResult.correct === false
                  ? h('div', { className: 'ai-teach-quiz-result bad' }, '✗ 答错了' + (quizBlock.explanation ? '：' + String(quizBlock.explanation) : ''))
                  : null,
                quizBusy ? h('div', { className: 'ai-teach-ask-waiting' }, quizResult ? '老师正在点评…' : '老师正在看你的答案…') : null,
                quizReply ? h('div', { className: 'ai-teach-quiz-reply' }, quizReply) : null,
                quizError ? h('div', { className: 'ai-teach-err' }, quizError) : null,
                h('div', { className: 'ai-teach-finish-actions' },
                  !quizAnswered
                    ? h(React.Fragment, null,
                        h('button', { className: 'ai-teach-btn primary', onClick: submitQuiz, disabled: quizBusy }, '提交答案'),
                        h('button', { className: 'ai-teach-btn ghost', onClick: quizContinue }, '跳过'))
                    : h('button', { className: 'ai-teach-btn primary', onClick: quizContinue }, '继续上课')))
            : null,
          isInterruptPanel
            ? h('div', { className: 'ai-teach-ask' },
                status === 'answered'
                  ? h('div', null,
                      h('div', { className: 'ai-teach-answer-label' }, `${(settingsInfo && settingsInfo.settings && settingsInfo.settings.aiName) || 'AI 老师'} 的回答`),
                      h('div', { className: 'ai-teach-answer-text' }, answer || '（老师没有说话，可以直接继续上课）'))
                  : null,
                status === 'answering'
                  ? h('div', { className: 'ai-teach-ask-waiting' }, '老师正在思考你的问题…')
                  : null,
                status === 'answering' || status === 'answered'
                  ? h('div', { className: 'ai-teach-ask-row' },
                      h('button', { className: 'ai-teach-btn primary', onClick: continueClass }, '继续上课'),
                      h('button', { className: 'ai-teach-btn', onClick: () => { setAnswer(''); setStatus('interrupted'); setQuestion('') } }, '再问一个'))
                  : h(React.Fragment, null,
                      h('div', { className: 'ai-teach-ask-title' }, '🙋 已暂停，向老师提问'),
                      h('div', { className: 'ai-teach-ask-row' },
                        h('input', {
                          className: 'ai-teach-input', type: 'text', value: question, autoFocus: true,
                          placeholder: '打字提问，或点右侧麦克风说…',
                          onChange: e => setQuestion(e.target.value),
                          onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) sendQuestion() },
                        }),
                        h('button', {
                          className: 'ai-teach-btn' + (recState === 'recording' ? ' primary' : ''),
                          onClick: toggleMic, disabled: recState === 'starting' || recState === 'transcribing',
                          title: (sttInfo && sttInfo.message) || '语音提问',
                        }, recState === 'recording' ? `🎙 录音 ${recSeconds}s · 点击结束` : recState === 'starting' ? '准备录音…' : recState === 'transcribing' ? '识别中…' : '🎙 语音'),
                        h('button', { className: 'ai-teach-btn primary', onClick: sendQuestion, disabled: !question.trim() }, '发送'),
                        h('button', { className: 'ai-teach-btn ghost', onClick: continueClass }, '继续上课')),
                      sttInfo && !sttInfo.ready ? h('div', { className: 'ai-teach-ask-note' }, `${sttInfo.message}（可在 设置 → AI 讲课 里准备语音识别模型；也可以直接打字）`) : null,
                      error ? h('div', { className: 'ai-teach-err' }, error) : null)
              )
            : null),
        status !== 'finished' && subtitleText
          ? h('div', { className: 'ai-teach-subtitle', 'aria-live': 'polite' },
              h('span', { className: 'ai-teach-subtitle-done' }, subtitleText.slice(0, subtitleCut)),
              h('span', { className: 'ai-teach-subtitle-rest' }, subtitleText.slice(subtitleCut)))
          : null,
        h('div', { className: 'ai-teach-bottom' },
          status === 'playing'
            ? h('button', { className: 'ai-teach-btn', onClick: pause }, '⏸ 暂停')
            : status === 'paused'
              ? h('button', { className: 'ai-teach-btn primary', onClick: resume }, '▶ 继续')
              : null,
          h('button', { className: 'ai-teach-btn', onClick: replay }, '↻ 重听本页'),
          status !== 'interrupted' && status !== 'answering' && status !== 'answered'
            ? h('button', { className: 'ai-teach-btn', onClick: interrupt, disabled: status === 'finished' }, '🙋 打断·提问')
            : null,
          voiceWarn
            ? h('button', { className: 'ai-teach-btn', onClick: retryVoice, title: voiceWarn }, '⚠ 语音不可用 · 点此重试')
            : null,
          h('div', { className: 'ai-teach-spacer' }),
          h('div', { className: 'ai-teach-pager' },
            h('button', { className: 'ai-teach-btn', onClick: () => goto(pageIndex - 1), disabled: pageIndex <= 0 || isInterruptPanel }, '‹ 上一页'),
            h('span', { className: 'ai-teach-page-no' }, `${pageIndex + 1} / ${total}`),
            h('button', { className: 'ai-teach-btn', onClick: () => goto(pageIndex + 1), disabled: pageIndex >= total - 1 || isInterruptPanel }, '下一页 ›')),
          h('button', { className: 'ai-teach-btn', onClick: exportPdf, disabled: busy === 'export' }, busy === 'export' ? '导出中…' : '⬇ 导出 PDF'),
          h('button', { className: 'ai-teach-btn danger', onClick: endClass, disabled: busy === 'end' }, '结束课堂'))
      )
    }

    // --------------------------------------------- 现场讲课（live）：AI 用 teach_step 一段一段讲
    function splitLiveChunks(text) {
      const src = plainSpeech(text).replace(/\s+/g, ' ').trim()
      const chunks = []
      let buf = ''
      const isDigit = (c) => c >= '0' && c <= '9'
      for (let i = 0; i < src.length; i += 1) {
        const ch = src[i]
        buf += ch
        // 别在数字里的小数点 / 千分位逗号处断句（"2.5" 不能断成 "2." | "5"）
        const numPunct = (ch === '.' || ch === ',') && isDigit(src[i - 1] || '') && isDigit(src[i + 1] || '')
        if (!numPunct && buf.length >= 26 && /[，。！？；：、,.!?;:…]/.test(ch)) { chunks.push(buf); buf = '' }
        else if (buf.length >= 40) { chunks.push(buf); buf = '' }
      }
      if (buf.trim()) chunks.push(buf)
      // 兜底：若断点恰好落在数字中间（如 "2" | ".5"），把它合回来
      const merged = []
      for (const c of chunks) {
        const prev = merged[merged.length - 1]
        if (prev !== undefined && (/(?:\d[.,]|\d)$/.test(prev) && /^\d/.test(c))) merged[merged.length - 1] = prev + c
        else merged.push(c)
      }
      return merged
    }

    function GamePanel(props) {
      const { block, onDone, onSkip } = props
      const frameRef = React.useRef(null)
      const doneRef = React.useRef(false)
      React.useEffect(() => {
        const onMessage = (event) => {
          if (frameRef.current && event.source !== frameRef.current.contentWindow) return
          const data = event.data
          if (!data || data.__aiTeach !== 'game-score') return
          if (doneRef.current) return
          doneRef.current = true
          onDone({
            correct: Math.max(0, Number(data.correct) || 0),
            total: Math.max(0, Number(data.total) || 0),
            seconds: Math.max(0, Number(data.seconds) || 0),
          })
        }
        window.addEventListener('message', onMessage)
        return () => window.removeEventListener('message', onMessage)
      }, [onDone])
      const srcDoc = React.useMemo(() => {
        const html = String((block && block.html) || '')
        const bridge = '<script>(function(){window.reportGameScore=function(s){s=s||{};try{parent.postMessage({__aiTeach:"game-score",correct:Number(s.correct)||0,total:Number(s.total)||0,seconds:Number(s.seconds)||0},"*")}catch(e){}};window.reportScore=window.reportGameScore;})();</script>'
        const head = /<head[^>]*>/i.exec(html)
        if (head) return html.slice(0, head.index + head[0].length) + bridge + html.slice(head.index + head[0].length)
        return bridge + html
      }, [block])
      return h('div', { className: 'ai-teach-game' },
        h('div', { className: 'ai-teach-game-head' },
          h('span', { className: 'ai-teach-game-title' }, '🎮 ' + String((block && block.title) || '互动游戏')),
          h('button', { className: 'ai-teach-btn ghost', type: 'button', onClick: onSkip }, '跳过')),
        h('iframe', { className: 'ai-teach-game-frame', title: 'game', sandbox: 'allow-scripts', ref: frameRef, srcDoc }))
    }

    // ------------------------------------------------------ learning task sheet panel
    function TaskSheetPanel(props) {
      const { sid, teach, onToast, onClose } = props
      const ts = teach.taskSheet || {}
      const tasks = Array.isArray(ts.tasks) ? ts.tasks : []
      const taskCount = Math.max(1, tasks.length)
      const [taskNo, setTaskNo] = React.useState(1)
      const [text, setText] = React.useState('')
      const [files, setFiles] = React.useState([])
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [sheetState, setSheetState] = React.useState(null)
      const [recState, setRecState] = React.useState('idle')
      const [recSeconds, setRecSeconds] = React.useState(0)
      const recStateRef = React.useRef('idle')
      const recTimerRef = React.useRef(null)
      const recorderRef = React.useRef(null)

      async function refresh() {
        try {
          const r = await api('tasksheet-state', { sessionId: sid })
          if (r && r.ok) setSheetState(r.taskSheet || null)
        } catch {}
      }
      React.useEffect(() => { refresh() }, [teach.taskSheetRevision])

      async function download() {
        setBusy('pdf'); setError('')
        try {
          const r = await api('tasksheet-pdf', { sessionId: sid })
          if (r.ok) onToast('已导出学习任务单 PDF：' + r.path)
          else setError(r.message || '导出失败')
        } catch (e) { setError(String(e.message || e)) }
        finally { setBusy('') }
      }

      function pickFiles(event) {
        const list = Array.from((event.target && event.target.files) || [])
        if (list.length === 0) return
        setFiles(prev => [...prev, ...list].slice(0, 9))
        if (event.target) event.target.value = ''
      }

      function readFile(file) {
        return new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result || ''))
          reader.onerror = () => reject(new Error('读取图片失败'))
          reader.readAsDataURL(file)
        })
      }

      async function submit() {
        if (busy) return
        setError(''); setBusy('submit'); setNotice('')
        try {
          const images = []
          for (const file of files) {
            if (file.size > 8 * 1024 * 1024) throw new Error(`图片 ${file.name} 超过 8MB，请压缩后再上传`)
            images.push(await readFile(file))
          }
          if (images.length === 0 && text.trim() === '') throw new Error('请写出答案，或用语音 / 拍照')
          const r = await api('tasksheet-submit', { sessionId: sid, task: taskNo, text, images })
          if (r.ok) {
            setNotice(`任务${taskNo} 已提交，老师正在看…`)
            setText(''); setFiles([])
            await refresh()
          } else setError(r.message || '提交失败')
        } catch (e) { setError(String(e.message || e)) }
        finally { setBusy('') }
      }

      async function stopRecording() {
        if (recTimerRef.current) { clearInterval(recTimerRef.current); recTimerRef.current = null }
        if (recStateRef.current !== 'recording') return
        setRecState('transcribing')
        try {
          const bytes = recorderRef.current ? await recorderRef.current.stop() : null
          recorderRef.current = null
          if (!bytes) { setError('没有录到声音'); return }
          const result = await api('stt', { audio: bytesToBase64(bytes), language: 'zh' })
          if (result.ok && result.text) setText(prev => (prev ? prev + ' ' : '') + result.text)
          else setError(result.message || '语音识别失败')
        } catch (e) { setError(String(e.message || e)) }
        finally { setRecSeconds(0); setRecState('idle'); recStateRef.current = 'idle' }
      }

      async function toggleMic() {
        if (recStateRef.current === 'starting' || recStateRef.current === 'transcribing') return
        if (recStateRef.current === 'recording') { await stopRecording(); return }
        setRecState('starting')
        try {
          const info = await api('stt-status', {})
          if (!info.available) { setError(info.message || '语音识别不可用'); return }
          if (!info.ready) { setError(info.message || '语音识别模型尚未就绪，请到设置页准备模型'); return }
          const recorder = createRecorder()
          await recorder.start()
          recorderRef.current = recorder
          setError('')
          setRecSeconds(0)
          setRecState('recording')
          recStateRef.current = 'recording'
          recTimerRef.current = setInterval(() => {
            setRecSeconds(prev => {
              const next = prev + 1
              if (next >= 60) {
                if (recTimerRef.current) { clearInterval(recTimerRef.current); recTimerRef.current = null }
                void stopRecording()
              }
              return next
            })
          }, 1000)
        } catch (e) {
          setError('无法使用麦克风：' + String(e.message || e))
        } finally {
          if (recStateRef.current !== 'recording') setRecState('idle')
        }
      }

      const subs = (sheetState && Array.isArray(sheetState.submissions)) ? sheetState.submissions : []
      const doneCount = (no) => subs.filter(s => Number(s.task) === no).length

      return h('div', {
        style: {
          position: 'absolute', right: '10px', bottom: '52px', zIndex: 30, width: '360px', maxWidth: '92%',
          maxHeight: '70%', overflowY: 'auto', background: 'rgba(20,26,22,.96)', border: '1px solid rgba(243,239,221,.25)',
          borderRadius: '10px', padding: '10px', color: '#e8e2cc', fontSize: '13px',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '6px' } },
          h('span', { style: { fontWeight: 700, flex: 1 } }, '📋 学习任务单' + (ts.title ? '：' + ts.title : '')),
          h('button', { className: 'ai-teach-btn', onClick: download, disabled: busy === 'pdf' }, busy === 'pdf' ? '生成中…' : '⬇ 下载 PDF'),
          h('button', { className: 'ai-teach-btn ghost', onClick: onClose }, '关闭')),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '4px', marginBottom: '6px' } },
          Array.from({ length: taskCount }, (_, i) => i + 1).map((no) =>
            h('button', {
              key: 'task' + no,
              className: 'ai-teach-btn' + (taskNo === no ? ' primary' : ''),
              onClick: () => setTaskNo(no),
            }, `任务${no}${doneCount(no) ? ' ✓' : ''}`))),
        tasks.length > 0 ? h('div', { style: { marginBottom: '6px', opacity: 0.85 } }, String(tasks[taskNo - 1] || '')) : null,
        h('textarea', {
          value: text, placeholder: `任务${taskNo} 的答案：打字 / 🎙 语音 / 📷 拍照`,
          onChange: (e) => setText(e.target.value),
          style: { width: '100%', minHeight: '70px', boxSizing: 'border-box', background: 'rgba(255,255,255,.06)', color: '#f3efdd', border: '1px solid rgba(243,239,221,.25)', borderRadius: '8px', padding: '6px' },
        }),
        h('div', { style: { display: 'flex', gap: '6px', marginTop: '6px', flexWrap: 'wrap' } },
          h('label', { className: 'ai-teach-btn', style: { cursor: 'pointer' } },
            '📷 照片',
            h('input', { type: 'file', accept: 'image/*', multiple: true, style: { display: 'none' }, onChange: pickFiles })),
          h('button', {
            className: 'ai-teach-btn' + (recState === 'recording' ? ' primary' : ''),
            onClick: toggleMic,
            disabled: recState === 'starting' || recState === 'transcribing',
          }, recState === 'recording' ? `🎙 录音 ${recSeconds}s · 点击结束` : recState === 'starting' ? '准备录音…' : recState === 'transcribing' ? '识别中…' : '🎙 语音'),
          h('button', { className: 'ai-teach-btn primary', onClick: submit, disabled: busy === 'submit' || (!text.trim() && files.length === 0) },
            busy === 'submit' ? '提交中…' : `提交任务${taskNo}`)),
        files.length > 0 ? h('div', { style: { marginTop: '4px', opacity: 0.8 } }, `已选 ${files.length} 张照片`) : null,
        error ? h('div', { className: 'ai-teach-err' }, error) : null,
        notice ? h('div', { style: { marginTop: '4px', color: '#9fe0a0' } }, notice) : null,
        subs.length > 0 ? h('div', { style: { marginTop: '6px', opacity: 0.8 } },
          '已提交：' + subs.slice(-4).map(s => `任务${s.task}${s.imageCount ? '(' + s.imageCount + '张)' : ''}`).join('、')) : null)
    }

    function LivePlayer(props) {
      const { sid, teach, board, settingsInfo, onToast } = props
      const lesson = teach.lesson || {}
      const pages = Array.isArray(lesson.pages) ? lesson.pages : []
      const boardPages = board && Array.isArray(board.pages) ? board.pages : []
      const live = teach.live || null
      const liveSeq = live ? live.seq : 0
      const voice = (settingsInfo && settingsInfo.settings && settingsInfo.settings.voice) || 'zh-CN-XiaoxiaoNeural'
      const rate = (settingsInfo && settingsInfo.settings && settingsInfo.settings.rate) || '+0%'

      const [view, setView] = React.useState({ pageIndex: 0, shown: 0 })
      const [shownCount, setShownCount] = React.useState(0)
      const [status, setStatus] = React.useState('waiting') // waiting|loading|playing|hold|quiz|game|asking|answering|answered|ended
      const [subtitle, setSubtitle] = React.useState('')
      const [error, setError] = React.useState('')
      const [question, setQuestion] = React.useState('')
      const [answer, setAnswer] = React.useState('')
      const [quizState, setQuizState] = React.useState(null)
      const [quizChoice, setQuizChoice] = React.useState(null)
      const [quizReply, setQuizReply] = React.useState('')
      const [quizBusy, setQuizBusy] = React.useState(false)
      const [quizResult, setQuizResult] = React.useState(null)
      const [quizError, setQuizError] = React.useState('')
      const [gameState, setGameState] = React.useState(null)
      const [audioCaption, setAudioCaption] = React.useState('')
      const [audioPlaying, setAudioPlaying] = React.useState(false)
      const [audioTime, setAudioTime] = React.useState(0)
      const [audioDur, setAudioDur] = React.useState(0)
      const clipFinishRef = React.useRef(null)
      const [busy, setBusy] = React.useState('')
      const [toolsUnlocked, setToolsUnlocked] = React.useState(false)
      const [paused, setPaused] = React.useState(false)
      const [showTask, setShowTask] = React.useState(false)

      const stageRef = React.useRef(null)
      const audioRef = React.useRef(null)
      const runRef = React.useRef(0)
      const aliveRef = React.useRef(true)
      const endedRef = React.useRef(false)
      const pausedRef = React.useRef(false)
      const pauseWaitersRef = React.useRef([])
      const retryRef = React.useRef(null)
      const viewRef = React.useRef(view)
      viewRef.current = view
      const liveRef = React.useRef(live)
      liveRef.current = live
      const quizBaseRef = React.useRef(0)
      const askBaseRef = React.useRef(0)
      const quizDoneRef = React.useRef({})
      const gameDoneRef = React.useRef({})
      const audioDoneRef = React.useRef({})
      const clipRef = React.useRef(null)
      const geoStateRef = React.useRef(new Map())
      const geoStepTRef = React.useRef(null)
      const activeRef = React.useRef(false)
      const queuedRef = React.useRef(null)
      const earlyRef = React.useRef(false)
      const willContinueRef = React.useRef(false)
      const statusRef = React.useRef(status)
      statusRef.current = status

      React.useEffect(() => {
        const audio = new Audio()
        audio.preload = 'auto'
        audioRef.current = audio
        return () => {
          aliveRef.current = false
          runRef.current += 1
          if (retryRef.current) clearTimeout(retryRef.current)
          try { audio.pause() } catch {}
          audio.removeAttribute('src')
          const clip = clipRef.current
          if (clip) { try { clip.pause() } catch {} }
        }
      }, [])

      function waitWhilePaused() {
        if (!pausedRef.current) return Promise.resolve()
        return new Promise((resolve) => { pauseWaitersRef.current.push(resolve) })
      }

      /** 暂停 / 继续语音播报（立刻停声）。 */
      function togglePause() {
        if (pausedRef.current) {
          pausedRef.current = false
          setPaused(false)
          const audio = audioRef.current
          if (audio && audio.src && !audio.ended) { try { audio.play() } catch {} }
          const clip = clipRef.current
          if (clip && clip.paused) { try { clip.play() } catch {} }
          const waiters = pauseWaitersRef.current
          pauseWaitersRef.current = []
          for (const resolve of waiters) { try { resolve() } catch {} }
        } else {
          pausedRef.current = true
          setPaused(true)
          try { if (audioRef.current) audioRef.current.pause() } catch {}
          try { if (clipRef.current) clipRef.current.pause() } catch {}
        }
      }

      React.useEffect(() => {
        const root = stageRef.current
        if (!root) return undefined
        const nodes = root.querySelectorAll('.tb-block:not(.tb-sub)')
        nodes.forEach((node, i) => {
          const now = i < shownCount
          if (now && !node.classList.contains('is-shown')) { markCrayon(node); if (!node.classList.contains('tb-section')) typewriteBlock(node) }
          node.classList.toggle('is-shown', now)
        })
        // 讲题「板块」(section)：最后显示的那个板块展开，其余折叠；学生点标题可自己折叠/展开
        // 板块内逐块显示：live.reveal = 当前板块显示前几个内块（不写 = 全显示）
        const reveal = live && Number.isInteger(live.reveal) ? live.reveal : null
        nodes.forEach((node, i) => {
          if (!node.classList.contains('tb-section')) return
          const wasOpen = node.classList.contains('is-open')
          node.classList.toggle('is-open', i === shownCount - 1)
          const body = node.querySelector(':scope > .tb-section-body')
          const children = body ? Array.prototype.slice.call(body.children) : []
          children.forEach((child, k) => {
            const hide = i === shownCount - 1 && reveal !== null && k >= reveal
            const wasHidden = child.classList.contains('is-hidden')
            child.classList.toggle('is-hidden', hide)
            // 🖍 新出现的内块：刚展开的板块里所有可见块，或 reveal 新放出来的块
            if (i === shownCount - 1 && !hide && (wasHidden || !wasOpen)) { markCrayon(child); typewriteBlock(child) }
          })
        })
        const onClick = (event) => {
          const target = event.target
          const head = target && target.closest ? target.closest('.tb-section-head') : null
          if (!head) return
          const section = head.closest('.tb-section')
          if (section) section.classList.toggle('is-open')
        }
        root.addEventListener('click', onClick)
        return () => root.removeEventListener('click', onClick)
      }, [shownCount, view.pageIndex, board, liveSeq])

      // ---- geo 块：把静态 SVG 升级成「进度条 + 拖点」的黑板内交互版 ------------
      React.useEffect(() => {
        const root = stageRef.current
        if (!root) return
        const nodes = root.querySelectorAll('.tb-block:not(.tb-sub)')
        const blocks = (pages[view.pageIndex] && Array.isArray(pages[view.pageIndex].blocks)) ? pages[view.pageIndex].blocks : []
        for (let i = 0; i < shownCount && i < nodes.length; i += 1) {
          const block = blocks[i]
          const node = nodes[i]
          if (!block || block.type !== 'geo' || !node || node.dataset.geoLive === '1') continue
          node.dataset.geoLive = '1'
          void upgradeGeoNode(node, block)
        }
        // AI 用 teach_step 的 t 把动点推到某个位置
        if (geoStepTRef.current !== null) {
          for (const state of geoStateRef.current.values()) {
            state.t = geoStepTRef.current
            try { state.repaint && state.repaint() } catch {}
          }
        }
      }, [shownCount, view.pageIndex, board, liveSeq])

      async function upgradeGeoNode(node, block) {
        let rt
        try { rt = await loadGeoRuntime() } catch (e) { return }
        if (!node.isConnected) return
        const cfg = rt.geoSlider(block)
        let state = geoStateRef.current.get(block)
        if (!state) {
          state = {
            t: geoStepTRef.current !== null ? geoStepTRef.current : cfg.value,
            overrides: {},
            repaint: null,
          }
          geoStateRef.current.set(block, state)
        }
        node.innerHTML = ''
        const wrap = document.createElement('div')
        wrap.className = 'tb-geo-live'
        wrap.innerHTML = '<div class="tb-geo-stage"></div>'
          + (block.slider
            ? `<div class="tb-geo-ctl"><input type="range" class="tb-geo-range" min="${cfg.min}" max="${cfg.max}" step="${cfg.step}" value="${state.t}"><span class="tb-geo-t"></span></div>`
            : '<div class="tb-geo-ctl"><span class="tb-geo-t"></span></div>')
          + (block.hint ? `<div class="tb-geo-hint">${escapeText(block.hint)}</div>` : '')
        node.appendChild(wrap)
        const stage = wrap.querySelector('.tb-geo-stage')
        const tLabel = wrap.querySelector('.tb-geo-t')
        const range = wrap.querySelector('.tb-geo-range')
        state.repaint = () => {
          if (!stage) return
          stage.innerHTML = rt.geoToSvg(block, state.t, state.overrides)
          if (tLabel) tLabel.textContent = `${cfg.label} = ${Math.round(state.t * 100) / 100}`
          if (range) range.value = String(state.t)
        }
        if (range) range.addEventListener('input', () => { state.t = Number(range.value); state.repaint() })
        // 拖自由点（data-geo-pt）
        node.addEventListener('pointerdown', (event) => {
          const target = event.target && event.target.closest ? event.target.closest('[data-geo-pt]') : null
          if (!target) return
          const name = target.getAttribute('data-geo-pt')
          const svg = target.ownerSVGElement
          if (!name || !svg || !svg.getScreenCTM) return
          event.preventDefault()
          const onMove = (ev) => {
            const ctm = svg.getScreenCTM()
            if (!ctm) return
            let loc
            try {
              const p = svg.createSVGPoint()
              p.x = ev.clientX
              p.y = ev.clientY
              loc = p.matrixTransform(ctm.inverse())
            } catch { return }
            const m = rt.geoToMath(block, loc.x, loc.y, state.t, state.overrides)
            state.overrides[name] = m
            state.repaint()
          }
          const onUp = () => {
            window.removeEventListener('pointermove', onMove)
            window.removeEventListener('pointerup', onUp)
          }
          window.addEventListener('pointermove', onMove)
          window.addEventListener('pointerup', onUp)
        })
        state.repaint()
      }

      // 笔记页：把 teach_note 写下的笔记渲染进页面底部的槽位
      React.useEffect(() => {
        const root = stageRef.current
        if (!root) return
        const slot = root.querySelector('.tb-notes-slot')
        if (!slot) return
        const notes = Array.isArray(teach.notes) ? teach.notes : []
        slot.innerHTML = notes.length === 0
          ? '<div class="tb-note-empty">（还没有笔记：老师讲到要点时会写在这里）</div>'
          : notes.map((note, i) => `<div class="tb-note-line"><span class="tb-note-no">${i + 1}.</span><span class="tb-note-text">${escapeText((note && note.text) || '')}</span></div>`).join('')
      }, [view.pageIndex, board, teach.notes, shownCount])

      // Watch the teacher's reply to a quiz or a question.
      React.useEffect(() => {
        if (!quizBusy) return
        const a = teach.lastAssistant
        if (a && a.n > quizBaseRef.current) { setQuizReply(a.text || ''); setQuizBusy(false) }
      }, [quizBusy, teach.lastAssistant])

      React.useEffect(() => {
        if (status !== 'answering') return
        const a = teach.lastAssistant
        if (a && a.n > askBaseRef.current) { setAnswer(a.text || ''); setStatus('answered') }
      }, [status, teach.lastAssistant])

      React.useEffect(() => {
        if (!live || !live.seq || pages.length === 0) return
        handleLive(live)
      }, [liveSeq])
      /** The teacher's next step may arrive while the current audio is still playing: queue it and prefetch its first chunk. */
      function handleLive(info) {
        const busy = ['quiz', 'game', 'audio', 'asking', 'answering', 'answered', 'hold'].includes(statusRef.current)
        if (activeRef.current || busy) {
          queuedRef.current = info
          try {
            const chunks = splitLiveChunks(info.say || '')
            if (chunks.length > 0) getAudioUrl(chunks[0], voice, rate).catch(() => null)
          } catch {}
          return
        }
        startStep(info)
      }

      function waitEnded(audio, maxMs) {
        return new Promise((resolve) => {
          let done = false
          let live = 0
          const finish = () => {
            if (done) return
            done = true
            audio.removeEventListener('ended', finish)
            audio.removeEventListener('error', finish)
            clearInterval(watch)
            resolve()
          }
          const watch = setInterval(() => {
            if (done || pausedRef.current) return
            live += 300
            if (live >= maxMs) finish()
          }, 300)
          audio.addEventListener('ended', finish)
          audio.addEventListener('error', finish)
        })
      }

      async function startStep(info) {
        const runId = ++runRef.current
        if (pausedRef.current) {
          pausedRef.current = false
          setPaused(false)
          const waiters = pauseWaitersRef.current
          pauseWaitersRef.current = []
          for (const resolve of waiters) { try { resolve() } catch {} }
        }
        const total = pages.length
        let pageIndex = Number(info.pageIndex)
        if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= total) pageIndex = 0
        const blocks = (pages[pageIndex] && Array.isArray(pages[pageIndex].blocks)) ? pages[pageIndex].blocks : []
        const shown = info.shown === null || info.shown === undefined ? blocks.length : Math.max(0, Math.min(blocks.length, Number(info.shown) || 0))
        geoStepTRef.current = info.t === null || info.t === undefined || !Number.isFinite(Number(info.t)) ? null : Number(info.t)
        let pendingTrigger = false
        for (let bi = 0; bi < shown && bi < blocks.length; bi += 1) {
          const b = blocks[bi]
          if (!b) continue
          const key = pageIndex + ':' + bi
          if ((b.type === 'quiz' && !quizDoneRef.current[key]) || (b.type === 'game' && !gameDoneRef.current[key]) || (b.type === 'audio' && !audioDoneRef.current[key])) { pendingTrigger = true; break }
        }
        willContinueRef.current = info.hold !== true && !pendingTrigger
        earlyRef.current = false
        activeRef.current = true
        setView({ pageIndex, shown })
        setShownCount(0)
        setError('')
        setSubtitle('')
        setStatus('loading')
        const audio = audioRef.current
        if (audio) { try { audio.pause() } catch {} audio.removeAttribute('src') }
        const chunks = splitLiveChunks(info.say || '')
        // Synthesize ~30-char chunks one by one, prefetching the next while the current one plays.
        let nextPromise = chunks.length > 0 ? getAudioUrl(chunks[0], voice, rate).catch(() => null) : null
        for (let i = 0; i < chunks.length; i += 1) {
          if (runId !== runRef.current) return
          const chunk = chunks[i]
          setSubtitle(chunk)
          if (i === 0) setShownCount(shown)
          const url = await nextPromise
          if (runId !== runRef.current) return
          nextPromise = i + 1 < chunks.length ? getAudioUrl(chunks[i + 1], voice, rate).catch(() => null) : null
          // Ask the teacher for the next step BEFORE this step's audio ends (last ~2 chunks),
          // so the next sentence is ready the moment the current one stops.
          if (willContinueRef.current && !earlyRef.current && i >= chunks.length - 2) {
            earlyRef.current = true
            postLiveNext(info.seq)
          }
          setStatus('playing')
          if (pausedRef.current) { await waitWhilePaused(); if (runId !== runRef.current) return }
          const estimate = Math.max(1200, (chunk.length / 4.2) * 1000)
          if (url && audio) {
            audio.src = url
            try { audio.currentTime = 0 } catch {}
            let blocked = false
            try { await audio.play() } catch (e) { blocked = true }
            if (runId !== runRef.current) return
            if (blocked) await new Promise(resolve => setTimeout(resolve, estimate))
            else await waitEnded(audio, estimate + 8000)
          } else {
            await new Promise(resolve => setTimeout(resolve, estimate))
          }
        }
        activeRef.current = false
        if (runId !== runRef.current) return
        const queued = queuedRef.current
        queuedRef.current = null
        if (queued) { startStep(queued); return }
        afterStep(info)
      }

      function afterStep(info) {
        const v = viewRef.current
        const page = pages[v.pageIndex] || {}
        const blocks = Array.isArray(page.blocks) ? page.blocks : []
        for (let bi = 0; bi < v.shown && bi < blocks.length; bi += 1) {
          const block = blocks[bi]
          if (!block) continue
          const key = v.pageIndex + ':' + bi
          if (block.type === 'quiz' && !quizDoneRef.current[key]) {
            quizDoneRef.current[key] = true
            quizBaseRef.current = (teach.lastAssistant && teach.lastAssistant.n) || 0
            setQuizChoice(null); setQuizReply(''); setQuizResult(null); setQuizError(''); setQuizBusy(false)
            setQuizState({ pageIndex: v.pageIndex, blockIndex: bi })
            setStatus('quiz')
            return
          }
          if (block.type === 'game' && !gameDoneRef.current[key]) {
            gameDoneRef.current[key] = true
            setGameState({ pageIndex: v.pageIndex, blockIndex: bi })
            setStatus('game')
            return
          }
          if (block.type === 'audio' && !audioDoneRef.current[key]) {
            audioDoneRef.current[key] = true
            playClip(block, info)
            return
          }
        }
        if (info.hold) { setStatus('hold'); return }
        if (willContinueRef.current && earlyRef.current) { setStatus('waiting'); return }
        requestNext(info.seq)
      }

      async function postLiveNext(seq) {
        if (!aliveRef.current || endedRef.current) return
        try {
          const result = await api('live-next', { sessionId: sid, seq })
          if (!aliveRef.current) return
          // 老师正在等学生回答问题（或已下课）：稍后再试，别把提问框冲掉。
          if (result && result.waiting === true) {
            if (retryRef.current) clearTimeout(retryRef.current)
            retryRef.current = setTimeout(() => { if (aliveRef.current) void postLiveNext(seq) }, 2500)
            return
          }
          if (result && result.ignored === true) return
          if (result && result.ok === false) setError(result.message || '与老师通信失败')
        } catch (e) { setError(String(e.message || e)) }
      }

      async function requestNext(seq) {
        setStatus('waiting')
        await postLiveNext(seq)
      }

      /** audio 块：预合成的朗读/对话音频。显示后由学生手动 ▶ 播放 / ⏸ 暂停 / 拖进度条 / 结束；播完按 hold 决定停还是继续。 */
      function fmtTime(sec) {
        const t = Math.max(0, Math.round(Number(sec) || 0))
        return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0')
      }

      function playClip(block, info) {
        const src = String(block.src || '')
        setAudioCaption(String(block.caption || '音频'))
        setStatus('audio')
        setAudioPlaying(false)
        setAudioTime(0)
        setAudioDur(0)
        let finished = false
        const finish = () => {
          if (finished) return
          finished = true
          setAudioPlaying(false)
          setAudioTime(0)
          setAudioDur(0)
          setAudioCaption('')
          clipFinishRef.current = null
          const clip = clipRef.current
          if (clip) { try { clip.pause() } catch {} clipRef.current = null }
          if (info.hold) { setStatus('hold'); return }
          if (willContinueRef.current && earlyRef.current) { setStatus('waiting'); return }
          requestNext(info.seq)
        }
        clipFinishRef.current = finish
        if (src === '') { finish(); return }
        const url = src.startsWith('media:') ? `${ROUTE}/media/${src.slice(6)}` : src
        try {
          const clip = new Audio(url)
          clip.preload = 'auto'
          clipRef.current = clip
          clip.addEventListener('loadedmetadata', () => { if (Number.isFinite(clip.duration)) setAudioDur(clip.duration) })
          clip.addEventListener('durationchange', () => { if (Number.isFinite(clip.duration)) setAudioDur(clip.duration) })
          clip.addEventListener('timeupdate', () => setAudioTime(clip.currentTime || 0))
          clip.addEventListener('play', () => setAudioPlaying(true))
          clip.addEventListener('pause', () => setAudioPlaying(false))
          clip.addEventListener('ended', finish)
          clip.addEventListener('error', finish)
          // 不自动播放：等学生自己点 ▶（可暂停 / 拖进度条 / 点「结束」）
        } catch {
          finish()
        }
      }

      /** 音频片段：▶ 播放 / ⏸ 暂停。 */
      function toggleClipPlay() {
        const clip = clipRef.current
        if (!clip) return
        if (clip.paused || clip.ended) {
          if (clip.ended) { try { clip.currentTime = 0 } catch {} }
          try { const p = clip.play(); if (p && p.catch) p.catch(() => {}) } catch {}
        } else {
          try { clip.pause() } catch {}
        }
      }

      /** 音频片段：拖进度条 seek。 */
      function seekClip(value) {
        const clip = clipRef.current
        if (!clip) return
        const v = Number(value)
        if (!Number.isFinite(v)) return
        try { clip.currentTime = v } catch {}
        setAudioTime(v)
      }

      /** 音频片段：学生点「结束」→ 当作听完，直接走后续流程。 */
      function endClip() {
        const f2 = clipFinishRef.current
        if (f2) f2()
      }

      async function submitQuiz() {
        if (!quizState || quizBusy) return
        const block = (((pages[quizState.pageIndex] || {}).blocks) || [])[quizState.blockIndex] || {}
        const kind = block.kind === 'multi' ? 'multi' : block.kind === 'fill' ? 'fill' : 'single'
        let picked
        if (kind === 'multi') picked = Array.isArray(quizChoice) ? quizChoice.slice().sort((a, b) => a - b) : []
        else if (kind === 'fill') picked = String(quizChoice == null ? '' : quizChoice).trim()
        else picked = quizChoice
        const empty = kind === 'fill' ? picked === '' : (picked === null || picked === undefined || (Array.isArray(picked) && picked.length === 0))
        if (empty) { setQuizError('先作答再提交'); return }
        setQuizBusy(true); setQuizError('')
        quizBaseRef.current = (teach.lastAssistant && teach.lastAssistant.n) || 0
        try {
          const result = await api('quiz-answer', { sessionId: sid, pageIndex: quizState.pageIndex, blockIndex: quizState.blockIndex, answer: picked })
          if (result.ok) {
            if (typeof result.base === 'number') quizBaseRef.current = result.base
            setQuizResult({ correct: typeof result.correct === 'boolean' ? result.correct : null })
          } else { setQuizBusy(false); setQuizError(result.message || '提交失败') }
        } catch (e) { setQuizBusy(false); setQuizError(String(e.message || e)) }
      }

      function resumeAfterQuiz() {
        setQuizState(null); setQuizChoice(null); setQuizReply(''); setQuizBusy(false); setQuizResult(null); setQuizError('')
        const cur = liveRef.current
        if (!cur) { setStatus('waiting'); return }
        if (cur.hold) { setStatus('hold'); return }
        requestNext(cur.seq)
      }

      async function finishGame(score, skipped) {
        const g = gameState
        setGameState(null)
        try {
          await api('game-score', { sessionId: sid, pageIndex: g.pageIndex, blockIndex: g.blockIndex, correct: score.correct, total: score.total, seconds: score.seconds, skipped })
        } catch (e) { setError(String(e.message || e)) }
        const cur = liveRef.current
        if (cur && cur.hold) setStatus('hold')
        else setStatus('waiting')
      }

      function openAsk() {
        runRef.current += 1
        activeRef.current = false
        queuedRef.current = null
        earlyRef.current = false
        if (pausedRef.current) {
          pausedRef.current = false
          setPaused(false)
          const waiters = pauseWaitersRef.current
          pauseWaitersRef.current = []
          for (const resolve of waiters) { try { resolve() } catch {} }
        }
        const audio = audioRef.current
        if (audio) { try { audio.pause() } catch {} }
        setQuestion(''); setAnswer(''); setError('')
        setStatus('asking')
      }

      async function sendAsk() {
        const q = question.trim()
        if (!q) return
        askBaseRef.current = (teach.lastAssistant && teach.lastAssistant.n) || 0
        setStatus('answering')
        setAnswer('')
        try {
          const result = await api('ask', { sessionId: sid, question: q })
          if (result.ok) { if (typeof result.base === 'number') askBaseRef.current = result.base }
          else { setError(result.message || '发送失败'); setStatus('asking') }
        } catch (e) { setError(String(e.message || e)); setStatus('asking') }
      }

      function continueAfterAsk() {
        const queued = queuedRef.current
        if (queued) { queuedRef.current = null; startStep(queued); return }
        setStatus('waiting')
        const cur = liveRef.current
        if (cur) requestNext(cur.seq)
      }

      async function endClass() {
        if (!window.confirm('结束本节课堂，让老师总结并保存进度？')) return
        setBusy('end')
        try {
          const result = await api('end', { sessionId: sid })
          if (result.ok) {
            // 学生手动结束：立刻停声、停止后续 live-next（否则会把老师的提问框冲掉）。
            endedRef.current = true
            runRef.current += 1
            activeRef.current = false
            queuedRef.current = null
            try { if (audioRef.current) audioRef.current.pause() } catch {}
            try { if (clipRef.current) clipRef.current.pause() } catch {}
            setStatus('ended')
            onToast('老师正在总结…')
          } else onToast('结束课堂失败：' + (result.message || '未知错误'))
        } finally { setBusy('') }
      }

      async function toggleTools() {
        try {
          const result = await api('class-tools', { sessionId: sid, allow: !toolsUnlocked })
          if (result.ok) {
            setToolsUnlocked(result.allow === true)
            onToast(result.allow ? '已允许老师使用其他工具（本次课堂）' : '已恢复限制：只允许教学工具')
          }
        } catch (e) { setError(String(e.message || e)) }
      }

      const total = pages.length
      const pageIndex = Math.max(0, Math.min(Math.max(0, total - 1), view.pageIndex || 0))
      const pageHtml = (boardPages[pageIndex] && boardPages[pageIndex].html) || ''
      const quizBlock = status === 'quiz' && quizState
        ? ((((pages[quizState.pageIndex] || {}).blocks) || [])[quizState.blockIndex] || null)
        : null
      const quizKind = quizBlock ? (quizBlock.kind === 'multi' ? 'multi' : quizBlock.kind === 'fill' ? 'fill' : 'single') : 'single'
      const quizOptions = quizBlock && Array.isArray(quizBlock.options) ? quizBlock.options : []
      const quizAnswered = quizBusy || quizReply !== '' || quizResult !== null
      const gameBlock = status === 'game' && gameState
        ? ((((pages[gameState.pageIndex] || {}).blocks) || [])[gameState.blockIndex] || null)
        : null

      const boardHtml = pageHtml
        ? (lesson && lesson.board === 'flow'
            ? h(FlowBoard, { html: pageHtml, innerRef: stageRef, fitKey: shownCount })
            : h(BoardCanvas, { html: pageHtml, innerRef: stageRef }))
        : h('div', { className: 'ai-teach-empty' }, '老师正在翻页…')

      return h(React.Fragment, null,
        h('div', { className: 'ai-teach-board' },
          boardHtml,
          (status === 'waiting' || status === 'loading')
            ? h('div', { className: 'ai-teach-live-wait' }, status === 'loading' ? '老师正在开口…' : '老师在想下一句…')
            : null,
          status === 'hold'
            ? h('div', { className: 'ai-teach-checkin' },
                h('div', { className: 'ai-teach-checkin-title' }, '⏸ 老师停下来等你'),
                subtitle ? h('div', { className: 'ai-teach-checkin-reply' }, subtitle) : null,
                h('div', { className: 'ai-teach-finish-actions' },
                  h('button', { className: 'ai-teach-btn primary', onClick: () => { const cur = liveRef.current; if (cur) requestNext(cur.seq) } }, '继续')))
            : null,
          quizBlock
            ? h('div', { className: 'ai-teach-quiz' },
                h('div', { className: 'ai-teach-quiz-tag' }, '📝 随堂小测 · ' + (quizKind === 'multi' ? '多选' : quizKind === 'fill' ? '填空' : '单选')),
                h('div', { className: 'ai-teach-quiz-stem' }, String(quizBlock.stem || '')),
                quizKind === 'fill'
                  ? h('input', {
                      className: 'ai-teach-input', type: 'text', autoFocus: true,
                      value: quizChoice == null ? '' : String(quizChoice),
                      placeholder: '写下你的答案', disabled: quizAnswered,
                      onChange: e => setQuizChoice(e.target.value),
                      onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) submitQuiz() },
                    })
                  : h('div', { className: 'ai-teach-quiz-opts' },
                      quizOptions.map((option, i) => {
                        const picked = quizKind === 'multi'
                          ? (Array.isArray(quizChoice) && quizChoice.includes(i))
                          : quizChoice === i
                        return h('button', {
                          key: 'qo' + i, type: 'button', disabled: quizAnswered,
                          className: 'ai-teach-quiz-opt' + (picked ? ' is-picked' : ''),
                          onClick: () => setQuizChoice(prev => quizKind === 'multi'
                            ? (Array.isArray(prev) ? (prev.includes(i) ? prev.filter(x => x !== i) : [...prev, i].sort((a, b) => a - b)) : [i])
                            : i),
                        }, h('b', null, String.fromCharCode(65 + i) + '.'), ' ' + String(option))
                      })),
                quizResult && quizResult.correct === true
                  ? h('div', { className: 'ai-teach-quiz-result ok' }, '✓ 答对了' + (quizBlock.explanation ? '：' + String(quizBlock.explanation) : ''))
                  : null,
                quizResult && quizResult.correct === false
                  ? h('div', { className: 'ai-teach-quiz-result bad' }, '✗ 答错了' + (quizBlock.explanation ? '：' + String(quizBlock.explanation) : ''))
                  : null,
                quizBusy ? h('div', { className: 'ai-teach-ask-waiting' }, quizResult ? '老师正在点评…' : '老师正在看你的答案…') : null,
                quizReply ? h('div', { className: 'ai-teach-quiz-reply' }, quizReply) : null,
                quizError ? h('div', { className: 'ai-teach-err' }, quizError) : null,
                h('div', { className: 'ai-teach-finish-actions' },
                  !quizAnswered
                    ? h(React.Fragment, null,
                        h('button', { className: 'ai-teach-btn primary', onClick: submitQuiz, disabled: quizBusy }, '提交答案'),
                        h('button', { className: 'ai-teach-btn ghost', onClick: resumeAfterQuiz }, '跳过'))
                    : h('button', { className: 'ai-teach-btn primary', onClick: resumeAfterQuiz }, '继续上课')))
            : null,
          gameBlock
            ? h('div', { className: 'ai-teach-game-wrap' },
                h(GamePanel, {
                  block: gameBlock,
                  onDone: (score) => { void finishGame(score, false) },
                  onSkip: () => { void finishGame({ correct: 0, total: 0, seconds: 0 }, true) },
                }))
            : null,
          status === 'ended'
            ? h('div', { className: 'ai-teach-checkin' },
                h('div', { className: 'ai-teach-checkin-title' }, '已结束课堂 · 老师正在总结并布置作业…'))
            : null,
          status === 'audio'
            ? h('div', { className: 'ai-teach-audio-clip' },
                h('div', { className: 'ai-teach-audio-clip-title' }, '🔊 ' + (audioCaption || '课文朗读')),
                h('div', { className: 'ai-teach-audio-clip-row' },
                  h('button', { className: 'ai-teach-btn primary', onClick: toggleClipPlay }, audioPlaying ? '⏸ 暂停' : '▶ 播放'),
                  h('input', { className: 'ai-teach-audio-range', type: 'range', min: 0, max: Math.max(0, audioDur), step: 0.1, value: Math.min(audioTime, audioDur || 0), onChange: e => seekClip(Number(e.target.value)) }),
                  h('span', { className: 'ai-teach-audio-time' }, fmtTime(audioTime) + ' / ' + fmtTime(audioDur)),
                  h('button', { className: 'ai-teach-btn', onClick: endClip }, '结束')
                ),
                h('div', { className: 'ai-teach-audio-clip-hint' }, '点 ▶ 播放开始；可暂停、拖进度条；播完自动继续'))
            : null,
          status === 'asking' || status === 'answering' || status === 'answered'
            ? h('div', { className: 'ai-teach-ask' },
                status === 'answered'
                  ? h('div', null,
                      h('div', { className: 'ai-teach-answer-label' }, `${(settingsInfo && settingsInfo.settings && settingsInfo.settings.aiName) || 'AI 老师'} 的回答`),
                      h('div', { className: 'ai-teach-answer-text' }, answer || '（老师没有说话，可以直接继续）'))
                  : null,
                status === 'answering' ? h('div', { className: 'ai-teach-ask-waiting' }, '老师正在思考你的问题…') : null,
                status === 'answering' || status === 'answered'
                  ? h('div', { className: 'ai-teach-ask-row' },
                      h('button', { className: 'ai-teach-btn primary', onClick: continueAfterAsk }, '继续上课'))
                  : h(React.Fragment, null,
                      h('div', { className: 'ai-teach-ask-title' }, '🙋 已暂停，向老师提问'),
                      h('div', { className: 'ai-teach-ask-row' },
                        h('input', {
                          className: 'ai-teach-input', type: 'text', value: question, autoFocus: true,
                          placeholder: '打字提问…',
                          onChange: e => setQuestion(e.target.value),
                          onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) sendAsk() },
                        }),
                        h('button', { className: 'ai-teach-btn primary', onClick: sendAsk, disabled: !question.trim() }, '发送'),
                        h('button', { className: 'ai-teach-btn ghost', onClick: () => { setStatus('waiting'); const cur = liveRef.current; if (cur) requestNext(cur.seq) } }, '取消')),
                      error ? h('div', { className: 'ai-teach-err' }, error) : null))
            : null),
        subtitle && (status === 'playing' || status === 'loading')
          ? h('div', { className: 'ai-teach-subtitle', 'aria-live': 'polite' }, subtitle)
          : null,
        h('div', { className: 'ai-teach-bottom' },
          h('span', { className: 'ai-teach-warn' },
            paused ? '⏸ 已暂停' : status === 'playing' ? '🔊 老师正在讲…' : status === 'loading' ? '老师正在开口…' : status === 'waiting' ? '老师在想下一句…' : status === 'hold' ? '⏸ 等你反应' : status === 'quiz' ? '📝 随堂小测' : status === 'game' ? '🎮 互动游戏' : status === 'audio' ? '🔊 课文朗读（点 ▶ 播放）' : ''),
          h('div', { className: 'ai-teach-spacer' }),
          h('button', {
            className: 'ai-teach-btn' + (paused ? ' primary' : ''), onClick: togglePause,
            disabled: !(paused || status === 'playing' || status === 'loading' || status === 'audio'),
            title: '暂停 / 继续语音播报',
          }, paused ? '▶ 继续' : '⏸ 暂停'),
          h('button', {
            className: 'ai-teach-btn', onClick: toggleTools,
            title: '上课期间默认只允许教学工具（teach_step 等）；点此放行其他工具（运行命令 / 上网 / 读写文件）',
          }, toolsUnlocked ? '🔓 已允许其他工具' : '🔒 只允许教学工具'),
          h('button', { className: 'ai-teach-btn', onClick: () => setShowTask(v => !v), title: '学习任务单：下载 PDF / 提交任务（打字·语音·照片）' }, '📋 任务单'),
          h('button', { className: 'ai-teach-btn', onClick: openAsk, disabled: status === 'quiz' || status === 'game' || status === 'audio' || status === 'asking' || status === 'answering' || status === 'ended' }, '🙋 打断·提问'),
          h('button', { className: 'ai-teach-btn danger', onClick: endClass, disabled: busy === 'end' }, '结束课堂')),
        error && status !== 'asking' ? h('div', { className: 'ai-teach-err' }, error) : null,
        showTask ? h(TaskSheetPanel, { sid, teach, onToast, onClose: () => setShowTask(false) }) : null)
    }

    function PrepView(props) {
      const { sid, teach, board, settingsInfo, onToast, onClose, suspended } = props
      const lesson = teach.lesson || {}
      const pages = Array.isArray(lesson.pages) ? lesson.pages : []
      const boardPages = board && Array.isArray(board.pages) ? board.pages : []
      const [pageIndex, setPageIndex] = React.useState(0)
      const [feedback, setFeedback] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [playing, setPlaying] = React.useState(false)
      const [ending, setEnding] = React.useState(false)
      const [forced, setForced] = React.useState(false)
      const [waitLong, setWaitLong] = React.useState(false)

      React.useEffect(() => {
        setPageIndex(0); setPlaying(false); setFeedback(''); setError(''); setEnding(false); setForced(false); setWaitLong(false)
      }, [teach.lessonAt, teach.prepRevision])

      const needCheck = React.useMemo(() => pages.map((page, i) => {
        const blocks = Array.isArray(page.blocks) ? page.blocks : []
        return blocks.some(b => b && ['formula', 'svg', 'image', 'video', 'quiz', 'game', 'geo'].includes(b.type)) ? i : -1
      }).filter(i => i >= 0), [lesson.lessonAt])

      const checked = teach.checked || {}
      const doneCount = needCheck.filter(i => checked[i] === teach.prepRevision).length
      const allChecked = doneCount === needCheck.length || needCheck.length === 0
      const canStart = allChecked || forced

      React.useEffect(() => {
        if (allChecked) { setWaitLong(false); return undefined }
        const timer = setTimeout(() => setWaitLong(true), 15000)
        return () => clearTimeout(timer)
      }, [allChecked, needCheck.length, teach.lessonAt])

      async function sendFeedback() {
        if (!feedback.trim()) return
        setBusy('feedback'); setError('')
        try {
          const result = await api('confirm', { sessionId: sid, kind: 'prep-feedback', text: feedback.trim() })
          if (result.ok) setFeedback(''); else setError(result.message || '提交失败')
        } finally { setBusy('') }
      }
      async function exportPdf() {
        setBusy('export')
        try {
          const result = await api('export-pdf', { sessionId: sid })
          onToast(result.ok ? `已导出 PDF：${result.path}` : `导出失败：${result.message}`)
        } finally { setBusy('') }
      }
      async function exportPack() {
        setBusy('pack')
        try {
          const result = await api('export-pack', { sessionId: sid })
          onToast(result.ok ? `已导出备课到桌面：${result.name}（讲稿 .md 同名）` : `导出失败：${result.message}`)
        } finally { setBusy('') }
      }
      async function endClass() {
        if (!window.confirm('结束本节课堂，让老师总结并保存进度？')) return
        setBusy('end'); setError('')
        try {
          const result = await api('end', { sessionId: sid })
          if (result.ok) { setEnding(true); setPlaying(false) }
          else setError(result.message || '结束课堂失败')
        } finally { setBusy('') }
      }

      if (ending) {
        return h(React.Fragment, null,
          h('div', { className: 'ai-teach-board' },
            h('div', { className: 'ai-teach-empty' }, '老师正在总结本课并保存进度…')),
          h('div', { className: 'ai-teach-bottom' },
            h('div', { className: 'ai-teach-spacer' }),
            h('button', { className: 'ai-teach-btn primary', onClick: onClose }, '关闭课堂')))
      }

      async function startLiveClass() {
        setError('')
        setPlaying(true)
        try {
          const result = await api('live-start', { sessionId: sid })
          if (!result.ok) { setPlaying(false); setError(result.message || '开始上课失败') }
        } catch (e) { setPlaying(false); setError(String(e.message || e)) }
      }

      if (playing) {
        return h(React.Fragment, null,
          h('div', { className: 'ai-teach-board' },
            h('div', { className: 'ai-teach-empty' }, '老师正在开口…（现场讲课，马上开始）')),
          h('div', { className: 'ai-teach-bottom' },
            h('div', { className: 'ai-teach-spacer' }),
            h('button', { className: 'ai-teach-btn primary', onClick: onClose }, '关闭课堂')))
      }

      const pageHtml = (boardPages[pageIndex] && boardPages[pageIndex].html) || ''
      const banner = needCheck.length > 0 && !allChecked
        ? h('div', { className: 'ai-teach-check-banner' },
            waitLong
              ? `老师还没有完成公式/图表检查（${doneCount}/${needCheck.length}）——可以继续等，或点「跳过检查」直接开始`
              : `老师正在逐页检查公式/图表（${doneCount}/${needCheck.length}）…检查通过后就能开始上课`)
        : null

      return h(React.Fragment, null,
        h('div', { className: 'ai-teach-board' },
          pageHtml
            ? (teach.lesson && teach.lesson.board === 'flow'
                ? h(FlowBoard, { html: pageHtml, fitKey: 0 })
                : h(BoardCanvas, { html: pageHtml, static: true }))
            : h('div', { className: 'ai-teach-empty' }, '老师正在写板书…'),
          banner),
        h('div', { className: 'ai-teach-bottom' },
          h('input', {
            className: 'ai-teach-input ai-teach-prep-feedback', placeholder: '对板书有意见？告诉老师',
            value: feedback, onChange: e => setFeedback(e.target.value),
          }),
          h('button', { className: 'ai-teach-btn', onClick: sendFeedback, disabled: busy === 'feedback' || !feedback.trim() }, busy === 'feedback' ? '发送中…' : '提意见'),
          h('div', { className: 'ai-teach-spacer' }),
          h('div', { className: 'ai-teach-pager' },
            h('button', { className: 'ai-teach-btn', onClick: () => setPageIndex(i => Math.max(0, i - 1)), disabled: pageIndex <= 0 }, '‹ 上一页'),
            h('span', { className: 'ai-teach-page-no' }, `${pageIndex + 1} / ${pages.length}`),
            h('button', { className: 'ai-teach-btn', onClick: () => setPageIndex(i => Math.min(pages.length - 1, i + 1)), disabled: pageIndex >= pages.length - 1 }, '下一页 ›')),
          h('button', { className: 'ai-teach-btn', onClick: exportPdf, disabled: busy === 'export' }, busy === 'export' ? '导出中…' : '⬇ 导出 PDF'),
          h('button', { className: 'ai-teach-btn', onClick: exportPack, disabled: busy === 'pack' }, busy === 'pack' ? '导出中…' : '⬇ 导出备课'),
          waitLong && !allChecked
            ? h('button', {
                className: 'ai-teach-btn ghost',
                onClick: () => { if (window.confirm('还有页面没经过老师的公式/图表检查，确定直接开始上课吗？')) setForced(true) },
              }, '跳过检查')
            : null,
          h('button', { className: 'ai-teach-btn danger', onClick: endClass, disabled: busy === 'end' }, '结束课堂'),
          h('button', {
            className: 'ai-teach-btn primary', onClick: startLiveClass, disabled: !canStart,
            title: canStart ? '开始上课（现场讲课）' : '等老师检查完公式/图表',
          }, '▶ 开始上课')),
        error ? h('div', { className: 'ai-teach-err ai-teach-err-bottom' }, error) : null)
    }

    // ------------------------------------------------------------- homework panel
    function HomeworkView(props) {
      const { sid, teach, settingsInfo, onToast } = props
      const hw = teach.homework || {}
      const revision = teach.homeworkRevision
      const checked = teach.homeworkChecked || { question: {}, answer: {} }
      const needQ = Array.isArray(hw.needsCheckQuestion) ? hw.needsCheckQuestion : []
      const needA = Array.isArray(hw.needsCheckAnswer) ? hw.needsCheckAnswer : []
      const doneQ = needQ.filter(i => (checked.question || {})[i] === revision).length
      const doneA = needA.filter(i => (checked.answer || {})[i] === revision).length
      const checkedQ = doneQ === needQ.length
      const checkedA = doneA === needA.length

      const [status, setStatus] = React.useState({ submitted: false, submission: null, grading: null })
      const [files, setFiles] = React.useState([])
      const [text, setText] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')

      async function refreshState() {
        try {
          const result = await api('homework-state', { sessionId: sid })
          if (result && result.ok && result.homework) {
            setStatus({
              submitted: !!result.homework.submitted,
              submission: result.homework.submission || null,
              grading: result.homework.grading || null,
            })
          }
        } catch {}
      }

      React.useEffect(() => { setFiles([]); setText(''); setError(''); setNotice(''); refreshState() }, [hw.courseId, hw.lessonIndex, revision])

      // while waiting for the teacher's grading, refresh the saved state occasionally
      React.useEffect(() => {
        if (!status.submitted || status.grading || teach.homeworkGrading) return undefined
        const timer = setInterval(refreshState, 5000)
        return () => clearInterval(timer)
      }, [status.submitted, status.grading, teach.homeworkGrading])

      const grading = teach.homeworkGrading || status.grading || null
      const submitted = status.submitted || !!grading

      async function download(part) {
        setBusy(part); setError('')
        try {
          const result = await api('homework-pdf', { sessionId: sid, part })
          if (result.ok) onToast(`已导出 ${part === 'answer' ? '答案与解析' : '题目'} PDF：${result.path}`)
          else setError(result.message || '导出失败')
        } catch (e) { setError(String(e.message || e)) }
        finally { setBusy('') }
      }

      function pickFiles(event) {
        const list = Array.from((event.target && event.target.files) || [])
        if (list.length === 0) return
        setFiles(prev => [...prev, ...list].slice(0, 9))
        if (event.target) event.target.value = ''
      }

      function readFile(file) {
        return new Promise((resolve, reject) => {
          const reader = new FileReader()
          reader.onload = () => resolve(String(reader.result || ''))
          reader.onerror = () => reject(new Error('读取图片失败'))
          reader.readAsDataURL(file)
        })
      }

      async function submitHomework() {
        if (busy) return
        setError(''); setBusy('submit'); setNotice('')
        try {
          const images = []
          for (const file of files) {
            if (file.size > 8 * 1024 * 1024) throw new Error(`图片 ${file.name} 超过 8MB，请压缩后再上传`)
            images.push(await readFile(file))
          }
          if (images.length === 0 && text.trim() === '') throw new Error('请上传作业照片，或在线填写答案')
          const result = await api('homework-submit', { sessionId: sid, text, images })
          if (result.ok) {
            setStatus({ submitted: true, submission: { at: result.submittedAt || '', mode: '', imageCount: result.imageCount || 0, text }, grading: null })
            setFiles([]); setText('')
            setNotice('作业已提交，老师正在批改…')
          } else setError(result.message || '提交失败')
        } catch (e) { setError(String(e.message || e)) }
        finally { setBusy('') }
      }

      const verdictLabel = { correct: '✓ 正确', partial: '△ 部分正确', wrong: '✗ 错误', unanswered: '— 未作答' }

      return h('div', { className: 'ai-teach-hw' },
        h('div', { className: 'ai-teach-hw-card' },
          h('div', { className: 'ai-teach-hw-title' }, String(hw.title || '课后作业')),
          hw.subtitle ? h('div', { className: 'ai-teach-hw-sub' }, String(hw.subtitle)) : null,
          hw.instructions ? h('div', { className: 'ai-teach-hw-inst' }, String(hw.instructions)) : null,
          h('div', { className: 'ai-teach-hw-meta' }, `题目 ${hw.questionPages || 0} 页 · 答案与解析 ${hw.answerPages || 0} 页 · A4 竖版`),
          h('div', { className: 'ai-teach-hw-row' },
            h('button', { className: 'ai-teach-btn primary', onClick: () => download('question'), disabled: busy === 'question' || !checkedQ },
              busy === 'question' ? '生成中…' : '⬇ 下载题目 PDF'),
            !checkedQ ? h('span', { className: 'ai-teach-hw-note' }, `老师正在检查作业排版（${doneQ}/${needQ.length}）…`) : null,
            checkedQ ? h('span', { className: 'ai-teach-hw-ok' }, '题目 PDF 已可下载') : null)),
        submitted
          ? h('div', { className: 'ai-teach-hw-card' },
              h('div', { className: 'ai-teach-hw-label' }, '我的作业（已提交）'),
              h('div', { className: 'ai-teach-hw-meta' },
                (status.submission && status.submission.at ? new Date(status.submission.at).toLocaleString('zh-CN') : '')
                + (status.submission && status.submission.imageCount ? ` · ${status.submission.imageCount} 张照片` : '')
                + (status.submission && status.submission.text ? ' · 在线答案' : '')),
              grading
                ? h(React.Fragment, null,
                    grading.summary ? h('div', { className: 'ai-teach-hw-summary' }, String(grading.summary)) : null,
                    ...(Array.isArray(grading.items) ? grading.items : []).map((item, index) =>
                      h('div', { className: 'ai-teach-hw-grade-item', key: 'g' + index },
                        h('span', { className: 'ai-teach-hw-grade-id' }, String(item.id || index + 1)),
                        h('span', { className: 'ai-teach-hw-verdict ' + String(item.verdict || '') }, verdictLabel[item.verdict] || String(item.verdict || '')),
                        h('span', { className: 'ai-teach-hw-comment' }, String(item.comment || '')))))
                : h('div', { className: 'ai-teach-hw-note' }, '老师正在批改，稍等一下…'),
              h('div', { className: 'ai-teach-hw-row' },
                h('button', { className: 'ai-teach-btn primary', onClick: () => download('answer'), disabled: busy === 'answer' || !checkedA },
                  busy === 'answer' ? '生成中…' : '⬇ 下载答案与解析 PDF'),
                !checkedA ? h('span', { className: 'ai-teach-hw-note' }, `老师正在检查答案排版（${doneA}/${needA.length}）…`) : null,
                checkedA ? h('span', { className: 'ai-teach-hw-ok' }, '提交后才能下载（已解锁）') : null))
          : h('div', { className: 'ai-teach-hw-card' },
              h('div', { className: 'ai-teach-hw-label' }, '提交作业'),
              h('div', { className: 'ai-teach-hw-note' }, '做完后：点下面上传作业照片（可多张），或直接把答案写在文本框里（按题号写）。'),
              h('input', { type: 'file', multiple: true, accept: 'image/*', className: 'ai-teach-hw-fileinput', onChange: pickFiles }),
              files.length > 0
                ? h('div', { className: 'ai-teach-hw-files' }, '已选照片：' + files.map(f => `${f.name}（${Math.round(f.size / 1024)}KB）`).join('、'))
                : null,
              h('textarea', {
                className: 'ai-teach-hw-text', value: text,
                placeholder: '或在线填写答案：1. B　2. 3 cm　3. 解：…',
                onChange: e => setText(e.target.value),
              }),
              h('div', { className: 'ai-teach-hw-row' },
                h('button', { className: 'ai-teach-btn primary', onClick: submitHomework, disabled: busy === 'submit' },
                  busy === 'submit' ? '提交中…' : '提交作业'),
                files.length > 0 ? h('button', { className: 'ai-teach-btn ghost', onClick: () => setFiles([]) }, '清空照片') : null,
                notice ? h('span', { className: 'ai-teach-hw-ok' }, notice) : null)),
        error ? h('div', { className: 'ai-teach-hw-err' }, error) : null)
    }

    // --------------------------------------------- Sidebar classroom panel (sidebar.right.pane.tab)
    function TeachPanel(props) {
      const sid = props.sessionId
      const teach = typeof props.useProjection === 'function' ? props.useProjection('aiTeach') : undefined
      const settingsInfo = useStore(settingsStore)
      const [board, setBoard] = React.useState(null)
      const [toast, setToast] = React.useState('')
      const toastTimer = React.useRef(null)
      // 全屏讲课：把整个 AI 课堂面板切成全屏（Esc 退出）
      const sideRef = React.useRef(null)
      const [isFull, setIsFull] = React.useState(false)
      React.useEffect(() => {
        const onFs = () => { try { setIsFull(document.fullscreenElement === sideRef.current) } catch {} }
        document.addEventListener('fullscreenchange', onFs)
        return () => document.removeEventListener('fullscreenchange', onFs)
      }, [])
      const toggleFullscreen = () => {
        const el = sideRef.current
        if (!el) return
        try {
          if (document.fullscreenElement) document.exitFullscreen()
          else if (el.requestFullscreen) el.requestFullscreen()
        } catch {}
      }
      const tabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      const closeTab = () => {
        try {
          if (tabInfo && tabInfo.tab && tabInfo.tab.actions && typeof tabInfo.tab.actions.close === 'function') tabInfo.tab.actions.close()
        } catch {}
      }

      const phase = teach ? teach.phase : 'idle'
      const active = !!(teach && teach.active && phase !== 'idle')

      // settings + exam info (refresh every 30s so the countdown stays fresh)
      React.useEffect(() => {
        let alive = true
        const load = async () => {
          try {
            const result = await api('settings-get', {})
            if (alive && result && result.ok) settingsStore.set({ settings: result.settings, exam: result.exam, voices: result.voices, rates: result.rates })
          } catch {}
        }
        load()
        const timer = setInterval(load, 30000)
        return () => { alive = false; clearInterval(timer) }
      }, [])

      // board HTML for prep / class
      React.useEffect(() => {
        if (!sid || (phase !== 'prep' && phase !== 'live')) return undefined
        let alive = true
        api('board', { sessionId: sid }).then((result) => {
          if (alive && result.ok) setBoard({ pages: result.pages || [], title: result.title, subtitle: result.subtitle, figureHtml: result.figureHtml || '' })
        }).catch(() => {})
        return () => { alive = false }
      }, [sid, phase, teach && teach.lessonAt, teach && teach.prepRevision])

      function showToast(text) {
        setToast(text)
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(''), 6000)
      }

      if (!active) {
        return h('div', { className: 'ai-teach-side is-empty' },
          h('div', { className: 'ai-teach-empty-card' },
            h('div', { className: 'ai-teach-empty-title' }, 'AI 课堂'),
            h('div', { className: 'ai-teach-empty-text' }, '还没有进行中的课堂。在对话输入框输入 /teach 主题 开始上课，板书会在这里显示。')))
      }

      const settings = (settingsInfo && settingsInfo.settings) || {}
      const exam = (settingsInfo && settingsInfo.exam) || {}
      const title = (phase === 'prep' || phase === 'live' || phase === 'ended') && teach.lesson ? teach.lesson.title
        : phase === 'plan' && teach.plan ? teach.plan.title
        : phase === 'homework' && teach.homework ? teach.homework.title
        : (teach.topic || 'AI 课堂')

      return h('div', { className: 'ai-teach-side', ref: sideRef },
        h('div', { className: 'ai-teach-top' },
          h('span', { className: 'ai-teach-badge' }, 'AI 课堂'),
          h('span', { className: 'ai-teach-title' }, String(title || '')),
          exam.label || exam.countdown
            ? h('span', { className: 'ai-teach-exam' },
                exam.label ? h('span', null, exam.label) : null,
                exam.countdown ? h('span', { className: 'ai-teach-countdown' }, exam.countdown) : null)
            : null,
          h('button', { className: 'ai-teach-fsbtn', onClick: toggleFullscreen, title: '全屏讲课（Esc 退出）' }, isFull ? '⤢ 退出全屏' : '⛶ 全屏讲')),
        phase === 'starting'
          ? h('div', { className: 'ai-teach-empty-card' },
              h('div', { className: 'ai-teach-empty-title' }, `${settings.aiName || 'AI 老师'} 正在准备课堂…`),
              h('div', { className: 'ai-teach-empty-text' }, '稍等一下，板书马上出现在这里。'))
          : phase === 'assess'
            ? h(AssessView, { sid, teach, aiName: settings.aiName })
            : phase === 'plan'
              ? h(PlanView, { sid, teach, settingsInfo, aiName: settings.aiName })
              : phase === 'prep'
                ? h(PrepView, { sid, teach, board, settingsInfo, onToast: showToast, onClose: closeTab })
                : phase === 'live'
                  ? h(LivePlayer, { sid, teach, board, settingsInfo, onToast: showToast, onClose: closeTab })
                  : phase === 'ended'
                    ? h('div', null,
                        h('div', { className: 'ai-teach-board' },
                          h('div', { className: 'ai-teach-empty' }, '🎉 已下课 · 老师正在总结并布置作业…')),
                        h('div', { className: 'ai-teach-bottom' },
                          Array.isArray(teach.notes) && teach.notes.length > 0
                            ? h('button', {
                                className: 'ai-teach-btn',
                                onClick: () => {
                                  api('export-notes', { sessionId: sid }).then((result) => {
                                    showToast(result.ok ? (result.message || '已导出笔记 PDF 到桌面') : (result.message || '导出笔记失败'))
                                  })
                                },
                              }, '⬇ 导出笔记')
                            : null,
                          h('div', { className: 'ai-teach-spacer' }),
                          h('button', { className: 'ai-teach-btn primary', onClick: closeTab }, '关闭课堂')))
                  : phase === 'homework'
                    ? h(HomeworkView, { sid, teach, settingsInfo, onToast: showToast })
                    : h('div', { className: 'ai-teach-empty-card' }, h('div', { className: 'ai-teach-empty-text' }, '老师正在准备…')),
        toast ? h('div', { className: 'ai-teach-toast', role: 'status' }, toast) : null)
    }

    function TeachTabTitle(props) {
      const teach = typeof props.useProjection === 'function' ? props.useProjection('aiTeach') : undefined
      const title = teach && teach.active && teach.phase === 'homework' && teach.homework
        ? teach.homework.title
        : teach && teach.active && teach.lesson && teach.lesson.title ? teach.lesson.title : 'AI 课堂'
      return h('span', null, String(title))
    }

    // ============================================================= Settings page
    const VOICE_FALLBACK = [
      { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓 · 女声（推荐）' },
      { id: 'zh-CN-YunxiNeural', name: '云希 · 男声' },
    ]

    function TeachSettings(props) {
      const [data, setData] = React.useState(null)
      const [form, setForm] = React.useState(null)
      const [loadError, setLoadError] = React.useState('')
      const [saving, setSaving] = React.useState(false)
      const [message, setMessage] = React.useState('')
      const [stt, setStt] = React.useState(null)
      const [audition, setAudition] = React.useState('')
      const auditionRef = React.useRef(null)
      const pollRef = React.useRef(null)
      const mountedRef = React.useRef(true)

      async function load() {
        setLoadError('')
        const result = await api('settings-get', {})
        if (result && result.ok) {
          setData(result)
          setForm({ ...result.settings })
        } else {
          setLoadError((result && result.message) || '读取设置失败')
        }
      }

      function stopPolling() {
        if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
      }

      async function refreshStt(enablePoll = true) {
        const result = await api('stt-status', {})
        if (!mountedRef.current) return
        setStt(result)
        stopPolling()
        if (enablePoll && result && result.available && !result.ready && result.phase !== 'failed') {
          pollRef.current = setInterval(async () => {
            const next = await api('stt-status', {})
            if (!mountedRef.current) return
            setStt(next)
            if (next.ready || next.phase === 'failed' || next.available === false) stopPolling()
          }, 2500)
        }
      }

      React.useEffect(() => {
        mountedRef.current = true
        load(); refreshStt()
        return () => { mountedRef.current = false; stopPolling() }
      }, [])

      async function save() {
        if (!form) return
        setSaving(true); setMessage('')
        try {
          const result = await api('settings-set', { patch: form })
          if (result && result.ok) {
            setData(result); setForm({ ...result.settings })
            setMessage('已保存')
            setTimeout(() => { if (mountedRef.current) setMessage('') }, 3000)
          } else setMessage((result && result.message) || '保存失败')
        } finally { setSaving(false) }
      }
      async function prepareStt() {
        const result = await api('stt-prepare', {})
        if (result && result.ok) refreshStt()
        else setMessage((result && result.message) || '准备失败')
      }
      async function cancelStt() {
        const result = await api('stt-cancel', {})
        if (result && result.ok) refreshStt()
        else setMessage((result && result.message) || '取消失败')
      }

      /** 试听当前音色/语速：合成「你好，我是你的AI老师」并播放。 */
      async function auditionVoice() {
        try {
          setAudition('正在合成…')
          if (auditionRef.current) { try { auditionRef.current.pause() } catch {} ; auditionRef.current = null }
          const url = await getAudioUrl('你好，我是你的AI老师', form.voice, form.rate)
          const a = new Audio(url)
          auditionRef.current = a
          a.onended = () => { if (mountedRef.current) setAudition('') }
          await a.play()
          if (mountedRef.current) setAudition('正在试听…（' + form.voice + ' / ' + form.rate + '）')
        } catch (e) {
          if (mountedRef.current) setAudition('试听失败：' + String((e && e.message) || e))
        }
      }

      if (!form) {
        return h('div', { className: 'ai-teach-set' },
          h('h2', null, 'AI 讲课'),
          h('p', { className: loadError ? 'ai-teach-set-err' : 'ai-teach-set-note' }, loadError || '正在读取设置…'),
          loadError
            ? h('div', { className: 'ai-teach-set-actions' }, h('button', { className: 'ai-teach-set-btn', onClick: load }, '重试'))
            : null)
      }

      const voices = (data && data.voices) || VOICE_FALLBACK
      const rates = (data && data.rates) || ['-10%', '+0%', '+10%', '+20%']
      const exam = (data && data.exam) || {}
      const field = (id, label, control) => h('div', { className: 'ai-teach-field' }, h('label', { htmlFor: id }, label), control)
      const bind = (key) => ({ id: 'ai-teach-set-' + key, value: form[key] || '', onChange: e => setForm({ ...form, [key]: e.target.value }) })

      const sttPhaseLabel = !stt ? '' : stt.phase === 'downloading' ? '下载模型' : stt.phase === 'checking' ? '检查模型文件'
        : stt.phase === 'loading' || stt.phase === 'waking' || stt.phase === 'cancelling' ? '加载/准备中' : stt.phase === 'failed' ? '准备失败'
        : stt.phase === 'ready' ? '已就绪' : stt.phase === 'standby' ? '已准备（首次识别自动唤醒）' : stt.phase === 'cancelled' ? '已取消' : '未准备'
      const sttBusy = !!(stt && (stt.phase === 'downloading' || stt.phase === 'checking' || stt.phase === 'loading' || stt.phase === 'waking'))
      const sttPercent = stt && stt.totalBytes > 0 ? Math.floor((stt.completedBytes / stt.totalBytes) * 100) : 0

      return h('div', { className: 'ai-teach-set' },
        h('h2', null, 'AI 讲课'),
        h('p', { className: 'ai-teach-set-note' }, '这些设置对所有会话生效。在对话输入框输入 /teach 主题 开始上课。'),
        field('ai-teach-set-examName', '考试名称', h('input', { type: 'text', placeholder: '例如：期末考试', ...bind('examName') })),
        field('ai-teach-set-examTime', '考试时间', h('input', { type: 'datetime-local', ...bind('examTime') })),
        exam.countdown
          ? h('p', { className: 'ai-teach-set-ok' }, `黑板倒计时预览：${exam.name || '考试'} · ${exam.countdown}`)
          : h('p', { className: 'ai-teach-set-note' }, '设置考试时间后，黑板右上角会显示倒计时。'),
        field('ai-teach-set-goals', '学习目标', h('textarea', { placeholder: '例如：三天内掌握物质的量、摩尔质量与气体摩尔体积的换算', ...bind('goals') })),
        field('ai-teach-set-userName', 'AI 怎么称呼你', h('input', { type: 'text', placeholder: '例如：小明 / 同学', ...bind('userName') })),
        field('ai-teach-set-aiName', '你怎么称呼 AI', h('input', { type: 'text', placeholder: '例如：王老师 / 小化', ...bind('aiName') })),
        field('ai-teach-set-voice', '讲课音色（edge-tts）', h('select', { ...bind('voice') },
          voices.map(v => h('option', { key: v.id, value: v.id }, `${v.name}（${v.id}）`)))),
        field('ai-teach-set-rate', '语速', h('select', { ...bind('rate') },
          rates.map(r => h('option', { key: r, value: r }, r === '+0%' ? '正常（+0%）' : r)))),
        h('div', { className: 'ai-teach-set-actions' },
          h('button', { className: 'ai-teach-set-btn secondary', type: 'button', onClick: auditionVoice }, '🔊 试听'),
          h('span', { className: 'ai-teach-set-note' }, audition || '试听文本：「你好，我是你的AI老师」')),
        h('div', { className: 'ai-teach-set-actions' },
          h('button', { className: 'ai-teach-set-btn', onClick: save, disabled: saving }, saving ? '保存中…' : '保存设置'),
          message ? h('span', { className: message === '已保存' ? 'ai-teach-set-ok' : 'ai-teach-set-err' }, message) : null),
        h('hr', { className: 'ai-teach-set-hr' }),
        h('h2', { className: 'ai-teach-set-h2' }, '语音提问（内置语音识别）'),
        h('p', { className: 'ai-teach-set-note' }, (stt && stt.message) || '正在检查语音识别状态…'),
        sttBusy
          ? h('p', { className: 'ai-teach-set-note' }, `状态：${sttPhaseLabel}${stt.totalBytes > 0 ? `（${sttPercent}%，${Math.round(stt.completedBytes / 1048576)} / ${Math.round(stt.totalBytes / 1048576)} MB）` : ''}`)
          : h('p', { className: 'ai-teach-set-note' }, `状态：${sttPhaseLabel}`),
        h('div', { className: 'ai-teach-set-actions' },
          h('button', {
            className: 'ai-teach-set-btn secondary', onClick: prepareStt,
            disabled: !stt || !stt.available || stt.ready || sttBusy,
          }, stt && stt.ready ? '语音识别已就绪' : sttBusy ? '准备中…' : '下载并准备语音识别模型'),
          sttBusy || (stt && stt.phase === 'failed')
            ? h('button', { className: 'ai-teach-set-btn secondary', onClick: cancelStt }, sttBusy ? '取消准备' : '取消 / 重置')
            : null),
        h('p', { className: 'ai-teach-set-note' }, '语音识别使用本机 SenseVoice 模型（首次准备约 240MB）。准备完成后，课堂上打断提问时可用麦克风说话。'))
    }

    // ============================================================= styles
    const CLIENT_CSS = `
.ai-teach-side{position:relative;height:100%;min-height:0;display:flex;flex-direction:column;background:#0d1711;color:#f3efdd;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;overflow:hidden}
.ai-teach-side *{box-sizing:border-box}
.ai-teach-side.is-empty{align-items:center;justify-content:center}
.ai-teach-empty-card{padding:20px 18px;text-align:center;max-width:340px}
.ai-teach-empty-title{font-size:16px;font-weight:600;color:#ffe9a8;margin-bottom:8px}
.ai-teach-empty-text{font-size:13px;color:#c9c2a8;line-height:1.7}
.ai-teach-warn{font-size:12px;color:#ffd27a;white-space:nowrap}
.ai-teach-top{display:flex;align-items:center;gap:10px;padding:8px 12px;background:#0a130e;border-bottom:1px solid rgba(255,255,255,.08);font-size:13px;color:#d9d3bd;flex:none;min-height:44px}
.ai-teach-badge{padding:2px 8px;border-radius:999px;background:rgba(217,178,95,.2);color:#ffe09a;font-size:12px;font-weight:600;white-space:nowrap}
.ai-teach-title{font-size:14px;font-weight:600;color:#fff2c8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.ai-teach-exam{margin-left:auto;display:flex;gap:10px;align-items:center;white-space:nowrap;color:#d9d3bd;font-size:12px;min-width:0;overflow:hidden;text-overflow:ellipsis}
.ai-teach-fsbtn{margin-left:auto;flex:none;background:transparent;border:1px solid rgba(255,255,255,.18);color:#d9d3bd;border-radius:6px;padding:3px 10px;font-size:12px;cursor:pointer}
.ai-teach-exam + .ai-teach-fsbtn{margin-left:0}
.ai-teach-fsbtn:hover{background:rgba(255,255,255,.08)}
.ai-teach-side:fullscreen{width:100%;height:100%}
.ai-teach-countdown{color:#ffe09a;font-weight:600}
.ai-teach-board{flex:1;min-height:0;position:relative;margin:8px 10px 4px;border:8px solid #6f5230;border-radius:12px;background:#173024;box-shadow:0 8px 24px rgba(0,0,0,.45),inset 0 0 0 1px rgba(255,255,255,.05);overflow:hidden;display:flex}
.ai-teach-canvas{position:relative;flex:1;min-height:0;overflow:hidden;display:flex;align-items:center;justify-content:center;background:#173024}
.ai-teach-scaler{flex:none;width:1440px;height:900px;transform-origin:center center;position:relative}
.ai-teach-scaler .tp-page{width:1440px;height:900px;font-size:29px;border-radius:0}
.ai-teach-flowboard{position:relative;flex:1;min-height:0;overflow:hidden;background:#173024;cursor:grab;touch-action:none;user-select:none;-webkit-user-select:none}
.ai-teach-flowboard:active{cursor:grabbing}
.ai-teach-flowboard img,.ai-teach-flowboard svg{-webkit-user-drag:none;user-select:none}
.ai-teach-flowworld{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform;user-select:none;-webkit-user-select:none}
.tb-block.has-crayon{position:relative}
.tb-block.has-crayon::after{content:'🖍';position:absolute;left:-1.25em;top:-.3em;font-size:.8em;line-height:1;pointer-events:none;animation:tbCrayonFade 1s ease forwards}
@keyframes tbCrayonFade{0%{opacity:0;transform:scale(.7)}20%{opacity:1;transform:none}70%{opacity:1}100%{opacity:0}}
.ai-teach-flowworld .tp-page.tp-flow{font-size:29px;border-radius:0;width:max-content;height:auto}
.ai-teach-flowbtns{position:absolute;right:10px;bottom:10px;display:flex;gap:6px;z-index:6}
.ai-teach-flowbtns .ai-teach-btn{padding:4px 10px;font-size:12px}
.ai-teach-static .tb-block{opacity:1 !important;clip-path:none !important;transition:none !important}
.ai-teach-subtitle{margin:4px 10px 0;padding:7px 12px;border-radius:8px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.09);font-family:system-ui,-apple-system,sans-serif;font-size:13px;line-height:1.65;color:#e9e3cd;max-height:86px;overflow:auto;flex:none}
.ai-teach-subtitle-done{color:#ffe9a8}
.ai-teach-subtitle-rest{color:#a9a48f}
.ai-teach-pinned-figure{position:absolute;right:10px;top:10px;width:min(36%,260px);background:rgba(13,23,17,.93);border:1px solid rgba(255,255,255,.2);border-radius:8px;padding:6px 8px 4px;z-index:4;pointer-events:none;font-family:system-ui,-apple-system,sans-serif}
.ai-teach-pinned-tag{font-size:11px;color:#ffe09a;line-height:1.2;margin-bottom:3px}
.ai-teach-pinned-body .tb-block{opacity:1 !important;clip-path:none !important;transition:none !important}
.ai-teach-pinned-body svg{max-width:100%;max-height:140px;height:auto;width:auto;display:block;margin:0 auto}
.ai-teach-pinned-body .tb-caption{font-size:10px;color:#c9c2a8;margin-top:2px;text-align:center}
.ai-teach-open{display:inline-flex;align-items:center;gap:6px;margin:6px 0 0;padding:5px 12px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;align-self:flex-start}
.ai-teach-open:hover{background:var(--dsw-alias-bg-layer-2)}
.ai-teach-open:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.ai-teach-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#cfc7a8;font-family:${PORTRAIT};font-size:18px;text-align:center;padding:12px}
.ai-teach-bottom{display:flex;align-items:center;gap:6px;padding:8px 10px 10px;font-size:12px;color:#d9d3bd;flex:none;flex-wrap:wrap}
.ai-teach-spacer{flex:1}
.ai-teach-btn{display:inline-flex;align-items:center;gap:5px;padding:6px 12px;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.07);color:#f3efdd;font:inherit;font-size:13px;line-height:18px;cursor:pointer;white-space:nowrap}
.ai-teach-btn:hover:not(:disabled){background:rgba(255,255,255,.14)}
.ai-teach-btn:disabled{opacity:.4;cursor:not-allowed}
.ai-teach-btn:focus-visible,.ai-teach-opt:focus-visible,.ai-teach-pill:focus-visible{outline:2px solid #ffe08a;outline-offset:1px}
.ai-teach-fill:focus-visible,.ai-teach-input:focus-visible{outline:2px solid #ffe08a;outline-offset:1px}
.ai-teach-btn.primary{background:#d9b25f;border-color:#d9b25f;color:#231a08;font-weight:700}
.ai-teach-btn.primary:hover:not(:disabled){background:#e9c779}
.ai-teach-btn.ghost{background:transparent;border-color:transparent}
.ai-teach-btn.danger{border-color:rgba(255,120,100,.45);color:#ffb3a6}
.ai-teach-pager{display:inline-flex;align-items:center;gap:6px}
.ai-teach-page-no{min-width:56px;text-align:center;font-variant-numeric:tabular-nums;color:#ffe9a8}
.ai-teach-err{color:#ff9d8d;font-size:12px}
.ai-teach-err-bottom{padding:0 22px 10px}
.ai-teach-hint{font-size:12px;color:#cfc7a8}
.ai-teach-toast{position:absolute;left:50%;bottom:70px;transform:translateX(-50%);max-width:min(760px,calc(100% - 80px));padding:9px 16px;border-radius:10px;background:rgba(16,28,21,.95);border:1px solid rgba(255,255,255,.18);color:#fff2c8;font-size:13px;box-shadow:0 10px 26px rgba(0,0,0,.45);z-index:20;word-break:break-all}
.ai-teach-check-banner{position:absolute;left:50%;top:14px;transform:translateX(-50%);padding:7px 14px;border-radius:999px;background:rgba(10,19,14,.88);border:1px solid rgba(255,224,138,.4);color:#ffe09a;font-size:12px;z-index:6}
.ai-teach-pill{position:fixed;right:22px;bottom:96px;z-index:2147482900;display:flex;align-items:center;gap:10px;padding:10px 16px;border-radius:999px;background:#1c3a2a;color:#ffe9a8;border:1px solid #3e6a52;font-family:system-ui,-apple-system,sans-serif;font-size:13px;box-shadow:0 8px 24px rgba(0,0,0,.35);cursor:pointer}
.ai-teach-pill.is-static{cursor:default}
.ai-teach-pill-x{border:none;background:transparent;color:#ffe9a8;font-size:16px;cursor:pointer;padding:0 2px;line-height:1}
.ai-teach-assess{position:relative;flex:1;min-height:0;padding:12px 16px 16px;overflow:auto;color:#f3efdd;font-family:${PORTRAIT};background:radial-gradient(120% 90% at 15% 0%,rgba(255,255,255,.06),transparent 60%),linear-gradient(160deg,#22483a 0%,#1b3a2c 55%,#16301f 100%);font-size:15px;border-radius:10px;margin:8px 10px 0}
.ai-teach-assess *{box-sizing:border-box}
.ai-teach-assess-kicker{font-family:system-ui,sans-serif;font-size:12px;letter-spacing:.12em;color:#ffe09a;opacity:.85;margin-bottom:2px}
.ai-teach-assess h2{margin:0 0 4px;font-size:1.5em;color:#ffe9a8;font-weight:normal}
.ai-teach-assess-intro{margin:0 0 10px;font-size:.85em;color:#e6e0c8}
.ai-teach-q{border-left:5px solid rgba(255,233,168,.45);padding:6px 0 8px 16px;margin:14px 0}
.ai-teach-q-stem{font-size:1.15em;margin-bottom:4px}
.ai-teach-q-stem .katex{font-size:1.05em}
.ai-teach-q-image{display:block;max-width:100%;max-height:240px;margin:6px 0 8px;border-radius:8px;background:#fff;border:1px solid rgba(255,255,255,.18)}
.ai-teach-opt .katex{font-size:1.02em}
.ai-teach-q-tag{display:inline-block;margin-left:8px;padding:1px 7px;border-radius:6px;font-family:system-ui,sans-serif;font-size:11px;background:rgba(255,224,138,.2);color:#ffe09a;vertical-align:middle}
.ai-teach-opts{display:flex;flex-direction:column;gap:6px;margin-top:6px}
.ai-teach-opt{display:flex;align-items:flex-start;gap:10px;border:1px solid rgba(240,235,215,.3);border-radius:8px;padding:6px 12px;background:rgba(255,255,255,.04);color:#f3efdd;font:inherit;font-size:.95em;text-align:left;cursor:pointer;line-height:1.4}
.ai-teach-opt:hover:not(:disabled){background:rgba(255,255,255,.1)}
.ai-teach-opt.is-picked{background:rgba(255,224,138,.22);border-color:#ffe08a}
.ai-teach-opt-letter{font-family:system-ui,sans-serif;font-size:.8em;color:#ffe09a;min-width:16px;padding-top:2px}
.ai-teach-fill{width:100%;max-width:560px;margin-top:6px;padding:7px 12px;border-radius:8px;border:1px solid rgba(240,235,215,.4);background:rgba(0,0,0,.22);color:#fff;font-family:inherit;font-size:1em;outline:none}
.ai-teach-fill:focus{border-color:#ffe08a}
.ai-teach-assess-foot{display:flex;align-items:center;gap:12px;margin-top:18px;flex-wrap:wrap;font-family:system-ui,sans-serif}
.ai-teach-teacher-line{margin-top:14px;padding:10px 14px;border-radius:10px;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.1);font-family:system-ui,sans-serif;font-size:13px;line-height:1.7;color:#f3efdd;white-space:pre-wrap}
.ai-teach-teacher-name{color:#ffe09a;font-weight:600;margin-right:4px}
.ai-teach-plan-goals{margin:6px 0 10px;padding-left:1.3em;font-size:.9em}
.ai-teach-plan-lessons{margin:0 0 8px;padding-left:1.5em;font-size:.95em}
.ai-teach-plan-lessons li{margin:4px 0}
.ai-teach-plan-ltitle{color:#fff2c8}
.ai-teach-plan-focus{color:#d8d2b8;font-size:.85em}
.ai-teach-plan-min{font-family:system-ui,sans-serif;font-size:.65em;color:#c9c2a8;margin-left:6px}
.ai-teach-plan-feedback{max-width:360px;flex:1;min-width:180px;padding:6px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.25);background:rgba(0,0,0,.2);color:#fff;font-family:system-ui,sans-serif;font-size:13px}
.ai-teach-prep-feedback{max-width:320px;flex:1;min-width:160px;padding:6px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.22);background:rgba(255,255,255,.07);color:#fff;font-family:system-ui,sans-serif;font-size:13px}
.ai-teach-ask{position:absolute;left:50%;bottom:10px;transform:translateX(-50%);width:min(820px,calc(100% - 20px));background:rgba(13,23,17,.97);border:1px solid rgba(255,255,255,.2);border-radius:14px;padding:12px 14px;box-shadow:0 14px 40px rgba(0,0,0,.55);font-family:system-ui,-apple-system,sans-serif;font-size:13px;color:#f1ecd9;z-index:8}
.ai-teach-ask-title{font-weight:600;color:#ffe09a;margin-bottom:8px}
.ai-teach-ask-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.ai-teach-ask-note{margin-top:8px;font-size:12px;color:#c9c2a8}
.ai-teach-ask-waiting{color:#ffe09a;margin-bottom:8px}
.ai-teach-answer-label{color:#ffe09a;font-weight:600;margin-bottom:4px}
.ai-teach-answer-text{white-space:pre-wrap;line-height:1.75;font-size:14px;margin-bottom:10px}
.ai-teach-input{flex:1;min-width:0;padding:7px 12px;border-radius:8px;border:1px solid rgba(255,255,255,.22);background:rgba(255,255,255,.07);color:#fff;font:inherit;font-size:14px;outline:none}
.ai-teach-input:focus{border-color:#ffe08a}
.ai-teach-finish{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);background:rgba(13,23,17,.96);border:1px solid rgba(255,224,138,.4);border-radius:16px;padding:20px 22px;text-align:center;box-shadow:0 16px 44px rgba(0,0,0,.55);z-index:9;font-family:system-ui,sans-serif;max-width:calc(100% - 20px)}
.ai-teach-finish-title{font-family:${PORTRAIT};font-size:24px;color:#ffe9a8;margin-bottom:12px}
.ai-teach-finish-actions{display:flex;gap:10px;justify-content:center;flex-wrap:wrap}
.ai-teach-checkin{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(640px,calc(100% - 24px));background:rgba(13,23,17,.96);border:1px solid rgba(255,224,138,.45);border-radius:16px;padding:18px 20px;text-align:center;box-shadow:0 16px 44px rgba(0,0,0,.55);z-index:9;font-family:system-ui,sans-serif;display:flex;flex-direction:column;gap:10px}
.ai-teach-checkin-title{font-family:${PORTRAIT};font-size:20px;color:#ffe9a8;line-height:1.45}
.ai-teach-checkin-reply{font-size:13px;line-height:1.75;color:#f3efdd;text-align:left;white-space:pre-wrap;max-height:190px;overflow:auto}
.ai-teach-quiz{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);width:min(680px,calc(100% - 24px));background:rgba(13,23,17,.97);border:1px solid rgba(255,224,138,.5);border-radius:16px;padding:18px 20px;text-align:center;box-shadow:0 16px 44px rgba(0,0,0,.55);z-index:9;font-family:system-ui,sans-serif;display:flex;flex-direction:column;gap:10px}
.ai-teach-quiz-tag{font-size:12px;color:#ffd97a}
.ai-teach-quiz-stem{font-size:16px;color:#fff6dc;line-height:1.5}
.ai-teach-quiz-opts{display:flex;flex-direction:column;gap:6px;align-items:stretch}
.ai-teach-quiz-opt{display:flex;gap:6px;align-items:center;text-align:left;padding:8px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.06);color:#f3efdd;font:inherit;font-size:13px;cursor:pointer}
.ai-teach-quiz-opt b{color:#ffe9a8}
.ai-teach-quiz-opt:hover:not(:disabled){background:rgba(255,255,255,.12)}
.ai-teach-quiz-opt.is-picked{border-color:#ffd97a;background:rgba(255,233,168,.18)}
.ai-teach-quiz-opt:disabled{opacity:.75;cursor:default}
.ai-teach-quiz-result{font-size:13px;line-height:1.6;text-align:left}
.ai-teach-quiz-result.ok{color:#9fe0a8}
.ai-teach-quiz-result.bad{color:#ffb3a6}
.ai-teach-quiz-reply{font-size:13px;line-height:1.75;color:#f3efdd;text-align:left;white-space:pre-wrap;max-height:160px;overflow:auto}
.ai-teach-live-wait{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);background:rgba(10,20,15,.85);border:1px solid rgba(255,255,255,.14);border-radius:10px;padding:6px 14px;font-size:12px;color:#e8e2cc;z-index:5}
.ai-teach-game-wrap{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;background:rgba(4,10,7,.72);z-index:9;padding:12px}
.ai-teach-audio-clip{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:9;background:rgba(13,23,17,.97);border:1px solid rgba(160,220,180,.5);border-radius:14px;padding:14px 22px;text-align:center;box-shadow:0 16px 44px rgba(0,0,0,.55);font-family:system-ui,sans-serif}
.ai-teach-audio-clip-title{font-size:14px;color:#eafff1}
.ai-teach-audio-clip-hint{font-size:12px;color:#a9c6b8;margin-top:4px}
.ai-teach-audio-clip-row{display:flex;align-items:center;gap:10px;margin-top:10px;justify-content:center;flex-wrap:wrap}
.ai-teach-audio-range{width:220px;accent-color:#7fd0ff;cursor:pointer}
.ai-teach-audio-time{font-size:12px;color:#cfe6d9;min-width:70px;text-align:left;font-variant-numeric:tabular-nums}
.ai-teach-game{width:min(880px,100%);height:min(600px,100%);display:flex;flex-direction:column;gap:8px;background:rgba(13,23,17,.98);border:1px solid rgba(127,208,255,.45);border-radius:14px;padding:12px;box-shadow:0 16px 44px rgba(0,0,0,.55);font-family:system-ui,sans-serif}
.ai-teach-game-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.ai-teach-game-title{font-size:13px;color:#dff1ff}
.ai-teach-game-frame{flex:1;width:100%;border:0;border-radius:10px;background:#0a1712}
.ai-teach-hw{flex:1;min-height:0;overflow:auto;padding:12px 12px 18px;display:flex;flex-direction:column;gap:12px;color:#f3efdd;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;font-size:13px}
.ai-teach-hw *{box-sizing:border-box}
.ai-teach-hw-card{border:1px solid rgba(255,255,255,.14);background:rgba(255,255,255,.05);border-radius:10px;padding:12px;display:flex;flex-direction:column;gap:9px}
.ai-teach-hw-title{font-family:${PORTRAIT};font-size:20px;color:#ffe9a8;line-height:1.35}
.ai-teach-hw-sub{font-size:12px;color:#c9c2a8}
.ai-teach-hw-inst{font-size:12px;color:#d9d3bd;line-height:1.65;white-space:pre-wrap}
.ai-teach-hw-meta{font-size:12px;color:#a9a48f}
.ai-teach-hw-label{font-size:12px;color:#ffe09a;font-weight:600}
.ai-teach-hw-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.ai-teach-hw-note{font-size:12px;color:#ffe09a}
.ai-teach-hw-ok{font-size:12px;color:#9fe0a8}
.ai-teach-hw-err{color:#ffb3a6;font-size:12px}
.ai-teach-hw-files{font-size:12px;color:#c9c2a8;line-height:1.6;word-break:break-all}
.ai-teach-hw-fileinput{font-size:12px;color:#e9e3cd;max-width:100%}
.ai-teach-hw-text{width:100%;min-height:88px;resize:vertical;border-radius:8px;border:1px solid rgba(255,255,255,.22);background:rgba(255,255,255,.07);color:#fff;font:inherit;font-size:13px;line-height:1.6;padding:8px 10px;outline:none}
.ai-teach-hw-text:focus{border-color:#ffe08a}
.ai-teach-hw-summary{font-size:12px;line-height:1.75;color:#f3efdd;white-space:pre-wrap}
.ai-teach-hw-grade-item{display:flex;gap:8px;align-items:flex-start;padding:7px 0;border-top:1px dashed rgba(255,255,255,.14)}
.ai-teach-hw-grade-id{flex:none;min-width:24px;color:#ffe9a8;font-weight:600}
.ai-teach-hw-verdict{flex:none;font-weight:700;white-space:nowrap}
.ai-teach-hw-verdict.correct{color:#9fe0a8}
.ai-teach-hw-verdict.partial{color:#ffd27a}
.ai-teach-hw-verdict.wrong{color:#ff9d8c}
.ai-teach-hw-verdict.unanswered{color:#a9a48f}
.ai-teach-hw-comment{flex:1;min-width:0;line-height:1.6;color:#e9e3cd;white-space:pre-wrap}
.ai-teach-set{max-width:720px;padding:6px 2px 28px;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--dsw-alias-label-primary);font-size:13px}
.ai-teach-set h2{font-size:16px;font-weight:600;margin:0 0 4px}
.ai-teach-set-h2{margin-top:6px}
.ai-teach-set-note{margin:0 0 14px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.ai-teach-set-hr{border:none;border-top:1px solid var(--dsw-alias-border-l1);margin:20px 0 16px}
.ai-teach-field{display:flex;flex-direction:column;gap:5px;margin-bottom:13px}
.ai-teach-field label{font-size:12px;color:var(--dsw-alias-label-secondary)}
.ai-teach-field input,.ai-teach-field textarea,.ai-teach-field select{padding:7px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}
.ai-teach-field textarea{min-height:70px;resize:vertical}
.ai-teach-set-actions{display:flex;align-items:center;gap:10px;margin-top:6px;flex-wrap:wrap}
.ai-teach-set-btn{padding:7px 16px;border-radius:8px;border:1px solid transparent;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base);font:inherit;font-size:13px;cursor:pointer}
.ai-teach-set-btn:hover:not(:disabled){opacity:.88}
.ai-teach-set-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.ai-teach-set-btn:disabled{opacity:.5;cursor:not-allowed}
.ai-teach-set-btn.secondary{background:transparent;border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}
.ai-teach-set-ok{color:var(--dsw-alias-state-success-primary);font-size:12px}
.ai-teach-set-err{color:var(--dsw-alias-state-error-primary);font-size:12px}
`

    function installStyles() {
      const created = []
      const addLink = (id, href) => {
        const old = document.getElementById(id)
        if (old) {
          if (old.getAttribute('href') === href) return
          try { old.remove() } catch {}
        }
        const el = document.createElement('link')
        el.id = id; el.rel = 'stylesheet'; el.href = href
        document.head.appendChild(el); created.push(el)
      }
      addLink('ai-teach-katex-css', ROUTE + '/assets/katex/katex.min.css')
      // 加 ?v=<BUILD_TAG>：插件热重载后，页面里 <link> 已存在但样式是旧版 —— 换 URL 才会重新取最新 board.css
      addLink('ai-teach-board-css', ROUTE + '/board.css?v=' + BUILD_TAG)
      let style = document.getElementById('ai-teach-client-css')
      if (!style) {
        style = document.createElement('style')
        style.id = 'ai-teach-client-css'
        document.head.appendChild(style)
        created.push(style)
      }
      if (style.textContent !== CLIENT_CSS) style.textContent = CLIENT_CSS
      return () => { for (const el of created) { try { el.remove() } catch {} } }
    }

    // ============================================================= plugin entry
    return {
      inject: ['slots', 'sidebarRight', 'sidebarRightTabs'],
      apply(ctx) {
        sidebarRightService = ctx.sidebarRight || null
        ctx.effect(() => installStyles(), 'ai-teach: styles')
        ctx.effect(() => ctx.sidebarRightTabs.register({
          id: '@local/dsh-ai-teach', kind: 'ai-teach', title: () => 'AI 课堂',
        }), 'ai-teach: sidebar tab type')
        ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab', key: '@local/dsh-ai-teach',
        }, TeachPanel))
        ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
          name: 'sidebar.right.pane.tab.title', key: '@local/dsh-ai-teach',
        }, TeachTabTitle))
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'ai-teach-bridge', order: 900,
        }, TeachBridge))
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'ai-teach', order: 60, label: () => 'AI 讲课',
        }, TeachSettings))
      },
    }
  },
})
