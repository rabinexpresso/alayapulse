import {
  doc, getDoc, getDocs, setDoc, addDoc, updateDoc, deleteDoc, onSnapshot,
  collection, query, where, serverTimestamp, deleteField, increment, writeBatch,
  type Timestamp,
} from 'firebase/firestore'
import { db, auth, app } from './firebase'
import {
  toStoredTestBlock, testAnswerDocId,
  type StoredTestBlockSlide, type TestBlockShowSlide, type TestState, type TestAnswerDoc, type SurveyState,
} from './selfPacedTest'
import type { SessionPrework } from './prework'

/* ─────────────────────────────────────────────────────────────────────────
   Shared types
   ───────────────────────────────────────────────────────────────────────── */

export type QType      = 'mcq' | 'wordcloud' | 'openended' | 'rating' | 'ranking'
export type SlidePhase = 'question' | 'results'

/** PDF slide as stored in Firestore — no imgUrl (too large for 1 MB doc limit) */
export interface StoredPdfSlide {
  id:      string
  type:    'pdf'
  pageNum: number
}

/** Image / video slides — audience just sees the waiting state */
export interface StoredMediaSlide {
  id:       string
  type:     'image' | 'video'
  fileName: string
}

/** HTML slides — audience only sees waiting state, so we omit the heavy html
 *  payload from Firestore entirely. The presenter holds the real html locally
 *  via React Router state when navigating to /present. */
export interface StoredHtmlSlide {
  id:          string
  type:        'html'
  fileName:    string
  html?:       string   // omitted in session writes to stay under 1 MB Firestore limit
  slideIndex?: number
  slideTotal?: number
}

/** Content / presentation slides — heading, bullets, quote */
export interface StoredContentSlide {
  id:          string
  type:        'content'
  template:    'heading' | 'bullets' | 'quote'
  title:       string
  body:        string
  attribution: string
  theme:       string
  imgUrl?:     string
  imgLayout?:  string
}

export interface QuestionSlide {
  id:           string
  type:         QType
  question:     string
  options:      string[]
  vizType?:     'bar' | 'pie' | 'donut'
  ratingMax?:   5 | 10
  /** Per-parameter scale labels (parallel to options). */
  leftLabels?:  string[]
  rightLabels?: string[]
  /** @deprecated slide-wide fallback for older decks. */
  leftLabel?:   string
  rightLabel?:  string
  theme?:       string
  imgUrl?:      string
  imgLayout?:   string
  /** Word Cloud only — max submissions per person. Default 3. */
  wcMaxSubmissions?: number
  /** Open Ended only — max responses per person. Default 1. */
  oeMaxSubmissions?: number
  /** MCQ only — 0-based indices of correct options (supports multiple). Used for presenter answer reveal. */
  correctAnswers?: number[]
  /** MCQ only — countdown timer in seconds. Auto-starts when presenter reaches this slide. */
  timer?: number
  /** MCQ only — optional plain-text explanation shown on the big screen when the answer is revealed. */
  explanation?: string
}

/* ─── Canvas slide types ────────────────────────────────────────────────── */

export interface CanvasBg {
  type:  'color' | 'gradient'
  value: string
}

export interface CanvasBaseEl {
  id:   string
  kind: 'text' | 'table'
  x:    number   // % of canvas width
  y:    number   // % of canvas height
  w:    number   // % of canvas width
  h:    number   // % of canvas height
}

export interface CanvasTextEl extends CanvasBaseEl {
  kind:     'text'
  html:     string
  fontSize: number
  align:    'left' | 'center' | 'right'
  color:    string
}

export interface CanvasTableEl extends CanvasBaseEl {
  kind:      'table'
  rows:      number
  cols:      number
  cells:     string[][]
  hasHeader: boolean
}

export type CanvasEl = CanvasTextEl | CanvasTableEl

export interface StoredCanvasSlide {
  id:       string
  type:     'canvas'
  bg:       CanvasBg
  elements: CanvasEl[]
}

/** Leaderboard slide — audience sees waiting state; presenter sees top-10 quiz scores */
export interface StoredLeaderboardSlide {
  id:   string
  type: 'leaderboard'
}

export type StoredSlide = StoredPdfSlide | StoredMediaSlide | StoredHtmlSlide | StoredContentSlide | QuestionSlide | StoredCanvasSlide | StoredLeaderboardSlide | StoredTestBlockSlide

export interface Session {
  code:          string
  title:         string
  slides:        StoredSlide[]
  currentSlide:  number
  currentPhase:  SlidePhase
  /** 'prework': answers are being collected before the show (Share before the show). */
  status:        'active' | 'ended' | 'prework'
  createdAt:     Timestamp
  /** Who the session is with ("Sydney team") — typed by the host when ending. */
  label?:        string
  /** Epoch ms when the timer expires. Absent / null = no active timer. */
  timerEndsAt?:   number | null
  /** Original duration in seconds — used by audience for the progress bar. */
  timerDuration?: number | null
  /** Per-slide reset counter — incremented by presenter when votes are cleared.
   *  Audience Vote.tsx tracks submitted votes as `${slideId}:r${resetCounts[slideId] ?? 0}`
   *  so incrementing this unlocks voting for that slide without clearing other slides. */
  resetCounts?:   Record<string, number>
  /** Quiz mode — when true, audience must enter a name and receives per-answer score feedback. */
  isQuiz?:        boolean
  /** Lobby mode — true while presenter is in the pre-show lobby; audience sees waiting screen. */
  inLobby?:       boolean
  /** Per-slide timing metadata for speed-point calculation. */
  questionMeta?:  Record<string, { openedAt: number; duration: number | null }>
  /** Quiz results for the phones, published by the presenter the moment a
   *  leaderboard reveals its winner: person id → [place, points]. */
  quizRanks?:     QuizRanks
  /** Self-paced test blocks' live state, keyed by block id. */
  tests?:         Record<string, TestState>
  /** Surveys' open / closed state, keyed by block id. */
  surveys?:       Record<string, SurveyState>
  /** Set when this session belongs to a group sent questions before the show. */
  prework?:       SessionPrework
  /** The deck the show was started from, so its answers can be found again. */
  deckId?:        string
  /** Ended, but its answers couldn't be read at the time: Results saves them later. */
  resultsPending?: boolean
  /** When Results saved the answers of a show that was left without ending (ms). */
  recoveredAt?:   number
}

export interface Response {
  slideId:        string
  type:           QType
  value:          string
  respondentName?:  string
  respondentEmoji?: string
  /** Stable per-phone id — keeps two people with the same name apart. */
  respondentId?:    string
  submittedAt:    Timestamp
  quizPoints?:    { answer: number; speed: number }
  /** Sent through the before-the-show link. */
  prework?:       boolean
}

/* ─────────────────────────────────────────────────────────────────────────
   Canvas element helpers — Firestore does not support nested arrays,
   so table cells (string[][]) are flattened to string[] before writing
   and reconstructed after reading.
   ───────────────────────────────────────────────────────────────────────── */

// Recursively remove keys whose value is undefined — Firestore rejects them.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stripUndef(obj: any): any {
  if (Array.isArray(obj)) return obj.map(stripUndef)
  if (obj !== null && typeof obj === 'object') {
    return Object.fromEntries(
      Object.entries(obj)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => [k, stripUndef(v)])
    )
  }
  return obj
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function flattenCanvasElements(elements: any[]): any[] {
  return (elements ?? []).map((el: any) => {
    let out = { ...el }
    if (el.kind === 'table' && Array.isArray(el.cells?.[0])) {
      out = { ...out, cells: (el.cells as string[][]).flat() }
    }
    return stripUndef(out)
  })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function unflattenCanvasElements(elements: any[]): any[] {
  return (elements ?? []).map((el: any) => {
    if (el.kind === 'table' && el.cols && !Array.isArray(el.cells?.[0])) {
      const flat = el.cells as string[]
      const cols = el.cols as number
      const cells: string[][] = []
      for (let i = 0; i < flat.length; i += cols) {
        cells.push(flat.slice(i, i + cols))
      }
      return { ...el, cells }
    }
    return el
  })
}

/* ─────────────────────────────────────────────────────────────────────────
   Code generation — no ambiguous characters (0/O, 1/I/L)
   ───────────────────────────────────────────────────────────────────────── */

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function makeCode(): string {
  return Array.from({ length: 6 }, () =>
    CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)],
  ).join('')
}

/* ─────────────────────────────────────────────────────────────────────────
   createSession
   Strips imgUrl from PDF slides before writing. Returns the 6-char code.
   ───────────────────────────────────────────────────────────────────────── */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toStoredSlide(s: any): StoredSlide {
    // Self-paced test: phones get the questions without answers or explanations
    if (s.type === 'testblock') return toStoredTestBlock(s as TestBlockShowSlide)
    if (s.type === 'pdf') {
      return { id: s.id, type: 'pdf' as const, pageNum: s.pageNum ?? 1 }
    }
    if (s.type === 'image' || s.type === 'video') {
      return { id: s.id, type: s.type as 'image' | 'video', fileName: s.fileName ?? '' }
    }
    if (s.type === 'html') {
      // Audience never renders html content (shown as waiting state), so we
      // skip the html payload entirely. Saves up to ~1 MB per session for
      // split HTML decks and keeps the doc under Firestore's 1 MB ceiling.
      return {
        id:       s.id,
        type:     'html' as const,
        fileName: s.fileName ?? '',
        ...(typeof s.slideIndex === 'number' ? { slideIndex: s.slideIndex } : {}),
        ...(typeof s.slideTotal === 'number' ? { slideTotal: s.slideTotal } : {}),
      }
    }
    if (s.type === 'content') {
      return {
        id:          s.id,
        type:        'content' as const,
        template:    s.template ?? 'heading',
        title:       s.title ?? '',
        body:        s.body ?? '',
        attribution: s.attribution ?? '',
        theme:       s.theme ?? 'navy',
        // Include image so the audience phone shows the same slide picture.
        // imgUrl is a Cloudinary URL after a deck save (short, well under 1 MB).
        ...(s.imgUrl    ? { imgUrl:    String(s.imgUrl)    } : {}),
        ...(s.imgLayout ? { imgLayout: String(s.imgLayout) } : {}),
      }
    }
    if (s.type === 'canvas') {
      return {
        id:       s.id,
        type:     'canvas' as const,
        bg:       s.bg ?? { type: 'color', value: '#000079' },
        elements: flattenCanvasElements(s.elements ?? []),
      }
    }
    if (s.type === 'leaderboard') {
      return { id: s.id, type: 'leaderboard' as const }
    }
    return {
      id:       s.id,
      type:     s.type as QType,
      question: s.question ?? '',
      options:  s.options ?? [],
      ...(s.vizType ? { vizType: s.vizType as 'bar' | 'pie' | 'donut' } : {}),
      ...(s.ratingMax === 10 ? { ratingMax: 10 as const } : {}),
      ...(Array.isArray(s.leftLabels)  && s.leftLabels.length  > 0 ? { leftLabels:  (s.leftLabels  as unknown[]).map(v => String(v ?? '')) } : {}),
      ...(Array.isArray(s.rightLabels) && s.rightLabels.length > 0 ? { rightLabels: (s.rightLabels as unknown[]).map(v => String(v ?? '')) } : {}),
      ...(s.leftLabel  ? { leftLabel:  String(s.leftLabel)  } : {}),
      ...(s.rightLabel ? { rightLabel: String(s.rightLabel) } : {}),
      ...(s.theme      ? { theme:      String(s.theme)      } : {}),
      ...(s.imgUrl     ? { imgUrl:     String(s.imgUrl)     } : {}),
      ...(s.imgLayout  ? { imgLayout:  String(s.imgLayout)  } : {}),
      // Word Cloud: preserve presenter-configured submission limit
      ...(typeof s.wcMaxSubmissions === 'number' ? { wcMaxSubmissions: s.wcMaxSubmissions } : {}),
      // MCQ: preserve correct answer indices for presenter reveal
      ...(Array.isArray(s.correctAnswers) && s.correctAnswers.length > 0 ? { correctAnswers: s.correctAnswers as number[] } : {}),
      // MCQ: preserve timer so auto-start works on session resume
      ...(typeof s.timer === 'number' ? { timer: s.timer } : {}),
      // MCQ: preserve explanation text for post-reveal teaching moment
      ...(typeof s.explanation === 'string' && s.explanation.trim() ? { explanation: s.explanation.trim() } : {}),
      // Open Ended: preserve max submissions per person
      ...(typeof s.oeMaxSubmissions === 'number' ? { oeMaxSubmissions: s.oeMaxSubmissions } : {}),
    }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function createSession(title: string, rawSlides: any[], isQuiz?: boolean, extra?: Record<string, unknown>): Promise<string> {
  const slides: StoredSlide[] = rawSlides.map(toStoredSlide)

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = makeCode()
    const ref  = doc(db, 'sessions', code)
    const snap = await getDoc(ref)
    if (snap.exists()) continue // collision — retry

    await setDoc(ref, {
      code,
      title:        title.trim() || 'Untitled session',
      slides,
      currentSlide: 0,
      currentPhase: 'question',
      status:       'active',
      createdAt:    serverTimestamp(),
      ownerId:      auth.currentUser?.uid ?? null,
      ...(isQuiz ? { isQuiz: true } : {}),
      ...(extra ?? {}),
    })
    return code
  }

  throw new Error('Failed to generate a unique session code — please try again.')
}

/* ─────────────────────────────────────────────────────────────────────────
   getSessionByCode
   ───────────────────────────────────────────────────────────────────────── */

export async function getSessionByCode(code: string): Promise<Session | null> {
  const snap = await getDoc(doc(db, 'sessions', code.toUpperCase()))
  if (!snap.exists()) return null
  return snap.data() as Session
}

/* ─────────────────────────────────────────────────────────────────────────
   subscribeToSession
   Audience subscribes to the session doc to track slide / phase changes.
   ───────────────────────────────────────────────────────────────────────── */

export function subscribeToSession(
  code: string,
  callback: (session: Session | null) => void,
): () => void {
  return onSnapshot(doc(db, 'sessions', code.toUpperCase()), snap => {
    callback(snap.exists() ? (snap.data() as Session) : null)
  })
}

/* ─────────────────────────────────────────────────────────────────────────
   updateSessionState
   Presenter calls this whenever they advance a slide or reveal results.
   Also ensures status is 'active' so a resumed session wakes up audience.
   ───────────────────────────────────────────────────────────────────────── */

export async function updateSessionState(
  code: string,
  currentSlide: number,
  currentPhase: SlidePhase,
  inLobby?: boolean,
): Promise<void> {
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), {
    currentSlide,
    currentPhase,
    status: 'active',
    ...(inLobby !== undefined ? { inLobby } : {}),
  })
}

/* ─────────────────────────────────────────────────────────────────────────
   updateSessionSlides
   Called on Resume to resync the Firestore slides array with the current
   local deck. Without this, slides added/removed/reordered since the last
   "Start session" cause the audience's session.slides[currentSlide] to
   resolve to the wrong slide — making audience see "Hang tight" when the
   presenter is on a question.
   ───────────────────────────────────────────────────────────────────────── */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function updateSessionSlides(code: string, rawSlides: any[], isQuiz?: boolean, deckId?: string): Promise<void> {
  const slides: StoredSlide[] = rawSlides.map(toStoredSlide)
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), {
    slides,
    ...(isQuiz ? { isQuiz: true } : { isQuiz: deleteField() }),
    ...(deckId ? { deckId } : {}),
  })
}

/* ─────────────────────────────────────────────────────────────────────────
   endSession
   Marks the session as ended so audience devices show a "wrap" screen
   instead of the last question while the host is not presenting.
   ───────────────────────────────────────────────────────────────────────── */

export async function endSession(code: string, label?: string, resultsPending = false): Promise<void> {
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), {
    status: 'ended',
    ...(label !== undefined ? { label } : {}),
    resultsPending: resultsPending ? true : deleteField(),
  })
}

/** Results saved this show's answers (it was left without ending, or its
 *  answers couldn't be read when it ended). */
export async function markSessionRecovered(code: string): Promise<void> {
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), { recoveredAt: Date.now(), resultsPending: deleteField() })
}

/** The session's name ("Sydney team"), kept on the session so ending a
 *  resumed show offers the same name again. */
export async function setSessionLabel(code: string, label: string): Promise<void> {
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), { label })
}

/* ─────────────────────────────────────────────────────────────────────────
   updateQuestionMeta
   Stores when a question slide opened and its timer duration so the
   audience can calculate speed points client-side at submission time.
   ───────────────────────────────────────────────────────────────────────── */

export async function updateQuestionMeta(
  sessionCode: string,
  slideId: string,
  openedAt: number,
  duration: number | null,
): Promise<void> {
  await updateDoc(doc(db, 'sessions', sessionCode.toUpperCase()), {
    [`questionMeta.${slideId}`]: { openedAt, duration },
  })
}

/* ─────────────────────────────────────────────────────────────────────────
   submitResponse
   Audience calls addDoc (HTTP POST, no persistent WebSocket connection).
   ───────────────────────────────────────────────────────────────────────── */

export interface SubmitPayload {
  slideId:          string
  type:             QType
  value:            string
  respondentName?:  string
  respondentEmoji?: string
  respondentId?:    string
  quizPoints?:      { answer: number; speed: number }
  /** Sent through the before-the-show link. */
  prework?:         boolean
}

export async function submitResponse(
  sessionCode: string,
  payload: SubmitPayload,
): Promise<void> {
  await addDoc(
    collection(db, 'sessions', sessionCode.toUpperCase(), 'responses'),
    { ...payload, submittedAt: serverTimestamp() },
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   subscribeToSlideResponses
   Presenter subscribes to all responses for a single slide.
   Only the presenter's device holds this WebSocket — audience does not.
   ───────────────────────────────────────────────────────────────────────── */

export function subscribeToSlideResponses(
  sessionCode: string,
  slideId: string,
  callback: (responses: Response[]) => void,
): () => void {
  const q = query(
    collection(db, 'sessions', sessionCode.toUpperCase(), 'responses'),
    where('slideId', '==', slideId),
  )
  return onSnapshot(q, snap => {
    callback(firstAnswerPerPerson(snap.docs.map(d => d.data() as Response)))
  })
}

/**
 * Keeps each person's first answer to each question. Phones already stop a
 * second answer, but a second tab pressed at the same moment could slip one
 * through — this makes sure it never counts twice in charts, the leaderboard
 * or saved results. Word cloud and open-ended take several answers per person
 * by design, so they're left alone, as are answers with no id (older phones).
 * A presenter "reset votes" deletes the old answers, so re-voting still works.
 */
function firstAnswerPerPerson(responses: Response[]): Response[] {
  const ms = (r: Response) =>
    (r.submittedAt as unknown as { toMillis?: () => number } | null)?.toMillis?.() ?? Number.MAX_SAFE_INTEGER
  const seen = new Set<string>()
  const drop = new Set<Response>()
  for (const r of [...responses].sort((a, b) => ms(a) - ms(b))) {
    if (!r.respondentId || r.type === 'wordcloud' || r.type === 'openended') continue
    const key = `${r.slideId}|${r.respondentId}`
    if (seen.has(key)) drop.add(r)
    else seen.add(key)
  }
  return drop.size ? responses.filter(r => !drop.has(r)) : responses
}

/* ─────────────────────────────────────────────────────────────────────────
   fetchAllSessionResponses
   One-shot fetch of every response across every slide in a session.
   Used when the presenter ends the session and we want to snapshot
   results for storage / the Results page.
   ───────────────────────────────────────────────────────────────────────── */

export async function fetchAllSessionResponses(sessionCode: string): Promise<Response[]> {
  const snap = await getDocs(collection(db, 'sessions', sessionCode.toUpperCase(), 'responses'))
  return firstAnswerPerPerson(snap.docs.map(d => d.data() as Response))
}

/* ─────────────────────────────────────────────────────────────────────────
   Viewer presence — tracks how many audience members are watching.
   Each viewer writes a doc to sessions/{code}/viewers/{viewerId}.
   Returns an unsubscribe/cleanup function.
   ───────────────────────────────────────────────────────────────────────── */

/**
 * One person = this browser + the name they typed. Used for presence and
 * stamped on every answer, so quiz scores add up per person:
 *  - two "Ram"s on different phones stay two rows (different browsers);
 *  - colleagues sharing one phone under different names stay apart;
 *  - someone whose tab closes and who rescans with the same name keeps the
 *    same id, so their score doesn't split in two (the browser part lives in
 *    localStorage, not per-tab sessionStorage).
 * No name (anonymous) = the browser alone.
 */
export function getViewerId(name?: string): string {
  const browser = getBrowserId()
  const n = (name ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!n) return browser
  let h = 0x811c9dc5                       // FNV-1a — short, stable, id-safe
  for (let i = 0; i < n.length; i++) { h ^= n.charCodeAt(i); h = Math.imul(h, 0x01000193) }
  return `${browser}-${(h >>> 0).toString(36)}`
}

function getBrowserId(): string {
  const KEY = 'alaya-viewer-id'
  let id: string | null = null
  try { id = localStorage.getItem(KEY) } catch {}
  if (!id) { try { id = sessionStorage.getItem(KEY) } catch {} }
  if (!id) id = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6)
  try { localStorage.setItem(KEY, id) } catch {}
  try { sessionStorage.setItem(KEY, id) } catch {}
  return id
}

export function joinAsViewer(sessionCode: string, name?: string, emoji?: string): () => void {
  // Reuse the same ID across refreshes so we don't double-count
  const viewerId = getViewerId(name)

  // Always resolve to a concrete emoji so the presenter Lobby never shows a fallback.
  // Priority: (1) caller-provided  (2) stored from Join page  (3) simple random
  const SIMPLE_EMOJIS = ['🎉','⭐','🔥','💎','🌈','🦁','🐯','🦊','🐬','🦋']
  let resolvedEmoji = emoji
  if (!resolvedEmoji) {
    resolvedEmoji = sessionStorage.getItem('alaya-viewer-emoji') ?? undefined
  }
  if (!resolvedEmoji) {
    resolvedEmoji = SIMPLE_EMOJIS[Math.floor(Math.random() * SIMPLE_EMOJIS.length)]
  }
  // Persist back so AudienceLobbyScreen can read the same value if URL param was missing
  try { sessionStorage.setItem('alaya-viewer-emoji', resolvedEmoji) } catch {}

  const ref = doc(db, 'sessions', sessionCode.toUpperCase(), 'viewers', viewerId)
  setDoc(ref, {
    joinedAt:  serverTimestamp(),
    lastSeen:  serverTimestamp(),
    ...(name ? { name } : {}),
    emoji: resolvedEmoji,   // always present — no more '🎉' fallback needed in subscribeToViewers
  })
    .catch(err => console.error('[alaya-pulse] joinAsViewer: failed to register presence', err))

  // No periodic heartbeat: nothing reads lastSeen, and at 300 phones one
  // every 30 s meant ~10 writes a second, each re-rendering the presenter's
  // lobby. Presence is the doc existing — written on join, deleted on leave.
  const cleanup = () => {
    deleteDoc(ref).catch(() => {})
  }

  window.addEventListener('beforeunload', cleanup)
  return () => {
    cleanup()
    window.removeEventListener('beforeunload', cleanup)
  }
}

export function subscribeToViewerCount(
  sessionCode: string,
  callback: (count: number) => void,
): () => void {
  return onSnapshot(
    collection(db, 'sessions', sessionCode.toUpperCase(), 'viewers'),
    snap => callback(snap.size),
  )
}

export function subscribeToViewers(
  sessionCode: string,
  callback: (viewers: { id: string; name: string; emoji: string }[]) => void,
): () => void {
  return onSnapshot(
    collection(db, 'sessions', sessionCode.toUpperCase(), 'viewers'),
    snap => callback(
      snap.docs.map(d => ({
        id:    d.id,
        name:  (d.data().name  as string) || '',
        emoji: (d.data().emoji as string) || '🎉',
      }))
    ),
  )
}

export interface QuizRanks {
  slideId: string
  total:   number
  ranks:   Record<string, [number, number]>
  at:      number
}

/**
 * Sends every player's place and points to their phone. Called once the big
 * screen has revealed the winner, so no phone spoils it. One write to the
 * session doc — ~30 bytes a player, so a few hundred players is tiny.
 */
export async function publishQuizRanks(
  sessionCode: string,
  slideId: string,
  board: { id?: string; score: number }[],
): Promise<void> {
  const ranks: Record<string, [number, number]> = {}
  board.forEach((e, i) => { if (e.id && !e.id.startsWith('name:')) ranks[e.id] = [i + 1, e.score] })
  const quizRanks: QuizRanks = { slideId, total: board.length, ranks, at: Date.now() }
  await updateDoc(doc(db, 'sessions', sessionCode.toUpperCase()), { quizRanks })
}

/* ─────────────────────────────────────────────────────────────────────────
   Self-paced test — live state lives on the session doc at tests.<blockId>;
   each person's answer sheet is one doc in responses (id blockId__personId),
   so the existing open rules and per-slide listeners cover it.
   ───────────────────────────────────────────────────────────────────────── */

/** Write some fields of a block's live state. Values may include serverTimestamp(). */
export async function updateTestState(
  code: string, blockId: string, patch: Partial<Record<keyof TestState, unknown>>,
): Promise<void> {
  const fields: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(patch)) fields[`tests.${blockId}.${k}`] = v === undefined ? deleteField() : v
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), fields)
}

/** Replace a block's whole live state (start of a show or a full restart). */
export async function setTestState(code: string, blockId: string, state: TestState): Promise<void> {
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), { [`tests.${blockId}`]: state })
}

export const serverNow = () => serverTimestamp()

/** A phone saves its answer sheet. `replace` starts a fresh sheet (new round). */
export async function saveTestAnswers(
  code: string, blockId: string, personId: string, data: Partial<TestAnswerDoc>, replace = false,
): Promise<void> {
  const ref = doc(db, 'sessions', code.toUpperCase(), 'responses', testAnswerDocId(blockId, personId))
  await setDoc(ref, { ...data, slideId: blockId, type: 'testblock', value: '', submittedAt: serverTimestamp() }, { merge: !replace })
}

/** A phone submits its sheet: the latest answers and "finished" in one write
 *  (server time = its finish time). */
export async function finishTestSheet(code: string, blockId: string, personId: string, data: Partial<TestAnswerDoc>): Promise<void> {
  const ref = doc(db, 'sessions', code.toUpperCase(), 'responses', testAnswerDocId(blockId, personId))
  await setDoc(ref, { ...data, slideId: blockId, type: 'testblock', value: '', finished: true, finishedServer: serverTimestamp(), submittedAt: serverTimestamp() }, { merge: true })
}

/* The same writes as a plain web request to the database (Firestore's REST
   API). Used when the live connection seems stuck — a fresh request often
   gets through when the long-lived connection has quietly died (common after
   a phone switches network or apps). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function restValue(v: unknown): any {
  if (v === null || v === undefined) return { nullValue: null }
  if (typeof v === 'boolean') return { booleanValue: v }
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }
  if (typeof v === 'string') return { stringValue: v }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(restValue) } }
  return { mapValue: { fields: Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, restValue(x)])) } }
}
export async function writeTestSheetRest(
  code: string, blockId: string, personId: string, data: Record<string, unknown>, finish: boolean,
): Promise<void> {
  const { projectId, apiKey } = app.options
  const name = `projects/${projectId}/databases/(default)/documents/sessions/${code.toUpperCase()}/responses/${testAnswerDocId(blockId, personId)}`
  const fields: Record<string, unknown> = { ...data, slideId: blockId, type: 'testblock', value: '', ...(finish ? { finished: true } : {}) }
  const body = {
    writes: [{
      update: { name, fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, restValue(v)])) },
      updateMask: { fieldPaths: Object.keys(fields) },
      updateTransforms: [
        { fieldPath: 'submittedAt', setToServerValue: 'REQUEST_TIME' },
        ...(finish ? [{ fieldPath: 'finishedServer', setToServerValue: 'REQUEST_TIME' }] : []),
      ],
    }],
  }
  const ctrl = new AbortController()
  const t = setTimeout(() => ctrl.abort(), 12000)
  try {
    const res = await fetch(`https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents:commit?key=${apiKey}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ctrl.signal,
    })
    if (!res.ok) throw new Error(`Save failed (${res.status})`)
  } finally {
    clearTimeout(t)
  }
}

/** Restart timer: anyone who already submitted is taken back to their answers
    and submits again, so every finish time counts from the same restart. */
export async function reopenTestSheets(code: string, blockId: string, personIds: string[]): Promise<void> {
  for (let i = 0; i < personIds.length; i += 400) {
    const batch = writeBatch(db)
    for (const id of personIds.slice(i, i + 400)) {
      batch.update(doc(db, 'sessions', code.toUpperCase(), 'responses', testAnswerDocId(blockId, id)), {
        finished: false, finishedServer: null, pausedAtFinish: deleteField(), score: deleteField(), reopened: true,
      })
    }
    await batch.commit()
  }
}

/** A phone follows its own sheet (to restore answers and receive its score). */
export function subscribeToTestAnswers(
  code: string, blockId: string, personId: string,
  /** `pending` = this copy includes the phone's own writes the database hasn't confirmed yet */
  cb: (d: TestAnswerDoc | null, pending: boolean) => void,
): () => void {
  return onSnapshot(
    doc(db, 'sessions', code.toUpperCase(), 'responses', testAnswerDocId(blockId, personId)),
    { includeMetadataChanges: true },
    snap => cb(snap.exists() ? (snap.data() as TestAnswerDoc) : null, snap.metadata.hasPendingWrites),
  )
}

/* ── Surveys — open / closed state at surveys.<blockId>; each answer is a
      sheet in responses (id blockId__surveyId), written once on submit. ── */

/** Open (or reopen) a survey, or close it. */
export async function setSurveyOpen(code: string, blockId: string, open: boolean): Promise<void> {
  const state: SurveyState = open ? { status: 'open', openedAt: Date.now() } : { status: 'closed', openedAt: Date.now(), closedAt: Date.now() }
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), open
    ? { [`surveys.${blockId}`]: state }
    : { [`surveys.${blockId}.status`]: 'closed', [`surveys.${blockId}.closedAt`]: Date.now() })
}

/** Every submitted answer to a survey, straight from the session (includes
 *  answers sent after the show, through the survey link). */
export async function fetchSurveySheets(code: string, blockId: string): Promise<TestAnswerDoc[]> {
  const snap = await getDocs(query(collection(db, 'sessions', code.toUpperCase(), 'responses'), where('slideId', '==', blockId)))
  return snap.docs.map(d => d.data() as TestAnswerDoc).filter(d => d.type === 'testblock' && d.finished)
}

/** Presenter writes a score onto someone's sheet (when scores show on submit). */
export async function setTestScore(code: string, blockId: string, personId: string, score: number): Promise<void> {
  await updateDoc(doc(db, 'sessions', code.toUpperCase(), 'responses', testAnswerDocId(blockId, personId)), { score })
}

/* ─────────────────────────────────────────────────────────────────────────
   Question timer — presenter starts/clears; all clients read timerEndsAt
   to count down independently (no polling).
   ───────────────────────────────────────────────────────────────────────── */

export async function startTimer(code: string, seconds: number): Promise<void> {
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), {
    timerEndsAt:   Date.now() + seconds * 1000,
    timerDuration: seconds,
  })
}

export async function clearTimer(code: string): Promise<void> {
  await updateDoc(doc(db, 'sessions', code.toUpperCase()), {
    timerEndsAt:   deleteField(),
    timerDuration: deleteField(),
  })
}

/* ─────────────────────────────────────────────────────────────────────────
   resetSlideVotes
   Presenter clears all responses for one slide so the audience can vote
   again. Increments resetCounts[slideId] so every audience device sees the
   new round and automatically unlocks their voting form.
   ───────────────────────────────────────────────────────────────────────── */

export async function resetSlideVotes(
  sessionCode: string,
  slideId: string,
): Promise<void> {
  // 1. Delete all responses for this slide
  const q = query(
    collection(db, 'sessions', sessionCode.toUpperCase(), 'responses'),
    where('slideId', '==', slideId),
  )
  const snap = await getDocs(q)
  await Promise.all(snap.docs.map(d => deleteDoc(d.ref)))

  // 2. Bump reset counter — audience Vote.tsx reads this to re-enable voting
  await updateDoc(doc(db, 'sessions', sessionCode.toUpperCase()), {
    [`resetCounts.${slideId}`]: increment(1),
  })
}

/* ─────────────────────────────────────────────────────────────────────────
   resetSlideAndTimer
   Atomically resets slide votes AND updates the timer in ONE Firestore
   document write. The audience's onSnapshot fires once with both changes
   together — eliminating the race window where resetCounts has arrived
   (alreadySubmitted=false) but the old expired timerEndsAt is still in place
   (timerExpired=true), which would lock the audience on "Time's up!" even
   after a presenter reset.

   Pass newTimerSecs to restart the timer; omit / undefined to clear it.
   ───────────────────────────────────────────────────────────────────────── */

export async function resetSlideAndTimer(
  sessionCode: string,
  slideId: string,
  newTimerSecs?: number,
): Promise<void> {
  // 1. Delete all responses for this slide
  const q = query(
    collection(db, 'sessions', sessionCode.toUpperCase(), 'responses'),
    where('slideId', '==', slideId),
  )
  const snap = await getDocs(q)
  await Promise.all(snap.docs.map(d => deleteDoc(d.ref)))

  // 2. One atomic updateDoc: bump reset counter + restart or clear timer.
  //    Combining into a single write means audience receives both fields in
  //    the same onSnapshot event — no split-brain state.
  const update: Record<string, unknown> = {
    [`resetCounts.${slideId}`]: increment(1),
  }
  if (newTimerSecs) {
    update.timerEndsAt   = Date.now() + newTimerSecs * 1000
    update.timerDuration = newTimerSecs
  } else {
    update.timerEndsAt   = deleteField()
    update.timerDuration = deleteField()
  }
  await updateDoc(doc(db, 'sessions', sessionCode.toUpperCase()), update)
}

/* ─────────────────────────────────────────────────────────────────────────
   Reactions — live icon bursts sent by audience during content slides
   ───────────────────────────────────────────────────────────────────────── */

export type ReactionType = 'heart' | 'mindblown' | 'haha' | 'wow' | 'thinking'

export interface Reaction {
  id:        string
  type:      ReactionType
  x:         number   // 0.0–1.0 horizontal start position
  createdAt: number
}

/** Audience: write one reaction to Firestore. */
export async function sendReaction(
  sessionCode: string,
  type:        ReactionType,
  x:           number,
): Promise<void> {
  const ref = collection(db, 'sessions', sessionCode.toUpperCase(), 'reactions')
  await addDoc(ref, { type, x, createdAt: Date.now() })
}

/** Presenter: stream reactions created after `since` (ms epoch).
 *  Calls onNew for each incoming document. Returns unsubscribe fn. */
export function subscribeToReactions(
  sessionCode: string,
  since:       number,
  onNew:       (r: Reaction) => void,
): () => void {
  const ref = collection(db, 'sessions', sessionCode.toUpperCase(), 'reactions')
  return onSnapshot(ref, snap => {
    snap.docChanges().forEach(change => {
      if (change.type !== 'added') return
      const d = change.doc.data()
      if ((d.createdAt as number) < since) return
      onNew({ id: change.doc.id, type: d.type as ReactionType, x: d.x as number, createdAt: d.createdAt as number })
    })
  })
}

/** Presenter: delete a reaction document once its animation finishes. */
export async function deleteReaction(sessionCode: string, reactionId: string): Promise<void> {
  await deleteDoc(doc(db, 'sessions', sessionCode.toUpperCase(), 'reactions', reactionId))
}
