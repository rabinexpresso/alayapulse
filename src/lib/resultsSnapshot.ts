import type { DeckResults, ResultQuestion, ResultQuestionType, ResultResponse } from '@/lib/deckStorage'
import type { Response as FirestoreResponse } from '@/lib/session'
import { rankTest, qTypeOf, isSurvey, surveyParticipants, type TestBlockShowSlide, type TestState, type TestAnswerDoc } from '@/lib/selfPacedTest'

/** Any slide of a show: only question slides and test / survey blocks are read. */
export type SnapshotSlide = { id: string; type: string }
type QSlide = {
  id: string; type: string; question?: string; options?: string[]
  vizType?: 'bar' | 'pie' | 'donut'; correctAnswers?: number[]
}

/* ─────────────────────────────────────────────────────────────────────────
   buildResultsSnapshot — turns the deck + raw response docs into a clean
   DeckResults snapshot suitable for storage on the deck. Only question
   slides are included; non-question slides are skipped.
   ───────────────────────────────────────────────────────────────────────── */

export function buildResultsSnapshot(
  deck: SnapshotSlide[],
  responses: FirestoreResponse[],
  sessionCode: string,
  startedAt: number,
  peakAudience: number,
  testStates?: Record<string, TestState>,
): DeckResults {
  const QTYPES = new Set<string>(['mcq', 'wordcloud', 'openended', 'rating', 'ranking'])
  // Group responses by slideId for fast lookup
  const byId = new Map<string, FirestoreResponse[]>()
  for (const r of responses) {
    const arr = byId.get(r.slideId) ?? []
    arr.push(r)
    byId.set(r.slideId, arr)
  }
  const questions: ResultQuestion[] = []
  for (const s of deck) {
    if (!QTYPES.has(s.type)) continue
    const q     = s as unknown as QSlide
    const raws  = byId.get(q.id) ?? []
    // Sort responses chronologically (oldest → newest)
    const responsesForSlide: ResultResponse[] = raws
      .map(r => ({
        name:  (r.respondentName && r.respondentName.trim()) || 'Anonymous',
        value: String(r.value ?? ''),
        // Firestore Timestamp → unix ms (handles plain objects too)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        time:  ((r.submittedAt as any)?.toMillis?.() ?? Date.now()) as number,
        // Quiz mode: preserve the score breakdown so the Leaderboard export
        // matches the live on-screen scores. Conditionally spread — Firestore
        // rejects `undefined`, and non-quiz responses have no points.
        ...(r.quizPoints ? { quizPoints: r.quizPoints } : {}),
        ...(r.respondentId ? { id: r.respondentId } : {}),
        ...(r.prework ? { prework: true } : {}),
      }))
      .sort((a, b) => a.time - b.time)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const qany = q as any
    const leftLabels  = Array.isArray(qany.leftLabels)  ? qany.leftLabels  : (qany.leftLabel  ? (q.options ?? []).map(() => qany.leftLabel)  : undefined)
    const rightLabels = Array.isArray(qany.rightLabels) ? qany.rightLabels : (qany.rightLabel ? (q.options ?? []).map(() => qany.rightLabel) : undefined)
    // Firestore rejects any document containing `undefined` field values, so
    // we conditionally spread only the optional fields that have a real value.
    questions.push({
      slideId:       q.id,
      question:      q.question ?? '',
      type:          q.type as ResultQuestionType,
      options:       q.options ?? [],
      responses:     responsesForSlide,
      responseCount: responsesForSlide.length,
      ...(qany.ratingMax ? { ratingMax: qany.ratingMax } : {}),
      ...(leftLabels  ? { leftLabels  } : {}),
      ...(rightLabels ? { rightLabels } : {}),
      ...(q.vizType   ? { vizType: q.vizType } : {}),
      ...(q.type === 'mcq' && q.correctAnswers?.length ? { correctAnswers: q.correctAnswers } : {}),
    })
  }
  // Self-paced tests: everyone's score, time and every answer
  const tests: DeckResults['tests'] = []
  for (const s of deck) {
    if (s.type !== 'testblock') continue
    const t = s as unknown as TestBlockShowSlide
    if (isSurvey(t)) {
      // Surveys: every submitted answer so far (more can arrive through the link later)
      const sheets = ((byId.get(t.id) ?? []) as unknown as TestAnswerDoc[]).filter(d => d.finished)
      tests.push({
        blockId: t.id, timeLimit: 0, kind: 'survey', title: t.title?.trim() || 'Survey', ...(t.askNames ? { askNames: true } : {}),
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        questions: t.questions.map(({ imgUrl, ...q }) => ({ ...q, type: qTypeOf(q) })),
        participants: surveyParticipants(sheets),
      })
      continue
    }
    const state = testStates?.[t.id]
    const sheets = (byId.get(t.id) ?? []) as unknown as TestAnswerDoc[]
    if (!state || sheets.length === 0) continue
    tests.push({
      blockId:   t.id,
      timeLimit: t.timeLimit,
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      questions: t.questions.map(({ imgUrl, ...q }) => ({ ...q, type: qTypeOf(q) })),
      participants: rankTest(sheets, t.questions, state).map(r => ({
        id: r.id, name: r.name, correct: r.correct, total: r.total,
        timeMs: Math.round(r.timeMs), status: r.status, place: r.place, answers: r.answers,
      })),
    })
  }
  return {
    id:            `s_${startedAt}`,
    sessionCode,
    conductedAt:   startedAt,
    endedAt:       Date.now(),
    audienceCount: peakAudience,
    questions,
    ...(tests.length ? { tests } : {}),
  }
}
