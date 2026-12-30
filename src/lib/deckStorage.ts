import type { TestAnswer, TestQType } from './selfPacedTest'
import { openDB, type IDBPDatabase } from 'idb'
import { db, auth } from './firebase'
import { isIosHomeScreenApp, HOME_SCREEN_SIGN_IN } from './homeScreen'
import {
  doc, setDoc, getDoc, getDocs, deleteDoc, updateDoc, collection,
} from 'firebase/firestore'
import {
  GoogleAuthProvider, signInWithPopup, signOut,
  onAuthStateChanged, type User,
} from 'firebase/auth'

/* ─────────────────────────────────────────────────────────────────────────
   Types
   ───────────────────────────────────────────────────────────────────────── */

export type StorageBackend = 'browser' | 'cloud'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface Deck {
  id:        string
  title:     string
  slides:    unknown[]   // same shape as Create.tsx Slide[]
  createdAt: number      // unix ms
  updatedAt: number      // unix ms
  isQuiz?:   boolean
  /** The host switched Quiz mode off on purpose — don't switch it back on
   *  automatically when correct answers are marked. */
  quizAutoOff?: boolean
}

/* ─────────────────────────────────────────────────────────────────────────
   Deck results — snapshot of the most recent live poll for a deck.
   Saved to its own document so the deck doc stays lean and the results
   doc gets its own 1 MB Firestore allowance.
   ───────────────────────────────────────────────────────────────────────── */

export type ResultQuestionType = 'mcq' | 'wordcloud' | 'openended' | 'rating' | 'ranking'

export interface ResultResponse {
  /** Display name. "Anonymous" if the audience didn't enter one. */
  name:  string
  /** Raw submitted value (option index, word, text, or JSON ratings array) */
  value: string
  /** Unix ms when this response was submitted */
  time:  number
  /** Per-phone id — tells apart two people who typed the same name. Absent
   *  on sessions run before it was captured; fall back to `name` then. */
  id?:   string
  /** Quiz mode only — points earned on this answer, captured at submission
   *  time on the audience device. `answer` = 100 if correct else 0;
   *  `speed`  = 0..100 bonus based on remaining timer. Absent for non-quiz
   *  sessions and for sessions run before points capture was added. */
  quizPoints?: { answer: number; speed: number }
  /** Sent through the before-the-show link. */
  prework?: boolean
}

export interface ResultQuestion {
  slideId:   string
  question:  string
  type:      ResultQuestionType
  options:   string[]
  /** Rating slides only — max value of the 0..N scale (defaults to 5). */
  ratingMax?: number
  /** Rating slides only — PER-PARAMETER anchor labels (parallel to options). */
  leftLabels?:  string[]
  rightLabels?: string[]
  /** @deprecated slide-wide labels (older snapshots only). */
  leftLabel?:  string
  rightLabel?: string
  /** Visualization hint for MCQ — bar/pie/donut. */
  vizType?:  'bar' | 'pie' | 'donut'
  /** MCQ only — 0-based indices of correct option(s), if marked by the presenter. */
  correctAnswers?: number[]
  /** Individual responses. May be empty after aggregate-only trim. */
  responses: ResultResponse[]
  /** Total response count — preserved even if responses are dropped. */
  responseCount: number
}

/** One self-paced test block's results. */
export interface TestResultQuestion {
  id:             string
  question:       string
  options:        string[]
  /** Multiple choice only — empty for every other type. */
  correctAnswers: number[]
  explanation?:   string
  /** Missing on tests from before other types were allowed (all multiple choice). */
  type?:          TestQType
  /** Marks available, for questions the host marks. */
  marks?:         number
  /** What a good answer includes (from the editor). */
  guide?:         string
  maxEntries?:    number
  ratingMax?:     5 | 10
  leftLabels?:    string[]
  rightLabels?:   string[]
  /** Survey: must be answered / multiple choice that takes several ticks. */
  required?:      boolean
  multi?:         boolean
  maxPicks?:      number
}
export interface TestResultParticipant {
  id:      string
  name:    string
  correct: number
  total:   number
  /** Start → submit (or → end for those who ran out of time), pauses excluded. */
  timeMs:  number
  status:  'submitted' | 'timeout'
  place:   number
  /** question id → their answer (shape depends on the question type) */
  answers: Record<string, TestAnswer>
  /** Survey with names: the phone and name it came from (same id as their
   *  live answers and test), so People by group can put it on their row. */
  personId?: string
  /** Survey sent through the before-the-show link. */
  prework?: boolean
  /** Survey: when they sent it (unix ms). */
  submittedAt?: number
}
export interface TestResult {
  blockId:      string
  timeLimit:    number
  questions:    TestResultQuestion[]
  participants: TestResultParticipant[]
  /** A survey (feedback, not marked) rather than a self-paced test. */
  kind?:        'survey'
  title?:       string
  /** Survey: names were recorded with the answers. */
  askNames?:    boolean
}

export interface DeckResults {
  /** Unique id for this session's results — used for history lists and deletion. */
  id:             string
  /** The 6-char session code from the live poll. */
  sessionCode:    string
  /** Who the session was with, e.g. "Sydney team" — typed when ending the
   *  show or on the Results page, so sessions of one deck can be told apart. */
  label?:         string
  /** Unix ms when the session started. */
  conductedAt:    number
  /** Unix ms when the session ended (for "X mins" calculations). */
  endedAt?:       number
  /** Highest audience count observed during the session. */
  audienceCount:  number
  /** Question slides + responses. Other slide types are excluded. */
  questions:      ResultQuestion[]
  /** Set to true if data was trimmed to fit within the 1 MB Firestore cap. */
  trimmed?:       boolean
  /** Human-readable note about how trimming was applied. */
  trimNote?:      string
  /** Cloud only: individual responses live in the responseParts
   *  sub-collection rather than inline (see cloudSaveResults). */
  responsesSplit?: boolean
  /** Self-paced test blocks run in this session. */
  tests?:         TestResult[]
  /** Answers sent before the show so far; the session itself hasn't run yet. */
  preworkOnly?:   boolean
}

/**
 * Whether an MCQ response matches the question's marked correct answer(s).
 * Returns null when correctness doesn't apply (non-MCQ, or no correct
 * answer was marked on the slide).
 */
export function isResponseCorrect(response: ResultResponse, question: ResultQuestion): boolean | null {
  if (question.type !== 'mcq' || !question.correctAnswers?.length) return null
  let indices: number[]
  try {
    const parsed = JSON.parse(response.value)
    indices = Array.isArray(parsed) ? parsed as number[] : [parseInt(response.value, 10)]
  } catch {
    indices = [parseInt(response.value, 10)]
  }
  const correct = new Set(question.correctAnswers)
  return indices.length === correct.size && indices.every(i => correct.has(i))
}

/* ─────────────────────────────────────────────────────────────────────────
   Storage backend preference (persisted in localStorage)
   ───────────────────────────────────────────────────────────────────────── */

const BACKEND_KEY = 'alaya-pulse-storage'

export function getStorageBackend(): StorageBackend | null {
  return localStorage.getItem(BACKEND_KEY) as StorageBackend | null
}
export function setStorageBackend(backend: StorageBackend): void {
  localStorage.setItem(BACKEND_KEY, backend)
}
export function clearStorageBackend(): void {
  localStorage.removeItem(BACKEND_KEY)
}

/* ─────────────────────────────────────────────────────────────────────────
   Browser storage — IndexedDB via idb
   PDF images are stored as base64 data URLs (already the format from Create.tsx)
   ───────────────────────────────────────────────────────────────────────── */

const IDB_NAME    = 'alaya-pulse'
const IDB_STORE   = 'decks'
const IDB_RESULTS = 'results'   // keyPath = `${deckId}__${sessionId}`, indexed by deckId
let _idb: IDBPDatabase | null = null

async function getIDB(): Promise<IDBPDatabase> {
  if (!_idb) {
    _idb = await openDB(IDB_NAME, 3, {
      upgrade(database, oldVersion) {
        if (oldVersion < 1) {
          database.createObjectStore(IDB_STORE, { keyPath: 'id' })
        }
        if (oldVersion < 2) {
          // v2: results store, one entry per deckId
          database.createObjectStore(IDB_RESULTS, { keyPath: 'deckId' })
        }
        if (oldVersion < 3) {
          // v3: results store now holds one entry PER SESSION (history support).
          // Drop the old single-entry store and recreate with a composite key.
          if (database.objectStoreNames.contains(IDB_RESULTS)) {
            database.deleteObjectStore(IDB_RESULTS)
          }
          const store = database.createObjectStore(IDB_RESULTS, { keyPath: '_key' })
          store.createIndex('deckId', 'deckId')
        }
      },
    })
  }
  return _idb
}

export async function browserListDecks(): Promise<Deck[]> {
  const idb = await getIDB()
  const all = await idb.getAll(IDB_STORE) as Deck[]
  return all.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function browserSaveDeck(deck: Deck): Promise<void> {
  const idb = await getIDB()
  await idb.put(IDB_STORE, { ...deck, updatedAt: Date.now() })
}

/**
 * Returns a title that doesn't collide with any other deck on the chosen backend.
 * Appends " (1)", " (2)" etc. until unique. Pass `currentId` so renaming an existing
 * deck to its own current title doesn't count as a collision.
 */
export async function getUniqueDeckTitle(
  desiredTitle: string,
  backend: StorageBackend,
  currentId?: string,
): Promise<string> {
  const all = backend === 'browser' ? await browserListDecks() : await cloudListDecks()
  const others = all.filter(d => d.id !== currentId)
  const taken = new Set(others.map(d => d.title))

  if (!taken.has(desiredTitle)) return desiredTitle

  // Strip an existing " (n)" suffix so "Untitled (1)" doesn't become "Untitled (1) (1)"
  const base = desiredTitle.replace(/\s*\(\d+\)\s*$/, '')
  let n = 1
  while (taken.has(`${base} (${n})`)) n++
  return `${base} (${n})`
}

export async function browserDeleteDeck(id: string): Promise<void> {
  const idb = await getIDB()
  // Also clear this deck's saved session results (stored in a separate object
  // store, keyed by deckId) so nothing is left orphaned in IndexedDB.
  try {
    const keys = await idb.getAllKeysFromIndex(IDB_RESULTS, 'deckId', id)
    await Promise.all(keys.map(k => idb.delete(IDB_RESULTS, k)))
  } catch (e) {
    console.error('[alaya-pulse] browserDeleteDeck: failed to clear results', e)
  }
  await idb.delete(IDB_STORE, id)
}

/* ─────────────────────────────────────────────────────────────────────────
   Cloud storage — Firestore under users/{uid}/decks/{deckId}
   Cloudinary URLs (https://...) are small text — safe to store in Firestore.
   Base64 data URLs are stripped as a safety fallback (too large for 1 MB limit).
   ───────────────────────────────────────────────────────────────────────── */

function decksRef(uid: string) {
  return collection(db, 'users', uid, 'decks')
}

/* ─────────────────────────────────────────────────────────────────────────
   Canvas element helpers — Firestore does not support nested arrays,
   so table cells (string[][]) are flattened to string[] before writing
   and reconstructed after reading.
   ───────────────────────────────────────────────────────────────────────── */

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
function unflattenCanvasElements(elements: any[]): any[] {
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

export async function cloudListDecks(): Promise<Deck[]> {
  const user = auth.currentUser
  if (!user) return []
  const snap = await getDocs(decksRef(user.uid))
  return snap.docs
    .map(d => {
      const deck = d.data() as Deck
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawSlides = deck.slides as any[]

      // Build a map of html groups: { fileName::slideTotal -> html }
      // Only the first split slide stores the html — the rest get it from here.
      const htmlByGroup = new Map<string, string>()
      for (const s of rawSlides) {
        if (s.type === 'html' && s.html) {
          const key = `${s.fileName}::${s.slideTotal ?? 0}`
          if (!htmlByGroup.has(key)) htmlByGroup.set(key, s.html)
        }
      }

      return {
        ...deck,
        slides: rawSlides.map(s => {
          if (s.type === 'canvas') {
            return { ...s, elements: unflattenCanvasElements(s.elements ?? []) }
          }
          if (s.type === 'html' && !s.html) {
            const key = `${s.fileName}::${s.slideTotal ?? 0}`
            const html = htmlByGroup.get(key)
            if (html) return { ...s, html }
          }
          return s
        }),
      }
    })
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * Firestore rejects any field whose value is `undefined`.
 * JSON round-trip removes `undefined` fields automatically (JSON.stringify
 * omits them), giving us a clean object safe to pass to setDoc/updateDoc.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stripUndefined<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj))
}

export async function cloudSaveDeck(deck: Deck): Promise<void> {
  const user = auth.currentUser
  if (!user) throw new Error('Not signed in')
  // Keep Cloudinary URLs (https://...) — they're tiny text, fine for Firestore.
  // Strip base64 data URLs — they're massive and exceed Firestore's 1 MB limit.
  // Flatten canvas table cells (string[][]) — Firestore bans nested arrays.
  // Dedupe split HTML slides — only the first slide in each group keeps the
  // html payload, the rest reference it by group key (fileName + slideTotal).
  // This keeps a 30-slide split HTML deck well under the 1 MB document limit.
  const seenHtmlGroups = new Set<string>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const slides = deck.slides.map((s: any) => {
    if (s.type === 'pdf') {
      return {
        id:      s.id,
        type:    'pdf' as const,
        pageNum: s.pageNum,
        ...(s.imgUrl?.startsWith('https://') ? { imgUrl: s.imgUrl } : {}),
      }
    }
    if (s.type === 'canvas') {
      return { ...s, elements: flattenCanvasElements(s.elements ?? []) }
    }
    if (s.type === 'html') {
      const groupKey = `${s.fileName}::${s.slideTotal ?? 0}`
      if (seenHtmlGroups.has(groupKey)) {
        // Subsequent slide in the same split group — drop html, restored on read
        return { ...s, html: '' }
      }
      seenHtmlGroups.add(groupKey)
      return s
    }
    return s
  })
  await setDoc(doc(decksRef(user.uid), deck.id), stripUndefined({
    ...deck,
    slides,
    updatedAt: Date.now(),
  }))
}

export async function cloudDeleteDeck(id: string): Promise<void> {
  const user = auth.currentUser
  if (!user) throw new Error('Not signed in')
  // Firestore does NOT auto-delete a document's subcollections. Clear this
  // deck's saved session results first, otherwise they linger as orphaned
  // data that still counts toward storage and is no longer reachable in the UI.
  try {
    const resultsSnap = await getDocs(resultsCollection(user.uid, id))
    await Promise.all(resultsSnap.docs.map(d => deleteResultsTree(user.uid, id, d.id)))
  } catch (e) {
    console.error('[alaya-pulse] cloudDeleteDeck: failed to clear results subcollection', e)
  }
  try {
    await deleteDoc(doc(db, 'users', user.uid, 'decks', id, 'meta', 'prework'))
  } catch (e) {
    console.error('[alaya-pulse] cloudDeleteDeck: failed to clear before-the-show groups', e)
  }
  await deleteDoc(doc(decksRef(user.uid), id))
}

/* ─────────────────────────────────────────────────────────────────────────
   Results storage — separate sub-doc at users/{uid}/decks/{deckId}/results/latest
   so the deck doc stays small and the results doc gets its own 1 MB
   Firestore allowance. Browser users keep a parallel store in IndexedDB.
   ───────────────────────────────────────────────────────────────────────── */

// 1 MB Firestore per-doc hard limit; we aim to stay under FIRESTORE_DOC_SAFE_BUDGET
// to leave headroom for envelope/overhead.
const FIRESTORE_DOC_SAFE_BUDGET = 900_000
const MAX_TEXT_RESPONSE_LENGTH  = 300         // chars per text value after step 2 trim

/**
 * Returns the byte size of an object once JSON-stringified.
 * (Firestore's billing/limit are based on the stored representation, but
 * this is a close-enough proxy for our purposes.)
 */
function jsonByteSize(obj: unknown): number {
  try { return new Blob([JSON.stringify(obj)]).size } catch { return 0 }
}

/**
 * Progressively trim a DeckResults snapshot until it fits in Firestore's
 * per-document budget. Order is chosen to preserve the data that matters
 * most for the presenter's analysis:
 *
 *   Step 1: Drop all individual responses, keep only aggregates
 *           (vote counts / word frequencies / rating averages).
 *           Aggregates are what the presenter actually needs.
 *   Step 2: Truncate any remaining text values longer than 300 chars.
 *           (Only relevant if we somehow re-introduce text — kept as a
 *           safety net for future schemas.)
 *   Step 3: As a last resort, limit per-question response count.
 *
 * Returns the (possibly trimmed) snapshot with `trimmed:true` set and
 * a human-readable `trimNote` describing what was dropped.
 */
export function trimResultsForFirestore(results: DeckResults): DeckResults {
  const initialSize = jsonByteSize(results)
  if (initialSize <= FIRESTORE_DOC_SAFE_BUDGET) return results

  // ── Step 1: drop individual responses, keep only counts ─────────────
  const stripped: DeckResults = {
    ...results,
    questions: results.questions.map(q => ({
      ...q,
      responses: [],
      responseCount: q.responses.length || q.responseCount || 0,
    })),
    trimmed:  true,
    trimNote: 'Individual responses removed — too many to store. Showing aggregates only.',
  }
  if (jsonByteSize(stripped) <= FIRESTORE_DOC_SAFE_BUDGET) return stripped

  // ── Step 2: truncate long text values (safety net) ──────────────────
  const truncated: DeckResults = {
    ...stripped,
    questions: stripped.questions.map(q => ({
      ...q,
      question: q.question.slice(0, MAX_TEXT_RESPONSE_LENGTH),
      options:  q.options.map(o => o.slice(0, MAX_TEXT_RESPONSE_LENGTH)),
    })),
    trimNote: 'Individual responses removed and long text truncated — too many to store. Showing aggregates only.',
  }
  if (jsonByteSize(truncated) <= FIRESTORE_DOC_SAFE_BUDGET) return truncated

  // ── Step 3: limit per-question response count ───────────────────────
  // At this point we've already stripped responses — there shouldn't be
  // any to limit. But if a future schema re-adds them, this kicks in.
  const limited: DeckResults = {
    ...truncated,
    questions: truncated.questions.map(q => ({
      ...q,
      responses: (q.responses ?? []).slice(-500),
    })),
    trimNote: 'Aggregates only — data was too large to fully save.',
  }
  return limited
}

function resultsCollection(uid: string, deckId: string) {
  return collection(db, 'users', uid, 'decks', deckId, 'results')
}

function resultsDoc(uid: string, deckId: string, sessionId: string) {
  return doc(db, 'users', uid, 'decks', deckId, 'results', sessionId)
}

/* Every individual answer is kept, however big the session. The session doc
   holds the questions and counts; each question's answers go in their own
   doc(s) under results/{sessionId}/responseParts, so no single doc gets near
   Firestore's 1 MB cap. A question whose answers alone would pass the budget
   (hundreds of long open-ended answers) is split over several parts.
   The sub-collection is deliberately not called "results": the admin export
   reads collectionGroup('results') and must only see session docs. */

const RESPONSE_PART_BUDGET = 800_000

function responsePartsCollection(uid: string, deckId: string, sessionId: string) {
  return collection(db, 'users', uid, 'decks', deckId, 'results', sessionId, 'responseParts')
}

type ResponsePart = { question: number; part: number; responses: ResultResponse[] }
/** A slice of one test's participants (with every answer they gave). */
type TestPart = { kind: 'test'; test: number; part: number; participants: TestResultParticipant[] }

/** Packs each test's participants into parts that each fit the budget. */
function splitTests(results: DeckResults): TestPart[] {
  const parts: TestPart[] = []
  ;(results.tests ?? []).forEach((t, test) => {
    let part = 0, size = 0
    let chunk: TestResultParticipant[] = []
    for (const p of t.participants) {
      const pSize = jsonByteSize(p)
      if (chunk.length && size + pSize > RESPONSE_PART_BUDGET) {
        parts.push({ kind: 'test', test, part: part++, participants: chunk })
        chunk = []; size = 0
      }
      chunk.push(p); size += pSize
    }
    if (chunk.length) parts.push({ kind: 'test', test, part, participants: chunk })
  })
  return parts
}
const testPartId = (test: number, part: number) =>
  `t${String(test).padStart(3, '0')}-p${String(part).padStart(3, '0')}`

/** Packs each question's answers into parts that each fit the budget. */
function splitResponses(results: DeckResults): ResponsePart[] {
  const parts: ResponsePart[] = []
  results.questions.forEach((q, question) => {
    let part = 0
    let chunk: ResultResponse[] = []
    let size = 0
    for (const r of q.responses) {
      const rSize = jsonByteSize(r)
      if (chunk.length && size + rSize > RESPONSE_PART_BUDGET) {
        parts.push({ question, part: part++, responses: chunk })
        chunk = []; size = 0
      }
      chunk.push(r); size += rSize
    }
    if (chunk.length) parts.push({ question, part, responses: chunk })
  })
  return parts
}

const partId = (question: number, part: number) =>
  `q${String(question).padStart(3, '0')}-p${String(part).padStart(3, '0')}`

async function deleteResultsTree(uid: string, deckId: string, sessionId: string): Promise<void> {
  const parts = await getDocs(responsePartsCollection(uid, deckId, sessionId))
  await Promise.all(parts.docs.map(d => deleteDoc(d.ref)))
  await deleteDoc(resultsDoc(uid, deckId, sessionId))
}

export async function cloudSaveResults(deckId: string, results: DeckResults): Promise<void> {
  const user = auth.currentUser
  if (!user) throw new Error('Not signed in')
  const parts = splitResponses(results)
  const tparts = splitTests(results)
  const partsCol = responsePartsCollection(user.uid, deckId, results.id)
  // Answers first, session doc last — the session only shows up in the list
  // once everything it points to is saved. Re-saving the same session
  // overwrites parts in place; any left over from a bigger earlier save go.
  const existing = await getDocs(partsCol)
  const keep = new Set([...parts.map(p => partId(p.question, p.part)), ...tparts.map(p => testPartId(p.test, p.part))])
  await Promise.all([
    ...parts.map(p => setDoc(doc(partsCol, partId(p.question, p.part)), stripUndefined(p))),
    ...tparts.map(p => setDoc(doc(partsCol, testPartId(p.test, p.part)), stripUndefined(p))),
  ])
  await Promise.all(existing.docs.filter(d => !keep.has(d.id)).map(d => deleteDoc(d.ref)))

  const summary: DeckResults = {
    ...results,
    questions: results.questions.map(q => ({ ...q, responses: [], responseCount: q.responses.length || q.responseCount || 0 })),
    ...(results.tests ? { tests: results.tests.map(t => ({ ...t, participants: [] })) } : {}),
    responsesSplit: true,
  }
  // The session doc no longer carries answers, so it's small — the trim is
  // only a safety net for absurd decks (e.g. huge option text).
  // Its "responses removed" note wouldn't be true here, so keep only the flag
  // the session already had (older sessions that were trimmed on save).
  const trimmed = { ...trimResultsForFirestore(summary), trimmed: results.trimmed, trimNote: results.trimNote }
  await setDoc(resultsDoc(user.uid, deckId, results.id), stripUndefined(trimmed))
}

/** Puts a split session's answers back onto its questions. */
async function loadResponseParts(uid: string, deckId: string, results: DeckResults): Promise<DeckResults> {
  if (!results.responsesSplit) return results
  const snap = await getDocs(responsePartsCollection(uid, deckId, results.id))
  const all = snap.docs.map(d => d.data())
  const parts = all.filter(p => p.kind !== 'test') as ResponsePart[]
  parts.sort((a, b) => a.question - b.question || a.part - b.part)
  const byQuestion = new Map<number, ResultResponse[]>()
  for (const p of parts) byQuestion.set(p.question, [...(byQuestion.get(p.question) ?? []), ...p.responses])
  const tparts = (all.filter(p => p.kind === 'test') as TestPart[]).sort((a, b) => a.test - b.test || a.part - b.part)
  const byTest = new Map<number, TestResultParticipant[]>()
  for (const p of tparts) byTest.set(p.test, [...(byTest.get(p.test) ?? []), ...p.participants])
  return {
    ...results,
    questions: results.questions.map((q, i) => ({ ...q, responses: byQuestion.get(i) ?? [] })),
    ...(results.tests ? { tests: results.tests.map((t, i) => ({ ...t, participants: byTest.get(i) ?? [] })) } : {}),
  }
}

/** All saved sessions for a deck, newest first. */
export async function cloudListResults(deckId: string): Promise<DeckResults[]> {
  const user = auth.currentUser
  if (!user) return []
  const snap = await getDocs(resultsCollection(user.uid, deckId))
  const sessions = snap.docs
    .map(d => {
      const data = d.data() as DeckResults
      // Older sessions (saved before per-session storage) used a fixed
      // doc id of "latest" and have no `id` field — backfill it from the doc id.
      return { ...data, id: data.id ?? d.id }
    })
    .sort((a, b) => b.conductedAt - a.conductedAt)
  return Promise.all(sessions.map(r => loadResponseParts(user.uid, deckId, r)))
}

/** One saved session, or null when there isn't one. */
export async function cloudGetResults(deckId: string, sessionId: string): Promise<DeckResults | null> {
  const user = auth.currentUser
  if (!user) return null
  const snap = await getDoc(resultsDoc(user.uid, deckId, sessionId))
  if (!snap.exists()) return null
  return loadResponseParts(user.uid, deckId, { ...(snap.data() as DeckResults), id: sessionId })
}

export async function cloudDeleteResults(deckId: string, sessionId: string): Promise<void> {
  const user = auth.currentUser
  if (!user) return
  try { await deleteResultsTree(user.uid, deckId, sessionId) } catch { /* ignore */ }
}

export async function browserSaveResults(deckId: string, results: DeckResults): Promise<void> {
  const idb = await getIDB()
  // IndexedDB has no per-doc cap — store the full results.
  await idb.put(IDB_RESULTS, { _key: `${deckId}__${results.id}`, deckId, ...results })
}

/** All saved sessions for a deck, newest first. */
export async function browserListResults(deckId: string): Promise<DeckResults[]> {
  const idb = await getIDB()
  const all = await idb.getAllFromIndex(IDB_RESULTS, 'deckId', deckId) as (DeckResults & { _key: string; deckId: string })[]
  return all
    .map(row => {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { _key, deckId: _drop, ...rest } = row
      return rest as DeckResults
    })
    .sort((a, b) => b.conductedAt - a.conductedAt)
}

export async function browserGetResults(deckId: string, sessionId: string): Promise<DeckResults | null> {
  const idb = await getIDB()
  const row = await idb.get(IDB_RESULTS, `${deckId}__${sessionId}`) as (DeckResults & { _key: string; deckId: string }) | undefined
  if (!row) return null
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { _key, deckId: _drop, ...rest } = row
  return rest as DeckResults
}

export async function browserDeleteResults(deckId: string, sessionId: string): Promise<void> {
  const idb = await getIDB()
  try { await idb.delete(IDB_RESULTS, `${deckId}__${sessionId}`) } catch { /* ignore */ }
}

/* ─────────────────────────────────────────────────────────────────────────
   Shared deck links
   sharedDecks/{shareId} — public read, authenticated write.
   Stores a snapshot of the deck at share time. Editing the original
   deck later does NOT affect the shared link.
   ───────────────────────────────────────────────────────────────────────── */

export interface SharedDeck {
  shareId:     string
  title:       string
  slides:      unknown[]
  deckId:      string      // original deck's ID (for reference only)
  createdBy:   string      // display name or email of the sharer
  createdAt:   number      // unix ms
  isQuiz?:     boolean
  htmlAssets?: Record<string, string>  // fileName → html content, stored once
}

const SHARE_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789'

function makeShareId(): string {
  return Array.from({ length: 8 }, () =>
    SHARE_CHARS[Math.floor(Math.random() * SHARE_CHARS.length)],
  ).join('')
}

/** Write a snapshot of the deck to sharedDecks/{shareId}. Returns the shareId. */
export async function createSharedDeck(deck: Deck): Promise<string> {
  const user = auth.currentUser

  // HTML slides: store raw html once per fileName, replace per-slide html with a ref key.
  // This avoids storing the same large HTML string 30× (which would exceed Firestore's 1MB limit).
  const htmlAssets: Record<string, string> = {}
  type RawSlide = Record<string, unknown>
  const compressedSlides = (deck.slides as RawSlide[]).map(slide => {
    if (slide.type === 'html' && typeof slide.html === 'string') {
      const key = (slide.fileName as string) ?? 'html'
      htmlAssets[key] = slide.html
      const { html: _dropped, ...rest } = slide
      return { ...rest, _htmlRef: key }
    }
    return slide
  })

  const shareId = makeShareId()
  await setDoc(doc(db, 'sharedDecks', shareId), stripUndefined({
    shareId,
    title:      deck.title,
    slides:     compressedSlides,
    deckId:     deck.id,
    createdBy:  user?.displayName ?? user?.email ?? 'A colleague',
    createdAt:  Date.now(),
    ...(deck.isQuiz ? { isQuiz: true } : {}),
    ...(Object.keys(htmlAssets).length > 0 ? { htmlAssets } : {}),
  }))
  return shareId
}

/** Fetch a shared deck by its shareId. Returns null if not found. */
export async function getSharedDeck(shareId: string): Promise<SharedDeck | null> {
  const snap = await getDoc(doc(db, 'sharedDecks', shareId))
  if (!snap.exists()) return null
  const data = snap.data() as SharedDeck & { htmlAssets?: Record<string, string> }

  // Reconstruct full html on each slide from the deduplicated asset map
  if (data.htmlAssets) {
    type RawSlide = Record<string, unknown>
    data.slides = (data.slides as RawSlide[]).map(slide => {
      if (slide.type === 'html' && slide._htmlRef) {
        const { _htmlRef, ...rest } = slide
        return { ...rest, html: data.htmlAssets![_htmlRef as string] ?? '' }
      }
      return slide
    })
  }

  return data
}

/** Backend-agnostic save/list/delete — picks the right backend based on storage preference. */
export async function saveResults(
  backend: StorageBackend, deckId: string, results: DeckResults,
): Promise<void> {
  return backend === 'cloud'
    ? cloudSaveResults(deckId, results)
    : browserSaveResults(deckId, results)
}
/** All saved sessions for a deck, newest first. */
export async function listResults(
  backend: StorageBackend, deckId: string,
): Promise<DeckResults[]> {
  return backend === 'cloud'
    ? cloudListResults(deckId)
    : browserListResults(deckId)
}
export async function deleteResults(
  backend: StorageBackend, deckId: string, sessionId: string,
): Promise<void> {
  return backend === 'cloud'
    ? cloudDeleteResults(deckId, sessionId)
    : browserDeleteResults(deckId, sessionId)
}
export async function getResults(
  backend: StorageBackend, deckId: string, sessionId: string,
): Promise<DeckResults | null> {
  return backend === 'cloud'
    ? cloudGetResults(deckId, sessionId)
    : browserGetResults(deckId, sessionId)
}

/** Names a saved session ("Sydney team"); an empty name clears it. */
export async function renameResults(
  backend: StorageBackend, deckId: string, sessionId: string, label: string,
): Promise<void> {
  if (backend === 'cloud') {
    const user = auth.currentUser
    if (!user) throw new Error('Not signed in')
    await updateDoc(resultsDoc(user.uid, deckId, sessionId), { label })
    return
  }
  const r = await browserGetResults(deckId, sessionId)
  if (r) await browserSaveResults(deckId, { ...r, label })
}

/** A resumed show is saved again under the same id. Keep the earlier save's
 *  name (unless a new one was typed) and any question or test from it that is
 *  no longer in the deck, so editing between runs never loses answers. */
export function mergeResults(prev: DeckResults, next: DeckResults): DeckResults {
  const qIds = new Set(next.questions.map(q => q.slideId))
  const tIds = new Set((next.tests ?? []).map(t => t.blockId))
  // A survey's late answers (through the link) may already be in the earlier save
  const fresher = (t: TestResult) => {
    const old = t.kind === 'survey' ? prev.tests?.find(o => o.blockId === t.blockId) : undefined
    return old && old.participants.length > t.participants.length ? { ...t, participants: old.participants } : t
  }
  const tests = [...(next.tests ?? []).map(fresher), ...(prev.tests ?? []).filter(t => !tIds.has(t.blockId))]
  const label = next.label ?? prev.label
  return {
    ...next,
    conductedAt:   Math.min(prev.conductedAt, next.conductedAt),
    audienceCount: Math.max(prev.audienceCount, next.audienceCount),
    questions:     [...next.questions, ...prev.questions.filter(q => !qIds.has(q.slideId))],
    ...(label !== undefined ? { label } : {}),
    ...(tests.length ? { tests } : {}),
  }
}

/* ─────────────────────────────────────────────────────────────────────────
   Google Auth helpers
   ───────────────────────────────────────────────────────────────────────── */

/* ── "Remember me" localStorage helpers ──────────────────────────────── */

const LS_REMEMBER = 'alaya_remember_me'
const LS_USER     = 'alaya_cached_user'

export function getRememberMe(): boolean | null {
  const v = localStorage.getItem(LS_REMEMBER)
  if (v === 'true')  return true
  if (v === 'false') return false
  return null   // never set
}

export function setRememberMe(val: boolean): void {
  localStorage.setItem(LS_REMEMBER, String(val))
}

export interface CachedUser {
  displayName: string | null
  email:       string | null
  photoURL:    string | null
}

export function getCachedUser(): CachedUser | null {
  try {
    const raw = localStorage.getItem(LS_USER)
    return raw ? (JSON.parse(raw) as CachedUser) : null
  } catch { return null }
}

export function saveCachedUser(user: User): void {
  localStorage.setItem(LS_USER, JSON.stringify({
    displayName: user.displayName,
    email:       user.email,
    photoURL:    user.photoURL,
  }))
}

/** Clears both the remember preference and the cached user profile.
 *  Call this on "Remove from this device" so the next visitor must
 *  authenticate from scratch. */
export function clearCachedUser(): void {
  localStorage.removeItem(LS_REMEMBER)
  localStorage.removeItem(LS_USER)
}

/**
 * Sign in with Google.
 * @param forceLogin  When true, Google ignores any saved browser session and
 *                    requires the user to actively enter their password —
 *                    important for shared-device security.
 */
export async function signInWithGoogle(forceLogin = false): Promise<User> {
  // The sign-in window would open and never come back: say so straight away
  if (isIosHomeScreenApp()) throw new Error(HOME_SCREEN_SIGN_IN)
  const provider = new GoogleAuthProvider()
  // forceLogin: send both `prompt=login` AND `max_age=0` — the two strongest
  // available signals asking Google to demand fresh credentials. Note that
  // Google may still skip the password step on trusted devices or SSO accounts;
  // this is a Google-session-level behaviour outside our control.
  provider.setCustomParameters(
    forceLogin
      ? { prompt: 'login', max_age: '0' }
      : { prompt: 'select_account' },
  )
  const result = await signInWithPopup(auth, provider)
  return result.user
}

export async function signOutUser(): Promise<void> {
  await signOut(auth)
}

export { onAuthStateChanged, auth, type User }
