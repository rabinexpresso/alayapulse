import { useState, useEffect, useRef, useCallback } from 'react'
import { useParams, useSearchParams, useNavigate, Link, Navigate } from 'react-router-dom'
import { motion, AnimatePresence } from 'framer-motion'
import { Check, Send, LogOut, Clock, ClipboardList } from 'lucide-react'
import { cn, optionLabel, useAutoGrow } from '@/lib/utils'
import { containsProfanity } from '@/lib/profanity'
import { Confetti, CountUp } from '@/components/Celebration'
import { TestRunner } from '@/components/TestRunner'
import { SurveyRunner } from '@/components/SurveyRunner'
import { isSurvey, surveyOpen, type StoredTestBlockSlide } from '@/lib/selfPacedTest'
import { preworkAnswered } from '@/lib/prework'
import {
  subscribeToSession, submitResponse, joinAsViewer, sendReaction, getViewerId,
  type Session, type QType, type ReactionType,
  type QuizRanks,
} from '@/lib/session'

/* ── Reaction config ───────────────────────────────────────────────────── */

const REACTION_CONFIG = [
  { type: 'heart'     as ReactionType, emoji: '❤️', label: 'Love it'    },
  { type: 'mindblown' as ReactionType, emoji: '🤯', label: 'Mind blown' },
  { type: 'haha'      as ReactionType, emoji: '😂', label: 'Haha'       },
  { type: 'wow'       as ReactionType, emoji: '😮', label: 'Wow'        },
  { type: 'thinking'  as ReactionType, emoji: '🤔', label: 'Hmm...'     },
]

/* ── Unsent answers ────────────────────────────────────────────────────────
   What someone has ticked or typed but not sent yet. Kept by the page, not by
   the question on screen, so it outlives a slide change: going back to the
   question — or finishing it late — starts from what was already there. */

type AnswerDraft = { picks?: number[]; text?: string; ratings?: number[]; order?: number[] }

const draftHasContent = (d?: AnswerDraft) =>
  !!d && (!!d.picks?.length || !!d.text?.trim() || !!d.ratings?.some(r => r >= 0) || !!d.order?.length)

const INTERACTIVE_TYPES = new Set(['mcq', 'wordcloud', 'openended', 'rating', 'ranking'])

/** Votes are counted per reset round, so a host's "reset votes" opens the question again. */
const roundKeyOf = (session: Session, slideId: string) => `${slideId}:r${(session.resetCounts ?? {})[slideId] ?? 0}`

/** May this question still be answered after the host has moved on? Never one
 *  that ran against the clock or scores quiz points — that would be extra time. */
function canAnswerLate(session: Session, slide: unknown, wasTimed: boolean): boolean {
  const q = slide as { type?: string; timer?: number; correctAnswers?: number[] }
  if (!q?.type || !INTERACTIVE_TYPES.has(q.type)) return false
  if (wasTimed || (typeof q.timer === 'number' && q.timer > 0)) return false
  if (session.isQuiz && q.type === 'mcq' && (q.correctAnswers?.length ?? 0) > 0) return false
  return true
}

/* ─────────────────────────────────────────────────────────────────────────
   Vote page — the screen every audience member sees on their phone.
   Subscribes to the session doc for live slide / phase changes.
   Responses are submitted via addDoc (no persistent WebSocket per user).
   ───────────────────────────────────────────────────────────────────────── */

export default function Vote() {
  const { sessionCode } = useParams<{ sessionCode: string }>()
  const [searchParams]  = useSearchParams()
  const attendeeName    = searchParams.get('name') ?? ''
  // Read emoji from URL — fall back to sessionStorage in case the URL param was lost
  // (e.g. direct navigation, encoding edge-case on some devices)
  const attendeeEmoji   = searchParams.get('emoji') || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('alaya-viewer-emoji') : null) || ''
  const navigate        = useNavigate()

  const [session,        setSession]        = useState<Session | null | undefined>(undefined)
  const [submitting,      setSubmitting]      = useState(false)
  const [submitError,     setSubmitError]     = useState<string | null>(null)
  const [showLeaveModal,  setShowLeaveModal]  = useState(false)
  // Quiz mode — name entry + per-question score feedback
  const [quizName,        setQuizName]        = useState('')
  const [quizNameInput,   setQuizNameInput]   = useState('')
  // What this person has already answered — kept per person (browser + name),
  // not per tab, so a second tab or a rescan with the same name can't answer
  // the same question again. Other tabs pick changes up live.
  const personId = getViewerId(quizName || attendeeName)
  const stored = (kind: string) => `alaya-${kind}-${sessionCode ?? ''}-${personId}`
  const [submittedList, setSubmittedList] = useSharedStored<string[]>(stored('submitted'), [])
  const submittedSlides = new Set(submittedList)
  const markSubmitted   = (key: string) => setSubmittedList(prev => (prev.includes(key) ? prev : [...prev, key]))
  // Word-cloud multi-submit: how many words, and which, each person sent per slide
  const [wcSubmissions, setWcSubmissions] = useSharedStored<Record<string, number>>(stored('wc'), {})
  const [wcWords,       setWcWords]       = useSharedStored<Record<string, string[]>>(stored('wc-words'), {})
  // Open-ended multi-submit: how many responses each person has sent per slide
  const [oeSubmissions, setOeSubmissions] = useSharedStored<Record<string, number>>(stored('oe'), {})
  const [oeTexts,       setOeTexts]       = useSharedStored<Record<string, string[]>>(stored('oe-texts'), {})
  // A survey opened from the "still open" bar while the show has moved on
  const [surveyView,      setSurveyView]      = useState<string | null>(() => searchParams.get('survey'))
  // Unsent answers, by slide + vote round
  const [drafts,          setDrafts]          = useState<Record<string, AnswerDraft>>({})
  const saveDraft = useCallback((key: string, d: AnswerDraft) => setDrafts(prev => {
    if (!draftHasContent(d)) {
      if (!(key in prev)) return prev
      const next = { ...prev }; delete next[key]; return next
    }
    return JSON.stringify(prev[key]) === JSON.stringify(d) ? prev : { ...prev, [key]: d }
  }), [])
  // A question the host moved on from while this phone still had an unsent
  // answer (pendingLate), and that question opened again to finish it (lateView)
  const [pendingLate,     setPendingLate]     = useState<string | null>(null)
  const [lateView,        setLateView]        = useState<string | null>(null)
  const [lateSent,        setLateSent]        = useState(false)
  // The slide this phone last showed, to notice the host changing slide
  const [seenSlideId,     setSeenSlideId]     = useState('')
  // Which slide each countdown belonged to: timed questions close for good
  const timerOwnerRef     = useRef<Map<number, string>>(new Map())
  const [quizScore,       setQuizScore]       = useState(0)
  const [lastQuizResult,  setLastQuizResult]  = useState<{
    isCorrect: boolean
    answerPts: number
    speedPts:  number
    correctAnswer: string
    slideId: string
  } | null>(null)
  // Timer countdown — read from session.timerEndsAt, computed client-side
  const [timerSecsLeft,   setTimerSecsLeft]   = useState<number | null>(null)
  const timerIntervalRef  = useRef<ReturnType<typeof setInterval> | null>(null)
  // Cooldown tracker — prevents reaction spam (800ms per reaction type)
  const lastReactionRef   = useRef<Partial<Record<ReactionType, number>>>({})
  // Viewer registration — stored in a ref so cleanup fires correctly on unmount
  // and we never double-register (quiz attendees wait until name gate is submitted)
  const viewerCleanupRef  = useRef<(() => void) | undefined>(undefined)

  // Leave the room. What they answered stays remembered (it's per session
  // code), so rejoining the same show can't be used to answer twice.
  const leaveRoom = () => {
    navigate('/join')
  }

  // Reactions — defined early so the lobby screen can use it before the main return
  const handleReaction = async (type: ReactionType) => {
    if (!sessionCode) return
    const now  = Date.now()
    const last = lastReactionRef.current[type] ?? 0
    if (now - last < 800) return
    lastReactionRef.current[type] = now
    try { await sendReaction(sessionCode, type, 0.45 + Math.random() * 0.50) } catch { /* ignore */ }
  }

  // undefined = still loading, null = not found / error
  useEffect(() => {
    if (!sessionCode) { setSession(null); return }
    const unsub = subscribeToSession(sessionCode, s => setSession(s))
    return unsub
  }, [sessionCode])

  // Register presence — quiz attendees without a URL name wait until gate is submitted
  useEffect(() => {
    if (!sessionCode) return
    if (viewerCleanupRef.current) return  // Already registered — never double-register

    // If name is already in URL: register immediately (no gate needed)
    if (attendeeName) {
      viewerCleanupRef.current = joinAsViewer(sessionCode, attendeeName, attendeeEmoji || undefined)
      return
    }

    // No name in URL: need session to determine quiz vs non-quiz
    if (session === undefined) return  // Still loading

    // Quiz or self-paced test with no name: wait until the gate screen is submitted
    // (a survey asks for a name itself, only when it records names)
    const needsName = !!session?.isQuiz || !!session?.slides?.some(x => x.type === 'testblock' && !isSurvey(x as StoredTestBlockSlide))
    if (needsName && !quizName) return

    // Non-quiz (anonymous OK) or quiz name just entered
    const nameToUse = quizName || undefined
    viewerCleanupRef.current = joinAsViewer(sessionCode, nameToUse, attendeeEmoji || undefined)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionCode, session, quizName, attendeeName, attendeeEmoji])

  // Cleanup viewer presence on unmount
  useEffect(() => () => { viewerCleanupRef.current?.() }, [])

  // Countdown from session.timerEndsAt — each client computes locally from the absolute timestamp
  useEffect(() => {
    if (timerIntervalRef.current) {
      clearInterval(timerIntervalRef.current)
      timerIntervalRef.current = null
    }
    const endsAt = (session as Session | null)?.timerEndsAt ?? null
    if (!endsAt || endsAt <= Date.now()) {
      setTimerSecsLeft(endsAt && endsAt <= Date.now() ? 0 : null)
      return
    }
    // Set immediately, then tick every 250 ms
    setTimerSecsLeft(Math.ceil((endsAt - Date.now()) / 1000))
    timerIntervalRef.current = setInterval(() => {
      const remaining = Math.ceil((endsAt - Date.now()) / 1000)
      setTimerSecsLeft(Math.max(0, remaining))
      if (remaining <= 0) {
        clearInterval(timerIntervalRef.current!)
        timerIntervalRef.current = null
      }
    }, 250)
    return () => {
      if (timerIntervalRef.current) clearInterval(timerIntervalRef.current)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [(session as Session | null)?.timerEndsAt])

  // Clear quiz feedback when presenter advances to a new slide
  useEffect(() => {
    if (lastQuizResult && session && lastQuizResult.slideId !== (session.slides[session.currentSlide]?.id ?? '')) {
      setLastQuizResult(null)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.currentSlide])

  // ── The host changed slide ─────────────────────────────────────────────
  // Worked out while rendering rather than in an effect, so the phone never
  // paints the new slide for a moment before deciding to stay where it is.
  const liveSlideId = session?.slides?.[session.currentSlide]?.id ?? ''
  // The show (re)starting counts as a change too, even onto the same slide
  const liveKey = `${session?.status ?? ''}|${liveSlideId}`
  useEffect(() => {
    const t = session?.timerEndsAt
    if (t && liveSlideId && !timerOwnerRef.current.has(t)) timerOwnerRef.current.set(t, liveSlideId)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.timerEndsAt, liveSlideId])
  if (session && seenSlideId !== liveKey) {
    setSeenSlideId(liveKey)
    const leftId = seenSlideId.slice(seenSlideId.indexOf('|') + 1)
    const left = leftId !== liveSlideId ? session.slides.find(x => x.id === leftId) : undefined
    // A question or test on screen takes over from a survey opened on the side
    // (its answers are kept on the phone, and the "Survey open" bar leads back)
    const live = session.slides.find(x => x.id === liveSlideId)
    const takesOver = session.status === 'active' && !!live && (INTERACTIVE_TYPES.has(live.type) || live.type === 'testblock')
    let nextSurvey = surveyView === liveSlideId || takesOver ? null : surveyView
    let nextLate   = pendingLate === liveSlideId ? null : pendingLate
    if (left?.type === 'testblock' && isSurvey(left as StoredTestBlockSlide)) {
      // Part-way through the survey and the host moves to a slide with nothing
      // to answer: stay in it instead of being pulled out
      if (!takesOver && surveyOpen(session.surveys?.[left.id], left as StoredTestBlockSlide) && surveyStarted(sessionCode ?? '', left.id)) nextSurvey = left.id
    } else if (left) {
      const wasTimed = [...timerOwnerRef.current.values()].includes(left.id)
      const key      = roundKeyOf(session, left.id)
      if (canAnswerLate(session, left, wasTimed) && draftHasContent(drafts[key]) && !submittedSlides.has(key)) nextLate = left.id
    }
    if (nextSurvey !== surveyView) setSurveyView(nextSurvey)
    if (nextLate !== pendingLate)  setPendingLate(nextLate)
    if (lateView === liveSlideId)  setLateView(null)   // the host came back to it: it's live again
  }

  // ── Loading ────────────────────────────────────────────────────────────
  if (session === undefined) {
    return <FullPageSpinner />
  }

  // ── Session gone ───────────────────────────────────────────────────────
  if (session === null) {
    return (
      <FullPageMessage
        title="Session not found"
        body="The code may have expired — ask the presenter for a new link."
      />
    )
  }

  // ── Session ended ──────────────────────────────────────────────────────
  // Surveys still taking answers that this device hasn't answered
  const openSurveys = session.slides
    .filter(x => x.type === 'testblock' && isSurvey(x as StoredTestBlockSlide))
    .map(x => x as StoredTestBlockSlide)
    .filter(b => surveyOpen(session.surveys?.[b.id], b) && !surveyAnswered(sessionCode!, b.id))

  // Questions sent before the show: answered on the before-the-show page
  if (session.status === 'prework') return <Navigate to={`/p/${session.code}`} replace />

  if (session.status === 'ended') {
    const shown = surveyView ? session.slides.find(x => x.id === surveyView) as StoredTestBlockSlide | undefined : undefined
    if (shown) {
      return (
        <main className="flex min-h-screen flex-col bg-midnight-sky-50/60 px-4 pb-10 pt-4">
          <SurveyRunner code={sessionCode!} block={shown} state={session.surveys?.[shown.id]} defaultName={quizName || attendeeName} onBack={() => setSurveyView(null)} />
        </main>
      )
    }
    return <WrapState session={session} attendeeName={attendeeName} onOpenSurvey={openSurveys[0] ? () => setSurveyView(openSurveys[0].id) : undefined} />
  }

  // ── Name gate — a live quiz or a self-paced test needs a name ──────────
  const hasTest = session.slides.some(x => x.type === 'testblock' && !isSurvey(x as StoredTestBlockSlide))
  if ((session.isQuiz || hasTest) && !attendeeName && !quizName) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center bg-white px-5">
        <div className="w-full max-w-sm rounded-3xl border border-midnight-sky-100 bg-white p-8 shadow-[0_8px_40px_-8px_rgba(0,0,121,0.15)]">
          <h2 className="text-xl font-semibold text-midnight-sky-900">Enter your full name to join</h2>
          <p className="mt-1.5 text-sm font-light text-midnight-sky-500">
            Your name will appear on the leaderboard.
          </p>
          <input
            autoFocus
            value={quizNameInput}
            onChange={e => setQuizNameInput(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && quizNameInput.trim()) setQuizName(quizNameInput.trim()) }}
            placeholder="e.g. Ram Shrestha"
            className="mt-5 w-full rounded-xl border border-midnight-sky-200 px-4 py-3 text-base text-midnight-sky-900 outline-none transition-all focus:border-hot-pink focus:ring-2 focus:ring-hot-pink/10"
          />
          <button
            onClick={() => { if (quizNameInput.trim()) setQuizName(quizNameInput.trim()) }}
            disabled={!quizNameInput.trim()}
            className={cn(
              'mt-4 w-full rounded-xl py-3 text-sm font-semibold text-white transition-all',
              quizNameInput.trim()
                ? 'bg-hot-pink shadow-[0_0_20px_-4px] shadow-hot-pink/40 hover:shadow-[0_0_28px_-2px] hover:shadow-hot-pink/60'
                : 'cursor-not-allowed bg-midnight-sky-200',
            )}
          >
            Join Quiz
          </button>
        </div>
      </main>
    )
  }

  // ── Lobby screen — presenter hasn't started the show yet ─────────────
  if (session.inLobby) {
    return (
      <AudienceLobbyScreen
        emoji={attendeeEmoji}
        name={quizName || attendeeName}
        onReaction={handleReaction}
      />
    )
  }

  // The question being finished late, if any — otherwise the slide the host is on
  const lateSlide     = lateView && lateView !== liveSlideId ? session.slides.find(x => x.id === lateView) : undefined
  const answeringLate = !!lateSlide
  const slideData = lateSlide ?? session.slides[session.currentSlide]
  const slideId   = slideData?.id ?? ''
  // Track votes per reset-round so the presenter can clear votes and let audience re-vote.
  // roundKey changes whenever the presenter resets this slide, unlocking the voting form.
  const roundKey  = roundKeyOf(session, slideId)
  const alreadySubmitted = submittedSlides.has(roundKey)

  // An unsent answer to a question the host has moved on from
  const pendingSlide = pendingLate && pendingLate !== liveSlideId ? session.slides.find(x => x.id === pendingLate) : undefined
  const pendingKey   = pendingSlide ? roundKeyOf(session, pendingSlide.id) : ''
  const showLateBar  = !!pendingSlide && !answeringLate && !surveyView
    && draftHasContent(drafts[pendingKey]) && !submittedSlides.has(pendingKey)
  const discardLate  = () => { if (pendingKey) saveDraft(pendingKey, {}); setPendingLate(null) }

  // ── Handle submit for any question type ───────────────────────────────

  const handleSubmit = async (value: string) => {
    const sType = (slideData as { type: string } | undefined)?.type ?? ''
    if (!slideData || !INTERACTIVE_TYPES.has(sType) || alreadySubmitted || submitting) return
    // Belt-and-suspenders: if timer has expired, reject any submission
    // (the countdown on screen belongs to the live slide, not to a late answer)
    if (timerExpired && !answeringLate) return
    // Extra guard for word cloud
    if (slideData.type === 'wordcloud') {
      const maxSubs = (slideData as { wcMaxSubmissions?: number }).wcMaxSubmissions ?? 3
      if ((wcSubmissions[roundKey] ?? 0) >= maxSubs) return
    }
    // Extra guard for open-ended multi-submit
    if (slideData.type === 'openended') {
      const maxSubs = (slideData as { oeMaxSubmissions?: number }).oeMaxSubmissions ?? 1
      if ((oeSubmissions[roundKey] ?? 0) >= maxSubs) return
    }
    setSubmitting(true)
    setSubmitError(null)

    // Calculate quiz points BEFORE submitting so they're stored in the response doc.
    // This avoids cross-clock issues between presenter's Date.now() and Firestore serverTimestamp().
    let quizPoints: { answer: number; speed: number } | undefined
    let quizFeedback: { isCorrect: boolean; answerPts: number; speedPts: number; correctAnswer: string } | undefined
    if (session.isQuiz && slideData.type === 'mcq' && !answeringLate) {
      const qs = slideData as { options: string[]; correctAnswers?: number[] }
      if (qs.correctAnswers?.length) {
        const corrSet = new Set(qs.correctAnswers)
        let selected: number[]
        try {
          const p = JSON.parse(value)
          selected = Array.isArray(p) ? p : [parseInt(value, 10)]
        } catch { selected = [parseInt(value, 10)] }
        const isCorrect = selected.length === corrSet.size && selected.every(i => corrSet.has(i))
        const answerPts = isCorrect ? 100 : 0
        let speedPts = 0
        // Use live timerEndsAt subscribed from Firestore — same reference used by the
        // on-screen countdown, so this is the most accurate remaining-time value available.
        const timerEndsAt   = session.timerEndsAt   ?? null
        const timerDuration = session.timerDuration ?? null
        if (isCorrect && timerEndsAt && timerDuration) {
          const remaining = Math.max(0, timerEndsAt - Date.now())
          speedPts = Math.round((remaining / (timerDuration * 1000)) * 100)
        }
        quizPoints = { answer: answerPts, speed: speedPts }
        quizFeedback = { isCorrect, answerPts, speedPts, correctAnswer: qs.correctAnswers.map(i => optionLabel(i, qs.options.length)).join(', ') }
      }
    }

    try {
      const effectiveName = quizName || attendeeName || 'Anonymous'
      await submitResponse(sessionCode!, {
        slideId:          slideData.id,
        type:             slideData.type as QType,
        value,
        respondentName:   effectiveName,
        respondentId:     personId,
        ...(attendeeEmoji ? { respondentEmoji: attendeeEmoji } : {}),
        ...(quizPoints ? { quizPoints } : {}),
      })

      // Apply quiz feedback to local UI state
      if (quizFeedback) {
        setQuizScore(prev => prev + quizFeedback!.answerPts + quizFeedback!.speedPts)
        setLastQuizResult({ ...quizFeedback, slideId: slideData.id })
      }

      if (slideData.type === 'wordcloud') {
        const maxSubs  = (slideData as { wcMaxSubmissions?: number }).wcMaxSubmissions ?? 3
        const newCount = (wcSubmissions[roundKey] ?? 0) + 1
        const updated  = { ...wcSubmissions, [roundKey]: newCount }
        setWcSubmissions(updated)
        const updatedWords = { ...wcWords, [roundKey]: [...(wcWords[roundKey] ?? []), value.toLowerCase()] }
        setWcWords(updatedWords)
        if (newCount >= maxSubs) markSubmitted(roundKey)
      } else if (slideData.type === 'openended') {
        // Open-ended: allow multiple submissions up to oeMaxSubmissions
        const maxSubs  = (slideData as { oeMaxSubmissions?: number }).oeMaxSubmissions ?? 1
        const newCount = (oeSubmissions[roundKey] ?? 0) + 1
        const updated  = { ...oeSubmissions, [roundKey]: newCount }
        setOeSubmissions(updated)
        setOeTexts({ ...oeTexts, [roundKey]: [...(oeTexts[roundKey] ?? []), value] })
        if (newCount >= maxSubs) markSubmitted(roundKey)
      } else {
        // All other types: lock after one submission
        markSubmitted(roundKey)
      }
      saveDraft(roundKey, {})   // sent — nothing left unsent here
      if (answeringLate) {
        // A late answer is done: back to whatever the host is showing now
        setLateView(null); setPendingLate(null)
        setLateSent(true); setTimeout(() => setLateSent(false), 3500)
      }
    } catch (err) {
      console.error('Submit failed:', err)
      setSubmitError('Could not send your response — please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  // ── Waiting state: non-interactive slides (pdf, image, video, leaderboard)
  const isWaiting      = !slideData || !INTERACTIVE_TYPES.has((slideData as { type: string }).type) || (slideData as { type: string }).type === 'leaderboard'
  const isResultsPhase = session.currentPhase === 'results'
  const timerDuration  = session.timerDuration ?? null
  // Timer expired = locked, even if presenter has moved to the results phase on same slide
  const timerExpired   = timerSecsLeft === 0

  // Total slides (question slides only) for progress bar
  const questionSlides = session.slides.filter(s => INTERACTIVE_TYPES.has((s as { type: string }).type))
  const questionIdx    = questionSlides.findIndex(s => s.id === liveSlideId)
  const progressPct    = questionSlides.length > 0
    ? ((questionIdx + 1) / questionSlides.length) * 100
    : 0

  return (
    <main className="flex min-h-screen flex-col bg-white" style={{ paddingBottom: '72px' }}>
      {/* Top progress bar (question progress) */}
      <motion.div
        className="h-1 shrink-0 bg-hot-pink"
        animate={{ width: `${progressPct}%` }}
        transition={{ duration: 0.5, ease: [0.16, 1, 0.3, 1] }}
        style={{ width: 0 }}
      />

      {/* Timer strip — large prominent countdown visible to audience */}
      {timerSecsLeft !== null && timerDuration && (
        <div className="relative flex h-20 shrink-0 items-center overflow-hidden bg-midnight-sky-50">
          {/* Proportional fill — shrinks left-to-right as time runs out */}
          <motion.div
            className={cn(
              'absolute inset-y-0 left-0',
              timerSecsLeft <= 10 ? 'bg-hot-pink/18' : timerSecsLeft <= 30 ? 'bg-golden-sun/15' : 'bg-sky-blue/12',
            )}
            animate={{ width: `${Math.max(0, (timerSecsLeft / timerDuration) * 100)}%` }}
            transition={{ duration: 0.3, ease: 'linear' }}
          />
          {/* Bottom progress line */}
          <motion.div
            className={cn(
              'absolute bottom-0 left-0 h-1',
              timerSecsLeft <= 10 ? 'bg-hot-pink' : timerSecsLeft <= 30 ? 'bg-golden-sun' : 'bg-sky-blue',
            )}
            animate={{ width: `${Math.max(0, (timerSecsLeft / timerDuration) * 100)}%` }}
            transition={{ duration: 0.3, ease: 'linear' }}
          />
          {/* Number + "sec" side by side — no gap, no opposite ends */}
          <div className="relative flex w-full items-baseline gap-1.5 px-5">
            <motion.p
              key={timerSecsLeft}
              animate={timerSecsLeft <= 5 ? { scale: [1, 1.15, 1] } : {}}
              transition={{ duration: 0.25 }}
              className={cn(
                'text-5xl font-extrabold tabular-nums leading-none',
                timerSecsLeft <= 10 ? 'text-hot-pink' : timerSecsLeft <= 30 ? 'text-golden-sun' : 'text-sky-blue',
              )}
            >
              {timerSecsLeft}
            </motion.p>
            <span className={cn(
              'text-lg font-bold',
              timerSecsLeft <= 10 ? 'text-hot-pink/60' : timerSecsLeft <= 30 ? 'text-golden-sun/60' : 'text-sky-blue/60',
            )}>
              sec
            </span>
          </div>
        </div>
      )}

      {/* Header */}
      <header className="flex shrink-0 items-center justify-between gap-3 px-5 py-4">
        <span className="text-sm font-bold tracking-tight text-midnight-sky-900">
          alaya <span className="text-hot-pink">pulse</span>
        </span>
        <div className="flex items-center gap-3">
          {(attendeeName || attendeeEmoji) && (
            <span className="flex items-center gap-1.5 text-sm font-medium text-midnight-sky-600">
              {attendeeEmoji && <span className="text-base leading-none">{attendeeEmoji}</span>}
              {attendeeName && <>Hi, {attendeeName}</>}
            </span>
          )}
          <button
            onClick={() => setShowLeaveModal(true)}
            className="flex items-center gap-1.5 rounded-full border border-midnight-sky-200 px-3 py-1.5 text-xs font-medium text-midnight-sky-500 transition-all hover:border-hot-pink/40 hover:bg-hot-pink/5 hover:text-hot-pink active:scale-95"
            aria-label="Leave room"
          >
            <LogOut className="size-3.5" />
            Leave
          </button>
        </div>
      </header>

      {/* Leave room confirmation modal */}
      <AnimatePresence>
        {showLeaveModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 backdrop-blur-sm sm:items-center"
            onClick={() => setShowLeaveModal(false)}
          >
            <motion.div
              initial={{ opacity: 0, y: 24, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 24, scale: 0.96 }}
              transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
              onClick={e => e.stopPropagation()}
              className="w-full max-w-sm rounded-t-3xl bg-white p-6 shadow-2xl sm:rounded-3xl sm:p-7"
            >
              <h3 className="text-lg font-semibold text-midnight-sky-900">Leave this room?</h3>
              <p className="mt-1.5 text-sm font-light text-midnight-sky-500">
                You'll be sent back to the join page where you can enter a different session code.
              </p>
              <div className="mt-6 flex gap-2.5">
                <button
                  onClick={() => setShowLeaveModal(false)}
                  className="flex-1 rounded-xl border border-midnight-sky-200 bg-white py-3 text-sm font-medium text-midnight-sky-700 transition hover:bg-midnight-sky-50 active:scale-[0.98]"
                >
                  Stay
                </button>
                <button
                  onClick={leaveRoom}
                  className="flex-1 rounded-xl bg-hot-pink py-3 text-sm font-medium text-white shadow-[0_0_20px_-4px] shadow-hot-pink/40 transition hover:shadow-[0_0_28px_-2px] hover:shadow-hot-pink/60 active:scale-[0.98]"
                >
                  Leave room
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* A survey is still open but the show has moved on */}
      {!surveyView && !answeringLate && openSurveys
        // A survey from the pre-work is open from the start of the show; like
        // any survey, it's only offered here once the show has reached it
        .filter(b => b.id !== liveSlideId && (!session.prework?.slideIds.includes(b.id) || session.slides.findIndex(x => x.id === b.id) < session.currentSlide || surveyStarted(sessionCode!, b.id)))
        .slice(0, 1).map(b => (
        <button
          key={b.id}
          onClick={() => setSurveyView(b.id)}
          className="mx-5 mb-1 flex items-center gap-2.5 rounded-2xl border border-hot-pink/30 bg-hot-pink/[0.06] px-4 py-2.5 text-left"
        >
          <ClipboardList className="size-4 shrink-0 text-hot-pink" />
          <span className="min-w-0 flex-1 truncate text-sm text-midnight-sky-800"><span className="font-semibold">Survey open</span> · {b.title || 'Survey'}</span>
          <span className="shrink-0 text-sm font-semibold text-hot-pink">Answer →</span>
        </button>
      ))}

      {/* The host moved on while an answer was still unsent */}
      {showLateBar && pendingSlide && (() => {
        const q = String((pendingSlide as { question?: string }).question ?? '').trim()
        return (
          <div className="mx-5 mb-1 rounded-2xl border border-golden-sun/60 bg-golden-sun/10 px-4 py-3">
            <p className="text-sm leading-snug text-midnight-sky-800">
              <span className="font-semibold">You didn’t send your answer</span> to the last question
              {q && <span className="text-midnight-sky-600">: “{q.length > 70 ? q.slice(0, 68).trimEnd() + '…' : q}”</span>}
            </p>
            <div className="mt-2.5 flex gap-2">
              <button
                onClick={() => setLateView(pendingSlide.id)}
                className="flex-1 rounded-xl bg-hot-pink py-2 text-sm font-semibold text-white transition active:scale-[0.98]"
              >
                Finish and send
              </button>
              <button
                onClick={discardLate}
                className="rounded-xl border border-midnight-sky-200 bg-white px-4 py-2 text-sm font-medium text-midnight-sky-600 transition active:scale-[0.98]"
              >
                Discard
              </button>
            </div>
          </div>
        )
      })()}
      <AnimatePresence>
        {lateSent && (
          <motion.div
            initial={{ opacity: 0, y: -8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            className="mx-5 mb-1 flex items-center gap-2 rounded-2xl bg-fresh-green/15 px-4 py-2.5 text-sm font-medium text-midnight-sky-800"
          >
            <Check className="size-4 shrink-0 text-fresh-green" strokeWidth={2.5} />
            Your answer was sent
          </motion.div>
        )}
      </AnimatePresence>

      {/* Content */}
      <div className="flex flex-1 flex-col overflow-y-auto px-5 pb-8 pt-2 [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
        <AnimatePresence mode="wait">
          <motion.div
            // Rebuilt only when what's on the phone really changes. Showing the
            // results (a phase change) keeps the same question, so its unsent
            // answer stays; a survey being filled in stays through slide changes.
            key={surveyView && session.slides.some(x => x.id === surveyView) ? `survey:${surveyView}`
              : slideData?.type === 'testblock' && isSurvey(slideData as StoredTestBlockSlide) ? `survey:${slideId}`
              : answeringLate ? `late:${slideId}`
              : slideId}
            initial={{ opacity: 0, x: 24 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -24 }}
            transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
            className="flex flex-1 flex-col"
          >
            {surveyView && session.slides.some(x => x.id === surveyView) ? (
              <SurveyRunner
                code={sessionCode!}
                block={session.slides.find(x => x.id === surveyView) as StoredTestBlockSlide}
                state={session.surveys?.[surveyView]}
                defaultName={quizName || attendeeName}
                onBack={() => setSurveyView(null)}
              />
            ) : slideData?.type === 'testblock' && isSurvey(slideData as StoredTestBlockSlide) ? (
              <SurveyRunner
                code={sessionCode!}
                block={slideData as StoredTestBlockSlide}
                state={session.surveys?.[slideData.id]}
                defaultName={quizName || attendeeName}
              />
            ) : slideData?.type === 'testblock' ? (
              <TestRunner
                code={sessionCode!}
                block={slideData as StoredTestBlockSlide}
                state={session.tests?.[slideData.id]}
                personId={personId}
                name={quizName || attendeeName}
                emoji={attendeeEmoji || undefined}
              />
            ) : isWaiting && (slideData as { type?: string } | undefined)?.type === 'leaderboard' && session.isQuiz ? (
              <LeaderboardPhoneState ranks={session.quizRanks} slideId={slideId} personId={personId} />
            ) : isWaiting ? (
              <WaitingState sessionCode={sessionCode} />
            ) : session.prework?.slideIds.includes(slideId) && !answeringLate && preworkAnswered(sessionCode!, slideId) ? (
              <PreworkDoneState title="You answered this before the show" body="Your answers are on the big screen with everyone else’s." />
            ) : session.prework?.slideIds.includes(slideId) && session.prework.duringShow === 'closed' ? (
              <PreworkDoneState locked title="Answers closed before the session" body="Have a look at the big screen to see what everyone said." />
            ) : alreadySubmitted && session.isQuiz && lastQuizResult && lastQuizResult.slideId === slideId ? (
              <QuizFeedbackState result={lastQuizResult} totalScore={quizScore} />
            ) : timerExpired && !answeringLate ? (
              <TimesUpState />
            ) : alreadySubmitted ? (
              <SubmittedState />
            ) : (
              <>
                {/* Submission error banner */}
                <AnimatePresence>
                  {submitError && (
                    <motion.div
                      initial={{ opacity: 0, y: -8 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -8 }}
                      className="mb-4 flex items-center justify-between gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-600"
                    >
                      <span>{submitError}</span>
                      <button onClick={() => setSubmitError(null)} className="shrink-0 text-red-400 transition hover:text-red-600">✕</button>
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* "Results are live" nudge — shown when presenter has revealed results */}
                <AnimatePresence>
                  {isResultsPhase && !answeringLate && (
                    <motion.div
                      initial={{ opacity: 0, y: -8 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -8 }}
                      className="mb-4 flex items-center gap-2 rounded-xl bg-hot-pink/8 px-4 py-2.5 text-sm text-hot-pink"
                    >
                      <span className="relative flex size-2 shrink-0">
                        <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-hot-pink opacity-60" />
                        <span className="relative inline-flex size-2 rounded-full bg-hot-pink" />
                      </span>
                      Results are live on screen — you can still submit your answer!
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* Finishing a question the host has moved on from */}
                {answeringLate && (
                  <div className="mb-4 flex items-center gap-3 rounded-xl bg-golden-sun/15 px-4 py-2.5 text-sm text-midnight-sky-800">
                    <span className="min-w-0 flex-1">The presenter has moved on. You can still send this answer.</span>
                    <button onClick={() => setLateView(null)} className="shrink-0 font-semibold text-midnight-sky-700 underline underline-offset-2">Back</button>
                  </div>
                )}

                {/* Optional slide image — shown when layout is 'reference' (or legacy top/right).
                    Hidden for 'background' since that's a presenter-only aesthetic.
                    Full object-contain so nothing is ever cropped; audience can pinch-zoom. */}
                {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
                {(slideData as any).imgUrl && (slideData as any).imgLayout !== 'background' && (
                  <div className="mb-5 w-full overflow-hidden rounded-2xl border border-midnight-sky-100 bg-midnight-sky-50 shadow-sm">
                    {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
                    <img
                      src={(slideData as any).imgUrl as string}
                      alt="Reference"
                      className="w-full object-contain"
                      style={{ maxHeight: '38vh' }}
                    />
                  </div>
                )}

                {/* Question text — font shrinks and height is capped so answer options are always visible */}
                {(() => {
                  const q = (slideData as { question: string }).question
                  const fontSize = q.length > 140 ? 'text-sm leading-relaxed' : q.length > 70 ? 'text-base leading-snug' : 'text-lg leading-snug sm:text-xl'
                  return (
                    <div className="mb-4 max-h-[26vh] overflow-y-auto [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
                      <h2 className={`font-semibold text-midnight-sky-900 ${fontSize}`}>{q}</h2>
                    </div>
                  )
                })()}

                {slideData.type === 'mcq' && (() => {
                  const sd = slideData as { options: string[]; correctAnswers?: number[] }
                  return (
                    <MCQQuestion
                      options={sd.options}
                      multiSelect={(sd.correctAnswers?.length ?? 0) > 1}
                      submitting={submitting}
                      onSubmit={handleSubmit}
                      initial={drafts[roundKey]?.picks}
                      onDraft={picks => saveDraft(roundKey, { picks })}
                    />
                  )
                })()}
                {slideData.type === 'wordcloud' && (
                  <WordCloudQuestion
                    submitting={submitting}
                    submissionsUsed={wcSubmissions[roundKey] ?? 0}
                    maxSubmissions={(slideData as { wcMaxSubmissions?: number }).wcMaxSubmissions ?? 3}
                    submittedWords={wcWords[roundKey] ?? []}
                    onSubmit={word => handleSubmit(word)}
                    initial={drafts[roundKey]?.text}
                    onDraft={text => saveDraft(roundKey, { text })}
                  />
                )}
                {slideData.type === 'openended' && (
                  <OpenEndedQuestion
                    key={roundKey}
                    submitting={submitting}
                    submissionsUsed={oeSubmissions[roundKey] ?? 0}
                    maxSubmissions={(slideData as { oeMaxSubmissions?: number }).oeMaxSubmissions ?? 1}
                    sentTexts={oeTexts[roundKey] ?? []}
                    onSubmit={text => handleSubmit(text)}
                    initial={drafts[roundKey]?.text}
                    onDraft={text => saveDraft(roundKey, { text })}
                  />
                )}
                {slideData.type === 'rating' && (() => {
                  const sd = slideData as {
                    options: string[]
                    ratingMax?: number
                    leftLabels?: string[]; rightLabels?: string[]
                    leftLabel?: string;    rightLabel?: string
                  }
                  // Per-parameter labels with slide-wide fallback for older decks
                  const lefts  = sd.leftLabels  ?? sd.options.map(() => sd.leftLabel  ?? '')
                  const rights = sd.rightLabels ?? sd.options.map(() => sd.rightLabel ?? '')
                  return (
                    <RatingQuestion
                      parameters ={sd.options}
                      ratingMax  ={Number(sd.ratingMax) === 10 ? 10 : 5}
                      leftLabels ={lefts}
                      rightLabels={rights}
                      submitting ={submitting}
                      onSubmit   ={ratings => handleSubmit(JSON.stringify(ratings))}
                      initial    ={drafts[roundKey]?.ratings}
                      onDraft    ={ratings => saveDraft(roundKey, { ratings })}
                    />
                  )
                })()}
                {slideData.type === 'ranking' && (
                  <RankingQuestion
                    items={(slideData as { options: string[] }).options}
                    submitting={submitting}
                    onSubmit={order => handleSubmit(JSON.stringify(order))}
                    initial={drafts[roundKey]?.order}
                    onDraft={order => saveDraft(roundKey, { order })}
                  />
                )}
              </>
            )}
          </motion.div>
        </AnimatePresence>
      </div>

      {/* ── Reaction bar — always visible, no pill housing (hidden while a
          self-paced test is being answered: it would cover the options) ── */}
      <div className={cn('pointer-events-none fixed inset-x-0 bottom-0 z-20 flex justify-center pb-4',
        (surveyView || (slideData?.type === 'testblock' && (isSurvey(slideData as StoredTestBlockSlide) || ['running', 'paused'].includes(session.tests?.[slideData.id]?.status ?? '')))) && 'hidden')}>
        <div className="pointer-events-auto flex items-center gap-3">
          {REACTION_CONFIG.map(r => (
            <motion.button
              key={r.type}
              onClick={() => handleReaction(r.type)}
              whileTap={{ scale: 0.75 }}
              className="flex size-10 items-center justify-center rounded-xl transition-all active:scale-90"
              title={r.label}
            >
              <span className="select-none text-2xl leading-none">{r.emoji}</span>
            </motion.button>
          ))}
        </div>
      </div>
    </main>
  )
}

/** A question sent before the show: answered already, or closed for the room. */
function PreworkDoneState({ title, body, locked = false }: { title: string; body: string; locked?: boolean }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-4 text-center">
      <motion.div initial={{ scale: 0.7, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ type: 'spring', stiffness: 300, damping: 20 }}
        className={cn('flex size-16 items-center justify-center rounded-full', locked ? 'bg-midnight-sky-50' : 'bg-fresh-green/15')}>
        {locked ? <Clock className="size-7 text-midnight-sky-500" /> : <Check className="size-8 text-fresh-green" strokeWidth={2.5} />}
      </motion.div>
      <h2 className="mt-5 text-xl font-bold text-midnight-sky-900">{title}</h2>
      <p className="mt-2 max-w-xs text-sm leading-relaxed text-midnight-sky-500">{body}</p>
    </div>
  )
}

/** This device has begun that survey (something answered) but not sent it. */
function surveyStarted(code: string, blockId: string): boolean {
  try {
    const d = JSON.parse(localStorage.getItem(`alaya-survey:${code.toUpperCase()}:${blockId}`) || 'null')
    return !!d && !d.submitted && Object.keys(d.answers ?? {}).length > 0
  } catch { return false }
}

/** This device already sent its answers to that survey. */
function surveyAnswered(code: string, blockId: string): boolean {
  try { return !!JSON.parse(localStorage.getItem(`alaya-survey:${code.toUpperCase()}:${blockId}`) || 'null')?.submitted } catch { return false }
}

/* ─────────────────────────────────────────────────────────────────────────
   Waiting state — shown when the current slide is a PDF / transition slide
   ───────────────────────────────────────────────────────────────────────── */

function WaitingState({ sessionCode }: { sessionCode?: string }) {
  // The audience device only ever votes on questions. For every
  // non-interactive slide (content/pdf/image/video/canvas/html) we show a
  // neutral "hang tight" screen — the presenter screen owns the visuals.
  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
      className="flex flex-1 flex-col items-center justify-center gap-8 py-10 text-center"
    >
      {/* Animated concentric rings with DNA monogram centre */}
      <div className="relative flex size-36 items-center justify-center">
        {[0, 1, 2].map(i => (
          <motion.span
            key={i}
            className="absolute inset-0 rounded-full border border-midnight-sky-200"
            animate={{ scale: [1, 1.75], opacity: [0.55, 0] }}
            transition={{
              duration: 2.6,
              repeat: Infinity,
              ease: 'easeOut',
              delay: i * 0.75,
            }}
          />
        ))}
        {/* Centre orb */}
        <div className="relative flex size-20 items-center justify-center rounded-full bg-gradient-to-br from-midnight-sky-50 to-midnight-sky-100 shadow-[inset_0_1px_2px_rgba(0,0,121,0.12)]">
          <span className="text-[11px] font-bold tracking-tight text-midnight-sky-700">
            alaya<br /><span className="text-hot-pink">pulse</span>
          </span>
        </div>
      </div>

      <div>
        <h3 className="text-2xl font-semibold text-midnight-sky-900">Hang tight</h3>
        <p className="mt-2 font-light text-midnight-sky-700">
          The next question is on its way…
        </p>
      </div>

      {sessionCode && (
        <div className="flex items-center gap-2 rounded-full bg-midnight-sky-100 px-4 py-1.5">
          <span className="text-xs font-medium text-midnight-sky-500">Session</span>
          <span className="font-mono text-sm font-bold tracking-widest text-midnight-sky-800">
            {sessionCode}
          </span>
        </div>
      )}

      <p className="text-xs font-medium text-midnight-sky-600">
        Keep this page open — questions appear here automatically
      </p>
    </motion.div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Time's up state — timer expired before the user responded
   ───────────────────────────────────────────────────────────────────────── */

function TimesUpState() {
  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
      className="flex flex-1 flex-col items-center justify-center gap-6 py-10 text-center"
    >
      {/* Hot-pink clock icon */}
      <motion.div
        initial={{ scale: 0 }}
        animate={{ scale: 1 }}
        transition={{ type: 'spring', stiffness: 420, damping: 18, delay: 0.1 }}
        className="flex size-20 items-center justify-center rounded-full bg-hot-pink/10"
      >
        <Clock className="size-10 text-hot-pink" />
      </motion.div>
      <div>
        <h3 className="text-2xl font-semibold text-midnight-sky-900">Time's up!</h3>
        <p className="mt-2 font-light text-midnight-sky-500">
          The presenter will show results shortly.
        </p>
      </div>
    </motion.div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Submitted state — shown after any question is answered
   ───────────────────────────────────────────────────────────────────────── */

function SubmittedState() {
  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.92 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
      className="flex flex-1 flex-col items-center justify-center gap-6 py-10 text-center"
    >
      <motion.div
        initial={{ scale: 0 }}
        animate={{ scale: 1 }}
        transition={{ type: 'spring', stiffness: 420, damping: 18, delay: 0.1 }}
        className="flex size-20 items-center justify-center rounded-full bg-hot-pink shadow-[0_0_40px_-4px] shadow-hot-pink/50"
      >
        <motion.div
          initial={{ scale: 0, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={{ delay: 0.28, duration: 0.3, ease: [0.34, 1.56, 0.64, 1] }}
        >
          <Check className="size-10 text-white" strokeWidth={3} />
        </motion.div>
      </motion.div>

      <div>
        <h3 className="text-2xl font-semibold text-midnight-sky-900">Response recorded</h3>
        <p className="mt-2 font-light text-midnight-sky-500">
          Waiting for the next question…
        </p>
      </div>
    </motion.div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Wrap state — full-page dark screen shown when the session has ended
   ───────────────────────────────────────────────────────────────────────── */

function WrapState({ session: _session, attendeeName, onOpenSurvey }: { session: Session; attendeeName?: string; onOpenSurvey?: () => void }) {
  return (
    <motion.main
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.55 }}
      className="relative flex min-h-screen flex-col overflow-hidden bg-midnight-sky-900"
    >
      {/* Soft gradient orbs */}
      <div className="pointer-events-none absolute inset-0" aria-hidden>
        <div className="absolute left-1/2 top-[-8%] h-80 w-80 -translate-x-1/2 rounded-full bg-hot-pink/12 blur-3xl" />
        <div className="absolute bottom-[-5%] left-[-8%] h-56 w-56 rounded-full bg-sky-blue/10 blur-3xl" />
        <div className="absolute bottom-[-5%] right-[-8%] h-56 w-56 rounded-full bg-fresh-green/10 blur-3xl" />
      </div>

      {/* Main content */}
      <div className="relative flex flex-1 flex-col items-center justify-center gap-8 px-6 pb-8 text-center">

        {/* alaya pulse brand */}
        <motion.span
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
          className="text-base font-bold tracking-tight text-white"
        >
          alaya <span className="text-hot-pink">pulse</span>
        </motion.span>

        {/* Heading + subtitle */}
        <div className="max-w-xs">
          <motion.h2
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="text-3xl font-semibold text-white sm:text-4xl"
          >
            That's a wrap!
          </motion.h2>

          <motion.p
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: 0.38, ease: [0.16, 1, 0.3, 1] }}
            className="mt-4 text-base font-light leading-relaxed text-white/65"
          >
            {attendeeName
              ? <>Great work, {attendeeName}!<br />Your responses have been recorded.</>
              : <>Thanks for participating!<br />Your responses have been recorded.</>}
          </motion.p>
        </div>

        {/* CTA */}
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5, delay: 0.52, ease: [0.16, 1, 0.3, 1] }}
          className="flex flex-col items-center gap-3"
        >
          {onOpenSurvey && (
            <button
              onClick={onOpenSurvey}
              className="inline-flex items-center gap-2 rounded-2xl bg-hot-pink px-6 py-3 text-sm font-semibold text-white shadow-[0_0_24px_-6px] shadow-hot-pink/60"
            >
              <ClipboardList className="size-4" /> The survey is still open — answer it
            </button>
          )}
          <Link
            to="/join"
            className="inline-flex items-center rounded-2xl border border-white/18 bg-white/8 px-6 py-3 text-sm font-medium text-white/85 backdrop-blur-sm transition hover:bg-white/14 hover:text-white"
          >
            Join another session
          </Link>
        </motion.div>
      </div>

    </motion.main>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   1. MCQ — tap-to-select option cards
   ───────────────────────────────────────────────────────────────────────── */

function MCQQuestion({
  options, submitting, onSubmit, multiSelect = false, initial, onDraft,
}: {
  options:      string[]
  submitting:   boolean
  onSubmit:     (value: string) => void
  multiSelect?: boolean
  /** What was ticked here before, and a way to report what's ticked now */
  initial?:     number[]
  onDraft?:     (picks: number[]) => void
}) {
  // Always use a Set internally — single-select just enforces max 1 item
  const [selectedSet, setSelectedSet] = useState<Set<number>>(() => new Set((initial ?? []).filter(i => i < options.length)))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { onDraft?.([...selectedSet]) }, [selectedSet])

  const toggle = (i: number) => {
    if (submitting) return
    setSelectedSet(prev => {
      const next = new Set(prev)
      if (multiSelect) {
        // Toggle the tapped option in/out
        if (next.has(i)) next.delete(i); else next.add(i)
      } else {
        // Single-select: replace
        next.clear(); next.add(i)
      }
      return next
    })
  }

  const handleSubmit = () => {
    if (selectedSet.size === 0 || submitting) return
    if (multiSelect) {
      onSubmit(JSON.stringify([...selectedSet].sort((a, b) => a - b)))
    } else {
      const idx = [...selectedSet][0]
      if (idx !== undefined) onSubmit(String(idx))
    }
  }

  return (
    <div className="flex flex-1 flex-col gap-3">
      {/* Hint when multi-select is enabled */}
      {multiSelect && (
        <p className="text-xs font-medium text-midnight-sky-500">
          Select all that apply, then tap Submit.
        </p>
      )}

      {options.map((opt, i) => {
        const isSelected = selectedSet.has(i)
        return (
          <motion.button
            key={i}
            onClick={() => toggle(i)}
            whileTap={{ scale: 0.98 }}
            animate={isSelected ? { scale: [1, 1.02, 1] } : { scale: 1 }}
            transition={{ duration: 0.25, ease: [0.34, 1.56, 0.64, 1] }}
            className={cn(
              'relative flex w-full items-start gap-3 overflow-hidden rounded-2xl border-2 px-4 py-4 text-left transition-all duration-200',
              isSelected
                ? 'border-hot-pink bg-[#ff0065]/[0.06]'
                : 'border-midnight-sky-200 bg-white hover:border-midnight-sky-300 hover:bg-midnight-sky-50/50',
            )}
          >
            <AnimatePresence>
              {isSelected && (
                <motion.span
                  initial={{ scaleY: 0 }}
                  animate={{ scaleY: 1 }}
                  exit={{ scaleY: 0 }}
                  className="absolute inset-y-0 left-0 w-1 origin-center bg-hot-pink"
                />
              )}
            </AnimatePresence>

            <span className={cn(
              'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg text-xs font-semibold transition-all duration-200',
              isSelected ? 'bg-hot-pink text-white' : 'bg-midnight-sky-100 text-midnight-sky-600',
            )}>
              {optionLabel(i, options.length)}
            </span>

            <span className={cn(
              'min-w-0 flex-1 break-words text-sm font-medium leading-snug transition-colors duration-200 sm:text-base',
              isSelected ? 'text-hot-pink' : 'text-midnight-sky-800',
            )}>
              {opt}
            </span>

            <AnimatePresence>
              {isSelected && (
                <motion.span
                  initial={{ scale: 0, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  exit={{ scale: 0, opacity: 0 }}
                  transition={{ type: 'spring', stiffness: 500, damping: 25 }}
                  className="flex size-6 shrink-0 items-center justify-center rounded-full bg-hot-pink"
                >
                  <Check className="size-3.5 text-white" strokeWidth={3} />
                </motion.span>
              )}
            </AnimatePresence>
          </motion.button>
        )
      })}

      <AnimatePresence>
        {selectedSet.size > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 12 }}
            transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
            className="mt-2"
          >
            <SubmitButton
              onClick={handleSubmit}
              loading={submitting}
            />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   2. Word Cloud — type a word and submit
   ───────────────────────────────────────────────────────────────────────── */


function WordCloudQuestion({
  submitting, onSubmit, submissionsUsed, maxSubmissions, submittedWords, initial, onDraft,
}: {
  submitting:       boolean
  onSubmit:         (word: string) => void
  submissionsUsed:  number
  maxSubmissions:   number
  submittedWords:   string[]
  initial?:         string
  onDraft?:         (text: string) => void
}) {
  const [input,        setInput]        = useState(initial ?? '')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { onDraft?.(input) }, [input])
  // Toast stores the word AND the remaining-after count captured at submit time,
  // so it doesn't update when the parent re-renders with a new submissionsUsed value.
  const [recentlySent, setRecentlySent] = useState<{ word: string; remaining: number } | null>(null)
  const [inputError,   setInputError]   = useState<string | null>(null)
  const MAX_CHARS = 40
  const MAX_WORDS = 3

  const words      = input.trim() ? input.trim().split(/\s+/) : []
  const wordCount  = words.length
  const tooMany    = wordCount > MAX_WORDS
  const isValid    = input.trim().length > 0 && !tooMany && !submitting

  // Component-level hard stop — renders a "done" state even if parent hasn't locked yet
  const allUsed = submissionsUsed >= maxSubmissions

  const handleSubmit = () => {
    const trimmed = input.trim()
    if (!trimmed || submitting || tooMany || allUsed) return
    if (containsProfanity(trimmed)) {
      setInputError('Please keep it appropriate — try a different word.')
      return
    }
    // Block duplicate submissions — same word/phrase cannot be submitted twice
    if (submittedWords.includes(trimmed.toLowerCase())) {
      setInputError('You\'ve already added this — try something different!')
      return
    }
    setInputError(null)
    // Capture remaining BEFORE the parent state update changes submissionsUsed
    const remainingAfter = maxSubmissions - submissionsUsed - 1
    setRecentlySent({ word: trimmed, remaining: remainingAfter })
    onSubmit(trimmed.toLowerCase())
    setInput('')  // Optimistic clear
    setTimeout(() => setRecentlySent(null), 3000)
  }

  // If all submissions are used, show a compact "done" panel instead of the form
  if (allUsed) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-5 py-10 text-center">
        <motion.div
          initial={{ scale: 0 }}
          animate={{ scale: 1 }}
          transition={{ type: 'spring', stiffness: 420, damping: 18 }}
          className="flex size-16 items-center justify-center rounded-full bg-fresh-green shadow-[0_0_32px_-4px] shadow-fresh-green/40"
        >
          <Check className="size-8 text-white" strokeWidth={2.5} />
        </motion.div>
        <div>
          <p className="text-lg font-semibold text-midnight-sky-900">All words submitted!</p>
          <p className="mt-1 font-light text-midnight-sky-500">Watch the cloud grow on the presenter's screen.</p>
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-1 flex-col gap-4">

      {/* Progress indicator — flex-wrap keeps text on one line; dots drop below if no room */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <p className="whitespace-nowrap text-sm font-medium text-midnight-sky-700">
          {submissionsUsed === 0
            ? `You can add up to ${maxSubmissions} word${maxSubmissions !== 1 ? 's' : ''}`
            : `${submissionsUsed} of ${maxSubmissions} word${maxSubmissions !== 1 ? 's' : ''} added`}
        </p>
        <div className="flex flex-wrap gap-1">
          {Array.from({ length: maxSubmissions }, (_, i) => (
            <span
              key={i}
              className={cn(
                'h-2 rounded-full transition-all',
                maxSubmissions > 7 ? 'w-3' : 'w-5',   // narrower dots when there are many
                i < submissionsUsed ? 'bg-fresh-green' : 'bg-midnight-sky-200',
              )}
            />
          ))}
        </div>
      </div>

      {/* Success toast */}
      <AnimatePresence>
        {recentlySent && (
          <motion.div
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            className="flex items-center gap-2 rounded-xl bg-fresh-green/10 px-4 py-2.5 text-sm font-medium text-fresh-green"
          >
            <Check className="size-4 shrink-0" strokeWidth={2.5} />
            <span>
              &ldquo;{recentlySent.word}&rdquo; added to the cloud!
              {recentlySent.remaining > 0 && (
                <span className="ml-1 font-light text-fresh-green/70">
                  {recentlySent.remaining} more to go
                </span>
              )}
            </span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Input row */}
      <div className="flex gap-2">
        <input
          type="text"
          value={input}
          onChange={e => {
            setInputError(null)
            setInput(e.target.value.slice(0, MAX_CHARS))
          }}
          onKeyDown={e => e.key === 'Enter' && isValid && handleSubmit()}
          placeholder="Type a word or short phrase…"
          disabled={submitting}
          className={cn(
            'flex-1 rounded-2xl border-2 bg-white px-4 py-3.5 text-base text-midnight-sky-900 placeholder:text-midnight-sky-400',
            'outline-none transition-all',
            tooMany
              ? 'border-hot-pink/50 focus:border-hot-pink focus:ring-2 focus:ring-hot-pink/15'
              : 'border-midnight-sky-200 focus:border-hot-pink focus:ring-2 focus:ring-hot-pink/15',
            'disabled:opacity-50',
          )}
        />
        <motion.button
          onClick={handleSubmit}
          whileTap={{ scale: 0.92 }}
          disabled={!isValid}
          className={cn(
            'flex size-[52px] shrink-0 items-center justify-center rounded-2xl transition-all',
            isValid
              ? 'bg-hot-pink text-white shadow-[0_0_20px_-4px] shadow-hot-pink/50'
              : 'cursor-not-allowed bg-midnight-sky-100 text-midnight-sky-400',
          )}
        >
          {submitting ? <LoadingDots /> : <Send className="size-4" />}
        </motion.button>
      </div>

      {/* Char count + word limit warning */}
      <div className="mt-[-10px] flex items-center justify-between">
        <AnimatePresence>
          {tooMany ? (
            <motion.p
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="text-xs font-medium text-hot-pink"
            >
              Max {MAX_WORDS} words per submission
            </motion.p>
          ) : inputError ? (
            <motion.p
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="text-xs font-medium text-hot-pink"
            >
              {inputError}
            </motion.p>
          ) : (
            <span />
          )}
        </AnimatePresence>
        <p className="text-right text-xs text-midnight-sky-400">{input.length}/{MAX_CHARS}</p>
      </div>

      <p className="rounded-2xl bg-midnight-sky-50 px-5 py-4 text-center text-sm font-light text-midnight-sky-500">
        Your words appear live in the cloud on the presenter's screen.
      </p>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   3. Open-ended — textarea + submit
   ───────────────────────────────────────────────────────────────────────── */

const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth']

/** Open-ended, one question at a time. When the host allows several answers,
 *  each gets its own numbered box: sent ones stay listed above, the boxes
 *  still to come show below, so nobody crams every answer into the first. */
function OpenEndedQuestion({
  submitting, onSubmit, submissionsUsed, maxSubmissions, sentTexts, initial, onDraft,
}: {
  submitting:      boolean
  onSubmit:        (text: string) => void
  submissionsUsed: number
  maxSubmissions:  number
  sentTexts:       string[]   // what this person already sent here, in order
  initial?:        string
  onDraft?:        (text: string) => void
}) {
  const [text, setText] = useState(initial ?? '')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { onDraft?.(text) }, [text])
  const box = useRef<HTMLTextAreaElement>(null)
  useAutoGrow(box, text)
  const MAX = 1000
  const multi   = maxSubmissions > 1
  const allUsed = submissionsUsed >= maxSubmissions
  const now     = submissionsUsed + 1   // the answer being written

  // Empty the box only once the answer has really gone — a failed send keeps the text
  const prevUsed = useRef(submissionsUsed)
  useEffect(() => {
    const grew = submissionsUsed > prevUsed.current
    prevUsed.current = submissionsUsed
    if (!grew) return
    setText('')
    if (submissionsUsed < maxSubmissions) box.current?.focus()
  }, [submissionsUsed, maxSubmissions])

  const handleSubmit = () => {
    const trimmed = text.trim()
    if (!trimmed || submitting || allUsed) return
    onSubmit(trimmed)
  }

  const sentCard = (i: number) => (
    <motion.div
      key={i}
      initial={{ opacity: 0, y: -6 }}
      animate={{ opacity: 1, y: 0 }}
      className="w-full rounded-2xl border border-midnight-sky-100 bg-midnight-sky-50/70 px-4 py-3 text-left"
    >
      <p className="flex items-center gap-1.5 text-xs font-semibold text-[#178a3a]">
        <Check className="size-3.5" strokeWidth={3} /> Answer {i + 1} sent
      </p>
      {sentTexts[i] && <p className="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-sm text-midnight-sky-600">{sentTexts[i]}</p>}
    </motion.div>
  )

  if (allUsed) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-5 py-10 text-center">
        <motion.div
          initial={{ scale: 0 }}
          animate={{ scale: 1 }}
          transition={{ type: 'spring', stiffness: 420, damping: 18 }}
          className="flex size-16 items-center justify-center rounded-full bg-hot-pink shadow-[0_0_32px_-4px] shadow-hot-pink/40"
        >
          <Check className="size-8 text-white" strokeWidth={2.5} />
        </motion.div>
        <div>
          <p className="text-lg font-semibold text-midnight-sky-900">
            {multi ? `All ${maxSubmissions} answers sent!` : 'Response recorded!'}
          </p>
          <p className="mt-1 font-light text-midnight-sky-500">Waiting for the next question…</p>
        </div>
        {multi && sentTexts.length > 0 && (
          <div className="flex w-full flex-col gap-2">{sentTexts.map((_, i) => sentCard(i))}</div>
        )}
      </div>
    )
  }

  return (
    <div className="flex flex-1 flex-col gap-3">
      {multi && (
        <div className="rounded-2xl border border-sky-blue/30 bg-sky-blue/10 px-4 py-3 text-sm leading-snug text-midnight-sky-800">
          <strong className="font-semibold">You can give up to {maxSubmissions} answers.</strong> Put one answer in each box — when you send it, the next box opens.
        </div>
      )}

      {/* Answers already sent */}
      {multi && Array.from({ length: submissionsUsed }, (_, i) => sentCard(i))}

      {/* The answer being written now */}
      <div>
        {multi && <p className="mb-1.5 text-sm font-semibold text-midnight-sky-900">Answer {now} of {maxSubmissions}</p>}
        <div className="relative">
          <textarea
            ref={box}
            value={text}
            onChange={e => setText(e.target.value.slice(0, MAX))}
            onKeyDown={e => e.key === 'Enter' && e.metaKey && handleSubmit()}
            placeholder={multi ? `Type your ${ORDINAL[submissionsUsed] ?? 'next'} answer…` : 'Share your thoughts…'}
            rows={multi ? 4 : 5}
            disabled={submitting}
            className={cn(
              'w-full resize-none overflow-hidden rounded-2xl border-2 border-midnight-sky-200 bg-white px-4 py-3.5 pb-7 text-base text-midnight-sky-900 placeholder:text-midnight-sky-400',
              'outline-none transition-[border-color,box-shadow] focus:border-hot-pink focus:ring-2 focus:ring-hot-pink/15',
              'disabled:opacity-50',
            )}
          />
          <span className="absolute bottom-3 right-4 text-xs text-midnight-sky-400">
            {text.length}/{MAX}
          </span>
        </div>
      </div>

      <AnimatePresence>
        {text.trim() && !submitting && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
          >
            <SubmitButton onClick={handleSubmit} label={multi ? `Send answer ${now} of ${maxSubmissions}` : 'Submit answer'} loading={submitting} />
          </motion.div>
        )}
      </AnimatePresence>

      {submitting && (
        <div className="flex justify-center py-2">
          <LoadingDots color="pink" />
        </div>
      )}

      {/* The boxes still to come */}
      {multi && Array.from({ length: maxSubmissions - now }, (_, k) => now + k + 1).map(i => (
        <div key={i} className="rounded-2xl border-2 border-dashed border-midnight-sky-200 px-4 py-3.5 text-sm text-midnight-sky-400">
          <span className="font-semibold text-midnight-sky-500">Answer {i}</span> · opens after you send answer {i - 1}
        </div>
      ))}
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   4. Rating — interactive star rows, one per parameter
   ───────────────────────────────────────────────────────────────────────── */

function RatingQuestion({
  parameters, ratingMax = 5, leftLabels = [], rightLabels = [], submitting, onSubmit, initial, onDraft,
}: {
  parameters: string[]
  ratingMax?: 5 | 10
  leftLabels?:  string[]
  rightLabels?: string[]
  submitting: boolean
  onSubmit:  (ratings: number[]) => void
  initial?:  number[]
  onDraft?:  (ratings: number[]) => void
}) {
  // -1 means "not yet rated". Submitted values are integers 0..ratingMax.
  const [ratings, setRatings] = useState<number[]>(() =>
    initial && initial.length === parameters.length ? initial : Array(parameters.length).fill(-1))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { onDraft?.(ratings) }, [ratings])
  // Build [0..N] scale — audience may want to vote 0 (e.g. "Terrible")
  const SCALE = Array.from({ length: ratingMax + 1 }, (_, i) => i)
  const allRated = ratings.every(r => r >= 0)

  const setRating = (row: number, v: number) =>
    setRatings(prev => { const n = [...prev]; n[row] = v; return n })

  return (
    <div className="flex flex-1 flex-col gap-3">
      {parameters.map((param, row) => {
        const selected = ratings[row]
        const left  = leftLabels[row]  ?? ''
        const right = rightLabels[row] ?? ''
        return (
          <motion.div
            key={`${param}-${row}`}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, delay: row * 0.09, ease: [0.16, 1, 0.3, 1] }}
            className="rounded-2xl border-2 border-midnight-sky-200 bg-white px-4 py-3 transition-colors"
            style={selected >= 0 ? { borderColor: 'rgba(255,0,101,0.3)', background: 'rgba(255,0,101,0.03)' } : {}}
          >
            <div className="mb-2 flex items-baseline justify-between gap-2">
              <p className="line-clamp-2 text-sm font-semibold text-midnight-sky-800">{param}</p>
              <AnimatePresence>
                {selected >= 0 && (
                  <motion.span
                    initial={{ opacity: 0, scale: 0.8 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0 }}
                    className="text-base font-extrabold tabular-nums text-hot-pink"
                  >
                    {selected}<span className="text-sm font-semibold text-midnight-sky-500">/{ratingMax}</span>
                  </motion.span>
                )}
              </AnimatePresence>
            </div>

            {/* Per-parameter end labels — only shown if configured */}
            {(left || right) && (
              <div className="mb-1 flex justify-between text-[10px] font-semibold uppercase tracking-wider text-midnight-sky-600">
                <span className="truncate pr-2">{left}</span>
                <span className="truncate pl-2 text-right">{right}</span>
              </div>
            )}

            {/* Number scale 0..ratingMax */}
            <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${SCALE.length}, minmax(0, 1fr))` }}>
              {SCALE.map(v => {
                const active = selected === v
                return (
                  <motion.button
                    key={v}
                    onClick={() => !submitting && setRating(row, v)}
                    whileTap={{ scale: 0.92 }}
                    animate={active ? { scale: [1, 1.08, 1] } : {}}
                    transition={{ duration: 0.22, ease: [0.34, 1.56, 0.64, 1] }}
                    className={cn(
                      'touch-manipulation rounded-lg border py-1.5 text-xs font-bold tabular-nums transition-colors focus:outline-none',
                      active
                        ? 'border-hot-pink bg-hot-pink text-white shadow-[0_0_18px_-2px] shadow-hot-pink/40'
                        : 'border-midnight-sky-200 bg-white text-midnight-sky-600 hover:border-hot-pink/40 hover:text-hot-pink',
                    )}
                  >
                    {v}
                  </motion.button>
                )
              })}
            </div>
          </motion.div>
        )
      })}

      <AnimatePresence>
        {allRated && (
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
          >
            <SubmitButton
              onClick={() => onSubmit(ratings.map(r => Math.max(0, r)))}
              label="Submit ratings"
              loading={submitting}
            />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Full-page helpers
   ───────────────────────────────────────────────────────────────────────── */

function FullPageSpinner() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-5 bg-white">
      <span className="text-sm font-bold tracking-tight text-midnight-sky-900">
        alaya <span className="text-hot-pink">pulse</span>
      </span>
      <LoadingDots color="pink" />
    </main>
  )
}

function FullPageMessage({ title, body, icon }: { title: string; body: string; icon?: string }) {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-4 bg-white px-6 text-center">
      {icon && <span className="text-5xl">{icon}</span>}
      <h2 className="text-2xl font-semibold text-midnight-sky-900">{title}</h2>
      <p className="max-w-xs font-light text-midnight-sky-500">{body}</p>
      <Link
        to="/"
        className="mt-4 rounded-xl bg-midnight-sky-100 px-5 py-2.5 text-sm font-medium text-midnight-sky-700 transition hover:bg-midnight-sky-200"
      >
        Go home
      </Link>
    </main>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Shared hot-pink submit button
   ───────────────────────────────────────────────────────────────────────── */

/* ─────────────────────────────────────────────────────────────────────────
   Ranking — tap the items in order of importance
   ───────────────────────────────────────────────────────────────────────── */

/**
 * Tapping rather than dragging: dragging a list on a phone is fiddly, and this
 * runs mid-session for people who've never seen the app. First tap is #1, next
 * is #2, and tapping a ranked item takes it back out (everything after it moves
 * up one), so a mistake is always one tap to fix.
 *
 * Submits the option indexes in chosen order — e.g. [2,0,3,1] means item 2 was
 * this person's #1.
 */
function RankingQuestion({ items, submitting, onSubmit, initial, onDraft }: {
  items:      string[]
  submitting: boolean
  onSubmit:   (order: number[]) => void
  initial?:   number[]
  onDraft?:   (order: number[]) => void
}) {
  const [order, setOrder] = useState<number[]>(() => (initial ?? []).filter(i => i < items.length))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { onDraft?.(order) }, [order])
  const complete = order.length === items.length && items.length > 0

  const toggle = (i: number) => {
    if (submitting) return
    setOrder(prev => (prev.includes(i) ? prev.filter(x => x !== i) : [...prev, i]))
  }

  return (
    <div className="flex flex-1 flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-sm font-medium text-midnight-sky-700">
          {complete
            ? 'All ranked — check your order, then submit'
            : order.length === 0
              ? 'Tap your #1 first, then keep going'
              : `Now tap your #${order.length + 1}`}
        </p>
        {order.length > 0 && (
          <button
            onClick={() => !submitting && setOrder([])}
            className="shrink-0 text-xs font-semibold text-midnight-sky-500 underline-offset-2 hover:text-hot-pink hover:underline"
          >
            Start over
          </button>
        )}
      </div>

      {items.map((item, i) => {
        const pos = order.indexOf(i)
        const ranked = pos >= 0
        return (
          <motion.button
            key={i}
            onClick={() => toggle(i)}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.4, delay: i * 0.06, ease: [0.16, 1, 0.3, 1] }}
            whileTap={{ scale: 0.98 }}
            className={cn(
              'flex w-full touch-manipulation items-center gap-3 rounded-2xl border-2 px-4 py-3.5 text-left transition-colors focus:outline-none',
              ranked
                ? 'border-hot-pink/40 bg-hot-pink/5'
                : 'border-midnight-sky-200 bg-white hover:border-hot-pink/30',
            )}
          >
            <span className={cn(
              'flex size-8 shrink-0 items-center justify-center rounded-full text-sm font-extrabold tabular-nums transition-colors',
              ranked
                ? 'bg-hot-pink text-white shadow-[0_0_14px_-2px] shadow-hot-pink/40'
                : 'border-2 border-dashed border-midnight-sky-300 text-midnight-sky-400',
            )}>
              {ranked ? pos + 1 : ''}
            </span>
            <span className={cn('min-w-0 flex-1 break-words text-base font-semibold leading-snug',
              ranked ? 'text-midnight-sky-900' : 'text-midnight-sky-700')}>
              {item}
            </span>
          </motion.button>
        )
      })}

      <AnimatePresence>
        {complete && (
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
          >
            <SubmitButton onClick={() => onSubmit(order)} label="Submit ranking" loading={submitting} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function SubmitButton({
  onClick, label = 'Submit', loading = false,
}: {
  onClick:  () => void
  label?:   string
  loading?: boolean
}) {
  return (
    <motion.button
      onClick={onClick}
      disabled={loading}
      whileTap={{ scale: 0.97 }}
      className="flex w-full items-center justify-center gap-2 rounded-2xl bg-hot-pink px-6 py-4 text-base font-medium text-white shadow-[0_0_24px_-6px] shadow-hot-pink/50 transition-all hover:shadow-[0_0_36px_-4px] hover:shadow-hot-pink/70 disabled:opacity-70"
    >
      {loading ? <LoadingDots /> : <>{label}<Send className="size-4" /></>}
    </motion.button>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Loading Dots
   ───────────────────────────────────────────────────────────────────────── */

function LoadingDots({ color = 'white' }: { color?: 'white' | 'pink' }) {
  return (
    <span className="flex items-center gap-1">
      {[0, 1, 2].map(i => (
        <motion.span
          key={i}
          className={cn('inline-block size-1.5 rounded-full', color === 'pink' ? 'bg-hot-pink' : 'bg-white')}
          animate={{ opacity: [0.3, 1, 0.3], y: [0, -3, 0] }}
          transition={{ duration: 0.8, repeat: Infinity, delay: i * 0.15, ease: 'easeInOut' }}
        />
      ))}
    </span>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Audience lobby screen — shown while presenter is in the pre-show lobby.
   Dark theme. Audience sees their avatar, a "show is about to start" message,
   and can send reactions that float on the presenter's lobby.
   ───────────────────────────────────────────────────────────────────────── */

function AudienceLobbyScreen({
  emoji, name, onReaction,
}: {
  emoji:      string
  name:       string
  onReaction: (type: ReactionType) => void
}) {
  return (
    <div className="relative flex min-h-screen flex-col overflow-hidden bg-midnight-sky-900">
      {/* Ambient orbs */}
      <div aria-hidden className="pointer-events-none absolute inset-0">
        <div className="absolute -bottom-40 -left-40 size-[500px] rounded-full bg-hot-pink/10 blur-[120px]" />
        <div className="absolute -right-40 -top-40 size-[400px] rounded-full bg-sky-blue/10 blur-[100px]" />
      </div>

      {/* Header */}
      <header className="relative z-10 px-5 py-5">
        <span className="text-sm font-bold tracking-tight text-white">
          alaya <span className="text-hot-pink">pulse</span>
        </span>
      </header>

      {/* Main content — vertically centred */}
      <div className="relative z-10 flex flex-1 flex-col items-center justify-center gap-5 px-6 text-center">

        {/* Avatar bubble — opacity fade avoids the iOS Safari compositing-layer
            issue that makes certain emoji (🐉 🦉 etc.) render invisibly when
            a scale transform is kept on the element after animation. */}
        {emoji && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.4, delay: 0.1 }}
            className="flex size-24 items-center justify-center rounded-full border border-white/15 bg-white/8 text-5xl"
          >
            {emoji}
          </motion.div>
        )}

        {/* Name greeting */}
        <motion.p
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.2 }}
          className="text-base font-medium text-white/60"
        >
          {name
            ? <>You're in, <span className="font-semibold text-white">{name}</span>!</>
            : <>You're in!</>}
        </motion.p>

        {/* Message */}
        <h2 className="text-2xl font-semibold text-white">The show is about to start</h2>
      </div>

      {/* Reaction bar — nudge + buttons grouped so the arrow points directly at the buttons */}
      <div className="relative z-10 flex flex-col items-center gap-4 pb-10 pt-4">
        <p className="text-sm font-medium text-white/50">Tap a reaction to hype up the room</p>
        <div className="flex items-center gap-3">
          {REACTION_CONFIG.map(r => (
            <motion.button
              key={r.type}
              onClick={() => onReaction(r.type)}
              whileTap={{ scale: 0.75 }}
              className="flex size-14 items-center justify-center rounded-2xl transition-all active:scale-90"
              title={r.label}
            >
              <span className="select-none text-4xl leading-none">{r.emoji}</span>
            </motion.button>
          ))}
        </div>
      </div>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Quiz feedback state — shown after answering an MCQ in quiz mode
   ───────────────────────────────────────────────────────────────────────── */

function QuizFeedbackState({ result, totalScore }: {
  result: { isCorrect: boolean; answerPts: number; speedPts: number; correctAnswer: string }
  totalScore: number
}) {
  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.95 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
      className="flex flex-1 flex-col items-center justify-center gap-6 py-10"
    >
      <div className="w-full max-w-sm rounded-2xl border border-midnight-sky-100 bg-white p-6 shadow-[0_4px_24px_-4px_rgba(0,0,121,0.12)]">
        <p className={cn(
          'mb-5 text-center text-xl font-bold tracking-wide',
          result.isCorrect ? 'text-fresh-green' : 'text-hot-pink',
        )}>
          {result.isCorrect ? 'CORRECT' : 'INCORRECT'}
        </p>
        <div className="space-y-2 text-sm">
          <div className="flex items-center justify-between">
            <span className="text-midnight-sky-500">Answer</span>
            <span className={cn('font-bold tabular-nums', result.answerPts > 0 ? 'text-fresh-green' : 'text-midnight-sky-400')}>
              +{result.answerPts}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-midnight-sky-500">Speed</span>
            <span className={cn('font-bold tabular-nums', result.speedPts > 0 ? 'text-sky-blue' : 'text-midnight-sky-400')}>
              +{result.speedPts}
            </span>
          </div>
          <div className="my-1 border-t border-midnight-sky-100" />
          <div className="flex items-center justify-between">
            <span className="font-semibold text-midnight-sky-700">Total</span>
            <span className="text-lg font-bold tabular-nums text-midnight-sky-900">
              {totalScore.toLocaleString()} pts
            </span>
          </div>
        </div>
      </div>
      <p className="text-sm font-light text-midnight-sky-500">
        Waiting for the next question…
      </p>
    </motion.div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   useSharedStored — state kept in localStorage under `key`, so every tab of
   this browser sees the same value. Re-reads when the key changes (e.g. the
   quiz name is entered) and when another tab writes it.
   ───────────────────────────────────────────────────────────────────────── */

function useSharedStored<T>(key: string, fallback: T) {
  const read = useCallback((): T => {
    try {
      const raw = localStorage.getItem(key)
      return raw ? JSON.parse(raw) as T : fallback
    } catch { return fallback }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const [value, setValue] = useState<T>(read)

  useEffect(() => {
    setValue(read())
    const onStorage = (e: StorageEvent) => { if (e.key === key) setValue(read()) }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [key, read])

  const set = useCallback((next: T | ((prev: T) => T)) => {
    setValue(prev => {
      const v = typeof next === 'function' ? (next as (p: T) => T)(prev) : next
      try { localStorage.setItem(key, JSON.stringify(v)) } catch {}
      return v
    })
  }, [key])

  return [value, set] as const
}

/* ─────────────────────────────────────────────────────────────────────────
   LeaderboardPhoneState — while the big screen reveals the leaderboard the
   phone says "eyes up"; once the winner is shown, each phone gets its own
   result: a celebration for the top 3 and "You won!" for first place.
   ───────────────────────────────────────────────────────────────────────── */

const ordinal = (n: number) => {
  const t = n % 100
  if (t >= 11 && t <= 13) return `${n}th`
  return `${n}${n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th'}`
}

function LeaderboardPhoneState({ ranks, slideId, personId }: { ranks?: QuizRanks; slideId?: string; personId: string }) {
  const ready = !!ranks && ranks.slideId === slideId
  const mine  = ready ? ranks!.ranks[personId] : undefined

  if (!ready) {
    return (
      <motion.div
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        className="flex flex-1 flex-col items-center justify-center gap-6 py-10 text-center"
      >
        <motion.div
          className="text-7xl"
          animate={{ y: [0, -10, 0], rotate: [0, -6, 6, 0] }}
          transition={{ duration: 1.6, repeat: Infinity, ease: 'easeInOut' }}
        >
          🏆
        </motion.div>
        <div>
          <h3 className="text-2xl font-semibold text-midnight-sky-900">Eyes on the big screen!</h3>
          <p className="mt-2 font-light text-midnight-sky-700">The leaderboard is being revealed…</p>
        </div>
      </motion.div>
    )
  }

  if (!mine) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 py-10 text-center">
        <div className="text-6xl">🎉</div>
        <h3 className="text-2xl font-semibold text-midnight-sky-900">Scores are in!</h3>
        <p className="font-light text-midnight-sky-700">Answer the quiz questions to get on the leaderboard.</p>
      </div>
    )
  }

  const [place, points] = mine
  const total   = ranks!.total
  const medal   = place === 1 ? '🏆' : place === 2 ? '🥈' : place === 3 ? '🥉' : place <= 10 ? '⭐' : '🎉'
  const title   = place === 1 ? 'You won!' : place <= 3 ? `${ordinal(place)} place!` : place <= 10 ? 'Top 10!' : 'Great effort!'
  const podium  = place <= 3
  const card    = place === 1
    ? 'bg-gradient-to-br from-golden-sun via-[#ffd84d] to-[#ffb300] text-midnight-sky-900 shadow-[0_20px_60px_-15px_rgba(255,199,9,0.8)]'
    : podium
      ? 'bg-gradient-to-br from-midnight-sky-800 to-midnight-sky-900 text-white shadow-[0_20px_50px_-15px_rgba(0,0,121,0.6)]'
      : 'bg-midnight-sky-50 text-midnight-sky-900'

  return (
    <div className="relative flex flex-1 flex-col items-center justify-center py-8 text-center">
      {podium && (
        <div aria-hidden className="pointer-events-none fixed inset-0 z-40">
          <Confetti pieces={place === 1 ? 90 : 50} waves={place === 1 ? 3 : 1} />
        </div>
      )}
      <motion.div
        initial={{ opacity: 0, scale: 0.6, y: 30 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        transition={{ type: 'spring', stiffness: 220, damping: 16 }}
        className={cn('relative w-full max-w-sm rounded-3xl px-6 py-9', card)}
      >
        <motion.div
          className="text-7xl"
          initial={{ scale: 0, rotate: -40 }}
          animate={place === 1
            ? { scale: [0, 1.3, 1], rotate: [-40, 10, 0], y: [0, 0, -6, 0] }
            : { scale: 1, rotate: 0 }}
          transition={place === 1
            ? { duration: 1.2, times: [0, 0.6, 1], ease: 'easeOut' }
            : { type: 'spring', stiffness: 300, damping: 14, delay: 0.15 }}
        >
          {medal}
        </motion.div>
        <h3 className={cn('mt-4 font-extrabold tracking-tight', place === 1 ? 'text-4xl' : 'text-3xl')}>{title}</h3>
        <p className={cn('mt-3 text-lg', podium ? 'opacity-90' : 'text-midnight-sky-700')}>
          You placed <span className="font-bold">{ordinal(place)}</span> of {total.toLocaleString()}
        </p>
        <p className="mt-5 text-4xl font-extrabold tabular-nums">
          <CountUp value={points} duration={1400} delay={400} /> <span className="text-xl font-bold">pts</span>
        </p>
      </motion.div>
    </div>
  )
}
