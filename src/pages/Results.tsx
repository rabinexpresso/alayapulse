import { useState, useEffect, useRef } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { motion, AnimatePresence } from 'framer-motion'
import {
  Download, Clock, Users, BarChart2, Cloud as CloudIcon,
  TrendingUp, ChevronDown, ChevronUp, Star, AlertCircle,
  Trash2, History, CheckCircle2, Table2, Check, ClipboardCheck, ClipboardList, Pencil, Tag, CalendarDays,
} from 'lucide-react'
import { AlayaMark } from '@/components/AlayaMark'
import { cn, optionLabel } from '@/lib/utils'
import { aggregateRanking, parseRanking, rankingOrder, rankingPlaces, topChoiceText, RANKING_HOW_TO_READ } from '@/lib/ranking'
import { KindTag, KIND_INFO, TestResultSection, liveKind, testBookPart, addTestPdf, type QuestionKind } from '@/components/TestResults'
import { writeResultsBook, qHeader, type BookPart } from '@/lib/excelBook'
import { SurveyResultSection } from '@/components/SurveyResults'
import { PeopleByGroup } from '@/components/PeopleByGroup'
import { hasAnswer, surveyParticipants } from '@/lib/selfPacedTest'
import { fetchSurveySheets, setSessionLabel } from '@/lib/session'
import { surveyBookPart, addSurveyPdf } from '@/lib/surveyReport'
import {
  listResults, saveResults, deleteResults, renameResults, isResponseCorrect, getStorageBackend, onAuthStateChanged, auth,
  browserListDecks, cloudListDecks,
  type Deck, type DeckResults, type ResultQuestion, type ResultResponse, type TestResult,
  type StorageBackend,
} from '@/lib/deckStorage'
import { loadDeckPrework, savePreworkResults } from '@/lib/prework'
import { recoverUnsavedShows } from '@/lib/showRecovery'

/** Who gave this answer: the phone's id, or the name for sessions run before
 *  ids were saved. Two people who typed the same name get different keys. */
function respondentKey(r: ResultResponse): string {
  return r.id ?? `name:${r.name || 'Anonymous'}`
}

/** A display name per person, in order of first answer. When several people
 *  typed the same name the later ones become "Ram (2)", "Ram (3)"… so every
 *  tab of the Excel file refers to the same person the same way. */
function respondentLabels(questions: ResultQuestion[]): Map<string, string> {
  const first = new Map<string, { name: string; time: number }>()
  for (const q of questions) for (const r of q.responses) {
    const key = respondentKey(r)
    const seen = first.get(key)
    if (!seen || r.time < seen.time) first.set(key, { name: r.name || 'Anonymous', time: r.time })
  }
  const labels = new Map<string, string>()
  const used   = new Map<string, number>()
  for (const [key, { name }] of [...first].sort((a, b) => a[1].time - b[1].time)) {
    const n = (used.get(name) ?? 0) + 1
    used.set(name, n)
    labels.set(key, n === 1 ? name : `${name} (${n})`)
  }
  return labels
}

/** One part of a session's results: the live questions, a self-paced test or a survey. */
interface Part {
  key:   string          // 'live' | 't:<blockId>' | 's:<blockId>'
  kind:  'live' | 'test' | 'survey'
  label: string
  sub:   string
  test?: TestResult
}

/** The session's parts in the order they came in the deck (live questions
 *  count from the first one), so the tabs, Excel and PDF all follow the show. */
function sessionParts(r: DeckResults, deck: Deck | null): Part[] {
  const ids = ((deck?.slides ?? []) as { id?: string }[]).map(s => s?.id)
  const at = (id?: string) => { const i = ids.indexOf(id); return i < 0 ? 1e6 : i }
  const out: (Part & { at: number; seq: number })[] = []
  if (r.questions.length) {
    out.push({ key: 'live', kind: 'live', label: 'Live questions', sub: `${r.questions.length} question${r.questions.length !== 1 ? 's' : ''}`,
      at: Math.min(...r.questions.map(q => at(q.slideId))), seq: 0 })
  }
  const tests = (r.tests ?? []).filter(t => t.kind !== 'survey')
  tests.forEach((t, i) => out.push({ key: `t:${t.blockId}`, kind: 'test', test: t,
    label: tests.length > 1 ? `Self-paced test ${i + 1}` : 'Self-paced test',
    sub: `${t.participants.length} took it`, at: at(t.blockId), seq: 10 + i }))
  ;(r.tests ?? []).filter(t => t.kind === 'survey').forEach((t, i) => out.push({ key: `s:${t.blockId}`, kind: 'survey', test: t,
    label: t.title || 'Survey', sub: `${t.participants.length} response${t.participants.length !== 1 ? 's' : ''}`, at: at(t.blockId), seq: 100 + i }))
  return out.sort((a, b) => a.at - b.at || a.seq - b.seq)
}

const PART_STYLE: Record<Part['kind'], { on: string; icon: React.ReactNode }> = {
  live:   { on: 'border-sky-blue bg-sky-blue/10 text-midnight-sky-900',  icon: <BarChart2 className="size-4 text-sky-blue" /> },
  test:   { on: 'border-golden-sun bg-golden-sun/10 text-midnight-sky-900', icon: <ClipboardCheck className="size-4 text-[#a07800]" /> },
  survey: { on: 'border-hot-pink bg-hot-pink/[0.06] text-midnight-sky-900', icon: <ClipboardList className="size-4 text-hot-pink" /> },
}

/* ─────────────────────────────────────────────────────────────────────────
   Results page — saved-poll analysis for one deck.
   URL: /results/:deckId
   Loads from browser or cloud based on the storage backend preference.
   ───────────────────────────────────────────────────────────────────────── */

export default function Results() {
  const { deckId } = useParams<{ deckId: string }>()
  const navigate   = useNavigate()

  const backend = getStorageBackend()
  const [sessionsList, setSessionsList] = useState<DeckResults[] | null | undefined>(undefined)
  const [selectedId, setSelectedId]     = useState<string | null>(null)
  const [deck,    setDeck]      = useState<Deck | null>(null)
  const [isDownloading, setDownloading]      = useState(false)
  const [isDownloadingXlsx, setDownloadingXlsx] = useState(false)
  const [deleteConfirmId, setDeleteConfirmId]   = useState<string | null>(null)
  const [isDeletingSession, setIsDeletingSession] = useState(false)
  const [selectMode, setSelectMode]     = useState(false)
  const [selectedIds, setSelectedIds]   = useState<Set<string>>(new Set())
  const [showBulkConfirm, setShowBulkConfirm] = useState(false)
  // Which part of the session is showing (live questions, a test, a survey)
  const [partKey, setPartKey] = useState<string | null>(null)
  // One session at a time, or everyone listed under their group
  const [view, setView] = useState<'session' | 'people'>('session')
  // Naming the shown session ("Sydney team")
  const [nameDraft, setNameDraft] = useState<string | null>(null)
  const [savingName, setSavingName] = useState(false)
  // The latest list, for saves that finish after a rename
  const listRef = useRef(sessionsList)
  listRef.current = sessionsList

  /* Wait for auth before loading cloud data — Firebase restores auth
     asynchronously on page load. */
  useEffect(() => {
    if (!deckId) { setSessionsList(null); return }
    let cancelled = false
    async function load(activeBackend: StorageBackend) {
      try {
        const [list, decks] = await Promise.all([
          listResults(activeBackend, deckId!),
          activeBackend === 'browser' ? browserListDecks() : cloudListDecks(),
        ])
        if (cancelled) return
        const thisDeck = decks.find(d => d.id === deckId) ?? null
        // Shows left without ending (back swipe, closed tab, flat battery):
        // their answers are still in the live session, so save them first
        const recovered = thisDeck
          ? await recoverUnsavedShows(activeBackend, thisDeck, list).catch(e => { console.warn('Could not look for unsaved shows:', e); return 0 })
          : 0
        if (cancelled) return
        setSessionsList(recovered ? await listResults(activeBackend, deckId!) : list)
        setDeck(thisDeck)
        if (cancelled) return
        // Groups sent questions before the show: their answers so far, and any
        // that came in after the show through a link left open
        if (activeBackend === 'cloud') {
          const pw = await loadDeckPrework(deckId!).catch(() => null)
          if (!pw?.groups.length || cancelled) return
          const saved = await Promise.all(pw.groups.map(g => savePreworkResults('cloud', deckId!, g.code).catch(() => null)))
          if (saved.some(Boolean) && !cancelled) setSessionsList(await listResults(activeBackend, deckId!))
        }
      } catch (e) {
        console.error('Failed to load results:', e)
        if (!cancelled) setSessionsList(null)
      }
    }

    if (backend === 'cloud') {
      if (auth.currentUser) {
        load('cloud')
      } else {
        const unsub = onAuthStateChanged(auth, u => {
          if (u) { unsub(); load('cloud') }
        })
        const timer = setTimeout(() => { unsub(); if (!cancelled) load('cloud') }, 4000)
        return () => { cancelled = true; unsub(); clearTimeout(timer) }
      }
    } else {
      load(backend ?? 'browser')
    }
    return () => { cancelled = true }
  }, [deckId, backend])

  /* Surveys keep taking answers after the show (through the survey link), so
     the selected session's surveys are refreshed from the live session, and
     the saved copy updated when there are new answers. */
  const shownId = sessionsList ? (sessionsList.find(x => x.id === selectedId) ?? sessionsList[0])?.id : undefined
  useEffect(() => {
    const r = sessionsList?.find(x => x.id === shownId)
    const surveys = (r?.tests ?? []).filter(t => t.kind === 'survey')
    if (!r || !surveys.length || !deckId) return
    let cancelled = false
    Promise.all(surveys.map(t => fetchSurveySheets(r.sessionCode, t.blockId).then(surveyParticipants).catch(() => null)))
      .then(fresh => {
        if (cancelled) return
        let changed = false
        const tests = (r.tests ?? []).map(t => {
          const k = surveys.indexOf(t)
          const live = k >= 0 ? fresh[k] : null
          if (!live) return t
          const same = live.length === t.participants.length && live.every((p, i) => p.id === t.participants[i]?.id)
          if (same) return t
          changed = true
          return { ...t, participants: live }
        })
        if (!changed) return
        const updated = { ...(listRef.current?.find(x => x.id === r.id) ?? r), tests }
        setSessionsList(list => list?.map(x => (x.id === r.id ? updated : x)))
        saveResults(backend ?? 'browser', deckId, updated).catch(e => console.warn('Could not update the saved survey answers:', e))
      })
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownId, deckId, sessionsList?.length])

  /* ── Loading state ───────────────────────────────────────────────── */
  if (sessionsList === undefined) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center bg-white">
        <AlayaMark className="mb-8" />
        <div className="flex items-center gap-1.5">
          {[0, 1, 2].map(i => (
            <motion.span
              key={i}
              className="inline-block size-1.5 rounded-full bg-hot-pink"
              animate={{ opacity: [0.3, 1, 0.3], y: [0, -3, 0] }}
              transition={{ duration: 0.8, repeat: Infinity, delay: i * 0.15 }}
            />
          ))}
        </div>
      </main>
    )
  }

  // Selected session, falling back to the most recent one.
  const results = sessionsList?.find(s => s.id === selectedId) ?? sessionsList?.[0] ?? null

  /* ── Empty state ─────────────────────────────────────────────────── */
  if (!sessionsList || sessionsList.length === 0 || !results || (results.questions.length === 0 && !results.tests?.length)) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center bg-white px-6 text-center">
        <AlayaMark className="mb-8" />
        <div className="mb-6 flex size-16 items-center justify-center rounded-2xl bg-midnight-sky-50">
          <BarChart2 className="size-7 text-midnight-sky-300" />
        </div>
        <h2 className="text-2xl font-semibold text-midnight-sky-900">No results yet</h2>
        <p className="mt-2 max-w-md text-sm font-light text-midnight-sky-500">
          {deck
            ? `"${deck.title}" hasn't been presented yet. Start a live session to collect responses, then come back here.`
            : 'This deck has no saved poll results. Run a session first to see audience responses here.'}
        </p>
        <button
          onClick={() => navigate(-1)}
          className="mt-8 rounded-xl border border-hot-pink/35 bg-hot-pink/8 px-5 py-2.5 text-sm font-medium text-hot-pink transition hover:border-hot-pink/60 hover:bg-hot-pink/15"
        >
          Go back
        </button>
      </main>
    )
  }

  /* ── Real results ────────────────────────────────────────────────── */
  const deckTitle    = deck?.title ?? 'Untitled session'
  const testsOnly    = (results.tests ?? []).filter(t => t.kind !== 'survey')
  const surveysOnly  = (results.tests ?? []).filter(t => t.kind === 'survey')
  const parts        = sessionParts(results, deck)
  const activePart   = parts.find(p => p.key === partKey) ?? parts[0]
  // Self-paced test answers count as responses too
  const testAnswers = (results.tests ?? []).reduce((n, t) =>
    n + t.participants.reduce((m, p) => m + t.questions.filter(q => hasAnswer({ ...q, pick: 1 }, p.answers[q.id])).length, 0), 0)
  const totalResponses = results.questions.reduce((s, q) => s + q.responseCount, 0) + testAnswers
  // Overall participation: average per-question participation, but only across
  // questions that were actually shown (responseCount > 0), against the number
  // of unique people who answered (falling back to peak audience if individual
  // responses were trimmed).
  const presentedQuestions = results.questions.filter(q => q.responseCount > 0)
  const uniqueRespondents = new Set<string>()
  presentedQuestions.forEach(q => q.responses.forEach(resp => uniqueRespondents.add(respondentKey(resp))))
  testsOnly.forEach(t => t.participants.forEach(p => uniqueRespondents.add(p.id)))
  // Survey answers carry a separate id (anonymous ones can't be matched to a
  // person), so they don't add people: the count is whichever is bigger.
  const people = Math.max(uniqueRespondents.size, ...surveysOnly.map(t => t.participants.length))
  const respondentCount = people > 0 ? people : results.audienceCount
  // Each test question counts like a question: answered ÷ people taking part
  const testShares = (results.tests ?? []).flatMap(t => t.questions.map(q =>
    t.participants.filter(p => hasAnswer({ ...q, pick: 1 }, p.answers[q.id])).length))
  const shares = [...presentedQuestions.map(q => q.responseCount), ...testShares.filter(x => x > 0)]
  const avgParticipation = shares.length > 0
    ? Math.round(shares.reduce((s, n) => s + Math.min(100, (n / Math.max(1, respondentCount)) * 100), 0) / shares.length)
    : 0

  async function handleDownload() {
    if (!results || !deck) return
    setDownloading(true)
    try {
      // Lazy-load jsPDF only when needed — keeps initial bundle small
      const [{ jsPDF }, autoTableMod] = await Promise.all([
        import('jspdf'),
        import('jspdf-autotable'),
      ])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const autoTable: any = (autoTableMod as any).default ?? (autoTableMod as any).autoTable ?? autoTableMod
      const doc = new jsPDF({ unit: 'pt', format: 'a4' })
      buildResultsPdf(doc, autoTable, deck.title, results, totalResponses, avgParticipation, !!deck.isQuiz, parts.map(pt => pt.key))
      const safeTitle = deck.title.replace(/[^a-z0-9\-_ ]/gi, '').trim() || 'results'
      const date = new Date(results.conductedAt).toISOString().slice(0, 10)
      doc.save(`${safeTitle} - ${date}${nameForFile(results)} results.pdf`)
    } catch (e) {
      console.error('PDF generation failed:', e)
      alert('Could not make the PDF. Refresh the page and try again.')
    } finally {
      setDownloading(false)
    }
  }

  async function handleDownloadExcel() {
    if (!results || !deck) return
    setDownloadingXlsx(true)
    try {
      // Lazy-load xlsx only when needed — keeps initial bundle small
      const XLSX = await import('xlsx')

      // ── Scorecard tab: one row per person, one column per question ────
      // One row per person (per phone), so two people who typed the same name
      // get separate rows — labelled "Ram", "Ram (2)" so they're told apart.
      const personLabels = respondentLabels(results.questions)
      const respondentKeys = Array.from(personLabels.keys())
        .sort((a, b) => personLabels.get(a)!.localeCompare(personLabels.get(b)!))

      const scorecardRows = respondentKeys.map(key => {
        const row: Record<string, string | number> = { Name: personLabels.get(key)! }
        results.questions.forEach((q, i) => {
          const label = qHeader(i, q.question || '(Untitled question)')
          const resps = q.responses.filter(r => respondentKey(r) === key)
          if (resps.length === 0) { row[label] = ''; return }
          // A respondent can submit multiple values to word cloud / open-ended
          // questions — list every one (joined) instead of only the first.
          row[label] = resps.map(resp => {
            let cell = formatResponseAsText(resp, q)
            const correct = isResponseCorrect(resp, q)
            if (correct !== null) cell += correct ? '  ✓' : '  ✗'
            return cell
          }).join('; ')
        })
        return row
      })

      // ── Question summary tab ───────────────────────────────────────────
      const summaryRows: Record<string, string | number>[] = results.questions.map((q, i) => {
        const hasCorrectAnswer = q.type === 'mcq' && (q.correctAnswers?.length ?? 0) > 0
        const correctCount = hasCorrectAnswer
          ? q.responses.filter(r => isResponseCorrect(r, q) === true).length
          : 0
        const correctAnswerText = hasCorrectAnswer
          ? (q.correctAnswers ?? []).slice().sort((a, b) => a - b)
              .map(idx => `${optionLabel(idx, q.options.length)} — ${(q.options[idx] || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()}`)
              .join('; ')
          : ''
        const kind = liveKind(q, !!deck.isQuiz)
        return {
          'Q#':                 `Q${i + 1}`,
          'Question':           q.question || '(Untitled question)',
          'Question type':      TYPE_LABELS[q.type] ?? q.type,
          'Scored?':            kind === 'live' ? 'Yes — live quiz' : 'No — poll',
          'People who answered': q.responseCount,
          'Correct answer':     correctAnswerText,
          'Got it right':       hasCorrectAnswer ? `${correctCount} of ${q.responseCount} (${Math.round((correctCount / Math.max(1, q.responseCount)) * 100)}%)` : '',
          'Ranking (everyone combined)': q.type === 'ranking' ? overallRankingText(q) : '',
        }
      })

      // ── Leaderboard tab (quiz mode only) ───────────────────────────────
      // Scoreable questions = MCQ slides with a correct answer marked. Only
      // these contribute points; word cloud / open-ended / rating don't.
      const scoreableQuestions = results.questions.filter(
        q => q.type === 'mcq' && (q.correctAnswers?.length ?? 0) > 0,
      )
      // Tally points per respondent across all scoreable questions.
      const tally: Record<string, { correct: number; correctPts: number; speedPts: number }> = {}
      scoreableQuestions.forEach(q => {
        q.responses.forEach(r => {
          const key = respondentKey(r)
          if (!tally[key]) tally[key] = { correct: 0, correctPts: 0, speedPts: 0 }
          const t = tally[key]
          const correct = isResponseCorrect(r, q) === true
          if (correct) t.correct += 1
          // Prefer stored quiz points — these match the live leaderboard exactly.
          if (r.quizPoints) {
            t.correctPts += r.quizPoints.answer
            t.speedPts   += r.quizPoints.speed
          } else if (correct) {
            // Legacy session (no points captured): 100 per correct is still
            // recoverable; the speed bonus is gone, so it stays 0.
            t.correctPts += 100
          }
        })
      })
      const totalScoreable = scoreableQuestions.length
      const leaderboard = Object.entries(tally)
        .map(([key, t]) => ({ name: personLabels.get(key) ?? key, ...t, total: t.correctPts + t.speedPts }))
        // Highest total first; ties broken alphabetically for a stable order.
        .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))

      // One part per thing in the show (live questions, each test, each survey),
      // in the order of the show — the same order as the tabs on the page
      const books: Record<string, BookPart> = {}
      if (results.questions.length) {
        const tabs: BookPart['tabs'] = [
          { name: 'Live – Answers', rows: scorecardRows,
            intro: 'Live questions (shown one at a time on the big screen): one row per person, one column per question. ✓ = right, ✗ = wrong (quiz questions only).',
            about: 'Everyone’s answer to every live question: one row per person, one column per question.' },
          { name: 'Live – Questions', rows: summaryRows,
            intro: 'Live questions: one row per question — how many answered and, for quiz questions, the correct answer and how many got it right.',
            about: 'One row per live question: how many answered, the correct answer and how many got it right.' },
        ]
        // Leaderboard only for a quiz with at least one scored question
        if (deck.isQuiz && leaderboard.length > 0 && totalScoreable > 0) {
          tabs.push({ name: 'Live quiz – Leaderboard',
            intro: 'Live quiz points per person: 100 for each right answer, plus up to 100 more for answering fast. Highest total first.',
            about: 'Live quiz points per person, highest first.',
            rows: leaderboard.map(row => ({
              // Standard competition ranking: tied totals share a place (1, 2, 2, 4)
              'Place':           1 + leaderboard.filter(o => o.total > row.total).length,
              'Name':            row.name,
              'Right answers':   `${row.correct} of ${totalScoreable}`,
              'Points for right answers': row.correctPts,
              'Points for speed': row.speedPts,
              'Total points':    row.total,
            })) })
        }
        books.live = { heading: 'LIVE QUESTIONS — shown one at a time on the big screen', tabs }
      }
      testsOnly.forEach((t, i) => { books[`t:${t.blockId}`] = testBookPart(t, testsOnly.length > 1 ? i + 1 : undefined) })
      surveysOnly.forEach((t, i) => { books[`s:${t.blockId}`] = surveyBookPart(t, surveysOnly.length > 1 ? i + 1 : undefined) })

      const date = new Date(results.conductedAt)
      writeResultsBook(XLSX, `${deck.title.trim() || 'Results'} - ${date.toISOString().slice(0, 10)}${nameForFile(results)} results.xlsx`, {
        title: `Alaya Pulse results — ${deck.title.trim() || 'Untitled session'}`,
        sub: `${results.label?.trim() ? `${results.label.trim()} · ` : ''}Session ${results.sessionCode} · ${formatTimestamp(results.conductedAt)} · ${results.audienceCount} ${results.audienceCount === 1 ? 'person' : 'people'} at the peak`,
      }, parts.map(pt => books[pt.key]).filter(Boolean))
    } catch (e) {
      console.error('Excel generation failed:', e)
      alert('Could not make the Excel file. Refresh the page and try again.')
    } finally {
      setDownloadingXlsx(false)
    }
  }

  async function handleDeleteSessions(ids: string[]) {
    if (ids.length === 0 || !sessionsList) return
    setIsDeletingSession(true)
    try {
      await Promise.all(ids.map(id => deleteResults(backend ?? 'browser', deckId!, id)))
      const idSet = new Set(ids)
      const remaining = sessionsList.filter(s => !idSet.has(s.id))
      setSessionsList(remaining)
      if (selectedId && idSet.has(selectedId)) setSelectedId(remaining[0]?.id ?? null)
      setDeleteConfirmId(null)
      setShowBulkConfirm(false)
      setSelectedIds(new Set())
      setSelectMode(false)
    } catch (e) {
      console.error('Failed to delete session results:', e)
      alert(ids.length === 1 ? 'Could not delete this session. Try again.' : 'Could not delete the selected sessions. Try again.')
    } finally {
      setIsDeletingSession(false)
    }
  }

  async function saveSessionName() {
    if (!results || !deckId || nameDraft === null) return
    const label = nameDraft.replace(/\s+/g, ' ').trim().slice(0, 60)
    if (label === (results.label ?? '')) { setNameDraft(null); return }
    setSavingName(true)
    try {
      await renameResults(backend ?? 'browser', deckId, results.id, label)
      setSessionsList(list => list?.map(x => (x.id === results.id ? { ...x, label } : x)))
      // Ending this show again after a Resume offers the same name
      setSessionLabel(results.sessionCode, label).catch(() => { /* only the saved copy matters */ })
      setNameDraft(null)
    } catch (e) {
      console.error('Could not rename the session:', e)
      alert('Could not save the name. Try again.')
    } finally {
      setSavingName(false)
    }
  }

  const sessionName = results.label?.trim()

  return (
    <main className="min-h-screen bg-midnight-sky-50/40">
      {/* Top bar — dark navy brand header */}
      <header className="sticky top-0 z-20 border-b border-white/10 bg-midnight-sky-900/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center gap-3 px-6 py-3">
          <button
            onClick={() => navigate(-1)}
            className="rounded-lg bg-fresh-green px-3 py-1.5 text-sm font-medium text-white transition hover:bg-fresh-green/85"
          >
            Back
          </button>
          <div className="h-5 w-px bg-white/15" />
          <AlayaMark className="text-white" />
          <div className="flex-1" />
          {/* These export the session showing; People by group has its own Excel */}
          {view === 'session' && <>
          <button
            onClick={handleDownloadExcel}
            disabled={isDownloadingXlsx}
            className="flex items-center gap-1.5 rounded-xl bg-fresh-green px-4 py-2 text-sm font-semibold text-white transition hover:bg-fresh-green/85 disabled:opacity-70"
          >
            <Table2 className="size-3.5" />
            {isDownloadingXlsx ? 'Exporting…' : 'Download Excel'}
          </button>
          <button
            onClick={handleDownload}
            disabled={isDownloading}
            className="flex items-center gap-1.5 rounded-xl bg-hot-pink px-4 py-2 text-sm font-semibold text-white shadow-[0_0_20px_-4px] shadow-hot-pink/40 transition hover:shadow-[0_0_28px_-2px] hover:shadow-hot-pink/60 disabled:opacity-70"
          >
            <Download className="size-3.5" />
            {isDownloading ? 'Generating…' : 'Download PDF'}
          </button>
          </>}
        </div>
      </header>

      {/* Headline section */}
      <section className="mx-auto max-w-6xl px-6 pb-8 pt-10">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.45, ease: [0.16, 1, 0.3, 1] }}
        >
          <div className="mb-2 flex items-center gap-2 text-xs font-medium uppercase tracking-wider text-hot-pink">
            <span className="flex size-2 animate-pulse rounded-full bg-hot-pink" />
            Live poll results
          </div>
          <h1 className="text-4xl font-bold tracking-tight text-midnight-sky-900 sm:text-5xl">
            {deckTitle}
          </h1>

          {/* By session (as before) or People by group */}
          <div className="mt-4 inline-flex rounded-xl border border-midnight-sky-100 bg-white p-1 shadow-sm" role="tablist" aria-label="How to look at the results">
            {([['session', 'By session', <CalendarDays key="i" className="size-3.5" />], ['people', 'People by group', <Users key="i" className="size-3.5" />]] as const).map(([v, label, icon]) => (
              <button key={v} role="tab" aria-selected={view === v} onClick={() => setView(v)}
                className={cn('flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-sm transition',
                  view === v ? 'bg-midnight-sky-900 font-semibold text-white' : 'font-medium text-midnight-sky-600 hover:text-midnight-sky-900')}>
                {icon}{label}
              </button>
            ))}
          </div>

          {view === 'session' && (<>

          {/* Who this session was with — tells sessions of the same deck apart */}
          <div className="mt-3 flex min-h-9 flex-wrap items-center gap-2">
            {nameDraft !== null ? (
              <form
                className="flex flex-wrap items-center gap-2"
                onSubmit={e => { e.preventDefault(); saveSessionName() }}
              >
                <Tag className="size-4 text-hot-pink" />
                <input
                  autoFocus
                  value={nameDraft}
                  maxLength={60}
                  onChange={e => setNameDraft(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Escape') setNameDraft(null) }}
                  placeholder="Who was this session with? e.g. Sydney team"
                  aria-label="Session name"
                  className="w-72 max-w-full rounded-lg border border-midnight-sky-200 bg-white px-3 py-1.5 text-sm text-midnight-sky-900 placeholder:text-midnight-sky-300 focus:border-hot-pink focus:outline-none"
                />
                <button type="submit" disabled={savingName}
                  className="rounded-lg bg-hot-pink px-3 py-1.5 text-sm font-medium text-white transition hover:bg-hot-pink/90 disabled:opacity-70">
                  {savingName ? 'Saving…' : 'Save'}
                </button>
                <button type="button" onClick={() => setNameDraft(null)}
                  className="rounded-lg px-2 py-1.5 text-sm text-midnight-sky-500 transition hover:text-midnight-sky-800">
                  Cancel
                </button>
              </form>
            ) : sessionName ? (
              <>
                <span className="flex items-center gap-1.5 rounded-full bg-hot-pink/10 px-3 py-1 text-sm font-semibold text-hot-pink">
                  <Tag className="size-3.5" />
                  {sessionName}
                </span>
                <button onClick={() => setNameDraft(sessionName)}
                  className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-midnight-sky-500 transition hover:bg-midnight-sky-100 hover:text-midnight-sky-800">
                  <Pencil className="size-3" /> Rename
                </button>
              </>
            ) : (
              <button onClick={() => setNameDraft('')}
                className="flex items-center gap-1.5 rounded-full border border-dashed border-midnight-sky-300 px-3 py-1 text-sm font-medium text-midnight-sky-600 transition hover:border-hot-pink hover:text-hot-pink">
                <Tag className="size-3.5" />
                Name this session
                <span className="font-light text-midnight-sky-400">— e.g. which team it was with</span>
              </button>
            )}
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-midnight-sky-700">
            <span className="flex items-center gap-1.5">
              <Clock className="size-3.5" />
              {formatTimestamp(results.conductedAt)}
            </span>
            <span className="flex items-center gap-1.5">
              <CloudIcon className="size-3.5" />
              Session <span className="font-mono font-semibold text-midnight-sky-700">{results.sessionCode}</span>
            </span>
          </div>

          {/* Session history — switch between past sessions for this deck */}
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <span className="flex items-center gap-1 text-xs font-semibold uppercase tracking-wider text-midnight-sky-600">
              <History className="size-3.5" />
              {sessionsList.length > 1 ? 'Sessions' : 'Session'}
            </span>
            {sessionsList.map(s => {
              const isActive  = s.id === results.id
              const isChecked = selectedIds.has(s.id)
              const highlighted = selectMode ? isChecked : isActive
              return (
                <div key={s.id} className="group relative">
                  <button
                    onClick={() => {
                      if (selectMode) {
                        setSelectedIds(prev => {
                          const next = new Set(prev)
                          next.has(s.id) ? next.delete(s.id) : next.add(s.id)
                          return next
                        })
                      } else {
                        setSelectedId(s.id)
                        setNameDraft(null)
                      }
                    }}
                    title={`${s.label?.trim() ? `${s.label.trim()} · ` : ''}${formatTimestamp(s.conductedAt)} · session ${s.sessionCode}`}
                    className={cn(
                      'flex items-center gap-1.5 rounded-full border py-1.5 text-xs font-medium transition',
                      selectMode ? 'pl-2.5 pr-3' : 'pl-3 pr-7',
                      highlighted
                        ? 'border-hot-pink bg-hot-pink/10 text-hot-pink'
                        : 'border-midnight-sky-200 bg-white text-midnight-sky-500 hover:border-midnight-sky-300 hover:text-midnight-sky-700',
                    )}
                  >
                    {selectMode && (
                      <span className={cn(
                        'flex size-3.5 shrink-0 items-center justify-center rounded-full border',
                        isChecked ? 'border-hot-pink bg-hot-pink text-white' : 'border-midnight-sky-300 bg-white',
                      )}>
                        {isChecked && <Check className="size-2.5" />}
                      </span>
                    )}
                    {s.label?.trim() ? (
                      <>
                        <span className="max-w-[12rem] truncate">{s.label.trim()}</span>
                        <span className={highlighted ? 'text-hot-pink/70' : 'text-midnight-sky-400'}>· {formatShortDate(s.conductedAt)}</span>
                      </>
                    ) : formatChipDate(s.conductedAt)}
                    {s.preworkOnly && <span className={highlighted ? 'text-hot-pink/70' : 'text-midnight-sky-400'}>· pre-work only so far</span>}
                  </button>
                  {!selectMode && (
                    <button
                      onClick={() => setDeleteConfirmId(s.id)}
                      title="Delete this session's results"
                      className="absolute right-1.5 top-1/2 flex size-4 -translate-y-1/2 items-center justify-center rounded-full text-midnight-sky-300 opacity-0 transition hover:text-red-500 group-hover:opacity-100"
                    >
                      <Trash2 className="size-3" />
                    </button>
                  )}
                </div>
              )
            })}
            {sessionsList.length > 1 && (
              selectMode ? (
                <div className="flex items-center gap-2">
                  {selectedIds.size > 0 && (
                    <button
                      onClick={() => setShowBulkConfirm(true)}
                      className="flex items-center gap-1.5 rounded-full bg-red-500 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-red-600"
                    >
                      <Trash2 className="size-3" />
                      Delete {selectedIds.size}
                    </button>
                  )}
                  <button
                    onClick={() => { setSelectMode(false); setSelectedIds(new Set()) }}
                    className="rounded-full border border-midnight-sky-200 px-3 py-1.5 text-xs font-medium text-midnight-sky-500 transition hover:bg-midnight-sky-50"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  onClick={() => setSelectMode(true)}
                  className="rounded-full border border-midnight-sky-200 px-3 py-1.5 text-xs font-medium text-midnight-sky-500 transition hover:border-midnight-sky-300 hover:text-midnight-sky-700"
                >
                  Select
                </button>
              )
            )}
          </div>
          </>)}
        </motion.div>

        {/* Stat cards */}
        {view === 'session' && <>
        <div className="mt-8 grid grid-cols-1 gap-4 sm:grid-cols-3">
          <StatCard
            icon={<Users className="size-4" />}
            label="Peak audience"
            value={String(results.audienceCount)}
            tint="sky"
          />
          <StatCard
            icon={<BarChart2 className="size-4" />}
            label="Total responses"
            value={String(totalResponses)}
            tint="green"
          />
          <StatCard
            icon={<TrendingUp className="size-4" />}
            label="Avg participation"
            value={`${avgParticipation}%`}
            tint="pink"
            sub="responses ÷ audience"
          />
        </div>

        {/* Trim warning */}
        {results.trimmed && results.trimNote && (
          <motion.div
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            className="mt-6 flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm"
          >
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-amber-600" />
            <div>
              <p className="font-semibold text-amber-900">Some data was trimmed</p>
              <p className="mt-0.5 text-xs leading-snug text-amber-800">{results.trimNote}</p>
            </div>
          </motion.div>
        )}
        </>}
      </section>

      {/* Everyone, under the group they were in */}
      {view === 'people' && <PeopleByGroup sessions={sessionsList} deckTitle={deckTitle} />}

      {/* The session's parts — tabs when there's more than one */}
      {view === 'session' && parts.length > 1 && (
        <nav className="mx-auto max-w-6xl px-6 pb-5" aria-label="Parts of this session">
          <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-midnight-sky-500">In this session — in the order you showed them</p>
          <div className="flex flex-wrap gap-2">
            {parts.map(pt => {
              const on = pt.key === activePart?.key
              return (
                <button
                  key={pt.key}
                  onClick={() => setPartKey(pt.key)}
                  aria-pressed={on}
                  className={cn('flex items-center gap-2.5 rounded-2xl border-2 bg-white px-4 py-2.5 text-left transition',
                    on ? PART_STYLE[pt.kind].on : 'border-midnight-sky-100 text-midnight-sky-600 hover:border-midnight-sky-300')}
                >
                  {PART_STYLE[pt.kind].icon}
                  <span>
                    <span className="block max-w-[16rem] truncate text-sm font-semibold">{pt.label}</span>
                    <span className="block text-xs text-midnight-sky-500">{pt.sub}</span>
                  </span>
                </button>
              )
            })}
          </div>
        </nav>
      )}

      {/* Self-paced test */}
      {view === 'session' && activePart?.kind === 'test' && activePart.test && (
        <section className="mx-auto max-w-6xl space-y-4 px-6 pb-20">
          <TestResultSection key={activePart.key} test={activePart.test} index={testsOnly.indexOf(activePart.test)}
            title={`${deckTitle}${testsOnly.length > 1 ? ` test ${testsOnly.indexOf(activePart.test) + 1}` : ''}`} />
        </section>
      )}

      {/* Survey */}
      {view === 'session' && activePart?.kind === 'survey' && activePart.test && (
        <section className="mx-auto max-w-6xl space-y-4 px-6 pb-20">
          <SurveyResultSection key={activePart.key} survey={activePart.test} deckTitle={deckTitle} sessionCode={results.sessionCode} conductedAt={results.conductedAt} sessionName={sessionName} />
        </section>
      )}

      {/* Live questions */}
      {view === 'session' && activePart?.kind === 'live' && (
      <section className="mx-auto max-w-6xl px-6 pb-20">
        <div className="space-y-4">
          {results.questions.map((q, idx) => (
            <QuestionResult
              key={q.slideId}
              index={idx}
              question={q}
              audienceCount={results.audienceCount}
              kind={liveKind(q, !!deck?.isQuiz)}
            />
          ))}
        </div>
      </section>
      )}

      {/* Delete session confirmation (single or bulk) */}
      <AnimatePresence>
        {(deleteConfirmId || showBulkConfirm) && (() => {
          const ids = deleteConfirmId ? [deleteConfirmId] : Array.from(selectedIds)
          if (ids.length === 0) return null
          const single = ids.length === 1 ? sessionsList.find(s => s.id === ids[0]) : null
          const closeModal = () => { setDeleteConfirmId(null); setShowBulkConfirm(false) }
          return (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-50 flex items-center justify-center bg-midnight-sky-900/50 px-4 backdrop-blur-sm"
              onClick={closeModal}
            >
              <motion.div
                initial={{ opacity: 0, scale: 0.95, y: 12 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.95, y: 12 }}
                transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
                onClick={e => e.stopPropagation()}
                className="w-full max-w-sm rounded-2xl border border-midnight-sky-100 bg-white p-6 text-center shadow-2xl"
              >
                <div className="mx-auto mb-4 flex size-12 items-center justify-center rounded-full bg-red-50">
                  <Trash2 className="size-5 text-red-500" />
                </div>
                <h3 className="text-lg font-semibold text-midnight-sky-900">
                  {ids.length === 1 ? 'Delete this session?' : `Delete ${ids.length} sessions?`}
                </h3>
                <p className="mt-2 text-sm font-light text-midnight-sky-500">
                  {single && <>{single.label?.trim() ? <><strong className="font-semibold text-midnight-sky-800">{single.label.trim()}</strong><br /></> : null}{formatTimestamp(single.conductedAt)}<br /></>}
                  This can't be undone.
                </p>
                <div className="mt-6 flex gap-3">
                  <button
                    onClick={closeModal}
                    className="flex-1 rounded-xl border border-midnight-sky-200 py-2.5 text-sm font-medium text-midnight-sky-700 transition hover:bg-midnight-sky-50"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => handleDeleteSessions(ids)}
                    disabled={isDeletingSession}
                    className="flex-1 rounded-xl bg-red-500 py-2.5 text-sm font-medium text-white transition hover:bg-red-600 disabled:opacity-70"
                  >
                    {isDeletingSession ? 'Deleting…' : 'Delete'}
                  </button>
                </div>
              </motion.div>
            </motion.div>
          )
        })()}
      </AnimatePresence>
    </main>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Stat card — small KPI tile
   ───────────────────────────────────────────────────────────────────────── */

function StatCard({
  icon, label, value, sub, tint,
}: {
  icon: React.ReactNode
  label: string
  value: string
  sub?: string
  tint: 'pink' | 'sky' | 'green'
}) {
  const tintBg = {
    pink:  'bg-hot-pink/10 text-hot-pink',
    sky:   'bg-sky-blue/10 text-sky-blue',
    green: 'bg-fresh-green/10 text-fresh-green',
  }[tint]

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
      className="rounded-2xl border border-midnight-sky-100 bg-white p-5 shadow-[0_2px_12px_-4px_rgba(0,0,121,0.06)]"
    >
      <div className="flex items-center gap-2">
        <span className={cn('flex size-7 items-center justify-center rounded-lg', tintBg)}>
          {icon}
        </span>
        <span className="text-xs font-medium uppercase tracking-wider text-midnight-sky-500">{label}</span>
      </div>
      <p className="mt-3 text-3xl font-bold tabular-nums text-midnight-sky-900">{value}</p>
      {sub && <p className="mt-1 text-[11px] font-light text-midnight-sky-500">{sub}</p>}
    </motion.div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Per-question result block
   ───────────────────────────────────────────────────────────────────────── */

const TYPE_LABELS: Record<string, string> = {
  mcq:       'Multiple Choice',
  wordcloud: 'Word Cloud',
  openended: 'Open-ended',
  rating:    'Rating',
  ranking:   'Ranking',
}
const TYPE_COLORS: Record<string, { bg: string; text: string }> = {
  mcq:       { bg: 'bg-sky-blue/10',    text: 'text-sky-blue'    },
  wordcloud: { bg: 'bg-fresh-green/10', text: 'text-fresh-green' },
  openended: { bg: 'bg-golden-sun/10',  text: 'text-golden-sun'  },
  rating:    { bg: 'bg-hot-pink/10',    text: 'text-hot-pink'    },
  ranking:   { bg: 'bg-sky-blue/10',    text: 'text-sky-blue'    },
}

function QuestionResult({ index, question, audienceCount, kind }: {
  index: number
  question: ResultQuestion
  audienceCount: number
  kind: QuestionKind
}) {
  const [expanded, setExpanded] = useState(false)
  const meta = TYPE_COLORS[question.type] ?? TYPE_COLORS.mcq
  const participation = audienceCount > 0
    ? Math.min(100, Math.round((question.responseCount / audienceCount) * 100))
    : 0
  // For visualization we only need responses
  const responses = question.responses

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4, delay: index * 0.05, ease: [0.16, 1, 0.3, 1] }}
      className="overflow-hidden rounded-2xl border border-midnight-sky-100 bg-white shadow-[0_2px_12px_-4px_rgba(0,0,121,0.06)]"
    >
      {/* Question header */}
      <div className="border-b border-midnight-sky-100 px-6 py-5">
        <div className="mb-2 flex items-center gap-2">
          <span className="rounded-full bg-midnight-sky-900 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-white">
            Q{index + 1}
          </span>
          <span className={cn('rounded-full px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider', meta.bg, meta.text)}>
            {TYPE_LABELS[question.type] ?? question.type}
          </span>
          <KindTag kind={kind} />
        </div>
        <h3 className="text-xl font-semibold text-midnight-sky-900">{question.question || '(Untitled question)'}</h3>
        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-midnight-sky-500">
          <span className="flex items-center gap-1.5">
            <BarChart2 className="size-3" />
            <span className="font-semibold text-midnight-sky-700">{question.responseCount}</span>
            <span>responses</span>
          </span>
          <span className="flex items-center gap-1.5">
            <TrendingUp className="size-3" />
            <span className="font-semibold text-midnight-sky-700">{participation}%</span>
            <span>participation</span>
          </span>
          {question.type === 'mcq' && (question.correctAnswers?.length ?? 0) > 0 && (
            <span className="flex items-center gap-1.5">
              <CheckCircle2 className="size-3 text-fresh-green" />
              <span className="font-semibold text-fresh-green">
                {Math.round(
                  (question.responses.filter(r => isResponseCorrect(r, question) === true).length
                    / Math.max(1, question.responseCount)) * 100
                )}%
              </span>
              <span>answered correctly</span>
            </span>
          )}
        </div>
      </div>

      {/* Visualization */}
      <div className="px-6 py-5">
        {question.type === 'mcq'       && <MCQVisual q={question} />}
        {question.type === 'wordcloud' && <WordCloudVisual q={question} />}
        {question.type === 'openended' && <OpenEndedVisual q={question} />}
        {question.type === 'rating'    && <RatingVisual q={question} />}
        {question.type === 'ranking'   && <RankingVisual q={question} />}
      </div>

      {/* Expandable per-respondent list */}
      {responses.length > 0 && (
        <div className="border-t border-midnight-sky-100">
          <button
            onClick={() => setExpanded(v => !v)}
            className="flex w-full items-center justify-between px-6 py-3 text-sm font-medium text-midnight-sky-600 transition hover:bg-midnight-sky-50"
          >
            <span>
              {expanded ? 'Hide' : 'Show'} {responses.length} {responses.length === 1 ? 'response' : 'responses'}
            </span>
            {expanded ? <ChevronUp className="size-4" /> : <ChevronDown className="size-4" />}
          </button>
          <AnimatePresence initial={false}>
            {expanded && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
                className="overflow-hidden"
              >
                <RespondentList q={question} />
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}
    </motion.div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Visualizations
   ───────────────────────────────────────────────────────────────────────── */

function MCQVisual({ q }: { q: ResultQuestion }) {
  // Tally votes per option — handles multi-select JSON arrays "[0,2]" and legacy "2"
  const votes = Array(q.options.length).fill(0)
  q.responses.forEach(r => {
    let indices: number[]
    try { const p = JSON.parse(r.value); indices = Array.isArray(p) ? p as number[] : [parseInt(r.value, 10)] }
    catch { indices = [parseInt(r.value, 10)] }
    indices.forEach(i => { if (!isNaN(i) && i >= 0 && i < q.options.length) votes[i]++ })
  })
  const total = votes.reduce((s, v) => s + v, 0) || q.responseCount
  const maxV  = Math.max(...votes, 1)
  const correctSet = new Set(q.correctAnswers ?? [])

  return (
    <div className="space-y-3">
      {q.options.map((opt, i) => {
        const v   = votes[i]
        const pct = total > 0 ? Math.round((v / total) * 100) : 0
        const isWinner  = v > 0 && v === maxV
        const isCorrect = correctSet.has(i)
        return (
          <div key={i} className="flex items-center gap-3">
            <span className={cn(
              'flex size-7 shrink-0 items-center justify-center rounded-lg text-xs font-bold',
              isWinner ? 'bg-hot-pink text-white' : 'bg-midnight-sky-100 text-midnight-sky-600',
              isCorrect && 'ring-2 ring-fresh-green ring-offset-1',
            )}>
              {optionLabel(i, q.options.length)}
            </span>
            <span className={cn(
              'flex w-32 shrink-0 items-center gap-1 text-sm font-medium sm:w-48',
              isWinner ? 'text-midnight-sky-900' : 'text-midnight-sky-700',
            )}>
              <span className="truncate">{opt || `Option ${optionLabel(i, q.options.length)}`}</span>
              {isCorrect && <CheckCircle2 className="size-3.5 shrink-0 text-fresh-green" />}
            </span>
            <div className="relative h-7 min-w-0 flex-1 overflow-hidden rounded-lg bg-midnight-sky-100">
              <motion.div
                className={cn('absolute inset-y-0 left-0 rounded-lg', isWinner ? 'bg-hot-pink' : 'bg-midnight-sky-300')}
                initial={{ width: '0%' }}
                animate={{ width: `${pct}%` }}
                transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
              />
            </div>
            <span className={cn('w-12 shrink-0 text-right text-base font-bold tabular-nums', isWinner ? 'text-hot-pink' : 'text-midnight-sky-500')}>
              {pct}%
            </span>
            <span className="w-10 shrink-0 text-right text-xs tabular-nums text-midnight-sky-400">
              ({v})
            </span>
          </div>
        )
      })}
    </div>
  )
}

function WordCloudVisual({ q }: { q: ResultQuestion }) {
  // Frequency tally
  const freq = new Map<string, number>()
  q.responses.forEach(r => {
    const w = r.value.trim().toLowerCase()
    if (w) freq.set(w, (freq.get(w) ?? 0) + 1)
  })
  const sorted = Array.from(freq.entries()).map(([text, count]) => ({ text, count })).sort((a, b) => b.count - a.count)
  if (sorted.length === 0) {
    return <p className="text-sm font-light text-midnight-sky-400">No responses yet.</p>
  }
  const top = sorted[0].text

  function sizeClass(count: number) {
    if (count >= 17) return 'text-4xl font-bold'
    if (count >= 13) return 'text-3xl font-bold'
    if (count >= 10) return 'text-2xl font-semibold'
    if (count >= 7)  return 'text-xl font-semibold'
    if (count >= 5)  return 'text-lg font-medium'
    return                  'text-base font-medium'
  }

  return (
    <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-3 py-4">
      {sorted.map(w => (
        <span
          key={w.text}
          className={cn(
            sizeClass(w.count),
            w.text === top ? 'text-hot-pink' : 'text-midnight-sky-700',
          )}
          title={`${w.count} response${w.count === 1 ? '' : 's'}`}
        >
          {w.text}
        </span>
      ))}
    </div>
  )
}

function OpenEndedVisual({ q }: { q: ResultQuestion }) {
  if (q.responses.length === 0) {
    return <p className="text-sm font-light text-midnight-sky-400">No responses yet.</p>
  }
  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      {q.responses.slice(0, 6).map((r, i) => (
        <div key={i} className="rounded-xl border border-midnight-sky-100 bg-midnight-sky-50/30 p-4">
          <p className="text-sm font-light leading-relaxed text-midnight-sky-700">"{r.value}"</p>
          <p className="mt-2 text-[11px] font-medium text-midnight-sky-400">— {r.name}</p>
        </div>
      ))}
      {q.responses.length > 6 && (
        <p className="col-span-full text-center text-xs font-light text-midnight-sky-400">
          + {q.responses.length - 6} more — expand below to see all
        </p>
      )}
    </div>
  )
}

// Rank badge styles for the Results page (light theme)
// All ranks use the same gold style
function rankOrdinal(rank: number): string {
  const n = rank + 1
  return `${n}${n === 1 ? 'st' : n === 2 ? 'nd' : n === 3 ? 'rd' : 'th'}`
}
const RESULTS_RANK_BADGE_STYLE = { bg: 'bg-golden-sun/15', text: 'text-amber-700', border: 'border-amber-400/40' }

function RankingVisual({ q }: { q: ResultQuestion }) {
  const n      = q.options.length
  const result = aggregateRanking(q.responses.map(r => r.value), n)
  if (result.voters === 0) {
    return <p className="text-sm italic text-midnight-sky-400">No complete rankings were submitted.</p>
  }
  const order       = rankingOrder(result, n)
  const places      = rankingPlaces(result, order)
  const maxPossible = result.voters * n
  return (
    <div className="space-y-3">
      <p className="text-xs text-midnight-sky-500">Everyone’s rankings combined — the item people put highest comes first.</p>
      {order.map((idx, pos) => {
        const place = places[pos]
        const isTop = place === 1
        const tied  = places.filter(x => x === place).length > 1
        const pct   = maxPossible > 0 ? (result.points[idx] / maxPossible) * 100 : 0
        return (
          <div key={idx} className="flex items-center gap-3">
            <span className={cn(
              'flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-bold tabular-nums',
              isTop ? 'bg-hot-pink text-white' : 'bg-midnight-sky-100 text-midnight-sky-600',
            )}>
              {place}
            </span>
            <span className="w-32 min-w-0 shrink-0 sm:w-56">
              <span className={cn('block truncate text-sm font-medium', isTop ? 'text-midnight-sky-900' : 'text-midnight-sky-700')} title={q.options[idx]}>
                {q.options[idx] || `Item ${idx + 1}`}
              </span>
              <span className="block truncate text-[11px] text-midnight-sky-500">
                {tied ? `Tied ${rankOrdinal(place - 1)} · ` : ''}{topChoiceText(result.firsts[idx], result.voters)}
              </span>
            </span>
            <div className="relative h-7 min-w-0 flex-1 overflow-hidden rounded-lg bg-midnight-sky-100">
              <motion.div
                className={cn('absolute inset-y-0 left-0 rounded-lg', isTop ? 'bg-hot-pink' : 'bg-midnight-sky-300')}
                initial={{ width: '0%' }}
                animate={{ width: `${pct}%` }}
                transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
              />
            </div>
            <span className="w-28 shrink-0 text-right leading-tight">
              <span className={cn('block text-sm font-bold tabular-nums', isTop ? 'text-hot-pink' : 'text-midnight-sky-700')}>{result.avgPos[idx].toFixed(1)}</span>
              <span className="block text-[11px] text-midnight-sky-500">average position</span>
            </span>
          </div>
        )
      })}
      <p className="pt-1 text-xs text-midnight-sky-500">
        {result.voters} complete {result.voters === 1 ? 'ranking' : 'rankings'}. {RANKING_HOW_TO_READ}
      </p>
    </div>
  )
}

function RatingVisual({ q }: { q: ResultQuestion }) {
  const ratingMax = q.ratingMax === 10 ? 10 : 5
  const buckets   = ratingMax + 1
  const sums  = Array(q.options.length).fill(0)
  const cnts  = Array(q.options.length).fill(0)
  const dist  = Array.from({ length: q.options.length }, () => Array(buckets).fill(0))
  q.responses.forEach(r => {
    try {
      const arr = JSON.parse(r.value) as number[]
      arr.forEach((v, i) => {
        if (i < q.options.length && typeof v === 'number' && v >= 0 && v <= ratingMax) {
          sums[i] += v
          cnts[i]++
          dist[i][v]++
        }
      })
    } catch { /* skip */ }
  })
  const avgs = sums.map((s, i) => cnts[i] > 0 ? s / cnts[i] : 0)

  // Sort parameters by average score descending
  const order = q.options.map((_, i) => i).sort((a, b) => avgs[b] - avgs[a])

  function bucketColor(bucketIdx: number, total: number): string {
    if (total <= 1) return '#ff0065'
    const t = bucketIdx / (total - 1)
    if (t === 1)   return '#ff0065'
    if (t >= 0.75) return 'rgba(255,0,101,0.55)'
    if (t >= 0.5)  return 'rgba(255,199,9,0.65)'
    if (t >= 0.25) return 'rgba(255,199,9,0.38)'
    return 'rgba(0,0,121,0.22)'
  }

  const lefts  = q.leftLabels  ?? q.options.map(() => q.leftLabel  ?? '')
  const rights = q.rightLabels ?? q.options.map(() => q.rightLabel ?? '')

  return (
    <div className="space-y-3">
      {order.map((i, rank) => {
        const label     = q.options[i]
        const avg       = avgs[i]
        const pct       = (avg / ratingMax) * 100
        const paramDist = dist[i]
        const maxBucket = Math.max(...paramDist, 1)
        const left      = lefts[i]  ?? ''
        const right     = rights[i] ?? ''
        const badge     = { ...RESULTS_RANK_BADGE_STYLE, label: rankOrdinal(rank) }
        return (
          <div key={i} className={cn(
            'rounded-xl border p-4',
            rank === 0 ? 'border-amber-200 bg-amber-50/60' : 'border-midnight-sky-100 bg-midnight-sky-50/40',
          )}>
            <div className="mb-2 flex items-center justify-between gap-3">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {badge && (
                  <span className={cn(
                    'shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide',
                    badge.bg, badge.text, badge.border,
                  )}>
                    {badge.label}
                  </span>
                )}
                <span className="min-w-0 truncate text-sm font-semibold text-midnight-sky-800">{label || `Parameter ${i + 1}`}</span>
              </div>
              <div className="flex items-baseline gap-0.5">
                <span className="text-2xl font-extrabold tabular-nums text-hot-pink">{avg.toFixed(1)}</span>
                <span className="text-base font-semibold text-midnight-sky-500">/{ratingMax}</span>
              </div>
            </div>

            {/* Average progress bar */}
            <div className="relative h-2 overflow-hidden rounded-full bg-midnight-sky-100">
              <motion.div
                className="absolute inset-y-0 left-0 rounded-full bg-hot-pink"
                initial={{ width: '0%' }}
                animate={{ width: `${pct}%` }}
                transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
              />
            </div>

            {/* Per-bucket distribution — how many people chose each score */}
            <div className="mt-3 flex items-end gap-1" style={{ height: 56 }}>
              {paramDist.map((count, b) => {
                const barH = count > 0 ? Math.max((count / maxBucket) * 32, 3) : 0
                return (
                  <div key={b} className="flex flex-1 flex-col items-center gap-0.5">
                    <span className={cn(
                      'text-[10px] font-bold tabular-nums',
                      count > 0 ? 'text-midnight-sky-700' : 'text-transparent',
                    )}>
                      {count > 0 ? `${count}×` : ''}
                    </span>
                    <div className="flex w-full items-end" style={{ height: 32 }}>
                      <motion.div
                        className="w-full rounded-t-sm"
                        style={{ backgroundColor: bucketColor(b, buckets) }}
                        initial={{ height: 0 }}
                        animate={{ height: barH }}
                        transition={{ duration: 0.6, delay: b * 0.03 }}
                      />
                    </div>
                    <span className={cn(
                      'text-[9px] font-medium tabular-nums',
                      count > 0 ? 'text-midnight-sky-600' : 'text-midnight-sky-500',
                    )}>{b}</span>
                  </div>
                )
              })}
            </div>

            {/* Scale end labels (left/right anchor text) or default score labels */}
            <div className="mt-1 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-midnight-sky-600">
              <span className="truncate pr-2">{left || '0 (low)'}</span>
              <span className="truncate pl-2 text-right">{right || `${ratingMax} (high)`}</span>
            </div>

            <p className="mt-2 text-[11px] font-light text-midnight-sky-600">
              Based on {cnts[i]} {cnts[i] === 1 ? 'response' : 'responses'} · numbers above bars = votes at that score
            </p>
          </div>
        )
      })}
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Per-respondent list — shown inside the expandable section per question
   ───────────────────────────────────────────────────────────────────────── */

function RespondentList({ q }: { q: ResultQuestion }) {
  return (
    <div className="max-h-96 overflow-y-auto bg-midnight-sky-50/30 px-6 py-3">
      <table className="w-full text-sm">
        <thead className="sticky top-0 bg-midnight-sky-50/95 backdrop-blur-sm">
          <tr className="text-[10px] font-semibold uppercase tracking-wider text-midnight-sky-400">
            <th className="py-2 text-left">Name</th>
            <th className="py-2 text-left">Response</th>
            <th className="py-2 text-right">Time</th>
          </tr>
        </thead>
        <tbody>
          {q.responses.map((r, i) => (
            <tr key={i} className="border-t border-midnight-sky-100/60">
              <td className="py-2 pr-3 align-top">
                <span className={cn('font-medium', r.name === 'Anonymous' ? 'text-midnight-sky-400 italic' : 'text-midnight-sky-700')}>
                  {r.name}
                </span>
              </td>
              <td className="py-2 pr-3 align-top text-midnight-sky-700">
                {formatResponseValue(r, q)}
              </td>
              <td className="py-2 text-right align-top text-xs tabular-nums text-midnight-sky-400">
                {formatTime(r.time)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function formatResponseValue(r: ResultResponse, q: ResultQuestion): React.ReactNode {
  if (q.type === 'mcq') {
    // Multi-select: "[0,2]" → multiple chips; legacy single: "2" → one chip
    let indices: number[]
    try { const p = JSON.parse(r.value); indices = Array.isArray(p) ? p as number[] : [parseInt(r.value, 10)] }
    catch { indices = [parseInt(r.value, 10)] }
    return (
      <span className="inline-flex flex-wrap gap-1.5">
        {indices.map(idx => (
          <span key={idx} className="inline-flex items-center gap-1">
            <span className="flex size-5 items-center justify-center rounded-md bg-hot-pink/10 text-[10px] font-bold text-hot-pink">
              {optionLabel(idx, q.options.length)}
            </span>
            {q.options[idx] || `Option ${optionLabel(idx, q.options.length)}`}
          </span>
        ))}
      </span>
    )
  }
  if (q.type === 'rating') {
    const ratingMax = q.ratingMax === 10 ? 10 : 5
    try {
      const arr = JSON.parse(r.value) as number[]
      return (
        <div className="flex flex-wrap gap-x-3 gap-y-1">
          {arr.map((v, i) => (
            <span key={i} className="inline-flex items-baseline gap-1 text-xs">
              <span className="text-midnight-sky-500">{q.options[i] || `P${i + 1}`}:</span>
              <span className="font-bold text-hot-pink">{v}</span>
              <span className="text-midnight-sky-400">/{ratingMax}</span>
              <Star className="size-3 fill-hot-pink/40 text-hot-pink/60" />
            </span>
          ))}
        </div>
      )
    } catch {
      return <span className="text-midnight-sky-400 italic">invalid</span>
    }
  }
  if (q.type === 'ranking') {
    const order = parseRanking(r.value, q.options.length)
    if (!order) return <span className="italic text-midnight-sky-400">incomplete ranking</span>
    return (
      <span className="inline-flex flex-wrap gap-x-3 gap-y-1">
        {order.map((idx, pos) => (
          <span key={idx} className="inline-flex items-center gap-1">
            <span className="flex size-5 items-center justify-center rounded-full bg-sky-blue/10 text-[10px] font-bold text-sky-blue">
              {pos + 1}
            </span>
            {q.options[idx] || `Item ${idx + 1}`}
          </span>
        ))}
      </span>
    )
  }
  // wordcloud / openended
  return <span className="break-words">{r.value}</span>
}

/* ─────────────────────────────────────────────────────────────────────────
   Date helpers
   ───────────────────────────────────────────────────────────────────────── */

function formatTimestamp(ts: number): string {
  const d = new Date(ts)
  return d.toLocaleString(undefined, {
    weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit',
  })
}

function formatShortDate(ts: number): string {
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

/** "12 Oct · 2:31 pm" — sessions on the same day can be told apart. */
function formatChipDate(ts: number): string {
  const d = new Date(ts)
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} · ${d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}`
}

/** File-name friendly session name, or '' when there isn't one. */
function nameForFile(r: DeckResults): string {
  const n = (r.label ?? '').replace(/[^a-z0-9\-_ ]/gi, '').replace(/\s+/g, ' ').trim()
  return n ? ` - ${n}` : ''
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

/* ─────────────────────────────────────────────────────────────────────────
   PDF generation
   ───────────────────────────────────────────────────────────────────────── */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildResultsPdf(doc: any, autoTable: any, deckTitle: string, r: DeckResults, totalResponses: number, avgParticipation: number, deckIsQuiz = false, order: string[] = ['live']) {
  const pageW = doc.internal.pageSize.getWidth()
  const margin = 40

  // "alaya pulse" wordmark — top-right corner, one line tall
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(14)
  const wordmarkAlaya = 'alaya'
  const wordmarkPulse = ' pulse'
  const wordmarkAlayaW = doc.getTextWidth(wordmarkAlaya)
  const wordmarkPulseW = doc.getTextWidth(wordmarkPulse)
  const wordmarkX = pageW - margin - (wordmarkAlayaW + wordmarkPulseW)
  doc.setTextColor(0, 0, 0)
  doc.text(wordmarkAlaya, wordmarkX, 40)
  doc.setTextColor(255, 0, 101)
  doc.text(wordmarkPulse, wordmarkX + wordmarkAlayaW, 40)
  doc.setTextColor(0, 0, 0)

  // Cover
  doc.setFont('helvetica', 'bold')
  doc.setFontSize(22)
  doc.text(deckTitle, margin, 70)
  doc.setFont('helvetica', 'normal')
  doc.setFontSize(11)
  doc.setTextColor(120)
  doc.text(`Live poll results — session ${r.sessionCode}${r.label?.trim() ? ` · ${r.label.trim()}` : ''}`, margin, 92)
  doc.text(formatTimestamp(r.conductedAt), margin, 108)

  // Summary stats
  doc.setFontSize(10)
  doc.setTextColor(60)
  const summary = [
    ['Peak audience',    String(r.audienceCount)],
    ['Total responses',  String(totalResponses)],
    ['Avg participation', `${avgParticipation}%`],
  ]
  autoTable(doc, {
    startY: 130,
    head:   [['Metric', 'Value']],
    body:   summary,
    theme:  'grid',
    headStyles: { fillColor: [0, 0, 121], textColor: 255, fontStyle: 'bold' },
    styles: { fontSize: 10, cellPadding: 6 },
    margin: { left: margin, right: margin },
  })
  if (r.trimmed && r.trimNote) {
    let y = (doc as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? 200
    y += 12
    doc.setFont('helvetica', 'italic')
    doc.setTextColor(150, 100, 0)
    doc.setFontSize(9)
    doc.text('Note: ' + r.trimNote, margin, y, { maxWidth: pageW - margin * 2 })
  }

  // Each part in the order of the show: live questions, tests, surveys
  const pdfTests = (r.tests ?? []).filter(t => t.kind !== 'survey')
  for (const key of order) {
    if (key === 'live') { addLivePdf(); continue }
    const t = (r.tests ?? []).find(x => `${x.kind === 'survey' ? 's' : 't'}:${x.blockId}` === key)
    if (!t) continue
    if (t.kind === 'survey') addSurveyPdf(doc, autoTable, t)
    else addTestPdf(doc, autoTable, t, pdfTests.length > 1 ? `Self-paced test ${pdfTests.indexOf(t) + 1}` : 'Self-paced test')
  }

  // Live questions: quiz questions first, then polls (deck order within each)
  function addLivePdf() {
  const ordered = r.questions
    .map((q, idx) => ({ q, idx, kind: liveKind(q, deckIsQuiz) }))
    .sort((a, b) => (a.kind === b.kind ? a.idx - b.idx : a.kind === 'live' ? -1 : 1))
  ordered.forEach(({ q, idx, kind }) => {
    doc.addPage()
    doc.setFont('helvetica', 'bold')
    doc.setFontSize(13)
    doc.setTextColor(0, 0, 121)

    // Full question text — strip internal newlines so it wraps cleanly.
    // Adaptive font: 13pt for short questions, steps down to 9pt for very long ones
    // so the full text always fits without truncation.
    const cleanQuestion = (q.question || '(Untitled question)').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
    const titlePrefix   = `Q${idx + 1}. `

    let titleFontSize = 13
    doc.setFontSize(13)
    let titleLines: string[] = doc.splitTextToSize(titlePrefix + cleanQuestion, pageW - margin * 2)
    if (titleLines.length > 5) { titleFontSize = 11; doc.setFontSize(11); titleLines = doc.splitTextToSize(titlePrefix + cleanQuestion, pageW - margin * 2) }
    if (titleLines.length > 9) { titleFontSize = 9;  doc.setFontSize(9);  titleLines = doc.splitTextToSize(titlePrefix + cleanQuestion, pageW - margin * 2) }
    void titleFontSize   // used for font selection above

    doc.text(titleLines, margin, 60)

    // Position subtitle BELOW the last wrapped title line — no more overlap
    const lineH    = doc.getFontSize() >= 12 ? 17 : doc.getFontSize() >= 10 ? 14 : 12
    const subtitleY = 60 + titleLines.length * lineH + 8

    doc.setFont('helvetica', 'normal')
    doc.setFontSize(10)
    doc.setTextColor(120)
    doc.text(
      `${KIND_INFO[kind].label}   ·   ${TYPE_LABELS[q.type] ?? q.type}   ·   ${q.responseCount} responses`,
      margin, subtitleY,
    )
    let cursorY = subtitleY + 22

    if (q.type === 'mcq') {
      const votes = Array(q.options.length).fill(0)
      q.responses.forEach(r => {
        let indices: number[]
        try { const p = JSON.parse(r.value); indices = Array.isArray(p) ? p as number[] : [parseInt(r.value, 10)] }
        catch { indices = [parseInt(r.value, 10)] }
        indices.forEach(i => { if (!isNaN(i) && i >= 0 && i < q.options.length) votes[i]++ })
      })
      const total = votes.reduce((s, v) => s + v, 0) || q.responseCount
      const correctSet = new Set(q.correctAnswers ?? [])

      // "Correct answer: X" line, if a correct answer was marked — full
      // option text isn't repeated here since it's shown in the table below.
      if (correctSet.size > 0) {
        const letters = [...correctSet].sort((a, b) => a - b).map(i => optionLabel(i, q.options.length)).join(', ')
        doc.setFont('helvetica', 'bold')
        doc.setFontSize(11)
        doc.setTextColor(0, 130, 70)
        doc.text(`Correct answer${correctSet.size > 1 ? 's' : ''}: ${letters}`, margin, cursorY)
        doc.setTextColor(0, 0, 0)
        doc.setFont('helvetica', 'normal')
        cursorY += 22
      }

      // Normalise option text — strip newlines so long options wrap cleanly in the table cell
      const body = q.options.map((opt, i) => {
        const pct = total > 0 ? Math.round((votes[i] / total) * 100) : 0
        const cleanOpt = (opt || '-').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
        const label = correctSet.has(i) ? `${cleanOpt}  (correct)` : cleanOpt
        return [optionLabel(i, q.options.length), label, String(votes[i]), `${pct}%`]
      })
      autoTable(doc, {
        startY: cursorY,
        head:   [['', 'Option', 'Votes', '%']],
        body,
        theme:  'striped',
        headStyles:   { fillColor: [0, 0, 121] },
        styles:       { fontSize: 10, cellPadding: 6, overflow: 'linebreak' },
        // Col 0 = letter (A/B…), Col 2 = Votes (needs ≥44pt so header doesn't wrap), Col 3 = %
        columnStyles: { 0: { cellWidth: 18 }, 2: { cellWidth: 44, halign: 'center' }, 3: { cellWidth: 42, halign: 'center' } },
        margin: { left: margin, right: margin },
      })
      cursorY = (doc as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? cursorY + 50

      // "% answered correctly" line, if a correct answer was marked
      if (correctSet.size > 0) {
        const correctCount = q.responses.filter(resp => isResponseCorrect(resp, q) === true).length
        const pctCorrect   = q.responseCount > 0 ? Math.round((correctCount / q.responseCount) * 100) : 0
        cursorY += 20
        doc.setFont('helvetica', 'bold')
        doc.setFontSize(11)
        doc.setTextColor(0, 130, 70)
        doc.text(`${pctCorrect}% answered correctly  (${correctCount} of ${q.responseCount})`, margin, cursorY)
        doc.setTextColor(0, 0, 0)
        doc.setFont('helvetica', 'normal')
      }
    } else if (q.type === 'rating') {
      const ratingMax = q.ratingMax === 10 ? 10 : 5
      const sums = Array(q.options.length).fill(0)
      const cnts = Array(q.options.length).fill(0)
      q.responses.forEach(r => {
        try {
          const arr = JSON.parse(r.value) as number[]
          arr.forEach((v, i) => {
            if (i < q.options.length && typeof v === 'number' && v >= 0 && v <= ratingMax) {
              sums[i] += v; cnts[i]++
            }
          })
        } catch { /* skip */ }
      })
      const body = q.options.map((opt, i) => [
        opt || `Parameter ${i + 1}`,
        cnts[i] > 0 ? (sums[i] / cnts[i]).toFixed(1) : '-',
        `/${ratingMax}`,
        String(cnts[i]),
      ])
      autoTable(doc, {
        startY: cursorY,
        head:   [['Parameter', 'Average', 'Scale', 'Ratings']],
        body,
        theme:  'striped',
        headStyles: { fillColor: [0, 0, 121] },
        styles: { fontSize: 10, cellPadding: 6 },
        margin: { left: margin, right: margin },
      })
      cursorY = (doc as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? cursorY + 50
    } else if (q.type === 'ranking') {
      const result = aggregateRanking(q.responses.map(r => r.value), q.options.length)
      if (result.voters > 0) {
        const pdfOrder = rankingOrder(result, q.options.length)
        const pdfPlaces = rankingPlaces(result, pdfOrder)
        const body = pdfOrder.map((idx, pos) => [
          String(pdfPlaces[pos]),
          q.options[idx] || `Item ${idx + 1}`,
          String(result.points[idx]),
          result.avgPos[idx].toFixed(1),
          String(result.firsts[idx]),
        ])
        autoTable(doc, {
          startY: cursorY,
          head:   [['Place', 'Item', 'Points', 'Average position', 'Top choice for']],
          body,
          theme:  'striped',
          headStyles: { fillColor: [0, 0, 121] },
          styles: { fontSize: 10, cellPadding: 6 },
          margin: { left: margin, right: margin },
        })
        cursorY = (doc as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? cursorY + 50
      }
    } else if (q.type === 'wordcloud') {
      const freq = new Map<string, number>()
      q.responses.forEach(r => {
        const w = r.value.trim().toLowerCase()
        if (w) freq.set(w, (freq.get(w) ?? 0) + 1)
      })
      const body = Array.from(freq.entries())
        .map(([word, count]) => [word, String(count)])
        .sort((a, b) => parseInt(b[1], 10) - parseInt(a[1], 10))
      if (body.length > 0) {
        autoTable(doc, {
          startY: cursorY,
          head:   [['Word', 'Mentions']],
          body,
          theme:  'striped',
          headStyles: { fillColor: [0, 0, 121] },
          styles: { fontSize: 10, cellPadding: 6 },
          margin: { left: margin, right: margin },
        })
        cursorY = (doc as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? cursorY + 50
      }
    } else if (q.type === 'openended') {
      const body = q.responses
        .filter(r => r.value.trim())
        .map(r => [r.name, r.value.trim()])
      if (body.length > 0) {
        autoTable(doc, {
          startY: cursorY,
          head:   [['Respondent', 'Response']],
          body,
          theme:  'striped',
          headStyles: { fillColor: [0, 0, 121] },
          styles: { fontSize: 10, cellPadding: 6, overflow: 'linebreak' },
          columnStyles: { 0: { cellWidth: 110 } },
          margin: { left: margin, right: margin },
        })
        cursorY = (doc as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? cursorY + 50
      }
    }
  })
  }
}

/** "1. Trust  >  2. Growth  >  …" across everyone, for the Excel summary tab. */
function overallRankingText(q: ResultQuestion): string {
  const result = aggregateRanking(q.responses.map(r => r.value), q.options.length)
  if (result.voters === 0) return ''
  return rankingOrder(result, q.options.length)
    .map((idx, pos) => `${pos + 1}. ${q.options[idx] || `Item ${idx + 1}`}`)
    .join('  >  ')
}

function formatResponseAsText(r: ResultResponse, q: ResultQuestion): string {
  if (q.type === 'mcq') {
    let indices: number[]
    try { const p = JSON.parse(r.value); indices = Array.isArray(p) ? p as number[] : [parseInt(r.value, 10)] }
    catch { indices = [parseInt(r.value, 10)] }
    return indices.map(idx => `${optionLabel(idx, q.options.length)}. ${q.options[idx] || `Option ${optionLabel(idx, q.options.length)}`}`).join(', ')
  }
  if (q.type === 'rating') {
    const ratingMax = q.ratingMax === 10 ? 10 : 5
    try {
      const arr = JSON.parse(r.value) as number[]
      return arr.map((v, i) => `${q.options[i] || `P${i + 1}`}: ${v}/${ratingMax}`).join('  |  ')
    } catch { return r.value }
  }
  if (q.type === 'ranking') {
    const order = parseRanking(r.value, q.options.length)
    if (!order) return '(incomplete ranking)'
    return order.map((idx, pos) => `${pos + 1}. ${q.options[idx] || `Item ${idx + 1}`}`).join('  >  ')
  }
  return r.value
}
