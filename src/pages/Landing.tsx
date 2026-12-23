import { useState, useEffect, useRef, useCallback } from 'react'
import { motion } from 'framer-motion'
import { Link, useNavigate } from 'react-router-dom'
import {
  ArrowRight, BarChart2, BookOpen, ClipboardCheck, ClipboardList, FileDown, Link2, Send,
  Smartphone, Star, Table2, Trophy,
} from 'lucide-react'
import { AlayaMark } from '@/components/AlayaMark'
import { cn } from '@/lib/utils'

const EASE = [0.16, 1, 0.3, 1] as const

/* ─────────────────────────────────────────────────────────────────────────
   Landing page
   ───────────────────────────────────────────────────────────────────────── */

export default function Landing() {
  return (
    <div className="bg-midnight-sky-900 text-white">
      {/* Nav lives outside overflow-hidden so sticky works correctly */}
      <Nav />
      <main className="relative overflow-hidden">
        <GradientOrbs />

        {/* Subtle grid texture */}
        <div
          className="pointer-events-none absolute inset-0 opacity-[0.04]"
          style={{
            backgroundImage:
              'linear-gradient(to right, white 1px, transparent 1px), linear-gradient(to bottom, white 1px, transparent 1px)',
            backgroundSize: '64px 64px',
          }}
        />

        <Hero />
        <HowItWorks />
        <WhatYouCanRun />
        <FooterStrip />
      </main>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Nav
   ───────────────────────────────────────────────────────────────────────── */

function Nav() {
  return (
    <header className="sticky top-0 z-20 overflow-hidden border-b border-white/5 bg-midnight-sky-900/80 backdrop-blur-md">
      {/* Shimmer */}
      <motion.div
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-0 w-1/2"
        style={{ background: 'linear-gradient(105deg, transparent 0%, rgba(255,255,255,0.13) 50%, transparent 100%)' }}
        animate={{ x: ['-100%', '200%'] }}
        transition={{ duration: 1.8, ease: [0.4, 0, 0.2, 1], repeat: Infinity, repeatDelay: 7, delay: 2 }}
      />
      <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 px-5 py-3 sm:px-10 sm:py-4">
        <Link to="/" className="shrink-0">
          <AlayaMark className="text-white" />
        </Link>
        <div className="flex items-center gap-8">
          {/* Plain links on wide screens; on smaller ones they're in the hero and the footer */}
          <nav className="hidden items-center gap-7 text-sm font-light text-white/70 lg:flex">
            <a href="#how" className="transition hover:text-white">How it works</a>
            <a href="#run" className="transition hover:text-white">What you can run</a>
            <Link to="/guide" className="transition hover:text-white">User Guide</Link>
          </nav>
          {/* Both buttons stay visible on phones: people joining, and hosts going to their decks */}
          <div className="flex items-center gap-2 sm:gap-2.5">
            <Link
              to="/join"
              className="rounded-full border border-white/30 bg-white/5 px-3.5 py-2 text-[13px] font-semibold text-white transition-all hover:border-white/50 hover:bg-white/10 sm:px-4 sm:text-sm"
            >
              Join
            </Link>
            <Link
              to="/decks"
              className="rounded-full bg-hot-pink px-3.5 py-2 text-[13px] font-semibold text-white shadow-[0_0_14px_-4px] shadow-hot-pink/60 transition-all hover:scale-[1.02] hover:shadow-[0_0_20px_-2px] hover:shadow-hot-pink/70 sm:px-4 sm:text-sm"
            >
              My Decks
            </Link>
          </div>
        </div>
      </div>
    </header>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Hero
   ───────────────────────────────────────────────────────────────────────── */

/* ── Shader background — animated plasma lines in Alaya brand colours ──────
   Opaque dark canvas so lines have full contrast and glow like neon. */
function ShaderBg() {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const gl = canvas.getContext('webgl')
    if (!gl) return

    const vsSource = `
      attribute vec4 aVertexPosition;
      void main() { gl_Position = aVertexPosition; }
    `

    const fsSource = `
      precision highp float;
      uniform vec2 iResolution;
      uniform float iTime;

      const float overallSpeed    = 0.2;
      const float gridSmoothWidth = 0.015;
      const float scale           = 5.0;
      const float minLineWidth    = 0.01;
      const float maxLineWidth    = 0.15;
      const float lineSpeed       = 1.0  * overallSpeed;
      const float lineAmplitude   = 1.0;
      const float lineFrequency   = 0.2;
      const float warpSpeed       = 0.2  * overallSpeed;
      const float warpFrequency   = 0.5;
      const float warpAmplitude   = 1.0;
      const float offsetFrequency = 0.5;
      const float offsetSpeed     = 1.33 * overallSpeed;
      const float minOffsetSpread = 0.6;
      const float maxOffsetSpread = 2.0;
      const int   linesPerGroup   = 16;

      #define drawCircle(pos,radius,coord) smoothstep(radius+gridSmoothWidth,radius,length(coord-(pos)))
      #define drawSmoothLine(pos,hw,t)     smoothstep(hw,0.0,abs(pos-(t)))
      #define drawCrispLine(pos,hw,t)      smoothstep(hw+gridSmoothWidth,hw,abs(pos-(t)))

      float random(float t) {
        return (cos(t) + cos(t*1.3+1.3) + cos(t*1.4+1.4)) / 3.0;
      }
      float plasmaY(float x, float hFade, float offset) {
        return random(x*lineFrequency + iTime*lineSpeed) * hFade * lineAmplitude + offset;
      }

      void main() {
        vec2 uv    = gl_FragCoord.xy / iResolution.xy;
        vec2 space = (gl_FragCoord.xy - iResolution.xy*0.5) / iResolution.x * 2.0 * scale;

        float hFade = 1.0 - (cos(uv.x*6.28)*0.5 + 0.5);
        float vFade = 1.0 - (cos(uv.y*6.28)*0.5 + 0.5);

        space.y += random(space.x*warpFrequency + iTime*warpSpeed)       * warpAmplitude * (0.5+hFade);
        space.x += random(space.y*warpFrequency + iTime*warpSpeed + 2.0) * warpAmplitude * hFade;

        // All lines share one colour — cycles smoothly hot-pink → sky-blue → fresh-green
        vec3 hotPink    = vec3(1.0,   0.0,   0.396);
        vec3 skyBlue    = vec3(0.0,   0.690, 1.0);
        vec3 freshGreen = vec3(0.259, 0.859, 0.400);
        float ct = iTime * 0.22;          // full cycle ≈ 28 s
        float w0 = max(0.0, cos(ct));
        float w1 = max(0.0, cos(ct - 2.094)); // 120° offset
        float w2 = max(0.0, cos(ct - 4.189)); // 240° offset
        vec3 lineColor = (hotPink*w0 + skyBlue*w1 + freshGreen*w2) / (w0+w1+w2+0.001);

        vec3 col = vec3(0.0);

        for (int l = 0; l < linesPerGroup; l++) {
          float fl   = float(l);
          float oTime = iTime * offsetSpeed;
          float oPos  = fl + space.x * offsetFrequency;
          float rand  = random(oPos + oTime) * 0.5 + 0.5;
          float hw    = mix(minLineWidth, maxLineWidth, rand*hFade) * 0.5;
          float offset= random(oPos + oTime*(1.0 + fl/float(linesPerGroup)))
                        * mix(minOffsetSpread, maxOffsetSpread, hFade);
          float lpos  = plasmaY(space.x, hFade, offset);
          float line  = drawSmoothLine(lpos, hw, space.y)*0.5
                      + drawCrispLine(lpos, hw*0.15, space.y);

          float cx = mod(fl + iTime*lineSpeed, 25.0) - 12.0;
          line += drawCircle(vec2(cx, plasmaY(cx, hFade, offset)), 0.01, space) * 4.0;

          col += line * lineColor * rand;
        }

        // Near-black base fading toward midnight-sky-900 (#000079) at the bottom
        // so the hero canvas blends seamlessly into the page below
        vec3 bgBase = mix(vec3(0.02, 0.01, 0.08), vec3(0.04, 0.02, 0.12), uv.x);
        vec3 midnight = vec3(0.0, 0.0, 0.475); // #000079
        float bottomBlend = pow(max(0.0, 1.0 - uv.y * 2.0), 2.0); // smooth in bottom half
        vec3 bg = mix(bgBase, midnight, bottomBlend);

        // Lines at full brightness — hFade naturally keeps them off the side edges
        vec3 lines = clamp(col * hFade, 0.0, 2.0);

        gl_FragColor = vec4(clamp(bg + lines, 0.0, 1.0), 1.0);
      }
    `

    const compileShader = (type: number, src: string) => {
      const s = gl.createShader(type)!
      gl.shaderSource(s, src); gl.compileShader(s)
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        console.warn('Shader error:', gl.getShaderInfoLog(s)); gl.deleteShader(s); return null
      }
      return s
    }

    const vs = compileShader(gl.VERTEX_SHADER,   vsSource)
    const fs = compileShader(gl.FRAGMENT_SHADER, fsSource)
    if (!vs || !fs) return

    const prog = gl.createProgram()!
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return

    const posLoc = gl.getAttribLocation(prog,  'aVertexPosition')
    const resLoc = gl.getUniformLocation(prog, 'iResolution')
    const timLoc = gl.getUniformLocation(prog, 'iTime')

    const buf = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, buf)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW)

    const resize = () => {
      const dpr = window.devicePixelRatio || 1
      canvas.width  = Math.round(canvas.offsetWidth  * dpr)
      canvas.height = Math.round(canvas.offsetHeight * dpr)
      gl.viewport(0, 0, canvas.width, canvas.height)
    }
    const ro = new ResizeObserver(resize)
    ro.observe(canvas)
    resize()

    let rafId = 0
    const t0 = Date.now()
    const render = () => {
      gl.clearColor(0.02, 0.01, 0.08, 1.0); gl.clear(gl.COLOR_BUFFER_BIT)
      gl.useProgram(prog)
      gl.uniform2f(resLoc, canvas.width, canvas.height)
      gl.uniform1f(timLoc, (Date.now() - t0) / 1000)
      gl.bindBuffer(gl.ARRAY_BUFFER, buf)
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)
      gl.enableVertexAttribArray(posLoc)
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      rafId = requestAnimationFrame(render)
    }
    rafId = requestAnimationFrame(render)
    return () => { cancelAnimationFrame(rafId); ro.disconnect() }
  }, [])

  return <canvas ref={canvasRef} className="absolute inset-0 h-full w-full pointer-events-none" />
}

function Hero() {
  return (
    <section className="relative z-10 flex min-h-[calc(100vh-72px)] flex-col items-center justify-center">
      <ShaderBg />

      {/* On phones the code box comes first (most phone visitors are joining),
          then the host buttons. From sm up the page reads in its normal order. */}
      <div className="relative z-10 mx-auto flex w-full max-w-6xl flex-col items-center px-5 pb-20 pt-10 text-center sm:px-10 sm:pt-12">
        <AnimatedHeadline />

        <motion.p
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, delay: 0.65, ease: EASE }}
          className="mt-6 max-w-2xl text-balance text-base font-light leading-relaxed text-white/70 sm:mt-8 sm:text-xl"
        >
          Every person in the room has a question or an answer. Now you can hear all of them, not just the loudest. Polls, quizzes, tests and surveys, free for every Alaya team.
        </motion.p>

        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.7, delay: 0.8, ease: EASE }}
          className="order-2 mt-5 flex w-full flex-col items-center gap-2.5 sm:order-none sm:mt-12 sm:w-auto sm:flex-row sm:gap-5"
        >
          <PrimaryCta to="/decks" className="w-full justify-center sm:w-auto">
            Start Live Poll
          </PrimaryCta>
          <a
            href="#how"
            className="group inline-flex w-full items-center justify-center gap-2 rounded-full border border-white/20 bg-white/5 px-7 py-4 text-base font-medium text-white backdrop-blur-md transition-all hover:scale-[1.02] hover:border-white/40 hover:bg-white/10 sm:w-auto"
          >
            See how it works
          </a>
        </motion.div>

        <JoinCodeBox className="order-1 sm:order-none" />

        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.7, delay: 1.0 }}
          className="order-3 mt-5 lg:hidden sm:order-none"
        >
          <Link to="/guide" className="inline-flex items-center gap-1.5 text-sm text-white/75 transition hover:text-white">
            <BookOpen className="size-4" />
            First time hosting? <span className="font-semibold text-hot-pink">Read the User Guide</span>
          </Link>
        </motion.div>

        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.7, delay: 1.0 }}
          className="order-4 mt-2.5 text-xs font-light tracking-wide text-white/60 sm:order-none sm:mt-6"
        >
          No signup required · Start your first poll in 30 seconds
        </motion.p>

        <HeroMockup className="order-5 sm:order-none" />
      </div>

      {/* Gradient fade — shader bottom already blends to #000079; this overlay seals the join */}
      <div aria-hidden className="pointer-events-none absolute bottom-0 inset-x-0 h-48 z-10 bg-gradient-to-b from-transparent to-[#000079]" />

      {/* Bridge — anchored to hero bottom, pushed below it via translate-y-full.
          Fades from #000079 to transparent so orbs reveal gradually below the hero. */}
      <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 z-20 h-48 translate-y-full bg-gradient-to-b from-[#000079] to-transparent" />

      {/* Scroll hint — above the fade */}
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ delay: 1.4, duration: 0.8 }}
        className="absolute bottom-10 left-1/2 z-20 -translate-x-1/2"
      >
        <motion.div
          animate={{ y: [0, 6, 0] }}
          transition={{ duration: 1.6, repeat: Infinity, ease: 'easeInOut' }}
          className="flex h-8 w-5 items-start justify-center rounded-full border border-white/20 p-1"
        >
          <div className="h-1.5 w-0.5 rounded-full bg-white/40" />
        </motion.div>
      </motion.div>
    </section>
  )
}

const ACCENT_WORDS = ['move', 'energise', 'spark', 'inspire', 'unite']

/* ── Hero mockup — fake MCQ results screen ─────────────────────────────── */
const MCQ_OPTIONS = [
  { label: 'Visionary',     pct: 42, color: 'bg-hot-pink'    },
  { label: 'Collaborative', pct: 28, color: 'bg-sky-blue'    },
  { label: 'Analytical',    pct: 18, color: 'bg-fresh-green' },
  { label: 'Adaptive',      pct: 12, color: 'bg-golden-sun'  },
]

/* ── "Got a code?" — joins straight from the home page ─────────────────────
   Sends people to the Join page with the code filled in, where they add
   their name and go. An empty box just opens the Join page. */
function JoinCodeBox({ className }: { className?: string }) {
  const navigate = useNavigate()
  const [code, setCode] = useState('')
  return (
    <motion.form
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.7, delay: 0.9, ease: EASE }}
      onSubmit={e => { e.preventDefault(); navigate(code ? `/join?code=${code}` : '/join') }}
      className={cn(
        'mt-7 flex w-full flex-col items-stretch gap-2.5 rounded-2xl border border-white/15 bg-white/[0.07] p-4 backdrop-blur-md',
        'sm:mt-8 sm:w-auto sm:flex-row sm:items-center sm:gap-3.5 sm:rounded-full sm:py-1.5 sm:pl-5 sm:pr-1.5',
        className,
      )}
    >
      <label htmlFor="home-join-code" className="flex items-center justify-center gap-2 text-[15px] font-medium text-white sm:text-sm sm:font-normal sm:text-white/80">
        <Smartphone className="size-4 text-sky-blue" />
        Got a code?
      </label>
      <div className="flex items-center gap-2">
        <input
          id="home-join-code"
          value={code}
          onChange={e => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6))}
          placeholder="Enter code"
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="characters"
          spellCheck={false}
          enterKeyHint="go"
          className="min-w-0 flex-1 rounded-full border border-white/15 bg-black/25 px-4 py-3 text-center text-[17px] font-semibold uppercase tracking-[0.22em] text-white outline-none transition placeholder:font-normal placeholder:normal-case placeholder:tracking-[0.06em] placeholder:text-white/40 focus:border-sky-blue/70 sm:w-40 sm:flex-none sm:py-2 sm:text-[15px]"
        />
        <button
          type="submit"
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-sky-blue px-5 py-3 text-[15px] font-semibold text-white transition hover:brightness-110 focus:outline-none focus:ring-2 focus:ring-white/40 sm:px-4 sm:py-2.5 sm:text-sm"
        >
          Join <ArrowRight className="size-4" />
        </button>
      </div>
    </motion.form>
  )
}

function HeroMockup({ className }: { className?: string }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 36 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.9, delay: 1.2, ease: EASE }}
      className={cn('relative mx-auto mt-10 w-full max-w-xl sm:mt-16', className)}
      style={{ perspective: '1200px' }}
    >
      {/* Glow beneath the card */}
      <div aria-hidden className="pointer-events-none absolute inset-x-12 -bottom-6 h-24 rounded-full bg-hot-pink/20 blur-3xl" />

      {/* Tilted card */}
      <div
        className="relative overflow-hidden rounded-2xl border border-white/10 bg-[#06060f]/85 p-5 shadow-[0_32px_64px_-16px_rgba(0,0,0,0.6)] backdrop-blur-xl sm:p-6"
        style={{ transform: 'rotateX(7deg)', transformOrigin: 'bottom center' }}
      >
        {/* Top bar */}
        <div className="mb-5 flex items-center justify-between">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-white/40">
            <span className="size-1.5 animate-pulse rounded-full bg-fresh-green" />
            Live · 47 responses
          </span>
          <span className="text-[11px] text-white/20">Multiple Choice</span>
        </div>

        {/* Question */}
        <p className="mb-5 text-sm font-semibold leading-snug text-white/85">
          Which leadership style describes your team right now?
        </p>

        {/* Animated bars */}
        <div className="flex flex-col gap-3.5">
          {MCQ_OPTIONS.map((opt, i) => (
            <div key={opt.label}>
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <span className="text-white/60">{opt.label}</span>
                <span className="tabular-nums text-white/40">{opt.pct}%</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-white/10">
                <motion.div
                  initial={{ width: 0 }}
                  animate={{ width: `${opt.pct}%` }}
                  transition={{ duration: 1.4, delay: 1.6 + i * 0.18, ease: [0.16, 1, 0.3, 1] }}
                  className={`h-full rounded-full ${opt.color} opacity-90`}
                />
              </div>
            </div>
          ))}
        </div>

        {/* Footer */}
        <div className="mt-5 flex items-center justify-between border-t border-white/5 pt-4">
          <span className="text-[10px] text-white/25">Responses update in real time</span>
          <span className="rounded-md border border-white/10 px-3 py-1 text-[10px] text-white/25">
            Reveal
          </span>
        </div>
      </div>
    </motion.div>
  )
}

/* ── Particle word ── canvas-based particle text effect (adapted from Kain0127 / 21st.dev)
   Particles fly from random positions to form each word, float gently, then scatter
   when the word changes. Colors match the brand gradient. */
interface PWParticle {
  x: number; y: number
  tx: number; ty: number   // target (resting) position
  vx: number; vy: number
  color: string; r: number
  phase: number             // random offset for the floating idle animation
}

function ParticleWord({ wordIndex, words }: { wordIndex: number; words: string[] }) {
  const containerRef  = useRef<HTMLDivElement>(null)
  const canvasRef     = useRef<HTMLCanvasElement>(null)
  const animRef       = useRef<number>(0)
  const particlesRef  = useRef<PWParticle[]>([])
  const stateRef      = useRef<'forming' | 'floating' | 'scattering'>('forming')
  const frameRef      = useRef(0)
  const pendingRef    = useRef<string | null>(null)
  const wordIdxRef    = useRef(wordIndex)
  const sizeRef       = useRef({ w: 0, h: 0, fs: 80, dpr: 1 })

  /* Sample pixel positions from a word rendered with the brand gradient */
  const sampleWord = useCallback((word: string, w: number, h: number, fs: number): PWParticle[] => {
    if (w < 10 || h < 10) return []
    const off = document.createElement('canvas')
    off.width = w; off.height = h
    const ctx = off.getContext('2d')!
    ctx.font = `bold italic ${Math.round(fs)}px Inter, system-ui, sans-serif`
    const textW = ctx.measureText(word).width
    const x0 = w / 2 - textW / 2
    const x1 = w / 2 + textW / 2
    const grad = ctx.createLinearGradient(x0, 0, x1, 0)
    grad.addColorStop(0,   '#ff0065')
    grad.addColorStop(0.5, '#42db66')
    grad.addColorStop(1,   '#00b0ff')
    ctx.fillStyle = grad
    ctx.textAlign = 'center'
    ctx.textBaseline = 'alphabetic'
    ctx.fillText(word, w / 2, Math.round(h * 0.78))
    const { data } = ctx.getImageData(0, 0, w, h)
    const step = Math.max(2, Math.round(w / 350))
    const pts: PWParticle[] = []
    for (let y = 0; y < h; y += step) {
      for (let x = 0; x < w; x += step) {
        const i = (y * w + x) * 4
        if (data[i + 3] > 80) {
          pts.push({
            x: Math.random() * w, y: Math.random() * h,
            tx: x, ty: y,
            vx: (Math.random() - 0.5) * 4,
            vy: (Math.random() - 0.5) * 4,
            color: `rgb(${data[i]},${data[i+1]},${data[i+2]})`,
            r: Math.random() * 2.2 + 1.0,
            phase: Math.random() * Math.PI * 2,
          })
        }
      }
    }
    return pts
  }, [])

  const spawnWord = useCallback((word: string) => {
    const { w, h, fs } = sizeRef.current
    particlesRef.current = sampleWord(word, w, h, fs)
    stateRef.current = 'forming'
    frameRef.current  = 0
  }, [sampleWord])

  /* Scatter current particles when the word changes */
  useEffect(() => {
    if (wordIndex === wordIdxRef.current) return
    wordIdxRef.current = wordIndex
    pendingRef.current = words[wordIndex]
    stateRef.current   = 'scattering'
    frameRef.current   = 0
    const { w, h } = sizeRef.current
    for (const p of particlesRef.current) {
      // Snap to resting position so scatter always bursts cleanly from the text shape
      p.x = p.tx; p.y = p.ty
      const dx = p.x - w / 2, dy = p.y - h / 2
      const d  = Math.sqrt(dx * dx + dy * dy) || 1
      const spd = Math.random() * 7 + 4
      p.vx = (dx / d) * spd + (Math.random() - 0.5) * 4
      p.vy = (dy / d) * spd + (Math.random() - 0.5) * 4
    }
  }, [wordIndex, words])

  /* Animation loop */
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')!

    const loop = () => {
      const { w, h, dpr } = sizeRef.current
      // Scale context to physical pixels so all arc() coordinates stay in CSS pixel space
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, w, h)
      frameRef.current++
      const f = frameRef.current

      if (stateRef.current === 'forming') {
        let done = 0
        for (const p of particlesRef.current) {
          p.vx += (p.tx - p.x) * 0.1
          p.vy += (p.ty - p.y) * 0.1
          p.vx *= 0.7; p.vy *= 0.7
          p.x += p.vx; p.y += p.vy
          if (Math.abs(p.vx) < 0.25 && Math.abs(p.vy) < 0.25) done++
          ctx.fillStyle = p.color
          ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.fill()
        }
        if (done === particlesRef.current.length && f > 15) {
          stateRef.current = 'floating'; frameRef.current = 0
        }
      } else if (stateRef.current === 'floating') {
        // Draw actual gradient text so the settled word is as sharp as the rest of the heading
        const { fs } = sizeRef.current
        const word = words[wordIdxRef.current]
        ctx.font = `bold italic ${Math.round(fs)}px Inter, system-ui, sans-serif`
        const textW = ctx.measureText(word).width
        const grad = ctx.createLinearGradient(w / 2 - textW / 2, 0, w / 2 + textW / 2, 0)
        grad.addColorStop(0,   '#ff0065')
        grad.addColorStop(0.5, '#42db66')
        grad.addColorStop(1,   '#00b0ff')
        ctx.fillStyle = grad
        ctx.textAlign = 'center'
        ctx.textBaseline = 'alphabetic'
        ctx.fillText(word, w / 2, Math.round(h * 0.78))
      } else { /* scattering */
        let alive = 0
        for (const p of particlesRef.current) {
          p.vx *= 0.93; p.vy *= 0.93
          p.x  += p.vx;  p.y  += p.vy
          const spd = Math.sqrt(p.vx * p.vx + p.vy * p.vy)
          if (spd > 0.35 && p.x > -60 && p.x < w + 60 && p.y > -60 && p.y < h + 60) {
            alive++
            ctx.globalAlpha = Math.min(1, spd / 3.5)
            ctx.fillStyle = p.color
            ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.fill()
            ctx.globalAlpha = 1
          }
        }
        if (alive === 0 || f > 55) {
          if (pendingRef.current) { spawnWord(pendingRef.current); pendingRef.current = null }
        }
      }

      animRef.current = requestAnimationFrame(loop)
    }
    animRef.current = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(animRef.current)
  }, [spawnWord])

  /* Resize — canvas tracks container width; inherits h1 font-size via CSS */
  useEffect(() => {
    const container = containerRef.current
    const canvas    = canvasRef.current
    if (!container || !canvas) return
    const ro = new ResizeObserver(() => {
      const dpr = window.devicePixelRatio || 1
      const w  = Math.round(container.getBoundingClientRect().width)
      const fs = parseFloat(getComputedStyle(container).fontSize)  // inherits from h1
      if (!w || !fs) return
      const h = Math.round(fs * 1.1)
      const physW = Math.round(w * dpr)
      const physH = Math.round(h * dpr)
      if (canvas.width === physW && canvas.height === physH) return
      // Physical (retina-sharp) canvas dimensions; CSS size stays at logical pixels
      canvas.width  = physW
      canvas.height = physH
      canvas.style.height = h + 'px'  // override CSS height so it doesn't scale up with DPR
      sizeRef.current = { w, h, fs, dpr }
      spawnWord(words[wordIdxRef.current])
    })
    ro.observe(container)
    return () => ro.disconnect()
  }, [words, spawnWord])

  return (
    <div ref={containerRef} className="w-full leading-none">
      <canvas ref={canvasRef} className="block w-full" />
    </div>
  )
}

function AnimatedHeadline() {
  const [accentIndex, setAccentIndex] = useState(0)
  const [cycling, setCycling]         = useState(false)

  useEffect(() => {
    const t = setTimeout(() => setCycling(true), 1500)
    return () => clearTimeout(t)
  }, [])

  useEffect(() => {
    if (!cycling) return
    const id = setInterval(() => setAccentIndex(i => (i + 1) % ACCENT_WORDS.length), 2800)
    return () => clearInterval(id)
  }, [cycling])

  const line = {
    hidden: { opacity: 0, y: 28, filter: 'blur(8px)' },
    show:   { opacity: 1, y: 0,  filter: 'blur(0px)' },
  }

  return (
    <motion.h1
      initial="hidden"
      animate="show"
      transition={{ staggerChildren: 0.15, delayChildren: 0.1 }}
      className="font-display w-full text-5xl font-semibold leading-[1.1] tracking-[-0.04em] sm:text-7xl md:text-[5.5rem] lg:text-[6.5rem]"
    >
      {/* Line 1 — static */}
      <motion.span
        variants={line}
        transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
        className="block"
      >
        Live polls that
      </motion.span>

      {/* Line 2 — particle cycling word; "people." never moves */}
      <motion.span
        variants={line}
        transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
        className="block"
      >
        <ParticleWord wordIndex={accentIndex} words={ACCENT_WORDS} />
      </motion.span>

      {/* Line 3 — static */}
      <motion.span
        variants={line}
        transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
        className="block"
      >
        people.
      </motion.span>
    </motion.h1>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   How it works — 3-step section
   ───────────────────────────────────────────────────────────────────────── */

const STEPS = [
  {
    number:    '01',
    title:     'Build your session',
    body:      'Upload your slides (PDF, images, HTML or video) or start blank. Add questions anywhere you want the room to respond.',
    color:     'text-sky-blue',
    bg:        'bg-sky-blue/10',
    border:    'border-sky-blue/20',
    spotlight: 'rgba(0,176,255,0.10)',
  },
  {
    number:    '02',
    title:     'Everyone joins on their phone',
    body:      'Show the QR code or 6-letter code on screen. People join in seconds. No app to download, no account.',
    color:     'text-hot-pink',
    bg:        'bg-hot-pink/10',
    border:    'border-hot-pink/20',
    spotlight: 'rgba(255,0,101,0.10)',
  },
  {
    number:    '03',
    title:     'Results appear live',
    body:      'Answers appear on screen as people respond. Show them when you’re ready, then download everything afterwards.',
    color:     'text-fresh-green',
    bg:        'bg-fresh-green/10',
    border:    'border-fresh-green/20',
    spotlight: 'rgba(66,219,102,0.10)',
  },
]

function StepCard({ step, delay }: { step: typeof STEPS[0]; delay: number }) {
  const divRef  = useRef<HTMLDivElement>(null)
  const [spot, setSpot] = useState<{ x: number; y: number } | null>(null)

  return (
    <motion.div
      ref={divRef}
      initial={{ opacity: 0, y: 24 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '-60px' }}
      transition={{ duration: 0.55, delay, ease: [0.16, 1, 0.3, 1] }}
      onMouseMove={(e) => {
        const rect = divRef.current?.getBoundingClientRect()
        if (!rect) return
        setSpot({ x: e.clientX - rect.left, y: e.clientY - rect.top })
      }}
      onMouseLeave={() => setSpot(null)}
      className={`relative overflow-hidden rounded-2xl border ${step.border} ${step.bg} p-6 sm:p-8`}
    >
      {spot && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0"
          style={{
            background: `radial-gradient(circle 200px at ${spot.x}px ${spot.y}px, ${step.spotlight}, transparent 80%)`,
          }}
        />
      )}
      <span className={`mb-3 block font-mono text-3xl font-bold sm:mb-5 sm:text-4xl ${step.color} opacity-40`}>
        {step.number}
      </span>
      <h3 className="mb-3 text-xl font-semibold text-white">{step.title}</h3>
      <p className="text-sm font-light leading-relaxed text-white/60">{step.body}</p>
    </motion.div>
  )
}

function HowItWorks() {
  return (
    <section id="how" className="relative z-10 mx-auto max-w-6xl scroll-mt-20 px-5 pb-16 pt-20 sm:px-10 sm:pb-24 sm:pt-28">
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true, margin: '-80px' }}
        transition={{ duration: 0.6, ease: [0.16, 1, 0.3, 1] }}
        className="mb-10 text-center sm:mb-16"
      >
        <span className="mb-4 inline-block rounded-full border border-white/15 bg-white/5 px-4 py-1.5 text-xs font-medium uppercase tracking-wider text-white/50">
          How it works
        </span>
        <h2 className="text-balance text-[2rem] font-semibold leading-tight tracking-tight text-white sm:text-5xl">
          From zero to live poll in under a minute
        </h2>
      </motion.div>

      <div className="grid gap-3 sm:gap-6 md:grid-cols-3">
        {STEPS.map((step, i) => (
          <StepCard key={step.number} step={step} delay={i * 0.1} />
        ))}
      </div>
    </section>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   What you can run — one card for each kind of activity, each tagged with
   when it happens (before, during or after the show)
   ───────────────────────────────────────────────────────────────────────── */

const CLOUD_WORDS = [
  { text: 'trust',   size: 'text-[28px]', color: 'text-hot-pink',    delay: 0.0,  rotate: '-rotate-1' },
  { text: 'empathy', size: 'text-[21px]', color: 'text-fresh-green', delay: 0.15, rotate: 'rotate-1'  },
  { text: 'vision',  size: 'text-[17px]', color: 'text-sky-blue',    delay: 0.3,  rotate: '-rotate-2' },
  { text: 'courage', size: 'text-sm',     color: 'text-golden-sun',  delay: 0.45, rotate: 'rotate-0'  },
  { text: 'inspire', size: 'text-[23px]', color: 'text-sky-blue',    delay: 0.6,  rotate: 'rotate-2'  },
  { text: 'listen',  size: 'text-[13px]', color: 'text-fresh-green', delay: 0.75, rotate: '-rotate-2' },
  { text: 'growth',  size: 'text-lg',     color: 'text-hot-pink',    delay: 0.9,  rotate: '-rotate-1' },
  { text: 'impact',  size: 'text-[15px]', color: 'text-golden-sun',  delay: 1.05, rotate: 'rotate-1'  },
  { text: 'clarity', size: 'text-base',   color: 'text-fresh-green', delay: 1.2,  rotate: 'rotate-2'  },
]

const POLL_TYPES = ['Multiple choice', 'Word cloud', 'Open answer', 'Rating', 'Ranking']

const LEADERS = [
  { name: 'Priya', pts: '2,840', medal: 'bg-golden-sun' },
  { name: 'Tom',   pts: '2,610', medal: 'bg-[#d6d6e6]' },
  { name: 'Sam',   pts: '2,390', medal: 'bg-[#e0a060]' },
]

const GROUPS = [
  { name: 'Sydney team',   answered: 14, dot: 'bg-fresh-green' },
  { name: 'Brisbane team', answered: 9,  dot: 'bg-sky-blue' },
]

const RESULT_ROWS = [
  ['People',        '14',  '9'],
  ['Test average',  '82%', '76%'],
  ['Survey rating', '4.6', '4.4'],
]

const TONES = {
  green: { border: 'border-fresh-green/20', icon: 'bg-fresh-green/10 text-fresh-green' },
  gold:  { border: 'border-golden-sun/25',  icon: 'bg-golden-sun/10 text-golden-sun' },
  sky:   { border: 'border-sky-blue/20',    icon: 'bg-sky-blue/10 text-sky-blue' },
  pink:  { border: 'border-hot-pink/20',    icon: 'bg-hot-pink/10 text-hot-pink' },
  white: { border: 'border-white/15',       icon: 'bg-white/10 text-white' },
} as const

/** A card: icon + when-tag, title, short text, then a small picture of the
 *  feature. Wide cards put the picture beside the text instead of below it. */
function RunCard({ tone, icon, when, title, body, aside, delay = 0, children }: {
  tone: keyof typeof TONES
  icon: React.ReactNode
  when: string
  title: string
  body: string
  aside?: React.ReactNode
  delay?: number
  children?: React.ReactNode
}) {
  const text = (
    <>
      <div className="mb-4 flex items-center justify-between">
        <span className={cn('inline-flex rounded-xl p-2.5', TONES[tone].icon)}>{icon}</span>
        <span className="rounded-full border border-white/12 px-2.5 py-0.5 text-[11px] font-medium tracking-wide text-white/55">{when}</span>
      </div>
      <h3 className="mb-1.5 text-lg font-semibold text-white">{title}</h3>
      <p className="text-sm font-light leading-relaxed text-white/60">{body}</p>
      {children && <div className="mt-auto pt-5">{children}</div>}
    </>
  )
  return (
    <motion.div
      initial={{ opacity: 0, y: 24 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={{ once: true, margin: '-60px' }}
      transition={{ duration: 0.55, delay, ease: EASE }}
      className={cn(
        'relative flex flex-col overflow-hidden rounded-2xl border bg-white/[0.045] p-5 backdrop-blur-sm sm:p-6',
        TONES[tone].border,
        aside && 'md:col-span-2',
      )}
    >
      {aside ? (
        <div className="grid h-full gap-5 sm:grid-cols-[1fr_1.1fr] sm:gap-7">
          <div className="flex flex-col">{text}</div>
          <div className="flex flex-col justify-center">{aside}</div>
        </div>
      ) : text}
    </motion.div>
  )
}

/** The dark inset panel the small feature pictures sit in */
function MiniPanel({ children }: { children: React.ReactNode }) {
  return <div className="rounded-xl border border-white/[0.08] bg-black/20 p-3.5">{children}</div>
}

function WhatYouCanRun() {
  return (
    <section id="run" className="relative z-10 mx-auto max-w-6xl scroll-mt-20 px-5 pb-20 pt-6 sm:px-10 sm:pb-28">
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true, margin: '-80px' }}
        transition={{ duration: 0.6, ease: EASE }}
        className="mb-8 text-center sm:mb-14"
      >
        <span className="mb-4 inline-block rounded-full border border-white/15 bg-white/5 px-4 py-1.5 text-xs font-medium uppercase tracking-wider text-white/50">
          What you can run
        </span>
        <h2 className="text-balance text-[2rem] font-semibold leading-tight tracking-tight text-white sm:text-5xl">
          One app for the whole session
        </h2>
        <p className="mx-auto mt-3 max-w-xl text-[15px] font-light text-white/60 sm:mt-4 sm:text-lg">
          Before the show, during it and after it.
        </p>
      </motion.div>

      <div className="grid grid-cols-1 gap-3 sm:gap-4 md:grid-cols-2 lg:grid-cols-3">
        <RunCard
          tone="green" icon={<BarChart2 className="size-5" />} when="During" title="Live polls"
          body="Ask a question on the big screen and watch the answers come in. Put them between any of your slides."
          aside={
            <div className="flex min-h-[170px] flex-wrap content-center items-center justify-center gap-x-4 gap-y-1.5 rounded-xl bg-black/20 p-4">
              <p className="mb-1 w-full text-center text-[11px] font-light text-white/35">“What does leadership mean to you?”</p>
              {CLOUD_WORDS.map(w => (
                <motion.span
                  key={w.text}
                  initial={{ opacity: 0, scale: 0.5 }}
                  whileInView={{ opacity: 0.9, scale: 1 }}
                  viewport={{ once: true }}
                  transition={{ duration: 0.45, delay: w.delay, ease: EASE }}
                  className={cn('inline-block font-bold leading-tight', w.size, w.color, w.rotate)}
                >
                  {w.text}
                </motion.span>
              ))}
            </div>
          }
        >
          <div className="flex flex-wrap gap-1.5">
            {POLL_TYPES.map(t => (
              <span key={t} className="rounded-full border border-white/10 bg-white/[0.07] px-3 py-1 text-xs text-white/75">{t}</span>
            ))}
          </div>
        </RunCard>

        <RunCard
          tone="gold" icon={<Trophy className="size-5" />} when="During" title="Live quiz" delay={0.08}
          body="Mark the right answer and it scores points. Faster answers score more, and a leaderboard shows the winners."
        >
          <div className="flex flex-col gap-1.5">
            {LEADERS.map((r, i) => (
              <div key={r.name} className={cn('flex items-center gap-2.5 rounded-xl border px-3 py-2 text-[13px] text-white', i === 0 ? 'border-golden-sun/45 bg-golden-sun/[0.08]' : 'border-white/[0.06] bg-white/5')}>
                <span className={cn('inline-flex size-[22px] items-center justify-center rounded-full text-[11px] font-bold text-midnight-sky-900', r.medal)}>{i + 1}</span>
                {r.name}
                <span className="ml-auto tabular-nums text-white/65">{r.pts}</span>
              </div>
            ))}
          </div>
        </RunCard>

        <RunCard
          tone="sky" icon={<ClipboardCheck className="size-5" />} when="During" title="Self-paced test"
          body="Everyone works through it on their own phone, against a timer. Marked for you, with a leaderboard and answer review."
        >
          <MiniPanel>
            <div className="flex justify-between text-xs text-white/60">
              <span>Question 7 of 24</span>
              <span className="font-semibold tabular-nums text-golden-sun">18:42 left</span>
            </div>
            <div className="mb-2.5 mt-2 h-[5px] overflow-hidden rounded-full bg-white/10"><div className="h-full w-[29%] bg-fresh-green" /></div>
            <div className="rounded-lg border border-fresh-green bg-fresh-green/[0.12] px-2.5 py-1.5 text-[12.5px] text-white">Check the client’s ID</div>
            <div className="mt-1.5 rounded-lg border border-white/12 px-2.5 py-1.5 text-[12.5px] text-white/75">Order the valuation</div>
          </MiniPanel>
        </RunCard>

        <RunCard
          tone="pink" icon={<ClipboardList className="size-5" />} when="During or after" title="Survey" delay={0.08}
          body="Collect feedback in the room or with a link afterwards. Anonymous by default, with must-answer questions."
        >
          <MiniPanel>
            <div className="flex items-center justify-between gap-2 text-[12.5px] text-white/80">
              How useful was today?
              <span className="whitespace-nowrap rounded-full border border-hot-pink/40 px-1.5 py-px text-[10px] text-hot-pink">Must answer</span>
            </div>
            <div className="mb-2.5 mt-1.5 flex gap-1">
              {[0, 1, 2, 3, 4].map(i => (
                <Star key={i} className={cn('size-4', i < 4 ? 'fill-golden-sun text-golden-sun' : 'fill-white/15 text-transparent')} />
              ))}
            </div>
            <div className="text-[12.5px] text-white/80">Anything we could do better?</div>
            <div className="mt-1.5 rounded-lg border border-white/12 px-2.5 py-1.5 text-xs text-white/35">Type your answer…</div>
          </MiniPanel>
        </RunCard>

        <RunCard
          tone="sky" icon={<Send className="size-5" />} when="Before" title="Share before the show" delay={0.16}
          body="Send a link so people answer before the session, group by group. Their answers are waiting when you start."
        >
          <div className="flex items-center gap-2 rounded-lg border border-sky-blue/30 bg-sky-blue/10 px-2.5 py-2 text-xs text-white/80">
            <Link2 className="size-3.5 shrink-0 text-sky-blue" />
            <span className="truncate">alaya-pulse.web.app/p/K7M2QP</span>
            <span className="ml-auto text-[11px] font-semibold text-sky-blue">Copy</span>
          </div>
          {GROUPS.map(g => (
            <div key={g.name} className="mt-2 flex items-center gap-2 text-[12.5px] text-white/80">
              <span className={cn('size-2 rounded-full', g.dot)} />
              {g.name}
              <span className="ml-auto text-xs text-white/50">{g.answered} answered</span>
            </div>
          ))}
        </RunCard>

        <RunCard
          tone="white" icon={<Table2 className="size-5" />} when="After" title="Results you can use"
          body="See every answer by session and by group, and who took part. Download to Word or Excel to share with your team."
          aside={
            <MiniPanel>
              <table className="w-full border-collapse text-[12.5px] text-white">
                <thead>
                  <tr>
                    <th />
                    <th className="px-2 pb-2 text-right text-[11.5px] font-medium text-white/50">Sydney</th>
                    <th className="pb-2 pl-2 text-right text-[11.5px] font-medium text-white/50">Brisbane</th>
                  </tr>
                </thead>
                <tbody>
                  {RESULT_ROWS.map(([label, a, b]) => (
                    <tr key={label} className="border-t border-white/[0.07]">
                      <td className="py-1.5 text-white/70">{label}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums">{a}</td>
                      <td className="py-1.5 pl-2 text-right tabular-nums">{b}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="mt-3 flex gap-2">
                {['Word', 'Excel'].map(f => (
                  <span key={f} className="inline-flex items-center gap-1.5 rounded-lg border border-white/20 px-2.5 py-1.5 text-xs font-medium text-white">
                    <FileDown className="size-3.5" /> {f}
                  </span>
                ))}
              </div>
            </MiniPanel>
          }
        />

        {/* Proof: the biggest live rehearsal (2026-09-22) */}
        <motion.div
          initial={{ opacity: 0, y: 24 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true, margin: '-60px' }}
          transition={{ duration: 0.55, delay: 0.08, ease: EASE }}
          className="relative flex flex-col items-center justify-center overflow-hidden rounded-2xl border border-hot-pink/25 bg-gradient-to-br from-hot-pink/12 to-sky-blue/[0.08] p-6 text-center md:col-span-2 lg:col-span-1"
        >
          <span className="bg-gradient-to-r from-hot-pink via-fresh-green to-sky-blue bg-clip-text text-6xl font-bold leading-none tracking-tighter text-transparent sm:text-7xl">
            320
          </span>
          <span className="mb-2.5 mt-1.5 text-base font-semibold text-white">phones at once</span>
          <p className="max-w-xs text-sm font-light leading-relaxed text-white/60">
            Tested live with a full room. Everyone joins the same way: scan, tap, answer.
          </p>
        </motion.div>
      </div>

      {/* Bottom CTA */}
      <motion.div
        initial={{ opacity: 0, y: 16 }}
        whileInView={{ opacity: 1, y: 0 }}
        viewport={{ once: true }}
        transition={{ duration: 0.6, delay: 0.3, ease: EASE }}
        className="mt-16 flex flex-col items-center gap-4 text-center sm:mt-20"
      >
        <p className="text-base font-light text-white/60 sm:text-lg">Ready to run your next session?</p>
        <PrimaryCta to="/decks" className="w-full justify-center sm:w-auto">
          Go to My Decks
        </PrimaryCta>
      </motion.div>
    </section>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Shared CTA button
   ───────────────────────────────────────────────────────────────────────── */

function PrimaryCta({ to, className, children }: { to: string; className?: string; children: React.ReactNode }) {
  return (
    <Link
      to={to}
      className={cn('group relative inline-flex items-center gap-2 overflow-hidden rounded-full bg-hot-pink px-8 py-4 text-base font-medium text-white shadow-[0_0_32px_-8px] shadow-hot-pink/60 transition-all hover:scale-[1.02] hover:shadow-[0_0_48px_-4px] hover:shadow-hot-pink/80 focus:outline-none focus:ring-2 focus:ring-white/40', className)}
    >
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 -translate-x-full bg-gradient-to-r from-transparent via-white/30 to-transparent transition-transform duration-700 group-hover:translate-x-full"
      />
      <span className="relative inline-flex items-center gap-2">{children}</span>
    </Link>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Gradient orbs
   ───────────────────────────────────────────────────────────────────────── */

function GradientOrbs() {
  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 overflow-hidden">
      <motion.div
        className="absolute -left-32 top-1/4 size-[40rem] rounded-full bg-hot-pink/25 blur-[120px]"
        animate={{ x: [0, 40, -20, 0], y: [0, -30, 20, 0] }}
        transition={{ duration: 22, repeat: Infinity, ease: 'easeInOut' }}
      />
      <motion.div
        className="absolute right-0 top-1/3 size-[36rem] rounded-full bg-sky-blue/25 blur-[120px]"
        animate={{ x: [0, -50, 30, 0], y: [0, 40, -10, 0] }}
        transition={{ duration: 28, repeat: Infinity, ease: 'easeInOut' }}
      />
      <motion.div
        className="absolute bottom-0 left-1/3 size-[32rem] rounded-full bg-fresh-green/20 blur-[120px]"
        animate={{ x: [0, 30, -40, 0], y: [0, -20, 30, 0] }}
        transition={{ duration: 25, repeat: Infinity, ease: 'easeInOut' }}
      />
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Footer strip
   ───────────────────────────────────────────────────────────────────────── */

function FooterStrip() {
  return (
    <footer className="relative z-10 border-t border-white/10">
      {/* Main footer row — logo + links */}
      <div className="mx-auto flex max-w-7xl flex-col items-start gap-5 px-5 py-8 sm:px-10 md:flex-row md:items-center md:justify-between">
        <Link to="/"><AlayaMark className="text-white" /></Link>
        {/* Two columns on phones, one row from md up */}
        <nav className="grid grid-cols-2 gap-x-8 gap-y-3 text-sm font-light text-white/60 md:flex md:items-center md:gap-6">
          <a href="#how"    className="transition hover:text-white">How it works</a>
          <a href="#run"    className="transition hover:text-white">What you can run</a>
          <Link to="/join"  className="transition hover:text-white">Join a session</Link>
          <Link to="/decks" className="transition hover:text-white">My Decks</Link>
          <Link to="/guide" className="transition hover:text-white">User Guide</Link>
        </nav>
      </div>
      {/* Copyright strip */}
      <div className="border-t border-white/5">
        <div className="mx-auto flex max-w-7xl flex-col gap-1 px-5 py-4 text-[11px] font-light text-white/40 sm:flex-row sm:items-center sm:justify-between sm:px-10">
          <span>Built by Alaya · for teams that lead</span>
          <span>© 2026 Alaya</span>
        </div>
      </div>
    </footer>
  )
}
