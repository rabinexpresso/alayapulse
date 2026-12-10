import { optionLabel } from './utils'
import { parseRanking } from './ranking'
import { answerText, hasAnswer, qTypeOf, isMarkable, isSurvey } from './selfPacedTest'
import { isResponseCorrect, type DeckResults, type ResultQuestion, type ResultResponse, type TestResult, type TestResultQuestion } from './deckStorage'

/* ─────────────────────────────────────────────────────────────────────────
   People by group — everyone who took part in a session (a group), with
   their results in one place.

   Who's who: every answer carries the id of the phone it came from plus the
   name typed there, so two people with the same name are two people. A named
   survey carries the same id (from now on); anonymous answers carry nothing
   that points back to anyone, so they're counted, never listed. One person
   on two devices can't be told apart from two people with the same name —
   those rows are flagged rather than guessed at.
   ───────────────────────────────────────────────────────────────────────── */

export type Verdict = 'right' | 'wrong' | 'mark' | 'given' | 'none'

export interface PersonTest {
  blockId: string
  title:   string
  correct: number
  total:   number
  timeMs:  number
  place:   number
  status:  'submitted' | 'timeout'
  answers: { id: string; question: string; text: string; verdict: Verdict }[]
}

export interface PersonSurvey {
  blockId:     string
  title:       string
  submittedAt: number
  answers:     { id: string; question: string; text: string }[]
}

export interface Person {
  key:       string
  /** As typed; "Ram (2)" when someone else in the group typed the same name. */
  name:      string
  /** Another person in this group typed the same name. */
  sameName:  boolean
  /** Answered something through the before-the-show link. */
  prework:   boolean
  live:      { slideId: string; question: string; text: string; ok: boolean | null }[]
  tests:     PersonTest[]
  surveys:   PersonSurvey[]
  /** Only a survey from before people were linked by phone. */
  surveyOnly: boolean
  firstAt:   number
}

export interface GroupPeople {
  r:         DeckResults
  people:    Person[]
  /** People who took part without giving a name (counted, not listed). */
  anonymous: number
  liveCount: number
}

const isAnon = (name?: string) => !name || !name.trim() || name.trim().toLowerCase() === 'anonymous'
const norm = (name: string) => name.trim().toLowerCase().replace(/\s+/g, ' ')

/** A live answer in words: "A. Yes", "Content 3/5 | Pace 4/5", "1. Listen > 2. Plan". */
export function liveAnswerText(r: ResultResponse, q: ResultQuestion): string {
  if (q.type === 'mcq') {
    let idx: number[]
    try { const p = JSON.parse(r.value); idx = Array.isArray(p) ? p as number[] : [parseInt(r.value, 10)] } catch { idx = [parseInt(r.value, 10)] }
    return idx.map(i => `${optionLabel(i, q.options.length)}. ${q.options[i] ?? ''}`.trim()).join(', ')
  }
  if (q.type === 'rating') {
    const max = q.ratingMax === 10 ? 10 : 5
    try { return (JSON.parse(r.value) as number[]).map((v, i) => `${q.options[i] ?? `Item ${i + 1}`} ${v}/${max}`).join(' | ') } catch { return r.value }
  }
  if (q.type === 'ranking') {
    const order = parseRanking(r.value, q.options.length)
    return order ? order.map((k, i) => `${i + 1}. ${q.options[k] ?? ''}`).join(' > ') : '(incomplete ranking)'
  }
  return r.value
}

function testVerdict(q: TestResultQuestion, a: unknown): Verdict {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  if (!hasAnswer({ ...q, pick: 1 }, a as any)) return 'none'
  if (qTypeOf(q) === 'mcq') {
    const got = (Array.isArray(a) ? a : []) as number[]
    const want = q.correctAnswers ?? []
    return got.length === want.length && got.every(x => want.includes(x)) ? 'right' : 'wrong'
  }
  return isMarkable(q) ? 'mark' : 'given'
}

/** Everyone in one session (group), each with all their results. */
export function peopleOf(r: DeckResults): GroupPeople {
  const rows = new Map<string, Person>()
  const anon = new Set<string>()
  const row = (key: string, name: string, at: number): Person => {
    let p = rows.get(key)
    if (!p) { p = { key, name: name.trim(), sameName: false, prework: false, live: [], tests: [], surveys: [], surveyOnly: false, firstAt: at }; rows.set(key, p) }
    if (at < p.firstAt) p.firstAt = at
    return p
  }

  // Live questions: the phone's id (or, on old sessions, the name)
  for (const q of r.questions) {
    for (const resp of q.responses) {
      const key = resp.id ?? `name:${norm(resp.name || '')}`
      if (isAnon(resp.name)) { anon.add(key); continue }
      const p = row(key, resp.name, resp.time)
      if (resp.prework) p.prework = true
      const text = liveAnswerText(resp, q)
      const had = p.live.find(x => x.slideId === q.slideId)
      // word clouds and written answers can have several per person
      if (had) had.text = `${had.text}; ${text}`
      else p.live.push({ slideId: q.slideId, question: q.question, text, ok: isResponseCorrect(resp, q) })
    }
  }

  // Self-paced tests: the same phone + name id as live answers
  const tests = (r.tests ?? []).filter(t => !isSurvey(t))
  tests.forEach((t, ti) => {
    for (const pt of t.participants) {
      const p = row(pt.id, pt.name, pt.submittedAt ?? r.conductedAt)
      p.tests.push({
        blockId: t.blockId, title: tests.length > 1 ? `Self-paced test ${ti + 1}` : 'Self-paced test',
        correct: pt.correct, total: pt.total, timeMs: pt.timeMs, place: pt.place, status: pt.status,
        answers: t.questions.map(q => ({ id: q.id, question: q.question, text: answerText(q, pt.answers[q.id]), verdict: testVerdict(q, pt.answers[q.id]) })),
      })
    }
  })

  // Surveys: named ones join their person's row; anonymous ones are only counted
  for (const t of (r.tests ?? []).filter(x => isSurvey(x))) {
    for (const pt of t.participants) {
      if (isAnon(pt.name)) { anon.add(`survey:${pt.id}`); continue }
      const linked = !!pt.personId
      const p = row(pt.personId ?? `survey:${pt.id}`, pt.name, pt.submittedAt ?? r.conductedAt)
      if (!linked && !p.live.length && !p.tests.length) p.surveyOnly = true
      if (pt.prework) p.prework = true
      p.surveys.push(surveyOf(t, pt.submittedAt ?? r.conductedAt, pt.answers))
    }
  }

  // Same typed name, different people: "Ram", "Ram (2)", in order of first answer
  const people = [...rows.values()].sort((a, b) => a.firstAt - b.firstAt)
  const seen = new Map<string, number>()
  for (const p of people) {
    const n = norm(p.name)
    const k = (seen.get(n) ?? 0) + 1
    seen.set(n, k)
    if (k > 1) p.name = `${p.name} (${k})`
  }
  for (const p of people) p.sameName = (seen.get(norm(p.name.replace(/ \(\d+\)$/, ''))) ?? 0) > 1

  return { r, people, anonymous: anon.size, liveCount: r.questions.length }
}

function surveyOf(t: TestResult, at: number, answers: Record<string, unknown>): PersonSurvey {
  return {
    blockId: t.blockId, title: t.title || 'Survey', submittedAt: at,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    answers: t.questions.map(q => ({ id: q.id, question: q.question, text: answerText(q, answers[q.id] as any) })),
  }
}

/** A group's heading: its name, or the date when the session wasn't named. */
export const groupTitle = (r: DeckResults) =>
  r.label?.trim() || new Date(r.conductedAt).toLocaleString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })

export const fmtDuration = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return s >= 60 ? `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s` : `${s} s`
}
export const placeWord = (n: number) => (n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`)

/** One sheet: one row per person, starting with their group. */
export function everyoneRows(groups: GroupPeople[]): (string | number)[][] {
  // Columns: every live question, test question and survey question seen, in order
  const liveCols = new Map<string, string>()
  const testCols = new Map<string, string>()
  const surveyCols = new Map<string, string>()
  let maxTests = 0
  for (const g of groups) {
    g.r.questions.forEach(q => { if (!liveCols.has(q.slideId)) liveCols.set(q.slideId, q.question) })
    for (const p of g.people) {
      maxTests = Math.max(maxTests, p.tests.length)
      p.tests.forEach(t => t.answers.forEach(a => { if (!testCols.has(a.id)) testCols.set(a.id, a.question) }))
      p.surveys.forEach(s => s.answers.forEach(a => { if (!surveyCols.has(a.id)) surveyCols.set(a.id, a.question) }))
    }
  }
  const head = ['Group', 'Join code', 'Session date', 'Name', 'Note', 'Before the show', 'Live questions answered',
    ...[...liveCols.values()].map((q, i) => `Live Q${i + 1}. ${q}`),
    ...(maxTests ? ['Test score', 'Test time', 'Test place'] : []),
    ...[...testCols.values()].map((q, i) => `Test Q${i + 1}. ${q}`),
    ...(surveyCols.size ? ['Survey sent'] : []),
    ...[...surveyCols.values()].map((q, i) => `Survey Q${i + 1}. ${q}`),
  ]
  const out: (string | number)[][] = [head]
  const mark: Record<Verdict, string> = { right: ' ✓', wrong: ' ✗', mark: ' (to mark)', given: '', none: '' }
  for (const g of groups) {
    for (const p of g.people) {
      const t = p.tests[0]
      const s = p.surveys[0]
      out.push([
        groupTitle(g.r), g.r.sessionCode, new Date(g.r.conductedAt).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' }),
        p.name, p.sameName ? 'Same name as another person — two people, or one person on two devices' : p.surveyOnly ? 'Survey only' : '',
        p.prework ? 'Yes' : '', g.liveCount ? `${p.live.length} of ${g.liveCount}` : '',
        ...[...liveCols.keys()].map(id => { const a = p.live.find(x => x.slideId === id); return a ? a.text + (a.ok === true ? ' ✓' : a.ok === false ? ' ✗' : '') : '' }),
        ...(maxTests ? (t ? [`${t.correct}/${t.total}`, fmtDuration(t.timeMs), t.place] : ['', '', '']) : []),
        ...[...testCols.keys()].map(id => { const a = t?.answers.find(x => x.id === id); return a && a.verdict !== 'none' ? a.text + mark[a.verdict] : '' }),
        ...(surveyCols.size ? [s ? new Date(s.submittedAt).toLocaleString('en-AU', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }) : ''] : []),
        ...[...surveyCols.keys()].map(id => s?.answers.find(x => x.id === id)?.text ?? ''),
      ])
    }
    if (g.anonymous) out.push([groupTitle(g.r), g.r.sessionCode, '', `+ ${g.anonymous} without a name`, 'Answered anonymously — counted in the charts, not listed by person'])
  }
  return out
}
