import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { motion } from 'framer-motion'
import { Check, Lock, Send } from 'lucide-react'
import { cn, optionLabel } from '@/lib/utils'
import { containsProfanity } from '@/lib/profanity'
import { subscribeToSession, submitResponse, getViewerId, type Session, type QuestionSlide, type QType } from '@/lib/session'
import { isSurvey, surveyOpen, type StoredTestBlockSlide, type StoredTestQuestion } from '@/lib/selfPacedTest'
import {
  preworkOpen, markPreworkSent, preworkSentSlides, formatCloseTime, questionWord, minutesFor, PREWORK_MARKER,
} from '@/lib/prework'
import { SurveyRunner } from '@/components/SurveyRunner'
import { OpenAnswer, ShortAnswers, RateItems, RankItems } from '@/components/TestRunner'

/* ─────────────────────────────────────────────────────────────────────────
   Before-the-show link — /p/<join code>
   People answer the questions the host picked, on a phone or a computer,
   before the session. Their answers go to that group's session, so the
   slides already hold them on the day. No code to type, no app.
   ───────────────────────────────────────────────────────────────────────── */

const OE_MAX = 1000
const STUCK_MS = 12000
const withTimeout = <T,>(p: Promise<T>, ms: number) => new Promise<T>((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timeout')), ms)
  p.then(v => { clearTimeout(t); resolve(v) }, e => { clearTimeout(t); reject(e) })
})

/** A live question in the shape the survey's answer boxes expect. */
function asSurveyQuestion(s: QuestionSlide): StoredTestQuestion {
  const lefts  = s.leftLabels  ?? s.options.map(() => s.leftLabel  ?? '')
  const rights = s.rightLabels ?? s.options.map(() => s.rightLabel ?? '')
  return {
    id: s.id, question: s.question, options: s.options ?? [], pick: 1, type: s.type,
    ...(s.type === 'wordcloud' ? { maxEntries: Math.min(10, Math.max(1, s.wcMaxSubmissions ?? 3)) } : {}),
    ...(s.type === 'rating' ? { ratingMax: Number(s.ratingMax) === 10 ? 10 as const : 5 as const, leftLabels: lefts, rightLabels: rights } : {}),
    ...(s.type === 'mcq' && (s.correctAnswers?.length ?? 0) > 1 ? { multi: true } : {}),
  }
}

type Answer = number[] | string[] | string | undefined

/** What gets sent for one question, or why it can't be yet. */
function prepare(s: QuestionSlide, a: Answer): { values: string[] } | { error: string } | null {
  if (s.type === 'mcq') {
    const picks = (Array.isArray(a) ? a : []) as number[]
    if (!picks.length) return null
    const multi = (s.correctAnswers?.length ?? 0) > 1
    return { values: [multi ? JSON.stringify([...picks].sort((x, y) => x - y)) : String(picks[0])] }
  }
  if (s.type === 'wordcloud') {
    const words = [...new Set(((Array.isArray(a) ? a : []) as string[]).map(w => String(w).trim().toLowerCase()).filter(Boolean))]
    if (!words.length) return null
    if (words.some(containsProfanity)) return { error: 'Please keep it appropriate — try a different word.' }
    return { values: words }
  }
  if (s.type === 'openended') {
    const t = typeof a === 'string' ? a.trim() : ''
    if (!t) return null
    if (t.length > OE_MAX) return { error: `Please keep it under ${OE_MAX.toLocaleString()} characters.` }
    return { values: [t] }
  }
  if (s.type === 'rating') {
    const r = (Array.isArray(a) ? a : []) as number[]
    const rated = r.filter(v => typeof v === 'number' && v >= 0).length
    if (!rated) return null
    if (rated < s.options.length) return { error: 'Rate every row, or leave them all blank.' }
    return { values: [JSON.stringify(r.slice(0, s.options.length))] }
  }
  if (s.type === 'ranking') {
    const o = (Array.isArray(a) ? a : []) as number[]
    if (!o.length) return null
    if (o.length < s.options.length) return { error: 'Put every item in order, or leave it blank.' }
    return { values: [JSON.stringify(o)] }
  }
  return null
}

export default function Prework() {
  const { code = '' } = useParams<{ code: string }>()
  const CODE = code.toUpperCase()
  const [session, setSession] = useState<Session | null | undefined>(undefined)
  useEffect(() => subscribeToSession(CODE, setSession), [CODE])

  // Re-check the closing time while the page is open
  const [now, setNow] = useState(Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(t) }, [])

  const p = session?.prework
  const picked = useMemo(() => {
    const ids = new Set(p?.slideIds ?? [])
    return (session?.slides ?? []).filter(s => ids.has(s.id))
  }, [session?.slides, p?.slideIds])
  const questions = picked.filter(s => s.type !== 'testblock') as QuestionSlide[]
  const surveys = picked.filter(s => s.type === 'testblock' && isSurvey(s as StoredTestBlockSlide)) as StoredTestBlockSlide[]

  const [answers, setAnswers] = useState<Record<string, Answer>>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [name, setName] = useState('')
  const [nameError, setNameError] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const [sentIds, setSentIds] = useState<string[]>(() => preworkSentSlides(CODE))
  const cards = useRef<Record<string, HTMLDivElement | null>>({})
  // A survey on this page was sent: look again at what's left to do
  const [, setSurveySent] = useState(0)

  const liveDone = questions.length > 0 && questions.every(q => sentIds.includes(q.id))
  const set = (id: string, v: Answer) => {
    setAnswers(prev => ({ ...prev, [id]: v }))
    if (errors[id]) setErrors(prev => { const n = { ...prev }; delete n[id]; return n })
    if (formError) setFormError(null)
  }

  /** One count per phone or computer, whichever part they sent (an anonymous
   *  survey and a named form from the same person still count once). */
  const sendMarker = (who: string) => submitResponse(CODE, {
    slideId: PREWORK_MARKER, type: 'prework' as QType, value: '', prework: true,
    respondentName: who || 'Anonymous', respondentId: getViewerId(),
  }).catch(e => console.warn('Could not count this person:', e))

  const send = async () => {
    if (sending) return
    const found: Record<string, string> = {}
    const out: { s: QuestionSlide; values: string[] }[] = []
    for (const s of questions) {
      const r = prepare(s, answers[s.id])
      if (!r) continue
      if ('error' in r) found[s.id] = r.error
      else out.push({ s, values: r.values })
    }
    const noName = !!p?.askNames && !name.trim()
    setErrors(found); setNameError(noName)
    const firstBad = questions.find(q => found[q.id])
    if (noName) { document.getElementById('prework-name')?.focus(); return }
    if (firstBad) { cards.current[firstBad.id]?.scrollIntoView({ behavior: 'smooth', block: 'center' }); return }
    if (!out.length) { setFormError('Answer at least one question before sending.'); return }
    setSending(true); setFormError(null)
    const who = p?.askNames ? name.trim() : ''
    try {
      for (const { s, values } of out) {
        for (const value of values) {
          await withTimeout(submitResponse(CODE, {
            slideId: s.id, type: s.type, value, prework: true,
            respondentName: who || 'Anonymous', respondentId: getViewerId(who),
          }), STUCK_MS)
        }
      }
      await sendMarker(who)
      const ids = questions.map(q => q.id)
      markPreworkSent(CODE, ids)
      setSentIds(prev => [...new Set([...prev, ...ids])])
      window.scrollTo({ top: 0, behavior: 'smooth' })
    } catch (e) {
      console.error('Pre-work: could not send —', e)
      setFormError(navigator.onLine
        ? 'Couldn’t reach the server. Your answers are still here — tap Send answers again.'
        : 'You’re offline. Reconnect to Wi-Fi or mobile data, then tap Send answers again.')
    } finally {
      setSending(false)
    }
  }

  /* ── Page frame ──────────────────────────────────────────────────── */
  const frame = (body: React.ReactNode, closes?: string) => (
    <main className="flex min-h-screen flex-col bg-midnight-sky-50/60">
      <header className="flex shrink-0 items-center justify-between gap-3 px-5 py-4">
        <span className="text-sm font-bold tracking-tight text-midnight-sky-900">alaya <span className="text-hot-pink">pulse</span></span>
        {closes && <span className="text-xs font-medium text-midnight-sky-500">{closes}</span>}
      </header>
      <div className="flex flex-1 flex-col px-4 pb-10 pt-1">{body}</div>
    </main>
  )
  const message = (title: string, text: string, extra?: React.ReactNode, icon: 'lock' | 'check' = 'lock') => frame(
    <div className="m-auto max-w-sm text-center">
      <div className={cn('mx-auto flex size-16 items-center justify-center rounded-full', icon === 'check' ? 'bg-hot-pink shadow-[0_0_40px_-4px] shadow-hot-pink/50' : 'bg-white')}>
        {icon === 'check' ? <Check className="size-8 text-white" strokeWidth={3} /> : <Lock className="size-7 text-midnight-sky-500" />}
      </div>
      <h1 className="mt-5 text-xl font-bold text-midnight-sky-900">{title}</h1>
      <p className="mt-2 text-sm leading-relaxed text-midnight-sky-500">{text}</p>
      {extra}
    </div>,
  )

  if (session === undefined) return frame(<p className="m-auto text-sm text-midnight-sky-400">Loading…</p>)
  if (session === null || !p) {
    return message('Link not found', 'Check the link, or ask whoever sent it for a new one.')
  }
  if (!preworkOpen(session, now)) {
    if (session.status === 'active') {
      return message('The session has started', 'Answers before the session are closed. You can join the session now.',
        <Link to={`/join?code=${CODE}`} className="mx-auto mt-6 inline-flex items-center gap-2 rounded-xl bg-hot-pink px-6 py-3 text-sm font-semibold text-white">Join the session</Link>)
    }
    // After the show a survey keeps taking answers until it's closed — offer it
    const stillOpen = session.status === 'ended' ? surveys.filter(b => surveyOpen(session.surveys?.[b.id], b, now)) : []
    if (stillOpen.length) {
      return frame(
        <div className="mx-auto flex w-full max-w-xl flex-col gap-3">
          <div className="rounded-2xl border border-midnight-sky-100 bg-white px-5 py-3.5 text-sm text-midnight-sky-600">
            The questions before the session have closed, but the survey is still open.
          </div>
          {stillOpen.map(b => (
            <SurveyRunner key={b.id} code={CODE} block={{ ...b, askNames: p.askNames }} state={session.surveys?.[b.id]} standalone
              onSent={who => { void sendMarker(who); setSurveySent(n => n + 1) }} />
          ))}
        </div>,
      )
    }
    return message('This link is closed', session.status === 'ended'
      ? 'The session has ended, so it isn’t taking answers any more.'
      : 'It isn’t taking answers any more. See you in the session.')
  }
  const surveysDone = surveys.every(b => {
    try { return !!JSON.parse(localStorage.getItem(`alaya-survey:${CODE}:${b.id}`) || 'null')?.submitted } catch { return false }
  })
  if ((questions.length === 0 || liveDone) && surveysDone && (questions.length > 0 || surveys.length > 0)) {
    return message('Thank you!', 'Your answers have been sent. See you in the session.', <p className="mt-6 text-xs text-midnight-sky-400">You can close this page.</p>, 'check')
  }

  const total = questions.length + surveys.reduce((n, b) => n + b.questions.length, 0)
  const closes = p.closeMode === 'date' && p.closeAt ? `Closes ${formatCloseTime(p.closeAt)}` : undefined

  return frame(
    <div className="mx-auto flex w-full max-w-xl flex-col gap-3">
      <div className="rounded-2xl border-t-4 border-midnight-sky-900 bg-white px-5 py-4 shadow-[0_2px_16px_-4px_rgba(0,0,121,0.12)]">
        <p className="text-[11px] font-bold uppercase tracking-widest text-hot-pink">Before the session</p>
        <h1 className="mt-1 text-xl font-bold leading-snug text-midnight-sky-900">{session.title}</h1>
        <p className="mt-1 text-sm text-midnight-sky-500">{questionWord(total)} · about {minutesFor(total)} minute{minutesFor(total) === 1 ? '' : 's'}</p>
        {questions.length > 0 && !liveDone && (
          <p className="mt-1 text-sm text-midnight-sky-500">{p.askNames ? 'Your name is recorded with your answers.' : 'Anonymous — your name isn’t recorded.'}</p>
        )}
      </div>

      {questions.length > 0 && (liveDone ? (
        <div className="flex items-center gap-3 rounded-2xl border border-fresh-green/40 bg-fresh-green/10 px-5 py-4 text-sm font-medium text-midnight-sky-800">
          <Check className="size-5 shrink-0 text-fresh-green" strokeWidth={2.5} />
          Your answers have been sent.{surveys.length > 0 && !surveysDone ? ' There’s one more part below.' : ''}
        </div>
      ) : (
        <>
          {p.askNames && (
            <div className={cn('rounded-2xl border bg-white px-5 py-4', nameError ? 'border-hot-pink/60' : 'border-midnight-sky-100')}>
              <label htmlFor="prework-name" className="text-base font-semibold text-midnight-sky-900">Your name <span className="text-hot-pink">*</span></label>
              <input
                id="prework-name"
                value={name}
                onChange={e => { setName(e.target.value); if (nameError) setNameError(false) }}
                placeholder="Ram Shrestha"
                autoComplete="name"
                className="mt-2 w-full rounded-xl border-2 border-midnight-sky-100 px-4 py-3 text-base text-midnight-sky-900 outline-none placeholder:text-midnight-sky-300 focus:border-sky-blue"
              />
              {nameError && <p className="mt-1.5 text-sm font-medium text-hot-pink">Enter your name</p>}
            </div>
          )}

          {questions.map((s, i) => {
            const q = asSurveyQuestion(s)
            const a = answers[s.id]
            const err = errors[s.id]
            const picks = (Array.isArray(a) ? a : []) as number[]
            const multi = !!q.multi
            return (
              <div key={s.id} ref={el => { cards.current[s.id] = el }}
                className={cn('rounded-2xl border bg-white px-5 py-4 transition-colors', err ? 'border-hot-pink/60 bg-hot-pink/[0.02]' : 'border-midnight-sky-100')}>
                {s.imgUrl && s.imgLayout !== 'background' && <img src={s.imgUrl} alt="" className="mb-3 max-h-48 w-full rounded-xl object-contain" />}
                <p className="text-base font-semibold leading-snug text-midnight-sky-900">{i + 1}. {s.question}</p>
                {s.type === 'mcq' && (
                  <>
                    {multi && <p className="mt-1 text-xs text-midnight-sky-500">Tick all that apply</p>}
                    <div className="mt-3 flex flex-col gap-2">
                      {s.options.map((o, k) => {
                        const on = picks.includes(k)
                        return (
                          <button key={k} type="button"
                            onClick={() => set(s.id, multi ? (on ? picks.filter(x => x !== k) : [...picks, k]) : (on ? [] : [k]))}
                            className={cn('flex items-center gap-3 rounded-xl border-2 px-3.5 py-3 text-left transition active:scale-[0.99]',
                              on ? 'border-sky-blue bg-sky-blue/10' : 'border-midnight-sky-100 bg-white')}>
                            <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-lg text-[11px] font-bold',
                              on ? 'bg-sky-blue text-white' : 'bg-midnight-sky-50 text-midnight-sky-500')}>
                              {on ? <Check className="size-3.5" strokeWidth={3} /> : optionLabel(k, s.options.length)}
                            </span>
                            <span className="text-base text-midnight-sky-900">{o}</span>
                          </button>
                        )
                      })}
                    </div>
                  </>
                )}
                {s.type === 'openended' && <OpenAnswer compact q={q} value={typeof a === 'string' ? a : ''} onChange={v => set(s.id, v)} />}
                {s.type === 'wordcloud' && <ShortAnswers q={q} value={Array.isArray(a) ? a as string[] : []} onChange={v => set(s.id, v)} />}
                {s.type === 'rating' && <RateItems q={q} value={Array.isArray(a) ? a as number[] : []} onChange={v => set(s.id, v)} />}
                {s.type === 'ranking' && <RankItems q={q} value={Array.isArray(a) ? a as number[] : []} onChange={v => set(s.id, v)} />}
                {err && <p className="mt-2 text-sm font-medium text-hot-pink">{err}</p>}
              </div>
            )
          })}

          {formError && <p className="text-center text-sm font-medium text-hot-pink">{formError}</p>}
          <motion.button
            whileTap={{ scale: 0.98 }}
            onClick={send}
            disabled={sending}
            className="mt-1 flex w-full items-center justify-center gap-2 rounded-2xl bg-hot-pink py-3.5 text-base font-semibold text-white shadow-[0_0_24px_-6px] shadow-hot-pink/60 disabled:opacity-60"
          >
            {sending ? 'Sending…' : <>Send answers <Send className="size-4" /></>}
          </motion.button>
        </>
      ))}

      {surveys.map(b => (
        <div key={b.id} className={questions.length > 0 ? 'mt-4' : ''}>
          <SurveyRunner
            code={CODE}
            // The link's Anonymous / Ask for names applies to its surveys too
            block={{ ...b, askNames: p.askNames }}
            state={session.surveys?.[b.id]}
            defaultName={name.trim()}
            standalone
            prework
            onSent={who => { void sendMarker(who); setSurveySent(n => n + 1) }}
          />
        </div>
      ))}
    </div>,
    closes,
  )
}
