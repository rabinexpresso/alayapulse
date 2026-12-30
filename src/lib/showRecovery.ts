import { collection, getDocs, query, where } from 'firebase/firestore'
import { db } from './firebase'
import {
  auth, getResults, saveResults, mergeResults,
  type Deck, type DeckResults, type StorageBackend,
} from './deckStorage'
import { buildResultsSnapshot, type SnapshotSlide } from './resultsSnapshot'
import { collapseTestBlocks, isSurvey, type TestQuestion, type TestState } from './selfPacedTest'
import { fetchAllSessionResponses, markSessionRecovered, type Session } from './session'

/* ─────────────────────────────────────────────────────────────────────────
   Shows left without ending

   A show's answers normally reach Results when the host taps End session.
   A show can also be left another way: the phone's back swipe, closing the
   tab or the Home Screen app, a flat battery. Its answers are still in the
   live session, so opening the deck's Results saves them from there.

   Which shows: this deck's (the session carries the deck's id), and for an
   account, its own shows still marked running whose slides are this deck's
   (shows started before sessions carried the deck's id).

   A show left running is never ended from here: it may still be on another
   screen. It's saved, marked as saved, and saved again when more answers
   come in. Deleting it from Results keeps it deleted.
   ───────────────────────────────────────────────────────────────────────── */

const QTYPES = new Set(['mcq', 'wordcloud', 'openended', 'rating', 'ranking'])
const KEEP_LOOKING_MS = 14 * 24 * 3600_000

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyS = any

const tsMs = (v: unknown): number | null => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const t = v as any
  if (!t) return null
  if (typeof t === 'number') return t
  if (typeof t.toMillis === 'function') return t.toMillis()
  if (typeof t.seconds === 'number') return t.seconds * 1000 + Math.round((t.nanoseconds ?? 0) / 1e6)
  return null
}

/** How much a saved session holds: answers, test sheets and their answers. */
function weight(r: DeckResults): number {
  return r.questions.reduce((n, q) => n + (q.responses.length || q.responseCount || 0), 0)
    + (r.tests ?? []).reduce((n, t) => n + t.participants.reduce(
      (m, p) => m + 1 + Object.keys(p.answers ?? {}).length + (p.status === 'submitted' ? 1 : 0), 0), 0)
}

/** The session's slides, with the test answers phones never get put back
 *  (from the deck, else from what the show published when the test ended). */
function slidesWithAnswers(s: Session, deck: Deck): SnapshotSlide[] {
  const fromDeck = new Map<string, TestQuestion>()
  for (const b of collapseTestBlocks(deck.slides as AnyS[])) {
    if (b.type === 'testblock') for (const q of (b.questions ?? []) as TestQuestion[]) fromDeck.set(q.id, q)
  }
  return (s.slides as AnyS[]).map(sl => {
    if (sl.type !== 'testblock' || isSurvey(sl)) return sl
    const reveal = (s.tests?.[sl.id] as TestState | undefined)?.reveal ?? {}
    return {
      ...sl,
      questions: (sl.questions ?? []).map((q: AnyS) => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { pick, ...rest } = q
        const d = fromDeck.get(q.id)
        const r = reveal[q.id]
        const explanation = d?.explanation ?? r?.explanation
        return {
          ...rest,
          correctAnswers: d?.correctAnswers ?? r?.correct ?? [],
          ...(explanation ? { explanation } : {}),
          ...(d?.guide ? { guide: d.guide } : {}),
        }
      }),
    }
  })
}

/** Does this show come from this deck? */
function isThisDecksShow(s: Session, deck: Deck, slideIds: Set<string>): boolean {
  if (s.deckId) return s.deckId === deck.id
  const asked = (s.slides as AnyS[]).filter(x => QTYPES.has(x.type) || x.type === 'testblock')
  if (!asked.length) return false
  const here = asked.filter(x => slideIds.has(x.id)).length
  return here * 2 >= asked.length
}

/** A show's answers so far, as Results saves them. */
export async function unsavedShowSnapshot(code: string, s: Session, deck: Deck): Promise<DeckResults> {
  const started = tsMs(s.createdAt) ?? Date.now()
  const all = await fetchAllSessionResponses(code)
  const people = new Set(all.map(r => r.respondentId || r.respondentName || '')).size
  const snap = buildResultsSnapshot(slidesWithAnswers(s, deck), all, code, started, people, s.tests)
  // When the show stopped: its last answer, or when a test ended
  let last = 0
  for (const r of all) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ra = r as any
    last = Math.max(last, tsMs(ra.submittedAt) ?? 0, tsMs(ra.finishedServer) ?? 0)
  }
  for (const t of Object.values(s.tests ?? {})) last = Math.max(last, tsMs((t as TestState).endedServer) ?? 0)
  if (last > started) snap.endedAt = last
  return snap
}

/**
 * Saves the answers of this deck's shows that were left without ending.
 * `saved` is the deck's Results as listed. Returns how many sessions were saved.
 */
export async function recoverUnsavedShows(backend: StorageBackend, deck: Deck, saved: DeckResults[]): Promise<number> {
  const slideIds = new Set((deck.slides as AnyS[]).map(x => x?.id).filter(Boolean) as string[])
  const found = new Map<string, Session>()
  const byDeck = await getDocs(query(collection(db, 'sessions'), where('deckId', '==', deck.id)))
  byDeck.forEach(d => found.set(d.id, d.data() as Session))
  const uid = auth.currentUser?.uid
  if (backend === 'cloud' && uid) {
    const mine = await getDocs(query(collection(db, 'sessions'), where('ownerId', '==', uid), where('status', '==', 'active')))
    mine.forEach(d => { if (!found.has(d.id)) found.set(d.id, d.data() as Session) })
  }

  const savedIds = new Set(saved.map(r => r.id))
  let count = 0
  for (const [code, s] of found) {
    try {
      if (s.prework || s.status === 'prework') continue      // groups: saved by their own route
      if (!isThisDecksShow(s, deck, slideIds)) continue
      const started = tsMs(s.createdAt)
      if (!started || Date.now() - started > KEEP_LOOKING_MS) continue
      const id = `s_${started}`
      if (s.status === 'ended' && !s.resultsPending) continue // ended the usual way
      if (s.status === 'active' && s.recoveredAt && !savedIds.has(id)) continue // saved, then deleted

      const snap = await unsavedShowSnapshot(code, s, deck)
      if (!weight(snap)) {
        if (s.resultsPending) await markSessionRecovered(code).catch(() => {})
        continue
      }
      const prev = await getResults(backend, deck.id, id).catch(() => null)
      const next: DeckResults = prev ? { ...mergeResults(prev, snap), endedAt: Math.max(prev.endedAt ?? 0, snap.endedAt ?? 0) || snap.endedAt } : snap
      if (!prev && s.label) next.label = s.label
      if (prev && weight(prev) >= weight(next)) {
        if (!s.recoveredAt || s.resultsPending) await markSessionRecovered(code).catch(() => {})
        continue
      }
      await saveResults(backend, deck.id, next)
      count++
      // Can fail for a show someone else ran: then it may be saved again, which is harmless
      await markSessionRecovered(code).catch(() => {})
    } catch (e) {
      console.warn(`Could not save the answers of show ${code}:`, e)
    }
  }
  return count
}
