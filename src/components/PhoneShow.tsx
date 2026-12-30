import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  X, Users, Play, Pause, Square, ChevronLeft, ChevronRight, BarChart2, Eye, EyeOff,
  QrCode, RotateCcw, BookOpen, Smartphone,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { PhoneStageCtx, STAGE_W, STAGE_H } from '@/lib/phoneStage'

/* ─────────────────────────────────────────────────────────────────────────
   The show on a phone. The big screen is drawn on a 1280 × 720 stage and
   shrunk to fit, so it looks exactly like the big screen with nothing cut
   off; buttons sized for thumbs sit around it. Held sideways (the way to
   present to a projector, which shows whatever the phone shows), the
   buttons sit beside the slide and fade away so the room sees only the
   slide. Laptops and big screens never use any of this.
   ───────────────────────────────────────────────────────────────────────── */

export type PhoneIcon = 'play' | 'pause' | 'bars' | 'next' | 'eye' | 'eyeOff' | 'stop'
export type PhoneTone = 'pink' | 'white' | 'gold' | 'good' | 'ghost' | 'danger'
export interface PhoneAction {
  label: string
  /** A one-word label under the round button when the phone is sideways */
  short: string
  icon: PhoneIcon
  tone: PhoneTone
  run: () => void
  disabled?: boolean
  /** Ask first, with these words */
  confirm?: { title: string; body: string; action: string }
}

const ICONS: Record<PhoneIcon, ReactNode> = {
  play:   <Play className="size-[18px] fill-current" />,
  pause:  <Pause className="size-[18px]" />,
  bars:   <BarChart2 className="size-[18px]" />,
  next:   <ChevronRight className="size-5" />,
  eye:    <Eye className="size-[18px]" />,
  eyeOff: <EyeOff className="size-[18px]" />,
  stop:   <Square className="size-4" />,
}
const TONES: Record<PhoneTone, string> = {
  pink:   'bg-hot-pink text-white shadow-[0_8px_22px_-8px] shadow-hot-pink/80',
  white:  'bg-white text-midnight-sky-900',
  gold:   'bg-golden-sun text-midnight-sky-900',
  good:   'bg-fresh-green text-midnight-sky-900',
  ghost:  'border border-white/20 bg-white/[0.07] text-white',
  danger: 'bg-[#e5004f] text-white',
}

/** Keeps the screen awake while the show is on (a dark projector mid-question is no good). */
function useWakeLock() {
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return
    let lock: WakeLockSentinel | null = null
    let gone = false
    const take = async () => {
      try { lock = await navigator.wakeLock.request('screen') } catch { /* not allowed now; try again when visible */ }
    }
    const onVisible = () => { if (!gone && document.visibilityState === 'visible') void take() }
    void take()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      gone = true
      document.removeEventListener('visibilitychange', onVisible)
      lock?.release().catch(() => {})
    }
  }, [])
}

/** The phone's size, and the room the notch takes on each side when it's sideways. */
function usePhoneScreen() {
  const read = () => ({ w: window.innerWidth, h: window.innerHeight })
  const [vp, setVp] = useState(read)
  const [inset, setInset] = useState({ l: 0, r: 0 })
  useEffect(() => {
    const probe = document.createElement('div')
    probe.style.cssText = 'position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right)'
    document.body.appendChild(probe)
    const update = () => {
      setVp(read())
      const cs = getComputedStyle(probe)
      setInset({ l: parseFloat(cs.paddingLeft) || 0, r: parseFloat(cs.paddingRight) || 0 })
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
      probe.remove()
    }
  }, [])
  return { vp, inset }
}

const isHomeScreenApp = () =>
  (typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches)
  || (typeof navigator !== 'undefined' && (navigator as Navigator & { standalone?: boolean }).standalone === true)

export function PhoneShow({
  stage, overlays, preview, real, code, host, viewerCount, inLobby, meta, answered,
  primary, extras, canPrev, prevLabel, onPrev, onNext, onSwipeNext, onExit, onQR, onAskAgain, explanation,
}: {
  /** What the big screen shows — drawn on the stage */
  stage: ReactNode
  /** Windows that open over everything (QR code, End session) */
  overlays: ReactNode
  preview: boolean
  real: boolean
  code: string
  host: string
  viewerCount: number
  inLobby: boolean
  meta: { title: string; sub: string }
  answered: { n: number; of: number } | null
  primary: PhoneAction | null
  extras: PhoneAction[]
  canPrev: boolean
  prevLabel: string
  onPrev: () => void
  onNext: () => void
  /** Swiping left: the next step (in the lobby, starting the show) */
  onSwipeNext: () => void
  onExit: () => void
  onQR: (() => void) | null
  onAskAgain: (() => Promise<void> | void) | null
  explanation?: string
}) {
  useWakeLock()
  const { vp, inset } = usePhoneScreen()
  const portrait = vp.h >= vp.w
  const [sheet, setSheet] = useState<null | 'explanation' | { title: string; body: string; action: string; run: () => void }>(null)

  // Sideways: buttons fade after a few seconds so the projector shows only the slide
  const [shown, setShown] = useState(true)
  const hideTimer = useRef(0)
  const poke = useCallback(() => {
    setShown(true)
    window.clearTimeout(hideTimer.current)
    hideTimer.current = window.setTimeout(() => setShown(false), 4000)
  }, [])
  // Show them for a few seconds whenever the phone is turned sideways
  useEffect(() => { if (!portrait) poke(); return () => window.clearTimeout(hideTimer.current) }, [poke, portrait])
  const controlsOn = portrait || shown || sheet !== null

  // The explanation closes when it goes away (next slide, answer hidden)
  const shownSheet = sheet === 'explanation' && !explanation ? null : sheet

  // Swipe across the slide: left = next, right = previous
  const swipe = useRef<{ x: number; y: number; t: number } | null>(null)
  const swipeHandlers = {
    onPointerDown: (e: React.PointerEvent) => { swipe.current = { x: e.clientX, y: e.clientY, t: Date.now() } },
    onPointerUp: (e: React.PointerEvent) => {
      const s = swipe.current
      swipe.current = null
      if (!s) return
      const dx = e.clientX - s.x, dy = e.clientY - s.y
      if (Date.now() - s.t > 800 || Math.abs(dx) < 50 || Math.abs(dy) > Math.abs(dx) * 0.7) return
      if (dx < 0) onSwipeNext()
      else if (canPrev) onPrev()
    },
  }

  const run = (a: PhoneAction) => {
    if (a.disabled) return
    if (a.confirm) setSheet({ ...a.confirm, run: a.run })
    else a.run()
  }
  const askAgain = onAskAgain && (() => setSheet({
    title: 'Ask this question again?',
    body: 'Everyone’s answers to it are cleared and they can answer again.',
    action: 'Ask again',
    run: () => { void onAskAgain() },
  }))

  // Stage size and place
  const SIDE = 78
  const sideL = SIDE + inset.l, sideR = SIDE + inset.r
  const k = portrait ? vp.w / STAGE_W : Math.min((vp.w - sideL - sideR) / STAGE_W, vp.h / STAGE_H)
  const stageW = STAGE_W * k, stageH = STAGE_H * k
  const stageBox = portrait
    ? { width: vp.w, height: stageH }
    : { left: sideL + (vp.w - sideL - sideR - stageW) / 2, top: (vp.h - stageH) / 2, width: stageW, height: stageH }

  const exitLabel = preview ? 'Close' : 'Exit'
  // The Next arrow is always there; a "Next slide" main button would repeat it
  const mainIsNext = primary?.icon === 'next'

  return (
    <div
      className={cn('fixed inset-0 select-none overflow-hidden bg-[#05051a] text-white', portrait && 'flex flex-col')}
      onPointerDownCapture={portrait ? undefined : poke}
    >
      {/* Upright: Exit, the join code and how many are in, always on top */}
      {portrait && (
        <header className="flex shrink-0 items-center gap-2.5 px-3 pb-2 pt-[max(env(safe-area-inset-top),10px)]">
          <button onClick={onExit} className="flex h-10 items-center gap-1.5 rounded-full border border-white/20 bg-white/[0.08] px-3.5 text-sm font-semibold active:bg-white/15">
            <X className="size-4" />{exitLabel}
          </button>
          <div className="min-w-0 flex-1 text-center leading-tight">
            {preview ? (
              <>
                <p className="text-[15px] font-semibold">Preview</p>
                <p className="truncate text-[11px] text-white/55">Nobody can join, nothing is saved</p>
              </>
            ) : (
              <>
                <p className="font-mono text-[17px] font-bold tracking-[0.2em]">{code}</p>
                <p className="truncate text-[11px] text-white/55">{host}/join</p>
              </>
            )}
          </div>
          {real
            ? <span className="flex h-10 items-center gap-1.5 rounded-full bg-fresh-green/15 px-3 text-sm font-semibold text-[#8ff0a6]"><Users className="size-4" />{viewerCount}</span>
            : <span className="w-[76px]" />}
        </header>
      )}

      {/* The big screen, shrunk to fit — the same element whichever way the phone is held */}
      <div
        className={cn('overflow-hidden bg-black', portrait ? 'relative shrink-0' : 'absolute')}
        style={{ ...stageBox, touchAction: 'pan-y' }}
        {...swipeHandlers}
      >
        <div
          className="absolute left-0 top-0 overflow-hidden bg-midnight-sky-900"
          style={{ width: STAGE_W, height: STAGE_H, transform: `scale(${k})`, transformOrigin: 'top left', containerType: 'size' }}
        >
          <PhoneStageCtx.Provider value={{ scale: k, h: STAGE_H }}>
            {stage}
          </PhoneStageCtx.Provider>
        </div>
      </div>

      {portrait ? (
        /* Upright: the controls below the picture */
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-[max(env(safe-area-inset-bottom),18px)] pt-4">
          <div className="flex items-baseline justify-between gap-3">
            <p className="truncate text-[15px] font-semibold">{meta.title}</p>
            {meta.sub && <p className="shrink-0 truncate text-[13px] text-white/60">{meta.sub}</p>}
          </div>
          {answered && (
            <div className="mt-2.5 rounded-2xl border border-white/10 bg-white/[0.05] px-3.5 py-3">
              <div className="flex items-baseline justify-between text-sm">
                <span>Answered</span>
                <span><b className="text-xl">{answered.n}</b> of {answered.of}</span>
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-white/10">
                <div className="h-full rounded-full bg-fresh-green transition-all" style={{ width: `${answered.of ? Math.min(100, (answered.n / answered.of) * 100) : 0}%` }} />
              </div>
            </div>
          )}
          <div className="mt-3.5 flex flex-col gap-2.5">
            {primary && (
              <button onClick={() => run(primary)} disabled={primary.disabled}
                className={cn('flex h-[52px] items-center justify-center gap-2 rounded-2xl text-base font-semibold transition active:scale-[0.98] disabled:opacity-35', TONES[primary.tone])}>
                {primary.icon !== 'next' && ICONS[primary.icon]}{primary.label}{primary.icon === 'next' && ICONS.next}
              </button>
            )}
            {extras.length > 0 && (
              <div className="flex gap-2.5">
                {extras.map(a => (
                  <button key={a.label} onClick={() => run(a)} disabled={a.disabled}
                    className={cn('flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl text-[15px] font-semibold transition active:scale-[0.98] disabled:opacity-35', TONES[a.tone])}>
                    {ICONS[a.icon]}{a.label}
                  </button>
                ))}
              </div>
            )}
            {!inLobby && (
              <div className="flex gap-2.5">
                <button onClick={onPrev} disabled={!canPrev}
                  className="flex h-12 flex-1 items-center justify-center gap-1.5 rounded-2xl border border-white/20 bg-white/[0.05] text-[15px] font-semibold transition active:scale-[0.98] disabled:opacity-30">
                  <ChevronLeft className="size-5" />{prevLabel}
                </button>
                {!mainIsNext && (
                  <button onClick={onNext}
                    className="flex h-12 flex-1 items-center justify-center gap-1.5 rounded-2xl border border-white/20 bg-white/[0.05] text-[15px] font-semibold transition active:scale-[0.98]">
                    Next<ChevronRight className="size-5" />
                  </button>
                )}
              </div>
            )}
            {(onQR || askAgain) && (
              <div className="flex gap-2.5">
                {onQR && (
                  <button onClick={onQR} className="flex h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-white/[0.05] text-[13px] font-medium text-white/85 active:bg-white/10">
                    <QrCode className="size-4" />{inLobby ? 'Show the QR code big' : 'QR code'}
                  </button>
                )}
                {askAgain && (
                  <button onClick={askAgain} className="flex h-11 flex-1 items-center justify-center gap-1.5 rounded-xl bg-white/[0.05] text-[13px] font-medium text-white/85 active:bg-white/10">
                    <RotateCcw className="size-4" />Ask again
                  </button>
                )}
              </div>
            )}
          </div>

          {explanation && (
            <div className="mt-4 rounded-2xl border border-golden-sun/35 bg-golden-sun/[0.08] px-3.5 py-3">
              <p className="text-[11px] font-bold uppercase tracking-[0.14em] text-golden-sun">Explanation</p>
              <p className="mt-1.5 whitespace-pre-line text-[14px] leading-relaxed text-white/90">{explanation}</p>
            </div>
          )}

          {inLobby && (
            <div className="mt-4 rounded-2xl border border-white/10 bg-white/[0.04] px-3.5 py-3 text-[13px] leading-relaxed text-white/70">
              <p className="font-semibold text-white">Presenting on a projector?</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                <li>Turn your phone sideways. The buttons fade away so the room sees just the slide; tap to bring them back, swipe to move between slides.</li>
                <li>Turn on Do Not Disturb, so messages don’t pop up on the big screen.</li>
                {!isHomeScreenApp() && <li>To hide Safari’s address bar: tap Share, then Add to Home Screen, and open Alaya Pulse from there.</li>}
              </ul>
            </div>
          )}

          <p className="mt-4 flex items-center justify-center gap-2 rounded-2xl border border-sky-blue/30 bg-sky-blue/[0.1] px-3 py-2.5 text-[13px] text-[#bfeaff]">
            <Smartphone className="size-4 -rotate-90 text-sky-blue" />Turn your phone sideways for a bigger picture
          </p>
        </div>
      ) : (
        /* Sideways: controls in the strips beside the slide, fading when not needed */
        <>
          <div
            className={cn('absolute inset-y-0 left-0 flex flex-col items-center justify-between py-3 transition-opacity duration-300', controlsOn ? 'opacity-100' : 'pointer-events-none opacity-0')}
            style={{ width: sideL, paddingLeft: inset.l }}
          >
            <button onClick={onExit} className="flex h-9 items-center gap-1 rounded-full border border-white/20 bg-white/[0.08] px-2.5 text-xs font-semibold active:bg-white/15">
              <X className="size-3.5" />{exitLabel}
            </button>
            {!inLobby
              ? <RoundButton icon={<ChevronLeft className="size-6" />} label="Back" onClick={onPrev} disabled={!canPrev} tone="ghost" />
              : <span />}
            {onQR ? (
              <button onClick={onQR} className="flex flex-col items-center gap-1 text-[10px] font-semibold text-white/75">
                <span className="flex size-11 items-center justify-center rounded-lg bg-white text-midnight-sky-900"><QrCode className="size-6" /></span>
                {code}
              </button>
            ) : <span />}
          </div>
          <div
            className={cn('absolute inset-y-0 right-0 flex flex-col items-center justify-between py-3 transition-opacity duration-300', controlsOn ? 'opacity-100' : 'pointer-events-none opacity-0')}
            style={{ width: sideR, paddingRight: inset.r }}
          >
            <div className="flex flex-col items-center gap-0.5 text-[10px] font-semibold text-white/70">
              {real && <span className="flex items-center gap-1 rounded-full bg-fresh-green/15 px-2 py-1 text-xs text-[#8ff0a6]"><Users className="size-3.5" />{viewerCount}</span>}
              {answered && <span>{answered.n} answered</span>}
            </div>
            <div className="flex flex-col items-center gap-2.5">
              {primary && !mainIsNext && <RoundButton icon={ICONS[primary.icon]} label={primary.short} onClick={() => run(primary)} disabled={primary.disabled} tone={primary.tone} />}
              {extras.map(a => <RoundButton key={a.label} icon={ICONS[a.icon]} label={a.short} onClick={() => run(a)} disabled={a.disabled} tone={a.tone} />)}
              {explanation && <RoundButton icon={<BookOpen className="size-5" />} label="Explain" onClick={() => setSheet('explanation')} tone="gold" />}
            </div>
            {inLobby
              ? <span />
              : <RoundButton icon={<ChevronRight className="size-6" />} label="Next" onClick={onNext} disabled={mainIsNext && primary?.disabled} tone="white" />}
          </div>
        </>
      )}

      {/* The explanation, readable in full (sideways) */}
      <AnimatePresence>
        {shownSheet === 'explanation' && explanation && (
          <motion.div key="expl" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-[55] flex items-stretch justify-center bg-black/40 p-3"
            style={{ paddingLeft: sideL, paddingRight: sideR }}
            onClick={() => setSheet(null)}>
            <div onClick={e => e.stopPropagation()} className="flex w-full flex-col overflow-hidden rounded-2xl border border-golden-sun/40 bg-[#0f0f3a] shadow-2xl">
              <div className="flex shrink-0 items-center justify-between px-5 pt-4">
                <p className="text-xs font-bold uppercase tracking-[0.14em] text-golden-sun">Explanation</p>
                <button onClick={() => setSheet(null)} aria-label="Close the explanation" className="flex size-9 items-center justify-center rounded-full bg-white/10 active:bg-white/20">
                  <X className="size-4" />
                </button>
              </div>
              <p className="min-h-0 flex-1 overflow-y-auto whitespace-pre-line px-5 pb-5 pt-2 text-base leading-relaxed">{explanation}</p>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Asking first: Ask again, End test */}
      <AnimatePresence>
        {shownSheet && shownSheet !== 'explanation' && (
          <motion.div key="confirm" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-[55] flex items-center justify-center bg-black/70 px-5"
            onClick={() => setSheet(null)}>
            <div onClick={e => e.stopPropagation()} role="dialog" aria-modal="true"
              className="w-full max-w-sm rounded-2xl border border-white/10 bg-midnight-sky-800 p-6 text-center shadow-2xl">
              <h3 className="text-lg font-semibold">{shownSheet.title}</h3>
              <p className="mt-2 text-sm text-white/60">{shownSheet.body}</p>
              <div className="mt-6 flex gap-3">
                <button onClick={() => setSheet(null)} className="h-12 flex-1 rounded-xl border border-white/15 bg-white/5 text-sm font-semibold">Cancel</button>
                <button onClick={() => { const s = shownSheet; setSheet(null); s.run() }} className="h-12 flex-1 rounded-xl bg-hot-pink text-sm font-semibold">{shownSheet.action}</button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {overlays}
    </div>
  )
}

function RoundButton({ icon, label, onClick, disabled = false, tone }: { icon: ReactNode; label: string; onClick: () => void; disabled?: boolean; tone: PhoneTone }) {
  return (
    <button onClick={onClick} disabled={disabled} className="flex flex-col items-center gap-1 text-[10px] font-semibold text-white/75 disabled:opacity-30">
      <span className={cn('flex size-[52px] items-center justify-center rounded-full transition active:scale-95', TONES[tone])}>{icon}</span>
      {label}
    </button>
  )
}
