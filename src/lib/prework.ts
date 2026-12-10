import {
  doc, getDoc, setDoc, deleteDoc, updateDoc, deleteField, collection, query, where, onSnapshot,
} from 'firebase/firestore'
import { db, auth } from './firebase'
import { createSession, updateSessionSlides, getSessionByCode, fetchAllSessionResponses } from './session'
import { isSurvey } from './selfPacedTest'
import { buildResultsSnapshot, type SnapshotSlide } from './resultsSnapshot'
import { getResults, saveResults, mergeResults, type DeckResults, type StorageBackend } from './deckStorage'

/* ─────────────────────────────────────────────────────────────────────────
   Share before the show
   ──────────────────────────────────────────────────────────────────────────
   A deck can send some of its questions out before the session: each group
   (a cohort, a team) gets its own link and join code. Their answers land on
   that group's session, so on the day the slides already hold them, and
   Start Show carries on with the same code.

   The deck's groups and settings live in their own record next to the deck
   (users/{uid}/decks/{deckId}/meta/prework), so deck copies and shared decks
   never carry them, and an ordinary deck save can't wipe them.
   ───────────────────────────────────────────────────────────────────────── */

/** When the early link stops taking answers. */
export type CloseMode = 'show' | 'date' | 'manual'

export interface PreworkGroup {
  id:           string
  name:         string
  /** The group's join code: the early link and the session on the day. */
  code:         string
  /** The day of their session, YYYY-MM-DD. Picks the group for you on the day. */
  sessionDate?: string
  closeMode:    CloseMode
  /** For closeMode 'date': epoch ms. */
  closeAt?:     number
  createdAt:    number
}

export interface DeckPrework {
  /** Question slides and survey blocks in the link, in deck order. */
  slideIds:   string[]
  askNames:   boolean
  /** On the day: the room can still answer, or the pre-work answers only. */
  duringShow: 'open' | 'closed'
  groups:     PreworkGroup[]
}

export const EMPTY_PREWORK: DeckPrework = { slideIds: [], askNames: false, duringShow: 'open', groups: [] }

/** What the phones need, kept on the group's session as `prework`. */
export interface SessionPrework {
  slideIds:     string[]
  askNames:     boolean
  duringShow:   'open' | 'closed'
  closeMode:    CloseMode
  closeAt?:     number | null
  /** Closed by hand, or because the show started (closeMode 'show'). */
  closed?:      boolean
  groupName:    string
  sessionDate?: string | null
}

/** Response doc written once per person when they send their pre-work, so
 *  the host can count how many people have answered. */
export const PREWORK_MARKER = '__prework__'

const QTYPES = new Set(['mcq', 'wordcloud', 'openended', 'rating', 'ranking'])

/* ── The deck's record ─────────────────────────────────────────────────── */

const preworkDoc = (uid: string, deckId: string) => doc(db, 'users', uid, 'decks', deckId, 'meta', 'prework')

export async function loadDeckPrework(deckId: string): Promise<DeckPrework | null> {
  const user = auth.currentUser
  if (!user) return null
  const snap = await getDoc(preworkDoc(user.uid, deckId))
  if (!snap.exists()) return null
  const d = snap.data() as Partial<DeckPrework>
  return { ...EMPTY_PREWORK, ...d, groups: d.groups ?? [], slideIds: d.slideIds ?? [] }
}

export async function saveDeckPrework(deckId: string, p: DeckPrework): Promise<void> {
  const user = auth.currentUser
  if (!user) throw new Error('Not signed in')
  await setDoc(preworkDoc(user.uid, deckId), JSON.parse(JSON.stringify(p)))
}

export async function deleteDeckPrework(uid: string, deckId: string): Promise<void> {
  await deleteDoc(preworkDoc(uid, deckId))
}

/* ── Which slides can go in the link ───────────────────────────────────── */

/** Why a slide can't be pre-work, or null when it can. */
export function preworkProblem(s: { type?: string; kind?: string; timer?: number; correctAnswers?: number[] }, isQuiz: boolean): string | null {
  if (s.type === 'testblock') return isSurvey(s) ? null : 'Self-paced tests can’t be sent before the show'
  if (!s.type || !QTYPES.has(s.type)) return 'Not a question'
  if (typeof s.timer === 'number' && s.timer > 0) return 'Has a timer. Turn it off in the slide to include it.'
  if (isQuiz && s.type === 'mcq' && (s.correctAnswers?.length ?? 0) > 0) return 'Scores quiz points. Remove the right answer, or turn off Live quiz, to include it.'
  return null
}

/* ── Group sessions ────────────────────────────────────────────────────── */

function sessionPrework(deck: DeckPrework, g: Pick<PreworkGroup, 'name' | 'sessionDate' | 'closeMode' | 'closeAt'>): SessionPrework {
  return {
    slideIds:    deck.slideIds,
    askNames:    deck.askNames,
    duringShow:  deck.duringShow,
    closeMode:   g.closeMode,
    closeAt:     g.closeMode === 'date' ? g.closeAt ?? null : null,
    closed:      false,
    groupName:   g.name,
    sessionDate: g.sessionDate ?? null,
  }
}

/** Opens a group's link: a session that takes answers before the show. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function createGroupSession(title: string, showSlides: any[], isQuiz: boolean, deck: DeckPrework,
  g: Pick<PreworkGroup, 'name' | 'sessionDate' | 'closeMode' | 'closeAt'>): Promise<string> {
  const now = Date.now()
  const closeAt = g.closeMode === 'date' && g.closeAt ? { closeAt: g.closeAt } : {}
  const surveys: Record<string, { status: 'open'; openedAt: number; closeAt?: number }> = {}
  for (const s of showSlides) if (s.type === 'testblock' && isSurvey(s) && deck.slideIds.includes(s.id)) surveys[s.id] = { status: 'open', openedAt: now, ...closeAt }
  return createSession(title, showSlides, isQuiz, {
    status:  'prework',
    label:   g.name,
    prework: sessionPrework(deck, g),
    ...(Object.keys(surveys).length ? { surveys } : {}),
  })
}

/** Changes one group's link (name, closing, closed). The surveys in the
 *  link (surveyIds) close and open with it, and keep its closing time. */
export async function updateGroupSession(code: string, patch: Partial<SessionPrework> & { label?: string }, surveyIds: string[] = []): Promise<void> {
  const upd: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'label') { upd.label = v; continue }
    upd[`prework.${k}`] = v === undefined ? deleteField() : v
  }
  const now = Date.now()
  for (const id of surveyIds) {
    if (patch.closed === true) { upd[`surveys.${id}.status`] = 'closed'; upd[`surveys.${id}.closedAt`] = now }
    if (patch.closed === false) upd[`surveys.${id}.status`] = 'open'
    if ('closeMode' in patch || 'closeAt' in patch) {
      upd[`surveys.${id}.closeAt`] = patch.closeMode === 'date' && patch.closeAt ? patch.closeAt : deleteField()
    }
  }
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), upd)
}

/** After the deck changes: the phones get the current questions and settings. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function syncGroupSession(code: string, showSlides: any[], isQuiz: boolean, deck: DeckPrework, open: boolean): Promise<void> {
  if (open) await updateSessionSlides(code, showSlides, isQuiz)
  const now = Date.now()
  const upd: Record<string, unknown> = {
    'prework.slideIds':   deck.slideIds,
    'prework.askNames':   deck.askNames,
    'prework.duringShow': deck.duringShow,
  }
  // A survey added to the link opens straight away
  if (open) for (const s of showSlides) if (s.type === 'testblock' && isSurvey(s) && deck.slideIds.includes(s.id)) upd[`surveys.${s.id}.status`] = 'open', upd[`surveys.${s.id}.openedAt`] = now
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), upd)
}

/** The show starts for this group: close the link if it closes now, and set
 *  the surveys in the link open or closed for the room. */
export async function startGroupShow(code: string, sp: SessionPrework, surveyIds: string[]): Promise<void> {
  const now = Date.now()
  const upd: Record<string, unknown> = {
    status: 'active',
    'prework.slideIds': sp.slideIds,
    'prework.duringShow': sp.duringShow,
  }
  if (sp.closeMode === 'show') upd['prework.closed'] = true
  // A link closing on a date closes its surveys then too, show or no show
  const closeAt = sp.closeMode === 'date' && sp.closeAt ? { closeAt: sp.closeAt } : {}
  for (const id of surveyIds) {
    upd[`surveys.${id}`] = sp.duringShow === 'open' ? { status: 'open', openedAt: now, ...closeAt } : { status: 'closed', openedAt: now, closedAt: now }
  }
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), upd)
}

/** Is the early link taking answers right now? */
export function preworkOpen(s: { status?: string; prework?: SessionPrework } | null | undefined, now = Date.now()): boolean {
  const p = s?.prework
  if (!p || p.closed) return false
  if (p.closeMode === 'show') return s?.status === 'prework'
  if (p.closeMode === 'date') return !p.closeAt || now < p.closeAt
  return true
}

/** Live count of the people who have sent their pre-work, and how many
 *  answered each question. */
export function subscribePreworkCounts(code: string, cb: (c: { people: number; perSlide: Record<string, number> }) => void): () => void {
  const q = query(collection(db, 'sessions', code.toUpperCase(), 'responses'), where('prework', '==', true))
  return onSnapshot(q, snap => {
    const people = new Set<string>()
    const per: Record<string, Set<string>> = {}
    snap.docs.forEach(d => {
      const r = d.data() as { slideId?: string; respondentId?: string }
      const who = r.respondentId ?? d.id
      if (r.slideId === PREWORK_MARKER) { people.add(who); return }
      if (!r.slideId) return
      ;(per[r.slideId] ??= new Set()).add(who)
    })
    cb({ people: people.size, perSlide: Object.fromEntries(Object.entries(per).map(([k, v]) => [k, v.size])) })
  }, () => cb({ people: 0, perSlide: {} }))
}

/* ── This phone or computer ────────────────────────────────────────────── */

const sentKey = (code: string) => `alaya-prework-sent:${code.toUpperCase()}`

/** Remembers which questions this device answered before the show. */
export function markPreworkSent(code: string, slideIds: string[]) {
  try {
    const prev = preworkSentSlides(code)
    localStorage.setItem(sentKey(code), JSON.stringify([...new Set([...prev, ...slideIds])]))
  } catch { /* private mode */ }
}
export function preworkSentSlides(code: string): string[] {
  try { const v = JSON.parse(localStorage.getItem(sentKey(code)) || '[]'); return Array.isArray(v) ? v : [] } catch { return [] }
}
export const preworkAnswered = (code: string, slideId: string) => preworkSentSlides(code).includes(slideId)

/* ── Wording ───────────────────────────────────────────────────────────── */

export const preworkLink = (code: string) => `${window.location.origin}/p/${code.toUpperCase()}`

const pad = (n: number) => String(n).padStart(2, '0')
export const todayYmd = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const fromYmd = (ymd: string) => { const [y, m, d] = ymd.split('-').map(Number); return new Date(y, (m || 1) - 1, d || 1) }

/** "Thursday 26 November" */
export const formatSessionDate = (ymd: string) => fromYmd(ymd).toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' })
/** "Thu 26 Nov" */
export const formatShortDay = (ymd: string) => fromYmd(ymd).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' })
/** "Wed 25 Nov, 5:00 pm" */
export function formatCloseTime(ms: number): string {
  const d = new Date(ms)
  return `${d.toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' })}, ${d.toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' }).replace(/\s?([ap])\.?m\.?/i, ' $1m').toLowerCase()}`
}
/** "Wednesday 25 November at 5:00 pm" */
function formatCloseLong(ms: number): string {
  const d = new Date(ms)
  return `${d.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' })} at ${d.toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' }).replace(/\s?([ap])\.?m\.?/i, ' $1m').toLowerCase()}`
}

/** 5 pm the day before the session — the usual "please do it by" time. */
export function defaultCloseAt(sessionDate?: string): number | undefined {
  if (!sessionDate) return undefined
  const d = fromYmd(sessionDate)
  d.setDate(d.getDate() - 1); d.setHours(17, 0, 0, 0)
  return d.getTime()
}

/** Date and time inputs ↔ epoch ms */
export const msToInputs = (ms: number) => { const d = new Date(ms); return { date: todayYmd(d), time: `${pad(d.getHours())}:${pad(d.getMinutes())}` } }
export const inputsToMs = (date: string, time: string) => { const d = fromYmd(date); const [h, m] = (time || '17:00').split(':').map(Number); d.setHours(h || 0, m || 0, 0, 0); return d.getTime() }

/** How the closing reads in the editor. */
export function closeSummary(g: Pick<PreworkGroup, 'closeMode' | 'closeAt'>): string {
  if (g.closeMode === 'show') return 'closes when the show starts'
  if (g.closeMode === 'date' && g.closeAt) return `closes ${formatCloseTime(g.closeAt)}`
  return 'open until you close it'
}

export const questionWord = (n: number) => `${n} question${n === 1 ? '' : 's'}`
/** Rough time to answer: half a minute a question, at least a minute. */
export const minutesFor = (questionCount: number) => Math.max(1, Math.round(questionCount * 0.5))

/** The line "Copy email text" puts on the clipboard. */
export function emailText(g: PreworkGroup, questionCount: number): string {
  const when = g.sessionDate ? ` on ${formatSessionDate(g.sessionDate)}` : ''
  const mins = minutesFor(questionCount)
  const lines = [
    `Before our session${when}, please answer ${questionCount === 1 ? 'one quick question' : `${questionCount} quick questions`}. It takes about ${mins} minute${mins === 1 ? '' : 's'}:`,
    preworkLink(g.code),
  ]
  if (g.closeMode === 'date' && g.closeAt) lines.push(`It closes on ${formatCloseLong(g.closeAt)}.`)
  else if (g.closeMode === 'show') lines.push('It closes when the session starts.')
  return lines.join('\n')
}

/* ── Results ───────────────────────────────────────────────────────────── */

const answerTotal = (r: DeckResults) =>
  r.questions.reduce((n, q) => n + q.responseCount, 0) + (r.tests ?? []).reduce((n, t) => n + t.participants.length, 0)

/**
 * Puts a group's answers in Results: before the show ("Pre-work only so far"),
 * when a group is removed, or when more come in through a link left open.
 * Same record as the one ending the show saves, so nothing is doubled.
 * Returns the saved record, or null when there's nothing new to save.
 */
export async function savePreworkResults(backend: StorageBackend, deckId: string, code: string, label?: string): Promise<DeckResults | null> {
  const [sess, all] = await Promise.all([getSessionByCode(code), fetchAllSessionResponses(code)])
  if (!sess) return null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const startedAt = (sess.createdAt as any)?.toMillis?.() as number | undefined ?? Date.now()
  const snap = buildResultsSnapshot(sess.slides as unknown as SnapshotSlide[], all, code, startedAt, 0, sess.tests)
  if (!answerTotal(snap)) return null
  const prev = await getResults(backend, deckId, snap.id).catch(() => null)
  const name = label?.trim() || prev?.label || sess.label
  const next: DeckResults = prev
    ? { ...mergeResults(prev, snap), endedAt: prev.endedAt ?? snap.endedAt }
    : snap
  if (name) next.label = name
  if (sess.status === 'prework') next.preworkOnly = true
  else delete next.preworkOnly
  const marks = (r: DeckResults) => r.questions.reduce((n, q) => n + q.responses.filter(x => x.prework).length, 0)
    + (r.tests ?? []).reduce((n, t) => n + t.participants.filter(x => x.prework || x.personId).length, 0)
  if (prev && answerTotal(prev) >= answerTotal(next) && prev.label === next.label && !!prev.preworkOnly === !!next.preworkOnly && marks(prev) >= marks(next)) return null
  await saveResults(backend, deckId, next)
  return next
}
