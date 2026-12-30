import { useEffect, useMemo, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { QRCodeCanvas } from 'qrcode.react'
import { Check, Copy, Download, Link2, Mail, MoreVertical, Plus, QrCode, X, Lock, Unlock, Pencil, Clock, Trash2, Eye } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useIsPhone } from '@/lib/useIsPhone'
import { isSurvey, testMembership } from '@/lib/selfPacedTest'
import type { Session } from '@/lib/session'
import {
  preworkProblem, preworkOpen, preworkLink, emailText, closeSummary, formatShortDay, defaultCloseAt,
  msToInputs, inputsToMs, todayYmd, type CloseMode, type DeckPrework, type PreworkGroup,
} from '@/lib/prework'

/* ─────────────────────────────────────────────────────────────────────────
   Share before the show — the window
   Groups: one link and join code each. Questions: which slides go in the
   link. Settings: names, and what happens on the day.
   ───────────────────────────────────────────────────────────────────────── */

const QTYPE_LABEL: Record<string, string> = { mcq: 'Multiple choice', wordcloud: 'Word cloud', openended: 'Written answer', rating: 'Rating', ranking: 'Ranking' }
const TYPE_STYLE: Record<string, string> = {
  mcq: 'bg-hot-pink/10 text-hot-pink', wordcloud: 'bg-sky-blue/10 text-[#0077b3]', openended: 'bg-fresh-green/15 text-[#0b6b2c]',
  rating: 'bg-golden-sun/20 text-[#8a6a00]', ranking: 'bg-midnight-sky-100 text-midnight-sky-800', survey: 'bg-hot-pink/10 text-hot-pink', test: 'bg-golden-sun/20 text-[#8a6a00]',
}

export type GroupDraft = { name: string; sessionDate?: string; closeMode: CloseMode; closeAt?: number }
type Counts = { people: number; perSlide: Record<string, number> }

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySlide = any

export function ShareBeforeShowDialog({
  deckTitle, slides, isQuiz, prework, sessions, counts, blocked,
  onSettings, onAddGroup, onUpdateGroup, onCloseGroup, onRemoveGroup, onClose,
}: {
  deckTitle:  string
  slides:     AnySlide[]
  isQuiz:     boolean
  prework:    DeckPrework
  sessions:   Record<string, Session | null | undefined>
  counts:     Record<string, Counts | undefined>
  /** Why links can't be made yet (e.g. the deck isn't saved to an account). */
  blocked?:   string | null
  onSettings:    (patch: Partial<Pick<DeckPrework, 'slideIds' | 'askNames' | 'duringShow'>>) => Promise<void> | void
  onAddGroup:    (g: GroupDraft) => Promise<void>
  onUpdateGroup: (g: PreworkGroup, patch: Partial<GroupDraft>) => Promise<void>
  onCloseGroup:  (g: PreworkGroup, closed: boolean) => Promise<void>
  onRemoveGroup: (g: PreworkGroup, label: string) => Promise<void>
  onClose:    () => void
}) {
  const [tab, setTab] = useState<'groups' | 'questions' | 'settings'>(prework.slideIds.length ? 'groups' : 'questions')
  const [toast, setToast] = useState<string | null>(null)
  const flash = (t: string) => { setToast(t); window.setTimeout(() => setToast(null), 2200) }
  const [adding, setAdding] = useState(prework.groups.length === 0)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  /* Slides that could go in the link, in deck order */
  const items = useMemo(() => {
    const inBlock = testMembership(slides)
    const out: { id: string; title: string; kind: string; detail?: string; problem: string | null }[] = []
    for (const s of slides) {
      if (s.type === 'testblock' && !Array.isArray(s.questions)) {
        const n = slides.filter((x: AnySlide) => inBlock.get(x.id) === s.id).length
        out.push({ id: s.id, title: s.title?.trim() || (isSurvey(s) ? 'Survey' : 'Self-paced test'), kind: isSurvey(s) ? 'survey' : 'test',
          detail: `${n} question${n === 1 ? '' : 's'}`, problem: preworkProblem(s, isQuiz) })
      } else if (QTYPE_LABEL[s.type] && !inBlock.has(s.id)) {
        out.push({ id: s.id, title: s.question?.trim() || 'Untitled question', kind: s.type, problem: preworkProblem(s, isQuiz) })
      }
    }
    return out
  }, [slides, isQuiz])
  const picked = new Set(prework.slideIds.filter(id => items.some(i => i.id === id && !i.problem)))
  const pickedCount = picked.size
  const questionCount = items.filter(i => picked.has(i.id)).reduce((n, i) => n + (i.kind === 'survey' ? Number(i.detail?.split(' ')[0]) || 1 : 1), 0)

  const toggle = (id: string) => {
    const next = picked.has(id) ? [...picked].filter(x => x !== id) : [...picked, id]
    const order = items.map(i => i.id)
    void onSettings({ slideIds: next.sort((a, b) => order.indexOf(a) - order.indexOf(b)) })
  }

  const copy = async (text: string, done: string) => {
    try { await navigator.clipboard.writeText(text); flash(done) } catch { flash('Couldn’t copy — select the text and copy it instead') }
  }

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setErr(null)
    try { await fn() } catch (e) { setErr(e instanceof Error ? e.message : 'Something went wrong — please try again.') } finally { setBusy(false) }
  }

  const totalPeople = prework.groups.reduce((n, g) => n + (counts[g.code]?.people ?? 0), 0)
  // On a phone: a sheet from the bottom that scrolls inside, buttons always in reach
  const phone = useIsPhone()

  return (
    <motion.div
      initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
      className={phone
        ? 'fixed inset-0 z-50 flex items-end justify-center bg-midnight-sky-900/50'
        : 'fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-midnight-sky-900/50 px-4 py-10 backdrop-blur-sm'}
      onClick={onClose}
    >
      <motion.div
        {...(phone
          ? { initial: { y: '100%' }, animate: { y: 0 }, exit: { y: '100%' }, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } }
          : { initial: { opacity: 0, scale: 0.97, y: 12 }, animate: { opacity: 1, scale: 1, y: 0 }, exit: { opacity: 0, scale: 0.97, y: 12 }, transition: { duration: 0.2, ease: [0.16, 1, 0.3, 1] } })}
        onClick={e => e.stopPropagation()}
        role="dialog" aria-modal="true" aria-labelledby="sbs-title"
        className={phone
          ? 'relative flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-3xl bg-white shadow-[0_-10px_30px_rgba(0,0,40,0.25)]'
          : 'relative w-full max-w-2xl overflow-hidden rounded-2xl border border-midnight-sky-100 bg-white shadow-2xl'}
      >
        {phone && <div className="mx-auto mt-2.5 h-1.5 w-10 shrink-0 rounded-full bg-midnight-sky-200" />}
        <div className={cn('flex items-start gap-3 pb-3', phone ? 'px-5 pt-3' : 'px-6 pt-5')}>
          <div className="min-w-0 flex-1">
            <h3 id="sbs-title" className="text-lg font-semibold text-midnight-sky-900">Share before the show</h3>
            <p className="mt-0.5 text-sm text-midnight-sky-500">People answer some questions before the session. On the day, their answers are already on the slides.</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="rounded-lg p-1.5 text-midnight-sky-400 transition hover:bg-midnight-sky-50 hover:text-midnight-sky-700"><X className="size-4" /></button>
        </div>

        <div className={cn('flex shrink-0 gap-1 overflow-x-auto border-b border-midnight-sky-100', phone ? 'px-4' : 'px-6')}>
          {([['groups', `Groups${prework.groups.length ? ` (${prework.groups.length})` : ''}`], ['questions', `Questions (${pickedCount})`], ['settings', 'Settings']] as const).map(([k, label]) => (
            <button key={k} onClick={() => setTab(k)}
              className={cn('-mb-px shrink-0 whitespace-nowrap border-b-2 px-3 py-2.5 text-sm transition', tab === k ? 'border-hot-pink font-semibold text-midnight-sky-900' : 'border-transparent font-medium text-midnight-sky-500 hover:text-midnight-sky-800')}>
              {label}
            </button>
          ))}
        </div>

        <div className={phone ? 'min-h-0 flex-1 overflow-y-auto' : undefined}>
        {blocked && (
          <div className="mx-6 mt-4 rounded-xl border border-golden-sun/50 bg-golden-sun/10 px-4 py-3 text-sm text-midnight-sky-800">{blocked}</div>
        )}

        {/* ── Questions ──────────────────────────────────────────────── */}
        {tab === 'questions' && (
          <div className="px-6 py-4">
            <p className="mb-2 text-xs text-midnight-sky-500">Tick what people answer before the session. Every group gets the same questions.</p>
            {items.length === 0 && <p className="rounded-xl bg-midnight-sky-50 px-4 py-6 text-center text-sm text-midnight-sky-500">This deck has no questions yet. Add a question or a survey first.</p>}
            <div className="flex flex-col gap-1">
              {items.map(i => {
                const on = picked.has(i.id)
                return (
                  <button key={i.id} disabled={!!i.problem} onClick={() => toggle(i.id)}
                    className={cn('flex items-center gap-3 rounded-xl px-3 py-2.5 text-left transition', i.problem ? 'cursor-not-allowed' : 'hover:bg-midnight-sky-50')}>
                    <span className={cn('flex size-[18px] shrink-0 items-center justify-center rounded-[5px] border-2', on ? 'border-hot-pink bg-hot-pink' : 'border-midnight-sky-200', i.problem && 'opacity-40')}>
                      {on && <Check className="size-3 text-white" strokeWidth={3.5} />}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className={cn('block truncate text-sm', i.problem ? 'text-midnight-sky-400' : 'text-midnight-sky-900')}>{i.title}{i.detail ? <span className="text-midnight-sky-400"> · {i.detail}</span> : null}</span>
                      {i.problem && <span className="block text-xs text-hot-pink/90">{i.problem}</span>}
                    </span>
                    <span className={cn('shrink-0 rounded-md px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide', TYPE_STYLE[i.kind], i.problem && 'opacity-50')}>
                      {i.kind === 'survey' ? 'Survey' : i.kind === 'test' ? 'Self-paced test' : QTYPE_LABEL[i.kind]}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        {/* ── Settings ───────────────────────────────────────────────── */}
        {tab === 'settings' && (
          <div className="flex flex-col gap-5 px-6 py-5">
            <div>
              <p className="mb-2 text-xs font-semibold text-midnight-sky-800">Names</p>
              <Choice value={prework.askNames ? 'names' : 'anon'} onChange={v => void onSettings({ askNames: v === 'names' })} options={[
                ['anon', 'Anonymous', 'No names are recorded'],
                ['names', 'Ask for names', 'Results shows who has done the pre-work'],
              ]} />
              <p className="mt-2 text-xs text-midnight-sky-400">Applies to everything in the link, surveys included. During the show, a survey uses its own setting.</p>
            </div>
            <div>
              <p className="mb-2 text-xs font-semibold text-midnight-sky-800">During the show</p>
              <Choice value={prework.duringShow} onChange={v => void onSettings({ duringShow: v as 'open' | 'closed' })} options={[
                ['open', 'The room can still answer', 'Anyone who missed the pre-work answers on the day. Their answers are added.'],
                ['closed', 'Show the answers only', 'Closed. The slide shows the pre-work answers and nobody can add more.'],
              ]} />
            </div>
          </div>
        )}

        {/* ── Groups ─────────────────────────────────────────────────── */}
        {tab === 'groups' && (
          <div className="px-6 py-4">
            {pickedCount === 0 ? (
              <div className="rounded-xl bg-midnight-sky-50 px-4 py-5 text-center text-sm text-midnight-sky-600">
                Pick the questions first.
                <button onClick={() => setTab('questions')} className="ml-1.5 font-semibold text-hot-pink underline-offset-2 hover:underline">Choose questions</button>
              </div>
            ) : (
              <>
                <div className="flex flex-col gap-2.5">
                  {prework.groups.map(g => (
                    <GroupRow key={g.id} g={g} session={sessions[g.code]} count={counts[g.code]?.people ?? 0} questionCount={questionCount}
                      busy={busy} onCopy={copy} onUpdate={patch => run(() => onUpdateGroup(g, patch))} onCloseLink={closed => run(() => onCloseGroup(g, closed))}
                      onRemove={label => run(() => onRemoveGroup(g, label))} />
                  ))}
                </div>
                {adding ? (
                  <GroupForm first={prework.groups.length === 0} busy={busy} disabled={!!blocked}
                    onCancel={prework.groups.length ? () => setAdding(false) : undefined}
                    onSave={g => run(async () => { await onAddGroup(g); setAdding(false); flash('Link ready. Copy it into your email.') })} />
                ) : (
                  <button onClick={() => setAdding(true)} disabled={!!blocked}
                    className="mt-3 flex w-full items-center gap-2 rounded-xl border-2 border-dashed border-midnight-sky-200 px-4 py-3 text-sm font-semibold text-midnight-sky-700 transition hover:border-midnight-sky-300 hover:bg-midnight-sky-50 disabled:opacity-50">
                    <Plus className="size-4" /> Add a group
                  </button>
                )}
              </>
            )}
            {err && <p className="mt-3 text-sm font-medium text-red-600">{err}</p>}
          </div>
        )}
        </div>

        <div className={cn('flex shrink-0 items-center justify-between gap-3 border-t border-midnight-sky-100 px-6', phone ? 'pb-[max(env(safe-area-inset-bottom),14px)] pt-3.5' : 'py-3.5')}>
          <span className="text-xs text-midnight-sky-500">
            {prework.groups.length ? `${prework.groups.length} group${prework.groups.length === 1 ? '' : 's'} · ${totalPeople} ${totalPeople === 1 ? 'person has' : 'people have'} answered` : deckTitle}
          </span>
          <button onClick={onClose} className={cn('shrink-0 rounded-xl bg-midnight-sky-900 text-sm font-semibold text-white transition hover:bg-midnight-sky-800', phone ? 'px-6 py-3' : 'px-4 py-2')}>Done</button>
        </div>

        <AnimatePresence>
          {toast && (
            <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 8 }}
              className={cn('pointer-events-none absolute left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-xl bg-midnight-sky-900 px-4 py-2 text-sm font-medium text-white shadow-lg',
                phone ? 'bottom-24 w-[calc(100%-32px)]' : 'bottom-16 whitespace-nowrap')}>
              <Check className="size-4 shrink-0 text-fresh-green" /> {toast}
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </motion.div>
  )
}

/* ── A row of options to pick one ───────────────────────────────────────── */
function Choice({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: [string, string, string?][] }) {
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {options.map(([v, label, hint]) => (
        <button key={v} onClick={() => onChange(v)}
          className={cn('rounded-xl border-2 px-3.5 py-2.5 text-left transition', value === v ? 'border-midnight-sky-900 bg-midnight-sky-50/60' : 'border-midnight-sky-100 hover:border-midnight-sky-200')}>
          <span className="block text-sm font-semibold text-midnight-sky-900">{label}</span>
          {hint && <span className="mt-0.5 block text-xs leading-snug text-midnight-sky-500">{hint}</span>}
        </button>
      ))}
    </div>
  )
}

/* ── When the link stops taking answers ─────────────────────────────────── */
function ClosingPicker({ mode, at, sessionDate, onChange }: {
  mode: CloseMode; at?: number; sessionDate?: string
  onChange: (mode: CloseMode, at?: number) => void
}) {
  const fallback = at ?? defaultCloseAt(sessionDate) ?? inputsToMs(todayYmd(new Date(Date.now() + 86400000)), '17:00')
  const { date, time } = msToInputs(fallback)
  const pill = (m: CloseMode, label: string) => (
    <button key={m} type="button" onClick={() => onChange(m, m === 'date' ? fallback : undefined)}
      className={cn('rounded-lg border px-3 py-1.5 text-xs font-medium transition', mode === m ? 'border-midnight-sky-900 bg-midnight-sky-900 text-white' : 'border-midnight-sky-200 text-midnight-sky-700 hover:border-midnight-sky-300')}>
      {label}
    </button>
  )
  return (
    <div>
      <div className="flex flex-wrap gap-1.5">{pill('show', 'When the show starts')}{pill('date', 'On a date')}{pill('manual', 'When I close it')}</div>
      <p className="mt-1.5 text-xs text-midnight-sky-500">
        {mode === 'show' ? 'The link closes as soon as you press Start Show for this group. A survey in it stays open until you close it.'
          : mode === 'date' ? 'The link stops taking answers at this time, before or after the show.'
          : 'The link stays open, even after the show, until you close it here.'}
      </p>
      {mode === 'date' && (
        <div className="mt-2 flex flex-wrap gap-2">
          <input type="date" value={date} onChange={e => e.target.value && onChange('date', inputsToMs(e.target.value, time))}
            className="rounded-lg border border-midnight-sky-200 px-2.5 py-1.5 text-sm text-midnight-sky-900 outline-none focus:border-sky-blue" />
          <input type="time" value={time} onChange={e => onChange('date', inputsToMs(date, e.target.value))}
            className="rounded-lg border border-midnight-sky-200 px-2.5 py-1.5 text-sm text-midnight-sky-900 outline-none focus:border-sky-blue" />
        </div>
      )}
    </div>
  )
}

/* ── New group ──────────────────────────────────────────────────────────── */
function GroupForm({ first, busy, disabled, onSave, onCancel }: {
  first: boolean; busy: boolean; disabled: boolean
  onSave: (g: GroupDraft) => void; onCancel?: () => void
}) {
  const [name, setName] = useState('')
  const [sessionDate, setSessionDate] = useState('')
  const [mode, setMode] = useState<CloseMode>('show')
  const [at, setAt] = useState<number | undefined>(undefined)
  const [touchedClose, setTouchedClose] = useState(false)
  const nameRef = useRef<HTMLInputElement>(null)
  useEffect(() => { nameRef.current?.focus() }, [])
  const ok = name.trim().length > 0
  return (
    <div className={cn('rounded-xl border border-midnight-sky-200 bg-midnight-sky-50/50 p-4', !first && 'mt-3')}>
      <p className="text-sm font-semibold text-midnight-sky-900">{first ? 'Your first group' : 'New group'}</p>
      <p className="mt-0.5 text-xs text-midnight-sky-500">Each group gets its own link and join code, so its answers stay separate.</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-[1fr_11rem]">
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-midnight-sky-700">Group name</span>
          <input ref={nameRef} value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Cohort 4 · Sydney" maxLength={80}
            onKeyDown={e => { if (e.key === 'Enter' && ok && !busy) onSave({ name: name.trim(), sessionDate: sessionDate || undefined, closeMode: mode, closeAt: at }) }}
            className="w-full rounded-lg border border-midnight-sky-200 bg-white px-3 py-2 text-sm text-midnight-sky-900 outline-none focus:border-sky-blue" />
        </label>
        <label className="block">
          <span className="mb-1 block text-xs font-medium text-midnight-sky-700">Session date <span className="font-normal text-midnight-sky-400">(optional)</span></span>
          <input type="date" value={sessionDate} onChange={e => {
            setSessionDate(e.target.value)
            // Picking the day fills in "5 pm the day before" — unless they chose a closing already
            if (!touchedClose && e.target.value) { setMode('date'); setAt(defaultCloseAt(e.target.value)) }
          }}
            className="w-full rounded-lg border border-midnight-sky-200 bg-white px-3 py-2 text-sm text-midnight-sky-900 outline-none focus:border-sky-blue" />
        </label>
      </div>
      <p className="mb-1.5 mt-3 text-xs font-medium text-midnight-sky-700">Stop taking answers</p>
      <ClosingPicker mode={mode} at={at} sessionDate={sessionDate || undefined} onChange={(m, a) => { setTouchedClose(true); setMode(m); setAt(a) }} />
      <div className="mt-4 flex justify-end gap-2">
        {onCancel && <button onClick={onCancel} className="rounded-lg px-3 py-2 text-sm font-medium text-midnight-sky-600 hover:bg-white">Cancel</button>}
        <button disabled={!ok || busy || disabled} onClick={() => onSave({ name: name.trim(), sessionDate: sessionDate || undefined, closeMode: mode, closeAt: at })}
          className="flex items-center gap-2 rounded-lg bg-hot-pink px-4 py-2 text-sm font-semibold text-white transition hover:bg-hot-pink/90 disabled:opacity-50">
          <Link2 className="size-4" /> {busy ? 'Making the link…' : 'Create link'}
        </button>
      </div>
    </div>
  )
}

/* ── One group ──────────────────────────────────────────────────────────── */
function GroupRow({ g, session, count, questionCount, busy, onCopy, onUpdate, onCloseLink, onRemove }: {
  g: PreworkGroup; session: Session | null | undefined; count: number; questionCount: number; busy: boolean
  onCopy: (text: string, done: string) => void
  onUpdate: (patch: Partial<GroupDraft>) => void
  onCloseLink: (closed: boolean) => void
  onRemove: (label: string) => void
}) {
  const phone = useIsPhone()
  const [menu, setMenu] = useState(false)
  const [mode, setMode] = useState<'view' | 'rename' | 'closing' | 'qr' | 'remove'>('view')
  const [name, setName] = useState(g.name)
  const menuRef = useRef<HTMLDivElement>(null)
  const qrRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!menu) return
    const h = (e: MouseEvent) => { if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [menu])

  const open = preworkOpen(session)
  const status = !session ? { t: '…', c: 'border-midnight-sky-200 text-midnight-sky-400' }
    : session.status === 'active' ? { t: open ? 'Session running · link open' : 'Session running', c: 'border-sky-blue/40 bg-sky-blue/10 text-[#0077b3]' }
    : open ? { t: session.status === 'ended' ? 'Session ended · link open' : 'Open', c: 'border-fresh-green/50 bg-fresh-green/15 text-[#0b5d27]' }
    : session.status === 'ended' ? { t: 'Session ended · link closed', c: 'border-midnight-sky-200 bg-white text-midnight-sky-500' }
    : { t: 'Closed, ready to present', c: 'border-golden-sun/60 bg-golden-sun/15 text-[#8a6a00]' }
  const link = preworkLink(g.code)

  const downloadQr = () => {
    const canvas = qrRef.current?.querySelector('canvas')
    if (!canvas) return
    const a = document.createElement('a')
    a.href = canvas.toDataURL('image/png')
    a.download = `${g.name.replace(/[^\w\- ]+/g, '').trim() || 'group'} QR code.png`
    a.click()
  }

  const item = (icon: React.ReactNode, label: string, fn: () => void, danger = false) => (
    <button onClick={() => { setMenu(false); fn() }}
      className={cn('flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-sm transition', danger ? 'text-red-600 hover:bg-red-50' : 'text-midnight-sky-800 hover:bg-midnight-sky-50')}>
      {icon}{label}
    </button>
  )

  return (
    <div className="rounded-xl border border-midnight-sky-200 px-4 py-3">
      <div className={cn('flex items-start', phone ? 'flex-wrap gap-x-2 gap-y-2.5' : 'gap-3')}>
        <div className={cn('min-w-0', phone ? 'basis-full' : 'flex-1')}>
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 truncate text-sm font-semibold text-midnight-sky-900">{g.name}</span>
            <span className={cn('rounded-full border px-2 py-0.5 text-[10.5px] font-semibold', status.c)}>{status.t}</span>
          </div>
          <p className="mt-1 text-xs text-midnight-sky-500">
            Code <span className="font-semibold tracking-[0.12em] text-midnight-sky-800">{g.code}</span>
            {' · '}{count} {count === 1 ? 'answer' : 'answers'}
            {session?.status === 'prework' && <> · {closeSummary(g)}</>}
            {g.sessionDate && <> · session {formatShortDay(g.sessionDate)}</>}
          </p>
        </div>
        <button onClick={() => onCopy(link, 'Link copied. Paste it into your email.')}
          className={cn('flex shrink-0 items-center gap-1.5 rounded-lg font-semibold transition', phone ? 'flex-1 justify-center px-3 py-2.5 text-sm' : 'px-3 py-1.5 text-xs',
            open ? 'bg-hot-pink text-white hover:bg-hot-pink/90' : 'border border-midnight-sky-200 text-midnight-sky-700 hover:bg-midnight-sky-50')}>
          <Copy className="size-3.5" /> Copy link
        </button>
        <div ref={menuRef} className="relative shrink-0">
          <button onClick={() => setMenu(v => !v)} aria-label={`More for ${g.name}`}
            className={cn('rounded-lg border border-midnight-sky-200 text-midnight-sky-600 transition hover:bg-midnight-sky-50', phone ? 'p-2.5' : 'p-1.5')}>
            <MoreVertical className="size-4" />
          </button>
          {menu && (
            <div className="absolute right-0 top-full z-20 mt-1 w-56 rounded-xl border border-midnight-sky-100 bg-white p-1.5 shadow-xl">
              {item(<Mail className="size-4 text-midnight-sky-500" />, 'Copy email text', () => onCopy(emailText(g, questionCount), 'Email text copied. Paste it into your email.'))}
              {item(<QrCode className="size-4 text-midnight-sky-500" />, 'Show QR code', () => setMode('qr'))}
              {item(<Eye className="size-4 text-midnight-sky-500" />, 'Open the link', () => window.open(link, '_blank', 'noopener'))}
              {item(<Pencil className="size-4 text-midnight-sky-500" />, 'Rename', () => { setName(g.name); setMode('rename') })}
              {(session?.status === 'prework' || open) && item(<Clock className="size-4 text-midnight-sky-500" />, 'Change closing time', () => setMode('closing'))}
              {open
                ? item(<Lock className="size-4 text-midnight-sky-500" />, 'Close the link now', () => onCloseLink(true))
                : session && item(<Unlock className="size-4 text-midnight-sky-500" />, 'Open the link again', () => onCloseLink(false))}
              <div className="my-1 h-px bg-midnight-sky-100" />
              {item(<Trash2 className="size-4" />, 'Remove group', () => { setName(g.name); setMode('remove') }, true)}
            </div>
          )}
        </div>
      </div>

      {mode === 'rename' && (
        <div className="mt-3 flex gap-2">
          <input autoFocus value={name} onChange={e => setName(e.target.value)} maxLength={80}
            onKeyDown={e => { if (e.key === 'Enter' && name.trim()) { onUpdate({ name: name.trim() }); setMode('view') } if (e.key === 'Escape') setMode('view') }}
            className="min-w-0 flex-1 rounded-lg border border-midnight-sky-200 px-3 py-1.5 text-sm outline-none focus:border-sky-blue" />
          <button disabled={!name.trim()} onClick={() => { onUpdate({ name: name.trim() }); setMode('view') }} className="rounded-lg bg-midnight-sky-900 px-3 py-1.5 text-sm font-semibold text-white disabled:opacity-50">Save</button>
          <button onClick={() => setMode('view')} className="rounded-lg px-3 py-1.5 text-sm text-midnight-sky-600 hover:bg-midnight-sky-50">Cancel</button>
        </div>
      )}
      {mode === 'closing' && (
        <div className="mt-3 rounded-lg bg-midnight-sky-50/60 p-3">
          <ClosingPicker mode={g.closeMode} at={g.closeAt} sessionDate={g.sessionDate} onChange={(m, a) => onUpdate({ closeMode: m, closeAt: a })} />
          <button onClick={() => setMode('view')} className="mt-2 text-xs font-semibold text-midnight-sky-700 underline-offset-2 hover:underline">Done</button>
        </div>
      )}
      {mode === 'qr' && (
        <div className="mt-3 flex items-center gap-4 rounded-lg bg-midnight-sky-50/60 p-3">
          <div ref={qrRef} className="rounded-lg bg-white p-2"><QRCodeCanvas value={link} size={112} fgColor="#000079" level="M" marginSize={1} /></div>
          <div className="min-w-0 flex-1">
            <p className="break-all text-xs text-midnight-sky-600">{link}</p>
            <div className="mt-2 flex gap-2">
              <button onClick={downloadQr} className="flex items-center gap-1.5 rounded-lg border border-midnight-sky-200 bg-white px-3 py-1.5 text-xs font-semibold text-midnight-sky-800 hover:bg-midnight-sky-50"><Download className="size-3.5" /> Download</button>
              <button onClick={() => setMode('view')} className="rounded-lg px-3 py-1.5 text-xs text-midnight-sky-600 hover:bg-white">Hide</button>
            </div>
          </div>
        </div>
      )}
      {mode === 'remove' && (
        <div className="mt-3 rounded-lg border border-red-200 bg-red-50/60 p-3">
          <p className="text-sm font-semibold text-midnight-sky-900">Remove {g.name}?</p>
          <p className="mt-0.5 text-xs text-midnight-sky-600">Its link stops working.{count > 0 ? ' Its answers are saved to Results under this name:' : ''}</p>
          {count > 0 && (
            <input value={name} onChange={e => setName(e.target.value)} maxLength={80}
              className="mt-2 w-full rounded-lg border border-midnight-sky-200 bg-white px-3 py-1.5 text-sm outline-none focus:border-sky-blue" />
          )}
          <div className="mt-3 flex justify-end gap-2">
            <button onClick={() => setMode('view')} className="rounded-lg px-3 py-1.5 text-sm text-midnight-sky-600 hover:bg-white">Cancel</button>
            <button disabled={busy} onClick={() => onRemove(name.trim() || g.name)} className="rounded-lg bg-red-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-50">
              {count > 0 ? 'Remove and save' : 'Remove'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Start Show with groups — "Who are you presenting to?"
   ───────────────────────────────────────────────────────────────────────── */

export function StartPickDialog({ groups, sessions, counts, onStart, onClose }: {
  groups:   PreworkGroup[]
  sessions: Record<string, Session | null | undefined>
  counts:   Record<string, Counts | undefined>
  /** null = a new group: a fresh session with no pre-work */
  onStart:  (g: PreworkGroup | null) => void
  onClose:  () => void
}) {
  const phone = useIsPhone()
  const today = todayYmd()
  const todays = groups.filter(g => g.sessionDate === today)
  const [pick, setPick] = useState<string | null>(todays.length === 1 ? todays[0].id : null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const row = (id: string, title: string, sub: string, right?: string) => (
    <button key={id} onClick={() => setPick(id)}
      className={cn('flex w-full items-center gap-3 rounded-xl border-2 px-4 py-3 text-left transition', pick === id ? 'border-midnight-sky-900 bg-midnight-sky-50/60' : 'border-midnight-sky-100 hover:border-midnight-sky-200')}>
      <span className={cn('size-[18px] shrink-0 rounded-full border-2', pick === id ? 'border-[5px] border-midnight-sky-900' : 'border-midnight-sky-300')} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold text-midnight-sky-900">{title}</span>
        <span className="block text-xs text-midnight-sky-500">{sub}</span>
      </span>
      {right && <span className="shrink-0 text-xs text-midnight-sky-500">{right}</span>}
    </button>
  )
  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
      className={phone
        ? 'fixed inset-0 z-50 flex items-end justify-center bg-midnight-sky-900/50'
        : 'fixed inset-0 z-50 flex items-center justify-center bg-midnight-sky-900/50 px-4 backdrop-blur-sm'} onClick={onClose}>
      <motion.div
        {...(phone
          ? { initial: { y: '100%' }, animate: { y: 0 }, exit: { y: '100%' }, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } }
          : { initial: { opacity: 0, scale: 0.97, y: 10 }, animate: { opacity: 1, scale: 1, y: 0 }, exit: { opacity: 0, scale: 0.97, y: 10 }, transition: { duration: 0.2, ease: [0.16, 1, 0.3, 1] } })}
        onClick={e => e.stopPropagation()}
        role="dialog" aria-modal="true" aria-labelledby="pick-title"
        className={phone
          ? 'max-h-[92dvh] w-full overflow-y-auto rounded-t-3xl bg-white px-5 pb-[max(env(safe-area-inset-bottom),16px)] pt-2.5 shadow-[0_-10px_30px_rgba(0,0,40,0.25)]'
          : 'w-full max-w-lg rounded-2xl border border-midnight-sky-100 bg-white p-6 shadow-2xl'}>
        {phone && <div className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-midnight-sky-200" />}
        <h3 id="pick-title" className="text-lg font-semibold text-midnight-sky-900">Who are you presenting to?</h3>
        <p className="mt-0.5 text-sm text-midnight-sky-500">The slides open with that group’s answers from before the show, and its join code.</p>
        <p className="mb-2 mt-4 text-[11px] font-semibold uppercase tracking-wider text-midnight-sky-400">Groups with pre-work</p>
        <div className="flex max-h-72 flex-col gap-2 overflow-y-auto">
          {groups.map(g => {
            const s = sessions[g.code]
            const n = counts[g.code]?.people ?? 0
            const when = s?.status === 'ended' ? 'session ended — carries on with all its answers'
              : g.sessionDate ? `session ${formatShortDay(g.sessionDate)}${g.sessionDate === today ? ' (today)' : ''}` : 'no session date'
            return row(g.id, g.name, `Code ${g.code} · ${when}`, `${n} ${n === 1 ? 'answer' : 'answers'}`)
          })}
        </div>
        <p className="mb-2 mt-4 text-[11px] font-semibold uppercase tracking-wider text-midnight-sky-400">Or</p>
        {row('__new', 'A new group', 'A fresh session with a new code and no pre-work')}
        <div className={cn('mt-5 flex gap-3', phone ? 'flex-col' : 'items-center justify-between')}>
          {(todays.length === 1 || !phone) && <span className="text-xs text-midnight-sky-400">{todays.length === 1 ? 'Today’s group is picked for you' : ''}</span>}
          <div className="flex gap-2">
            <button onClick={onClose} className={cn('rounded-xl border border-midnight-sky-200 text-sm font-medium text-midnight-sky-700 hover:bg-midnight-sky-50', phone ? 'flex-1 py-3' : 'px-4 py-2')}>Cancel</button>
            <button disabled={!pick} onClick={() => onStart(pick === '__new' ? null : groups.find(g => g.id === pick) ?? null)}
              className={cn('rounded-xl bg-hot-pink text-sm font-semibold text-white shadow-[0_0_18px_-6px] shadow-hot-pink/70 hover:bg-hot-pink/90 disabled:opacity-50', phone ? 'flex-1 py-3' : 'px-4 py-2')}>
              Start
            </button>
          </div>
        </div>
      </motion.div>
    </motion.div>
  )
}
