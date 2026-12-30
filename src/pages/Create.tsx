import React, { useState, useEffect, useCallback, useMemo, useRef, createContext, useContext, type ReactNode } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { createSession, updateSessionState, updateSessionSlides, subscribeToViewerCount, subscribeToSession, clearTimer, type Session } from '@/lib/session'
import {
  EMPTY_PREWORK, loadDeckPrework, saveDeckPrework, createGroupSession, updateGroupSession, syncGroupSession, startGroupShow,
  preworkOpen, subscribePreworkCounts, preworkLink, closeSummary, savePreworkResults,
  type DeckPrework, type PreworkGroup, type SessionPrework,
} from '@/lib/prework'
import { ShareBeforeShowDialog, StartPickDialog, type GroupDraft } from '@/components/ShareBeforeShow'
import { motion, AnimatePresence } from 'framer-motion'
import {
  DndContext, closestCenter,
  KeyboardSensor, PointerSensor, useSensor, useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import {
  SortableContext, verticalListSortingStrategy, rectSortingStrategy,
  useSortable, arrayMove, sortableKeyboardCoordinates,
} from '@dnd-kit/sortable'
import {
  Plus, Minus, Trash2, GripVertical, FileText, Copy,
  Cloud, AlignLeft, AlignCenter, AlignRight, Star, Upload, Play,
  LayoutList, Monitor, LayoutGrid,
  Video, Type, List, Quote, Users, BarChart2, PieChart,
  X, Table2, Check, Undo2, Redo2, Trophy, ImageIcon,
  ChevronUp, ChevronDown, ChevronsUp, ChevronsDown, Clock,
  Share2, Link2, ListOrdered, ClipboardCheck, ListChecks, ChevronRight, ClipboardList,
  ArrowLeft, Download, Eye, Save, SlidersHorizontal, Loader2, AlertCircle,
  MoreHorizontal, Laptop, ArrowUp, ArrowDown, ChevronLeft, ArrowUpDown, Smartphone,
} from 'lucide-react'
import { useIsPhone } from '@/lib/useIsPhone'
import { AlayaMark } from '@/components/AlayaMark'
import { PersistentHtmlIframe } from '@/components/PersistentHtmlIframe'
import { cn, optionLabel, MAX_MCQ_OPTIONS, MAX_VIZ_OPTIONS, useAutoGrow } from '@/lib/utils'
import { GRADIENT_THEMES, gradientCss, themeFill } from '@/lib/gradients'
import { injectSlideNavigation } from '@/lib/importFile'
import {
  DEFAULT_TEST_SETTINGS, DEFAULT_SURVEY_SETTINGS, AFTER_ORDER_LABEL, TEST_THEMES, SOLID_TEST_THEMES, testTheme, isTestable, isSurvey, OE_MAX_WORDS,
  normalizeTestBlocks, collapseTestBlocks, expandTestBlocks, testRanges, testMembership, testProblems,
  type TestHeaderSlide, type TestEndSlide, type TestAfterOrder, type TestScoreTiming,
} from '@/lib/selfPacedTest'
import {
  getStorageBackend, setStorageBackend,
  browserSaveDeck, cloudSaveDeck, getUniqueDeckTitle,
  signInWithGoogle, onAuthStateChanged, auth,
  saveResults, getResults, mergeResults, createSharedDeck,
  type StorageBackend, type Deck, type User, type DeckResults,
} from '@/lib/deckStorage'

/* ─────────────────────────────────────────────────────────────────────────
   PDF.js — lazy-loaded on first PDF import so the 1.2 MB worker doesn't
   hit users who never open the editor, or who open it but never import a PDF.
   Cached after first load so subsequent imports are instant.
   ───────────────────────────────────────────────────────────────────────── */
let _pdfjs: typeof import('pdfjs-dist') | null = null
async function getPdfjs() {
  if (_pdfjs) return _pdfjs
  _pdfjs = await import('pdfjs-dist')
  _pdfjs.GlobalWorkerOptions.workerSrc = new URL(
    'pdfjs-dist/build/pdf.worker.min.mjs',
    import.meta.url,
  ).href
  return _pdfjs
}

/* ─────────────────────────────────────────────────────────────────────────
   Cloudinary — unsigned upload helper
   Images are uploaded when saving to cloud so Firestore only stores a URL.
   ───────────────────────────────────────────────────────────────────────── */

const CLOUDINARY_CLOUD  = import.meta.env.VITE_CLOUDINARY_CLOUD_NAME  as string
const CLOUDINARY_PRESET = import.meta.env.VITE_CLOUDINARY_UPLOAD_PRESET as string

// Session-scoped cache: data URL → Cloudinary https:// URL.
// Prevents re-uploading the same image on subsequent saves or auto-saves.
const _cloudinaryCache = new Map<string, string>()

async function uploadToCloudinary(base64DataUrl: string, folder?: string): Promise<string> {
  const cached = _cloudinaryCache.get(base64DataUrl)
  if (cached) return cached

  // Convert base64 data URL → Blob → proper file upload (avoids filename/slash issues)
  const blob = await fetch(base64DataUrl).then(r => r.blob())
  const form = new FormData()
  form.append('file', blob, `slide-${uid()}.jpg`)
  form.append('upload_preset', CLOUDINARY_PRESET)
  if (folder) form.append('folder', folder)

  const res  = await fetch(
    `https://api.cloudinary.com/v1_1/${CLOUDINARY_CLOUD}/image/upload`,
    { method: 'POST', body: form },
  )
  const data = await res.json()
  if (!res.ok) {
    const reason = data?.error?.message ?? `HTTP ${res.status}`
    throw new Error(`Cloudinary: ${reason}`)
  }
  const cloudUrl = data.secure_url as string
  _cloudinaryCache.set(base64DataUrl, cloudUrl)
  return cloudUrl
}

/** Returns true if any slide still holds a base64 data URL that needs uploading. */
function slidesHaveDataUrls(slides: Slide[]): boolean {
  for (const slide of slides) {
    if (slide.type === 'canvas') {
      const cs = slide as CanvasSlide
      if (cs.bg?.type === 'image' && cs.bg.value?.startsWith('data:')) return true
      if (cs.elements?.some(el => el.kind === 'image' && el.imgUrl?.startsWith('data:'))) return true
    } else {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if ((slide as any).imgUrl?.startsWith('data:')) return true
    }
  }
  return false
}

/** Replaces base64 imgUrls / video data URLs with Cloudinary URLs before cloud-saving. */
async function toCloudinarySlides(slides: Slide[], userId?: string): Promise<Slide[]> {
  const folder = userId ? `images/${userId}` : undefined
  return Promise.all(
    slides.map(async slide => {
      // PDF slides: upload base64 images to Cloudinary
      if (slide.type === 'pdf') {
        if (!slide.imgUrl || slide.imgUrl.startsWith('https://')) return slide
        const cloudUrl = await uploadToCloudinary(slide.imgUrl, folder)
        return { ...slide, imgUrl: cloudUrl }
      }
      // Image slides: upload base64 data URLs to Cloudinary
      if (slide.type === 'image') {
        if (slide.imgUrl.startsWith('https://')) return slide
        const cloudUrl = await uploadToCloudinary(slide.imgUrl, folder)
        return { ...slide, imgUrl: cloudUrl }
      }
      // Video slides: strip from cloud saves (data URLs too large)
      if (slide.type === 'video') {
        return { ...slide, videoUrl: '' }
      }
      // Canvas (custom) slides — upload background image and any image elements.
      if (slide.type === 'canvas') {
        const cs = slide as CanvasSlide
        let bg = cs.bg
        if (bg?.type === 'image' && bg.value?.startsWith('data:')) {
          bg = { ...bg, value: await uploadToCloudinary(bg.value, folder) }
        }
        const newElements = await Promise.all(
          cs.elements.map(async el => {
            if (el.kind === 'image' && el.imgUrl.startsWith('data:')) {
              const cloudUrl = await uploadToCloudinary(el.imgUrl, folder)
              return { ...el, imgUrl: cloudUrl }
            }
            return el
          }),
        )
        return { ...cs, bg, elements: newElements } as CanvasSlide
      }
      // Leaderboard slides — upload background image if present
      if (slide.type === 'leaderboard') {
        const lb = slide as LeaderboardSlide
        if (lb.bg?.type === 'image' && lb.bg.value?.startsWith('data:')) {
          const cloudUrl = await uploadToCloudinary(lb.bg.value, folder)
          return { ...lb, bg: { ...lb.bg, value: cloudUrl } }
        }
        return slide
      }
      // Question slides + content slides — may have a reference/background imgUrl.
      // If it's still a base64 data URL (not yet uploaded), push it to Cloudinary now
      // so we store a short https:// URL in Firestore rather than a huge blob.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const s = slide as any
      if (s.imgUrl && typeof s.imgUrl === 'string' && s.imgUrl.startsWith('data:')) {
        const cloudUrl = await uploadToCloudinary(s.imgUrl, folder)
        return { ...slide, imgUrl: cloudUrl }
      }
      return slide
    }),
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Deck JSON export / import helpers
   ───────────────────────────────────────────────────────────────────────── */

/** Downloads the current deck as a shareable .apulse.json file. */
function downloadDeckJSON(title: string, slides: unknown[]) {
  const payload = JSON.stringify({ version: 1, title, exportedAt: new Date().toISOString(), slides }, null, 2)
  const blob    = new Blob([payload], { type: 'application/json' })
  const url     = URL.createObjectURL(blob)
  const a       = document.createElement('a')
  a.href        = url
  a.download    = `${title.replace(/[^a-z0-9]/gi, '_') || 'deck'}.apulse.json`
  a.click()
  URL.revokeObjectURL(url)
}

/* ─────────────────────────────────────────────────────────────────────────
   Types
   ───────────────────────────────────────────────────────────────────────── */

type QType = 'mcq' | 'wordcloud' | 'openended' | 'rating' | 'ranking'

interface PdfSlide {
  id: string
  type: 'pdf'
  pageNum: number
  imgUrl?: string   // undefined when loaded from cloud (images are not stored there)
}
interface ImageSlide {
  id: string
  type: 'image'
  imgUrl: string
  fileName: string
}
interface VideoSlide {
  id: string
  type: 'video'
  videoUrl: string
  videoType: string
  fileName: string
}
interface HtmlSlide {
  id: string
  type: 'html'
  html: string
  fileName: string
  /** Optional — which internal slide of the HTML deck to show (0-based, hash-nav). Undefined = whole deck (first slide). */
  slideIndex?: number
  /** Optional — total slides in the source HTML deck, used for thumbnail labelling. */
  slideTotal?: number
}
interface QuestionSlide {
  id: string
  type: QType
  question: string
  /** MCQ: answer options A–F. Rating: parameter labels. Others: unused. */
  options: string[]
  /** MCQ only — how to display results on the presenter screen. Defaults to 'bar'. */
  vizType?: 'bar' | 'pie' | 'donut'
  /** MCQ only — 0-based indices of correct options (supports multiple). */
  correctAnswers?: number[]
  /** Open Ended only — max responses per person. Default 1. */
  oeMaxSubmissions?: number
  /** Rating only — max value of the 0..N scale. 5 (default) or 10. */
  ratingMax?: 5 | 10
  /** Rating only — PER-PARAMETER anchor labels (parallel to options).
   *  leftLabels[i] is shown at 0, rightLabels[i] at ratingMax for parameter i.
   *  Each parameter can have its own scale meaning (e.g. param 1: Bad → Good,
   *  param 2: Weak → Strong). */
  leftLabels?:  string[]
  rightLabels?: string[]
  /** @deprecated — slide-wide labels. Used as a fallback for older decks
   *  before per-parameter labels existed. New decks use leftLabels[]. */
  leftLabel?:  string
  rightLabel?: string
  /** Background colour theme for the slide on the big screen. */
  theme?:   string
  /** Optional header image shown above the question on the big screen. */
  imgUrl?:    string
  /** How the image is positioned relative to the slide content. */
  imgLayout?: 'top' | 'right' | 'background' | 'reference'
  /** Word Cloud only — max number of word submissions per person. Default 3. */
  wcMaxSubmissions?: number
  /** Optional countdown timer in seconds shown during the question phase. */
  timer?: number
  /** MCQ only — optional plain-text explanation shown on the big screen when the answer is revealed. */
  explanation?: string
  /** In a self-paced test (not MCQ): marks available — 0 means "not marked". */
  marks?: number
  /** In a self-paced test (not MCQ): what a good answer includes. Never sent to phones. */
  markingGuide?: string
  /** In a survey: false = optional (must be answered otherwise). */
  required?: boolean
  /** In a survey (MCQ): people can tick several options… */
  pickMany?: boolean
  /** …up to this many (any number when missing). */
  pickMax?: number
}
type ContentTemplate = 'heading' | 'bullets' | 'quote'
interface ContentSlide {
  id: string
  type: 'content'
  template: ContentTemplate
  title: string
  body: string         // subtitle (heading) | newline-separated bullets | quote text
  attribution: string  // quote attribution only
  theme: string
  imgUrl?:    string
  imgLayout?: 'top' | 'right' | 'background' | 'reference'
}
/* ── Canvas slide types ───────────────────────────────────────────── */
type CanvasBgType = 'color' | 'gradient' | 'image'
interface CanvasBg { type: CanvasBgType; value: string }
interface CanvasBaseEl { id: string; kind: 'text' | 'table' | 'image'; x: number; y: number; w: number; h: number }
interface CanvasTextEl extends CanvasBaseEl {
  kind: 'text'; html: string; fontSize: number; align: 'left' | 'center' | 'right'; color: string
}
interface CanvasTableEl extends CanvasBaseEl {
  kind: 'table'; rows: number; cols: number
  /** Flat array — index = ri * cols + ci. Firestore doesn't support nested arrays. */
  cells: string[]
  hasHeader: boolean
  cellColors?: (string | null)[]   // flat, same indexing
  borderColor?: string
  borderStyle?: 'solid' | 'dashed' | 'none'
}
interface CanvasImageEl extends CanvasBaseEl {
  kind: 'image'; imgUrl: string; objectFit: 'cover' | 'contain'
}
type CanvasEl = CanvasTextEl | CanvasTableEl | CanvasImageEl
interface CanvasSlide { id: string; type: 'canvas'; bg: CanvasBg; elements: CanvasEl[] }
interface LeaderboardSlide { id: string; type: 'leaderboard'; bg?: CanvasBg }
type CanvasLayout = 'blank' | 'title-only' | 'title-body' | 'two-columns'

type Slide = PdfSlide | ImageSlide | VideoSlide | HtmlSlide | QuestionSlide | ContentSlide | CanvasSlide | LeaderboardSlide | TestHeaderSlide | TestEndSlide

/* ─────────────────────────────────────────────────────────────────────────
   Constants
   ───────────────────────────────────────────────────────────────────────── */

const QTYPES: { type: QType; label: string; icon: ReactNode; color: string; badge: string }[] = [
  { type: 'mcq',       label: 'MCQ',             icon: <LayoutList className="size-4" />, color: 'text-sky-blue',    badge: 'MCQ' },
  { type: 'wordcloud', label: 'Word Cloud',       icon: <Cloud className="size-4" />,      color: 'text-fresh-green', badge: 'WC'  },
  { type: 'openended', label: 'Open-ended',       icon: <AlignLeft className="size-4" />,  color: 'text-golden-sun',  badge: 'OE'  },
  { type: 'rating',    label: 'Rating',           icon: <Star className="size-4" />,        color: 'text-hot-pink',    badge: 'RT'  },
  { type: 'ranking',   label: 'Ranking',          icon: <ListOrdered className="size-4" />, color: 'text-sky-blue',    badge: 'RK'  },
]

/** Ranking needs at least two items to compare, and past ten people stop
 *  genuinely weighing them against each other and start guessing. */
const MIN_RANK_ITEMS = 2
const MAX_RANK_ITEMS = 10
/** Rating slides take up to five things to rate — same limit as the editor. */
const MAX_RATING_ITEMS = 5

function uid() { return Math.random().toString(36).slice(2, 10) }

/** An MCQ with a correct answer marked — the thing that makes a deck a quiz. */
const isScoredMcq = (s: Slide) => s.type === 'mcq' && ((s as QuestionSlide).correctAnswers?.length ?? 0) > 0

/** Scored MCQs outside self-paced test blocks — the ones Live quiz is about.
 *  A test block scores its own questions, so they never switch Live quiz on. */
function liveScoredMcqs(list: Slide[]): Slide[] {
  const inTest = testMembership(list)
  return list.filter(s => isScoredMcq(s) && !inTest.has(s.id))
}

/** Adds a Leaderboard at the end of the deck if a quiz doesn't have one.
 *  The end, not after the last marked question: Quiz mode switches on at the
 *  first correct answer, when later questions aren't marked yet. */
function withLeaderboard(list: Slide[]): Slide[] {
  if (list.some(s => s.type === 'leaderboard') || liveScoredMcqs(list).length === 0) return list
  return [...list, { id: uid(), type: 'leaderboard' } as LeaderboardSlide]
}

/** Lets the question editor know it's editing a test (or survey) question. */
const TestQuestionCtx = createContext<{ index: number; count: number; testTheme?: string; survey?: boolean } | null>(null)

/** The kind of block a slide list's header is: a self-paced test or a survey. */
type BlockKind = 'test' | 'survey'
const blockKind = (h: unknown): BlockKind => (isSurvey(h as { kind?: string }) ? 'survey' : 'test')
const BLOCK_NAME: Record<BlockKind, string> = { test: 'self-paced test', survey: 'survey' }

/** Where `afterId` really points when inserting: a collapsed block's header
 *  means "after the whole block", an end marker means "after the block". */
function insertAfterIndex(list: Slide[], afterId: string | undefined): number {
  if (afterId === undefined) return list.length - 1
  const idx = list.findIndex(s => s.id === afterId)
  const s = list[idx]
  if (s?.type === 'testblock' && (s as TestHeaderSlide).collapsed) {
    const end = list.findIndex(x => x.type === 'testend' && (x as TestEndSlide).blockId === s.id)
    return end >= 0 ? end : idx
  }
  return idx
}

function makeQuestion(type: QType, isQuizMode = false): QuestionSlide {
  return {
    id: uid(),
    type,
    question: '',
    options: type === 'mcq' ? ['', '', '', ''] : type === 'rating' ? ['', '', ''] : type === 'ranking' ? ['', '', '', ''] : [],
    // Default 30s timer on MCQ slides when quiz mode is on (needed for speed points)
    ...(isQuizMode && type === 'mcq' ? { timer: 30 } : {}),
  }
}

/* ── CSV import helpers ─────────────────────────────────────────────────── */

function parseCsvRow(line: string): string[] {
  const result: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') { current += '"'; i++ }
      else inQuotes = !inQuotes
    } else if (ch === ',' && !inQuotes) {
      result.push(current); current = ''
    } else {
      current += ch
    }
  }
  result.push(current)
  return result
}

interface CsvParseResult {
  slides: QuestionSlide[]
  errors: Array<{ row: number; message: string }>
  /** Some MCQ rows set their own timer (every MCQ gets 30 s otherwise) */
  timersInFile?: boolean
}

function parseCsvQuestions(csvText: string): CsvParseResult {
  const lines = csvText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const slides: QuestionSlide[] = []
  const errors: Array<{ row: number; message: string }> = []
  let timersInFile = false

  let headerIdx = -1
  let headers: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim()
    if (!t || t.startsWith('#')) continue
    headers = parseCsvRow(lines[i]).map(h => h.trim().toLowerCase())
    headerIdx = i
    break
  }

  if (headerIdx === -1) {
    errors.push({ row: 0, message: 'No header row found.' })
    return { slides, errors }
  }

  const ci = (name: string) => headers.indexOf(name)
  const VALID_TYPES = ['mcq', 'wordcloud', 'openended', 'rating', 'ranking']
  // Survey-friendly names: checkboxes = multiple choice with several ticks;
  // short / long text answers are open-ended (the box grows as people type)
  const ALIASES: Record<string, string> = {
    checkboxes: 'mcq', checkbox: 'mcq', shortanswer: 'openended', 'short answer': 'openended', 'short-answer': 'openended',
    paragraph: 'openended', 'open ended': 'openended', 'open-ended': 'openended', 'word cloud': 'wordcloud', multiplechoice: 'mcq', 'multiple choice': 'mcq',
  }

  // Option columns come from the header rather than a fixed list, so a sheet can
  // carry as many as it needs: option_a…option_z, or option_1…option_100 for
  // lists too long for letters. Order follows the header.
  const optionCols = headers
    .map((h, idx) => ({ key: h.replace(/^option_/, '').toUpperCase(), idx }))
    .filter((_, i) => /^option_([a-z]|\d{1,3})$/.test(headers[i]))

  for (let i = headerIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim()
    if (!t || t.startsWith('#')) continue
    const vals = parseCsvRow(lines[i]).map(v => v.trim())
    const get = (name: string) => vals[ci(name)] ?? ''

    const rawType = get('type').toLowerCase().trim()
    const type = ALIASES[rawType] ?? rawType
    const question = get('question')
    if (!type && !question) continue

    if (!VALID_TYPES.includes(type)) {
      errors.push({ row: i + 1, message: `Row ${i + 1}: unknown type "${get('type')}" — must be mcq, checkboxes, wordcloud, openended, rating, or ranking.` })
      continue
    }
    if (!question) {
      errors.push({ row: i + 1, message: `Row ${i + 1}: missing question text.` })
      continue
    }

    const timerVal = parseInt(get('timer'))
    if (type === 'mcq' && !isNaN(timerVal) && timerVal > 0) timersInFile = true
    const slide: QuestionSlide = {
      id: uid(),
      type: type as QType,
      question,
      options: [],
      // Only MCQ has a timer. Other types used to get a 30s default too, which
      // did nothing until the presenter reset the votes — then it started a
      // countdown on a slide that has no time limit in the editor.
      ...(type === 'mcq' ? { timer: (!isNaN(timerVal) && timerVal > 0) ? timerVal : 30 } : {}),
      // Surveys: several ticks allowed, and questions that don't have to be answered
      ...(rawType.startsWith('checkbox') ? { pickMany: true } : {}),
      ...(/^(no|n|false|optional|0)$/i.test(get('required').trim()) ? { required: false } : {}),
    }

    /** Non-blank option cells in header order, capped at `max`. */
    const readItems = (max: number) => {
      const items: string[] = []
      let dropped = 0
      for (const col of optionCols) {
        const v = (vals[col.idx] ?? '').trim()
        if (v === '') continue
        if (items.length >= max) { dropped++; continue }
        items.push(v)
      }
      return { items, dropped }
    }

    if (type === 'mcq') {
      // Blank columns are skipped, but `correct` still names a column (B, or 34),
      // so remember where each column's answer actually landed.
      const colToIdx = new Map<string, number>()
      const options: string[] = []
      let dropped = 0
      for (const col of optionCols) {
        const v = (vals[col.idx] ?? '').trim()
        if (v === '') continue
        if (options.length >= MAX_MCQ_OPTIONS) { dropped++; continue }
        colToIdx.set(col.key, options.length)
        options.push(v)
      }
      slide.options = options
      if (slide.options.length < 2) {
        errors.push({ row: i + 1, message: `Row ${i + 1}: MCQ needs at least 2 options — skipped.` })
        continue
      }
      if (dropped > 0) {
        errors.push({ row: i + 1, message: `Row ${i + 1}: only the first ${MAX_MCQ_OPTIONS} options were kept — ${dropped} more ignored.` })
      }
      const correctRaw = get('correct')
      if (correctRaw) {
        const idxs = correctRaw.toUpperCase().split('|')
          .map(l => colToIdx.get(l.trim()))
          .filter((n): n is number => n !== undefined)
        if (idxs.length) slide.correctAnswers = idxs
      }
      const expl = get('explanation')
      if (expl) slide.explanation = expl
    } else {
      // Other types: the explanation becomes the marking guide when the question is in a self-paced test
      const guide = get('explanation')
      if (guide) slide.markingGuide = guide
    }

    if (type === 'ranking') {
      // Items come from the same option columns as MCQ, with no correct answer.
      const { items, dropped } = readItems(MAX_RANK_ITEMS)
      if (items.length < MIN_RANK_ITEMS) {
        errors.push({ row: i + 1, message: `Row ${i + 1}: Ranking needs at least ${MIN_RANK_ITEMS} items — skipped.` })
        continue
      }
      if (dropped > 0) {
        errors.push({ row: i + 1, message: `Row ${i + 1}: Ranking keeps up to ${MAX_RANK_ITEMS} items — ${dropped} more ignored.` })
      }
      slide.options = items
    }

    if (type === 'rating') {
      // The things being rated live in the option columns too. These used to be
      // ignored, so every imported Rating question arrived with nothing to rate.
      const { items, dropped } = readItems(MAX_RATING_ITEMS)
      if (items.length === 0) {
        items.push('Overall')
        errors.push({ row: i + 1, message: `Row ${i + 1}: Rating had nothing to rate in option_a — added "Overall", rename it in the editor.` })
      }
      if (dropped > 0) {
        errors.push({ row: i + 1, message: `Row ${i + 1}: Rating keeps up to ${MAX_RATING_ITEMS} items — ${dropped} more ignored.` })
      }
      slide.options = items
    }

    slides.push(slide)
  }

  return { slides, errors, timersInFile }
}

/* ── CSV import modal: step list + copyable AI prompt ─────────────────── */

const CSV_AI_PROMPT =
  'Fill in this CSV template with the questions from my document. Replace the example rows with my questions and keep the exact column layout. Put double quotes around any question or option that contains a comma.'
/** Surveys: the two things a survey CSV needs that a quiz one doesn't. */
const CSV_SURVEY_HINT =
  'Use checkboxes for questions where people can tick several answers, and in the required column put yes for questions that must be answered and no for optional ones.'
const CSV_SURVEY_PROMPT =
  'Fill in this CSV template with the survey questions from my document. Replace the example rows with my questions and keep the exact column layout. Put double quotes around any question or option that contains a comma. ' + CSV_SURVEY_HINT

function CsvStep({ n, children }: { n: number; children: ReactNode }) {
  return (
    <li className="flex gap-2.5">
      <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-midnight-sky-800 text-[10px] font-bold text-white">
        {n}
      </span>
      <div className="min-w-0 flex-1 pt-px">{children}</div>
    </li>
  )
}

function CsvPromptBox({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch { /* clipboard blocked — the text is still visible to select by hand */ }
  }
  return (
    <div className="mt-1.5 flex items-start gap-2 rounded-lg border border-midnight-sky-200 bg-white px-3 py-2">
      <p className="min-w-0 flex-1 select-all italic text-midnight-sky-800">“{text}”</p>
      <button
        onClick={e => { e.stopPropagation(); copy() }}
        className={cn(
          'flex shrink-0 items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-semibold transition',
          copied
            ? 'border-fresh-green/40 bg-fresh-green/10 text-fresh-green'
            : 'border-midnight-sky-200 text-midnight-sky-700 hover:border-midnight-sky-400',
        )}
      >
        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

/* ── Content slide helpers ─────────────────────────────────────────────── */

type CThemeKey = 'navy' | 'pink' | 'sky' | 'green' | 'golden' | 'white' | 'transparent' | 'midnight' | 'ocean' | 'forest' | 'flame' | 'sunset'
const CONTENT_COLORS: Record<CThemeKey, {
  bg: string; text: string; textDim: string; accent: string; quoteMark: string;
  cardBg: string; cardBorder: string; isDark: boolean
}> = {
  navy:        { bg: '#000079',   text: '#ffffff', textDim: 'rgba(255,255,255,0.58)', accent: '#ff0065', quoteMark: 'rgba(255,0,101,0.18)', cardBg: 'rgba(255,255,255,0.10)', cardBorder: 'rgba(255,255,255,0.18)', isDark: true  },
  pink:        { bg: '#ff0065',   text: '#ffffff', textDim: 'rgba(255,255,255,0.72)', accent: '#ffffff', quoteMark: 'rgba(255,255,255,0.18)', cardBg: 'rgba(255,255,255,0.15)', cardBorder: 'rgba(255,255,255,0.25)', isDark: true  },
  sky:         { bg: '#00b0ff',   text: '#000079', textDim: 'rgba(0,0,121,0.62)',     accent: '#000079', quoteMark: 'rgba(0,0,121,0.14)',     cardBg: 'rgba(0,0,121,0.10)',     cardBorder: 'rgba(0,0,121,0.18)',     isDark: false },
  green:       { bg: '#42db66',   text: '#000079', textDim: 'rgba(0,0,121,0.62)',     accent: '#000079', quoteMark: 'rgba(0,0,121,0.14)',     cardBg: 'rgba(0,0,121,0.10)',     cardBorder: 'rgba(0,0,121,0.18)',     isDark: false },
  golden:      { bg: '#ffc709',   text: '#000079', textDim: 'rgba(0,0,121,0.62)',     accent: '#000079', quoteMark: 'rgba(0,0,121,0.14)',     cardBg: 'rgba(0,0,121,0.10)',     cardBorder: 'rgba(0,0,121,0.18)',     isDark: false },
  white:       { bg: '#f4f4f9',   text: '#000079', textDim: 'rgba(0,0,121,0.52)',     accent: '#ff0065', quoteMark: 'rgba(255,0,101,0.1)',    cardBg: 'rgba(0,0,121,0.06)',     cardBorder: 'rgba(0,0,121,0.14)',     isDark: false },
  transparent: { bg: 'transparent', text: '#000079', textDim: 'rgba(0,0,121,0.62)',   accent: '#ff0065', quoteMark: 'rgba(255,0,101,0.1)',    cardBg: 'rgba(0,0,121,0.06)',     cardBorder: 'rgba(0,0,121,0.14)',     isDark: false },
  // Gradients (lib/gradients) — bg is the plain colour; slides are painted with themeFill()
  midnight:    { bg: '#000079',   text: '#ffffff', textDim: 'rgba(255,255,255,0.60)', accent: '#ff0065', quoteMark: 'rgba(255,0,101,0.20)', cardBg: 'rgba(255,255,255,0.10)', cardBorder: 'rgba(255,255,255,0.18)', isDark: true  },
  ocean:       { bg: '#000079',   text: '#ffffff', textDim: 'rgba(255,255,255,0.72)', accent: '#ffc709', quoteMark: 'rgba(255,255,255,0.20)', cardBg: 'rgba(255,255,255,0.12)', cardBorder: 'rgba(255,255,255,0.22)', isDark: true  },
  forest:      { bg: '#000079',   text: '#ffffff', textDim: 'rgba(255,255,255,0.72)', accent: '#ffc709', quoteMark: 'rgba(255,255,255,0.20)', cardBg: 'rgba(255,255,255,0.12)', cardBorder: 'rgba(255,255,255,0.22)', isDark: true  },
  flame:       { bg: '#000079',   text: '#ffffff', textDim: 'rgba(255,255,255,0.72)', accent: '#ffc709', quoteMark: 'rgba(255,255,255,0.20)', cardBg: 'rgba(255,255,255,0.12)', cardBorder: 'rgba(255,255,255,0.22)', isDark: true  },
  sunset:      { bg: '#ffc709',   text: '#000079', textDim: 'rgba(0,0,121,0.68)',     accent: '#000079', quoteMark: 'rgba(0,0,121,0.16)',     cardBg: 'rgba(0,0,121,0.10)',     cardBorder: 'rgba(0,0,121,0.18)',     isDark: false },
}
function contentColors(themeId: string) { return CONTENT_COLORS[themeId as CThemeKey] ?? CONTENT_COLORS.navy }

/** The gradient themes, as a row under a theme picker's plain colours.
 *  Each comes with its own text colour, so nothing else needs choosing. */
function GradientSwatches({ value, onPick }: { value?: string; onPick: (id: string) => void }) {
  return (
    <div className="mt-2.5">
      <p className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-midnight-sky-500">Gradient</p>
      <div className="flex flex-wrap gap-3">
        {GRADIENT_THEMES.map(g => (
          <button
            key={g.id}
            onClick={() => onPick(g.id)}
            className={cn('flex flex-col items-center gap-1 transition-all', value === g.id ? 'opacity-100' : 'opacity-60 hover:opacity-90')}
          >
            <span className={cn('size-6 rounded-full ring-offset-1', value === g.id ? 'ring-2 ring-midnight-sky-700' : '')} style={{ background: gradientCss(g.id) }} />
            <span className="text-[9px] font-medium text-midnight-sky-700">{g.label}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

const CONTENT_TEMPLATES: { template: ContentTemplate; label: string; icon: ReactNode }[] = [
  { template: 'heading', label: 'Heading', icon: <Type className="size-3.5" /> },
  { template: 'bullets', label: 'Bullets', icon: <List className="size-3.5" /> },
  { template: 'quote',   label: 'Quote',   icon: <Quote className="size-3.5" /> },
]

const CONTENT_THEMES: { id: string; label: string; swatch: string }[] = [
  { id: 'navy',        label: 'Navy',        swatch: '#000079' },
  { id: 'pink',        label: 'Pink',        swatch: '#ff0065' },
  { id: 'sky',         label: 'Sky',         swatch: '#00b0ff' },
  { id: 'green',       label: 'Green',       swatch: '#42db66' },
  { id: 'golden',      label: 'Golden',      swatch: '#ffc709' },
  { id: 'white',       label: 'White',       swatch: '#f4f4f9' },
  { id: 'transparent', label: 'Transparent', swatch: 'transparent' },
]

function makeContent(template: ContentTemplate): ContentSlide {
  return { id: uid(), type: 'content', template, title: '', body: '', attribution: '', theme: 'navy' }
}

/* ── Editor layout ───────────────────────────────────────────────── */

/** Wide windows: two columns (content left, settings / preview right) so the
 *  editor uses the width instead of one long column. Narrow: one column. */
const WIDE_GRID = 'xl:grid xl:max-w-[1600px] xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] xl:items-start xl:gap-5 xl:px-5 xl:pb-6'
const BLOCK_GRID = 'grid items-start gap-4 xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] xl:gap-5'

/** A block's explanation: its first sentence, then the rest behind More. */
function BlockAbout({ first, rest, color }: { first: string; rest: ReactNode; color: string }) {
  const [more, setMore] = useState(false)
  return (
    <div className="text-sm leading-relaxed text-midnight-sky-600">
      <p>
        {first}{' '}
        {!more && <button onClick={() => setMore(true)} className={cn('font-semibold underline-offset-2 hover:underline', color)}>More</button>}
      </p>
      {more && (
        <div className="mt-1">
          {rest}{' '}
          <button onClick={() => setMore(false)} className={cn('text-xs font-semibold underline-offset-2 hover:underline', color)}>Less</button>
        </div>
      )}
    </div>
  )
}

/* ── Canvas constants + factory ─────────────────────────────────── */

const CANVAS_BG_COLORS = [
  { value: '#000079', label: 'Navy'   },
  { value: '#ff0065', label: 'Pink'   },
  { value: '#00b0ff', label: 'Sky'    },
  { value: '#42db66', label: 'Green'  },
  { value: '#ffc709', label: 'Golden' },
  { value: '#f4f4f9', label: 'White'  },
  { value: '#0a0a14', label: 'Black'  },
]

const CANVAS_BG_GRADIENTS = [
  { value: 'linear-gradient(135deg,#000079 0%,#1a0035 100%)',                 label: 'Midnight' },
  { value: 'linear-gradient(135deg,#ff0065 0%,#ffc709 100%)',                 label: 'Sunset'   },
  { value: 'linear-gradient(135deg,#000079 0%,#00b0ff 100%)',                 label: 'Ocean'    },
  { value: 'linear-gradient(135deg,#000079 0%,#42db66 100%)',                 label: 'Forest'   },
  { value: 'linear-gradient(135deg,#42db66 0%,#00b0ff 50%,#000079 100%)',    label: 'Aurora'   },
  { value: 'linear-gradient(135deg,#ff0065 0%,#000079 100%)',                 label: 'Flame'    },
]

/** Migrate any legacy canvas table elements that stored cells/cellColors as
 *  nested string[][] (old format) to the flat string[] format.  Firestore
 *  doesn't support nested arrays, so all new data is already flat. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function migrateSlides(slides: Slide[]): Slide[] {
  return slides.map(s => {
    if (s.type !== 'canvas') return s
    const cs = s as CanvasSlide
    return {
      ...cs,
      elements: cs.elements.map(el => {
        if (el.kind !== 'table') return el
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const te = el as any
        const isNested = te.cells.length > 0 && Array.isArray(te.cells[0])
        if (!isNested) return el
        return {
          ...te,
          cells:      (te.cells as string[][]).flat(),
          cellColors: te.cellColors
            ? Array.isArray(te.cellColors[0])
              ? (te.cellColors as (string | null)[][]).flat()
              : te.cellColors
            : undefined,
        }
      }),
    }
  })
}

function makeCanvasWithLayout(layout: CanvasLayout): CanvasSlide {
  const base = { id: uid(), type: 'canvas' as const, bg: { type: 'color' as const, value: '#000079' } }
  switch (layout) {
    case 'title-only':
      return { ...base, elements: [
        { id: uid(), kind: 'text' as const, x: 10, y: 32, w: 80, h: 33,
          html: 'Click to add title', fontSize: 48, align: 'center' as const, color: '#ffffff' },
      ] }
    case 'title-body':
      return { ...base, elements: [
        { id: uid(), kind: 'text' as const, x: 8, y: 6, w: 84, h: 20,
          html: 'Slide Title', fontSize: 40, align: 'left' as const, color: '#ffffff' },
        { id: uid(), kind: 'text' as const, x: 8, y: 32, w: 84, h: 55,
          html: 'Body text — click to edit', fontSize: 20, align: 'left' as const, color: 'rgba(255,255,255,0.75)' },
      ] }
    case 'two-columns':
      return { ...base, elements: [
        { id: uid(), kind: 'text' as const, x: 8, y: 4, w: 84, h: 18,
          html: 'Slide Title', fontSize: 36, align: 'center' as const, color: '#ffffff' },
        { id: uid(), kind: 'text' as const, x: 5, y: 27, w: 43, h: 62,
          html: 'Left column', fontSize: 18, align: 'left' as const, color: 'rgba(255,255,255,0.85)' },
        { id: uid(), kind: 'text' as const, x: 52, y: 27, w: 43, h: 62,
          html: 'Right column', fontSize: 18, align: 'left' as const, color: 'rgba(255,255,255,0.85)' },
      ] }
    default: // blank
      return { ...base, elements: [] }
  }
}

/* ─────────────────────────────────────────────────────────────────────────
   Main page
   ───────────────────────────────────────────────────────────────────────── */

/** sessionStorage flag: this run of the show's results is already saved. */
const resultsSavedKey = (r: DeckResults) => `alaya-results-saved-${r.id}-${r.endedAt ?? ''}`

export default function Create() {
  const navigate = useNavigate()
  const location = useLocation()
  // Restore slides + title when returning from present mode
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const returnState  = (location.state as any) ?? {}
  const resumeCode   = returnState.sessionCode as string | undefined
  const deckFromState = returnState.deck as Deck | undefined   // loaded from My Decks

  const [slides, setSlides]         = useState<Slide[]>(
    migrateSlides(expandTestBlocks(deckFromState?.slides as Slide[] ?? returnState.slides ?? []) as Slide[]),
  )
  const [selectedId, setSelectedId] = useState<string | null>(
    (returnState.selectedSlideId as string | undefined)
      ?? (deckFromState?.slides?.[0] as any)?.id
      ?? returnState.slides?.[0]?.id
      ?? null,
  )
  const [showSorter, setShowSorter] = useState(false)
  const [deckTitle, setDeckTitle]   = useState(
    deckFromState?.title ?? returnState.deckTitle ?? 'Untitled session',
  )
  const [currentDeckId, setCurrentDeckId] = useState<string | undefined>(
    deckFromState?.id ?? (returnState.deckId as string | undefined),
  )
  const [isQuiz, setIsQuiz] = useState<boolean>(
    deckFromState?.isQuiz ?? (returnState.isQuiz as boolean | undefined) ?? false,
  )
  // True once the host switches Quiz mode off by hand — then marking correct
  // answers no longer switches it back on for this deck.
  const [quizAutoOff, setQuizAutoOff] = useState<boolean>(
    deckFromState?.quizAutoOff ?? (returnState.quizAutoOff as boolean | undefined) ?? false,
  )
  // Last live-poll results, either passed back from Present.tsx on session
  // end OR pre-loaded from My Decks via the navigate state. Saved alongside
  // the deck so the Results page can show them later.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const [lastResults, _setLastResults] = useState<DeckResults | undefined>(
    (returnState.lastResults as DeckResults | null | undefined) ?? undefined,
  )
  const [isImporting, setImporting] = useState(false)
  const [isStarting,  setStarting]  = useState(false)
  const [addMenuAfter, setAddMenu]  = useState<string | undefined>(undefined)
  const [layoutPicker, setLayoutPicker] = useState<{ afterId?: string } | null>(null)

  // Deck saving state
  const [storageBackend, setStorageBackend_] = useState<StorageBackend | null>(getStorageBackend)
  const [showSaveModal,  setShowSaveModal]   = useState(false)
  const [isSaving,       setIsSaving]        = useState(false)
  const [savedToast,     setSavedToast]      = useState(false)
  const [saveError,      setSaveError]       = useState<string | null>(null)
  const [sessionError,   setSessionError]    = useState<string | null>(null)
  // Share dropdown state
  const [shareMenuOpen, setShareMenuOpen] = useState(false)
  const [shareState,    setShareState]    = useState<'idle' | 'loading' | 'copied'>('idle')
  const [shareError,    setShareError]    = useState<string | null>(null)
  const shareMenuRef = useRef<HTMLDivElement>(null)
  // Share before the show: the deck's groups and settings, each group's
  // session, and how many people have answered
  const [prework, setPrework] = useState<DeckPrework>(EMPTY_PREWORK)
  const preworkRef = useRef(prework)
  preworkRef.current = prework
  const [groupSessions, setGroupSessions] = useState<Record<string, Session | null>>({})
  const [groupCounts, setGroupCounts] = useState<Record<string, { people: number; perSlide: Record<string, number> }>>({})
  const [showShareBefore, setShowShareBefore] = useState(false)
  const [showStartPick, setShowStartPick] = useState(false)
  const [startMenuOpen, setStartMenuOpen] = useState(false)
  const startMenuRef = useRef<HTMLDivElement>(null)
  // A question with answers from before the show, about to be deleted
  const [deleteAsk, setDeleteAsk] = useState<string | null>(null)
  const [stripCopied, setStripCopied] = useState(false)
  // "Saved 2 minutes ago" under the deck title
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(deckFromState?.updatedAt ?? null)
  const [, setClockTick] = useState(0)
  // Unsaved changes: every change counts up editRev; a save marks the count it wrote
  const editRevRef  = useRef(0)
  const savedRevRef = useRef(0)
  const [editRev,  setEditRev]  = useState(0)
  const [savedRev, setSavedRev] = useState(0)
  const [saveFailed, setSaveFailed] = useState(false)
  const unsaved = editRev > savedRev
  const saveState: SaveState = isSaving ? 'saving' : saveFailed ? 'failed' : unsaved || !currentDeckId ? 'unsaved' : 'saved'
  const mountedRef = useRef(true)
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false } }, [])
  // Auto-split toast — appears briefly after importing an HTML deck that
  // was detected as a multi-slide slideshow. Lets the user undo if the
  // detection was wrong (e.g. the file isn't actually a slideshow).
  const [autoSplitToast, setAutoSplitToast] = useState<{
    count: number; firstSlideId: string; splitSlideIds: string[]
  } | null>(null)
  // Large-HTML toast — warns when an imported HTML file exceeds the
  // ~1 MB Firestore document limit, which means it can't be saved to
  // the cloud (browser storage works for any size).
  const [largeHtmlToast, setLargeHtmlToast] = useState<{
    fileName: string; sizeKB: number
  } | null>(null)
  // Live quiz note under the top bar
  // 'auto'    → switched on by itself because a right answer was marked
  // 'on'      → switched on by hand
  // 'how'     → switch pressed with nothing live to score: how it works
  // 'off'     → switched off by itself: no live question has a right answer now
  // 'handOff' → switched off by hand: stays off for this deck
  const [quizOnToast, setQuizOnToast] = useState<'auto' | 'on' | 'how' | 'off' | 'handOff' | null>(null)
  // The Leaderboard slide auto-added with it, so "Turn off" can take it away again
  const autoLeaderboardId = useRef<string | null>(null)
  const [csvImportToast, setCsvImportToast] = useState<{ count: number; message?: string } | null>(null)
  // Self-paced test notes: "block added", "moved out of the block", …
  const [testToast, setTestToast] = useState<string | null>(null)
  // The test / survey block waiting for "keep or delete its questions?"
  const [removingBlock, setRemovingBlock] = useState<string | null>(null)
  // CSV import window: where the questions go
  const [csvModal, setCsvModal] = useState<{ dest: 'live' | BlockKind | 'ask'; headerId?: string } | null>(null)

  /* ── Undo / Redo history ─────────────────────────────────────────────── */
  type HistorySnap = { slides: Slide[]; selectedId: string | null }
  const undoStackRef = useRef<HistorySnap[]>([])
  const redoStackRef = useRef<HistorySnap[]>([])
  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)
  // Refs so pushHistory (stable, [] deps) always reads the latest values.
  const slidesRef     = useRef<Slide[]>(slides)
  const selectedIdRef = useRef<string | null>(selectedId)
  slidesRef.current = slides
  selectedIdRef.current = selectedId
  // The latest of everything a save writes, so a save never writes an older copy
  const deckTitleRef   = useRef(deckTitle);     deckTitleRef.current = deckTitle
  const isQuizRef      = useRef(isQuiz);        isQuizRef.current = isQuiz
  const quizAutoOffRef = useRef(quizAutoOff);   quizAutoOffRef.current = quizAutoOff
  const deckIdRef      = useRef(currentDeckId); deckIdRef.current = currentDeckId ?? deckIdRef.current

  const pushHistory = useCallback(() => {
    const MAX = 20
    undoStackRef.current = [
      ...undoStackRef.current.slice(-(MAX - 1)),
      { slides: JSON.parse(JSON.stringify(slidesRef.current)), selectedId: selectedIdRef.current },
    ]
    // Any new action clears the redo stack
    redoStackRef.current = []
    setCanUndo(true)
    setCanRedo(false)
  }, [])

  const undoSlides = useCallback(() => {
    if (!undoStackRef.current.length) return
    // Save current state to redo stack before reverting
    redoStackRef.current = [
      ...redoStackRef.current,
      { slides: JSON.parse(JSON.stringify(slidesRef.current)), selectedId: selectedIdRef.current },
    ]
    const snap = undoStackRef.current[undoStackRef.current.length - 1]
    undoStackRef.current = undoStackRef.current.slice(0, -1)
    setCanUndo(undoStackRef.current.length > 0)
    setCanRedo(true)
    setSlides(snap.slides)
    setSelectedId(snap.selectedId)
  }, [])

  const redoSlides = useCallback(() => {
    if (!redoStackRef.current.length) return
    // Save current state to undo stack before re-applying
    undoStackRef.current = [
      ...undoStackRef.current,
      { slides: JSON.parse(JSON.stringify(slidesRef.current)), selectedId: selectedIdRef.current },
    ]
    const snap = redoStackRef.current[redoStackRef.current.length - 1]
    redoStackRef.current = redoStackRef.current.slice(0, -1)
    setCanUndo(true)
    setCanRedo(redoStackRef.current.length > 0)
    setSlides(snap.slides)
    setSelectedId(snap.selectedId)
  }, [])

  // Ctrl/Cmd+Z → undo, Ctrl/Cmd+Shift+Z (or Ctrl+Y) → redo
  // Only fires when focus is NOT inside a text field (those use native text undo).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return
      const target = e.target as HTMLElement
      const inTextField =
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable
      if (inTextField) return

      if (e.key === 'z' && !e.shiftKey) { e.preventDefault(); undoSlides() }
      if ((e.key === 'z' && e.shiftKey) || e.key === 'y') { e.preventDefault(); redoSlides() }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [undoSlides, redoSlides])

  /**
   * Firebase restores auth state from storage asynchronously on page load.
   * Waiting here prevents a race where auth.currentUser is still null
   * in the first second after navigating to this page.
   */
  const waitForAuth = (): Promise<User | null> => {
    if (auth.currentUser) return Promise.resolve(auth.currentUser)
    return new Promise(resolve => {
      const timer = setTimeout(() => { unsub(); resolve(null) }, 4000)
      const unsub = onAuthStateChanged(auth, user => {
        clearTimeout(timer)
        unsub()
        resolve(user)
      })
    })
  }

  // One save at a time (two at once could each make a new deck). A save asked
  // for while one is running happens straight after it, with the latest
  // changes, so nothing typed during a save is left out.
  const pendingSaveRef = useRef<Promise<string | null> | null>(null)
  const queuedSaveRef  = useRef<Promise<string | null> | null>(null)
  // Slides a save put back with picture links: not a change by the user
  const quietSlidesRef = useRef<Slide[] | null>(null)
  const saveDeck = async (backend?: StorageBackend): Promise<string | null> => {
    const pending = pendingSaveRef.current
    if (pending) {
      if (!queuedSaveRef.current) {
        queuedSaveRef.current = pending.catch(() => null).then(() => {
          queuedSaveRef.current = null
          if (pendingSaveRef.current === pending) pendingSaveRef.current = null
          // Nothing changed while it saved: done
          if (editRevRef.current <= savedRevRef.current && deckIdRef.current) return deckIdRef.current
          return saveDeckRef.current(backend)
        })
      }
      return queuedSaveRef.current
    }
    const b = backend ?? storageBackend
    if (!b) { setShowSaveModal(true); return null }
    // What this save writes: the latest of everything, right now
    const rev          = editRevRef.current
    const slidesNow    = slidesRef.current
    const titleNow     = deckTitleRef.current
    const deckIdNow    = deckIdRef.current
    const quizNow      = isQuizRef.current
    const quizOffNow   = quizAutoOffRef.current
    const promise = (async (): Promise<string | null> => {
    setIsSaving(true)
    try {
      // Authenticate first so auth.currentUser?.uid is set before uploading images —
      // this ensures images land in the user's folder in Cloudinary.
      const needsAuthForCloud = b === 'cloud'
      if (needsAuthForCloud) {
        const existingUser = await waitForAuth()
        if (!existingUser) {
          await signInWithGoogle()
          setStorageBackend('cloud')
          setStorageBackend_('cloud')
        }
      }
      // If saving a NEW deck (no id yet), auto-disambiguate the title against existing decks.
      // Existing decks keep whatever title the user typed — no surprise renames on update.
      const finalTitle = deckIdNow
        ? titleNow
        : await getUniqueDeckTitle(titleNow || 'Untitled session', b, deckIdNow)
      if (!deckIdNow && finalTitle !== titleNow) {
        // Show the saved name — unless they've typed another one meanwhile
        setDeckTitle((t: string) => (t === titleNow ? finalTitle : t))
      }

      // Upload images after auth (user ID confirmed), then put the picture
      // links into the editor so they aren't uploaded again — only if nothing
      // was edited meanwhile, or that edit would be lost (the next save
      // uploads them instead).
      const userSlug = auth.currentUser?.email?.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '-')
                    ?? auth.currentUser?.uid
      const hadDataUrls = b === 'cloud' && slidesHaveDataUrls(slidesNow)
      const slidesToSave = b === 'cloud'
        ? await toCloudinarySlides(slidesNow, userSlug)
        : slidesNow
      if (hadDataUrls && slidesRef.current === slidesNow) {
        quietSlidesRef.current = slidesToSave
        setSlides(prev => (prev === slidesNow ? slidesToSave : prev))
      }

      const deck: Deck = {
        id:        deckIdNow ?? uid(),
        title:     finalTitle,
        slides:    slidesToSave as unknown[],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        ...(quizNow ? { isQuiz: true } : {}),
        ...(quizOffNow ? { quizAutoOff: true } : {}),
      }
      if (b === 'browser') {
        await browserSaveDeck(deck)
      } else {
        await cloudSaveDeck(deck)
      }
      deckIdRef.current = deck.id
      if (!deckIdNow) setCurrentDeckId(deck.id)
      // Persist the show's results too (separate doc / store), once —
      // later deck saves must not overwrite newer survey answers or a name
      // given on the Results page.
      if (lastResults && !sessionStorage.getItem(resultsSavedKey(lastResults))) {
        try {
          // Ending a resumed show saves the same session again: merge into it
          const prev = await getResults(b, deck.id, lastResults.id).catch(() => null)
          await saveResults(b, deck.id, prev ? mergeResults(prev, lastResults) : lastResults)
          // Mark this run's results as saved so re-mounting this page
          // (e.g. browser-back from /results) doesn't repeat the save.
          // Keyed by session id + end time so each Resume run still gets saved.
          sessionStorage.setItem(resultsSavedKey(lastResults), '1')
        } catch (e) {
          console.error('Saving results failed (deck still saved):', e)
          const msg = e instanceof Error ? e.message : 'Unknown error'
          setSaveError(`Results not saved: ${msg}`)
          setTimeout(() => setSaveError(null), 6000)
        }
      }
      if (!deckIdNow) {
        // Persist so remounts (browser-back from /results) reuse this deck
        if (lastResults?.sessionCode) {
          sessionStorage.setItem(`alaya-autosave-${lastResults.sessionCode}`, deck.id)
        }
      }
      savedRevRef.current = Math.max(savedRevRef.current, rev)
      setSavedRev(savedRevRef.current)
      setSaveFailed(false)
      setSavedToast(true)
      setLastSavedAt(deck.updatedAt)
      setTimeout(() => setSavedToast(false), 2500)
      // Coming back to the editor (Back, or refreshing the page) opens what
      // the page remembers — make that this saved copy, not the one it was
      // opened with
      if (mountedRef.current) {
        try {
          const st = window.history.state ?? {}
          window.history.replaceState({ ...st, usr: {
            ...(st.usr ?? {}),
            deck: { ...deck, title: deckTitleRef.current === titleNow ? finalTitle : deckTitleRef.current },
            deckId: deck.id, slides: undefined, deckTitle: undefined, isQuiz: undefined, quizAutoOff: undefined,
            selectedSlideId: selectedIdRef.current ?? undefined,
          } }, '')
        } catch { /* too big for the page's memory: Back shows the older copy */ }
      }
      // Links still collecting answers get the edited questions
      if (b === 'cloud' && preworkRef.current.groups.length) void syncOpenGroups(slidesToSave as Slide[])
      return deck.id
    } catch (err) {
      console.error('Save failed:', err)
      const msg = err instanceof Error ? err.message : 'Unknown error'
      setSaveFailed(true)
      setSaveError(`Save failed: ${msg}`)
      setTimeout(() => setSaveError(null), 5000)
      return null
    } finally {
      setIsSaving(false)
      setShowSaveModal(false)
    }
    })()
    pendingSaveRef.current = promise
    try { return await promise } finally { if (pendingSaveRef.current === promise) pendingSaveRef.current = null }
  }

  /** Saves any unsaved changes before leaving the editor. False if that failed. */
  const saveBeforeLeaving = async (): Promise<boolean> => {
    if (autoSaveTimerRef.current) { clearTimeout(autoSaveTimerRef.current); autoSaveTimerRef.current = null }
    const changed = editRevRef.current > savedRevRef.current
    if (!changed && !pendingSaveRef.current) return true
    if (!storageBackend) return !changed || window.confirm('This deck isn’t saved yet. Leave without saving it?')
    const id = await saveDeckRef.current(storageBackend)
    return id !== null
  }

  const handleChooseBrowser = () => {
    setStorageBackend('browser')
    setStorageBackend_('browser')
    saveDeck('browser')
  }

  const handleChooseCloud = async () => {
    setStorageBackend('cloud')
    setStorageBackend_('cloud')
    await saveDeck('cloud')
  }

  // Close share dropdown when clicking outside
  useEffect(() => {
    if (!shareMenuOpen) return
    const handler = (e: MouseEvent) => {
      if (shareMenuRef.current && !shareMenuRef.current.contains(e.target as Node)) {
        setShareMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [shareMenuOpen])

  // Share — auto-saves to cloud first so images land in Cloudinary, then creates a shareable link
  const handleCopyLink = async () => {
    setShareMenuOpen(false)
    setShareState('loading')
    setShareError(null)
    try {
      // Auto-save to cloud (uploads any data-URL images to Cloudinary, returns the deck ID)
      const savedId = await saveDeck('cloud')
      if (!savedId) { setShareState('idle'); return }
      // Re-process slides through toCloudinarySlides — cache means no re-upload,
      // just resolves any remaining data URLs to their cached Cloudinary https:// URLs
      const userSlug = auth.currentUser?.email?.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '-')
                    ?? auth.currentUser?.uid
      const processedSlides = await toCloudinarySlides(slides, userSlug)
      const shareDeck: Deck = {
        id:        savedId,
        title:     deckTitle,
        slides:    processedSlides as unknown[],
        createdAt: Date.now(),
        updatedAt: Date.now(),
        ...(isQuiz ? { isQuiz: true } : {}),
      }
      const shareId = await createSharedDeck(shareDeck)
      const url = `${window.location.origin}/shared/${shareId}`
      await navigator.clipboard.writeText(url)
      setShareState('copied')
      setTimeout(() => setShareState('idle'), 2200)
    } catch (err) {
      setShareState('idle')
      const msg = err instanceof Error ? err.message : 'Unknown error'
      setShareError(`Couldn't create link — ${msg}`)
      setTimeout(() => setShareError(null), 5000)
    }
  }

  // addMenuAfter = id of slide to insert after; undefined = menu closed

  const selectedSlide = slides.find(s => s.id === selectedId) ?? null

  /* ── Phone layout: a list of slides, then one slide at a time ───────── */

  const isPhone = useIsPhone()
  const [phoneView, setPhoneView] = useState<'list' | 'edit'>(
    returnState.phoneView === 'list' || returnState.phoneView === 'edit'
      ? returnState.phoneView
      : returnState.selectedSlideId ? 'edit' : 'list',
  )
  const [phoneSheet, setPhoneSheet] = useState<'more' | 'add' | null>(null)
  const [phoneReorder, setPhoneReorder] = useState(false)
  const [phonePreview, setPhonePreview] = useState<{ ids: string[]; startId: string | null } | null>(null)
  const phoneScrollRef = useRef<HTMLDivElement>(null)
  // Refresh and Back come back to the same screen
  useEffect(() => {
    try {
      const st = window.history.state ?? {}
      window.history.replaceState({ ...st, usr: { ...(st.usr ?? {}), phoneView } }, '')
    } catch { /* ignore */ }
  }, [phoneView])
  // The list shows a test or survey as one row; its questions open from the block
  const phoneNav = useMemo(() => {
    const ranges = testRanges(slides)
    const memberOf = testMembership(slides)
    const top = slides.filter(s => s.type !== 'testend' && !memberOf.has(s.id))
    return { ranges, memberOf, top }
  }, [slides])
  const phoneKey = selectedSlide?.type === 'testend' ? (selectedSlide as TestEndSlide).blockId : selectedId
  /** The test or survey the open question belongs to */
  const phoneBlock = phoneKey ? phoneNav.memberOf.get(phoneKey) : undefined
  /** Previous / Next go through the deck, or through a test's questions */
  const phoneSiblings = phoneBlock
    ? phoneNav.ranges.find(r => r.headerId === phoneBlock)?.memberIds ?? []
    : phoneNav.top.map(s => s.id)
  const phonePos = phoneKey ? phoneSiblings.indexOf(phoneKey) : -1
  const phoneGo = (id: string | undefined) => {
    if (!id) return
    setSelectedId(id)
    setPhoneView('edit')
    setPhoneReorder(false)
    phoneScrollRef.current?.scrollTo({ top: 0 })
  }
  // Nothing to edit (deleted, or an empty deck): back to the list
  useEffect(() => {
    if (isPhone && phoneView === 'edit' && !selectedSlide) setPhoneView('list')
  }, [isPhone, phoneView, selectedSlide])
  /** Moves a slide, or a whole test / survey, one place up or down the deck */
  const moveTopItem = (id: string, dir: -1 | 1) => {
    const list = slidesRef.current
    const ranges = testRanges(list)
    const units: Slide[][] = []
    for (let i = 0; i < list.length; i++) {
      const s = list[i]
      const r = s.type === 'testblock' ? ranges.find(x => x.headerId === s.id) : undefined
      if (r) { units.push(list.slice(r.start, r.end + 1)); i = r.end } else units.push([s])
    }
    const from = units.findIndex(u => u[0].id === id)
    const to = from + dir
    if (from < 0 || to < 0 || to >= units.length) return
    pushHistory()
    const next = [...units]
    ;[next[from], next[to]] = [next[to], next[from]]
    setSlides(next.flat())
  }
  /** Back: from a test question to its test, from a slide to the list, from the list to My Decks */
  const phoneBack = async () => {
    if (phoneView === 'edit') {
      if (phoneBlock) return phoneGo(phoneBlock)
      setPhoneView('list')
      return
    }
    // Save first; if that fails, ask before leaving the changes behind
    if (!(await saveBeforeLeaving()) && (!storageBackend || !window.confirm('Your latest changes couldn’t be saved. Leave anyway?'))) return
    navigate('/decks')
  }
  /** Adds a slide from the phone's Add sheet (at the end of the deck) and opens it */
  const phoneAdd = (add: () => void) => {
    add()
    setPhoneSheet(null)
    setPhoneReorder(false)
    setPhoneView('edit')
    requestAnimationFrame(() => phoneScrollRef.current?.scrollTo({ top: 0 }))
  }
  const canViewResults = !!currentDeckId || !!lastResults
  const openResults = async () => {
    if (!canViewResults) return
    // Save first, so coming back shows the latest
    if (!(await saveBeforeLeaving()) && (!storageBackend || !window.confirm('Your latest changes couldn’t be saved. Open Results anyway?'))) return
    const targetId = deckIdRef.current ?? await saveDeck() ?? undefined
    if (targetId) navigate(`/results/${targetId}`)
  }

  /* ── PDF import ─────────────────────────────────────────────────────── */

  const importFile = useCallback(async (file: File) => {
    setImporting(true)
    try {
      // ── Deck JSON import (.apulse.json) ─────────────────────────────────
      if (file.name.endsWith('.json') || file.name.endsWith('.apulse')) {
        try {
          const text   = await file.text()
          const data   = JSON.parse(text)
          if (!Array.isArray(data.slides)) throw new Error('invalid')
          // Regenerate IDs so imported slides never clash with existing ones
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const imported = (data.slides as any[]).map(s => ({ ...s, id: uid() })) as Slide[]
          if (data.title && typeof data.title === 'string') setDeckTitle(data.title)
          setSlides(prev => [...prev, ...imported])
          setSelectedId(prev => prev ?? imported[0]?.id ?? null)
        } catch {
          alert('Could not import deck — the file may be invalid or corrupted.')
        }
        return
      }

      // ── PDF: rasterise each page to a JPEG ─────────────────────────────
      if (file.type === 'application/pdf' || file.name.endsWith('.pdf')) {
        const buf = await file.arrayBuffer()
        const pdfjsLib = await getPdfjs()
        const pdf = await pdfjsLib.getDocument({ data: buf }).promise
        const newSlides: PdfSlide[] = []
        for (let p = 1; p <= pdf.numPages; p++) {
          const page     = await pdf.getPage(p)
          const viewport = page.getViewport({ scale: 2.0 })   // 1920×1080 for 16:9 slides
          const canvas   = document.createElement('canvas')
          canvas.width   = viewport.width
          canvas.height  = viewport.height
          const ctx      = canvas.getContext('2d')!
          await page.render({ canvas, canvasContext: ctx, viewport }).promise
          newSlides.push({ id: uid(), type: 'pdf', pageNum: p, imgUrl: canvas.toDataURL('image/jpeg', 0.92) })
        }
        setSlides(prev => [...prev, ...newSlides])
        setSelectedId(prev => prev ?? (newSlides[0]?.id ?? null))
        return
      }

      // ── Image: inline as-is ─────────────────────────────────────────────
      if (file.type.startsWith('image/')) {
        const imgUrl = await new Promise<string>((res, rej) => {
          const reader = new FileReader()
          reader.onload  = () => res(reader.result as string)
          reader.onerror = rej
          reader.readAsDataURL(file)
        })
        const slide: ImageSlide = { id: uid(), type: 'image', imgUrl, fileName: file.name }
        setSlides(prev => [...prev, slide])
        setSelectedId(prev => prev ?? slide.id)
        return
      }

      // ── Video: store as object URL (browser-only, not cloud-saveable) ──
      if (file.type.startsWith('video/')) {
        const videoUrl = URL.createObjectURL(file)
        const slide: VideoSlide = { id: uid(), type: 'video', videoUrl, videoType: file.type, fileName: file.name }
        setSlides(prev => [...prev, slide])
        setSelectedId(prev => prev ?? slide.id)
        return
      }

      // ── HTML: read as text, auto-detect internal slides, optionally split ──
      if (
        file.type === 'text/html' ||
        file.name.endsWith('.html') ||
        file.name.endsWith('.htm')
      ) {
        const html = await file.text()
        // Warn if the file is too big for Firestore's 1 MB cap. Browser
        // storage has no such limit so we surface the trade-off here
        // instead of letting save quietly fail later.
        const sizeKB = Math.round(html.length / 1024)
        if (sizeKB > 800) {
          setLargeHtmlToast({ fileName: file.name, sizeKB })
        }
        // Run the existing slide-count detector. If we find ≥ 2 slides we
        // automatically split into N Pulse slides so the presenter can
        // interleave questions/content between them without any extra
        // clicks. For non-slideshow HTML (no detectable slide markers) we
        // import as a single slide so interactive demos / infographics
        // aren't accidentally duplicated.
        const detected = detectHtmlSlideCount(html)
        if (detected !== null && detected >= 2) {
          const firstId = uid()
          const slides: HtmlSlide[] = Array.from({ length: detected }, (_, i) => ({
            id:         i === 0 ? firstId : uid(),
            type:       'html',
            html:       injectSlideNavigation(html, i),
            fileName:   file.name,
            slideIndex: i,
            slideTotal: detected,
          }))
          const splitSlideIds = slides.map(s => s.id)
          setSlides(prev => [...prev, ...slides])
          setSelectedId(prev => prev ?? firstId)
          setAutoSplitToast({ count: detected, firstSlideId: firstId, splitSlideIds })
          return
        }
        const slide: HtmlSlide = { id: uid(), type: 'html', html, fileName: file.name }
        setSlides(prev => [...prev, slide])
        setSelectedId(prev => prev ?? slide.id)
        return
      }
    } finally {
      setImporting(false)
    }
  }, [])

  /* ── CSV import ──────────────────────────────────────────────────────── */

  const importCsvSlides = useCallback((newSlides: QuestionSlide[], dest: 'live' | BlockKind = 'live', headerId?: string) => {
    pushHistory()
    if (dest === 'live') {
      setSlides(prev => [...prev, ...newSlides])
      setSelectedId(prev => prev ?? newSlides[0]?.id ?? null)
      setCsvImportToast({ count: newSlides.length })
      return
    }
    // Into a test or survey: every question goes inside the block (anything else right after it)
    const intoTest = newSlides.filter(isTestable)
    const outside  = newSlides.filter(q => !isTestable(q))
    setSlides(prev => {
      const ranges = testRanges(prev).filter(r => blockKind(prev[r.start]) === dest)
      const block = ranges.find(r => r.headerId === headerId) ?? ranges[0]
      if (!block) {
        // None yet: start one at the end of the deck
        const header: TestHeaderSlide = { id: uid(), type: 'testblock', ...(dest === 'survey' ? DEFAULT_SURVEY_SETTINGS : DEFAULT_TEST_SETTINGS) }
        const end: TestEndSlide = { id: uid(), type: 'testend', blockId: header.id }
        return [...prev, header, ...intoTest, end, ...outside]
      }
      return [...prev.slice(0, block.end), ...intoTest, prev[block.end], ...outside, ...prev.slice(block.end + 1)]
    })
    if (intoTest[0]) setSelectedId(intoTest[0].id)
    setCsvImportToast({
      count: intoTest.length,
      message: `${intoTest.length} question${intoTest.length !== 1 ? 's' : ''} added to the ${BLOCK_NAME[dest]}`
        + (outside.length ? ` · ${outside.length} other slide${outside.length !== 1 ? 's' : ''} added after the block` : ''),
    })
  }, [pushHistory])

  /* ── Slide mutation ─────────────────────────────────────────────────── */

  const addQuestion = useCallback((type: QType, afterId?: string) => {
    pushHistory()
    const slide = makeQuestion(type, isQuiz)
    setSlides(prev => {
      if (afterId === undefined) return [...prev, slide]
      const idx  = insertAfterIndex(prev, afterId)
      const next = [...prev]
      next.splice(idx + 1, 0, slide)
      return next
    })
    setSelectedId(slide.id)
    setAddMenu(undefined)
  }, [pushHistory, isQuiz])

  /** Removes a test / survey block, keeping its questions as live questions
   *  or deleting them with it. Undo brings everything back. */
  const removeBlock = useCallback((id: string, withQuestions: boolean) => {
    const target = slidesRef.current.find(s => s.id === id)
    const r = testRanges(slidesRef.current).find(x => x.headerId === id)
    if (!target || !r) return
    pushHistory()
    const kind = blockKind(target) === 'survey' ? 'Survey' : 'Test'
    const n = r.memberIds.length
    const qs = `${n} question${n !== 1 ? 's' : ''}`
    if (withQuestions) {
      const gone = new Set([id, ...r.memberIds, ...slidesRef.current.filter(s => s.type === 'testend' && (s as TestEndSlide).blockId === id).map(s => s.id)])
      const after = slidesRef.current.slice(r.end + 1).find(s => !gone.has(s.id)) ?? slidesRef.current.slice(0, r.start).reverse().find(s => !gone.has(s.id))
      setSlides(prev => prev.filter(s => !gone.has(s.id)))
      setSelectedId(after?.id ?? null)
      if (n) setTestToast(`${kind} block and its ${qs} deleted — Undo (↶ at the top) brings them back`)
    } else {
      setSlides(prev => prev.filter(s => s.id !== id && !(s.type === 'testend' && (s as TestEndSlide).blockId === id)))
      setSelectedId(r.memberIds[0] ?? null)
      if (n) setTestToast(`${kind} block removed — its ${n === 1 ? 'question is' : `${qs} are`} now live questions`)
    }
  }, [pushHistory])

  const deleteSlide = useCallback((id: string) => {
    const target = slidesRef.current.find(s => s.id === id)
    if (target?.type === 'testend') return
    if (target?.type === 'testblock') {
      // A block with questions: ask whether they go too
      const r = testRanges(slidesRef.current).find(x => x.headerId === id)
      if (r?.memberIds.length) { setRemovingBlock(id); return }
      removeBlock(id, false)
      return
    }
    pushHistory()
    setSlides(prev => {
      const next = prev.filter(s => s.id !== id)
      if (selectedId === id) {
        const idx = prev.findIndex(s => s.id === id)
        setSelectedId(next[Math.min(idx, next.length - 1)]?.id ?? null)
      }
      return next
    })
  }, [selectedId, pushHistory, removeBlock])

  const duplicateSlide = useCallback((id: string) => {
    const target = slidesRef.current.find(s => s.id === id)
    if (target?.type === 'testend') return
    pushHistory()
    const newId = uid()
    if (target?.type === 'testblock') {
      // Copy the whole block — header, questions and end — after the original
      setSlides(prev => {
        const r = testRanges(prev).find(x => x.headerId === id)
        if (!r) return prev
        const copy = JSON.parse(JSON.stringify(prev.slice(r.start, r.end + 1))) as Slide[]
        copy.forEach((s, i) => { s.id = i === 0 ? newId : uid() })
        ;(copy[copy.length - 1] as TestEndSlide).blockId = newId
        return [...prev.slice(0, r.end + 1), ...copy, ...prev.slice(r.end + 1)]
      })
      setSelectedId(newId)
      return
    }
    setSlides(prev => {
      const idx = prev.findIndex(s => s.id === id)
      if (idx === -1) return prev
      // Deep-copy via JSON so nested arrays (e.g. canvas elements) are independent
      const copy = JSON.parse(JSON.stringify({ ...prev[idx], id: newId })) as Slide
      const next = [...prev]
      next.splice(idx + 1, 0, copy)
      return next
    })
    setSelectedId(newId)
  }, [pushHistory])

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const updateSlide = useCallback((id: string, patch: any) => {
    setSlides(prev => prev.map(s => {
      if (s.id !== id || s.type === 'pdf' || s.type === 'image' || s.type === 'video') return s
      return { ...s, ...patch } as Slide
    }))
  }, [])

  const handleDragEnd = useCallback((event: DragEndEvent) => {
    const { active, over } = event
    if (!over || active.id === over.id) return
    const list = slidesRef.current
    const moving = list.find(s => s.id === active.id)
    if (!moving || moving.type === 'testend') return
    pushHistory()
    setSlides(prev => {
      const from = prev.findIndex(s => s.id === active.id)
      const to   = prev.findIndex(s => s.id === over.id)
      const ranges = testRanges(prev)
      // The unit being moved: a whole block, or one slide
      const own = moving.type === 'testblock' ? ranges.find(r => r.headerId === moving.id) : undefined
      const unitStart = own ? own.start : from
      const unitEnd   = own ? own.end   : from
      // Dropping onto a block (or a collapsed block's header) lands before or after
      // the whole block — never inside it — when moving a block or passing a folded one
      const overRange = ranges.find(r => to >= r.start && to <= r.end && r.headerId !== own?.headerId)
      const overHeader = prev[to] as TestHeaderSlide
      const jumpWholeBlock = overRange && (own || (overHeader.type === 'testblock' && overHeader.collapsed))
      const unit = prev.slice(unitStart, unitEnd + 1)
      const rest = [...prev.slice(0, unitStart), ...prev.slice(unitEnd + 1)]
      let at: number
      if (jumpWholeBlock && overRange) {
        const anchor = to > from ? overRange.end : overRange.start
        const anchorId = prev[anchor].id
        const ai = rest.findIndex(s => s.id === anchorId)
        at = to > from ? ai + 1 : ai
      } else {
        const overId = prev[to].id
        const oi = rest.findIndex(s => s.id === overId)
        at = to > from ? oi + 1 : oi
      }
      if (own && !jumpWholeBlock) {
        // A block dropped on a plain slide: keep it as one piece around that slide
        return [...rest.slice(0, at), ...unit, ...rest.slice(at)]
      }
      if (!own && !jumpWholeBlock) return arrayMove(prev, from, to)
      return [...rest.slice(0, at), ...unit, ...rest.slice(at)]
    })
  }, [pushHistory])

  // Keep test blocks valid after any change (drag, undo, import, paste…):
  // only questions can sit inside a block; anything else moves to just after it.
  useEffect(() => {
    const { slides: fixed, movedOut } = normalizeTestBlocks(slides)
    if (fixed === slides) return
    setSlides(fixed as Slide[])
    if (movedOut.length) {
      setTestToast(movedOut.length === 1
        ? 'Only questions can go in a self-paced test or survey — that slide was placed just after the block'
        : `Only questions can go in a self-paced test or survey — ${movedOut.length} slides were placed just after the block`)
    }
  }, [slides])

  // Auto-dismiss test notes
  useEffect(() => {
    if (!testToast) return
    const id = window.setTimeout(() => setTestToast(null), 9000)
    return () => window.clearTimeout(id)
  }, [testToast])

  /* ── Self-paced test blocks ─────────────────────────────────────────── */

  const addTestBlock = useCallback((afterId?: string, kind: BlockKind = 'test') => {
    pushHistory()
    const header: TestHeaderSlide = { id: uid(), type: 'testblock', ...(kind === 'survey' ? DEFAULT_SURVEY_SETTINGS : DEFAULT_TEST_SETTINGS) }
    const end: TestEndSlide = { id: uid(), type: 'testend', blockId: header.id }
    setSlides(prev => {
      // Never inside another block — after it instead
      let idx = afterId === undefined ? prev.length - 1 : prev.findIndex(s => s.id === afterId)
      const inBlock = testRanges(prev).find(r => idx >= r.start && idx < r.end)
      if (inBlock) idx = inBlock.end
      const next = [...prev]
      next.splice(idx + 1, 0, header, end)
      return next
    })
    setSelectedId(header.id)
    setAddMenu(undefined)
    setTestToast(kind === 'survey'
      ? 'Survey added. Give it a title, then add questions — or import a CSV.'
      : 'Self-paced test block added. It scores itself: no need to turn on Live quiz.')
  }, [pushHistory])
  const addSurveyBlock = useCallback((afterId?: string) => addTestBlock(afterId, 'survey'), [addTestBlock])

  const addTestQuestion = useCallback((headerId: string, type: QType = 'mcq') => {
    pushHistory()
    const q = makeQuestion(type, false)
    setSlides(prev => {
      const r = testRanges(prev).find(x => x.headerId === headerId)
      if (!r) return prev
      const next = prev.map(s => s.id === headerId ? { ...s, collapsed: false } as Slide : s)
      next.splice(r.end, 0, q)
      return next
    })
    setSelectedId(q.id)
  }, [pushHistory])

  const moveIntoTest = useCallback((headerId: string, ids: string[]) => {
    if (!ids.length) return
    pushHistory()
    setSlides(prev => {
      const picked = prev.filter(s => ids.includes(s.id))
      const rest = prev.filter(s => !ids.includes(s.id))
      const endAt = rest.findIndex(s => s.type === 'testend' && (s as TestEndSlide).blockId === headerId)
      if (endAt < 0) return prev
      return [...rest.slice(0, endAt), ...picked, ...rest.slice(endAt)]
    })
  }, [pushHistory])

  const toggleTestCollapsed = useCallback((headerId: string) => {
    setSlides(prev => prev.map(s => s.id === headerId ? { ...s, collapsed: !(s as TestHeaderSlide).collapsed } as Slide : s))
  }, [])

  const addContent = useCallback((template: ContentTemplate, afterId?: string) => {
    pushHistory()
    const slide = makeContent(template)
    setSlides(prev => {
      if (afterId === undefined) return [...prev, slide]
      const idx  = insertAfterIndex(prev, afterId)
      const next = [...prev]
      next.splice(idx + 1, 0, slide)
      return next
    })
    setSelectedId(slide.id)
    setAddMenu(undefined)
  }, [pushHistory])

  // Opens the layout picker; actual canvas insertion happens in doAddCanvas
  const requestCanvas = useCallback((afterId?: string) => {
    setLayoutPicker({ afterId })
    setAddMenu(undefined)
  }, [])

  const doAddCanvas = useCallback((layout: CanvasLayout, afterId?: string) => {
    pushHistory()
    const slide = makeCanvasWithLayout(layout)
    setSlides(prev => {
      if (afterId === undefined) return [...prev, slide]
      const idx  = insertAfterIndex(prev, afterId)
      const next = [...prev]
      next.splice(idx + 1, 0, slide)
      return next
    })
    setSelectedId(slide.id)
    setLayoutPicker(null)
  }, [pushHistory])

  const addLeaderboard = useCallback((afterId?: string) => {
    const slide: LeaderboardSlide = { id: uid(), type: 'leaderboard' }
    setSlides(prev => {
      if (afterId === undefined) return [...prev, slide]
      const idx  = insertAfterIndex(prev, afterId)
      const next = [...prev]
      next.splice(idx + 1, 0, slide)
      return next
    })
    setSelectedId(slide.id)
    setAddMenu(undefined)
  }, [])

  /* ── Quiz mode on / off ─────────────────────────────────────────────── */

  // `auto` = switched on because a correct answer was marked, not by hand.
  const turnQuizOn = (auto: boolean) => {
    // Nothing live to score yet: explain instead of switching on an empty quiz.
    // Pressing the switch still means "make this a quiz", so marking a right
    // answer later turns it on.
    if (liveScoredMcqs(slides).length === 0) {
      setQuizAutoOff(false)
      setQuizOnToast('how')
      return
    }
    setSlides(prev => {
      // 30 s default on every live MCQ without a timer — speed points need one
      const inTest = testMembership(prev)
      const timed = prev.map(s => s.type === 'mcq' && !inTest.has(s.id) && !(s as QuestionSlide).timer ? { ...s, timer: 30 } : s)
      const next  = withLeaderboard(timed)
      const added = next.find(s => s.type === 'leaderboard' && !timed.some(t => t.id === s.id))
      autoLeaderboardId.current = added?.id ?? null
      return next
    })
    setIsQuiz(true)
    setQuizAutoOff(false)
    setQuizOnToast(auto ? 'auto' : 'on')
  }

  /** Off. By hand (`byHand`) it stays off for this deck — right answers are
   *  still revealed, without points. By itself when nothing live is scored. */
  const turnQuizOff = (byHand = true, announce = true) => {
    // Take away the leaderboard we added ourselves, but never one the host made
    const lbId = autoLeaderboardId.current
    if (lbId) setSlides(prev => prev.filter(s => s.id !== lbId))
    autoLeaderboardId.current = null
    setIsQuiz(false)
    if (byHand) setQuizAutoOff(true)
    setQuizOnToast(!announce ? null : byHand ? 'handOff' : 'off')
  }

  // Live quiz follows the deck: on when a live question (not one in a
  // self-paced test) has a right answer marked, off when none has — unless
  // the host turned it off by hand for this deck.
  const openedSlidesRef = useRef(slides)
  useEffect(() => {
    const scored = liveScoredMcqs(slides).length > 0
    // Opening a deck that was a quiz with nothing to score: quietly off
    if (isQuiz && !scored) return turnQuizOff(false, slides !== openedSlidesRef.current)
    if (isQuiz || quizAutoOff || !scored) return
    turnQuizOn(true)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slides, isQuiz, quizAutoOff])

  // Undo an auto-split that happened during import — collapse the N
  // split slides back into a single unsplit HTML slide. Used when the
  // detection was wrong (file isn't actually a slideshow).
  const undoAutoSplit = useCallback(() => {
    if (!autoSplitToast) return
    const { firstSlideId, splitSlideIds } = autoSplitToast
    const removeSet = new Set(splitSlideIds.filter(id => id !== firstSlideId))
    setSlides(prev => prev
      .filter(s => !removeSet.has(s.id))
      .map(s => {
        if (s.id !== firstSlideId) return s
        // Strip the split metadata so it behaves as an unsplit slide
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { slideIndex: _i, slideTotal: _t, ...rest } = s as HtmlSlide
        return rest as Slide
      }))
    setSelectedId(firstSlideId)
    setAutoSplitToast(null)
  }, [autoSplitToast])

  // Auto-dismiss the toast after ~10 seconds
  useEffect(() => {
    if (!autoSplitToast) return
    const id = window.setTimeout(() => setAutoSplitToast(null), 10000)
    return () => window.clearTimeout(id)
  }, [autoSplitToast])

  // Auto-dismiss the large-HTML warning after ~15 seconds (longer than
  // the split toast — this one needs a real read).
  useEffect(() => {
    if (!largeHtmlToast) return
    const id = window.setTimeout(() => setLargeHtmlToast(null), 15000)
    return () => window.clearTimeout(id)
  }, [largeHtmlToast])

  // Auto-dismiss the quiz-on toast after 8 seconds
  useEffect(() => {
    if (!quizOnToast) return
    const id = window.setTimeout(() => setQuizOnToast(null), 8000)
    return () => window.clearTimeout(id)
  }, [quizOnToast])

  // Auto-dismiss the CSV import toast after 10 seconds
  useEffect(() => {
    if (!csvImportToast) return
    const id = window.setTimeout(() => setCsvImportToast(null), 10000)
    return () => window.clearTimeout(id)
  }, [csvImportToast])

  // ── Auto-save results when the user returns from a session ──────────
  // When `lastResults` arrives via router state (set by Present.tsx on
  // session end), persist it without making the user click Save. If no
  // storage backend has been picked yet, open the storage modal so the
  // user is prompted exactly once. The ref guards against repeating the
  // save when React re-renders.
  const autoSavedResultsRef = useRef<DeckResults | undefined>(undefined)
  useEffect(() => {
    if (!lastResults) return

    // Results for this session were already saved on a previous mount
    // (e.g. browser-back from /results page) — don't repeat the save.
    if (sessionStorage.getItem(resultsSavedKey(lastResults))) {
      autoSavedResultsRef.current = lastResults
      if (!currentDeckId) {
        const cachedDeckId = sessionStorage.getItem(`alaya-autosave-${lastResults.sessionCode}`)
        if (cachedDeckId) setCurrentDeckId(cachedDeckId)
      }
      return
    }

    // When Create remounts (e.g. browser-back from /results page), the ref
    // resets to undefined but the session was already saved. Check sessionStorage
    // first so we reuse the existing deck instead of creating a duplicate.
    if (lastResults.sessionCode && !currentDeckId) {
      const cached = sessionStorage.getItem(`alaya-autosave-${lastResults.sessionCode}`)
      if (cached) {
        setCurrentDeckId(cached)
        autoSavedResultsRef.current = lastResults
        return
      }
    }

    if (autoSavedResultsRef.current === lastResults) return  // already handled
    autoSavedResultsRef.current = lastResults

    if (storageBackend) {
      saveDeck(storageBackend).catch(() => { /* shown via saveError */ })
    } else {
      setShowSaveModal(true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lastResults, storageBackend])

  // ── Auto-save on change (2 s after the last change) ─────────────────
  // Every change to the slides, the title or Live quiz counts as unsaved
  // until a save writes it. Saves by itself only when a storage place is
  // already chosen — the save window never pops up mid-edit. Opening a deck
  // isn't a change, so it isn't saved again for nothing.
  const autoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const seenRef = useRef({ slides, deckTitle, isQuiz, quizAutoOff })
  useEffect(() => {
    const seen = seenRef.current
    if (seen.slides === slides && seen.deckTitle === deckTitle && seen.isQuiz === isQuiz && seen.quizAutoOff === quizAutoOff) return
    seenRef.current = { slides, deckTitle, isQuiz, quizAutoOff }
    // A save putting picture links in isn't an edit
    if (quietSlidesRef.current === slides && seen.deckTitle === deckTitle && seen.isQuiz === isQuiz && seen.quizAutoOff === quizAutoOff) {
      quietSlidesRef.current = null
      return
    }
    editRevRef.current += 1
    setEditRev(editRevRef.current)
    if (!storageBackend || slides.length === 0) return
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current)
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = null
      saveDeckRef.current(storageBackend).catch(() => { /* shown via saveError state */ })
    }, 2000)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slides, deckTitle, isQuiz, quizAutoOff])
  useEffect(() => () => { if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current) }, [])

  // Closing the tab or reloading with unsaved changes: the browser asks first
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (editRevRef.current > savedRevRef.current || pendingSaveRef.current) { e.preventDefault(); e.returnValue = '' }
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  // Split a single HTML slide into N slides — each pointing at a different
  // internal slide of the source HTML deck (hash navigation: #/0, #/1, …).
  // Works with reveal.js, impress.js, and any framework that listens to hashchange.
  const splitHtmlSlide = useCallback((id: string, count: number) => {
    if (count < 2) return
    setSlides(prev => {
      const idx = prev.findIndex(s => s.id === id)
      if (idx < 0) return prev
      const orig = prev[idx] as HtmlSlide
      if (orig.type !== 'html') return prev
      const split: HtmlSlide[] = Array.from({ length: count }, (_, i) => ({
        ...orig,
        id:         i === 0 ? orig.id : uid(),
        slideIndex: i,
        slideTotal: count,
      }))
      const next = [...prev]
      next.splice(idx, 1, ...split)
      return next
    })
  }, [])

  // Live audience count — only when a session is active (resumeCode exists)
  const [viewerCount, setViewerCount] = useState(0)
  useEffect(() => {
    if (!resumeCode) return
    return subscribeToViewerCount(resumeCode, setViewerCount)
  }, [resumeCode])

  // When returning from Present.tsx, scroll the previously-selected slide into view
  useEffect(() => {
    if (!selectedId) return
    // Small delay lets the sidebar render its list first
    const t = setTimeout(() => {
      const el = document.querySelector(`[data-slide-id="${selectedId}"]`)
      el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }, 120)
    return () => clearTimeout(t)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []) // Run once on mount only

  // Scroll selected slide into view on every selection change (e.g. navigating from Slide Overview)
  useEffect(() => {
    if (!selectedId) return
    const el = document.querySelector(`[data-slide-id="${selectedId}"]`)
    el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [selectedId])

  /** Show slides (test blocks collapsed) and where the selected slide lands in them. */
  const toShow = (list: Slide[]) => {
    const show = collapseTestBlocks(list)
    const inTest = testMembership(list)
    const sel = list.find(s => s.id === selectedId)
    const key = sel?.type === 'testend' ? (sel as TestEndSlide).blockId : inTest.get(selectedId ?? '') ?? selectedId
    return { show, startSlide: Math.max(0, show.findIndex(s => s.id === key)) }
  }

  /** Stops the show starting while a test block can't run, and says why. */
  const blockedByTest = () => {
    const problem = testProblems(slides)[0]
    if (!problem) return false
    setSelectedId(problem.slideId)
    setSessionError(problem.message)
    setTimeout(() => setSessionError(null), 8000)
    return true
  }

  const startSession = async () => {
    if (slides.length === 0 || isStarting) return
    if (blockedByTest()) return
    setStarting(true)
    setSessionError(null)
    try {
      if (storageBackend) await saveBeforeLeaving()
      // Upload any base64 images (PDF/question/content/canvas) to Cloudinary FIRST.
      // The session doc has a hard 1 MB Firestore limit, so we must store short
      // https:// URLs — never raw base64 — or large images silently break.
      const userSlug = auth.currentUser?.email?.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '-')
                    ?? auth.currentUser?.uid
      // A quiz always gets its leaderboard, even if it was removed or never added
      const cloudSlides = await toCloudinarySlides(isQuiz ? withLeaderboard(slides) : slides, userSlug)
      setSlides(cloudSlides) // lock cloud URLs into the editor so we don't re-upload
      // Start from whichever slide is currently selected in the panel
      const { show, startSlide } = toShow(cloudSlides)
      // The deck's id goes on the show, so Results can find its answers even if it's left without ending
      const code = await createSession(deckTitle, show, isQuiz, deckIdRef.current ? { deckId: deckIdRef.current } : undefined)
      navigate(`/present/${code}`, { state: { slides: show, deckTitle: deckTitleRef.current, sessionCode: code, startSlide, deckId: deckIdRef.current, isQuiz, quizAutoOff } })
    } catch (err) {
      console.error('Failed to start session:', err)
      const msg = err instanceof Error ? err.message : 'Unknown error'
      setSessionError(`Couldn't start session: ${msg}`)
      setTimeout(() => setSessionError(null), 8000)
      setStarting(false)
    }
  }

  /* ── Share before the show ──────────────────────────────────────── */

  // The deck's groups live next to the deck in the account
  useEffect(() => {
    if (!currentDeckId || storageBackend !== 'cloud') return
    let cancelled = false
    waitForAuth()
      .then(u => (u ? loadDeckPrework(currentDeckId) : null))
      .then(p => { if (!cancelled && p) setPrework(p) })
      .catch(e => console.warn('Could not load the before-the-show groups:', e))
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentDeckId, storageBackend])

  // Each group's session and answer count, live
  const groupCodes = prework.groups.map(g => g.code).join(',')
  useEffect(() => {
    const codes = groupCodes ? groupCodes.split(',') : []
    const offs = codes.flatMap(code => [
      subscribeToSession(code, s => setGroupSessions(prev => ({ ...prev, [code]: s }))),
      subscribePreworkCounts(code, c => setGroupCounts(prev => ({ ...prev, [code]: c }))),
    ])
    return () => offs.forEach(off => off())
  }, [groupCodes])

  // Keeps "Saved 2 minutes ago" current
  useEffect(() => {
    const t = setInterval(() => setClockTick(n => n + 1), 30000)
    return () => clearInterval(t)
  }, [])

  // Ctrl+S saves, wherever the cursor is
  const saveDeckRef = useRef(saveDeck)
  saveDeckRef.current = saveDeck
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) { e.preventDefault(); void saveDeckRef.current() }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Close the Start Show menu when clicking elsewhere
  useEffect(() => {
    if (!startMenuOpen) return
    const h = (e: MouseEvent) => { if (startMenuRef.current && !startMenuRef.current.contains(e.target as Node)) setStartMenuOpen(false) }
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [startMenuOpen])

  const perSlideAnswers = useMemo(() => {
    const m: Record<string, number> = {}
    for (const c of Object.values(groupCounts)) for (const [k, v] of Object.entries(c.perSlide)) m[k] = (m[k] ?? 0) + v
    return m
  }, [groupCounts])
  const preworkPeople = prework.groups.reduce((n, g) => n + (groupCounts[g.code]?.people ?? 0), 0)
  const preworkBlocked = storageBackend === 'browser'
    ? 'Share before the show needs the deck saved to your account, so another computer on the day still knows your groups. Your decks are saved in this browser only at the moment.'
    : null

  /** The deck as a running show needs it (pictures uploaded, blocks folded). */
  const showSlidesNow = async (list: Slide[] = slides) => {
    const userSlug = auth.currentUser?.email?.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '-') ?? auth.currentUser?.uid
    const cloudSlides = await toCloudinarySlides(isQuiz ? withLeaderboard(list) : list, userSlug)
    return collapseTestBlocks(cloudSlides)
  }

  /** Links still collecting answers get the current questions and settings. */
  async function syncOpenGroups(list?: Slide[], settings: DeckPrework = preworkRef.current) {
    const live = settings.groups.filter(g => groupSessions[g.code]?.status === 'prework')
    const others = settings.groups.filter(g => groupSessions[g.code] && groupSessions[g.code]!.status !== 'prework' && groupSessions[g.code]!.status !== 'ended')
    if (!live.length && !others.length) return
    try {
      const show = live.length ? await showSlidesNow(list) : []
      await Promise.all([
        ...live.map(g => syncGroupSession(g.code, show, isQuiz, settings, true)),
        ...others.map(g => syncGroupSession(g.code, [], isQuiz, settings, false)),
      ])
    } catch (e) { console.warn('Could not update the before-the-show links:', e) }
  }

  const keepPrework = async (next: DeckPrework, deckId = currentDeckId) => {
    setPrework(next)
    // Kept in the account only (a deck saved in this browser can't have groups)
    if (deckId && storageBackend !== 'browser' && auth.currentUser) await saveDeckPrework(deckId, next)
  }

  const preworkSettings = async (patch: Partial<Pick<DeckPrework, 'slideIds' | 'askNames' | 'duringShow'>>) => {
    const next = { ...preworkRef.current, ...patch }
    preworkRef.current = next
    try {
      await keepPrework(next)
      await syncOpenGroups(undefined, next)
    } catch (e) {
      console.error('Could not save the before-the-show settings:', e)
      setSaveError('Couldn’t save that change — check you’re signed in.')
      setTimeout(() => setSaveError(null), 6000)
    }
  }

  const addPreworkGroup = async (d: GroupDraft) => {
    const deckId = currentDeckId ?? await saveDeck('cloud')
    if (!deckId) throw new Error('Save the deck to your account first, then try again.')
    const show = await showSlidesNow()
    const settings = preworkRef.current
    const code = await createGroupSession(deckTitle, show, isQuiz, settings, d)
    const g: PreworkGroup = {
      id: uid(), code, name: d.name, closeMode: d.closeMode, createdAt: Date.now(),
      ...(d.sessionDate ? { sessionDate: d.sessionDate } : {}),
      ...(d.closeMode === 'date' && d.closeAt ? { closeAt: d.closeAt } : {}),
    }
    await keepPrework({ ...settings, groups: [...settings.groups, g] }, deckId)
  }

  /** Survey blocks in the link (they close and open with it). */
  const linkSurveyIds = () => slides
    .filter(x => x.type === 'testblock' && isSurvey(x as TestHeaderSlide) && preworkRef.current.slideIds.includes(x.id))
    .map(x => x.id)

  const updatePreworkGroup = async (g: PreworkGroup, patch: Partial<GroupDraft>) => {
    const ng: PreworkGroup = { ...g, ...patch }
    if (ng.closeMode !== 'date') delete ng.closeAt
    const settings = preworkRef.current
    await keepPrework({ ...settings, groups: settings.groups.map(x => (x.id === g.id ? ng : x)) })
    await updateGroupSession(g.code, {
      groupName: ng.name, label: ng.name, closeMode: ng.closeMode, closeAt: ng.closeMode === 'date' ? ng.closeAt ?? null : null,
      ...(patch.sessionDate !== undefined ? { sessionDate: patch.sessionDate ?? null } : {}),
    }, groupSessions[g.code]?.status === 'prework' || 'closeMode' in patch ? linkSurveyIds() : [])
  }

  const closePreworkGroup = async (g: PreworkGroup, closed: boolean) => {
    // Opening again after the show started, or after its closing date:
    // it stays open until closed by hand
    const reopenByHand = !closed && (
      (g.closeMode === 'show' && groupSessions[g.code]?.status !== 'prework') ||
      (g.closeMode === 'date' && !!g.closeAt && g.closeAt <= Date.now()))
    if (reopenByHand) {
      const settings = preworkRef.current
      await keepPrework({ ...settings, groups: settings.groups.map(x => (x.id === g.id ? { ...x, closeMode: 'manual' as const, closeAt: undefined } : x)) })
    }
    await updateGroupSession(g.code, { closed, ...(reopenByHand ? { closeMode: 'manual' as const, closeAt: null } : {}) }, linkSurveyIds())
  }

  const removePreworkGroup = async (g: PreworkGroup, label: string) => {
    if (currentDeckId) await savePreworkResults('cloud', currentDeckId, g.code, label).catch(e => console.warn('Could not save the group to Results:', e))
    await updateGroupSession(g.code, { closed: true }, linkSurveyIds()).catch(() => { /* already gone */ })
    const settings = preworkRef.current
    await keepPrework({ ...settings, groups: settings.groups.filter(x => x.id !== g.id) })
  }

  /** The show for one group: same join code, its answers already on the slides. */
  const startGroup = async (g: PreworkGroup) => {
    setShowStartPick(false); setStartMenuOpen(false)
    if (slides.length === 0 || isStarting) return
    if (blockedByTest()) return
    setStarting(true)
    setSessionError(null)
    try {
      if (storageBackend) await saveBeforeLeaving()
      const userSlug = auth.currentUser?.email?.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '-') ?? auth.currentUser?.uid
      const cloudSlides = await toCloudinarySlides(isQuiz ? withLeaderboard(slides) : slides, userSlug)
      setSlides(cloudSlides)
      const { show, startSlide } = toShow(cloudSlides)
      await updateSessionSlides(g.code, show, isQuiz)
      await clearTimer(g.code).catch(() => { /* none running */ })
      const current = groupSessions[g.code]?.prework
      const sp: SessionPrework = {
        ...(current ?? { askNames: prework.askNames, closeMode: g.closeMode, closeAt: g.closeAt ?? null, groupName: g.name }),
        slideIds: prework.slideIds, duringShow: prework.duringShow,
      }
      const surveyIds = show.filter(x => x.type === 'testblock' && isSurvey(x as TestHeaderSlide) && prework.slideIds.includes(x.id)).map(x => x.id)
      await startGroupShow(g.code, sp, surveyIds)
      await updateSessionState(g.code, startSlide, 'question')
      navigate(`/present/${g.code}`, { state: { slides: show, deckTitle: deckTitleRef.current, sessionCode: g.code, startSlide, deckId: deckIdRef.current, isQuiz, quizAutoOff } })
    } catch (err) {
      console.error('Failed to start the group’s show:', err)
      const msg = err instanceof Error ? err.message : 'Unknown error'
      setSessionError(`Couldn't start the show: ${msg}`)
      setTimeout(() => setSessionError(null), 8000)
      setStarting(false)
    }
  }

  /** The deck full screen as in a show: no session, no code, nothing saved. */
  const startPreview = async (opts?: { fromStart?: boolean }) => {
    setStartMenuOpen(false)
    if (slides.length === 0) return
    if (storageBackend) await saveBeforeLeaving()
    const { show, startSlide: here } = toShow(isQuiz ? withLeaderboard(slides) : slides)
    const startSlide = opts?.fromStart === true ? 0 : here
    navigate('/present/preview', { state: { slides: show, deckTitle: deckTitleRef.current, startSlide, deckId: deckIdRef.current, isQuiz, quizAutoOff, preview: true, returnSessionCode: resumeCode } })
  }

  /** The pink button: carry on, ask which group, or start a new show. */
  const startMain = () => {
    if (resumeCode) return void resumeSession()
    if (prework.groups.length) return setShowStartPick(true)
    void startSession()
  }

  /** Deleting a question people already answered before the show asks first. */
  const requestDeleteSlide = (id: string) => {
    if ((perSlideAnswers[id] ?? 0) > 0) setDeleteAsk(id)
    else deleteSlide(id)
  }

  const copyStripLink = async (code: string) => {
    try { await navigator.clipboard.writeText(preworkLink(code)); setStripCopied(true); setTimeout(() => setStripCopied(false), 2000) } catch { /* ignore */ }
  }

  // Resume an existing session — resumes from the currently selected slide.
  // Also resyncs the Firestore slides array so the audience always sees the
  // correct slide even if the deck was edited since the last session start.
  const resumeSession = async () => {
    if (!resumeCode || isStarting) return
    if (blockedByTest()) return
    setStarting(true)
    setSessionError(null)
    try {
      if (storageBackend) await saveBeforeLeaving()
      // Upload base64 images to Cloudinary first (1 MB Firestore doc limit).
      const userSlug = auth.currentUser?.email?.split('@')[0].toLowerCase().replace(/[^a-z0-9]/g, '-')
                    ?? auth.currentUser?.uid
      const cloudSlides = await toCloudinarySlides(isQuiz ? withLeaderboard(slides) : slides, userSlug)
      setSlides(cloudSlides)
      const { show, startSlide } = toShow(cloudSlides)
      // Resync slides first so audience index matches presenter's deck
      await updateSessionSlides(resumeCode, show, isQuiz, deckIdRef.current ?? undefined)
      // A countdown left from before the show ended must not reappear on phones
      await clearTimer(resumeCode).catch(() => { /* none running */ })
      await updateSessionState(resumeCode, startSlide, 'question')
      navigate(`/present/${resumeCode}`, { state: { slides: show, deckTitle: deckTitleRef.current, sessionCode: resumeCode, startSlide, deckId: deckIdRef.current, isQuiz, quizAutoOff } })
    } catch (err) {
      console.error('Failed to resume session:', err)
      const msg = err instanceof Error ? err.message : 'Unknown error'
      setSessionError(`Couldn't resume session: ${msg}`)
      setTimeout(() => setSessionError(null), 8000)
      setStarting(false)
    }
  }

  /* ── Render ─────────────────────────────────────────────────────────── */

  // The open slide's editor — beside the slide list on a laptop, full screen on a phone
  const editorBody = (
    <>
    {selectedSlide && (perSlideAnswers[selectedSlide.id] ?? 0) > 0 && (
      <div className="mx-5 mt-4 flex items-start gap-2.5 rounded-xl border border-golden-sun/50 bg-golden-sun/10 px-4 py-2.5 text-sm text-midnight-sky-800">
        <Clock className="mt-0.5 size-4 shrink-0 text-[#a07800]" />
        <span><b>{perSlideAnswers[selectedSlide.id]} {perSlideAnswers[selectedSlide.id] === 1 ? 'person has' : 'people have'} already answered this</b> before the show. Changing the options can mix up the results.</span>
      </div>
    )}
    {selectedSlide && (selectedSlide.type === 'testblock' || selectedSlide.type === 'testend') ? (() => {
      const header = (selectedSlide.type === 'testend'
        ? slides.find(s => s.id === (selectedSlide as TestEndSlide).blockId)
        : selectedSlide) as TestHeaderSlide
      const props = {
        header,
        slides,
        focusAfter: selectedSlide.type === 'testend',
        onUpdate: (patch: Partial<TestHeaderSlide>) => {
          pushHistory()
          const hid = selectedSlide.type === 'testend' ? (selectedSlide as TestEndSlide).blockId : selectedSlide.id
          updateSlide(hid, patch)
        },
        onSelect: isPhone ? phoneGo : setSelectedId,
        onAddQuestion: addTestQuestion,
        onImportCsv: (headerId: string) => setCsvModal({ dest: blockKind(header), headerId }),
        onMoveIn: moveIntoTest,
        onDelete: requestDeleteSlide,
      }
      return blockKind(header) === 'survey' ? <SurveyBlockEditor key={header?.id} {...props} /> : <TestBlockEditor {...props} />
    })() : selectedSlide ? (
      (() => {
        const r = testRanges(slides).find(x => x.memberIds.includes(selectedSlide.id))
        return (
          <TestQuestionCtx.Provider value={r ? { index: r.memberIds.indexOf(selectedSlide.id), count: r.memberIds.length, testTheme: (slides[r.start] as TestHeaderSlide).theme, survey: blockKind(slides[r.start]) === 'survey' } : null}>
            <SlideEditor slide={selectedSlide} onUpdate={updateSlide} onSplitHtml={splitHtmlSlide} onPushHistory={pushHistory} />
          </TestQuestionCtx.Provider>
        )
      })()
    ) : (
      <EmptyEditorState onImport={importFile} isImporting={isImporting} />
    )}
    </>
  )

  // Notes that pop up: under the top bar on a laptop; on a phone just above
  // the bottom buttons, so they don't cover the slide you're looking at
  const toastAt = isPhone
    ? 'bottom-[calc(max(env(safe-area-inset-bottom),12px)+76px)] w-[calc(100vw-24px)] max-w-none rounded-2xl'
    : 'top-16'

  return (
    <div className={cn('flex flex-col overflow-hidden bg-white', isPhone ? 'h-dvh' : 'h-screen')}>

      {/* ── Slide Sorter overlay ─────────────────────────────────────── */}
      {showSorter && (
        <SlideSorter
          slides={slides}
          selectedId={selectedId}
          onDragEnd={handleDragEnd}
          onSelect={setSelectedId}
          onClose={() => setShowSorter(false)}
          onDelete={requestDeleteSlide}
          onDuplicate={duplicateSlide}
        />
      )}

      {/* ── Phone top bar: back, where you are, Save, More ─────────── */}
      {isPhone && (
        <PhoneTopBar
          title={phoneView === 'list' ? null : phoneBlock ? `Question ${phonePos + 1} of ${phoneSiblings.length}` : `Slide ${phonePos + 1} of ${phoneSiblings.length}`}
          deckTitle={deckTitle}
          onDeckTitle={setDeckTitle}
          backLabel={phoneView === 'list' ? 'Back to My Decks' : phoneBlock ? (blockKind(slides.find(x => x.id === phoneBlock)) === 'survey' ? 'Back to the survey' : 'Back to the test') : 'Back to your slides'}
          onBack={() => void phoneBack()}
          saveState={saveState}
          hasDeckId={!!currentDeckId}
          onSave={() => { if (saveState !== 'saving') void saveDeck() }}
          onMore={() => setPhoneSheet('more')}
        />
      )}

      {/* ── Top bar ─────────────────────────────────────────────────── */}
      {!isPhone && (
      <header className="relative z-30 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-white/10 bg-midnight-sky-900 px-4">
        {/* Shimmer — contained so dropdown menus aren't clipped */}
        <div className="pointer-events-none absolute inset-0 overflow-hidden">
          <motion.div
            aria-hidden
            className="absolute inset-y-0 left-0 w-1/2"
            style={{ background: 'linear-gradient(105deg, transparent 0%, rgba(255,255,255,0.13) 50%, transparent 100%)' }}
            animate={{ x: ['-100%', '200%'] }}
            transition={{ duration: 1.8, ease: [0.4, 0, 0.2, 1], repeat: Infinity, repeatDelay: 7, delay: 2 }}
          />
        </div>

        {/* Left: back, logo, undo / redo */}
        <div className="flex shrink-0 items-center gap-1">
          <button
            onClick={async () => {
              // Save first; if that fails, ask before leaving the changes behind
              if (!(await saveBeforeLeaving()) && (!storageBackend || !window.confirm('Your latest changes couldn’t be saved. Leave anyway?'))) return
              navigate('/decks')
            }}
            className={BAR_TEXT}
          >
            <ArrowLeft className="size-4" />My Decks
          </button>
          <span className="mx-1.5 h-5 w-px bg-white/15" />
          <AlayaMark className="text-white" />
          <span className="mx-1.5 h-5 w-px bg-white/15" />
          <button onClick={undoSlides} disabled={!canUndo} title="Undo (Ctrl+Z)" aria-label="Undo" className={BAR_ICON}><Undo2 className="size-4" /></button>
          <button onClick={redoSlides} disabled={!canRedo} title="Redo (Ctrl+Shift+Z)" aria-label="Redo" className={BAR_ICON}><Redo2 className="size-4" /></button>
        </div>

        {/* Middle: deck title and whether it's saved */}
        <div className="flex min-w-0 flex-1 flex-col items-center leading-tight">
          <input
            value={deckTitle}
            onChange={e => setDeckTitle(e.target.value)}
            aria-label="Deck title"
            className="w-full max-w-md border-b border-transparent bg-transparent px-2 text-center text-sm font-semibold text-white outline-none transition-colors placeholder:text-white/30 hover:border-white/20 focus:border-hot-pink"
          />
          <p aria-live="polite" className={cn('mt-0.5 flex items-center gap-1 text-[11px]', saveFailed ? 'text-red-300' : 'text-white/50')}>
            {saveState === 'saving' ? 'Saving…'
              : saveState === 'failed' ? 'Couldn’t save. Check your connection, then press Save.'
              : saveState === 'unsaved' ? (currentDeckId ? 'Unsaved changes' : 'Not saved yet')
              : savedToast || !lastSavedAt ? <><Check className="size-3 text-fresh-green" />All changes saved</>
              : <><Check className="size-3 text-fresh-green" />All changes saved · {savedAgo(lastSavedAt)}</>}
          </p>
        </div>

        {/* Right: save, quiz, share, results, start */}
        <div className="flex shrink-0 items-center gap-2">
          <SaveButton state={saveState} onSave={() => { if (saveState !== 'saving') void saveDeck() }} />
          <motion.button
            onClick={() => (isQuiz ? turnQuizOff() : turnQuizOn(false))}
            whileTap={{ scale: 0.96 }}
            role="switch"
            aria-checked={isQuiz}
            title="Live quiz gives points for live questions with a right answer marked. It turns on and off by itself. Turn it off to reveal right answers without points. Self-paced tests don't need it: they're always scored."
            className={cn(BAR_BTN, isQuiz && 'border-golden-sun/45 text-golden-sun')}
          >
            <Trophy className="size-3.5" />
            Live quiz
            <span className={cn('relative ml-0.5 h-[17px] w-[30px] rounded-full transition-colors', isQuiz ? 'bg-golden-sun' : 'bg-white/25')}>
              <span className={cn('absolute top-[2px] size-[13px] rounded-full bg-white shadow transition-all', isQuiz ? 'left-[15px]' : 'left-[2px]')} />
            </span>
          </motion.button>

          {/* Share: your audience (before the show) and colleagues */}
          <div ref={shareMenuRef} className="relative">
            <motion.button
              onClick={() => { if (slides.length > 0) setShareMenuOpen(v => !v) }}
              disabled={slides.length === 0 || shareState === 'loading'}
              whileTap={slides.length > 0 ? { scale: 0.96 } : {}}
              title={slides.length === 0 ? 'Add slides first' : 'Share'}
              className={cn(BAR_BTN, shareState === 'copied' && 'border-fresh-green/40 text-fresh-green')}
            >
              {shareState === 'copied' ? <Check className="size-3.5" /> : <Share2 className={cn('size-3.5', shareState === 'loading' && 'animate-pulse')} />}
              {shareState === 'copied' ? 'Copied!' : shareState === 'loading' ? 'Saving…' : 'Share'}
              <ChevronDown className={cn('size-3.5 opacity-70 transition-transform duration-200', shareMenuOpen && 'rotate-180')} />
            </motion.button>
            {shareMenuOpen && slides.length > 0 && (
              <div className="absolute right-0 top-full z-50 mt-2 w-80 rounded-xl border border-midnight-sky-100 bg-white p-1.5 shadow-2xl">
                <p className="px-3 pb-1 pt-2 text-[10.5px] font-semibold uppercase tracking-wider text-midnight-sky-400">Your audience</p>
                <BarMenuItem accent icon={<Link2 className="size-4" />} title="Share before the show" badge="New"
                  sub="Send a link so people answer some questions early"
                  onClick={() => { setShareMenuOpen(false); setShowShareBefore(true) }} />
                <div className="mx-2 my-1.5 h-px bg-midnight-sky-100" />
                <p className="px-3 pb-1 pt-1 text-[10.5px] font-semibold uppercase tracking-wider text-midnight-sky-400">Colleagues</p>
                <BarMenuItem icon={<Copy className="size-4" />} title="Copy deck link" sub="A colleague gets their own copy of this deck" onClick={handleCopyLink} />
                <BarMenuItem icon={<Download className="size-4" />} title="Download a backup" sub="Keep a copy of the deck file"
                  onClick={() => { setShareMenuOpen(false); downloadDeckJSON(deckTitle, slides) }} />
              </div>
            )}
            {shareError && (
              <div className="absolute right-0 top-full z-50 mt-2 whitespace-nowrap rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-600 shadow-lg">
                {shareError}
              </div>
            )}
          </div>

          {(() => {
            // Enabled whenever the deck is saved (so its past sessions can be
            // viewed) or a session just ended. The Results page shows a friendly
            // "no results yet" state if this deck has never been presented.
            const canViewResults = !!currentDeckId || !!lastResults
            return (
              <motion.button
                onClick={async () => {
                  if (!canViewResults) return
                  // Save first, so coming back shows the latest
                  if (!(await saveBeforeLeaving()) && (!storageBackend || !window.confirm('Your latest changes couldn’t be saved. Open Results anyway?'))) return
                  let targetId = deckIdRef.current
                  if (!targetId) {
                    targetId = await saveDeck() ?? undefined
                  }
                  if (targetId) navigate(`/results/${targetId}`)
                }}
                disabled={!canViewResults || isSaving}
                whileTap={canViewResults ? { scale: 0.96 } : {}}
                title={
                  !canViewResults
                    ? 'Save the deck first — then you can view its poll results'
                    : 'View saved poll results'
                }
                className={cn(
                  'flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-sm transition-all duration-200',
                  canViewResults && !isSaving
                    ? 'bg-golden-sun font-semibold text-midnight-sky-900 hover:brightness-105'
                    : 'cursor-not-allowed border border-white/10 font-medium text-white/30',
                )}
              >
                <BarChart2 className="size-3.5" />
                Results
              </motion.button>
            )
          })()}

          {/* Start Show, with a menu for the other ways to start */}
          <div ref={startMenuRef} className="relative flex shrink-0">
            <motion.button
              onClick={startMain}
              whileTap={slides.length > 0 && !isStarting ? { scale: 0.96 } : {}}
              disabled={slides.length === 0 || isStarting}
              className={cn(
                'flex h-8 items-center gap-1.5 whitespace-nowrap rounded-l-lg px-3 text-sm font-semibold text-white transition-all',
                slides.length > 0 && !isStarting ? 'bg-hot-pink shadow-[0_0_18px_-6px] shadow-hot-pink/70 hover:bg-hot-pink/90' : 'cursor-not-allowed bg-white/10 text-white/30',
              )}
            >
              {isStarting ? <LoadingDots /> : <><Play className="size-3.5 fill-white" />{resumeCode ? 'Resume' : 'Start Show'}</>}
            </motion.button>
            <button
              onClick={() => setStartMenuOpen(v => !v)}
              disabled={slides.length === 0 || isStarting}
              aria-label="More ways to start"
              className={cn('flex h-8 w-8 items-center justify-center rounded-r-lg border-l text-white transition',
                slides.length > 0 && !isStarting ? 'border-white/30 bg-hot-pink hover:bg-hot-pink/90' : 'cursor-not-allowed border-white/10 bg-white/10 text-white/30')}
            >
              <ChevronDown className={cn('size-4 transition-transform', startMenuOpen && 'rotate-180')} />
            </button>
            {startMenuOpen && (
              <div className="absolute right-0 top-full z-50 mt-2 w-80 rounded-xl border border-midnight-sky-100 bg-white p-1.5 shadow-2xl">
                {resumeCode && (
                  <BarMenuItem accent icon={<Play className="size-4" />} title={`Resume ${resumeCode}`} sub="Carry on with the session you just left"
                    onClick={() => { setStartMenuOpen(false); void resumeSession() }} />
                )}
                {prework.groups.filter(g => g.code !== resumeCode).map(g => {
                  const n = groupCounts[g.code]?.people ?? 0
                  return (
                    <BarMenuItem key={g.id} accent icon={<Play className="size-4" />} title={`Carry on with ${g.name}`}
                      sub={`Code ${g.code} · ${n} ${n === 1 ? 'answer' : 'answers'} from before the show`}
                      onClick={() => void startGroup(g)} />
                  )
                })}
                <BarMenuItem icon={<Eye className="size-4" />} title="Preview the slides" badge="New"
                  sub="Full screen as in a show. No audience, nothing saved, your links aren't touched"
                  onClick={startPreview} />
                <div className="mx-2 my-1.5 h-px bg-midnight-sky-100" />
                <BarMenuItem icon={<Plus className="size-4" />} title="New show with a new code"
                  sub="A fresh session, e.g. this deck for a different group"
                  onClick={() => { setStartMenuOpen(false); void startSession() }} />
              </div>
            )}
          </div>
        </div>
      </header>
      )}

      {/* ── Status strip: answers collected before the show, people in the room ── */}
      {(prework.groups.length > 0 || (resumeCode && viewerCount > 0)) && (
        <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-fresh-green/30 bg-[#effbf2] px-4 py-1.5 text-[12.5px] text-[#0b5d27]">
          {prework.groups.length === 1 && (() => {
            const g = prework.groups[0]
            const sess = groupSessions[g.code]
            const open = preworkOpen(sess)
            const state = open ? 'Open before the show' : sess?.status === 'active' ? 'Session running' : sess?.status === 'ended' ? 'Session ended' : 'Closed before the show'
            const n = groupCounts[g.code]?.people ?? 0
            return (
              <span className="flex min-w-0 items-center gap-2">
                <span className={cn('size-2 shrink-0 rounded-full', open ? 'bg-fresh-green shadow-[0_0_0_3px] shadow-fresh-green/25' : 'bg-midnight-sky-300')} />
                <span className="truncate"><b>{state}</b> · {g.name} · {n} {n === 1 ? 'person has' : 'people have'} answered{open ? ` · ${closeSummary(g)}` : ''} · join code <b className="tracking-wider">{g.code}</b></span>
              </span>
            )
          })()}
          {prework.groups.length > 1 && (() => {
            const openN = prework.groups.filter(g => preworkOpen(groupSessions[g.code])).length
            return (
              <span className="flex items-center gap-2">
                <span className={cn('size-2 shrink-0 rounded-full', openN ? 'bg-fresh-green shadow-[0_0_0_3px] shadow-fresh-green/25' : 'bg-midnight-sky-300')} />
                <span><b>Before the show</b> · {prework.groups.length} groups, {openN} open · {preworkPeople} {preworkPeople === 1 ? 'person has' : 'people have'} answered</span>
              </span>
            )
          })()}
          {resumeCode && viewerCount > 0 && (
            <span className="flex items-center gap-1.5">
              <Users className="size-3.5" /> Session <b className="tracking-wider">{resumeCode}</b> · {viewerCount} in room
            </span>
          )}
          {prework.groups.length > 0 && (
            <span className="ml-auto flex gap-2">
              {prework.groups.length === 1 && preworkOpen(groupSessions[prework.groups[0].code]) && (
                <button onClick={() => void copyStripLink(prework.groups[0].code)} className={STRIP_BTN}>
                  {stripCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}{stripCopied ? 'Copied' : 'Copy link'}
                </button>
              )}
              <button onClick={() => setShowShareBefore(true)} className={STRIP_BTN}><SlidersHorizontal className="size-3.5" />Manage</button>
            </span>
          )}
        </div>
      )}

      {/* Problems saving or starting */}
      <AnimatePresence>
        {(saveError || sessionError) && (
          <motion.div
            initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }}
            className="fixed right-4 top-16 z-50 max-w-md rounded-xl border border-red-200 bg-red-50 px-3.5 py-2 text-xs font-medium text-red-600 shadow-lg"
          >
            {sessionError ?? saveError}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Share before the show, and "who are you presenting to?" */}
      <AnimatePresence>
        {showShareBefore && (
          <ShareBeforeShowDialog
            deckTitle={deckTitle}
            slides={slides}
            isQuiz={isQuiz}
            prework={prework}
            sessions={groupSessions}
            counts={groupCounts}
            blocked={preworkBlocked}
            onSettings={preworkSettings}
            onAddGroup={addPreworkGroup}
            onUpdateGroup={updatePreworkGroup}
            onCloseGroup={closePreworkGroup}
            onRemoveGroup={removePreworkGroup}
            onClose={() => setShowShareBefore(false)}
          />
        )}
        {showStartPick && (
          <StartPickDialog
            groups={prework.groups}
            sessions={groupSessions}
            counts={groupCounts}
            onStart={g => { setShowStartPick(false); if (g) void startGroup(g); else void startSession() }}
            onClose={() => setShowStartPick(false)}
          />
        )}
        {deleteAsk && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-midnight-sky-900/50 px-4 backdrop-blur-sm" onClick={() => setDeleteAsk(null)}>
            <motion.div initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.96 }}
              onClick={e => e.stopPropagation()} role="dialog" aria-modal="true"
              className="w-full max-w-md rounded-2xl border border-midnight-sky-100 bg-white p-6 shadow-2xl">
              <h3 className="text-lg font-semibold text-midnight-sky-900">Delete this question?</h3>
              <p className="mt-1 text-sm text-midnight-sky-500">
                {perSlideAnswers[deleteAsk]} {perSlideAnswers[deleteAsk] === 1 ? 'person' : 'people'} answered it before the show. Their answers won’t show on the slides any more.
              </p>
              <div className="mt-5 flex justify-end gap-2">
                <button autoFocus onClick={() => setDeleteAsk(null)} className="rounded-xl border border-midnight-sky-200 px-4 py-2 text-sm font-medium text-midnight-sky-700 hover:bg-midnight-sky-50">Cancel</button>
                <button onClick={() => { deleteSlide(deleteAsk); setDeleteAsk(null) }} className="rounded-xl bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700">Delete</button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Auto-split toast ─────────────────────────────────────────── */}
      <AnimatePresence>
        {autoSplitToast && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className={cn("absolute left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-full border border-fresh-green/30 bg-white px-4 py-2 shadow-[0_8px_24px_-8px_rgba(0,0,121,0.18)]", toastAt)}
          >
            <span className="flex size-2 shrink-0 rounded-full bg-fresh-green" />
            <span className="text-xs font-medium text-midnight-sky-700">
              Auto-split into {autoSplitToast.count} slides
            </span>
            <button
              onClick={undoAutoSplit}
              className="rounded-full bg-midnight-sky-100 px-2.5 py-1 text-[11px] font-semibold text-midnight-sky-700 transition hover:bg-midnight-sky-200"
            >
              Undo split
            </button>
            <button
              onClick={() => setAutoSplitToast(null)}
              className="rounded-full p-0.5 text-midnight-sky-400 transition hover:bg-midnight-sky-100 hover:text-midnight-sky-700"
              aria-label="Dismiss"
            >
              <X className="size-3.5" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Quiz-on leaderboard nudge ───────────────────────────────── */}
      <AnimatePresence>
        {quizOnToast && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className={cn("absolute left-1/2 z-40 flex w-max max-w-[min(92vw,46rem)] -translate-x-1/2 items-center gap-3 rounded-2xl border border-golden-sun/30 bg-white px-4 py-2 shadow-[0_8px_24px_-8px_rgba(0,0,121,0.18)]", toastAt)}
          >
            <Trophy className="size-3.5 shrink-0 text-golden-sun" />
            {quizOnToast === 'auto' || quizOnToast === 'on' ? (
              <>
                <span className="text-xs font-medium leading-snug text-midnight-sky-700">
                  <span className="font-semibold text-midnight-sky-900">Live quiz {quizOnToast === 'auto' ? 'turned on' : 'is on'}.</span>{' '}
                  Live questions with a right answer score points.{' '}
                  {autoLeaderboardId.current
                    ? `A Leaderboard slide was added at the end of your deck. ${isPhone ? 'Move it with Reorder on your slide list.' : 'Drag it anywhere.'}`
                    : 'Your Leaderboard slide will show the winners.'}
                </span>
                <button
                  onClick={() => turnQuizOff()}
                  className="shrink-0 whitespace-nowrap rounded-full border border-midnight-sky-200 px-2.5 py-1 text-[11px] font-semibold text-midnight-sky-700 transition hover:bg-midnight-sky-50"
                >
                  Turn off
                </button>
              </>
            ) : (
              <span className="text-xs font-medium leading-snug text-midnight-sky-700">
                {quizOnToast === 'how' ? <>
                  <span className="font-semibold text-midnight-sky-900">Live quiz turns on by itself</span> when you mark the right answer on a live multiple-choice question.
                  {slides.some(s => s.type === 'testblock' && !isSurvey(s as TestHeaderSlide)) && ' Self-paced tests don’t need it: they’re always scored, with their own leaderboard.'}
                </> : quizOnToast === 'off' ? <>
                  <span className="font-semibold text-midnight-sky-900">Live quiz turned off.</span> No live question has a right answer marked now.
                </> : <>
                  <span className="font-semibold text-midnight-sky-900">Live quiz is off for this deck.</span> You can still reveal right answers, without points.
                </>}
              </span>
            )}
            <button
              onClick={() => setQuizOnToast(null)}
              className="rounded-full p-0.5 text-midnight-sky-400 transition hover:bg-midnight-sky-100 hover:text-midnight-sky-700"
              aria-label="Dismiss"
            >
              <X className="size-3.5" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── CSV import window ───────────────────────────────────────── */}
      <AnimatePresence>
        {csvModal && (
          <CsvImportModal
            destination={csvModal.dest}
            hasTest={slides.some(s => s.type === 'testblock' && blockKind(s) === 'test')}
            hasSurvey={slides.some(s => s.type === 'testblock' && blockKind(s) === 'survey')}
            onClose={() => setCsvModal(null)}
            onImport={(list, dest) => { importCsvSlides(list, dest, csvModal.headerId); setCsvModal(null) }}
          />
        )}
      </AnimatePresence>

      {/* ── Remove a test / survey block: keep or delete its questions ── */}
      <AnimatePresence>
        {removingBlock && (() => {
          const target = slides.find(s => s.id === removingBlock)
          const n = testRanges(slides).find(x => x.headerId === removingBlock)?.memberIds.length ?? 0
          if (!target) return null
          return (
            <RemoveBlockDialog
              survey={blockKind(target) === 'survey'}
              count={n}
              onKeep={() => { removeBlock(removingBlock, false); setRemovingBlock(null) }}
              onDeleteAll={() => { removeBlock(removingBlock, true); setRemovingBlock(null) }}
              onClose={() => setRemovingBlock(null)}
            />
          )
        })()}
      </AnimatePresence>

      {/* ── Self-paced test notes ───────────────────────────────────── */}
      <AnimatePresence>
        {testToast && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className={cn("absolute left-1/2 z-40 flex max-w-[min(92vw,560px)] -translate-x-1/2 items-center gap-3 rounded-full border border-golden-sun/40 bg-white px-4 py-2 shadow-[0_8px_24px_-8px_rgba(0,0,121,0.18)]", toastAt)}
          >
            <ClipboardCheck className="size-3.5 shrink-0 text-golden-sun" />
            <span className="text-xs font-medium text-midnight-sky-700">{testToast}</span>
            <button
              onClick={() => setTestToast(null)}
              className="rounded-full p-0.5 text-midnight-sky-400 transition hover:bg-midnight-sky-100 hover:text-midnight-sky-700"
              aria-label="Dismiss"
            >
              <X className="size-3.5" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── CSV import success toast ────────────────────────────────── */}
      <AnimatePresence>
        {csvImportToast && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className={cn("absolute left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-full border border-fresh-green/30 bg-white px-4 py-2 shadow-[0_8px_24px_-8px_rgba(0,0,121,0.18)]", toastAt)}
          >
            <span className="flex size-2 shrink-0 rounded-full bg-fresh-green" />
            <span className="text-xs font-medium text-midnight-sky-700">
              {csvImportToast.message ?? `${csvImportToast.count} question${csvImportToast.count !== 1 ? 's' : ''} added to the end of your deck`}
            </span>
            {!isPhone && (
              <button
                onClick={() => { setShowSorter(true); setCsvImportToast(null) }}
                className="rounded-full bg-midnight-sky-100 px-2.5 py-1 text-[11px] font-semibold text-midnight-sky-700 transition hover:bg-midnight-sky-200"
              >
                Open Slide Overview
              </button>
            )}
            <button
              onClick={() => setCsvImportToast(null)}
              className="rounded-full p-0.5 text-midnight-sky-400 transition hover:bg-midnight-sky-100 hover:text-midnight-sky-700"
              aria-label="Dismiss"
            >
              <X className="size-3.5" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Large-HTML warning ──────────────────────────────────────── */}
      <AnimatePresence>
        {largeHtmlToast && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
            className="absolute left-1/2 top-28 z-40 flex max-w-[min(92vw,520px)] -translate-x-1/2 items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 shadow-[0_8px_24px_-8px_rgba(0,0,121,0.18)]"
          >
            <span className="mt-0.5 text-base">⚠️</span>
            <div className="flex-1">
              <p className="text-xs font-semibold text-amber-900">
                Large HTML file — {largeHtmlToast.sizeKB.toLocaleString()} KB
              </p>
              <p className="mt-1 text-[11px] leading-snug text-amber-800">
                <span className="font-medium">{largeHtmlToast.fileName}</span> is too big for cloud save (1 MB limit per slide). Use <span className="font-semibold">browser storage</span> instead, or compress the HTML file.
              </p>
            </div>
            <button
              onClick={() => setLargeHtmlToast(null)}
              className="rounded-full p-0.5 text-amber-700 transition hover:bg-amber-100"
              aria-label="Dismiss"
            >
              <X className="size-3.5" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Save storage choice modal ───────────────────────────────── */}
      <AnimatePresence>
        {showSaveModal && (
          <SaveStorageModal
            onBrowser={handleChooseBrowser}
            onCloud={handleChooseCloud}
            onCancel={() => setShowSaveModal(false)}
            saving={isSaving}
          />
        )}
      </AnimatePresence>

      {/* ── Canvas layout picker modal ──────────────────────────────── */}
      <AnimatePresence>
        {layoutPicker && (
          <CanvasLayoutPicker
            onSelect={layout => doAddCanvas(layout, layoutPicker.afterId)}
            onCancel={() => setLayoutPicker(null)}
          />
        )}
      </AnimatePresence>

      {/* ── Phone: the slide list, or one slide at a time ────────────── */}
      {isPhone && (
        <>
          <div ref={phoneScrollRef} className="scrollbar-panel flex flex-1 flex-col overflow-auto" style={{ background: '#f4f4f9' }}>
            {phoneView === 'list' ? (
              <PhoneSlideList
                slides={slides}
                top={phoneNav.top}
                activeId={phoneBlock ?? phoneKey}
                reorder={phoneReorder}
                onToggleReorder={() => setPhoneReorder(v => !v)}
                onOpen={phoneGo}
                onMove={moveTopItem}
              />
            ) : selectedSlide && (selectedSlide.type === 'canvas' || selectedSlide.type === 'html') ? (
              <PhoneLaptopOnly slide={selectedSlide} onDuplicate={() => duplicateSlide(selectedSlide.id)} onDelete={() => requestDeleteSlide(selectedSlide.id)} />
            ) : editorBody}
          </div>
          <div className="flex shrink-0 gap-2.5 border-t border-midnight-sky-100 bg-white px-4 pb-[max(env(safe-area-inset-bottom),12px)] pt-3">
            {phoneView === 'list' ? (
              <button onClick={() => { setPhoneReorder(false); setPhoneSheet('add') }} className={cn(PHONE_FOOT_BTN, 'border-midnight-sky-900 bg-midnight-sky-900 text-white')}>
                <Plus className="size-[18px]" />Add slide
              </button>
            ) : (
              <>
                <button onClick={() => phoneGo(phoneSiblings[phonePos - 1])} disabled={phonePos <= 0} className={PHONE_FOOT_BTN}>
                  <ChevronLeft className="size-4" />Previous
                </button>
                <button onClick={() => setPhonePreview({ ids: phoneSiblings, startId: phoneKey })} className={PHONE_FOOT_BTN}>
                  <Eye className="size-4" />Preview
                </button>
                <button onClick={() => phoneGo(phoneSiblings[phonePos + 1])} disabled={phonePos < 0 || phonePos >= phoneSiblings.length - 1}
                  className={cn(PHONE_FOOT_BTN, 'border-midnight-sky-900 bg-midnight-sky-900 text-white')}>
                  Next<ChevronRight className="size-4" />
                </button>
              </>
            )}
          </div>
        </>
      )}

      {/* ── Phone: the show is starting (the More panel has closed) ──── */}
      <AnimatePresence>
        {isPhone && isStarting && (
          <motion.div key="starting" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            role="status" aria-live="polite"
            className="fixed inset-0 z-[60] flex flex-col items-center justify-center gap-3 bg-midnight-sky-900/95 px-8 text-center text-white">
            <Loader2 className="size-9 animate-spin text-hot-pink" />
            <p className="text-lg font-semibold">Starting your show…</p>
            <p className="max-w-xs text-sm text-white/60">Saving your slides and getting the room ready. This can take a few seconds on mobile data.</p>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Phone: More (everything from the laptop top bar) and Add slide ── */}
      <AnimatePresence>
        {isPhone && phoneSheet === 'more' && (
          <PhoneSheet key="more" label="More" onClose={() => setPhoneSheet(null)}>
            <button
              onClick={() => { setPhoneSheet(null); startMain() }}
              disabled={slides.length === 0 || isStarting}
              className="flex h-[52px] w-full items-center justify-center gap-2 rounded-2xl bg-hot-pink text-base font-semibold text-white shadow-[0_6px_18px_-6px] shadow-hot-pink/70 transition active:scale-[0.98] disabled:opacity-40"
            >
              {isStarting ? <LoadingDots /> : <><Play className="size-4 fill-white" />{resumeCode ? `Resume ${resumeCode}` : 'Start Show'}</>}
            </button>
            {resumeCode && slides.length > 0 && (
              <div className="mt-2 flex flex-col gap-2">
                {prework.groups.filter(g => g.code !== resumeCode).map(g => (
                  <button key={g.id} onClick={() => { setPhoneSheet(null); void startGroup(g) }} className={PHONE_SHEET_SUBBTN}>
                    <Play className="size-3.5" />Carry on with {g.name}
                  </button>
                ))}
                <button onClick={() => { setPhoneSheet(null); void startSession() }} className={PHONE_SHEET_SUBBTN}>
                  <Plus className="size-3.5" />New show with a new code
                </button>
              </div>
            )}
            <div className="mt-2">
              <PhoneSheetRow
                icon={<BarChart2 className="size-[18px]" />} tone="bg-golden-sun/20 text-[#8a6700]" title="Results"
                sub={canViewResults ? 'Answers from every session of this deck' : 'Save the deck first, then its results show here'}
                disabled={!canViewResults || isSaving}
                onClick={() => { setPhoneSheet(null); void openResults() }}
              />
              <PhoneSheetRow
                icon={<Link2 className="size-[18px]" />} tone="bg-hot-pink/10 text-[#d40054]" title="Share before the show"
                sub="Send a link so people answer some questions early"
                disabled={slides.length === 0}
                onClick={() => { setPhoneSheet(null); setShowShareBefore(true) }}
              />
              <PhoneSheetRow
                icon={shareState === 'copied' ? <Check className="size-[18px]" /> : <Copy className="size-[18px]" />}
                tone={shareState === 'copied' ? 'bg-fresh-green/15 text-[#1f9d3e]' : undefined}
                title={shareState === 'copied' ? 'Link copied' : shareState === 'loading' ? 'Making the link…' : 'Copy deck link'}
                sub={shareError ?? 'A colleague gets their own copy of this deck'}
                disabled={slides.length === 0 || shareState === 'loading'}
                onClick={() => void handleCopyLink()}
                right={<span />}
              />
              <PhoneSheetRow
                icon={<Trophy className="size-[18px]" />} tone={isQuiz ? 'bg-golden-sun/25 text-[#8a6700]' : undefined} title="Live quiz"
                sub="Turns on by itself when you mark a right answer on a live multiple-choice question"
                onClick={() => { setPhoneSheet(null); if (isQuiz) turnQuizOff(); else turnQuizOn(false) }}
                switchOn={isQuiz}
              />
              <PhoneSheetRow
                icon={<Eye className="size-[18px]" />} title="Preview the whole show" sub="See every slide as the big screen shows it, from slide 1"
                disabled={slides.length === 0}
                onClick={() => { setPhoneSheet(null); setPhonePreview({ ids: phoneNav.top.map(s => s.id), startId: phoneNav.top[0]?.id ?? null }) }}
              />
              <PhoneSheetRow
                icon={<Download className="size-[18px]" />} title="Download a backup" sub="Keep a copy of the deck file"
                disabled={slides.length === 0}
                onClick={() => { setPhoneSheet(null); downloadDeckJSON(deckTitle, slides) }}
              />
            </div>
            <div className="mt-3 flex gap-2.5">
              <button onClick={undoSlides} disabled={!canUndo} className={PHONE_FOOT_BTN}><Undo2 className="size-4" />Undo</button>
              <button onClick={redoSlides} disabled={!canRedo} className={PHONE_FOOT_BTN}><Redo2 className="size-4" />Redo</button>
            </div>
            {phoneView === 'edit' && selectedSlide && selectedSlide.type !== 'testend' && (() => {
              const noun = selectedSlide.type === 'testblock' ? (blockKind(selectedSlide) === 'survey' ? 'survey' : 'test') : phoneBlock ? 'question' : 'slide'
              return (
                <>
                  <p className="mb-1 mt-5 px-1 text-[11.5px] font-semibold uppercase tracking-wider text-midnight-sky-500">This {noun}</p>
                  <div className="flex gap-2.5">
                    <button onClick={() => { setPhoneSheet(null); duplicateSlide(selectedSlide.id) }} className={PHONE_FOOT_BTN}><Copy className="size-4" />Make a copy</button>
                    <button onClick={() => { setPhoneSheet(null); requestDeleteSlide(selectedSlide.id) }} className={cn(PHONE_FOOT_BTN, 'border-[#ffc2d8] text-[#d40054]')}><Trash2 className="size-4" />Delete</button>
                  </div>
                </>
              )
            })()}
          </PhoneSheet>
        )}
        {isPhone && phonePreview && (
          <PhonePreview key="preview" slides={slides} ids={phonePreview.ids} startId={phonePreview.startId} onClose={() => setPhonePreview(null)} />
        )}
        {isPhone && phoneSheet === 'add' && (
          <PhoneSheet key="add" label="Add a slide" title="Add a slide" onClose={() => setPhoneSheet(null)}>
            <PhoneAddGroup label="Questions">
              {QTYPES.map(q => (
                <PhoneAddTile key={q.type} icon={q.icon} label={q.label} tone={PHONE_Q_TONE[q.type]} onClick={() => phoneAdd(() => addQuestion(q.type))} />
              ))}
            </PhoneAddGroup>
            <PhoneAddGroup label="Content">
              {CONTENT_TEMPLATES.map(t => (
                <PhoneAddTile key={t.template} icon={t.icon} label={t.label} onClick={() => phoneAdd(() => addContent(t.template))} />
              ))}
              <PhoneAddTile icon={<Trophy className="size-4" />} label="Leaderboard" tone="bg-golden-sun/20 text-[#8a6700]" onClick={() => phoneAdd(() => addLeaderboard())} />
            </PhoneAddGroup>
            <PhoneAddGroup label="Blocks">
              <PhoneAddTile icon={<ClipboardCheck className="size-4" />} label="Self-paced test" tone="bg-golden-sun text-midnight-sky-900" frame="border-golden-sun/60 bg-golden-sun/[0.08]" onClick={() => phoneAdd(() => addTestBlock())} />
              <PhoneAddTile icon={<ClipboardList className="size-4" />} label="Survey" tone="bg-hot-pink/12 text-[#d40054]" frame="border-hot-pink/35 bg-hot-pink/[0.05]" onClick={() => phoneAdd(() => addSurveyBlock())} />
            </PhoneAddGroup>
            <PhoneAddGroup label="On a laptop">
              <PhoneAddTile icon={<Laptop className="size-4" />} label="Custom slide" sub="Open on a laptop" disabled />
              <PhoneAddTile icon={<Laptop className="size-4" />} label="Import slides" sub="Open on a laptop" disabled />
            </PhoneAddGroup>
          </PhoneSheet>
        )}
      </AnimatePresence>

      {/* ── Main area ───────────────────────────────────────────────── */}
      {!isPhone && (
      <div className="flex flex-1 overflow-hidden">

        {/* Left: slide panel */}
        <SlidePanel
          slides={slides}
          selectedId={selectedId}
          isImporting={isImporting}
          addMenuAfter={addMenuAfter}
          onSelect={setSelectedId}
          onDelete={requestDeleteSlide}
          onDuplicate={duplicateSlide}
          onDragEnd={handleDragEnd}
          onImport={importFile}
          onOpenCsv={() => setCsvModal({ dest: 'ask' })}
          onOpenSorter={() => setShowSorter(true)}
          onSetAddMenu={setAddMenu}
          onAddQuestion={addQuestion}
          onAddContent={addContent}
          onAddCanvas={requestCanvas}
          onAddLeaderboard={addLeaderboard}
          onAddTest={addTestBlock}
          onAddSurvey={addSurveyBlock}
          onAddTestQuestion={addTestQuestion}
          onImportCsvToTest={headerId => setCsvModal({ dest: blockKind(slides.find(x => x.id === headerId)), headerId })}
          onToggleTestCollapsed={toggleTestCollapsed}
        />

        {/* Right: editor */}
        <div className="scrollbar-panel flex flex-1 flex-col overflow-auto" style={{ background: '#f8f7f5' }}>
          {editorBody}
        </div>
      </div>
      )}
    </div>
  )
}

/* ── Top bar pieces ─────────────────────────────────────────────────────── */

const BAR_BTN  = 'flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-white/15 bg-white/[0.04] px-3 text-sm font-medium text-white/85 transition hover:border-white/30 hover:bg-white/[0.08] hover:text-white disabled:cursor-not-allowed disabled:opacity-40'
const BAR_TEXT = 'flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2 text-sm font-medium text-white/80 transition hover:bg-white/10 hover:text-white'
const BAR_ICON = 'flex size-8 items-center justify-center rounded-lg text-white/75 transition hover:bg-white/10 hover:text-white disabled:cursor-not-allowed disabled:text-white/25 disabled:hover:bg-transparent'
const STRIP_BTN = 'flex h-7 items-center gap-1.5 rounded-lg border border-[#0b5d27]/25 bg-white px-2.5 text-xs font-semibold text-[#0b5d27] transition hover:bg-[#f6fdf8]'

/** "just now", "5 minutes ago", "at 3:45 pm", "on 25 Nov" */
function savedAgo(ms: number): string {
  const mins = Math.floor((Date.now() - ms) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'} ago`
  const d = new Date(ms)
  if (d.toDateString() === new Date().toDateString()) return `at ${d.toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' }).replace(/\s?([ap])\.?m\.?/i, ' $1m').toLowerCase()}`
  return `on ${d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' })}`
}

/** One option in the Share or Start Show menu: icon, name, one-line description. */
function BarMenuItem({ icon, title, sub, badge, kbd, accent = false, onClick }: {
  icon: ReactNode; title: string; sub: string; badge?: string; kbd?: string; accent?: boolean; onClick: () => void
}) {
  return (
    <button onClick={onClick} className="flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left transition hover:bg-midnight-sky-50">
      <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg border',
        accent ? 'border-hot-pink/25 bg-hot-pink/[0.06] text-hot-pink' : 'border-midnight-sky-100 bg-white text-midnight-sky-700')}>
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 text-sm font-semibold text-midnight-sky-900">
          {title}
          {badge && <span className="rounded border border-hot-pink/35 px-1 text-[9.5px] font-semibold leading-4 text-hot-pink">{badge}</span>}
        </span>
        <span className="block text-xs leading-snug text-midnight-sky-500">{sub}</span>
      </span>
      {kbd && <span className="mt-1 shrink-0 rounded border border-midnight-sky-100 px-1.5 text-[10.5px] text-midnight-sky-400">{kbd}</span>}
    </button>
  )
}

/** A text box that grows to show everything in it, however long. */
function GrowingTextarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { value: string }) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useAutoGrow(ref, props.value)
  return <textarea ref={ref} {...props} />
}

type SaveState = 'unsaved' | 'saving' | 'saved' | 'failed'
const SAVE_KEY = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘ S' : 'Ctrl S'

/** The top bar's Save button: shows whether everything is saved, and saves
 *  when pressed. A tip on hover tells people about the keyboard shortcut. */
function SaveButton({ state, onSave, compact = false }: { state: SaveState; onSave: () => void; compact?: boolean }) {
  const tip = compact ? null
    : state === 'unsaved' ? 'Save your changes'
    : state === 'saved' ? 'Everything is saved. It also saves by itself as you work.'
    : state === 'failed' ? 'The last save didn’t work. Press to try again.'
    : null
  return (
    <div className="group relative">
      <button
        onClick={onSave}
        aria-label={state === 'saved' ? 'Saved' : state === 'saving' ? 'Saving' : 'Save'}
        className={cn(
          'relative flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap border font-medium transition',
          compact ? 'h-9 min-w-[4.6rem] rounded-xl px-2.5 text-[13px]' : 'h-8 min-w-[5.75rem] rounded-lg px-3 text-sm',
          state === 'unsaved' && 'border-white/35 bg-white/[0.1] text-white hover:border-white/50 hover:bg-white/[0.16]',
          state === 'saving' && 'cursor-default border-white/15 bg-white/[0.04] text-white/70',
          state === 'saved' && 'border-white/10 bg-transparent text-white/55 hover:border-white/25 hover:text-white/80',
          state === 'failed' && 'border-red-300/50 bg-red-500/15 text-red-100 hover:bg-red-500/25',
        )}
      >
        {state === 'saving' ? <Loader2 className="size-3.5 animate-spin" />
          : state === 'saved' ? <Check className="size-3.5 text-fresh-green" />
          : state === 'failed' ? <AlertCircle className="size-3.5" />
          : <Save className="size-3.5" />}
        {state === 'saving' ? 'Saving…' : state === 'saved' ? 'Saved' : state === 'failed' ? 'Save again' : 'Save'}
        {state === 'unsaved' && <span aria-hidden className="absolute -right-1 -top-1 size-2.5 rounded-full border-2 border-midnight-sky-900 bg-hot-pink" />}
      </button>
      {tip && (
        <span role="tooltip" className="pointer-events-none absolute left-1/2 top-full z-50 mt-2 flex -translate-x-1/2 items-center gap-2 whitespace-nowrap rounded-lg border border-midnight-sky-100 bg-white px-2.5 py-1.5 text-xs text-midnight-sky-700 opacity-0 shadow-lg transition-opacity group-hover:opacity-100 group-hover:delay-300 group-focus-within:opacity-100">
          {tip}
          <kbd className="rounded border border-midnight-sky-200 bg-midnight-sky-50 px-1.5 font-sans text-[10.5px] font-semibold text-midnight-sky-500">{SAVE_KEY}</kbd>
        </span>
      )}
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   CSV Import Modal
   ───────────────────────────────────────────────────────────────────────── */

function CsvImportModal({ onClose, onImport, destination = 'live', hasTest = false, hasSurvey = false }: {
  onClose: () => void
  onImport: (slides: QuestionSlide[], dest: 'live' | BlockKind) => void
  /** 'ask' — let the host choose (nothing picked until they do) */
  destination?: 'live' | BlockKind | 'ask'
  /** The deck already has a self-paced test block / a survey */
  hasTest?: boolean
  hasSurvey?: boolean
}) {
  const phone = useIsPhone()
  const [parseResult, setParseResult] = useState<CsvParseResult | null>(null)
  const [dest, setDest] = useState<'live' | BlockKind | null>(destination === 'ask' ? null : destination)
  const [dragOver, setDragOver]       = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const handleFile = async (file: File) => {
    if (!file.name.toLowerCase().endsWith('.csv')) return
    const text = await file.text()
    setParseResult(parseCsvQuestions(text))
  }

  const TYPE_LABEL:  Record<string, string> = { mcq: 'MCQ', wordcloud: 'Word Cloud', openended: 'Open Ended', rating: 'Rating', ranking: 'Ranking' }
  const TYPE_COLOUR: Record<string, string> = {
    mcq:       'bg-sky-blue/15 text-sky-blue',
    wordcloud: 'bg-fresh-green/15 text-fresh-green',
    openended: 'bg-golden-sun/15 text-golden-sun',
    rating:    'bg-hot-pink/15 text-hot-pink',
    ranking:   'bg-sky-blue/15 text-sky-blue',
  }

  return (
    <div className={cn('fixed inset-0 z-50 flex justify-center bg-black/50', phone ? 'items-end' : 'items-center p-4')}>
      <motion.div
        {...(phone
          ? { initial: { y: '100%' }, animate: { y: 0 }, exit: { y: '100%' }, transition: { duration: 0.3, ease: [0.16, 1, 0.3, 1] } }
          : { initial: { opacity: 0, scale: 0.97 }, animate: { opacity: 1, scale: 1 }, exit: { opacity: 0, scale: 0.97 }, transition: { duration: 0.18, ease: [0.16, 1, 0.3, 1] } })}
        role="dialog" aria-modal="true" aria-label="Import questions"
        // On a phone: a sheet from the bottom, its buttons always on the screen
        className={phone ? 'flex max-h-[92dvh] w-full flex-col rounded-t-3xl bg-white shadow-[0_-10px_30px_rgba(0,0,40,0.25)]' : 'flex w-full max-w-lg flex-col rounded-2xl bg-white shadow-2xl'}
        style={phone ? undefined : { maxHeight: 'calc(100vh - 48px)' }}
      >
        {phone && <div className="mx-auto mt-2.5 h-1.5 w-10 shrink-0 rounded-full bg-midnight-sky-200" />}
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-midnight-sky-100 px-5 py-4">
          <h2 className="text-sm font-semibold text-midnight-sky-800">
            {destination === 'test' ? 'Import questions into your self-paced test' : destination === 'survey' ? 'Import questions into your survey' : 'Import questions in CSV'}
          </h2>
          <button onClick={onClose} aria-label="Close" className={cn('shrink-0 text-midnight-sky-400 transition hover:bg-midnight-sky-100 hover:text-midnight-sky-700', phone ? 'flex size-8 items-center justify-center rounded-full bg-midnight-sky-100' : 'rounded-lg p-1')}>
            <X className="size-4" />
          </button>
        </div>

        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto p-5">
          {/* How to import — step by step (folded away once a file is in) */}
          {!parseResult && (
          <div className="rounded-xl border border-midnight-sky-100 bg-midnight-sky-50 px-4 py-3.5">
            <p className="text-sm font-semibold text-midnight-sky-800">How to import your questions</p>
            <ol className="mt-2.5 space-y-2.5 text-xs leading-relaxed text-midnight-sky-700">
              <CsvStep n={1}>
                {destination === 'survey'
                  ? <><strong>Prepare your survey questions</strong> in a Word document — mark which ones must be answered, and which let people tick several answers.</>
                  : <><strong>Prepare your questions</strong> in a Word document, including the correct answers and explanations if you need them.
                    {destination === 'ask' && <> For a survey, mark which questions must be answered and which let people tick several answers.</>}</>}
              </CsvStep>
              <CsvStep n={2}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span><strong>Download the template</strong>, then upload it to Gemini (or ChatGPT / Claude) together with your Word document.</span>
                  <a
                    href="/alaya_pulse_import_template.csv"
                    download="alaya_pulse_import_template.csv"
                    className="flex shrink-0 items-center gap-1.5 rounded-lg bg-midnight-sky-800 px-3 py-1.5 text-[11px] font-semibold text-white transition hover:bg-midnight-sky-700"
                    onClick={e => e.stopPropagation()}
                  >
                    <Upload className="size-3 rotate-180" />
                    Download template
                  </a>
                </div>
              </CsvStep>
              <CsvStep n={3}>
                <strong>Paste this prompt</strong> into the AI chat:
                <CsvPromptBox text={destination === 'survey' ? CSV_SURVEY_PROMPT : destination === 'ask' ? `${CSV_AI_PROMPT} If these are survey questions: ${CSV_SURVEY_HINT.charAt(0).toLowerCase()}${CSV_SURVEY_HINT.slice(1)}` : CSV_AI_PROMPT} />
              </CsvStep>
              <CsvStep n={4}>
                <strong>Download the CSV file</strong> the AI gives you.
              </CsvStep>
              <CsvStep n={5}>
                <strong>Upload it here</strong> — drop the file below or click to browse.
              </CsvStep>
            </ol>
          </div>
          )}

          {/* Upload area or parsed results */}
          {!parseResult ? (
            <div
              onDragOver={e => { e.preventDefault(); setDragOver(true) }}
              onDragLeave={() => setDragOver(false)}
              onDrop={e => { e.preventDefault(); setDragOver(false); const f = e.dataTransfer.files[0]; if (f) handleFile(f) }}
              onClick={() => fileRef.current?.click()}
              className={cn(
                'flex cursor-pointer flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed py-10 transition',
                dragOver
                  ? 'border-sky-blue bg-sky-blue/5'
                  : 'border-midnight-sky-200 hover:border-midnight-sky-400 hover:bg-midnight-sky-50',
              )}
            >
              <Upload className="size-6 text-midnight-sky-400" />
              <p className="text-sm font-medium text-midnight-sky-700">{phone ? 'Tap to choose your CSV file' : 'Drop your CSV file here'}</p>
              {!phone && <p className="text-[11px] text-midnight-sky-400">or click to browse</p>}
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {/* Where these go */}
              {parseResult.slides.length > 0 && destination === 'ask' && (
                <div className={cn('rounded-xl border p-3', dest === null ? 'border-sky-blue/50 bg-sky-blue/5' : 'border-midnight-sky-100')}>
                  <p className="text-sm font-semibold text-midnight-sky-800">Where should these {parseResult.slides.length} questions go?</p>
                  <p className="mb-2.5 text-[11px] text-midnight-sky-500">Choose one to continue</p>
                  {([
                    ['test', hasTest ? 'Into the self-paced test block' : 'Into a new self-paced test block', 'Everyone answers at their own pace; multiple choice is marked automatically'],
                    ['live', 'As live questions', 'You show them one at a time'],
                    ['survey', hasSurvey ? 'Into the survey' : 'Into a new survey', 'Feedback form — no marks, anonymous by default'],
                  ] as const).map(([v, title, sub]) => (
                    <button
                      key={v}
                      onClick={() => setDest(v)}
                      className={cn(
                        'mb-1.5 flex w-full items-start gap-2.5 rounded-lg border px-3 py-2 text-left transition last:mb-0',
                        dest === v ? 'border-sky-blue bg-sky-blue/8' : 'border-midnight-sky-150 hover:border-midnight-sky-300',
                      )}
                    >
                      <span className={cn('mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border', dest === v ? 'border-sky-blue' : 'border-midnight-sky-300')}>
                        {dest === v && <span className="size-1.5 rounded-full bg-sky-blue" />}
                      </span>
                      <span>
                        <span className="block text-xs font-medium text-midnight-sky-800">
                          {title}
                          {v === 'survey' && <span className="ml-1.5 rounded bg-hot-pink px-1 py-px text-[9px] font-bold text-white">New</span>}
                        </span>
                        <span className="block text-[11px] text-midnight-sky-500">{sub}</span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {parseResult.slides.length > 0 && dest === 'survey' && (() => {
                const optional = parseResult.slides.filter(q => q.required === false).length
                const ticks = parseResult.slides.filter(q => q.pickMany).length
                const answers = parseResult.slides.filter(q => q.correctAnswers?.length).length
                return (
                  <div className="flex flex-col gap-1.5 rounded-xl border border-hot-pink/25 bg-hot-pink/[0.04] px-3.5 py-3 text-[11px] leading-snug">
                    <p className="text-fresh-green"><Check className="mr-1 inline size-3" />{parseResult.slides.length} question{parseResult.slides.length !== 1 ? 's' : ''} go into the survey</p>
                    <p className="text-midnight-sky-600">{parseResult.slides.length - optional} must be answered{optional ? ` · ${optional} optional` : ''}{ticks ? ` · ${ticks} let people tick several answers` : ''}</p>
                    {answers > 0 && <p className="text-midnight-sky-500">Correct answers in the file are ignored — a survey isn’t marked</p>}
                  </div>
                )
              })()}
              {parseResult.slides.length > 0 && dest === 'test' && (() => {
                const mcqs = parseResult.slides.filter(q => q.type === 'mcq')
                const others = parseResult.slides.length - mcqs.length
                const noAnswer = mcqs.filter(q => !(q.correctAnswers?.length)).length
                return (
                  <div className="flex flex-col gap-1.5 rounded-xl border border-golden-sun/30 bg-golden-sun/5 px-3.5 py-3 text-[11px] leading-snug">
                    <p className="text-fresh-green"><Check className="mr-1 inline size-3" />{parseResult.slides.length} question{parseResult.slides.length !== 1 ? 's' : ''} go into the test</p>
                    {mcqs.length > 0 && others > 0 && <p className="text-midnight-sky-600">{mcqs.length} multiple choice (marked automatically) · {others} other{others !== 1 ? 's' : ''} (you mark them afterwards)</p>}
                    {noAnswer > 0 && <p className="text-amber-700">{noAnswer} {noAnswer !== 1 ? 'have' : 'has'} no correct answer — tick one before the show</p>}
                    {parseResult.timersInFile && <p className="text-midnight-sky-500">Timers in the file are ignored — the test has one time limit</p>}
                  </div>
                )
              })()}

              {/* Errors */}
              {parseResult.errors.length > 0 && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3">
                  <p className="mb-1.5 text-[11px] font-semibold text-red-700">
                    {parseResult.errors.length} row{parseResult.errors.length > 1 ? 's' : ''} skipped
                  </p>
                  {parseResult.errors.map((err, i) => (
                    <p key={i} className="text-[11px] text-red-600">{err.message}</p>
                  ))}
                </div>
              )}

              {/* Slides preview list */}
              {parseResult.slides.length > 0 ? (
                <div className="flex flex-col gap-1 rounded-xl border border-midnight-sky-100 p-1.5" style={{ maxHeight: 280, overflowY: 'auto' }}>
                  {parseResult.slides.map((s, i) => (
                    <div key={s.id} className="flex items-start gap-2.5 rounded-lg px-2.5 py-2 hover:bg-midnight-sky-50">
                      <span className="mt-0.5 w-5 shrink-0 text-right text-[11px] font-medium text-midnight-sky-400">{i + 1}</span>
                      <span className={cn('mt-0.5 shrink-0 rounded-md px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide', TYPE_COLOUR[s.type])}>
                        {s.pickMany ? 'Checkboxes' : TYPE_LABEL[s.type]}
                      </span>
                      <span className="text-[11px] leading-snug text-midnight-sky-700 line-clamp-2">
                        {s.question}
                        {dest === 'survey' && s.required === false && <span className="ml-1 text-midnight-sky-400">(optional)</span>}
                      </span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-xl border border-midnight-sky-100 bg-midnight-sky-50 py-8 text-center">
                  <p className="text-sm text-midnight-sky-400">No valid questions found in this file.</p>
                </div>
              )}


              <button
                onClick={() => setParseResult(null)}
                className="text-center text-[11px] text-midnight-sky-400 transition hover:text-midnight-sky-700"
              >
                ← Upload a different file
              </button>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className={cn('flex shrink-0 items-center justify-end gap-2.5 border-t border-midnight-sky-100 px-5', phone ? 'pb-[max(env(safe-area-inset-bottom),14px)] pt-3.5' : 'py-4')}>
          <button
            onClick={onClose}
            className={cn('rounded-xl border border-midnight-sky-200 text-sm text-midnight-sky-700 transition hover:bg-midnight-sky-50', phone ? 'px-4 py-3' : 'px-4 py-2')}
          >
            Cancel
          </button>
          <button
            onClick={() => { if (parseResult?.slides.length && dest) { onImport(parseResult.slides, dest); onClose() } }}
            disabled={!parseResult || parseResult.slides.length === 0 || !dest}
            className={cn('rounded-xl bg-sky-blue text-sm font-semibold text-white transition hover:opacity-90 disabled:opacity-40', phone ? 'flex-1 px-4 py-3' : 'px-4 py-2')}
          >
            {!parseResult?.slides.length
              ? 'Add questions'
              : !dest
                ? 'Choose where these go'
                : dest === 'test'
                  ? `Add ${parseResult.slides.length} to self-paced test`
                  : dest === 'survey'
                    ? `Add ${parseResult.slides.length} to survey`
                    : `Add ${parseResult.slides.length} as live question${parseResult.slides.length !== 1 ? 's' : ''}`}
          </button>
        </div>
      </motion.div>

      <input
        ref={fileRef} type="file" accept=".csv" className="hidden"
        onChange={e => { const f = e.target.files?.[0]; if (f) handleFile(f); e.target.value = '' }}
      />
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Slide Panel — dark navy left sidebar
   ───────────────────────────────────────────────────────────────────────── */

function SlidePanel({
  slides, selectedId, isImporting, addMenuAfter,
  onSelect, onDelete, onDuplicate, onDragEnd, onImport, onOpenSorter, onSetAddMenu, onAddQuestion, onAddContent, onAddCanvas, onAddLeaderboard, onOpenCsv,
  onAddTest, onAddSurvey, onAddTestQuestion, onImportCsvToTest, onToggleTestCollapsed,
}: {
  slides: Slide[]
  selectedId: string | null
  isImporting: boolean
  addMenuAfter: string | undefined
  onSelect: (id: string) => void
  onDelete: (id: string) => void
  onDuplicate: (id: string) => void
  onDragEnd: (e: DragEndEvent) => void
  onImport: (file: File) => void
  onOpenSorter: () => void
  onSetAddMenu: (id: string | undefined) => void
  onAddQuestion: (type: QType, afterId?: string) => void
  onAddContent: (template: ContentTemplate, afterId?: string) => void
  onAddCanvas: (afterId?: string) => void
  onAddLeaderboard: (afterId?: string) => void
  onOpenCsv: () => void
  onAddTest: (afterId?: string) => void
  onAddSurvey: (afterId?: string) => void
  onAddTestQuestion: (headerId: string) => void
  onImportCsvToTest: (headerId: string) => void
  onToggleTestCollapsed: (headerId: string) => void
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const fileRef  = useRef<HTMLInputElement>(null)
  const mergeRef = useRef<HTMLInputElement>(null)
  const importMenuRef = useRef<HTMLDivElement>(null)
  const [importMenuOpen, setImportMenuOpen] = useState(false)
  const [addMenuOpen, setAddMenuOpen] = useState<boolean>(() => {
    try { return localStorage.getItem('alaya-add-menu-open') !== 'false' } catch { return true }
  })

  // Close import dropdown when clicking outside
  useEffect(() => {
    if (!importMenuOpen) return
    const handler = (e: MouseEvent) => {
      if (importMenuRef.current && !importMenuRef.current.contains(e.target as Node)) {
        setImportMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [importMenuOpen])
  const toggleAddMenu = () => setAddMenuOpen(prev => {
    const next = !prev
    try { localStorage.setItem('alaya-add-menu-open', String(next)) } catch {}
    return next
  })

  return (
    <aside className="flex w-48 shrink-0 flex-col overflow-hidden border-r border-white/8 bg-[#14142b]">

      {/* Import / Sorter button row */}
      <div className="shrink-0 border-b border-white/10 p-3">
        <div className="flex gap-2">
          {/* Import / Merge dropdown */}
          <div ref={importMenuRef} className="relative flex-1">
            <button
              onClick={() => setImportMenuOpen(o => !o)}
              disabled={isImporting}
              className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-[#f97316] py-2 text-xs font-semibold text-white shadow-sm transition-all hover:bg-[#ea6c0a] active:scale-95 disabled:opacity-40"
            >
              {isImporting ? <LoadingDots /> : 'Import'}
            </button>
            <AnimatePresence>
              {importMenuOpen && (
                <motion.div
                  initial={{ opacity: 0, y: -4, scale: 0.97 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: -4, scale: 0.97 }}
                  transition={{ duration: 0.14, ease: [0.16, 1, 0.3, 1] }}
                  className="absolute left-0 top-full z-30 mt-1.5 w-52 overflow-hidden rounded-xl border border-white/10 bg-[#1e1e3a] py-1 shadow-2xl"
                >
                  <button
                    onClick={() => { fileRef.current?.click(); setImportMenuOpen(false) }}
                    className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-xs text-white/80 transition hover:bg-white/8 hover:text-white"
                  >
                    <Upload className="size-3.5 shrink-0 text-white/50" />
                    Import slides
                  </button>
                  <button
                    onClick={() => { onOpenCsv(); setImportMenuOpen(false) }}
                    className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-xs text-white/80 transition hover:bg-white/8 hover:text-white"
                  >
                    <FileText className="size-3.5 shrink-0 text-white/50" />
                    Import questions in CSV
                  </button>
                  <div className="mx-3 my-1 border-t border-white/8" />
                  <button
                    onClick={() => { mergeRef.current?.click(); setImportMenuOpen(false) }}
                    className="flex w-full items-center gap-2.5 px-3.5 py-2.5 text-left text-xs text-white/80 transition hover:bg-white/8 hover:text-white"
                  >
                    <Copy className="size-3.5 shrink-0 text-white/50" />
                    Append deck
                  </button>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <button
            onClick={onOpenSorter}
            title="Slide overview"
            className="flex items-center justify-center rounded-xl border border-sky-blue/40 bg-sky-blue/15 px-3 py-2 text-sky-blue transition-all hover:bg-sky-blue/25 hover:text-white active:scale-95"
          >
            <LayoutGrid className="size-4" />
          </button>
        </div>

        {/* Slides file input — PDF, HTML, images, video */}
        <input
          ref={fileRef} type="file"
          accept=".pdf,.html,.htm,text/html,image/*,video/mp4,video/webm,video/quicktime"
          className="hidden"
          onChange={e => { const f = e.target.files?.[0]; if (f) onImport(f); e.target.value = '' }}
        />
        {/* Merge file input — deck JSON only */}
        <input
          ref={mergeRef} type="file"
          accept=".json,.apulse"
          className="hidden"
          onChange={e => { const f = e.target.files?.[0]; if (f) onImport(f); e.target.value = '' }}
        />
      </div>

      {/* Slide list or empty state */}
      <div className="scrollbar-sidebar flex flex-1 flex-col overflow-y-auto py-2">
        {slides.length === 0 ? (
          /* Empty state — show question + content type cards */
          <div className="flex flex-1 flex-col gap-4 p-3">
            <div className="pt-2 text-center">
              <FileText className="mx-auto size-8 text-white/20" />
              <p className="mt-2 text-[11px] text-white/30">
                Import a PDF or start with a slide
              </p>
            </div>
            <div>
              <p className="mb-1.5 px-0.5 text-[9px] font-semibold uppercase tracking-wider text-white/40">
                Question
              </p>
              <div className="grid grid-cols-2 gap-1.5">
                {QTYPES.map(q => (
                  <button
                    key={q.type}
                    onClick={() => onAddQuestion(q.type)}
                    className="flex items-center justify-center rounded-xl border border-white/10 px-2 py-2.5 text-[9px] font-medium text-white/75 transition-all hover:border-white/25 hover:bg-white/10 hover:text-white"
                  >
                    {q.label}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <p className="mb-1.5 px-0.5 text-[9px] font-semibold uppercase tracking-wider text-white/40">
                Content
              </p>
              <div className="grid grid-cols-3 gap-1.5">
                {CONTENT_TEMPLATES.map(t => (
                  <button
                    key={t.template}
                    onClick={() => onAddContent(t.template)}
                    className="flex items-center justify-center rounded-xl border border-white/10 px-1 py-2.5 text-[9px] font-medium text-white/75 transition-all hover:border-white/25 hover:bg-white/10 hover:text-white"
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <p className="mb-1.5 px-0.5 text-[9px] font-semibold uppercase tracking-wider text-white/40">
                Custom
              </p>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  onClick={() => onAddCanvas()}
                  className="flex items-center justify-center rounded-xl border border-white/10 px-2 py-2.5 text-[9px] font-medium text-white/75 transition-all hover:border-white/25 hover:bg-white/10 hover:text-white"
                >
                  Custom Slide
                </button>
                <button
                  onClick={() => onAddLeaderboard()}
                  className="flex items-center justify-center rounded-xl border border-white/10 px-2 py-2.5 text-[9px] font-medium text-white/75 transition-all hover:border-white/25 hover:bg-white/10 hover:text-white"
                >
                  Leaderboard
                </button>
              </div>
              <div className="mt-1.5 flex flex-col gap-1.5">
                <button
                  onClick={() => onAddTest()}
                  className="flex items-center justify-center gap-1 rounded-xl border border-golden-sun/40 bg-golden-sun/10 px-1 py-2.5 text-[9px] font-semibold text-golden-sun transition-all hover:bg-golden-sun/20"
                >
                  <ClipboardCheck className="size-3 shrink-0" />
                  Self-paced test
                </button>
                <button
                  onClick={() => onAddSurvey()}
                  className="flex items-center justify-center gap-1 rounded-xl border border-hot-pink/50 bg-hot-pink/15 px-1 py-2.5 text-[9px] font-semibold text-[#ff5c9a] transition-all hover:bg-hot-pink/25"
                >
                  <ClipboardList className="size-3 shrink-0" />
                  Survey
                </button>
              </div>
            </div>
          </div>
        ) : (
          /* Drag-and-drop slide list */
          (() => {
            // Self-paced test blocks: a gold frame from header to end marker,
            // with the block's questions numbered Q1, Q2… inside it
            const ranges   = testRanges(slides)
            const memberOf = testMembership(slides)
            const headers  = new Map(slides.filter(x => x.type === 'testblock').map(x => [x.id, x as TestHeaderSlide]))
            const qNo      = new Map<string, number>()
            ranges.forEach(r => r.memberIds.forEach((id, i) => qNo.set(id, i + 1)))
            const folded = (s: Slide) => {
              const h = s.type === 'testend' ? (s as TestEndSlide).blockId : memberOf.get(s.id)
              return !!h && !!headers.get(h)?.collapsed
            }
            const visible = slides.filter(s => !folded(s))
            let n = 0
            const addBetween = (afterId: string, blockMode?: BlockKind) => (
              <AddBetweenButton
                isOpen={addMenuAfter === afterId}
                blockMode={blockMode}
                onToggle={() => onSetAddMenu(addMenuAfter === afterId ? undefined : afterId)}
                onAdd={(type) => onAddQuestion(type, afterId)}
                onAddContent={(template) => onAddContent(template, afterId)}
                onAddCanvas={() => onAddCanvas(afterId)}
                onAddLeaderboard={() => onAddLeaderboard(afterId)}
                onAddTest={() => onAddTest(afterId)}
                onAddSurvey={() => onAddSurvey(afterId)}
              />
            )
            // Gold frame for a self-paced test, pink for a survey
            const frameOf = (h: TestHeaderSlide | undefined) => blockKind(h) === 'survey'
              ? 'mx-0.5 border-hot-pink/70 bg-hot-pink/[0.07]'
              : 'mx-0.5 border-golden-sun/70 bg-golden-sun/[0.06]'
            return (
              <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
                <SortableContext items={visible.filter(s => s.type !== 'testend').map(s => s.id)} strategy={verticalListSortingStrategy}>
                  <div className="flex flex-col px-1 pb-1">
                    {visible.map(slide => {
                      if (slide.type === 'testblock') {
                        const h = slide as TestHeaderSlide
                        const r = ranges.find(x => x.headerId === h.id)
                        n++
                        return (
                          <div key={h.id} data-slide-id={h.id}>
                            <div className={cn(frameOf(h), 'mt-1 border-2 px-1 pt-1', h.collapsed ? 'mb-0.5 rounded-xl pb-1' : 'rounded-t-xl border-b-0')}>
                              <TestHeaderCard
                                header={h}
                                number={n}
                                questionCount={r?.memberIds.length ?? 0}
                                isSelected={selectedId === h.id}
                                onSelect={() => onSelect(h.id)}
                                onToggle={() => onToggleTestCollapsed(h.id)}
                                onDelete={() => onDelete(h.id)}
                                onDuplicate={() => onDuplicate(h.id)}
                              />
                              {!h.collapsed && addBetween(h.id, blockKind(h))}
                            </div>
                            {h.collapsed && addBetween(h.id)}
                          </div>
                        )
                      }
                      if (slide.type === 'testend') {
                        const e = slide as TestEndSlide
                        const h = headers.get(e.blockId)
                        return (
                          <div key={e.id} data-slide-id={e.id}>
                            <div className={cn(frameOf(h), 'mb-0.5 rounded-b-xl border-2 border-t-0 px-1.5 pb-1.5')}>
                              <TestEndRows
                                survey={blockKind(h) === 'survey'}
                                order={h?.afterOrder ?? 'lb-review'}
                                isSelected={selectedId === e.id}
                                onSelect={() => onSelect(e.id)}
                                onAddQuestion={() => onAddTestQuestion(e.blockId)}
                                onImportCsv={() => onImportCsvToTest(e.blockId)}
                              />
                            </div>
                            {addBetween(e.id)}
                          </div>
                        )
                      }
                      const inTest = memberOf.has(slide.id)
                      const blockHeader = inTest ? headers.get(memberOf.get(slide.id)!) : undefined
                      if (!inTest) n++
                      const own = (slide as QuestionSlide).theme
                      const shown = inTest && !TEST_THEMES.some(t => t.id === own)
                        ? { ...slide, theme: headers.get(memberOf.get(slide.id)!)?.theme ?? 'navy' } as Slide
                        : slide
                      return (
                        <div key={slide.id} data-slide-id={slide.id} className={inTest ? cn(frameOf(blockHeader), 'border-x-2 px-0.5') : undefined}>
                          <SlideThumbnail
                            slide={shown}
                            label={inTest ? `Q${qNo.get(slide.id)}` : String(n)}
                            isSelected={slide.id === selectedId}
                            onSelect={() => onSelect(slide.id)}
                            onDelete={() => onDelete(slide.id)}
                            onDuplicate={() => onDuplicate(slide.id)}
                          />
                          {addBetween(slide.id, inTest ? blockKind(blockHeader) : undefined)}
                        </div>
                      )
                    })}
                  </div>
                </SortableContext>
              </DndContext>
            )
          })()
        )}
      </div>

      {/* Bottom: add question / content at end (only when slides exist) */}
      {slides.length > 0 && (
        <div className="shrink-0 border-t border-white/10">
          {/* Toggle strip — always visible */}
          <button
            onClick={toggleAddMenu}
            className="flex w-full items-center justify-between px-3 py-2 text-[10px] font-semibold uppercase tracking-wider text-white/40 transition-all hover:bg-white/5 hover:text-white/65"
          >
            <span>Add slide</span>
            {addMenuOpen
              ? <ChevronDown className="size-3" />
              : <ChevronUp   className="size-3" />
            }
          </button>

          {/* Collapsible menu */}
          <AnimatePresence initial={false}>
            {addMenuOpen && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.18, ease: 'easeInOut' }}
                className="overflow-hidden"
              >
                <div className="space-y-1.5 px-3 pb-2">
                  <div>
                    <p className="mb-0.5 px-1 text-[9px] font-semibold uppercase tracking-wider text-white/40">
                      Question
                    </p>
                    <div className="grid grid-cols-2 gap-1">
                      {QTYPES.map(q => (
                        <button
                          key={q.type}
                          onClick={() => onAddQuestion(q.type, selectedId ?? undefined)}
                          className="flex items-center justify-center rounded-lg px-2 py-1 text-[10px] text-white/75 transition-all hover:bg-white/10 hover:text-white"
                        >
                          {q.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <p className="mb-0.5 px-1 text-[9px] font-semibold uppercase tracking-wider text-white/40">
                      Content
                    </p>
                    <div className="grid grid-cols-3 gap-1">
                      {CONTENT_TEMPLATES.map(t => (
                        <button
                          key={t.template}
                          onClick={() => onAddContent(t.template, selectedId ?? undefined)}
                          className="flex items-center justify-center rounded-lg px-1 py-1 text-[10px] text-white/75 transition-all hover:bg-white/10 hover:text-white"
                        >
                          {t.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    <button
                      onClick={() => onAddCanvas(selectedId ?? undefined)}
                      className="flex items-center justify-center rounded-lg px-2 py-1 text-[10px] text-white/75 transition-all hover:bg-white/10 hover:text-white"
                    >
                      Custom Slide
                    </button>
                    <button
                      onClick={() => onAddLeaderboard(selectedId ?? undefined)}
                      className="flex items-center justify-center rounded-lg px-2 py-1 text-[10px] text-white/75 transition-all hover:bg-white/10 hover:text-white"
                    >
                      Leaderboard
                    </button>
                  </div>
                  <div className="flex flex-col gap-1">
                    <button
                      onClick={() => onAddTest(selectedId ?? undefined)}
                      className="flex items-center justify-center gap-1 rounded-lg border border-golden-sun/30 bg-golden-sun/10 px-1 py-1 text-[10px] font-semibold text-golden-sun transition-all hover:bg-golden-sun/20"
                    >
                      <ClipboardCheck className="size-3 shrink-0" />
                      Self-paced test
                    </button>
                    <button
                      onClick={() => onAddSurvey(selectedId ?? undefined)}
                      className="flex items-center justify-center gap-1 rounded-lg border border-hot-pink/40 bg-hot-pink/15 px-1 py-1 text-[10px] font-semibold text-[#ff5c9a] transition-all hover:bg-hot-pink/25"
                    >
                      <ClipboardList className="size-3 shrink-0" />
                      Survey
                    </button>
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}
    </aside>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Slide Thumbnail — draggable card in the sidebar
   ───────────────────────────────────────────────────────────────────────── */

/* ─────────────────────────────────────────────────────────────────────────
   HtmlSlideThumbnail — renders a tiny, scaled-down live preview of the
   actual HTML slide content in the sidebar thumbnail. Uses an
   IntersectionObserver so iframes only mount when the thumbnail is near
   the viewport (avoids loading 30 iframes up-front). A ResizeObserver
   keeps the scale factor in sync with the container width.
   ───────────────────────────────────────────────────────────────────────── */

function HtmlSlideThumbnail({ slide }: { slide: HtmlSlide }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [shouldLoad, setShouldLoad] = useState(false)
  const [scale, setScale] = useState(0.16)
  const IFRAME_W = 1280
  const IFRAME_H = 720

  // Lazy-load: only mount the iframe once the thumbnail is near the viewport
  useEffect(() => {
    if (!containerRef.current) return
    if (shouldLoad) return
    const el = containerRef.current
    const obs = new IntersectionObserver(entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          setShouldLoad(true)
          obs.disconnect()
          break
        }
      }
    }, { rootMargin: '120px' })
    obs.observe(el)
    return () => obs.disconnect()
  }, [shouldLoad])

  // Dynamic scale: keep the iframe content fitting the container width
  useEffect(() => {
    if (!containerRef.current) return
    const el = containerRef.current
    const recompute = () => {
      const w = el.offsetWidth
      if (w > 0) setScale(w / IFRAME_W)
    }
    recompute()
    const ro = new ResizeObserver(recompute)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const srcDoc = useMemo(
    () => injectThumbnailNavScript(slide.html ?? '', slide.slideIndex ?? 0),
    [slide.html, slide.slideIndex],
  )

  return (
    <div ref={containerRef} className="relative h-full w-full overflow-hidden bg-white">
      {shouldLoad ? (
        <iframe
          srcDoc={srcDoc}
          sandbox="allow-scripts allow-popups allow-modals"
          title={slide.fileName}
          className="border-0"
          style={{
            width:           `${IFRAME_W}px`,
            height:          `${IFRAME_H}px`,
            transform:       `scale(${scale})`,
            transformOrigin: 'top left',
            pointerEvents:   'none',
          }}
        />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-1">
          <FileText className="size-4 text-midnight-sky-400" />
        </div>
      )}
    </div>
  )
}

/** Lightweight version of the nav script for thumbnails — no postMessage,
 *  no slide-change verification, no transition-disable cleanup. Just snap
 *  to the target internal slide as quickly as possible and stop. */
function injectThumbnailNavScript(html: string, slideIndex: number): string {
  if (slideIndex <= 0) return html
  const script = `
<script>
(function() {
  var target = ${slideIndex};
  function fireKey() {
    try {
      var ev = new KeyboardEvent('keydown', {
        key: 'ArrowRight', code: 'ArrowRight',
        keyCode: 39, which: 39, bubbles: true, cancelable: true,
      });
      document.dispatchEvent(ev);
    } catch (e) {}
  }
  function init() {
    // Kill all transitions/animations so the snapshot reaches its target instantly
    try {
      var s = document.createElement('style');
      s.textContent = '*,*::before,*::after { transition: none !important; animation-duration: 0s !important; animation-delay: 0s !important; }';
      (document.head || document.documentElement).appendChild(s);
    } catch (e) {}
    try { if (window.Reveal && Reveal.slide) { Reveal.slide(target); return; } } catch (e) {}
    try { if (window.impress) { window.impress().goto(target); return; } } catch (e) {}
    try { window.location.hash = '#/' + target; } catch (e) {}
    // Fire ArrowRights with tiny stagger
    for (var i = 0; i < target; i++) {
      setTimeout(fireKey, i * 12);
    }
  }
  if (document.readyState === 'complete') setTimeout(init, 40);
  else window.addEventListener('load', function() { setTimeout(init, 40); });
})();
</script>`
  if (html.includes('</body>')) return html.replace('</body>', script + '\n</body>')
  return html + script
}

/* Shared thumbnail content renderer — used by both the sidebar SlideThumbnail
   and the full-screen SlideSorter cards. Returns the inner coloured box content. */
function renderThumbContent(slide: Slide): ReactNode {
  if (slide.type === 'pdf') {
    const s = slide as PdfSlide
    return s.imgUrl ? (
      <img src={s.imgUrl} alt={`Page ${s.pageNum}`} className="h-full w-full object-cover" />
    ) : (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1">
        <FileText className="size-4 text-white/30" />
        <span className="text-[8px] text-white/25">Page {s.pageNum}</span>
      </div>
    )
  }
  if (slide.type === 'image') {
    const s = slide as ImageSlide
    return <img src={s.imgUrl} alt={s.fileName} className="h-full w-full object-cover" />
  }
  if (slide.type === 'video') {
    const s = slide as VideoSlide
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1">
        <Video className="size-4 text-white/40" />
        <span className="max-w-full truncate px-1 text-[8px] text-white/25">{s.fileName}</span>
      </div>
    )
  }
  if (slide.type === 'html') {
    return <HtmlSlideThumbnail slide={slide as HtmlSlide} />
  }
  if (slide.type === 'content') {
    const s = slide as ContentSlide
    const cInfo = CONTENT_TEMPLATES.find(t => t.template === s.template)
    return (
      <div
        className="flex h-full w-full items-center justify-center p-2"
        style={{ background: (() => { const bg = contentColors(s.theme).bg; return bg === 'transparent' ? '#f4f4f9' : themeFill(s.theme, bg) })() }}
      >
        <p className="text-center text-[9px] font-medium leading-snug line-clamp-2"
          style={{ color: contentColors(s.theme).text, opacity: s.title ? 1 : 0.4 }}>
          {s.title || cInfo?.label}
        </p>
      </div>
    )
  }
  if (slide.type === 'canvas') {
    const cs = slide as CanvasSlide
    const hasTable  = cs.elements.some(el => el.kind === 'table')
    const hasImgEl  = cs.elements.some(el => el.kind === 'image')
    const hasBgImg  = cs.bg.type === 'image'
    const hasImage  = hasImgEl || hasBgImg
    const firstText = cs.elements.find(el => el.kind === 'text') as CanvasTextEl | undefined
    const rawText   = firstText ? firstText.html.replace(/<[^>]*>/g, '').trim() : ''
    const isEmpty   = cs.elements.length === 0 && !hasBgImg
    return (
      <div
        className="flex h-full w-full items-center justify-center p-2"
        style={
          cs.bg.type === 'color'    ? { background:      cs.bg.value } :
          cs.bg.type === 'gradient' ? { backgroundImage: cs.bg.value } :
          { background: '#1a1a3e' }
        }
      >
        {rawText ? (
          <div className="flex w-full flex-col items-center gap-0.5">
            <p className="w-full text-center text-[9px] font-medium leading-snug line-clamp-2 text-white/80">{rawText}</p>
            {(hasTable || hasImage) && (
              <div className="flex items-center gap-1">
                {hasTable && <Table2    className="size-2.5 text-white/50" />}
                {hasImage  && <ImageIcon className="size-2.5 text-white/50" />}
              </div>
            )}
          </div>
        ) : isEmpty ? (
          <span className="text-[8px] text-white/30">Custom slide</span>
        ) : (hasBgImg && !hasTable && !hasImgEl) ? (
          <div className="flex flex-col items-center gap-1">
            <ImageIcon className="size-4 text-white/50" />
            <span className="text-[8px] text-white/40">Background image</span>
          </div>
        ) : (
          <div className="flex items-center gap-1.5">
            {hasTable && <Table2    className="size-4 text-white/50" />}
            {hasImage  && <ImageIcon className="size-4 text-white/50" />}
          </div>
        )}
      </div>
    )
  }
  if (slide.type === 'leaderboard') {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-midnight-sky-900">
        <Trophy className="size-4 text-hot-pink/60" />
        <span className="max-w-full px-1 text-center text-[8px] font-medium leading-tight text-white/35">Live quiz leaderboard</span>
      </div>
    )
  }
  if (slide.type === 'testblock' && blockKind(slide) === 'survey') {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-hot-pink">
        <ClipboardList className="size-4 text-white/80" />
        <span className="text-[8px] font-semibold text-white">Survey</span>
      </div>
    )
  }
  if (slide.type === 'testblock') {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1 bg-golden-sun">
        <ClipboardCheck className="size-4 text-midnight-sky-900/70" />
        <span className="text-[8px] font-semibold text-midnight-sky-900">Self-paced test block</span>
      </div>
    )
  }
  if (slide.type === 'testend') {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1 border border-dashed border-golden-sun/50 bg-midnight-sky-900">
        <span className="text-[8px] font-medium text-golden-sun/80">End of test · leaderboard and review</span>
      </div>
    )
  }
  // Question slides (mcq / wordcloud / openended / rating)
  const qs    = slide as QuestionSlide
  const qInfo = QTYPES.find(q => q.type === qs.type)
  return (
    <div
      className="flex h-full w-full items-center justify-center p-2"
      style={{ background: (() => { const bg = contentColors(qs.theme ?? 'navy').bg; return bg === 'transparent' ? '#f4f4f9' : themeFill(qs.theme, bg) })() }}
    >
      <p className="text-center text-[9px] font-medium leading-snug line-clamp-2"
        style={{ color: contentColors(qs.theme ?? 'navy').text, opacity: qs.question ? 1 : 0.35 }}>
        {qs.question || qInfo?.label}
      </p>
    </div>
  )
}

function SlideThumbnail({
  slide, label, isSelected, onSelect, onDelete, onDuplicate,
}: {
  slide: Slide
  /** Number shown beside the card — "3", or "Q2" inside a test block */
  label: string
  isSelected: boolean
  onSelect: () => void
  onDelete: () => void
  onDuplicate: () => void
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: slide.id })

  const style = {
    transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
    transition,
    opacity: isDragging ? 0.4 : 1,
  }

  const isQuestionSlide = slide.type === 'mcq' || slide.type === 'wordcloud' || slide.type === 'openended' || slide.type === 'rating' || slide.type === 'ranking'
  const isContentSlide  = slide.type === 'content'
  const qInfo = isQuestionSlide ? QTYPES.find(q => q.type === (slide as QuestionSlide).type) : null
  const cInfo = isContentSlide  ? CONTENT_TEMPLATES.find(t => t.template === (slide as ContentSlide).template) : null

  return (
    <div ref={setNodeRef} style={style} {...attributes} className="group relative my-0.5">
      <button
        onClick={onSelect}
        {...listeners}
        className={cn(
          'relative flex w-full items-start gap-1.5 rounded-xl px-1.5 py-1 text-left transition-all cursor-grab active:cursor-grabbing',
          isSelected ? 'bg-white/15 ring-1 ring-hot-pink/70' : 'hover:bg-white/8',
        )}
      >
        {/* Slide number */}
        <span className={cn('mt-1 w-4 shrink-0 text-[10px] font-medium', label.startsWith('Q') ? 'text-golden-sun' : 'text-white/60')}>
          {label}
        </span>

        {/* Thumbnail */}
        <div className="aspect-video flex-1 overflow-hidden rounded-lg bg-midnight-sky-800">
          {renderThumbContent(slide)}
        </div>

        {/* Question type badge */}
        {qInfo && (
          <span
            className="absolute right-3 top-3 rounded-md px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wider"
            style={{
              backgroundColor: `${contentColors((slide as QuestionSlide).theme ?? 'navy').accent}22`,
              color: contentColors((slide as QuestionSlide).theme ?? 'navy').accent,
            }}
          >
            {qInfo.badge}
          </span>
        )}
        {/* Content slide badge */}
        {cInfo && (
          <span
            className="absolute right-3 top-3 rounded-md px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wider"
            style={{
              backgroundColor: `${contentColors((slide as ContentSlide).theme).accent}22`,
              color: contentColors((slide as ContentSlide).theme).accent,
            }}
          >
            {(slide as ContentSlide).template.slice(0, 1).toUpperCase()}
          </span>
        )}
        {/* Canvas badge */}
        {slide.type === 'canvas' && (
          <span className="absolute right-3 top-3 rounded-md bg-sky-blue/15 px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wider text-sky-blue/70">
            CS
          </span>
        )}
        {/* HTML badge — shows split index if part of a split deck */}
        {slide.type === 'html' && (
          <span className="absolute right-3 top-3 rounded-md bg-golden-sun/20 px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wider text-golden-sun/80">
            {(slide as HtmlSlide).slideTotal && (slide as HtmlSlide).slideTotal! > 1
              ? `HTML ${((slide as HtmlSlide).slideIndex ?? 0) + 1}/${(slide as HtmlSlide).slideTotal}`
              : 'HTML'}
          </span>
        )}
        {slide.type === 'leaderboard' && (
          <span className="absolute right-3 top-3 rounded-md bg-hot-pink/15 px-1.5 py-0.5 text-[8px] font-bold uppercase tracking-wider text-hot-pink/70">
            LB
          </span>
        )}
      </button>

      {/* Drag handle — appears on hover, left edge */}
      {/* Duplicate button — bottom left, faint at rest, clear on hover */}
      <button
        onClick={e => { e.stopPropagation(); onDuplicate() }}
        title="Duplicate slide"
        className="absolute bottom-2 left-8 rounded-md p-0.5 text-white/35 transition-all [filter:drop-shadow(0_1px_3px_rgba(0,0,0,0.85))] group-hover:text-white/70 hover:!text-sky-blue"
      >
        <Copy className="size-3" />
      </button>

      {/* Delete button — bottom right, faint at rest, clear on hover */}
      <button
        onClick={e => { e.stopPropagation(); onDelete() }}
        title="Delete slide"
        className="absolute bottom-2 right-2 rounded-md p-0.5 text-white/35 transition-all [filter:drop-shadow(0_1px_3px_rgba(0,0,0,0.85))] group-hover:text-white/70 hover:!text-red-400"
      >
        <Trash2 className="size-3" />
      </button>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Add-between button — the "+" row between slides
   ───────────────────────────────────────────────────────────────────────── */

/* ─────────────────────────────────────────────────────────────────────────
   SlideSorter — full-screen slide overview / drag-to-reorder grid
   ───────────────────────────────────────────────────────────────────────── */

function SlideSorterCard({
  slide, index, isSelected, onClick, onDelete, onDuplicate,
}: {
  slide: Slide
  index: number
  isSelected: boolean
  onClick: () => void
  onDelete: () => void
  onDuplicate: () => void
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: slide.id })

  return (
    <div
      ref={setNodeRef}
      style={{
        transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
        transition,
        opacity: isDragging ? 0.35 : 1,
      }}
      {...attributes}
      className="group flex flex-col gap-1.5"
    >
      {/* Card + action buttons share this relative wrapper */}
      <div className="relative">
        <button
          onClick={onClick}
          {...listeners}
          className={cn(
            'relative aspect-video w-full overflow-hidden rounded-xl bg-midnight-sky-800 transition-all cursor-grab active:cursor-grabbing',
            isSelected ? 'ring-2 ring-hot-pink' : 'ring-1 ring-white/10 hover:ring-white/30',
          )}
        >
          {renderThumbContent(slide)}
        </button>

        {/* Duplicate — bottom left */}
        <button
          onClick={e => { e.stopPropagation(); onDuplicate() }}
          title="Duplicate slide"
          className="absolute bottom-2 left-2 rounded-md p-1 text-white/35 transition-all [filter:drop-shadow(0_1px_3px_rgba(0,0,0,0.85))] group-hover:text-white/70 hover:!text-sky-blue"
        >
          <Copy className="size-3.5" />
        </button>

        {/* Delete — bottom right */}
        <button
          onClick={e => { e.stopPropagation(); onDelete() }}
          title="Delete slide"
          className="absolute bottom-2 right-2 rounded-md p-1 text-white/35 transition-all [filter:drop-shadow(0_1px_3px_rgba(0,0,0,0.85))] group-hover:text-white/70 hover:!text-red-400"
        >
          <Trash2 className="size-3.5" />
        </button>
      </div>

      <span className="text-center text-[10px] text-white/65">{index + 1}</span>
    </div>
  )
}

function SlideSorter({
  slides, selectedId, onDragEnd, onSelect, onClose, onDelete, onDuplicate,
}: {
  slides: Slide[]
  selectedId: string | null
  onDragEnd: (e: DragEndEvent) => void
  onSelect: (id: string) => void
  onClose: () => void
  onDelete: (id: string) => void
  onDuplicate: (id: string) => void
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [onClose])

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-[#0d0d20]">
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between border-b border-white/10 px-6 py-3">
        <div className="flex items-center gap-2">
          <LayoutGrid className="size-4 text-white/50" />
          <span className="text-sm font-semibold text-white/80">Slide Overview</span>
          <span className="rounded-md bg-white/12 px-2 py-0.5 text-[11px] text-white/65">{slides.length} slides</span>
        </div>
        <button
          onClick={onClose}
          className="rounded-lg p-1.5 text-white/40 transition-all hover:bg-white/10 hover:text-white"
          title="Close (Esc)"
        >
          <X className="size-4" />
        </button>
      </div>

      {/* Grid */}
      <div className="flex-1 overflow-y-auto p-6">
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={slides.map(s => s.id)} strategy={rectSortingStrategy}>
            <div className="grid grid-cols-3 gap-4 lg:grid-cols-4 xl:grid-cols-5">
              {slides.map((slide, idx) => (
                <SlideSorterCard
                  key={slide.id}
                  slide={slide}
                  index={idx}
                  isSelected={slide.id === selectedId}
                  onClick={() => { onSelect(slide.id); onClose() }}
                  onDelete={() => onDelete(slide.id)}
                  onDuplicate={() => onDuplicate(slide.id)}
                />
              ))}
            </div>
          </SortableContext>
        </DndContext>
      </div>
    </div>
  )
}

function AddBetweenButton({
  isOpen, onToggle, onAdd, onAddContent, onAddCanvas, onAddLeaderboard, onAddTest, onAddSurvey, blockMode,
}: {
  isOpen: boolean
  onToggle: () => void
  onAdd: (type: QType) => void
  onAddContent: (template: ContentTemplate) => void
  onAddCanvas: () => void
  onAddLeaderboard: () => void
  onAddTest: () => void
  onAddSurvey: () => void
  /** Inside a test or survey block: only questions can go here */
  blockMode?: BlockKind
}) {
  const survey = blockMode === 'survey'
  return (
    <div className="px-2">
      <button
        onClick={onToggle}
        className="flex w-full items-center justify-center py-0.5"
      >
        <span className={cn(
          'flex items-center gap-1 rounded-full px-2 py-0.5 text-[9px] font-medium transition-all',
          isOpen
            ? 'bg-hot-pink/20 text-hot-pink'
            : 'text-white/20 hover:bg-white/10 hover:text-white/50',
        )}>
          <Plus className="size-2.5" />
          {isOpen ? 'Add slide here' : 'Insert slide here'}
        </span>
      </button>

      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0, y: -4, scale: 0.97 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.97 }}
            transition={{ duration: 0.15, ease: [0.16, 1, 0.3, 1] }}
            className="mb-1 mt-0.5 rounded-xl border border-white/15 bg-midnight-sky-800 p-1.5 shadow-xl"
          >
            {blockMode ? (
              <>
                <p className={cn('mb-1 px-1 text-[8px] font-semibold uppercase tracking-wider', survey ? 'text-[#ff5c9a]' : 'text-golden-sun/80')}>
                  {survey ? 'Add to the survey' : 'Add to the test'}
                </p>
                <div className="grid grid-cols-2 gap-1">
                  {QTYPES.map(q => (
                    <button
                      key={q.type}
                      onClick={() => onAdd(q.type)}
                      className={cn('flex items-center justify-center rounded-lg px-1 py-1.5 text-[9px] font-medium transition-all',
                        survey ? 'bg-hot-pink/15 text-[#ff7aae] hover:bg-hot-pink/30' : 'bg-golden-sun/10 text-golden-sun hover:bg-golden-sun/25')}
                    >
                      {q.label}
                    </button>
                  ))}
                </div>
                <p className="mt-1 px-1 text-center text-[8px] leading-snug text-white/35">
                  {survey ? 'Nothing is marked — you choose which questions must be answered' : 'Multiple choice marks itself; you mark the others afterwards'}
                </p>
              </>
            ) : (<>
            <p className="mb-1 px-1 text-[8px] font-semibold uppercase tracking-wider text-white/25">Question</p>
            <div className="mb-1.5 grid grid-cols-2 gap-1">
              {QTYPES.map(q => (
                <button
                  key={q.type}
                  onClick={() => onAdd(q.type)}
                  className="flex items-center justify-center rounded-lg px-1 py-1.5 text-[9px] font-medium text-white/60 transition-all hover:bg-white/10 hover:text-white"
                >
                  {q.label}
                </button>
              ))}
            </div>
            <div className="border-t border-white/10 pt-1.5">
              <p className="mb-1 px-1 text-[8px] font-semibold uppercase tracking-wider text-white/25">Content</p>
              <div className="grid grid-cols-3 gap-1">
                {CONTENT_TEMPLATES.map(t => (
                  <button
                    key={t.template}
                    onClick={() => onAddContent(t.template)}
                    className="flex items-center justify-center rounded-lg px-1 py-1.5 text-[9px] font-medium text-white/60 transition-all hover:bg-white/10 hover:text-white"
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              <div className="mt-1 grid grid-cols-2 gap-1">
                <button
                  onClick={onAddCanvas}
                  className="flex items-center justify-center rounded-lg px-1 py-1.5 text-[9px] font-medium text-white/60 transition-all hover:bg-white/10 hover:text-white"
                >
                  Custom Slide
                </button>
                <button
                  onClick={onAddLeaderboard}
                  className="flex items-center justify-center rounded-lg px-1 py-1.5 text-[9px] font-medium text-white/60 transition-all hover:bg-white/10 hover:text-white"
                >
                  Leaderboard
                </button>
              </div>
              <div className="mt-1 flex flex-col gap-1">
                <button
                  onClick={onAddTest}
                  className="flex items-center justify-center gap-1 rounded-lg bg-golden-sun/10 px-1 py-1.5 text-[9px] font-semibold text-golden-sun transition-all hover:bg-golden-sun/20"
                >
                  <ClipboardCheck className="size-2.5 shrink-0" />
                  Self-paced test
                </button>
                <button
                  onClick={onAddSurvey}
                  className="flex items-center justify-center gap-1 rounded-lg bg-hot-pink/15 px-1 py-1.5 text-[9px] font-semibold text-[#ff5c9a] transition-all hover:bg-hot-pink/25"
                >
                  <ClipboardList className="size-2.5 shrink-0" />
                  Survey
                </button>
              </div>
            </div>
            </>)}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Slide Editor — right panel
   ───────────────────────────────────────────────────────────────────────── */

/* ─────────────────────────────────────────────────────────────────────────
   HTML slide editor — preview, internal-slide selector, and split tool.
   Uses the shared PersistentHtmlIframe so selecting different split slides
   in the sidebar navigates inside the same iframe (no remount, no
   key-press shuffle every click).
   ───────────────────────────────────────────────────────────────────────── */

/** Auto-detect how many internal slides an HTML deck contains, by parsing the
 *  string for common slideshow framework markers. Returns null if unsure. */
function detectHtmlSlideCount(html: string): number | null {
  if (!html || typeof DOMParser === 'undefined') return null
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    // Ordered by specificity — most-specific framework markers first
    const selectors = [
      '.reveal .slides > section',  // reveal.js horizontal slides
      '.reveal > .slides > section',
      '.slides > section',          // generic reveal-style
      '#impress .step',             // impress.js
      '.step',                      // impress.js fallback
      '[data-slide]',               // custom decks
      'section.slide',              // PowerPoint exports
      'div.slide',                  // PowerPoint / Keynote exports
      '.slide',                     // generic fallback
    ]
    for (const sel of selectors) {
      const count = doc.querySelectorAll(sel).length
      if (count > 1) return count
    }
    return null
  } catch {
    return null
  }
}

function HtmlSlideEditor({
  slide, onUpdate, onSplit,
}: {
  slide:    HtmlSlide
  onUpdate: (patch: Partial<HtmlSlide>) => void
  onSplit:  (count: number) => void
}) {
  // Auto-detect once per HTML file (heavy DOM parsing, no need to redo)
  const detected = React.useMemo(() => detectHtmlSlideCount(slide.html), [slide.html])
  const [splitOpen,  setSplitOpen]  = useState(false)
  const [splitCount, setSplitCount] = useState(slide.slideTotal ?? detected ?? 5)

  const isSplit  = slide.slideTotal !== undefined && slide.slideTotal > 1
  const current  = (slide.slideIndex ?? 0) + 1
  const totalLbl = slide.slideTotal ?? 1

  const confirmSplit = () => {
    const n = Math.max(2, Math.min(100, Math.floor(splitCount)))
    onSplit(n)
    setSplitOpen(false)
  }

  return (
    <div className="flex flex-1 flex-col bg-midnight-sky-900 px-4 py-2">
      {/* Top bar — filename + slide info + split control */}
      <div className="mb-2 flex items-center gap-2">
        <div className="flex items-center gap-2 text-xs text-white/45">
          <FileText className="size-3.5" />
          <span className="font-medium">{slide.fileName}</span>
          <span className="text-white/25">· HTML</span>
        </div>

        {isSplit && (
          <span className="rounded-full bg-golden-sun/15 px-2 py-0.5 text-[10px] font-semibold text-golden-sun">
            Slide {current} of {totalLbl}
          </span>
        )}

        <div className="flex-1" />

        {/* Internal slide picker — appears once split */}
        {isSplit && (
          <label className="flex items-center gap-1.5 text-[11px] text-white/55">
            <span>Show internal slide</span>
            <input
              type="number"
              min={1}
              max={totalLbl}
              value={current}
              onChange={e => {
                const v = Math.max(1, Math.min(totalLbl, parseInt(e.target.value || '1', 10)))
                onUpdate({ slideIndex: v - 1 })
              }}
              className="w-12 rounded-md border border-white/15 bg-white/5 px-1.5 py-0.5 text-center text-white outline-none focus:border-hot-pink/60"
            />
            <span className="text-white/35">/ {totalLbl}</span>
          </label>
        )}

        {!isSplit && (
          <button
            onClick={() => setSplitOpen(true)}
            className="flex items-center gap-1.5 rounded-lg border border-golden-sun/30 bg-golden-sun/10 px-2.5 py-1 text-[11px] font-semibold text-golden-sun transition hover:border-golden-sun/50 hover:bg-golden-sun/15"
            title="If your HTML file contains multiple internal slides, split them into separate Pulse slides so you can insert questions between them."
          >
            <Plus className="size-3" />
            {detected ? `Split into ${detected} slides` : 'Split into multiple slides'}
          </button>
        )}
      </div>

      {/* Helper hint */}
      {!isSplit && (
        <p className="mb-3 text-[11px] font-light leading-snug text-white/40">
          {detected ? (
            <>
              <span className="font-semibold text-fresh-green">Detected {detected} internal slides.</span>
              {' '}Split them into separate Pulse slides so you can insert question slides between them while keeping all JavaScript animations intact.
            </>
          ) : (
            <>If your HTML file is a slideshow (reveal.js, impress.js, etc.), splitting it lets you insert question slides between its internal slides while keeping all JavaScript animations intact.</>
          )}
        </p>
      )}

      {/* Iframe preview — persistent across slide selections in the same
          html group, so clicking different split slides in the sidebar
          navigates the existing iframe instead of remounting it.
          For split decks, interactive is disabled so the HTML's internal
          next/prev buttons can't desync the iframe from the Pulse slide
          index (which would leave the wrong slide showing on revisit). */}
      <div className="relative flex-1 overflow-hidden rounded-2xl bg-white shadow-[0_24px_80px_-12px_rgba(0,0,0,0.6)]">
        <PersistentHtmlIframe
          key={`${slide.fileName}::${slide.slideTotal ?? 0}`}
          html={slide.html}
          fileName={slide.fileName}
          visible={true}
          targetIndex={slide.slideIndex ?? 0}
          interactive={(slide.slideTotal ?? 0) <= 1}
          containerClassName="absolute inset-0"
        />
      </div>

      {/* Split modal */}
      <AnimatePresence>
        {splitOpen && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm"
            onClick={() => setSplitOpen(false)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              onClick={e => e.stopPropagation()}
              className="w-full max-w-md rounded-2xl border border-white/10 bg-midnight-sky-800 p-7 shadow-2xl"
            >
              <h3 className="text-lg font-semibold text-white">Split HTML into multiple slides</h3>
              <p className="mt-1.5 text-sm font-light leading-relaxed text-white/55">
                Each internal slide becomes its own Pulse slide — you can insert question slides between them.
              </p>

              {/* Auto-detection result */}
              {detected ? (
                <div className="mt-4 flex items-center gap-2 rounded-xl border border-fresh-green/30 bg-fresh-green/10 px-3.5 py-2.5">
                  <span className="text-base">✓</span>
                  <p className="flex-1 text-xs leading-snug text-fresh-green/90">
                    Auto-detected <span className="font-bold">{detected} slides</span> in <span className="font-medium text-white/80">{slide.fileName}</span>. Adjust below if needed.
                  </p>
                </div>
              ) : (
                <div className="mt-4 rounded-xl border border-golden-sun/30 bg-golden-sun/10 px-3.5 py-2.5">
                  <p className="text-xs leading-snug text-golden-sun/90">
                    <span className="font-semibold">No separate slides found in {slide.fileName}.</span>{' '}
                    If it's an interactive app — a quiz, game or form you click through — don't split it:
                    split copies can't jump to its later pages. Keep it as one slide and click through it during the show.
                  </p>
                </div>
              )}

              <div className="mt-4 flex items-center gap-3">
                <label className="text-sm text-white/60">Number of slides</label>
                <input
                  type="number"
                  min={2}
                  max={100}
                  value={splitCount}
                  onChange={e => setSplitCount(parseInt(e.target.value || '2', 10))}
                  onKeyDown={e => e.key === 'Enter' && confirmSplit()}
                  autoFocus
                  className="w-20 rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-center text-white outline-none focus:border-hot-pink/60"
                />
              </div>
              <p className="mt-3 text-[11px] font-light leading-relaxed text-white/35">
                Tip: this uses URL hash navigation (<span className="font-mono text-white/55">#/0</span>, <span className="font-mono text-white/55">#/1</span>, …). Most HTML slideshow frameworks support this out of the box. If your file doesn't, all split slides will show the first slide.
              </p>
              <div className="mt-6 flex gap-2.5">
                <button
                  onClick={() => setSplitOpen(false)}
                  className="flex-1 rounded-xl border border-white/15 bg-white/5 py-2.5 text-sm font-medium text-white transition hover:bg-white/10"
                >
                  Cancel
                </button>
                <button
                  onClick={confirmSplit}
                  className="flex-1 rounded-xl bg-hot-pink py-2.5 text-sm font-medium text-white shadow-[0_0_20px_-4px] shadow-hot-pink/50 transition hover:shadow-[0_0_28px_-2px] hover:shadow-hot-pink/70"
                >
                  Split into {Math.max(2, Math.min(100, Math.floor(splitCount)))}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

function SlideEditor({ slide, onUpdate, onSplitHtml, onPushHistory }: {
  slide: Slide
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onUpdate: (id: string, patch: any) => void
  onSplitHtml?: (id: string, count: number) => void
  onPushHistory?: () => void
}) {
  // A test question with no colour of its own previews in the test's colour
  const testCtx = useContext(TestQuestionCtx)
  if (slide.type === 'pdf') {
    if (!slide.imgUrl) {
      return (
        <div className="flex flex-1 items-center justify-center bg-midnight-sky-900 p-10">
          <div className="flex flex-col items-center gap-5 text-center">
            <div className="flex size-16 items-center justify-center rounded-2xl bg-white/8">
              <FileText className="size-8 text-white/30" />
            </div>
            <div>
              <p className="text-base font-semibold text-white/70">Page {slide.pageNum}</p>
              <p className="mt-2 max-w-xs text-sm font-light leading-relaxed text-white/40">
                PDF images aren't saved to the cloud to keep file sizes small.
                Re-import your PDF using the button in the left panel to restore this slide.
              </p>
            </div>
          </div>
        </div>
      )
    }
    return (
      <div className="flex flex-1 items-center justify-center bg-midnight-sky-900 p-10">
        <img
          src={slide.imgUrl}
          alt={`Slide ${slide.pageNum}`}
          className="max-h-full max-w-full rounded-2xl shadow-[0_24px_80px_-12px_rgba(0,0,0,0.6)]"
        />
      </div>
    )
  }

  if (slide.type === 'image') {
    return (
      <div className="flex flex-1 items-center justify-center bg-midnight-sky-900 p-10">
        <img
          src={slide.imgUrl}
          alt={slide.fileName}
          className="max-h-full max-w-full rounded-2xl shadow-[0_24px_80px_-12px_rgba(0,0,0,0.6)]"
        />
      </div>
    )
  }

  if (slide.type === 'video') {
    return (
      <div className="flex flex-1 items-center justify-center bg-midnight-sky-900 p-10">
        {slide.videoUrl ? (
          <video
            src={slide.videoUrl}
            controls
            className="max-h-full max-w-full rounded-2xl shadow-[0_24px_80px_-12px_rgba(0,0,0,0.6)]"
          />
        ) : (
          <div className="flex flex-col items-center gap-5 text-center">
            <div className="flex size-16 items-center justify-center rounded-2xl bg-white/8">
              <Video className="size-8 text-white/30" />
            </div>
            <div>
              <p className="text-base font-semibold text-white/70">{slide.fileName}</p>
              <p className="mt-2 max-w-xs text-sm font-light leading-relaxed text-white/40">
                Video slides live in this browser session only and can't be saved to the cloud.
                Re-import the video to restore it.
              </p>
            </div>
          </div>
        )}
      </div>
    )
  }

  if (slide.type === 'html') {
    return (
      <HtmlSlideEditor
        slide={slide}
        onUpdate={patch => onUpdate(slide.id, patch)}
        onSplit={count => onSplitHtml?.(slide.id, count)}
      />
    )
  }

  if (slide.type === 'content') {
    return (
      <div className="scrollbar-panel flex flex-1 flex-col overflow-auto" style={{ background: '#f8f7f5' }}>
        <div className="w-full max-w-3xl px-5 py-4 xl:max-w-[1600px]">
          <ContentEditor slide={slide} onUpdate={patch => onUpdate(slide.id, patch)} onPushHistory={onPushHistory} />
        </div>
      </div>
    )
  }

  if (slide.type === 'canvas') {
    return (
      <div className="scrollbar-panel flex flex-1 flex-col overflow-auto" style={{ background: '#f8f7f5' }}>
        <div className="w-full px-5 py-4">
          <CanvasEditor slide={slide} onUpdate={patch => onUpdate(slide.id, patch)} onPushHistory={onPushHistory} />
        </div>
      </div>
    )
  }

  if (slide.type === 'leaderboard') {
    const lb = slide as LeaderboardSlide
    const lbBg = lb.bg ?? { type: 'color' as const, value: '#000079' }
    const lbBgStyle: React.CSSProperties =
      lbBg.type === 'color'    ? { backgroundColor: lbBg.value } :
      lbBg.type === 'gradient' ? { backgroundImage: lbBg.value } :
      { backgroundImage: `url(${lbBg.value})`, backgroundSize: 'cover', backgroundPosition: 'center' }
    return (
      <div className="scrollbar-panel flex flex-1 flex-col overflow-auto p-4 gap-3" style={{ background: '#f8f7f5' }}>
        <p className="text-[10px] font-semibold uppercase tracking-wider text-midnight-sky-500">Background</p>
        <BgPanel
          bg={lbBg}
          onChange={bg => { onPushHistory?.(); onUpdate(slide.id, { bg } as Partial<LeaderboardSlide>) }}
        />
        {/* Mini preview */}
        <div className="relative aspect-video w-full overflow-hidden rounded-2xl shadow-md" style={lbBgStyle}>
          {/* Overlay glow orbs like the real leaderboard */}
          <div aria-hidden className="pointer-events-none absolute inset-0">
            <div className="absolute left-1/2 top-0 h-48 w-48 -translate-x-1/2 rounded-full bg-golden-sun/12 blur-[80px]" />
            <div className="absolute bottom-0 left-[8%] h-32 w-32 rounded-full bg-hot-pink/12 blur-[60px]" />
            <div className="absolute bottom-0 right-[8%] h-32 w-32 rounded-full bg-sky-blue/12 blur-[60px]" />
          </div>
          <div className="relative flex h-full flex-col items-center justify-center gap-3 text-center">
            <div className="flex items-center gap-2">
              <Trophy className="size-7 text-golden-sun drop-shadow-[0_0_12px_rgba(255,199,9,0.55)]" />
              <span className="text-2xl font-extrabold tracking-tight text-white">LEADERBOARD</span>
              <Trophy className="size-7 text-golden-sun drop-shadow-[0_0_12px_rgba(255,199,9,0.55)]" />
            </div>
            <p className="text-xs font-light text-white/50">Top 10 scores appear here during a live session</p>
          </div>
        </div>
      </div>
    )
  }

  // Question slides — editor form, then the 16:9 slide preview: below it on a
  // narrow window, beside it (staying in view while you scroll) on a wide one
  return (
    <div className="scrollbar-panel flex flex-1 flex-col overflow-auto" style={{ background: '#f8f7f5' }}>
      <div className={WIDE_GRID}>
      {/* Editor form */}
      <div className="max-w-3xl px-5 py-4 xl:max-w-none xl:px-0">
        <QuestionEditor slide={slide as QuestionSlide} onUpdate={patch => onUpdate(slide.id, patch)} hidePreview onPushHistory={onPushHistory} />
      </div>
      {/* Slide preview */}
      <div className="max-w-3xl px-5 pb-6 xl:sticky xl:top-4 xl:max-w-none xl:px-0 xl:pb-0 xl:pt-4">
        <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-midnight-sky-500">
          Slide preview
        </p>
        <SlidePreviewCard slide={testCtx
          ? { ...(slide as QuestionSlide), theme: TEST_THEMES.some(t => t.id === (slide as QuestionSlide).theme) ? (slide as QuestionSlide).theme : (testCtx.testTheme ?? 'navy') }
          : slide as QuestionSlide} />
      </div>
      </div>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   fileToImageDataUrl — converts any image or PDF (page 1) to a data URL.
   Used by SlideImagePicker and the canvas "Add Image" handler so both
   spots accept PDFs without duplicating the PDF.js rendering logic.
   ───────────────────────────────────────────────────────────────────────── */

async function fileToImageDataUrl(file: File): Promise<string> {
  if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
    const buf      = await file.arrayBuffer()
    const pdfjsLib = await getPdfjs()
    const pdf      = await pdfjsLib.getDocument({ data: buf }).promise
    const page = await pdf.getPage(1)
    const vp   = page.getViewport({ scale: 2.0 })
    const canvas  = document.createElement('canvas')
    canvas.width  = vp.width
    canvas.height = vp.height
    await page.render({ canvas, canvasContext: canvas.getContext('2d')!, viewport: vp }).promise
    return canvas.toDataURL('image/jpeg', 0.92)
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload  = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

/* ─────────────────────────────────────────────────────────────────────────
   SlideImagePicker — reusable image upload widget for question + content slides
   ───────────────────────────────────────────────────────────────────────── */

function SlideImagePicker({ imgUrl, onChange }: {
  imgUrl?: string
  onChange: (url: string | undefined) => void
}) {
  const fileRef = useRef<HTMLInputElement>(null)

  const handleFile = (file: File) => {
    fileToImageDataUrl(file).then(onChange).catch(console.error)
  }

  if (imgUrl) {
    return (
      <div className="flex items-start gap-3">
        <div className="relative">
          <img src={imgUrl} alt="" className="h-20 max-w-[180px] rounded-xl border border-midnight-sky-100 object-cover shadow-sm" />
          <button
            onClick={() => onChange(undefined)}
            className="absolute -right-2 -top-2 flex size-5 items-center justify-center rounded-full bg-red-500 text-white shadow-sm transition hover:bg-red-600"
          >
            <X className="size-3" />
          </button>
        </div>
        <div className="flex flex-col gap-1.5 pt-1">
          <button
            onClick={() => fileRef.current?.click()}
            className="text-[11px] text-midnight-sky-400 transition hover:text-midnight-sky-700"
          >
            Change image
          </button>
          <input ref={fileRef} type="file" accept="image/*,.pdf" className="hidden"
            onChange={e => { const f = e.target.files?.[0]; if (f) handleFile(f); e.target.value = '' }} />
        </div>
      </div>
    )
  }

  return (
    <>
      <button
        onClick={() => fileRef.current?.click()}
        className="flex items-center gap-2 rounded-xl border border-dashed border-midnight-sky-300 px-4 py-2.5 text-sm text-midnight-sky-700 transition hover:border-hot-pink hover:text-hot-pink"
      >
        <Upload className="size-3.5" />
        Upload image
      </button>
      <input ref={fileRef} type="file" accept="image/*" className="hidden"
        onChange={e => { const f = e.target.files?.[0]; if (f) handleFile(f); e.target.value = '' }} />
    </>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Question Editor — form for all 4 types
   ───────────────────────────────────────────────────────────────────────── */

function QuestionEditor({ slide, onUpdate, hidePreview = false, onPushHistory }: {
  slide: QuestionSlide
  onUpdate: (patch: Partial<QuestionSlide>) => void
  hidePreview?: boolean
  onPushHistory?: () => void
}) {
  const qInfo = QTYPES.find(q => q.type === slide.type)!
  const testCtx = useContext(TestQuestionCtx)
  const inTest = testCtx !== null
  const inSurvey = !!testCtx?.survey
  // In a test, no colour of its own means "same as the test"
  const ownTestTheme = TEST_THEMES.some(t => t.id === slide.theme) ? slide.theme : undefined
  const shownTheme = inTest ? (ownTestTheme ?? testCtx?.testTheme ?? 'navy') : (slide.theme ?? 'navy')

  const PLACEHOLDERS: Record<QType, string> = {
    mcq:       'e.g. What is your biggest leadership challenge right now?',
    wordcloud: 'e.g. In one word, describe your team\'s current culture.',
    openended: 'e.g. What one change would make the biggest difference to your team in the next 90 days?',
    rating:    'e.g. Rate your confidence in these leadership areas:',
    ranking:   'e.g. Rank what matters most to you in a manager:',
  }

  return (
    <div className="w-full">
      <motion.div
        key={slide.id}
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
      >

        {/* Form card */}
        <div className="overflow-hidden rounded-2xl bg-white shadow-[0_2px_16px_-2px_rgba(0,0,121,0.09)]">

          {/* Type accent stripe — 3 px top bar in question-type colour */}
          <div className={cn('h-[3px] w-full',
            slide.type === 'mcq' || slide.type === 'ranking' ? 'bg-sky-blue' :
            slide.type === 'wordcloud' ? 'bg-fresh-green' :
            slide.type === 'openended' ? 'bg-golden-sun'  :
            'bg-hot-pink',
          )} />

          <div className="p-4">

            {/* Type chip */}
            <div className={cn(
              'mb-3 inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-bold tracking-wide',
              slide.type === 'mcq' || slide.type === 'ranking' ? 'bg-sky-blue/10 text-sky-blue' :
              slide.type === 'wordcloud' ? 'bg-fresh-green/10 text-fresh-green' :
              slide.type === 'openended' ? 'bg-golden-sun/10 text-golden-sun'   :
              'bg-hot-pink/10 text-hot-pink',
            )}>
              {qInfo.icon}
              {qInfo.label}
            </div>
            <TestQuestionChip />

            {/* Question text */}
            <div className="mb-3">
              <label className="mb-1.5 block text-xs font-semibold text-midnight-sky-700">
                Question
              </label>
              <textarea
                value={slide.question}
                onChange={e => onUpdate({ question: e.target.value })}
                placeholder={PLACEHOLDERS[slide.type]}
                rows={2}
                style={{ fieldSizing: 'content' } as React.CSSProperties}
                className="w-full resize-none overflow-hidden rounded-xl border border-midnight-sky-150 bg-white px-4 py-3 text-base text-midnight-sky-900 placeholder:font-light placeholder:text-midnight-sky-400 outline-none transition-all focus:border-hot-pink focus:ring-2 focus:ring-hot-pink/10"
              />
            </div>

            {/* In a survey: must people answer it? */}
            {inSurvey && (
              <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-hot-pink/25 bg-hot-pink/[0.04] px-3.5 py-2.5">
                <span className="mr-1 text-xs font-semibold text-midnight-sky-700">Answer needed?</span>
                {([[true, 'Must answer'], [false, 'Optional']] as const).map(([v, l]) => (
                  <button
                    key={l}
                    onClick={() => onUpdate({ required: v ? undefined : false })}
                    className={cn('rounded-lg border px-3 py-1 text-xs transition',
                      (slide.required !== false) === v ? 'border-hot-pink bg-hot-pink/10 font-semibold text-hot-pink' : 'border-midnight-sky-200 bg-white text-midnight-sky-500 hover:border-midnight-sky-400')}
                  >
                    {l}
                  </button>
                ))}
                <span className="text-[11px] text-midnight-sky-500">{slide.required !== false ? 'People can’t submit until it’s answered (shown with a red *)' : 'People can skip it'}</span>
              </div>
            )}

            {/* Type-specific fields */}
            {slide.type === 'mcq' && <MCQEditor slide={slide} onUpdate={onUpdate} onPushHistory={onPushHistory} />}
            {slide.type === 'rating' && <RatingEditor slide={slide} onUpdate={onUpdate} onPushHistory={onPushHistory} />}
            {slide.type === 'ranking' && <RankingEditor slide={slide} onUpdate={onUpdate} onPushHistory={onPushHistory} />}
            {slide.type === 'openended' && inTest && (
              <div className="mb-4 flex items-start gap-2.5 rounded-xl bg-midnight-sky-50 p-4">
                <div className="mt-0.5 size-1.5 shrink-0 rounded-full bg-golden-sun" />
                <p className="text-sm text-midnight-sky-500">Each person writes one answer on their phone — up to {OE_MAX_WORDS.toLocaleString()} words (about 4 A4 pages); the box grows as they type.{inSurvey ? '' : ' You mark it afterwards.'}</p>
              </div>
            )}
            {slide.type === 'openended' && !inTest && (
              <div className="mb-6 space-y-4">
                <div className="flex items-start gap-2.5 rounded-xl bg-midnight-sky-50 p-4">
                  <div className="mt-0.5 size-1.5 shrink-0 rounded-full bg-golden-sun" />
                  <p className="text-sm text-midnight-sky-500">
                    Audience members type a short answer. Responses stream in live on the big screen.
                  </p>
                </div>
                <div>
                  <label className="mb-2 block text-sm font-medium text-midnight-sky-700">
                    Responses per person
                    <span className="ml-1.5 font-light text-midnight-sky-500">how many answers each person can submit</span>
                  </label>
                  <div className="flex gap-2">
                    {[1, 2, 3].map(n => (
                      <button
                        key={n}
                        onClick={() => onUpdate({ oeMaxSubmissions: n })}
                        className={cn(
                          'rounded-xl border px-4 py-2 text-sm transition-all',
                          (slide.oeMaxSubmissions ?? 1) === n
                            ? 'border-golden-sun bg-golden-sun/10 font-medium text-golden-sun'
                            : 'border-midnight-sky-200 text-midnight-sky-500 hover:border-midnight-sky-400 hover:text-midnight-sky-700',
                        )}
                      >
                        {n} {n === 1 ? 'response' : 'responses'}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
            {slide.type === 'wordcloud' && (
              <div className="space-y-4">
                <div className="flex items-start gap-2.5 rounded-xl bg-midnight-sky-50 p-4">
                  <div className="mt-0.5 size-1.5 shrink-0 rounded-full bg-fresh-green" />
                  <p className="text-sm text-midnight-sky-500">
                    {inTest
                      ? <>Each person can give up to <strong>{slide.wcMaxSubmissions ?? 3}</strong> short answers. Everyone’s answers become a word cloud in the {inSurvey ? 'results' : 'answer review'}.</>
                      : <>Each person can submit up to <strong>{slide.wcMaxSubmissions ?? 3}</strong> words or short phrases (max 3 words each). Results appear as a live word cloud.</>}
                  </p>
                </div>
                <div>
                  <label className="mb-2 block text-sm font-medium text-midnight-sky-700">
                    {inTest ? 'Answers per person' : 'Max submissions per person'}
                    {inTest && <span className="ml-1.5 font-light text-midnight-sky-500">each gets its own box on the phone</span>}
                  </label>
                  <div className="flex gap-2">
                    {[1, 2, 3, 5, 8, 10].map(n => (
                      <button
                        key={n}
                        onClick={() => onUpdate({ wcMaxSubmissions: n })}
                        className={cn(
                          'rounded-lg px-3 py-1.5 text-sm font-semibold transition-all',
                          (slide.wcMaxSubmissions ?? 3) === n
                            ? 'bg-midnight-sky-900 text-white'
                            : 'bg-midnight-sky-100 text-midnight-sky-600 hover:bg-midnight-sky-200',
                        )}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {inTest && !inSurvey && slide.type !== 'mcq' && <TestMarking slide={slide} onUpdate={onUpdate} />}

            {/* Slide image + layout */}
            <div className="mt-3 border-t border-midnight-sky-100 pt-3">
              <label className="mb-2 block text-xs font-semibold text-midnight-sky-700">
                Slide image <span className="font-normal text-midnight-sky-500">(optional)</span>
              </label>
              <SlideImagePicker imgUrl={slide.imgUrl} onChange={url => onUpdate({ imgUrl: url, imgLayout: url ? (slide.imgLayout ?? 'reference') : undefined })} />
              {slide.imgUrl && (
                <div className="mt-3 flex items-center gap-1">
                  <span className="mr-1 text-[10px] font-medium text-midnight-sky-400">Display:</span>
                  {(['reference', 'background'] as const).map(opt => (
                    <button
                      key={opt}
                      onClick={() => onUpdate({ imgLayout: opt })}
                      className={cn(
                        'rounded-md px-2.5 py-1 text-[10px] font-medium transition-all',
                        // treat legacy 'top'/'right' as 'reference' for highlight purposes
                        (['reference', 'top', 'right'].includes(slide.imgLayout ?? 'reference') ? 'reference' : slide.imgLayout) === opt
                          ? 'bg-midnight-sky-900 text-white'
                          : 'bg-midnight-sky-100 text-midnight-sky-500 hover:bg-midnight-sky-200',
                      )}
                    >
                      {opt === 'reference' ? 'Reference' : 'Background'}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* In a test: this question's colour for its answer review on the big screen */}
            {inTest && (
              <div className="mt-3 border-t border-midnight-sky-100 pt-3">
                <label className="mb-2 block text-xs font-semibold text-midnight-sky-700">
                  Theme
                  <span className="ml-1.5 font-normal text-midnight-sky-500">how this question looks on the big screen in the {inSurvey ? 'survey results' : 'answer review'}</span>
                </label>
                <div className="flex flex-wrap gap-3">
                  <button
                    onClick={() => onUpdate({ theme: undefined })}
                    className={cn('flex flex-col items-center gap-1 transition-all', !ownTestTheme ? 'opacity-100' : 'opacity-60 hover:opacity-90')}
                  >
                    <span
                      className={cn('flex size-6 items-center justify-center rounded-full ring-offset-1', !ownTestTheme ? 'ring-2 ring-midnight-sky-700' : '')}
                      style={{ background: testTheme(testCtx?.testTheme).fill ?? testTheme(testCtx?.testTheme).bg, border: testCtx?.testTheme === 'white' ? '1px solid rgba(0,0,0,0.12)' : undefined }}
                    >
                      <ClipboardCheck className="size-3" style={{ color: testTheme(testCtx?.testTheme).fg }} />
                    </span>
                    <span className="text-[9px] font-medium text-midnight-sky-700">Same as {inSurvey ? 'survey' : 'test'}</span>
                  </button>
                  {SOLID_TEST_THEMES.map(t => (
                    <button
                      key={t.id}
                      onClick={() => onUpdate({ theme: t.id })}
                      className={cn('flex flex-col items-center gap-1 transition-all', ownTestTheme === t.id ? 'opacity-100' : 'opacity-60 hover:opacity-90')}
                    >
                      <span
                        className={cn('size-6 rounded-full ring-offset-1', ownTestTheme === t.id ? 'ring-2 ring-midnight-sky-700' : '')}
                        style={{ backgroundColor: t.bg, border: t.id === 'white' ? '1px solid rgba(0,0,0,0.12)' : undefined }}
                      />
                      <span className="text-[9px] font-medium text-midnight-sky-700">{t.label}</span>
                    </button>
                  ))}
                </div>
                <GradientSwatches value={ownTestTheme} onPick={id => onUpdate({ theme: id })} />
              </div>
            )}

            {/* Slide background theme */}
            <div className={cn('mt-3 border-t border-midnight-sky-100 pt-3', inTest && 'hidden')}>
              <label className="mb-2 block text-xs font-semibold text-midnight-sky-700">
                Slide background
                <span className="ml-1.5 font-normal text-midnight-sky-500">how it looks on screen</span>
              </label>
              <div className="flex flex-wrap gap-3">
                {CONTENT_THEMES.map(t => (
                  <button
                    key={t.id}
                    onClick={() => onUpdate({ theme: t.id })}
                    className={cn(
                      'flex flex-col items-center gap-1 transition-all',
                      (slide.theme ?? 'navy') === t.id ? 'opacity-100' : 'opacity-60 hover:opacity-90',
                    )}
                  >
                    <span
                      className={cn('size-6 rounded-full ring-offset-1', (slide.theme ?? 'navy') === t.id ? 'ring-2 ring-midnight-sky-700' : '')}
                      style={t.id === 'transparent'
                        ? { backgroundImage: 'repeating-linear-gradient(45deg, #e0e0e0 0px, #e0e0e0 4px, white 4px, white 8px)', border: '1px solid #ccc' }
                        : { backgroundColor: t.swatch, border: t.id === 'white' ? '1px solid rgba(0,0,0,0.12)' : undefined }
                      }
                    />
                    <span className="text-[9px] font-medium text-midnight-sky-700">{t.label}</span>
                  </button>
                ))}
              </div>
              <GradientSwatches value={slide.theme ?? 'navy'} onPick={id => onUpdate({ theme: id })} />
            </div>
          </div>
        </div>

        {/* Audience preview — only shown when not in two-column layout */}
        {!hidePreview && (
          <div className="mt-4">
            <p className="mb-2 px-1 text-[11px] font-semibold text-midnight-sky-600">
              Audience view
            </p>
            <div
              className="overflow-hidden rounded-2xl p-5 shadow-[0_8px_32px_-8px_rgba(0,0,121,0.25)] transition-colors duration-300"
              style={{ background: themeFill(shownTheme, contentColors(shownTheme).bg) }}
            >
              <SlidePreviewCard slide={inTest ? { ...slide, theme: shownTheme } : slide} />
            </div>
          </div>
        )}

      </motion.div>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   MCQ Editor — answer options A–F
   ───────────────────────────────────────────────────────────────────────── */

function MCQEditor({ slide, onUpdate, onPushHistory }: {
  slide: QuestionSlide
  onUpdate: (patch: Partial<QuestionSlide>) => void
  onPushHistory?: () => void
}) {
  const testCtx  = useContext(TestQuestionCtx)
  const inTest   = testCtx !== null
  const inSurvey = !!testCtx?.survey
  const [mode,      setMode]      = useState<'single' | 'paste'>('single')
  const [pasteText, setPasteText] = useState('')

  const total      = slide.options.length
  const vizType    = slide.vizType ?? 'bar'
  const vizLocked  = total > MAX_VIZ_OPTIONS   // too many slices for pie/donut

  /** Pie/donut stop being readable past MAX_VIZ_OPTIONS — force bars back on. */
  const withVizGuard = (patch: Partial<QuestionSlide>): Partial<QuestionSlide> =>
    (patch.options?.length ?? 0) > MAX_VIZ_OPTIONS && vizType !== 'bar'
      ? { ...patch, vizType: 'bar' }
      : patch

  const setOption = (i: number, val: string) => {
    const next = [...slide.options]
    next[i] = val
    onUpdate({ options: next })
  }
  const addOption = () => {
    if (total >= MAX_MCQ_OPTIONS) return
    onPushHistory?.()
    onUpdate(withVizGuard({ options: [...slide.options, ''] }))
  }
  const removeOption = (i: number) => {
    if (total <= 2) return
    onPushHistory?.()
    // correctAnswers holds option indexes, so everything after the removed
    // one shifts down by one — without this, quiz answers silently point at
    // the wrong option (or off the end of the list).
    const nextCorrect = (slide.correctAnswers ?? [])
      .filter(x => x !== i)
      .map(x => (x > i ? x - 1 : x))
    onUpdate({
      options:        slide.options.filter((_, idx) => idx !== i),
      correctAnswers: nextCorrect,
    })
  }

  /* One option per pasted line, blanks dropped, capped at the maximum. */
  const rawLines    = pasteText.split('\n').map(s => s.trim()).filter(Boolean)
  const pastedLines = rawLines.slice(0, MAX_MCQ_OPTIONS)
  const overflowed  = rawLines.length > MAX_MCQ_OPTIONS

  const applyPaste = () => {
    if (pastedLines.length < 2) return
    onPushHistory?.()
    // A wholesale replace invalidates every correctAnswers index, so clear them.
    onUpdate(withVizGuard({ options: pastedLines, correctAnswers: [] }))
    setPasteText('')
    setMode('single')
  }

  return (
    <div className="mb-4 space-y-2">
      <div className="mb-2 flex items-end justify-between gap-2">
        <label className="block text-xs font-semibold text-midnight-sky-700">
          Answer options
          <span className="ml-1 font-normal text-midnight-sky-600">({total}/{MAX_MCQ_OPTIONS})</span>
        </label>
        {/* Entry mode — type them one at a time, or paste a whole list */}
        <div className="flex shrink-0 gap-0.5 rounded-lg bg-midnight-sky-100 p-0.5">
          {([
            { key: 'single' as const, label: 'One at a time' },
            { key: 'paste'  as const, label: 'Paste list'    },
          ]).map(m => (
            <button
              key={m.key}
              onClick={() => setMode(m.key)}
              className={cn(
                'rounded-md px-2 py-1 text-[11px] transition-all',
                mode === m.key
                  ? 'bg-white font-semibold text-midnight-sky-900 shadow-sm'
                  : 'text-midnight-sky-600 hover:text-midnight-sky-900',
              )}
            >
              {m.label}
            </button>
          ))}
        </div>
      </div>

      {mode === 'paste' && (
        <div className="rounded-xl border border-midnight-sky-200 bg-midnight-sky-50/50 p-3">
          <p className="mb-2 text-[11px] leading-relaxed text-midnight-sky-600">
            Paste one option per line — straight from Excel or a document.
            Each line becomes its own answer, replacing what's there now.
          </p>
          <textarea
            value={pasteText}
            onChange={e => setPasteText(e.target.value)}
            rows={7}
            autoFocus
            placeholder={'Marketing\nSales\nEngineering\nFinance\nPeople & Culture'}
            className="w-full resize-y rounded-lg border border-midnight-sky-200 bg-white px-3 py-2 font-mono text-[11px] leading-relaxed text-midnight-sky-900 placeholder:text-midnight-sky-400 outline-none transition-all focus:border-hot-pink focus:ring-2 focus:ring-hot-pink/15"
          />
          <div className="mt-2 flex items-center justify-between gap-3">
            <span className="text-[11px] text-midnight-sky-600">
              {rawLines.length === 0
                ? 'Nothing pasted yet'
                : `${pastedLines.length} option${pastedLines.length === 1 ? '' : 's'} found`}
              {overflowed && (
                <span className="text-midnight-sky-500">
                  {' '}— {rawLines.length - MAX_MCQ_OPTIONS} extra line
                  {rawLines.length - MAX_MCQ_OPTIONS === 1 ? '' : 's'} ignored
                </span>
              )}
            </span>
            <button
              onClick={applyPaste}
              disabled={pastedLines.length < 2}
              className="shrink-0 rounded-lg bg-hot-pink px-3 py-1.5 text-[11px] font-semibold text-white transition hover:brightness-110 disabled:cursor-not-allowed disabled:bg-midnight-sky-200 disabled:text-midnight-sky-500"
            >
              Replace with {pastedLines.length} option{pastedLines.length === 1 ? '' : 's'}
            </button>
          </div>
          {(slide.correctAnswers ?? []).length > 0 && (
            <p className="mt-2 text-[11px] text-midnight-sky-600">
              Note: your correct-answer marks will be cleared, since they point at the current options.
            </p>
          )}
        </div>
      )}

      {mode === 'single' && slide.options.map((opt, i) => {
        const isCorrect = (slide.correctAnswers ?? []).includes(i)
        return (
          <div key={i} className="flex items-start gap-2">
            <span className={cn(
              'mt-2 flex size-7 shrink-0 items-center justify-center rounded-lg text-xs font-bold transition-colors',
              isCorrect ? 'bg-fresh-green/15 text-fresh-green' : 'bg-midnight-sky-200 text-midnight-sky-800',
            )}>
              {optionLabel(i, total)}
            </span>
            <textarea
              value={opt}
              rows={1}
              onChange={e => setOption(i, e.target.value)}
              placeholder={`Option ${optionLabel(i, total)}`}
              style={{ fieldSizing: 'content' } as React.CSSProperties}
              className="flex-1 resize-none overflow-hidden rounded-xl border border-midnight-sky-200 bg-white px-3 py-2 text-sm leading-snug text-midnight-sky-900 placeholder:text-midnight-sky-400 outline-none transition-all focus:border-hot-pink focus:ring-2 focus:ring-hot-pink/15"
            />
            {/* Correct-answer tick — always visible, turns solid green when marked (not in a survey) */}
            {!inSurvey && <button
              onClick={() => {
                const cur = slide.correctAnswers ?? []
                onUpdate({ correctAnswers: isCorrect ? cur.filter(x => x !== i) : [...cur, i] })
              }}
              title={isCorrect ? 'Remove correct answer' : 'Mark as correct answer'}
              className={cn(
                'mt-1 rounded-lg border p-1.5 transition-all',
                isCorrect
                  ? 'border-fresh-green/40 bg-fresh-green/15 text-fresh-green'
                  : 'border-midnight-sky-300 bg-white text-midnight-sky-600 hover:border-fresh-green/60 hover:bg-fresh-green/10 hover:text-fresh-green',
              )}
            >
              <Check className="size-3.5" />
            </button>}
            {slide.options.length > 2 && (
              <button
                onClick={() => removeOption(i)}
                title="Remove option"
                className="mt-1 rounded-lg p-1.5 text-midnight-sky-600 transition hover:bg-red-50 hover:text-red-500"
              >
                <Trash2 className="size-3.5" />
              </button>
            )}
          </div>
        )
      })}
      {mode === 'single' && !inSurvey && (slide.correctAnswers ?? []).length > 0 && (
        <p className="mt-1 text-[11px] font-medium text-fresh-green">
          {[...slide.correctAnswers!].sort((a, b) => a - b).map(i => optionLabel(i, total)).join(', ')} marked correct — {inTest ? 'revealed to everyone when the test ends.' : 'press Reveal Answer on the results screen.'}
        </p>
      )}
      {mode === 'single' && total < MAX_MCQ_OPTIONS && (
        <button
          onClick={addOption}
          className="mt-1 flex items-center gap-1.5 rounded-xl border border-dashed border-midnight-sky-200 px-3.5 py-2.5 text-sm text-midnight-sky-600 transition hover:border-hot-pink hover:text-hot-pink"
        >
          <Plus className="size-3.5" />
          Add option
        </button>
      )}

      {/* In a survey: one answer, or tick several */}
      {inSurvey && (
        <div className="mt-5 border-t border-midnight-sky-100 pt-5">
          <label className="mb-2.5 block text-sm font-medium text-midnight-sky-700">People can pick</label>
          <div className="flex flex-wrap gap-2">
            {([[false, 'One answer'], [true, 'Several answers']] as const).map(([v, l]) => (
              <button
                key={l}
                onClick={() => onUpdate(v ? { pickMany: true } : { pickMany: undefined, pickMax: undefined })}
                className={cn('rounded-xl border px-3 py-2 text-sm transition-all',
                  !!slide.pickMany === v ? 'border-hot-pink bg-hot-pink/10 font-medium text-hot-pink' : 'border-midnight-sky-200 text-midnight-sky-500 hover:border-midnight-sky-400 hover:text-midnight-sky-700')}
              >
                {l}
              </button>
            ))}
          </div>
          {slide.pickMany && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-midnight-sky-600">Limit</span>
              {[0, 2, 3, 4, 5].filter(n => n === 0 || n < total).map(n => (
                <button
                  key={n}
                  onClick={() => onUpdate({ pickMax: n || undefined })}
                  className={cn('rounded-lg px-3 py-1 text-xs font-semibold transition-all',
                    (slide.pickMax ?? 0) === n ? 'bg-midnight-sky-900 text-white' : 'bg-midnight-sky-100 text-midnight-sky-600 hover:bg-midnight-sky-200')}
                >
                  {n === 0 ? 'Any number' : `Up to ${n}`}
                </button>
              ))}
            </div>
          )}
          <p className="mt-2 text-[11px] text-midnight-sky-500">
            {slide.pickMany ? 'Square tick boxes on the phone — “Tick all that apply”. Results show a bar per option.' : 'Round buttons on the phone — one choice. Results show a pie chart.'}
          </p>
        </div>
      )}

      {/* Results display type — bar, pie, or donut (not for test questions:
          their answer review always uses bars) */}
      <div className={cn('mt-5 border-t border-midnight-sky-100 pt-5', inTest && 'hidden')}>
        <label className="mb-2.5 block text-sm font-medium text-midnight-sky-700">
          Results display
          <span className="ml-1.5 font-light text-midnight-sky-500">how results appear on the big screen</span>
        </label>
        <div className="flex flex-wrap gap-2">
          {([
            { type: 'bar'   as const, label: 'Bar chart', icon: <BarChart2 className="size-3.5" /> },
            { type: 'pie'   as const, label: 'Pie chart',  icon: <PieChart  className="size-3.5" /> },
            { type: 'donut' as const, label: 'Donut',      icon: (
              <svg className="size-3.5" viewBox="0 0 16 16" fill="none">
                <circle cx="8" cy="8" r="5" stroke="currentColor" strokeWidth="4" />
              </svg>
            )},
          ])
            // Past MAX_VIZ_OPTIONS the slices are thinner than a hairline and the
            // six-colour palette repeats — bars are the only readable option.
            .filter(v => !vizLocked || v.type === 'bar')
            .map(v => (
              <button
                key={v.type}
                onClick={() => onUpdate({ vizType: v.type })}
                className={cn(
                  'flex items-center gap-1.5 whitespace-nowrap rounded-xl border px-3 py-2 text-sm transition-all',
                  vizType === v.type
                    ? 'border-sky-blue bg-sky-blue/10 font-medium text-sky-blue'
                    : 'border-midnight-sky-200 text-midnight-sky-500 hover:border-midnight-sky-400 hover:text-midnight-sky-700',
                )}
              >
                {v.icon}
                {v.label}
              </button>
            ))}
        </div>
        {vizLocked && (
          <p className="mt-2 text-[11px] font-light text-midnight-sky-500">
            Pie and donut are available up to {MAX_VIZ_OPTIONS} options — past that the
            slices are too thin to read, so results show as ranked bars.
          </p>
        )}
      </div>

      {/* Timer — per-question time limit (also used for speed points in quiz mode).
          Not for test questions: a self-paced test has one time limit. */}
      {!inTest && <div className="mt-5 border-t border-midnight-sky-100 pt-5">
        <label className="mb-2.5 flex items-center gap-1.5 text-sm font-medium text-midnight-sky-700">
          <Clock className="size-3.5" />
          Timer
          <span className="ml-0.5 font-light text-midnight-sky-500">response time limit</span>
        </label>
        <div className="flex flex-wrap gap-2">
          {([undefined, 15, 30, 45, 60, 90] as (number | undefined)[]).map(t => (
            <button
              key={t ?? 'no-limit'}
              onClick={() => onUpdate({ timer: t })}
              className={cn(
                'rounded-xl border px-3 py-2 text-sm transition-all',
                (slide.timer ?? undefined) === t
                  ? 'border-golden-sun bg-golden-sun/10 font-medium text-golden-sun'
                  : 'border-midnight-sky-200 text-midnight-sky-500 hover:border-midnight-sky-400 hover:text-midnight-sky-700',
              )}
            >
              {t ? `${t}s` : 'No limit'}
            </button>
          ))}
        </div>
      </div>}

      {/* Explanation — optional teaching text shown on big screen after reveal */}
      <div className={cn('mt-5 border-t border-midnight-sky-100 pt-5', inSurvey && 'hidden')}>
        <label className="mb-2 block text-sm font-medium text-midnight-sky-700">
          Explanation
          <span className="ml-1.5 font-light text-midnight-sky-500">
            {inTest ? 'shown in the answer review after the test, and on each phone' : 'shown on big screen when answer is revealed'}
          </span>
        </label>
        <GrowingTextarea
          value={slide.explanation ?? ''}
          onChange={e => onUpdate({ explanation: e.target.value || undefined })}
          placeholder="Optional — explain why the correct answer is right…"
          rows={3}
          className="w-full resize-none overflow-hidden rounded-xl leading-relaxed border border-midnight-sky-200 bg-white px-3.5 py-2.5 text-sm text-midnight-sky-800 placeholder:text-midnight-sky-400 focus:border-sky-blue focus:outline-none focus:ring-2 focus:ring-sky-blue/20"
        />
      </div>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Rating Editor — up to 5 named parameters
   ───────────────────────────────────────────────────────────────────────── */

/* ─────────────────────────────────────────────────────────────────────────
   Ranking editor — the items the audience will put in order
   ───────────────────────────────────────────────────────────────────────── */

function RankingEditor({ slide, onUpdate, onPushHistory }: {
  slide: QuestionSlide
  onUpdate: (patch: Partial<QuestionSlide>) => void
  onPushHistory?: () => void
}) {
  const items = slide.options.length > 0 ? slide.options : ['', '', '', '']

  const setItem = (i: number, val: string) => {
    const next = [...items]
    next[i] = val
    onUpdate({ options: next })
  }
  const addItem = () => {
    if (items.length >= MAX_RANK_ITEMS) return
    onPushHistory?.()
    onUpdate({ options: [...items, ''] })
  }
  const removeItem = (i: number) => {
    if (items.length <= MIN_RANK_ITEMS) return
    onPushHistory?.()
    onUpdate({ options: items.filter((_, idx) => idx !== i) })
  }

  return (
    <div className="mb-6 space-y-3">
      <div className="flex items-start gap-2.5 rounded-xl bg-midnight-sky-50 p-4">
        <div className="mt-1.5 size-1.5 shrink-0 rounded-full bg-sky-blue" />
        <p className="text-sm font-light leading-relaxed text-midnight-sky-700">
          Everyone taps these into their own order of importance. Results combine all
          the rankings — each 1st place earns the most points — and sort the items from
          most to least important overall.
        </p>
      </div>

      <label className="block text-xs font-semibold text-midnight-sky-700">
        Items to rank <span className="ml-1 font-normal text-midnight-sky-600">({items.length}/{MAX_RANK_ITEMS})</span>
      </label>

      {items.map((item, i) => (
        <div key={i} className="flex items-start gap-2">
          <span className="mt-2 flex size-7 shrink-0 items-center justify-center rounded-lg bg-midnight-sky-200 text-xs font-bold text-midnight-sky-800">
            {i + 1}
          </span>
          <textarea
            value={item}
            rows={1}
            onChange={e => setItem(i, e.target.value)}
            placeholder={`Item ${i + 1}`}
            style={{ fieldSizing: 'content' } as React.CSSProperties}
            className="flex-1 resize-none overflow-hidden rounded-xl border border-midnight-sky-200 bg-white px-3 py-2 text-sm leading-snug text-midnight-sky-900 placeholder:text-midnight-sky-400 outline-none transition-all focus:border-hot-pink focus:ring-2 focus:ring-hot-pink/15"
          />
          {items.length > MIN_RANK_ITEMS && (
            <button
              onClick={() => removeItem(i)}
              title="Remove item"
              className="mt-1 rounded-lg p-1.5 text-midnight-sky-600 transition hover:bg-red-50 hover:text-red-500"
            >
              <Trash2 className="size-3.5" />
            </button>
          )}
        </div>
      ))}

      {items.length < MAX_RANK_ITEMS && (
        <button
          onClick={addItem}
          className="mt-1 flex items-center gap-1.5 rounded-xl border border-dashed border-midnight-sky-200 px-3.5 py-2.5 text-sm text-midnight-sky-600 transition hover:border-hot-pink hover:text-hot-pink"
        >
          <Plus className="size-3.5" />
          Add item
        </button>
      )}
    </div>
  )
}

function RatingEditor({ slide, onUpdate, onPushHistory }: {
  slide: QuestionSlide
  onUpdate: (patch: Partial<QuestionSlide>) => void
  onPushHistory?: () => void
}) {
  const params = slide.options.length > 0 ? slide.options : ['', '', '']
  const ratingMax = (slide.ratingMax === 10 ? 10 : 5) as 5 | 10
  // Per-parameter labels — fall back to old slide-wide labels for legacy decks
  const leftLabels  = slide.leftLabels  ?? params.map(() => slide.leftLabel  ?? '')
  const rightLabels = slide.rightLabels ?? params.map(() => slide.rightLabel ?? '')

  const setParam = (i: number, val: string) => {
    const next = [...params]
    next[i] = val
    onUpdate({ options: next })
  }
  const setLeft = (i: number, val: string) => {
    const next = [...leftLabels]
    while (next.length < params.length) next.push('')
    next[i] = val
    onUpdate({ leftLabels: next })
  }
  const setRight = (i: number, val: string) => {
    const next = [...rightLabels]
    while (next.length < params.length) next.push('')
    next[i] = val
    onUpdate({ rightLabels: next })
  }
  const addParam = () => {
    if (params.length >= MAX_RATING_ITEMS) return
    onPushHistory?.()
    onUpdate({
      options:     [...params, ''],
      leftLabels:  [...leftLabels,  ''],
      rightLabels: [...rightLabels, ''],
    })
  }
  const removeParam = (i: number) => {
    if (params.length <= 1) return
    onPushHistory?.()
    onUpdate({
      options:     params.filter((_, idx) => idx !== i),
      leftLabels:  leftLabels.filter((_, idx) => idx !== i),
      rightLabels: rightLabels.filter((_, idx) => idx !== i),
    })
  }

  return (
    <div className="mb-6 space-y-3">
      {/* Scale toggle */}
      <div className="flex items-center justify-between gap-3 rounded-xl border border-midnight-sky-100 bg-midnight-sky-50/50 px-3.5 py-2.5">
        <div className="min-w-0">
          <p className="text-sm font-medium text-midnight-sky-700">Rating scale</p>
          <p className="text-[11px] font-light text-midnight-sky-500">
            How many stars audience can give per parameter
          </p>
        </div>
        <div className="flex shrink-0 overflow-hidden rounded-lg border border-midnight-sky-200 bg-white">
          {([5, 10] as const).map(n => (
            <button
              key={n}
              onClick={() => onUpdate({ ratingMax: n })}
              className={cn(
                'whitespace-nowrap px-3 py-1.5 text-xs font-semibold transition-colors',
                ratingMax === n
                  ? 'bg-hot-pink text-white'
                  : 'text-midnight-sky-500 hover:bg-midnight-sky-100',
              )}
            >
              0–{n}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-3">
        <label className="mb-1 block text-sm font-medium text-midnight-sky-700">
          What are they rating?
          <span className="ml-1 font-light text-midnight-sky-500">
            (1–5 parameters, each rated 0–{ratingMax} with its own scale labels)
          </span>
        </label>
        {params.map((p, i) => (
          <div key={i} className="rounded-2xl border border-midnight-sky-100 bg-midnight-sky-50/30 p-3">
            {/* Parameter name */}
            <div className="flex items-center gap-2">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-hot-pink/10 text-xs font-bold text-hot-pink">
                {i + 1}
              </span>
              <input
                value={p}
                onChange={e => setParam(i, e.target.value)}
                placeholder={`Parameter ${i + 1} (e.g. How are you feeling?)`}
                className="flex-1 rounded-xl border border-midnight-sky-200 bg-white px-3.5 py-2.5 text-sm font-medium text-midnight-sky-900 placeholder:text-midnight-sky-400 outline-none transition-all focus:border-hot-pink focus:ring-2 focus:ring-hot-pink/15"
              />
              {params.length > 1 && (
                <button
                  onClick={() => removeParam(i)}
                  className="rounded-lg p-1.5 text-midnight-sky-400 transition hover:bg-red-50 hover:text-red-400"
                  title="Remove parameter"
                >
                  <Trash2 className="size-3.5" />
                </button>
              )}
            </div>

            {/* Per-parameter scale labels */}
            <div className="mt-2 grid grid-cols-2 gap-2 pl-9">
              <div>
                <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-midnight-sky-600">
                  Left (at 0)
                </label>
                <input
                  value={leftLabels[i] ?? ''}
                  onChange={e => setLeft(i, e.target.value)}
                  placeholder="e.g. Very bad"
                  className="w-full rounded-lg border border-midnight-sky-200 bg-white px-2.5 py-1.5 text-xs text-midnight-sky-900 placeholder:text-midnight-sky-400 outline-none transition-all focus:border-hot-pink focus:ring-1 focus:ring-hot-pink/30"
                />
              </div>
              <div>
                <label className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-midnight-sky-600">
                  Right (at {ratingMax})
                </label>
                <input
                  value={rightLabels[i] ?? ''}
                  onChange={e => setRight(i, e.target.value)}
                  placeholder="e.g. Excellent"
                  className="w-full rounded-lg border border-midnight-sky-200 bg-white px-2.5 py-1.5 text-xs text-midnight-sky-900 placeholder:text-midnight-sky-400 outline-none transition-all focus:border-hot-pink focus:ring-1 focus:ring-hot-pink/30"
                />
              </div>
            </div>
          </div>
        ))}
        {params.length < 5 && (
          <button
            onClick={addParam}
            className="mt-1 flex w-full items-center justify-center gap-1.5 rounded-xl border border-dashed border-midnight-sky-200 px-3.5 py-2.5 text-sm text-midnight-sky-600 transition hover:border-hot-pink hover:text-hot-pink"
          >
            <Plus className="size-3.5" />
            Add parameter
          </button>
        )}
      </div>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Slide Preview Card — 16:9 slideshow-faithful preview inside the editor.
   Matches the actual presenter screen layout and colours exactly.
   ───────────────────────────────────────────────────────────────────────── */

function SlidePreviewCard({ slide }: { slide: QuestionSlide }) {
  const c      = contentColors(slide.theme ?? 'navy')
  const qtype  = QTYPES.find(q => q.type === slide.type)
  const layout = slide.imgLayout ?? 'reference'
  const hasRef = !!(slide.imgUrl && layout !== 'background')
  const hasBg  = !!(slide.imgUrl && layout === 'background')



  // MCQ options — styled like the actual presenter slide option cards.
  // Long lists go two-up and get cut short: this preview pane is narrow, and
  // the real presenter screen lays the same options out far wider.
  const mcqOptions = slide.type === 'mcq' ? (() => {
    const opts = slide.options.length > 0 ? slide.options : ['Option A', 'Option B', 'Option C']
    const PREVIEW_MAX = 10
    const shown  = opts.slice(0, PREVIEW_MAX)
    const hidden = opts.length - shown.length
    return (
      <div className="mt-3">
        <div className={cn('grid gap-1.5', opts.length > 5 ? 'grid-cols-2' : 'grid-cols-1')}>
          {shown.map((opt, i) => (
            <div key={i} className="flex min-w-0 items-start gap-2 rounded-xl px-3 py-2"
              style={{ border: `1px solid ${c.cardBorder}`, backgroundColor: c.cardBg }}
            >
              <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md text-[9px] font-bold"
                style={{ backgroundColor: c.text, color: c.bg }}>
                {optionLabel(i, opts.length)}
              </span>
              <span className="min-w-0 break-words text-xs font-medium leading-snug"
                style={{ color: opt ? c.text : c.textDim }}>
                {opt || `Option ${optionLabel(i, opts.length)}`}
              </span>
            </div>
          ))}
        </div>
        {hidden > 0 && (
          <p className="mt-1.5 text-center text-[10px]" style={{ color: c.textDim }}>
            + {hidden} more on the presenter screen
          </p>
        )}
      </div>
    )
  })() : slide.type === 'wordcloud' ? (
    <div className="mt-3 flex flex-wrap gap-1.5">
      {['culture', 'growth', 'trust', 'innovation', 'team'].map(w => (
        <span key={w} className="rounded-full px-2 py-0.5 text-[9px] font-medium"
          style={{ backgroundColor: c.cardBg, color: c.text }}>{w}</span>
      ))}
    </div>
  ) : slide.type === 'openended' ? (
    <div className="mt-3 rounded-xl px-3 py-2.5 text-xs"
      style={{ backgroundColor: c.cardBg, color: c.textDim }}>
      Type your answer here…
    </div>
  ) : slide.type === 'rating' ? (
    <div className="mt-3 flex flex-col gap-1.5">
      {(slide.options.length > 0 ? slide.options.slice(0, 3) : ['Parameter 1', 'Parameter 2']).map((p, i) => (
        <div key={i} className="rounded-xl px-3 py-2" style={{ backgroundColor: c.cardBg }}>
          <p className="mb-1 text-[9px] font-medium" style={{ color: c.textDim }}>{p || `Parameter ${i + 1}`}</p>
          <div className="flex gap-0.5">
            {Array.from({ length: slide.ratingMax === 10 ? 11 : 6 }, (_, v) => (
              <div key={v} className="flex-1 rounded py-0.5 text-center text-[7px] font-bold"
                style={{ border: `1px solid ${c.cardBorder}`, color: c.textDim }}>{v}</div>
            ))}
          </div>
        </div>
      ))}
    </div>
  ) : slide.type === 'ranking' ? (
    <div className="mt-3 flex flex-col gap-1.5">
      {(slide.options.length > 0 ? slide.options : ['Item 1', 'Item 2', 'Item 3']).map((item, i) => (
        <div key={i} className="flex min-w-0 items-center gap-2 rounded-xl px-3 py-2"
          style={{ border: `1px solid ${c.cardBorder}`, backgroundColor: c.cardBg }}
        >
          <span className="flex size-5 shrink-0 items-center justify-center rounded-full text-[9px] font-bold"
            style={{ border: `1px dashed ${c.textDim}`, color: c.textDim }}>?</span>
          <span className="min-w-0 break-words text-xs font-medium leading-snug"
            style={{ color: item ? c.text : c.textDim }}>
            {item || `Item ${i + 1}`}
          </span>
        </div>
      ))}
    </div>
  ) : null

  const questionPanel = (
    <div className="flex flex-col overflow-hidden px-6 py-5">
      {/* Type badge */}
      <span className="mb-2.5 w-fit rounded-full px-2.5 py-0.5 text-[9px] font-bold uppercase tracking-wider"
        style={{ backgroundColor: c.text, color: c.bg }}>
        {qtype?.label ?? slide.type}
      </span>
      {/* Question text */}
      <p className="text-sm font-semibold leading-snug" style={{ color: c.text }}>
        {slide.question || <span style={{ opacity: 0.4 }}>Your question appears here…</span>}
      </p>
      {mcqOptions}
    </div>
  )

  const isTransparent = (slide.theme ?? 'navy') === 'transparent'

  return (
    <div
      className="relative w-full overflow-hidden rounded-2xl shadow-[0_8px_32px_-8px_rgba(0,0,0,0.35)]"
      style={{
        aspectRatio: '16/9',
        // A subtle checkerboard when transparent, so the user can see "no background"
        background: isTransparent ? 'repeating-linear-gradient(45deg, #f0f0f0 0px, #f0f0f0 6px, white 6px, white 12px)' : themeFill(slide.theme, c.bg),
      }}
    >
      {/* Background image layout */}
      {hasBg && slide.imgUrl && (
        <>
          {/* Blurred ambient fill — skip for transparent theme */}
          {!isTransparent && (
            <img src={slide.imgUrl} alt="" aria-hidden
              className="absolute inset-0 h-full w-full scale-110 object-cover blur-2xl opacity-25" />
          )}
          <img src={slide.imgUrl} alt=""
            className="absolute inset-0 h-full w-full object-cover" />
          {/* Colour overlay — skip for transparent theme so image shows unshaded */}
          {!isTransparent && (
            <div className="absolute inset-0" style={{ background: themeFill(slide.theme, c.bg, 'cc') }} />
          )}
        </>
      )}

      {/* Slide content */}
      <div className="relative flex h-full">
        {hasRef && slide.imgUrl ? (
          /* Reference image always in right panel.
             Portrait: object-contain (full image). Landscape: object-cover (no empty bars). */
          <>
            <div className="flex w-[48%] flex-col overflow-hidden">
              {questionPanel}
            </div>
            <div className="relative flex-1 overflow-hidden">
              {/* Full image — never cropped. Letterbox areas show slide background colour. */}
              <img src={slide.imgUrl} alt="Reference"
                className="absolute inset-0 h-full w-full object-contain px-3 py-2" />
            </div>
          </>
        ) : (
          <div className="flex flex-1 flex-col overflow-hidden">
            {questionPanel}
          </div>
        )}
      </div>

      {/* Subtle branding watermark — same as presenter screen */}
      <div className="absolute bottom-2 right-3 select-none">
        <span className="text-[8px] font-bold tracking-tight" style={{ color: c.text, opacity: 0.3 }}>
          alaya <span style={{ color: c.accent }}>pulse</span>
        </span>
      </div>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Content slide preview — scaled-down render used in the editor
   ───────────────────────────────────────────────────────────────────────── */

function ContentSlidePreview({ slide }: { slide: ContentSlide }) {
  const c       = contentColors(slide.theme)
  const bullets = slide.body.split('\n').filter(b => b.trim())
  const hasContent = !!(slide.title || slide.body || slide.attribution)

  // Mirror the slideshow's image layouts so the editor preview is faithful.
  const layout    = slide.imgLayout ?? 'reference'
  const hasBgImg  = !!(slide.imgUrl && layout === 'background')
  const hasRefImg = !!(slide.imgUrl && (layout === 'reference' || layout === 'right'))
  const hasTopImg = !!(slide.imgUrl && (layout === 'top' || (!slide.imgLayout && slide.imgUrl)))
  // Reserve the right ~42% for the reference image; text fills the left side.
  const padX = hasRefImg ? 'pl-8 pr-[44%]' : 'px-8'

  return (
    <div
      className="relative aspect-video w-full overflow-hidden rounded-xl"
      style={{
        background: slide.theme === 'transparent' ? 'repeating-linear-gradient(45deg, #f0f0f0 0px, #f0f0f0 6px, white 6px, white 12px)' : themeFill(slide.theme, c.bg),
      }}
    >
      {/* Ambient glow for navy */}
      {slide.theme === 'navy' && (
        <div
          className="pointer-events-none absolute -bottom-20 -left-20 size-48 rounded-full blur-3xl opacity-35"
          style={{ backgroundColor: '#ff0065' }}
        />
      )}

      {/* Background image — full-bleed with colour wash */}
      {hasBgImg && (
        <>
          <img src={slide.imgUrl} alt="" className="absolute inset-0 z-0 h-full w-full object-cover" />
          {slide.theme !== 'transparent' && (
            <div className="absolute inset-0 z-0" style={{ background: themeFill(slide.theme, c.bg, 'cc') }} />
          )}
        </>
      )}

      {/* Reference image — right panel, object-contain (matches slideshow) */}
      {hasRefImg && (
        <div className="absolute right-0 top-0 z-20 h-full w-[42%] overflow-hidden">
          <img src={slide.imgUrl} alt="" className="absolute inset-0 h-full w-full object-contain object-right" />
        </div>
      )}

      {/* Top image — small floated corner thumbnail */}
      {hasTopImg && (
        <img src={slide.imgUrl} alt="" className="absolute right-2 top-2 z-20 h-12 max-w-[40%] rounded-lg object-cover shadow" />
      )}

      {!hasContent ? (
        <div className="flex h-full items-center justify-center">
          <p className="text-xs" style={{ color: c.textDim }}>Preview appears here…</p>
        </div>
      ) : slide.template === 'heading' ? (
        <div className={cn('relative z-10 flex h-full flex-col items-center justify-center text-center', padX)}>
          <p className="text-lg font-bold leading-tight line-clamp-3" style={{ color: c.text }}>
            {slide.title || <span style={{ opacity: 0.35 }}>Untitled</span>}
          </p>
          {slide.body && (
            <p className="mt-2 text-sm font-light line-clamp-3" style={{ color: c.textDim }}>
              {slide.body}
            </p>
          )}
        </div>
      ) : slide.template === 'bullets' ? (
        <div className={cn('relative z-10 flex h-full flex-col justify-center py-5', padX)}>
          {slide.title && (
            <p className="mb-2.5 text-sm font-bold line-clamp-1" style={{ color: c.text }}>{slide.title}</p>
          )}
          <ul className="space-y-1.5">
            {bullets.slice(0, 5).map((b, i) => (
              <li key={i} className="flex items-start gap-2">
                <span className="mt-1.5 size-1.5 shrink-0 rounded-full" style={{ backgroundColor: c.accent }} />
                <span className="text-[11px] leading-snug line-clamp-2" style={{ color: c.text }}>{b}</span>
              </li>
            ))}
            {bullets.length > 5 && (
              <li className="text-[10px] pl-3.5" style={{ color: c.textDim }}>+{bullets.length - 5} more</li>
            )}
          </ul>
        </div>
      ) : (
        <div className={cn('relative z-10 flex h-full flex-col items-center justify-center text-center', padX)}>
          <div
            className="pointer-events-none absolute left-3 top-1 select-none font-serif text-5xl leading-none"
            style={{ color: c.quoteMark }}
            aria-hidden
          >
            &#8220;
          </div>
          {slide.title && (
            <p className="mb-2 text-[9px] font-bold uppercase tracking-widest" style={{ color: c.accent }}>
              {slide.title}
            </p>
          )}
          <p className="relative z-10 text-xs leading-relaxed line-clamp-4" style={{ color: c.text }}>
            {slide.body || <span style={{ opacity: 0.35 }}>Quote text…</span>}
          </p>
          {slide.attribution && (
            <p className="mt-1.5 text-[10px]" style={{ color: c.textDim }}>— {slide.attribution}</p>
          )}
        </div>
      )}

      {/* Watermark */}
      <div className="absolute bottom-2 right-2.5 z-30">
        <span className="text-[8px] font-bold tracking-tight" style={{ color: c.textDim, opacity: 0.45 }}>
          alaya <span style={{ color: c.accent }}>pulse</span>
        </span>
      </div>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Content Editor — template fields + theme picker + live preview
   ───────────────────────────────────────────────────────────────────────── */

function ContentEditor({ slide, onUpdate, onPushHistory }: {
  slide: ContentSlide
  onUpdate: (patch: Partial<ContentSlide>) => void
  onPushHistory?: () => void
}) {
  const INPUT_CLASS = 'w-full rounded-xl border border-midnight-sky-150 bg-white px-4 py-3 text-sm text-midnight-sky-900 placeholder:font-light placeholder:text-midnight-sky-400 outline-none transition-all focus:border-hot-pink focus:ring-2 focus:ring-hot-pink/10'
  const TITLE_PLACEHOLDERS: Record<ContentTemplate, string> = {
    heading: 'e.g. Our Leadership Principles',
    bullets: 'e.g. Key Takeaways',
    quote:   'Section heading (optional)',
  }

  return (
    <div className="w-full">
      <motion.div
        key={slide.id}
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
        // Wide windows: the form on the left, the preview beside it (like question slides)
        className="xl:grid xl:grid-cols-[minmax(0,1.1fr)_minmax(0,1fr)] xl:items-start xl:gap-5"
      >
        {/* Form card */}
        <div className="overflow-hidden rounded-2xl bg-white shadow-[0_2px_16px_-2px_rgba(0,0,121,0.09)]">
          <div className="h-[3px] w-full bg-midnight-sky-200" />

          <div className="p-6">

            {/* Slide image + layout */}
            <div className="mb-5">
              <label className="mb-2 block text-[11px] font-semibold text-midnight-sky-600">
                Slide image <span className="font-light">(optional)</span>
              </label>
              <SlideImagePicker imgUrl={slide.imgUrl} onChange={url => { onPushHistory?.(); onUpdate({ imgUrl: url, imgLayout: url ? (slide.imgLayout ?? 'reference') : undefined }) }} />
              {slide.imgUrl && (
                <div className="mt-3 flex items-center gap-1">
                  <span className="mr-1 text-[10px] font-medium text-midnight-sky-400">Display:</span>
                  {(['reference', 'background'] as const).map(opt => (
                    <button
                      key={opt}
                      onClick={() => { onPushHistory?.(); onUpdate({ imgLayout: opt }) }}
                      className={cn(
                        'rounded-md px-2.5 py-1 text-[10px] font-medium transition-all',
                        // treat legacy 'top'/'right' as 'reference' for highlight purposes
                        (['reference', 'top', 'right'].includes(slide.imgLayout ?? 'reference') ? 'reference' : slide.imgLayout) === opt
                          ? 'bg-midnight-sky-900 text-white'
                          : 'bg-midnight-sky-100 text-midnight-sky-500 hover:bg-midnight-sky-200',
                      )}
                    >
                      {opt === 'reference' ? 'Reference' : 'Background'}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Template picker */}
            <div className="mb-5">
              <label className="mb-2 block text-[11px] font-semibold text-midnight-sky-600">Template</label>
              <div className="flex gap-1.5">
                {CONTENT_TEMPLATES.map(t => (
                  <button
                    key={t.template}
                    onClick={() => { onPushHistory?.(); onUpdate({ template: t.template }) }}
                    className={cn(
                      'flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-all',
                      slide.template === t.template
                        ? 'bg-midnight-sky-900 text-white'
                        : 'bg-midnight-sky-100 text-midnight-sky-500 hover:bg-midnight-sky-200 hover:text-midnight-sky-800',
                    )}
                  >
                    {t.icon}
                    {t.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Title / heading field */}
            <div className="mb-4">
              <label className="mb-1.5 block text-[11px] font-semibold text-midnight-sky-600">
                {slide.template === 'quote' ? 'Section heading' : 'Title'}
                {slide.template === 'quote' && <span className="ml-1 font-light">(optional)</span>}
              </label>
              <input
                value={slide.title}
                onChange={e => onUpdate({ title: e.target.value })}
                placeholder={TITLE_PLACEHOLDERS[slide.template]}
                className={INPUT_CLASS}
              />
            </div>

            {/* Heading: subtitle */}
            {slide.template === 'heading' && (
              <div className="mb-4">
                <label className="mb-1.5 block text-[11px] font-semibold text-midnight-sky-600">
                  Subtitle <span className="font-light">(optional)</span>
                </label>
                <input
                  value={slide.body}
                  onChange={e => onUpdate({ body: e.target.value })}
                  placeholder="e.g. A framework for lasting change"
                  className={INPUT_CLASS}
                />
              </div>
            )}

            {/* Bullets: body */}
            {slide.template === 'bullets' && (
              <div className="mb-4">
                <label className="mb-1.5 block text-[11px] font-semibold text-midnight-sky-600">
                  Bullet points <span className="font-light">(one per line)</span>
                </label>
                <textarea
                  value={slide.body}
                  onChange={e => onUpdate({ body: e.target.value })}
                  placeholder={'Listen first, speak second\nAsk better questions\nCelebrate small wins'}
                  rows={5}
                  className={cn(INPUT_CLASS, 'resize-none')}
                />
              </div>
            )}

            {/* Quote: body + attribution */}
            {slide.template === 'quote' && (
              <>
                <div className="mb-4">
                  <label className="mb-1.5 block text-[11px] font-semibold text-midnight-sky-600">Quote text</label>
                  <textarea
                    value={slide.body}
                    onChange={e => onUpdate({ body: e.target.value })}
                    placeholder="e.g. Leadership is not about being in charge. It's about taking care of those in your charge."
                    rows={4}
                    className={cn(INPUT_CLASS, 'resize-none text-base')}
                  />
                </div>
                <div className="mb-4">
                  <label className="mb-1.5 block text-[11px] font-semibold text-midnight-sky-600">
                    Attribution <span className="font-light">(optional)</span>
                  </label>
                  <input
                    value={slide.attribution}
                    onChange={e => onUpdate({ attribution: e.target.value })}
                    placeholder="e.g. Simon Sinek"
                    className={INPUT_CLASS}
                  />
                </div>
              </>
            )}

            {/* Theme picker */}
            <div>
              <label className="mb-2 block text-[11px] font-semibold text-midnight-sky-600">Theme</label>
              <div className="flex flex-wrap gap-3">
                {CONTENT_THEMES.map(t => (
                  <button
                    key={t.id}
                    onClick={() => onUpdate({ theme: t.id })}
                    className={cn(
                      'flex flex-col items-center gap-1 transition-all',
                      slide.theme === t.id ? 'opacity-100' : 'opacity-60 hover:opacity-90',
                    )}
                  >
                    <span
                      className={cn('size-6 rounded-full ring-offset-1', slide.theme === t.id ? 'ring-2 ring-midnight-sky-700' : '')}
                      style={t.id === 'transparent'
                        ? { backgroundImage: 'repeating-linear-gradient(45deg, #e0e0e0 0px, #e0e0e0 4px, white 4px, white 8px)', border: '1px solid #ccc' }
                        : { backgroundColor: t.swatch, border: t.id === 'white' ? '1px solid rgba(0,0,0,0.12)' : undefined }
                      }
                    />
                    <span className="text-[9px] font-medium text-midnight-sky-700">{t.label}</span>
                  </button>
                ))}
              </div>
              <GradientSwatches value={slide.theme} onPick={id => onUpdate({ theme: id })} />
            </div>
          </div>
        </div>

        {/* Live preview — stays in view while you scroll on a wide window */}
        <div className="mt-4 xl:sticky xl:top-4 xl:mt-0">
          <p className="mb-2 px-1 text-[11px] font-semibold text-midnight-sky-600">Preview</p>
          <div className="overflow-hidden rounded-2xl shadow-[0_8px_32px_-8px_rgba(0,0,121,0.25)]">
            <ContentSlidePreview slide={slide} />
          </div>
        </div>
      </motion.div>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Empty editor state — shown when no slide is selected
   ───────────────────────────────────────────────────────────────────────── */

function EmptyEditorState({ onImport, isImporting }: {
  onImport: (f: File) => void
  isImporting: boolean
}) {
  const [dragging, setDragging] = useState(false)

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setDragging(false)
    const file = e.dataTransfer.files[0]
    if (file) onImport(file)
  }

  return (
    <div className="flex flex-1 items-center justify-center p-12">
      <motion.div
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5, ease: [0.16, 1, 0.3, 1] }}
        onDragOver={e => { e.preventDefault(); setDragging(true) }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        className={cn(
          'flex w-full max-w-lg flex-col items-center gap-6 rounded-3xl border-2 border-dashed p-14 text-center transition-all duration-200',
          dragging ? 'border-hot-pink bg-hot-pink/5' : 'border-midnight-sky-200 bg-midnight-sky-50',
        )}
      >
        {isImporting ? (
          <>
            <div className="flex size-14 items-center justify-center rounded-2xl bg-hot-pink/10">
              <LoadingDots color="pink" />
            </div>
            <p className="text-base font-medium text-midnight-sky-700">Importing slides…</p>
            <p className="text-sm font-light text-midnight-sky-500">This may take a moment for large PDFs</p>
          </>
        ) : dragging ? (
          <>
            <div className="flex size-14 items-center justify-center rounded-2xl bg-hot-pink/15">
              <Upload className="size-6 text-hot-pink" />
            </div>
            <p className="text-lg font-semibold text-hot-pink">Drop to import</p>
          </>
        ) : (
          <>
            <div className="flex size-14 items-center justify-center rounded-2xl bg-midnight-sky-100">
              <Upload className="size-6 text-midnight-sky-500" />
            </div>
            <div>
              <p className="text-lg font-semibold text-midnight-sky-900">Drop a file here</p>
              <p className="mt-1.5 text-sm font-light text-midnight-sky-500">
                PDF, image (PNG, JPG, GIF), or video (MP4, MOV, WebM). Export PowerPoint/Keynote as PDF for best results.
              </p>
            </div>
            <label className="cursor-pointer rounded-xl border border-midnight-sky-200 bg-white px-5 py-2.5 text-sm font-medium text-midnight-sky-700 transition hover:border-midnight-sky-400">
              Browse files
              <input
                type="file" accept=".pdf,.html,.htm,text/html,image/*,video/mp4,video/webm,video/quicktime" className="hidden"
                onChange={e => { const f = e.target.files?.[0]; if (f) onImport(f); e.target.value = '' }}
              />
            </label>
            <p className="text-xs text-midnight-sky-400">
              Or add question slides directly from the panel on the left
            </p>
          </>
        )}
      </motion.div>
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Save Storage Modal — first-time save: choose browser or cloud
   ───────────────────────────────────────────────────────────────────────── */

function SaveStorageModal({ onBrowser, onCloud, onCancel, saving }: {
  onBrowser: () => void
  onCloud:   () => void
  onCancel:  () => void
  saving:    boolean
}) {
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 backdrop-blur-sm px-6"
      onClick={onCancel}
    >
      <motion.div
        initial={{ scale: 0.94, opacity: 0, y: 8 }}
        animate={{ scale: 1, opacity: 1, y: 0 }}
        exit={{ scale: 0.94, opacity: 0 }}
        transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
        onClick={e => e.stopPropagation()}
        className="w-full max-w-lg rounded-3xl bg-white p-8 shadow-2xl"
      >
        <h3 className="mb-1.5 text-xl font-semibold text-midnight-sky-900">
          Where would you like to save?
        </h3>
        <p className="mb-6 text-sm font-light text-midnight-sky-500">
          Choose once — you can always change it later from My Decks.
        </p>

        <div className="grid gap-3 sm:grid-cols-2">
          <button
            onClick={onBrowser}
            disabled={saving}
            className="group flex flex-col gap-3 rounded-2xl border-2 border-midnight-sky-200 p-5 text-left transition-all hover:border-midnight-sky-400 hover:bg-midnight-sky-50 disabled:opacity-60"
          >
            <Monitor className="size-6 text-midnight-sky-500" />
            <div>
              <p className="font-semibold text-midnight-sky-900">This browser</p>
              <p className="mt-0.5 text-xs font-light text-midnight-sky-500">No login · instant · this device only</p>
            </div>
          </button>

          <button
            onClick={onCloud}
            disabled={saving}
            className="group flex flex-col gap-3 rounded-2xl border-2 border-hot-pink/25 bg-hot-pink/[0.03] p-5 text-left transition-all hover:border-hot-pink/50 hover:bg-hot-pink/5 disabled:opacity-60"
          >
            {saving ? <LoadingDots color="pink" /> : <Cloud className="size-6 text-hot-pink" />}
            <div>
              <p className="font-semibold text-midnight-sky-900">Google account</p>
              <p className="mt-0.5 text-xs font-light text-midnight-sky-500">Sign in · any device · any browser</p>
              <p className="mt-1.5 text-[10px] font-light text-midnight-sky-400">PDF slide images are kept on this device only</p>
            </div>
          </button>
        </div>
      </motion.div>
    </motion.div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Canvas Editor — free-form drag/resize canvas slide
   ───────────────────────────────────────────────────────────────────────── */

/* ── Layout picker modal — shown when "Custom Slide" is clicked ─────────── */

function CanvasLayoutPicker({ onSelect, onCancel }: {
  onSelect: (layout: CanvasLayout) => void
  onCancel: () => void
}) {
  const layouts: { id: CanvasLayout; label: string; preview: React.ReactNode }[] = [
    {
      id: 'blank',
      label: 'Blank',
      preview: (
        <div style={{ width: '100%', height: '100%', borderRadius: 6, background: 'rgba(255,255,255,0.07)' }} />
      ),
    },
    {
      id: 'title-only',
      label: 'Title only',
      preview: (
        <div style={{ width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div style={{ width: '75%', height: '28%', borderRadius: 4, background: 'rgba(255,255,255,0.40)' }} />
        </div>
      ),
    },
    {
      id: 'title-body',
      label: 'Title + Body',
      preview: (
        <div style={{ width: '100%', height: '100%', padding: 8, display: 'flex', flexDirection: 'column', gap: 5, boxSizing: 'border-box' }}>
          <div style={{ width: '85%', height: '20%', borderRadius: 4, background: 'rgba(255,255,255,0.45)', flexShrink: 0 }} />
          <div style={{ flex: 1, borderRadius: 4, background: 'rgba(255,255,255,0.18)' }} />
        </div>
      ),
    },
    {
      id: 'two-columns',
      label: 'Two columns',
      preview: (
        <div style={{ width: '100%', height: '100%', padding: 8, display: 'flex', flexDirection: 'column', gap: 5, boxSizing: 'border-box' }}>
          <div style={{ width: '100%', height: '18%', borderRadius: 4, background: 'rgba(255,255,255,0.45)', flexShrink: 0 }} />
          <div style={{ flex: 1, display: 'flex', gap: 5 }}>
            <div style={{ flex: 1, borderRadius: 4, background: 'rgba(255,255,255,0.18)' }} />
            <div style={{ flex: 1, borderRadius: 4, background: 'rgba(255,255,255,0.18)' }} />
          </div>
        </div>
      ),
    },
  ]

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-sm px-6"
      onClick={onCancel}
    >
      <motion.div
        initial={{ scale: 0.94, opacity: 0, y: 8 }}
        animate={{ scale: 1, opacity: 1, y: 0 }}
        exit={{ scale: 0.94, opacity: 0 }}
        transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
        onClick={e => e.stopPropagation()}
        className="w-full max-w-lg rounded-3xl border border-white/10 bg-midnight-sky-900 p-7 shadow-2xl"
      >
        <h3 className="mb-1 text-lg font-semibold text-white">Choose a layout</h3>
        <p className="mb-5 text-sm font-light text-white/45">You can add, move and resize everything after.</p>
        <div className="grid grid-cols-2 gap-3">
          {layouts.map(l => (
            <button
              key={l.id}
              onClick={() => onSelect(l.id)}
              className="group flex flex-col gap-2 rounded-2xl border border-white/10 bg-white/5 p-3 text-left transition-all hover:border-sky-blue/50 hover:bg-white/10 active:scale-[0.98]"
            >
              <div
                style={{ aspectRatio: '16/9', background: '#000079', borderRadius: 8, overflow: 'hidden', width: '100%' }}
              >
                {l.preview}
              </div>
              <span className="text-xs font-medium text-white/65 transition-colors group-hover:text-white">{l.label}</span>
            </button>
          ))}
        </div>
        <button
          onClick={onCancel}
          className="mt-5 w-full rounded-xl border border-white/10 bg-white/5 py-2 text-sm text-white/50 transition hover:bg-white/10 hover:text-white/80"
        >
          Cancel
        </button>
      </motion.div>
    </motion.div>
  )
}

/* ── Background panel ──────────────────────────────────────────────────── */

function BgPanel({ bg, onChange }: { bg: CanvasBg; onChange: (bg: CanvasBg) => void }) {
  const bgImgRef = useRef<HTMLInputElement>(null)
  return (
    <div className="mb-2 flex flex-wrap items-start gap-x-5 gap-y-3 rounded-xl border border-midnight-sky-150 bg-white px-4 py-3 shadow-sm">
      {/* Solid colours */}
      <div className="flex flex-col gap-2">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-midnight-sky-700">Solid</p>
        <div className="flex gap-2.5">
          {CANVAS_BG_COLORS.map(c => (
            <button
              key={c.value}
              onClick={() => onChange({ type: 'color', value: c.value })}
              className={cn('flex flex-col items-center gap-1 transition-all', bg.type === 'color' && bg.value === c.value ? 'opacity-100' : 'opacity-65 hover:opacity-100')}
            >
              <span
                className={cn('size-6 rounded-full ring-offset-1', bg.type === 'color' && bg.value === c.value ? 'ring-2 ring-midnight-sky-700' : '')}
                style={{ backgroundColor: c.value, border: c.value === '#f4f4f9' ? '1px solid #d0d0e0' : undefined }}
              />
              <span className="text-[9px] font-medium text-midnight-sky-700">{c.label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="self-stretch w-px bg-midnight-sky-100" />

      {/* Gradients */}
      <div className="flex flex-col gap-2">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-midnight-sky-700">Gradient</p>
        <div className="flex flex-wrap gap-2">
          {CANVAS_BG_GRADIENTS.map(g => (
            <button
              key={g.value}
              onClick={() => onChange({ type: 'gradient', value: g.value })}
              className={cn(
                'h-7 w-14 rounded-lg text-[9px] font-semibold text-white transition-all hover:scale-105',
                bg.type === 'gradient' && bg.value === g.value ? 'ring-2 ring-midnight-sky-700 ring-offset-1' : 'opacity-75',
              )}
              style={{ background: g.value }}
            >{g.label}</button>
          ))}
        </div>
      </div>

      <div className="self-stretch w-px bg-midnight-sky-100" />

      {/* Image */}
      <div className="flex flex-col gap-2">
        <p className="text-[10px] font-semibold uppercase tracking-wider text-midnight-sky-700">Image</p>
        <div className="flex items-center gap-2">
          <button
            onClick={() => bgImgRef.current?.click()}
            className={cn(
              'flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-medium transition-all',
              bg.type === 'image' ? 'border-sky-blue bg-sky-blue/10 text-sky-blue' : 'border-midnight-sky-200 text-midnight-sky-700 hover:border-midnight-sky-400',
            )}
          >
            <ImageIcon className="size-3" />
            {bg.type === 'image' ? 'Change' : 'Upload'}
          </button>
          {bg.type === 'image' && (
            <button onClick={() => onChange({ type: 'color', value: '#000079' })} className="text-xs text-red-500 hover:text-red-700 transition">
              Remove
            </button>
          )}
        </div>
      </div>

      <input
        ref={bgImgRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={e => {
          const f = e.target.files?.[0]
          if (!f) return
          fileToImageDataUrl(f).then(url => onChange({ type: 'image', value: url })).catch(console.error)
          e.target.value = ''
        }}
      />
    </div>
  )
}

/* ── Table config panel ────────────────────────────────────────────────── */

function TableConfigPanel({ onAdd, onCancel }: { onAdd: (rows: number, cols: number) => void; onCancel: () => void }) {
  const [rows, setRows] = useState(3)
  const [cols, setCols] = useState(3)

  const Step = ({ val, min, max, onChange }: { val: number; min: number; max: number; onChange: (n: number) => void }) => (
    <div className="flex items-center gap-1.5">
      <button onClick={() => onChange(Math.max(min, val - 1))} className="flex size-6 items-center justify-center rounded-lg border border-midnight-sky-200 text-midnight-sky-700 transition hover:bg-midnight-sky-50 text-sm">−</button>
      <span className="w-5 text-center text-sm font-semibold text-midnight-sky-900">{val}</span>
      <button onClick={() => onChange(Math.min(max, val + 1))} className="flex size-6 items-center justify-center rounded-lg border border-midnight-sky-200 text-midnight-sky-700 transition hover:bg-midnight-sky-50 text-sm">+</button>
    </div>
  )

  return (
    <div className="mb-2 flex flex-wrap items-center gap-4 rounded-xl border border-midnight-sky-150 bg-white px-4 py-3 shadow-sm">
      <span className="text-xs font-semibold text-midnight-sky-800">Table size</span>
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium text-midnight-sky-700">Rows</span>
        <Step val={rows} min={1} max={12} onChange={setRows} />
      </div>
      <div className="flex items-center gap-2">
        <span className="text-xs font-medium text-midnight-sky-700">Columns</span>
        <Step val={cols} min={1} max={8} onChange={setCols} />
      </div>
      <div className="ml-auto flex gap-2">
        <button onClick={onCancel} className="rounded-xl border border-midnight-sky-200 px-3 py-1.5 text-xs font-medium text-midnight-sky-700 transition hover:bg-midnight-sky-50">Cancel</button>
        <button onClick={() => onAdd(rows, cols)} className="rounded-xl bg-hot-pink px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-hot-pink/90">Insert</button>
      </div>
    </div>
  )
}

/* ── Text formatting toolbar ───────────────────────────────────────────── */

const TEXT_COLORS_CANVAS = [
  '#ffffff', '#0a0a14', '#000079', '#ff0065', '#00b0ff', '#42db66', '#ffc709',
]
const FONT_SIZES_CANVAS = [10, 12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 48, 56, 64, 80]

function TextFormatBar({ el, onUpdate }: { el: CanvasTextEl; onUpdate: (p: Partial<CanvasTextEl>) => void }) {
  function cmd(command: string, value?: string) {
    document.execCommand(command, false, value ?? undefined)
  }

  // queryCommandState('superscript') is unreliable in Chrome — it returns false
  // even when the cursor is inside a <sup>. We use a DOM walk instead.
  function findAncestorTag(tagName: string): Element | null {
    const sel = window.getSelection()
    if (!sel || sel.rangeCount === 0) return null
    let n: Node | null = sel.getRangeAt(0).commonAncestorContainer
    if (n.nodeType === Node.TEXT_NODE) n = n.parentNode
    while (n) {
      if (n.nodeType === Node.ELEMENT_NODE) {
        if ((n as Element).tagName.toLowerCase() === tagName) return n as Element
        if ((n as Element).hasAttribute('contenteditable')) break
      }
      n = n.parentNode
    }
    return null
  }

  function unwrapTag(el: Element) {
    const parent = el.parentNode!
    // Move all children out before the tag, then remove the now-empty tag
    Array.from(el.childNodes).forEach(child => parent.insertBefore(child, el))
    parent.removeChild(el)
  }

  function toggleSupSub(type: 'superscript' | 'subscript') {
    const tag      = type === 'superscript' ? 'sup' : 'sub'
    const otherTag = type === 'superscript' ? 'sub' : 'sup'
    const otherCmd = type === 'superscript' ? 'subscript' : 'superscript'

    const targetEl = findAncestorTag(tag)
    if (targetEl) {
      // Already in this tag — manually unwrap it (execCommand toggle is unreliable in Chrome)
      unwrapTag(targetEl)
      return
    }
    // Remove the opposite if active
    const otherEl = findAncestorTag(otherTag)
    if (otherEl) {
      unwrapTag(otherEl)
      // Re-select so execCommand below has something to act on
      document.execCommand(otherCmd, false, undefined) // no-op but keeps undo stack consistent
    }
    document.execCommand(type, false, undefined)
  }

  const FmtBtn = ({ onClick, children, title }: { onClick: () => void; children: React.ReactNode; title?: string }) => (
    <button
      title={title}
      onMouseDown={e => { e.preventDefault(); onClick() }}
      className="flex min-w-[28px] items-center justify-center rounded px-1.5 py-1 text-sm text-midnight-sky-700 transition hover:bg-midnight-sky-100 active:bg-midnight-sky-200"
    >
      {children}
    </button>
  )

  return (
    <div className="mb-2 flex flex-wrap items-center gap-1 rounded-xl border border-midnight-sky-150 bg-midnight-sky-50 px-2.5 py-2">
      {/* Font size */}
      <select
        value={el.fontSize}
        onChange={e => onUpdate({ fontSize: Number(e.target.value) })}
        className="h-7 rounded-lg border border-midnight-sky-200 bg-white px-1.5 text-xs text-midnight-sky-700 outline-none focus:border-hot-pink"
      >
        {FONT_SIZES_CANVAS.map(s => <option key={s} value={s}>{s}px</option>)}
      </select>

      <span className="mx-0.5 h-5 w-px bg-midnight-sky-200" />

      <FmtBtn onClick={() => cmd('bold')} title="Bold"><strong>B</strong></FmtBtn>
      <FmtBtn onClick={() => cmd('italic')} title="Italic"><em>I</em></FmtBtn>
      <FmtBtn onClick={() => cmd('underline')} title="Underline"><span className="underline">U</span></FmtBtn>
      <FmtBtn onClick={() => cmd('strikethrough')} title="Strikethrough"><span className="line-through">S</span></FmtBtn>

      <span className="mx-0.5 h-5 w-px bg-midnight-sky-200" />

      <FmtBtn onClick={() => toggleSupSub('superscript')} title="Superscript (click again to remove)">
        <span className="text-xs leading-none">x<sup className="text-[8px]">2</sup></span>
      </FmtBtn>
      <FmtBtn onClick={() => toggleSupSub('subscript')} title="Subscript (click again to remove)">
        <span className="text-xs leading-none">x<sub className="text-[8px]">2</sub></span>
      </FmtBtn>

      <span className="mx-0.5 h-5 w-px bg-midnight-sky-200" />

      <FmtBtn onClick={() => onUpdate({ align: 'left' })} title="Align left">
        <AlignLeft className={cn('size-3.5', el.align === 'left' && 'text-hot-pink')} />
      </FmtBtn>
      <FmtBtn onClick={() => onUpdate({ align: 'center' })} title="Align centre">
        <AlignCenter className={cn('size-3.5', el.align === 'center' && 'text-hot-pink')} />
      </FmtBtn>
      <FmtBtn onClick={() => onUpdate({ align: 'right' })} title="Align right">
        <AlignRight className={cn('size-3.5', el.align === 'right' && 'text-hot-pink')} />
      </FmtBtn>

      <span className="mx-0.5 h-5 w-px bg-midnight-sky-200" />

      {/* Text colour swatches */}
      <div className="flex items-center gap-1">
        {TEXT_COLORS_CANVAS.map(c => (
          <button
            key={c}
            title={c}
            onMouseDown={e => { e.preventDefault(); onUpdate({ color: c }) }}
            className="size-5 rounded-full transition hover:scale-110"
            style={{
              backgroundColor: c,
              outline: el.color === c ? '2px solid #000079' : '1px solid rgba(0,0,0,0.15)',
              outlineOffset: el.color === c ? 2 : 0,
            }}
          />
        ))}
      </div>
    </div>
  )
}

/* ── Individual table cell ─────────────────────────────────────────────── */

function TableCell({ value, isEditable, isHeader, cellColor, borderColor, borderStyle, onChange, onTabNext, onTabPrev, autoFocus, onFocus }: {
  value:        string
  isEditable:   boolean
  isHeader:     boolean
  cellColor?:   string | null
  borderColor?: string
  borderStyle?: 'solid' | 'dashed' | 'none'
  onChange:     (v: string) => void
  onTabNext:    () => void
  onTabPrev:    () => void
  autoFocus?:   boolean
  onFocus?:     () => void
}) {
  const ref = useRef<HTMLTableCellElement>(null)

  useEffect(() => {
    if (ref.current && document.activeElement !== ref.current) {
      ref.current.innerText = value
    }
  }, [value, isEditable])

  // Focus this cell when autoFocus is set (Tab navigation) — skip if already focused
  useEffect(() => {
    if (autoFocus && isEditable && ref.current && document.activeElement !== ref.current) {
      ref.current.focus()
      const range = document.createRange()
      range.selectNodeContents(ref.current)
      range.collapse(false)
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
  }, [autoFocus, isEditable])

  const borderStr = borderStyle === 'none'
    ? 'none'
    : `1px ${borderStyle ?? 'solid'} ${borderColor ?? 'rgba(255,255,255,0.25)'}`
  const bgColor = (cellColor != null)
    ? cellColor
    : (isHeader ? 'rgba(0,0,121,0.55)' : 'rgba(255,255,255,0.04)')

  return (
    <td
      ref={ref}
      contentEditable={isEditable || undefined}
      suppressContentEditableWarning
      onFocus={onFocus}
      onBlur={e => onChange(e.currentTarget.innerText)}
      onKeyDown={e => {
        if (!isEditable) return
        if (e.key === 'Tab') {
          e.preventDefault()
          onChange(ref.current?.innerText ?? '')
          if (e.shiftKey) onTabPrev(); else onTabNext()
        }
      }}
      style={{
        border: borderStr,
        padding: '6px 10px',
        fontSize: 13,
        color: '#ffffff',
        backgroundColor: bgColor,
        fontWeight: isHeader ? 600 : 400,
        outline: 'none',
        verticalAlign: 'middle',
        overflow: 'hidden',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
        cursor: isEditable ? 'text' : 'default',
        transition: 'background 0.15s',
      }}
    />
  )
}

/* ── Canvas text element view ──────────────────────────────────────────── */

function CanvasTextView({ el, isEditing, onUpdate }: {
  el:        CanvasTextEl
  isEditing: boolean
  onUpdate:  (p: Partial<CanvasTextEl>) => void
}) {
  const ref = useRef<HTMLDivElement>(null)

  // Only rewrite DOM when the element is first mounted, not on every keystroke
  useEffect(() => {
    if (ref.current && document.activeElement !== ref.current) {
      ref.current.innerHTML = el.html
    }
  }, [el.id])

  // Auto-focus when entering edit mode
  useEffect(() => {
    if (isEditing && ref.current) {
      ref.current.focus()
      // Place cursor at end
      const range = document.createRange()
      range.selectNodeContents(ref.current)
      range.collapse(false)
      const sel = window.getSelection()
      sel?.removeAllRanges()
      sel?.addRange(range)
    }
  }, [isEditing])

  return (
    <div
      ref={ref}
      contentEditable={isEditing || undefined}
      suppressContentEditableWarning
      onBlur={e => onUpdate({ html: e.currentTarget.innerHTML })}
      style={{
        width: '100%',
        height: '100%',
        fontSize: `${el.fontSize}px`,
        textAlign: el.align,
        color: el.color,
        padding: '6px 8px',
        outline: 'none',
        overflow: 'hidden',
        lineHeight: 1.4,
        wordBreak: 'break-word',
        // Crosshair when just selected (ready to move), text cursor when editing
        cursor: isEditing ? 'text' : 'default',
        userSelect: isEditing ? 'text' : 'none',
        boxSizing: 'border-box',
      }}
    />
  )
}

/* ── Canvas table element view ─────────────────────────────────────────── */

const TABLE_CELL_COLORS  = ['#000079','#ff0065','#00b0ff','#42db66','#ffc709','rgba(255,255,255,0.15)','rgba(0,0,0,0.4)'] as const
const TABLE_BORDER_COLORS = ['rgba(255,255,255,0.25)','#ffffff','#00b0ff','#ff0065','rgba(0,0,0,0.6)','transparent'] as const

function CanvasTableView({ el, isSelected, onUpdate }: {
  el:         CanvasTableEl
  isSelected: boolean
  onUpdate:   (p: Partial<CanvasTableEl>) => void
}) {
  const [focusedCell, setFocusedCell] = useState<[number, number] | null>(null)

  useEffect(() => { if (!isSelected) setFocusedCell(null) }, [isSelected])

  // All cell access uses flat indexing: cells[ri * cols + ci]
  function flatIdx(ri: number, ci: number) { return ri * el.cols + ci }

  function updateCell(r: number, c: number, text: string) {
    const cells = [...el.cells]; cells[flatIdx(r, c)] = text; onUpdate({ cells })
  }

  function setCellColor(ri: number, ci: number, color: string | null) {
    const size = el.rows * el.cols
    const colors: (string | null)[] = el.cellColors ? [...el.cellColors] : Array<string | null>(size).fill(null)
    while (colors.length < size) colors.push(null)
    colors[flatIdx(ri, ci)] = color
    onUpdate({ cellColors: colors })
  }

  function addRow() {
    onUpdate({
      cells:      [...el.cells, ...Array<string>(el.cols).fill('')],
      rows:       el.rows + 1,
      cellColors: el.cellColors ? [...el.cellColors, ...Array<string | null>(el.cols).fill(null)] : undefined,
    })
  }
  function removeRow() {
    if (el.rows <= 1) return
    onUpdate({
      cells:      el.cells.slice(0, -el.cols),
      rows:       el.rows - 1,
      cellColors: el.cellColors ? el.cellColors.slice(0, -el.cols) : undefined,
    })
  }
  function addCol() {
    const nc: string[]           = []
    const ncc: (string|null)[] | undefined = el.cellColors ? [] : undefined
    for (let ri = 0; ri < el.rows; ri++) {
      for (let ci = 0; ci < el.cols; ci++) { nc.push(el.cells[flatIdx(ri,ci)] ?? ''); ncc?.push(el.cellColors?.[flatIdx(ri,ci)] ?? null) }
      nc.push(''); ncc?.push(null)
    }
    onUpdate({ cells: nc, cols: el.cols + 1, cellColors: ncc })
  }
  function removeCol() {
    if (el.cols <= 1) return
    const nc: string[]           = []
    const ncc: (string|null)[] | undefined = el.cellColors ? [] : undefined
    for (let ri = 0; ri < el.rows; ri++) {
      for (let ci = 0; ci < el.cols - 1; ci++) { nc.push(el.cells[flatIdx(ri,ci)] ?? ''); ncc?.push(el.cellColors?.[flatIdx(ri,ci)] ?? null) }
    }
    onUpdate({ cells: nc, cols: el.cols - 1, cellColors: ncc })
  }

  const totalCells = el.rows * el.cols
  function tabNext(ri: number, ci: number) { const n=(flatIdx(ri,ci)+1)%totalCells; setFocusedCell([Math.floor(n/el.cols),n%el.cols]) }
  function tabPrev(ri: number, ci: number) { const p=(flatIdx(ri,ci)-1+totalCells)%totalCells; setFocusedCell([Math.floor(p/el.cols),p%el.cols]) }

  const fc = focusedCell
  const activeBorderColor = el.borderColor ?? 'rgba(255,255,255,0.25)'
  const activeCellColor   = fc != null ? (el.cellColors?.[flatIdx(fc[0],fc[1])] ?? null) : null

  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      {isSelected && (
        <div
          onPointerDown={e => e.stopPropagation()}
          style={{ display: 'flex', flexWrap: 'wrap', gap: 3, padding: '3px 5px', background: 'rgba(0,0,0,0.7)', flexShrink: 0, alignItems: 'center' }}
        >
          <span style={{ fontSize: 9, color: 'rgba(255,255,255,0.5)', fontWeight: 600, display: 'flex', alignItems: 'center', paddingRight: 3 }}>ROWS</span>
          <CtrlBtn onClick={addRow}    title="Add row"><Plus  className="size-2.5" /></CtrlBtn>
          <CtrlBtn onClick={removeRow} title="Remove last row"    disabled={el.rows <= 1}><Minus className="size-2.5" /></CtrlBtn>
          <span style={{ width: 1, background: 'rgba(255,255,255,0.15)', alignSelf: 'stretch', margin: '0 2px' }} />
          <span style={{ fontSize: 9, color: 'rgba(255,255,255,0.5)', fontWeight: 600, display: 'flex', alignItems: 'center', paddingRight: 3 }}>COLS</span>
          <CtrlBtn onClick={addCol}    title="Add column"><Plus  className="size-2.5" /></CtrlBtn>
          <CtrlBtn onClick={removeCol} title="Remove last column" disabled={el.cols <= 1}><Minus className="size-2.5" /></CtrlBtn>
          <span style={{ width: 1, background: 'rgba(255,255,255,0.15)', alignSelf: 'stretch', margin: '0 2px' }} />
          <CtrlBtn onClick={() => onUpdate({ hasHeader: !el.hasHeader })} title={el.hasHeader ? 'Remove header row' : 'Add header row'} active={el.hasHeader}>
            <span style={{ fontSize: 8, fontWeight: 700 }}>H</span>
          </CtrlBtn>
          <div style={{ width: '100%', height: 0 }} />
          <span style={{ fontSize: 9, color: 'rgba(255,255,255,0.5)', fontWeight: 600, display: 'flex', alignItems: 'center', paddingRight: 3 }}>BORDER</span>
          {(['solid','dashed','none'] as const).map(s => (
            <CtrlBtn key={s} onClick={() => onUpdate({ borderStyle: s })} title={`Border: ${s}`} active={(el.borderStyle ?? 'solid') === s}>
              <span style={{ fontSize: 8, fontWeight: 700 }}>{s === 'solid' ? '—' : s === 'dashed' ? '╌' : '✕'}</span>
            </CtrlBtn>
          ))}
          <span style={{ width: 1, background: 'rgba(255,255,255,0.15)', alignSelf: 'stretch', margin: '0 2px' }} />
          {TABLE_BORDER_COLORS.map(c => (
            <button key={c} onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); onUpdate({ borderColor: c }) }} title="Border colour"
              style={{ width: 13, height: 13, borderRadius: 2, padding: 0, cursor: 'pointer', flexShrink: 0,
                background: c === 'transparent' ? 'repeating-linear-gradient(45deg,#888 0,#888 1px,transparent 0,transparent 50%) 0/4px 4px' : c,
                outline: activeBorderColor === c ? '2px solid #fff' : '1px solid rgba(255,255,255,0.25)', outlineOffset: activeBorderColor === c ? 1 : 0 }} />
          ))}
          {fc && (<>
            <span style={{ width: 1, background: 'rgba(255,255,255,0.15)', alignSelf: 'stretch', margin: '0 2px' }} />
            <span style={{ fontSize: 9, color: 'rgba(255,255,255,0.5)', fontWeight: 600, display: 'flex', alignItems: 'center', paddingRight: 3 }}>CELL</span>
            <CtrlBtn onClick={() => setCellColor(fc[0], fc[1], null)} title="Clear cell fill" active={activeCellColor === null}><X className="size-2.5" /></CtrlBtn>
            {TABLE_CELL_COLORS.map(c => (
              <button key={c} onPointerDown={e => e.stopPropagation()} onClick={e => { e.stopPropagation(); setCellColor(fc[0], fc[1], c) }} title="Cell fill colour"
                style={{ width: 13, height: 13, borderRadius: 2, padding: 0, cursor: 'pointer', flexShrink: 0, background: c,
                  outline: activeCellColor === c ? '2px solid #fff' : '1px solid rgba(255,255,255,0.25)', outlineOffset: activeCellColor === c ? 1 : 0 }} />
            ))}
          </>)}
        </div>
      )}
      <table style={{ width: '100%', flex: 1, borderCollapse: 'collapse', tableLayout: 'fixed' }}>
        <tbody>
          {Array.from({ length: el.rows }, (_, ri) => (
            <tr key={ri}>
              {Array.from({ length: el.cols }, (_, ci) => (
                <TableCell
                  key={`${ri}-${ci}`}
                  value={el.cells[flatIdx(ri, ci)] ?? ''}
                  isEditable={isSelected}
                  isHeader={el.hasHeader && ri === 0}
                  cellColor={el.cellColors?.[flatIdx(ri, ci)] ?? null}
                  borderColor={el.borderColor}
                  borderStyle={el.borderStyle}
                  autoFocus={isSelected && !!focusedCell && focusedCell[0] === ri && focusedCell[1] === ci}
                  onFocus={() => setFocusedCell([ri, ci])}
                  onChange={text => updateCell(ri, ci, text)}
                  onTabNext={() => tabNext(ri, ci)}
                  onTabPrev={() => tabPrev(ri, ci)}
                />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/* Tiny control button used in the table toolbar */
function CtrlBtn({ onClick, title, disabled, active, children }: {
  onClick:   () => void
  title?:    string
  disabled?: boolean
  active?:   boolean
  children:  React.ReactNode
}) {
  return (
    <button
      onPointerDown={e => e.stopPropagation()}
      onClick={e => { e.stopPropagation(); onClick() }}
      disabled={disabled}
      title={title}
      style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        width: 18, height: 18, borderRadius: 3, border: 'none', cursor: disabled ? 'not-allowed' : 'pointer',
        background: active ? 'rgba(0,176,255,0.5)' : 'rgba(255,255,255,0.15)',
        color: disabled ? 'rgba(255,255,255,0.25)' : 'white',
        padding: 0, flexShrink: 0,
      }}
    >
      {children}
    </button>
  )
}

/* ── Single positioned element (drag + resize wrapper) ─────────────────── */

const RESIZE_HANDLES: { id: ResizeHandle; style: React.CSSProperties }[] = [
  { id: 'nw', style: { top: -5,  left: -5,                            cursor: 'nw-resize' } },
  { id: 'n',  style: { top: -5,  left: 'calc(50% - 5px)',             cursor: 'n-resize'  } },
  { id: 'ne', style: { top: -5,  right: -5,                           cursor: 'ne-resize' } },
  { id: 'e',  style: { top: 'calc(50% - 5px)', right: -5,             cursor: 'e-resize'  } },
  { id: 'se', style: { bottom: -5, right: -5,                         cursor: 'se-resize' } },
  { id: 's',  style: { bottom: -5, left: 'calc(50% - 5px)',           cursor: 's-resize'  } },
  { id: 'sw', style: { bottom: -5, left: -5,                          cursor: 'sw-resize' } },
  { id: 'w',  style: { top: 'calc(50% - 5px)', left: -5,              cursor: 'w-resize'  } },
]

function CanvasElView({ el, isSelected, isEditing, onSelect, onDoubleClick, onMoveStart, onResizeStart, onUpdate, onDelete, onDuplicate }: {
  el:            CanvasEl
  isSelected:    boolean
  isEditing:     boolean
  onSelect:      (e: React.MouseEvent) => void
  onDoubleClick: () => void
  onMoveStart:   (e: React.PointerEvent) => void
  onResizeStart: (e: React.PointerEvent, handle: ResizeHandle) => void
  onUpdate:      (p: Partial<CanvasEl>) => void
  onDelete:      () => void
  onDuplicate:   () => void
}) {
  // Border: blue when selected, green when actively editing text
  const borderColor = isEditing ? '#42db66' : '#00b0ff'

  return (
    <div
      onClick={onSelect}
      onDoubleClick={e => { e.stopPropagation(); onDoubleClick() }}
      style={{
        position: 'absolute',
        left: `${el.x}%`,
        top: `${el.y}%`,
        width: `${el.w}%`,
        height: `${el.h}%`,
        boxSizing: 'border-box',
        border: isSelected ? `2px solid ${borderColor}` : '1px dashed rgba(255,255,255,0.0)',
        borderRadius: 4,
        overflow: 'visible',
      }}
    >
      {/* Drag handle bar — appears when selected */}
      {isSelected && (
        <div
          onPointerDown={onMoveStart}
          style={{
            position: 'absolute',
            top: -22,
            left: 0,
            right: 0,
            height: 20,
            cursor: 'move',
            background: borderColor,
            borderRadius: '4px 4px 0 0',
            display: 'flex',
            alignItems: 'center',
            paddingLeft: 6,
            gap: 4,
            zIndex: 20,
            userSelect: 'none',
          }}
        >
          <GripVertical className="size-3 text-white/80 shrink-0" />
          <span style={{ fontSize: 10, color: 'rgba(255,255,255,0.85)', fontWeight: 600 }}>
            {el.kind === 'text'
              ? (isEditing ? 'Editing — click outside to finish' : 'Text · double-click to edit')
              : el.kind === 'image' ? 'Image' : 'Table'}
          </span>
          <button
            onPointerDown={e => e.stopPropagation()}
            onClick={e => { e.stopPropagation(); onDuplicate() }}
            title="Duplicate element"
            style={{ marginLeft: 'auto', background: 'none', border: 'none', cursor: 'pointer', padding: 2, display: 'flex', alignItems: 'center' }}
          >
            <Copy className="size-3 text-white/80 hover:text-white" />
          </button>
          <button
            onPointerDown={e => e.stopPropagation()}
            onClick={e => { e.stopPropagation(); onDelete() }}
            title="Delete element"
            style={{ marginRight: 4, background: 'none', border: 'none', cursor: 'pointer', padding: 2, display: 'flex', alignItems: 'center' }}
          >
            <X className="size-3 text-white/80 hover:text-white" />
          </button>
        </div>
      )}

      {/* Content */}
      {el.kind === 'text' ? (
        <CanvasTextView
          el={el as CanvasTextEl}
          isEditing={isEditing}
          onUpdate={p => onUpdate(p as Partial<CanvasEl>)}
        />
      ) : el.kind === 'image' ? (
        <img
          src={(el as CanvasImageEl).imgUrl}
          alt=""
          draggable={false}
          style={{
            width: '100%', height: '100%',
            objectFit: (el as CanvasImageEl).objectFit ?? 'cover',
            borderRadius: 4,
            display: 'block',
            pointerEvents: 'none',
          }}
        />
      ) : (
        <CanvasTableView
          el={el as CanvasTableEl}
          isSelected={isSelected}
          onUpdate={p => onUpdate(p as Partial<CanvasEl>)}
        />
      )}

      {/* 8 resize handles — corners + edge midpoints */}
      {isSelected && RESIZE_HANDLES.map(h => (
        <div
          key={h.id}
          onPointerDown={e => { e.stopPropagation(); onResizeStart(e, h.id) }}
          style={{
            position: 'absolute',
            width: 10,
            height: 10,
            background: borderColor,
            border: '2px solid white',
            borderRadius: 2,
            zIndex: 25,
            ...h.style,
          }}
        />
      ))}
    </div>
  )
}

/* ── Main CanvasEditor ─────────────────────────────────────────────────── */

// Snap threshold in % units. During move, element edges snap to guide lines
// when they come within this distance of a candidate position.
const SNAP_THRESHOLD = 1.5

/** Returns the snapped element position and the guide line position, or null
 *  if no candidate is close enough. Checks start, centre, and end edge. */
function snapAxis(
  pos: number, size: number, candidates: number[],
): { newPos: number; guide: number } | null {
  const edges   = [pos, pos + size / 2, pos + size]
  const offsets = [0,   size / 2,       size]
  let best: { dist: number; newPos: number; guide: number } | null = null
  for (const cand of candidates) {
    for (let i = 0; i < 3; i++) {
      const dist = Math.abs(edges[i] - cand)
      if (dist < SNAP_THRESHOLD && (!best || dist < best.dist)) {
        best = { dist, newPos: cand - offsets[i], guide: cand }
      }
    }
  }
  return best
}

type ResizeHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'
type CanvasDrag = {
  mode:    'move' | 'resize'
  elId:    string
  handle?: ResizeHandle
  px0:     number; py0: number
  ex0:     number; ey0: number; ew0: number; eh0: number
} | null

function CanvasEditor({ slide, onUpdate, onPushHistory = () => {} }: {
  slide:    CanvasSlide
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onUpdate: (p: any) => void
  onPushHistory?: () => void
}) {
  const [selectedId,   setSelectedId]   = useState<string | null>(null)
  const [editingId,    setEditingId]    = useState<string | null>(null)
  const [showBg,       setShowBg]       = useState(false)
  const [showTableCfg, setShowTableCfg] = useState(false)
  const [drag,         setDrag]         = useState<CanvasDrag>(null)
  const [snapGuides,   setSnapGuides]   = useState<{ x?: number; y?: number }[]>([])
  const canvasRef     = useRef<HTMLDivElement>(null)
  const imgFileRef    = useRef<HTMLInputElement>(null)
  const nudgeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const prevEditingRef = useRef<string | null>(null)

  const updateEl = useCallback((id: string, patch: Partial<CanvasEl>) => {
    onUpdate({ elements: slide.elements.map(e => e.id === id ? { ...e, ...patch } as CanvasEl : e) })
  }, [slide.elements, onUpdate])

  // Push history when text editing starts (double-click into a text element).
  // Uses a ref to detect the transition from null → id without firing on every re-render.
  useEffect(() => {
    if (editingId && !prevEditingRef.current) {
      onPushHistory()
    }
    prevEditingRef.current = editingId
  }, [editingId, onPushHistory])

  function addText() {
    onPushHistory()
    const el: CanvasTextEl = {
      id: uid(), kind: 'text',
      x: 8, y: 12, w: 45, h: 20,
      html: 'Type here...', fontSize: 28, align: 'left', color: '#ffffff',
    }
    onUpdate({ elements: [...slide.elements, el] })
    setSelectedId(el.id)
  }

  function addImage(imgUrl: string) {
    onPushHistory()
    const el: CanvasImageEl = {
      id: uid(), kind: 'image',
      x: 8, y: 12, w: 40, h: 45,
      imgUrl, objectFit: 'cover',
    }
    onUpdate({ elements: [...slide.elements, el] })
    setSelectedId(el.id)
  }

  function addTable(rows: number, cols: number) {
    onPushHistory()
    const el: CanvasTableEl = {
      id: uid(), kind: 'table',
      x: 8, y: 12, w: 62, h: 38,
      rows, cols,
      cells: Array<string>(rows * cols).fill(''),   // flat — Firestore-compatible
      hasHeader: true,
    }
    onUpdate({ elements: [...slide.elements, el] })
    setSelectedId(el.id)
    setShowTableCfg(false)
  }

  /* ── Layer ordering ──────────────────────────────────────────────── */
  function bringToFront(id: string) {
    const idx = slide.elements.findIndex(e => e.id === id)
    if (idx === slide.elements.length - 1) return
    onPushHistory()
    const next = [...slide.elements]
    next.push(next.splice(idx, 1)[0])
    onUpdate({ elements: next })
  }
  function sendToBack(id: string) {
    const idx = slide.elements.findIndex(e => e.id === id)
    if (idx === 0) return
    onPushHistory()
    const next = [...slide.elements]
    next.unshift(next.splice(idx, 1)[0])
    onUpdate({ elements: next })
  }
  function bringForward(id: string) {
    const idx = slide.elements.findIndex(e => e.id === id)
    if (idx >= slide.elements.length - 1) return
    onPushHistory()
    const next = [...slide.elements]
    const tmp = next[idx]; next[idx] = next[idx + 1]; next[idx + 1] = tmp
    onUpdate({ elements: next })
  }
  function sendBackward(id: string) {
    const idx = slide.elements.findIndex(e => e.id === id)
    if (idx <= 0) return
    onPushHistory()
    const next = [...slide.elements]
    const tmp = next[idx]; next[idx] = next[idx - 1]; next[idx - 1] = tmp
    onUpdate({ elements: next })
  }

  const deleteEl = useCallback((id: string) => {
    onPushHistory()
    onUpdate({ elements: slide.elements.filter(e => e.id !== id) })
    setSelectedId(null)
    setEditingId(null)
  }, [slide.elements, onUpdate, onPushHistory])

  const duplicateEl = useCallback((id: string) => {
    const el = slide.elements.find(e => e.id === id)
    if (!el) return
    onPushHistory()
    const copy = {
      ...JSON.parse(JSON.stringify(el)) as CanvasEl,
      id:  uid(),
      x:   Math.min(el.x + 3, 100 - el.w),
      y:   Math.min(el.y + 3, 100 - el.h),
    }
    onUpdate({ elements: [...slide.elements, copy] })
    setSelectedId(copy.id)
    setEditingId(null)
  }, [slide.elements, onUpdate, onPushHistory])

  // Arrow key nudge (1% normal, 5% with Shift) + Delete/Backspace to remove selected element.
  // Only fires when an element is selected, NOT in text-edit mode, and focus is NOT in an input.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!selectedId) return
      const target = e.target as HTMLElement
      if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return
      if (editingId) return

      if (e.key === 'Delete' || e.key === 'Backspace') {
        e.preventDefault()
        deleteEl(selectedId)   // deleteEl now calls onPushHistory internally
        return
      }
      const step = e.shiftKey ? 5 : 1
      let dx = 0, dy = 0
      if (e.key === 'ArrowLeft')  dx = -step
      if (e.key === 'ArrowRight') dx =  step
      if (e.key === 'ArrowUp')    dy = -step
      if (e.key === 'ArrowDown')  dy =  step
      if (dx !== 0 || dy !== 0) {
        e.preventDefault()
        // Push history only on the first keydown in a burst; debounce repeats.
        if (!nudgeTimerRef.current) onPushHistory()
        clearTimeout(nudgeTimerRef.current!)
        nudgeTimerRef.current = setTimeout(() => { nudgeTimerRef.current = null }, 600)
        const el = slide.elements.find(x => x.id === selectedId)
        if (!el) return
        updateEl(selectedId, {
          x: Math.max(0, Math.min(100 - el.w, el.x + dx)),
          y: Math.max(0, Math.min(100 - el.h, el.y + dy)),
        })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [selectedId, editingId, slide.elements, updateEl, deleteEl])

  function startMove(e: React.PointerEvent, elId: string) {
    e.stopPropagation()
    onPushHistory()
    const el = slide.elements.find(x => x.id === elId)!
    setSelectedId(elId)
    setDrag({ mode: 'move', elId, px0: e.clientX, py0: e.clientY, ex0: el.x, ey0: el.y, ew0: el.w, eh0: el.h })
  }

  function startResize(e: React.PointerEvent, elId: string, handle: ResizeHandle) {
    e.stopPropagation()
    onPushHistory()
    const el = slide.elements.find(x => x.id === elId)!
    setDrag({ mode: 'resize', elId, handle, px0: e.clientX, py0: e.clientY, ex0: el.x, ey0: el.y, ew0: el.w, eh0: el.h })
  }

  function onPtrMove(e: React.PointerEvent) {
    if (!drag || !canvasRef.current) return
    const rect = canvasRef.current.getBoundingClientRect()
    const dx = ((e.clientX - drag.px0) / rect.width)  * 100
    const dy = ((e.clientY - drag.py0) / rect.height) * 100
    const el = slide.elements.find(x => x.id === drag.elId)
    if (!el) return
    const MIN_W = 8, MIN_H = 5

    if (drag.mode === 'move') {
      let nx = drag.ex0 + dx
      let ny = drag.ey0 + dy

      // Snap candidates: canvas edges, canvas centre, other elements' edges/centres
      const others = slide.elements.filter(x => x.id !== drag.elId)
      const xCands = [0, 50, 100, ...others.flatMap(x => [x.x, x.x + x.w / 2, x.x + x.w])]
      const yCands = [0, 50, 100, ...others.flatMap(x => [x.y, x.y + x.h / 2, x.y + x.h])]

      const xSnap = snapAxis(nx, el.w, xCands)
      const ySnap = snapAxis(ny, el.h, yCands)

      const guides: { x?: number; y?: number }[] = []
      if (xSnap) { nx = xSnap.newPos; guides.push({ x: xSnap.guide }) }
      if (ySnap) { ny = ySnap.newPos; guides.push({ y: ySnap.guide }) }
      setSnapGuides(guides)

      updateEl(drag.elId, {
        x: Math.max(0, Math.min(100 - el.w, nx)),
        y: Math.max(0, Math.min(100 - el.h, ny)),
      })
    } else {
      setSnapGuides([])
      // Elegant 8-handle resize: use string-includes to determine which edges to move.
      // 'n' in handle → top edge; 's' → bottom; 'e' → right; 'w' → left.
      // Works for all combinations: 'ne', 'nw', 'se', 'sw', 'n', 's', 'e', 'w'.
      const hnd = drag.handle ?? 'se'
      let rx = drag.ex0, ry = drag.ey0, rw = drag.ew0, rh = drag.eh0
      if (hnd.includes('e')) { rw = Math.max(MIN_W, drag.ew0 + dx) }
      if (hnd.includes('w')) { const nw = Math.max(MIN_W, drag.ew0 - dx); rx = drag.ex0 + drag.ew0 - nw; rw = nw }
      if (hnd.includes('s')) { rh = Math.max(MIN_H, drag.eh0 + dy) }
      if (hnd.includes('n')) { const nh = Math.max(MIN_H, drag.eh0 - dy); ry = drag.ey0 + drag.eh0 - nh; rh = nh }
      updateEl(drag.elId, { x: rx, y: ry, w: rw, h: rh })
    }
  }

  const selectedEl  = slide.elements.find(e => e.id === selectedId) ?? null
  const bgStyle: React.CSSProperties =
    slide.bg.type === 'color'    ? { backgroundColor: slide.bg.value } :
    slide.bg.type === 'gradient' ? { backgroundImage: slide.bg.value } :
    /* image */                    { backgroundImage: `url(${slide.bg.value})`, backgroundSize: 'cover', backgroundPosition: 'center' }

  return (
    <motion.div
      key={slide.id}
      initial={{ opacity: 0, y: 10 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
    >
      {/* ── Toolbar ── */}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <button
          onClick={() => { setShowBg(v => !v); setShowTableCfg(false) }}
          className={cn(
            'flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-all',
            showBg ? 'border-sky-blue bg-sky-blue/10 text-sky-blue' : 'border-midnight-sky-200 text-midnight-sky-600 hover:border-midnight-sky-400',
          )}
        >
          <span
            className="size-3.5 rounded-full border border-midnight-sky-200"
            style={{ background: slide.bg.type === 'gradient' ? 'linear-gradient(135deg,#ff0065,#00b0ff)' : slide.bg.value }}
          />
          Background
        </button>

        <button
          onClick={addText}
          className="flex items-center gap-1.5 rounded-xl border border-midnight-sky-200 px-3 py-1.5 text-xs font-medium text-midnight-sky-600 transition-all hover:border-midnight-sky-400 hover:text-midnight-sky-900"
        >
          <Type className="size-3.5" />
          Add Text
        </button>

        <button
          onClick={() => { setShowTableCfg(v => !v); setShowBg(false) }}
          className={cn(
            'flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition-all',
            showTableCfg ? 'border-sky-blue bg-sky-blue/10 text-sky-blue' : 'border-midnight-sky-200 text-midnight-sky-600 hover:border-midnight-sky-400',
          )}
        >
          <Table2 className="size-3.5" />
          Add Table
        </button>

        <button
          onClick={() => imgFileRef.current?.click()}
          className="flex items-center gap-1.5 rounded-xl border border-midnight-sky-200 px-3 py-1.5 text-xs font-medium text-midnight-sky-600 transition-all hover:border-midnight-sky-400 hover:text-midnight-sky-900"
        >
          <Upload className="size-3.5" />
          Add Image
        </button>
        <input
          ref={imgFileRef}
          type="file"
          accept="image/*,.pdf"
          className="hidden"
          onChange={e => {
            const f = e.target.files?.[0]
            if (!f) return
            fileToImageDataUrl(f).then(addImage).catch(console.error)
            e.target.value = ''
          }}
        />

        {selectedId && (() => {
          const elIdx   = slide.elements.findIndex(e => e.id === selectedId)
          const elTotal = slide.elements.length
          return (
            <>
              {/* Layer ordering buttons */}
              <div className="ml-auto flex items-center overflow-hidden rounded-xl border border-midnight-sky-200 bg-white">
                <button onClick={() => sendToBack(selectedId)}    disabled={elIdx === 0}            title="Send to back"    className="px-1.5 py-1.5 text-midnight-sky-500 transition hover:bg-midnight-sky-100 hover:text-midnight-sky-900 disabled:cursor-not-allowed disabled:opacity-25"><ChevronsDown className="size-3.5" /></button>
                <button onClick={() => sendBackward(selectedId)}  disabled={elIdx === 0}            title="Send backward"   className="px-1.5 py-1.5 text-midnight-sky-500 transition hover:bg-midnight-sky-100 hover:text-midnight-sky-900 disabled:cursor-not-allowed disabled:opacity-25"><ChevronDown  className="size-3.5" /></button>
                <button onClick={() => bringForward(selectedId)}  disabled={elIdx === elTotal - 1} title="Bring forward"   className="px-1.5 py-1.5 text-midnight-sky-500 transition hover:bg-midnight-sky-100 hover:text-midnight-sky-900 disabled:cursor-not-allowed disabled:opacity-25"><ChevronUp    className="size-3.5" /></button>
                <button onClick={() => bringToFront(selectedId)}  disabled={elIdx === elTotal - 1} title="Bring to front"  className="px-1.5 py-1.5 text-midnight-sky-500 transition hover:bg-midnight-sky-100 hover:text-midnight-sky-900 disabled:cursor-not-allowed disabled:opacity-25"><ChevronsUp   className="size-3.5" /></button>
              </div>
              <button
                onClick={() => deleteEl(selectedId)}
                className="flex items-center gap-1.5 rounded-xl border border-red-200 px-3 py-1.5 text-xs font-medium text-red-500 transition-all hover:bg-red-50"
              >
                <Trash2 className="size-3" />
                Delete
              </button>
            </>
          )
        })()}
      </div>

      {/* ── Panels ── */}
      {showBg && (
        <BgPanel
          bg={slide.bg}
          onChange={bg => { onPushHistory(); onUpdate({ bg }); setShowBg(false) }}
        />
      )}
      {showTableCfg && (
        <TableConfigPanel onAdd={addTable} onCancel={() => setShowTableCfg(false)} />
      )}

      {/* ── Text formatting toolbar — shown when a text element is selected (editing or not) ── */}
      {selectedEl?.kind === 'text' && (
        <TextFormatBar
          el={selectedEl as CanvasTextEl}
          onUpdate={p => { onPushHistory(); updateEl(selectedEl.id, p) }}
        />
      )}


      {/* ── Canvas area — sized to always fit the viewport without scrolling ── */}
      <div
        ref={canvasRef}
        className="relative touch-none rounded-xl"
        style={{
          // Never wider than the container, never taller than the usable viewport.
          // 200 px covers: header (56) + toolbar (40) + padding (32) + breathing room.
          // Compact panels add ~65px when open; TextFormatBar adds ~48px.
          width: 'min(100%, calc((100vh - 200px) * 16 / 9))',
          aspectRatio: '16 / 9',
          ...bgStyle,
        }}
        onPointerMove={onPtrMove}
        onPointerUp={() => { setDrag(null); setSnapGuides([]) }}
        onPointerLeave={() => { setDrag(null); setSnapGuides([]) }}
      >
        <div
          className="absolute inset-0 rounded-xl overflow-visible"
          onClick={e => {
            if (e.target === e.currentTarget) {
              setSelectedId(null)
              setEditingId(null)
            }
          }}
        >
          {slide.elements.map(el => (
            <CanvasElView
              key={el.id}
              el={el}
              isSelected={el.id === selectedId}
              isEditing={el.id === editingId}
              onSelect={e => { e.stopPropagation(); setSelectedId(el.id); if (editingId !== el.id) setEditingId(null) }}
              onDoubleClick={() => { setSelectedId(el.id); if (el.kind === 'text') setEditingId(el.id) }}
              onMoveStart={e => startMove(e, el.id)}
              onResizeStart={(e, handle) => startResize(e, el.id, handle)}
              onUpdate={patch => updateEl(el.id, patch)}
              onDelete={() => deleteEl(el.id)}
              onDuplicate={() => duplicateEl(el.id)}
            />
          ))}

          {/* Snap alignment guides — rendered during drag-move only */}
          {snapGuides.map((g, i) => g.x !== undefined ? (
            <div key={`gx${i}`} style={{
              position: 'absolute', left: `${g.x}%`, top: 0, bottom: 0, width: 0,
              borderLeft: '1.5px dashed #ff0065', opacity: 0.85,
              pointerEvents: 'none', zIndex: 50, transform: 'translateX(-0.75px)',
            }} />
          ) : (
            <div key={`gy${i}`} style={{
              position: 'absolute', top: `${g.y!}%`, left: 0, right: 0, height: 0,
              borderTop: '1.5px dashed #ff0065', opacity: 0.85,
              pointerEvents: 'none', zIndex: 50, transform: 'translateY(-0.75px)',
            }} />
          ))}
        </div>
      </div>

    </motion.div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Loading Dots — three bouncing dots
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
   Self-paced test block — sidebar pieces and settings panel
   ───────────────────────────────────────────────────────────────────────── */

const TIME_PRESETS = [5, 10, 15, 20, 30, 45, 60]

/** Small gold chip on a question's editor when it belongs to a test. */
function TestQuestionChip() {
  const ctx = useContext(TestQuestionCtx)
  if (!ctx) return null
  if (ctx.survey) {
    return (
      <div className="mb-3 ml-2 inline-flex items-center gap-1.5 rounded-full bg-hot-pink/10 px-3 py-1.5 text-xs font-semibold text-hot-pink">
        <ClipboardList className="size-3.5" />
        Survey · question {ctx.index + 1} of {ctx.count}
      </div>
    )
  }
  return (
    <div className="mb-3 ml-2 inline-flex items-center gap-1.5 rounded-full bg-golden-sun/15 px-3 py-1.5 text-xs font-semibold text-[#a07800]">
      <ClipboardCheck className="size-3.5" />
      Self-paced test · question {ctx.index + 1} of {ctx.count}
    </div>
  )
}

/** The gold card at the top of a block — drag it to move the whole test. */
function TestHeaderCard({
  header, number, questionCount, isSelected, onSelect, onToggle, onDelete, onDuplicate,
}: {
  header: TestHeaderSlide
  number: number
  questionCount: number
  isSelected: boolean
  onSelect: () => void
  onToggle: () => void
  onDelete: () => void
  onDuplicate: () => void
}) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: header.id })
  const survey = blockKind(header) === 'survey'
  return (
    <div
      ref={setNodeRef}
      style={{ transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined, transition, opacity: isDragging ? 0.4 : 1 }}
      {...attributes}
      className="group relative"
    >
      <div
        role="button"
        tabIndex={0}
        onClick={onSelect}
        onKeyDown={e => { if (e.key === 'Enter') onSelect() }}
        {...listeners}
        className={cn(
          'flex w-full cursor-grab items-start gap-1.5 rounded-lg px-2 py-2 text-left transition active:cursor-grabbing',
          survey ? 'bg-hot-pink text-white' : 'bg-golden-sun text-[#1a1640]',
          isSelected ? (survey ? 'ring-2 ring-white ring-offset-1 ring-offset-[#14142b]' : 'ring-2 ring-hot-pink ring-offset-1 ring-offset-[#14142b]') : 'hover:brightness-105',
        )}
      >
        <button
          onPointerDown={e => e.stopPropagation()}
          onClick={e => { e.stopPropagation(); onToggle() }}
          title={header.collapsed ? `Show the ${survey ? 'survey' : 'test'} questions` : `Fold the ${survey ? 'survey' : 'test'} into one card`}
          className="mt-px shrink-0 rounded p-0.5 transition hover:bg-black/10"
        >
          {header.collapsed ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
        </button>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1 text-[10px] font-bold leading-tight">
            <span className={survey ? 'text-white/60' : 'text-[#1a1640]/55'}>{number}</span>
            {survey ? <ClipboardList className="size-3 shrink-0" /> : <ClipboardCheck className="size-3 shrink-0" />}
            <span className="truncate">{survey ? (header.title?.trim() || 'Survey') : 'Self-paced test block'}</span>
          </p>
          <p className="mt-0.5 text-[9px] font-medium leading-tight">
            {questionCount} question{questionCount !== 1 ? 's' : ''} · {survey ? (header.askNames ? 'names recorded' : 'anonymous') : `${header.timeLimit} min`}
          </p>
          {header.collapsed && !survey && (
            <p className="mt-0.5 text-[9px] leading-tight text-[#1a1640]/70">Then {AFTER_ORDER_LABEL[header.afterOrder ?? 'lb-review'].toLowerCase()}</p>
          )}
        </div>
      </div>
      <button
        onClick={e => { e.stopPropagation(); onDuplicate() }}
        title={survey ? 'Duplicate the whole survey' : 'Duplicate the whole test'}
        className={cn('absolute bottom-1 right-6 rounded-md p-0.5 opacity-0 transition group-hover:opacity-100', survey ? 'text-white/50 hover:!text-white' : 'text-[#1a1640]/40 hover:!text-[#1a1640]')}
      >
        <Copy className="size-3" />
      </button>
      <button
        onClick={e => { e.stopPropagation(); onDelete() }}
        title={survey ? 'Remove the survey block (its questions stay as live questions)' : 'Remove the test block (its questions stay as live questions)'}
        className={cn('absolute bottom-1 right-1 rounded-md p-0.5 opacity-0 transition group-hover:opacity-100', survey ? 'text-white/50 hover:!text-white' : 'text-[#1a1640]/40 hover:!text-red-700')}
      >
        <Trash2 className="size-3" />
      </button>
    </div>
  )
}

/** Bottom of a block: add/import buttons and the after-test stages. */
function TestEndRows({ order, isSelected, onSelect, onAddQuestion, onImportCsv, survey = false }: {
  order: TestAfterOrder
  isSelected: boolean
  onSelect: () => void
  onAddQuestion: () => void
  onImportCsv: () => void
  survey?: boolean
}) {
  if (survey) {
    return (
      <div className="flex flex-col gap-1 pt-0.5">
        <div className="flex gap-1">
          <button
            onClick={onAddQuestion}
            className="flex flex-1 items-center justify-center gap-1 rounded-md border border-dashed border-hot-pink/60 py-1 text-[9px] font-medium text-[#ff7aae] transition hover:bg-hot-pink/15"
          >
            <Plus className="size-2.5" /> Add question
          </button>
          <button
            onClick={onImportCsv}
            className="flex flex-1 items-center justify-center gap-1 rounded-md bg-hot-pink py-1 text-[9px] font-semibold text-white transition hover:brightness-105"
          >
            <Upload className="size-2.5" /> Import CSV
          </button>
        </div>
        <button
          onClick={onSelect}
          title="Survey settings"
          className={cn('flex items-center gap-1.5 rounded-md border border-dashed px-2 py-1 text-left text-[9px] text-[#ff7aae] transition hover:bg-hot-pink/15', isSelected ? 'border-white/70' : 'border-hot-pink/40')}
        >
          <ClipboardList className="size-3" /> End of survey · results in Results
        </button>
      </div>
    )
  }
  const stages: { key: string; icon: ReactNode; label: string }[] =
    order === 'review-lb' ? [{ key: 'r', icon: <ListChecks className="size-3" />, label: 'Answer review' }, { key: 'l', icon: <Trophy className="size-3" />, label: 'Leaderboard' }]
    : order === 'lb-only'  ? [{ key: 'l', icon: <Trophy className="size-3" />, label: 'Leaderboard' }]
    : [{ key: 'l', icon: <Trophy className="size-3" />, label: 'Leaderboard' }, { key: 'r', icon: <ListChecks className="size-3" />, label: 'Answer review' }]
  return (
    <div className="flex flex-col gap-1 pt-0.5">
      <div className="flex gap-1">
        <button
          onClick={onAddQuestion}
          className="flex flex-1 items-center justify-center gap-1 rounded-md border border-dashed border-golden-sun/50 py-1 text-[9px] font-medium text-golden-sun transition hover:bg-golden-sun/10"
        >
          <Plus className="size-2.5" /> Add question
        </button>
        <button
          onClick={onImportCsv}
          className="flex flex-1 items-center justify-center gap-1 rounded-md bg-golden-sun py-1 text-[9px] font-semibold text-[#1a1640] transition hover:brightness-105"
        >
          <Upload className="size-2.5" /> Import CSV
        </button>
      </div>
      {stages.map((st, i) => (
        <button
          key={st.key}
          onClick={onSelect}
          title="After the test — change the order in the test settings"
          className={cn(
            'flex items-center gap-1.5 rounded-md border border-dashed px-2 py-1 text-left text-[9px] text-golden-sun/85 transition hover:bg-golden-sun/10',
            isSelected ? 'border-hot-pink/70' : 'border-golden-sun/40',
          )}
        >
          {st.icon}
          {st.label}
          {i < stages.length - 1 && <span className="ml-auto text-golden-sun/50">then</span>}
        </button>
      ))}
    </div>
  )
}

/** The test's settings page — opens when the gold header (or end) is clicked. */
function TestBlockEditor({
  header, slides, focusAfter, onUpdate, onSelect, onAddQuestion, onImportCsv, onMoveIn, onDelete,
}: {
  header: TestHeaderSlide | undefined
  slides: Slide[]
  focusAfter: boolean
  onUpdate: (patch: Partial<TestHeaderSlide>) => void
  onSelect: (id: string) => void
  onAddQuestion: (headerId: string, type?: QType) => void
  onImportCsv: (headerId: string) => void
  onMoveIn: (headerId: string, ids: string[]) => void
  onDelete: (id: string) => void
}) {
  const [picking, setPicking] = useState(false)
  const [picked, setPicked] = useState<string[]>([])
  const [adding, setAdding] = useState(false)
  const afterRef = useRef<HTMLDivElement>(null)
  useEffect(() => { if (focusAfter) afterRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }) }, [focusAfter])
  if (!header) return null

  const range = testRanges(slides).find(r => r.headerId === header.id)
  const questions = (range ? slides.slice(range.start + 1, range.end) : []) as QuestionSlide[]
  const inAnyTest = testMembership(slides)
  const outsideQs = slides.filter(x => isTestable(x) && !inAnyTest.has(x.id)) as QuestionSlide[]
  const hasMcq = questions.some(q => q.type === 'mcq')
  const hasMarked = questions.some(q => q.type !== 'mcq' && (q.marks ?? 0) > 0)
  const problems = testProblems(slides).filter(pb => pb.slideId === header.id || questions.some(q => q.id === pb.slideId))
  const customTime = !TIME_PRESETS.includes(header.timeLimit)

  const card = 'rounded-2xl bg-white p-5 shadow-[0_2px_16px_-2px_rgba(0,0,121,0.09)]'
  const choice = (on: boolean) => cn(
    'rounded-xl border px-3 py-2 text-sm transition-all',
    on ? 'border-golden-sun bg-golden-sun/10 font-medium text-[#a07800]' : 'border-midnight-sky-200 text-midnight-sky-500 hover:border-midnight-sky-400 hover:text-midnight-sky-700',
  )

  return (
    <div className="max-w-3xl px-5 py-4 xl:max-w-[1600px]">
      <motion.div key={header.id} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }} className={BLOCK_GRID}>
        <div className="flex min-w-0 flex-col gap-4">

        {/* Title */}
        <div className="overflow-hidden rounded-2xl bg-white shadow-[0_2px_16px_-2px_rgba(0,0,121,0.09)]">
          <div className="h-[3px] w-full bg-golden-sun" />
          <div className="p-5">
            <div className="mb-2 inline-flex items-center gap-1.5 rounded-full bg-golden-sun/15 px-3 py-1.5 text-xs font-bold text-[#a07800]">
              <ClipboardCheck className="size-3.5" />
              Self-paced test block
            </div>
            <BlockAbout
              color="text-[#a07800]"
              first="Everyone answers these questions on their own phone, at their own pace, within one time limit."
              rest={<>
                <p>
                  Multiple choice is marked automatically: answers are revealed when the test ends, and the most correct answers wins — if two people tie, the faster finish ranks higher.
                  Open-ended, word cloud, rating and ranking answers are collected for you to mark afterwards, by hand or with AI.
                </p>
                <p className="mt-2 text-xs text-midnight-sky-500">It scores itself: no need to turn on Live quiz.</p>
              </>}
            />
          </div>
        </div>

        {/* Problems that would stop the show */}
        {problems.length > 0 && (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 px-5 py-3">
            {problems.map((pb, i) => (
              <button key={i} onClick={() => pb.slideId !== header.id && onSelect(pb.slideId)} className="block text-left text-sm text-amber-800 hover:underline">
                {pb.message}
              </button>
            ))}
          </div>
        )}

        {/* Questions */}
        <div className={card}>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold text-midnight-sky-800">Questions ({questions.length})</p>
            <div className="flex-1" />
            <button onClick={() => setAdding(v => !v)} className={cn('flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition', adding ? 'border-midnight-sky-400 text-midnight-sky-800' : 'border-midnight-sky-200 text-midnight-sky-700 hover:border-midnight-sky-400')}>
              <Plus className="size-3.5" /> Add question
            </button>
            <button onClick={() => onImportCsv(header.id)} className="flex items-center gap-1.5 rounded-xl bg-golden-sun px-3 py-1.5 text-xs font-semibold text-[#1a1640] transition hover:brightness-105">
              <Upload className="size-3.5" /> Import CSV
            </button>
            {outsideQs.length > 0 && (
              <button onClick={() => { setPicking(v => !v); setPicked([]) }} className="flex items-center gap-1.5 rounded-xl border border-midnight-sky-200 px-3 py-1.5 text-xs font-medium text-midnight-sky-700 transition hover:border-midnight-sky-400">
                <ListChecks className="size-3.5" /> Add existing questions
              </button>
            )}
          </div>

          {adding && (
            <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-xl border border-midnight-sky-150 bg-midnight-sky-50 p-2.5">
              <span className="mr-1 text-xs font-medium text-midnight-sky-600">Add a:</span>
              {QTYPES.map(t => (
                <button key={t.type} onClick={() => { onAddQuestion(header.id, t.type); setAdding(false) }} className="flex items-center gap-1.5 rounded-lg bg-white px-2.5 py-1.5 text-xs font-medium text-midnight-sky-700 shadow-sm transition hover:text-midnight-sky-900">
                  {t.icon}{t.label}
                </button>
              ))}
            </div>
          )}

          {picking && (
            <div className="mb-3 rounded-xl border border-midnight-sky-150 bg-midnight-sky-50 p-3">
              <p className="mb-2 text-xs font-medium text-midnight-sky-700">Tick the questions to move into this test</p>
              <div className="flex max-h-56 flex-col gap-1 overflow-y-auto">
                {outsideQs.map(q => (
                  <label key={q.id} className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-xs text-midnight-sky-700 hover:bg-white">
                    <input
                      type="checkbox"
                      checked={picked.includes(q.id)}
                      onChange={e => setPicked(prev => e.target.checked ? [...prev, q.id] : prev.filter(x => x !== q.id))}
                      className="mt-0.5"
                    />
                    <span className="line-clamp-2">{q.question || 'Untitled question'}</span>
                    <span className="ml-auto shrink-0 text-[10px] text-midnight-sky-400">{QTYPES.find(t => t.type === q.type)?.label}</span>
                  </label>
                ))}
              </div>
              <div className="mt-2 flex justify-end gap-2">
                <button onClick={() => setPicking(false)} className="rounded-lg px-3 py-1.5 text-xs text-midnight-sky-500 hover:bg-white">Cancel</button>
                <button
                  onClick={() => { onMoveIn(header.id, picked); setPicking(false); setPicked([]) }}
                  disabled={picked.length === 0}
                  className="rounded-lg bg-sky-blue px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40"
                >
                  Move {picked.length || ''} into the test
                </button>
              </div>
            </div>
          )}

          {questions.length === 0 ? (
            <p className="rounded-xl bg-midnight-sky-50 px-4 py-6 text-center text-sm text-midnight-sky-500">
              No questions yet — add them one by one (any question type), or import a CSV of questions.
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              {questions.map((q, i) => {
                const marked = q.correctAnswers ?? []
                return (
                  <button key={q.id} onClick={() => onSelect(q.id)} className="flex items-start gap-3 rounded-lg px-2 py-1.5 text-left transition hover:bg-midnight-sky-50">
                    <span className="w-7 shrink-0 pt-px text-xs font-semibold text-[#a07800]">Q{i + 1}</span>
                    <span className="min-w-0 flex-1 truncate text-sm text-midnight-sky-800">{q.question || <span className="italic text-midnight-sky-400">Untitled question</span>}</span>
                    {q.type !== 'mcq'
                      ? <span className={cn('shrink-0 text-xs', (q.marks ?? 0) > 0 ? 'text-midnight-sky-500' : 'text-midnight-sky-400')}>
                          {QTYPES.find(t => t.type === q.type)?.label} · {(q.marks ?? 0) > 0 ? `${q.marks} mark${q.marks !== 1 ? 's' : ''}` : 'not marked'}
                        </span>
                      : marked.length > 0
                        ? <span className="shrink-0 text-xs font-medium text-fresh-green">{[...marked].sort((a, b) => a - b).map(k => optionLabel(k, q.options.length)).join(' ')}</span>
                        : <span className="shrink-0 text-xs text-amber-600">No correct answer</span>}
                  </button>
                )
              })}
            </div>
          )}
        </div>
        </div>

        <div className="flex min-w-0 flex-col gap-4">
        {/* Settings */}
        <div className={card}>
          <p className="mb-3 text-sm font-semibold text-midnight-sky-800">Settings</p>

          <label className="mb-2 flex items-center gap-1.5 text-sm font-medium text-midnight-sky-700">
            <Clock className="size-3.5" /> Time limit for the whole test
          </label>
          <div className="flex flex-wrap items-center gap-2">
            {TIME_PRESETS.map(m => (
              <button key={m} onClick={() => onUpdate({ timeLimit: m })} className={choice(header.timeLimit === m)}>{m} min</button>
            ))}
            <span className={cn('flex items-center gap-1.5 rounded-xl border px-2 py-1', customTime ? 'border-golden-sun bg-golden-sun/10' : 'border-midnight-sky-200')}>
              <input
                type="number" min={1} max={180}
                value={header.timeLimit}
                onChange={e => { const v = Math.round(Number(e.target.value)); if (v >= 1 && v <= 180) onUpdate({ timeLimit: v }) }}
                className="w-14 bg-transparent text-center text-sm text-midnight-sky-800 outline-none"
              />
              <span className="text-xs text-midnight-sky-500">min</span>
            </span>
          </div>

          <p className="mb-2 mt-5 text-sm font-medium text-midnight-sky-700">Scores on phones</p>
          <div className="flex flex-wrap gap-2">
            {([['submit', 'Right after submitting'], ['end', 'When the test ends']] as [TestScoreTiming, string][]).map(([v, l]) => (
              <button key={v} onClick={() => onUpdate({ scoreTiming: v })} className={choice((header.scoreTiming ?? 'end') === v)}>{l}</button>
            ))}
          </div>
          <p className="mt-1.5 text-xs text-midnight-sky-500">Which answers were right is only shown once the test ends for everyone.{hasMcq && questions.length > questions.filter(q => q.type === 'mcq').length ? ' The score covers multiple choice only.' : ''}</p>

          <div ref={afterRef}>
            <p className="mb-2 mt-5 text-sm font-medium text-midnight-sky-700">After the test</p>
            <div className="flex flex-wrap gap-2">
              {(Object.keys(AFTER_ORDER_LABEL) as TestAfterOrder[]).map(v => (
                <button key={v} onClick={() => onUpdate({ afterOrder: v })} className={choice((header.afterOrder ?? 'lb-review') === v)}>{AFTER_ORDER_LABEL[v]}</button>
              ))}
            </div>
            {!hasMcq && questions.length > 0 && <p className="mt-1.5 text-xs text-midnight-sky-500">No multiple-choice questions, so there’s nothing to rank — the leaderboard is skipped.</p>}
          </div>

          <p className="mb-2 mt-5 text-sm font-medium text-midnight-sky-700">
            Theme <span className="font-light text-midnight-sky-500">how the test looks on the big screen</span>
          </p>
          <div className="flex flex-wrap gap-3">
            {SOLID_TEST_THEMES.map(t => {
              const on = (header.theme ?? 'navy') === t.id
              return (
                <button key={t.id} onClick={() => onUpdate({ theme: t.id })} className={cn('flex flex-col items-center gap-1 transition-all', on ? 'opacity-100' : 'opacity-60 hover:opacity-90')}>
                  <span
                    className={cn('size-6 rounded-full ring-offset-1', on ? 'ring-2 ring-midnight-sky-700' : '')}
                    style={{ backgroundColor: t.bg, border: t.id === 'white' ? '1px solid rgba(0,0,0,0.12)' : undefined }}
                  />
                  <span className="text-[9px] font-medium text-midnight-sky-700">{t.label}</span>
                </button>
              )
            })}
          </div>
          <GradientSwatches value={header.theme ?? 'navy'} onPick={id => onUpdate({ theme: id })} />

          <p className="mb-2 mt-5 text-sm font-medium text-midnight-sky-700">
            Extra rule <span className="font-light text-midnight-sky-500">optional — shown with the rules before the test</span>
          </p>
          <input
            value={header.rules ?? ''}
            onChange={e => onUpdate({ rules: e.target.value || undefined })}
            maxLength={140}
            placeholder="No searching online — trust your gut"
            className="w-full rounded-xl border border-midnight-sky-200 bg-white px-3.5 py-2.5 text-sm text-midnight-sky-800 placeholder:text-midnight-sky-400 focus:border-golden-sun focus:outline-none focus:ring-2 focus:ring-golden-sun/20"
          />
        </div>

        {/* Rules preview, in the chosen theme */}
        <div className={card}>
          <p className="mb-2 text-sm font-semibold text-midnight-sky-800">What everyone sees on the big screen before the test</p>
          {(() => {
            const th = testTheme(header.theme)
            return (
              <div className="rounded-xl px-6 py-5 text-center transition-colors duration-300" style={{ background: th.fill ?? th.bg, color: th.fg, border: th.id === 'white' ? '1px solid rgba(0,0,121,0.1)' : undefined }}>
                <p className="flex items-center justify-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.2em]" style={{ color: th.accent }}>
                  <ClipboardCheck className="size-3" /> Self-paced test
                </p>
                <p className="mt-1.5 text-xl font-extrabold tracking-tight">{questions.length} question{questions.length !== 1 ? 's' : ''} · {header.timeLimit} minutes</p>
                <ul className="mx-auto mt-3 inline-flex flex-col gap-1 text-left text-sm" style={{ opacity: 0.85 }}>
                  {['Answer on your phone, at your own pace', 'Go back and change answers until you submit',
                    ...(hasMcq ? ['Most correct answers wins', 'Tie? The faster finish ranks higher'] : []),
                    ...(hasMarked ? ['Written answers are marked by the host afterwards'] : []),
                    ...(header.rules ? [header.rules] : [])].map(r => (
                    <li key={r} className="flex items-center gap-2"><Check className="size-3.5 shrink-0" style={{ color: th.goodText }} /> {r}</li>
                  ))}
                </ul>
                <div className="mt-4">
                  <span className="inline-flex items-center gap-1.5 rounded-xl px-4 py-1.5 text-xs font-extrabold" style={{ backgroundColor: th.start, color: th.startInk }}>Start test</span>
                </div>
              </div>
            )
          })()}
        </div>

        <button onClick={() => onDelete(header.id)} className="self-start rounded-xl px-3 py-2 text-xs font-medium text-red-500 transition hover:bg-red-50">
          Remove test block…
        </button>
        </div>
      </motion.div>
    </div>
  )
}

/* ── Removing a test / survey block ────────────────────────────────────── */

function RemoveBlockDialog({ survey, count, onKeep, onDeleteAll, onClose }: {
  survey: boolean
  count: number
  onKeep: () => void
  onDeleteAll: () => void
  onClose: () => void
}) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  const qs = `${count} question${count !== 1 ? 's' : ''}`
  return (
    <motion.div
      initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-midnight-sky-900/50 px-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 12 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.95, y: 12 }}
        transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
        onClick={e => e.stopPropagation()}
        role="dialog" aria-modal="true" aria-labelledby="remove-block-title"
        className="w-full max-w-md rounded-2xl border border-midnight-sky-100 bg-white p-6 shadow-2xl"
      >
        <h3 id="remove-block-title" className="text-lg font-semibold text-midnight-sky-900">Remove this {survey ? 'survey' : 'self-paced test'}?</h3>
        <p className="mt-1 text-sm text-midnight-sky-500">It has {qs}.</p>
        <button
          autoFocus
          onClick={onKeep}
          className="mt-5 flex w-full items-start gap-3 rounded-xl border border-midnight-sky-200 px-4 py-3 text-left transition hover:border-midnight-sky-400 hover:bg-midnight-sky-50"
        >
          <Undo2 className="mt-0.5 size-4 shrink-0 text-midnight-sky-600" />
          <span>
            <span className="block text-sm font-semibold text-midnight-sky-900">Keep the {qs}</span>
            <span className="mt-0.5 block text-xs leading-relaxed text-midnight-sky-500">
              Only the block goes. {count === 1 ? 'It stays' : 'They stay'} in the deck as live questions, shown one at a time{survey ? ' (survey settings like “Must answer” no longer apply)' : ''}.
            </span>
          </span>
        </button>
        <button
          onClick={onDeleteAll}
          className="mt-2.5 flex w-full items-start gap-3 rounded-xl border border-red-200 px-4 py-3 text-left transition hover:border-red-400 hover:bg-red-50"
        >
          <Trash2 className="mt-0.5 size-4 shrink-0 text-red-500" />
          <span>
            <span className="block text-sm font-semibold text-red-600">Delete the block and its {qs}</span>
            <span className="mt-0.5 block text-xs leading-relaxed text-midnight-sky-500">Everything in it goes. Undo (↶ at the top) brings it back.</span>
          </span>
        </button>
        <div className="mt-5 flex justify-end">
          <button onClick={onClose} className="rounded-xl border border-midnight-sky-200 px-4 py-2 text-sm font-medium text-midnight-sky-700 transition hover:bg-midnight-sky-50">
            Cancel
          </button>
        </div>
      </motion.div>
    </motion.div>
  )
}

/* ── Survey: its settings page ──────────────────────────────────────────── */

/** ms → the value a datetime-local box wants ("2026-10-20T17:00"), in local time. */
const toLocalInput = (ms?: number) => {
  if (!ms) return ''
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** The survey's settings page — opens when its pink header (or end) is clicked. */
function SurveyBlockEditor({
  header, slides, onUpdate, onSelect, onAddQuestion, onImportCsv, onMoveIn, onDelete,
}: {
  header: TestHeaderSlide | undefined
  slides: Slide[]
  focusAfter: boolean
  onUpdate: (patch: Partial<TestHeaderSlide>) => void
  onSelect: (id: string) => void
  onAddQuestion: (headerId: string, type?: QType) => void
  onImportCsv: (headerId: string) => void
  onMoveIn: (headerId: string, ids: string[]) => void
  onDelete: (id: string) => void
}) {
  const [picking, setPicking] = useState(false)
  const [picked, setPicked] = useState<string[]>([])
  const [adding, setAdding] = useState(false)
  const [dateOpen, setDateOpen] = useState(!!header?.closeAt)
  if (!header) return null

  const range = testRanges(slides).find(r => r.headerId === header.id)
  const questions = (range ? slides.slice(range.start + 1, range.end) : []) as QuestionSlide[]
  const inAnyBlock = testMembership(slides)
  const outsideQs = slides.filter(x => isTestable(x) && !inAnyBlock.has(x.id)) as QuestionSlide[]
  const problems = testProblems(slides).filter(pb => pb.slideId === header.id || questions.some(q => q.id === pb.slideId))
  const optional = questions.filter(q => q.required === false).length

  const card = 'rounded-2xl bg-white p-5 shadow-[0_2px_16px_-2px_rgba(0,0,121,0.09)]'
  const choice = (on: boolean) => cn(
    'rounded-xl border px-3 py-2 text-sm transition-all',
    on ? 'border-hot-pink bg-hot-pink/10 font-medium text-hot-pink' : 'border-midnight-sky-200 text-midnight-sky-500 hover:border-midnight-sky-400 hover:text-midnight-sky-700',
  )
  const typeLabel = (q: QuestionSlide) => q.type === 'mcq' && q.pickMany ? 'Checkboxes' : QTYPES.find(t => t.type === q.type)?.label

  return (
    <div className="max-w-3xl px-5 py-4 xl:max-w-[1600px]">
      <motion.div key={header.id} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }} className={BLOCK_GRID}>
        <div className="flex min-w-0 flex-col gap-4">

        {/* What it is + its title */}
        <div className="overflow-hidden rounded-2xl bg-white shadow-[0_2px_16px_-2px_rgba(0,0,121,0.09)]">
          <div className="h-[3px] w-full bg-hot-pink" />
          <div className="p-5">
            <div className="mb-2 inline-flex items-center gap-1.5 rounded-full bg-hot-pink/10 px-3 py-1.5 text-xs font-bold text-hot-pink">
              <ClipboardList className="size-3.5" />
              Survey
            </div>
            <BlockAbout
              color="text-hot-pink"
              first="Everyone gets all the questions on their phone at once, like a Google Form."
              rest={<p>Nothing is marked or timed. It opens when your show reaches it and stays open — people can also answer after the show at the survey link — until you close it.</p>}
            />
            <label className="mb-1.5 mt-4 block text-xs font-semibold text-midnight-sky-700">
              Survey title <span className="font-normal text-midnight-sky-500">shown at the top of the form</span>
            </label>
            <input
              value={header.title ?? ''}
              onChange={e => onUpdate({ title: e.target.value })}
              maxLength={120}
              placeholder="Workshop feedback"
              className="w-full rounded-xl border border-midnight-sky-200 bg-white px-3.5 py-2.5 text-base text-midnight-sky-900 placeholder:text-midnight-sky-400 focus:border-hot-pink focus:outline-none focus:ring-2 focus:ring-hot-pink/15"
            />
          </div>
        </div>

        {problems.length > 0 && (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 px-5 py-3">
            {problems.map((pb, i) => (
              <button key={i} onClick={() => pb.slideId !== header.id && onSelect(pb.slideId)} className="block text-left text-sm text-amber-800 hover:underline">
                {pb.message}
              </button>
            ))}
          </div>
        )}

        {/* Questions */}
        <div className={card}>
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold text-midnight-sky-800">Questions ({questions.length})</p>
            <div className="flex-1" />
            <button onClick={() => setAdding(v => !v)} className={cn('flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-medium transition', adding ? 'border-midnight-sky-400 text-midnight-sky-800' : 'border-midnight-sky-200 text-midnight-sky-700 hover:border-midnight-sky-400')}>
              <Plus className="size-3.5" /> Add question
            </button>
            <button onClick={() => onImportCsv(header.id)} className="flex items-center gap-1.5 rounded-xl bg-hot-pink px-3 py-1.5 text-xs font-semibold text-white transition hover:brightness-105">
              <Upload className="size-3.5" /> Import CSV
            </button>
            {outsideQs.length > 0 && (
              <button onClick={() => { setPicking(v => !v); setPicked([]) }} className="flex items-center gap-1.5 rounded-xl border border-midnight-sky-200 px-3 py-1.5 text-xs font-medium text-midnight-sky-700 transition hover:border-midnight-sky-400">
                <ListChecks className="size-3.5" /> Add existing questions
              </button>
            )}
          </div>

          {adding && (
            <div className="mb-3 flex flex-wrap items-center gap-1.5 rounded-xl border border-midnight-sky-150 bg-midnight-sky-50 p-2.5">
              <span className="mr-1 text-xs font-medium text-midnight-sky-600">Add a:</span>
              {QTYPES.map(t => (
                <button key={t.type} onClick={() => { onAddQuestion(header.id, t.type); setAdding(false) }} className="flex items-center gap-1.5 rounded-lg bg-white px-2.5 py-1.5 text-xs font-medium text-midnight-sky-700 shadow-sm transition hover:text-midnight-sky-900">
                  {t.icon}{t.label}
                </button>
              ))}
            </div>
          )}

          {picking && (
            <div className="mb-3 rounded-xl border border-midnight-sky-150 bg-midnight-sky-50 p-3">
              <p className="mb-2 text-xs font-medium text-midnight-sky-700">Tick the questions to move into this survey</p>
              <div className="flex max-h-56 flex-col gap-1 overflow-y-auto">
                {outsideQs.map(q => (
                  <label key={q.id} className="flex cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-xs text-midnight-sky-700 hover:bg-white">
                    <input
                      type="checkbox"
                      checked={picked.includes(q.id)}
                      onChange={e => setPicked(prev => e.target.checked ? [...prev, q.id] : prev.filter(x => x !== q.id))}
                      className="mt-0.5"
                    />
                    <span className="line-clamp-2">{q.question || 'Untitled question'}</span>
                    <span className="ml-auto shrink-0 text-[10px] text-midnight-sky-400">{typeLabel(q)}</span>
                  </label>
                ))}
              </div>
              <div className="mt-2 flex justify-end gap-2">
                <button onClick={() => setPicking(false)} className="rounded-lg px-3 py-1.5 text-xs text-midnight-sky-500 hover:bg-white">Cancel</button>
                <button
                  onClick={() => { onMoveIn(header.id, picked); setPicking(false); setPicked([]) }}
                  disabled={picked.length === 0}
                  className="rounded-lg bg-hot-pink px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40"
                >
                  Move {picked.length || ''} into the survey
                </button>
              </div>
            </div>
          )}

          {questions.length === 0 ? (
            <p className="rounded-xl bg-midnight-sky-50 px-4 py-6 text-center text-sm text-midnight-sky-500">
              No questions yet — add them one by one (any question type), or import a CSV of questions.
            </p>
          ) : (
            <div className="flex flex-col gap-1">
              {questions.map((q, i) => (
                <button key={q.id} onClick={() => onSelect(q.id)} className="flex items-start gap-3 rounded-lg px-2 py-1.5 text-left transition hover:bg-midnight-sky-50">
                  <span className="w-7 shrink-0 pt-px text-xs font-semibold text-hot-pink">Q{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate text-sm text-midnight-sky-800">{q.question || <span className="italic text-midnight-sky-400">Untitled question</span>}</span>
                  <span className="shrink-0 text-xs text-midnight-sky-500">
                    {typeLabel(q)} · {q.required === false ? 'optional' : <span className="text-hot-pink">must answer</span>}
                  </span>
                </button>
              ))}
              <p className="mt-2 px-2 text-xs text-midnight-sky-500">
                {questions.length - optional} must be answered{optional ? `, ${optional} optional` : ''} — change it on each question.
              </p>
            </div>
          )}
        </div>
        </div>

        <div className="flex min-w-0 flex-col gap-4">
        {/* Settings */}
        <div className={card}>
          <p className="mb-3 text-sm font-semibold text-midnight-sky-800">Settings</p>

          <p className="mb-2 text-sm font-medium text-midnight-sky-700">Who’s answering</p>
          <div className="flex flex-wrap gap-2">
            <button onClick={() => onUpdate({ askNames: undefined })} className={choice(!header.askNames)}>Anonymous</button>
            <button onClick={() => onUpdate({ askNames: true })} className={choice(!!header.askNames)}>Ask for names</button>
          </div>
          <p className="mt-1.5 text-xs text-midnight-sky-500">
            {header.askNames
              ? 'Each person types their name at the top of the form; it’s recorded with their answers.'
              : 'No names are recorded — not even the name people joined the session with. Each phone or computer can answer once.'}
          </p>

          <p className="mb-2 mt-5 text-sm font-medium text-midnight-sky-700">Open for answers</p>
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={() => { setDateOpen(false); onUpdate({ closeAt: undefined }) }} className={choice(!dateOpen)}>Until I close it</button>
            <button onClick={() => setDateOpen(true)} className={choice(dateOpen)}>Until a date…</button>
            {dateOpen && (
              <input
                type="datetime-local"
                value={toLocalInput(header.closeAt)}
                onChange={e => { const ms = e.target.value ? new Date(e.target.value).getTime() : NaN; onUpdate({ closeAt: Number.isFinite(ms) ? ms : undefined }) }}
                className="rounded-xl border border-midnight-sky-200 bg-white px-3 py-1.5 text-sm text-midnight-sky-800 focus:border-hot-pink focus:outline-none"
              />
            )}
          </div>
          <p className="mt-1.5 text-xs text-midnight-sky-500">
            {dateOpen && header.closeAt
              ? `Stops taking answers on ${new Date(header.closeAt).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}. You can still close or reopen it any time.`
              : 'It opens when your show reaches it. Close it from the big screen or the Results page whenever you’re done.'}
          </p>

          <p className="mb-2 mt-5 text-sm font-medium text-midnight-sky-700">
            Theme <span className="font-light text-midnight-sky-500">how the survey looks on the big screen</span>
          </p>
          <div className="flex flex-wrap gap-3">
            {SOLID_TEST_THEMES.map(t => {
              const on = (header.theme ?? 'navy') === t.id
              return (
                <button key={t.id} onClick={() => onUpdate({ theme: t.id })} className={cn('flex flex-col items-center gap-1 transition-all', on ? 'opacity-100' : 'opacity-60 hover:opacity-90')}>
                  <span
                    className={cn('size-6 rounded-full ring-offset-1', on ? 'ring-2 ring-midnight-sky-700' : '')}
                    style={{ backgroundColor: t.bg, border: t.id === 'white' ? '1px solid rgba(0,0,0,0.12)' : undefined }}
                  />
                  <span className="text-[9px] font-medium text-midnight-sky-700">{t.label}</span>
                </button>
              )
            })}
          </div>
          <GradientSwatches value={header.theme ?? 'navy'} onPick={id => onUpdate({ theme: id })} />
        </div>

        {/* Big-screen preview, in the chosen theme */}
        <div className={card}>
          <p className="mb-2 text-sm font-semibold text-midnight-sky-800">What everyone sees on the big screen</p>
          {(() => {
            const th = testTheme(header.theme)
            return (
              <div className="flex items-center gap-6 rounded-xl px-6 py-5 transition-colors duration-300" style={{ background: th.fill ?? th.bg, color: th.fg, border: th.id === 'white' ? '1px solid rgba(0,0,121,0.1)' : undefined }}>
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.2em]" style={{ color: th.accent }}>
                    <ClipboardList className="size-3" /> Survey
                  </p>
                  <p className="mt-1.5 truncate text-xl font-extrabold tracking-tight">{header.title?.trim() || 'Survey'}</p>
                  <p className="mt-1 text-xs" style={{ opacity: 0.75 }}>{questions.length} question{questions.length !== 1 ? 's' : ''} · {header.askNames ? 'names are recorded' : 'anonymous'}</p>
                  <p className="mt-2 text-xs" style={{ opacity: 0.85 }}>Already joined? It’s on your phone now. Not joined? Scan the code.</p>
                </div>
                <div className="flex shrink-0 flex-col items-center gap-1.5">
                  <div className="flex size-16 items-center justify-center rounded-lg bg-white text-[8px] font-semibold text-midnight-sky-900">QR code</div>
                  <span className="text-[10px]" style={{ opacity: 0.7 }}>0 responses</span>
                </div>
              </div>
            )
          })()}
          <p className="mt-2 text-xs text-midnight-sky-500">Results are in Results after the session — Summary and Individual tabs, Print, Excel, Word and a copy-to-Gemini summary. On the big screen, “Show results” steps through each question.</p>
        </div>

        <button onClick={() => onDelete(header.id)} className="self-start rounded-xl px-3 py-2 text-xs font-medium text-red-500 transition hover:bg-red-50">
          Remove survey block…
        </button>
        </div>
      </motion.div>
    </div>
  )
}

/* ── Self-paced test: settings for questions the host marks ─────────────── */

const MARK_PRESETS = [1, 2, 5, 10]

/** Marks available + marking guide, for a test question that isn't multiple choice. */
function TestMarking({ slide, onUpdate }: { slide: QuestionSlide; onUpdate: (patch: Partial<QuestionSlide>) => void }) {
  const marks = slide.marks ?? 0
  return (
    <div className="mt-4 rounded-xl border border-golden-sun/40 bg-golden-sun/[0.06] p-4">
      <p className="flex items-center gap-1.5 text-sm font-semibold text-midnight-sky-800">
        <ClipboardCheck className="size-4 text-[#a07800]" /> Marking
        <span className="font-light text-midnight-sky-500">— you mark this after the test, by hand or with AI</span>
      </p>
      <label className="mb-2 mt-3 block text-xs font-medium text-midnight-sky-700">Marks available</label>
      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => onUpdate({ marks: 0 })}
          className={cn('rounded-xl border px-3 py-1.5 text-sm transition-all', marks === 0 ? 'border-midnight-sky-700 bg-midnight-sky-800 font-medium text-white' : 'border-midnight-sky-200 bg-white text-midnight-sky-500 hover:border-midnight-sky-400')}
        >
          Not marked
        </button>
        {MARK_PRESETS.map(n => (
          <button
            key={n}
            onClick={() => onUpdate({ marks: n })}
            className={cn('rounded-xl border px-3 py-1.5 text-sm transition-all', marks === n ? 'border-golden-sun bg-golden-sun/15 font-medium text-[#a07800]' : 'border-midnight-sky-200 bg-white text-midnight-sky-500 hover:border-midnight-sky-400')}
          >
            {n}
          </button>
        ))}
        <span className={cn('flex items-center gap-1.5 rounded-xl border bg-white px-2 py-1', marks > 0 && !MARK_PRESETS.includes(marks) ? 'border-golden-sun' : 'border-midnight-sky-200')}>
          <input
            type="number" min={0} max={100}
            value={marks}
            onChange={e => { const v = Math.round(Number(e.target.value)); if (v >= 0 && v <= 100) onUpdate({ marks: v }) }}
            className="w-12 bg-transparent text-center text-sm text-midnight-sky-800 outline-none"
          />
          <span className="text-xs text-midnight-sky-500">marks</span>
        </span>
      </div>
      {marks === 0 && <p className="mt-1.5 text-xs text-midnight-sky-500">Answers are still collected — they just aren’t added to the “To mark” list.</p>}
      <label className="mb-1.5 mt-4 block text-xs font-medium text-midnight-sky-700">
        Marking guide <span className="font-light text-midnight-sky-500">optional — what a good answer includes. Press Enter to put each point on its own line. Never shown on phones; you can show it in the answer review, and it’s used for AI marking</span>
      </label>
      <GrowingTextarea
        value={slide.markingGuide ?? ''}
        onChange={e => onUpdate({ markingGuide: e.target.value || undefined })}
        rows={3}
        placeholder="e.g. Mentions capacity to repay (2 marks), names the 5 Cs (2 marks), gives an example (1 mark)"
        className="w-full resize-none overflow-hidden rounded-xl leading-relaxed border border-midnight-sky-200 bg-white px-3.5 py-2.5 text-sm text-midnight-sky-800 placeholder:text-midnight-sky-400 focus:border-golden-sun focus:outline-none focus:ring-2 focus:ring-golden-sun/20"
      />
    </div>
  )
}

/* ─────────────────────────────────────────────────────────────────────────
   Phone layout — the top bar, the slide list, the bottom sheets and the
   note for slides that are changed on a laptop. Only used on phone-sized
   screens; the laptop editor doesn't use any of this.
   ───────────────────────────────────────────────────────────────────────── */

const PHONE_FOOT_BTN = 'flex h-12 flex-1 items-center justify-center gap-1.5 rounded-2xl border border-midnight-sky-200 bg-white px-2 text-[15px] font-semibold text-midnight-sky-900 transition active:scale-[0.98] disabled:opacity-35'
const PHONE_SHEET_SUBBTN = 'flex h-11 w-full items-center justify-center gap-1.5 rounded-xl border border-hot-pink/30 bg-hot-pink/[0.04] text-sm font-semibold text-[#d40054] transition active:scale-[0.98]'
const PHONE_Q_TONE: Record<QType, string> = {
  mcq:       'bg-sky-blue/12 text-[#0086c4]',
  wordcloud: 'bg-fresh-green/15 text-[#1f9d3e]',
  openended: 'bg-golden-sun/20 text-[#8a6700]',
  rating:    'bg-hot-pink/10 text-[#d40054]',
  ranking:   'bg-sky-blue/12 text-[#0086c4]',
}

function PhoneTopBar({ title, deckTitle, onDeckTitle, backLabel, onBack, saveState, hasDeckId, onSave, onMore }: {
  /** "Slide 2 of 6" while editing; null on the slide list (the deck title shows, and can be renamed) */
  title: string | null
  deckTitle: string
  onDeckTitle: (t: string) => void
  backLabel: string
  onBack: () => void
  saveState: SaveState
  hasDeckId: boolean
  onSave: () => void
  onMore: () => void
}) {
  const status = saveState === 'saving' ? 'Saving…'
    : saveState === 'failed' ? 'Couldn’t save. Tap Save.'
    : saveState === 'unsaved' ? (hasDeckId ? 'Unsaved changes' : 'Not saved yet')
    : 'All changes saved'
  return (
    <header className="relative z-30 flex h-14 shrink-0 items-center gap-1.5 border-b border-white/10 bg-midnight-sky-900 pl-1 pr-2.5">
      <button onClick={onBack} aria-label={backLabel} title={backLabel}
        className="flex size-10 shrink-0 items-center justify-center rounded-xl text-white/85 transition active:bg-white/10">
        <ArrowLeft className="size-5" />
      </button>
      <div className="min-w-0 flex-1 leading-tight">
        {title === null ? (
          <input
            value={deckTitle}
            onChange={e => onDeckTitle(e.target.value)}
            aria-label="Deck title"
            className="w-full truncate border-b border-transparent bg-transparent text-[15px] font-semibold text-white outline-none focus:border-hot-pink"
          />
        ) : (
          <p className="truncate text-[15px] font-semibold text-white">{title}</p>
        )}
        <p aria-live="polite" className={cn('flex items-center gap-1 truncate text-[11px]', saveState === 'failed' ? 'text-red-300' : 'text-white/55')}>
          {saveState === 'saved' && <Check className="size-3 shrink-0 text-fresh-green" />}
          {status}
        </p>
      </div>
      <SaveButton compact state={saveState} onSave={onSave} />
      <button onClick={onMore}
        className="flex h-9 shrink-0 items-center gap-1.5 rounded-xl border border-white/20 bg-white/[0.05] px-2.5 text-[13px] font-semibold text-white transition active:bg-white/10">
        <MoreHorizontal className="size-4" />More
      </button>
    </header>
  )
}

/** What a slide is and what it says, for a row in the phone's slide list. */
function phoneSlideInfo(s: Slide, slides: Slide[]): { kind: string; title: string; sub?: string; tone: string } {
  const plain = 'bg-midnight-sky-100 text-midnight-sky-700'
  if (s.type === 'testblock') {
    const h = s as TestHeaderSlide
    const n = testRanges(slides).find(r => r.headerId === h.id)?.memberIds.length ?? 0
    const qs = `${n} question${n === 1 ? '' : 's'}`
    return blockKind(h) === 'survey'
      ? { kind: 'Survey', title: h.title?.trim() || 'Survey', sub: qs, tone: 'bg-hot-pink/10 text-[#d40054]' }
      : { kind: 'Self-paced test', title: 'Self-paced test', sub: `${qs} · ${h.timeLimit} min`, tone: 'bg-golden-sun/20 text-[#8a6700]' }
  }
  const q = QTYPES.find(t => t.type === s.type)
  if (q) return { kind: q.label, title: (s as QuestionSlide).question?.trim() || 'Untitled question', tone: PHONE_Q_TONE[q.type] }
  switch (s.type) {
    case 'content': {
      const c = s as ContentSlide
      const label = CONTENT_TEMPLATES.find(t => t.template === c.template)?.label ?? 'Content'
      return { kind: label, title: (c.title ?? '').trim() || (c.body ?? '').split('\n')[0].trim() || label, tone: plain }
    }
    case 'canvas': {
      const text = (s as CanvasSlide).elements?.find(e => e.kind === 'text') as CanvasTextEl | undefined
      const t = text?.html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
      return { kind: 'Custom slide', title: t || 'Custom slide', tone: plain }
    }
    case 'html': {
      const h = s as HtmlSlide
      const part = h.slideTotal && h.slideTotal > 1 ? ` · ${(h.slideIndex ?? 0) + 1} of ${h.slideTotal}` : ''
      return { kind: 'HTML slide', title: `${h.fileName || 'HTML slide'}${part}`, tone: plain }
    }
    case 'pdf':         return { kind: 'PDF page', title: `Page ${(s as PdfSlide).pageNum}`, tone: plain }
    case 'image':       return { kind: 'Image', title: (s as ImageSlide).fileName || 'Image', tone: plain }
    case 'video':       return { kind: 'Video', title: (s as VideoSlide).fileName || 'Video', tone: plain }
    case 'leaderboard': return { kind: 'Leaderboard', title: 'Top 10 scores so far', tone: 'bg-golden-sun/20 text-[#8a6700]' }
    default:            return { kind: 'Slide', title: 'Slide', tone: plain }
  }
}

function PhoneThumb({ slide }: { slide: Slide }) {
  if (slide.type === 'testblock') {
    const survey = blockKind(slide) === 'survey'
    return (
      <span className={cn('flex aspect-video w-[84px] shrink-0 items-center justify-center rounded-lg', survey ? 'bg-hot-pink/12 text-[#d40054]' : 'bg-golden-sun text-midnight-sky-900')}>
        {survey ? <ClipboardList className="size-5" /> : <ClipboardCheck className="size-5" />}
      </span>
    )
  }
  return <span className="block aspect-video w-[84px] shrink-0 overflow-hidden rounded-lg bg-midnight-sky-800">{renderThumbContent(slide)}</span>
}

function PhoneSlideList({ slides, top, activeId, reorder, onToggleReorder, onOpen, onMove }: {
  slides: Slide[]
  /** The rows: every slide, with a test or survey as one row */
  top: Slide[]
  activeId: string | null | undefined
  reorder: boolean
  onToggleReorder: () => void
  onOpen: (id: string) => void
  onMove: (id: string, dir: -1 | 1) => void
}) {
  if (top.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-8 py-12 text-center">
        <span className="flex size-14 items-center justify-center rounded-2xl bg-white shadow-sm">
          <FileText className="size-6 text-midnight-sky-400" />
        </span>
        <p className="mt-4 text-base font-semibold text-midnight-sky-900">No slides yet</p>
        <p className="mt-1.5 max-w-xs text-sm leading-relaxed text-midnight-sky-500">
          Tap <b className="font-semibold text-midnight-sky-700">Add slide</b> to add a question, a test or a survey.
          To bring in slides from a PDF, PowerPoint or HTML file, open this deck on a laptop.
        </p>
      </div>
    )
  }
  return (
    <div className="px-4 pb-6 pt-4">
      <div className="mb-3 flex items-center justify-between px-0.5">
        <p className="text-[15px] font-semibold text-midnight-sky-900">
          Slides <span className="font-normal text-midnight-sky-500">· {top.length}</span>
        </p>
        {top.length > 1 && (
          <button onClick={onToggleReorder}
            className={cn('flex h-9 items-center gap-1.5 rounded-xl border px-3 text-[13px] font-semibold transition',
              reorder ? 'border-midnight-sky-900 bg-midnight-sky-900 text-white' : 'border-midnight-sky-200 bg-white text-midnight-sky-800')}>
            {reorder ? <><Check className="size-4" />Done</> : <><ArrowUpDown className="size-4" />Reorder</>}
          </button>
        )}
      </div>
      {reorder && <p className="mb-3 px-0.5 text-[13px] text-midnight-sky-500">Use the arrows to move a slide up or down. A test or survey moves with all its questions.</p>}
      <div className="flex flex-col gap-2.5">
        {top.map((s, i) => {
          const info = phoneSlideInfo(s, slides)
          return (
            <div key={s.id} data-phone-slide={s.id}
              className={cn('flex items-center gap-2 rounded-2xl border bg-white py-2.5 pl-2 pr-2', s.id === activeId ? 'border-hot-pink ring-1 ring-hot-pink' : 'border-midnight-sky-150')}>
              <button onClick={() => onOpen(s.id)} disabled={reorder} className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                <span className="w-5 shrink-0 text-center text-[13px] font-semibold text-midnight-sky-500">{i + 1}</span>
                <PhoneThumb slide={s} />
                <span className="min-w-0 flex-1">
                  <span className={cn('mb-0.5 inline-block rounded-full px-2 py-px text-[10.5px] font-semibold', info.tone)}>{info.kind}</span>
                  <span className="line-clamp-2 block text-[13.5px] leading-snug text-midnight-sky-900">{info.title}</span>
                  {info.sub && <span className="block text-xs text-midnight-sky-500">{info.sub}</span>}
                </span>
              </button>
              {reorder ? (
                <span className="flex shrink-0 flex-col gap-1">
                  <button aria-label="Move up" onClick={() => onMove(s.id, -1)} disabled={i === 0}
                    className="flex size-9 items-center justify-center rounded-xl border border-midnight-sky-200 text-midnight-sky-700 transition active:bg-midnight-sky-50 disabled:opacity-25">
                    <ArrowUp className="size-4" />
                  </button>
                  <button aria-label="Move down" onClick={() => onMove(s.id, 1)} disabled={i === top.length - 1}
                    className="flex size-9 items-center justify-center rounded-xl border border-midnight-sky-200 text-midnight-sky-700 transition active:bg-midnight-sky-50 disabled:opacity-25">
                    <ArrowDown className="size-4" />
                  </button>
                </span>
              ) : (
                <ChevronRight className="size-4 shrink-0 text-midnight-sky-300" />
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** A panel that slides up from the bottom of the phone screen. */
function PhoneSheet({ label, title, onClose, children }: { label: string; title?: string; onClose: () => void; children: ReactNode }) {
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') closeRef.current() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  return (
    <motion.div className="fixed inset-0 z-50" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}>
      <div className="absolute inset-0 bg-midnight-sky-900/50" onClick={onClose} />
      <motion.div
        role="dialog" aria-modal="true" aria-label={label}
        initial={{ y: '100%' }} animate={{ y: 0 }} exit={{ y: '100%' }}
        transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
        className="absolute inset-x-0 bottom-0 max-h-[88dvh] overflow-y-auto rounded-t-3xl bg-white px-4 pb-[max(env(safe-area-inset-bottom),20px)] pt-2.5 shadow-[0_-10px_30px_rgba(0,0,40,0.25)]"
      >
        <div className="mx-auto mb-3 h-1.5 w-10 rounded-full bg-midnight-sky-200" />
        {title && (
          <div className="mb-1 flex items-center justify-between px-1">
            <p className="text-[17px] font-semibold text-midnight-sky-900">{title}</p>
            <button onClick={onClose} aria-label="Close" className="flex size-8 items-center justify-center rounded-full bg-midnight-sky-100 text-midnight-sky-500">
              <X className="size-4" />
            </button>
          </div>
        )}
        {children}
      </motion.div>
    </motion.div>
  )
}

function PhoneSheetRow({ icon, tone, title, sub, onClick, disabled = false, right, switchOn }: {
  icon: ReactNode; tone?: string; title: string; sub?: string; onClick: () => void
  disabled?: boolean; right?: ReactNode
  /** Shows an on/off switch on the right instead of an arrow */
  switchOn?: boolean
}) {
  return (
    <button onClick={onClick} disabled={disabled}
      {...(switchOn !== undefined ? { role: 'switch', 'aria-checked': switchOn } : {})}
      className="flex w-full items-center gap-3 border-t border-midnight-sky-100 px-1 py-3 text-left transition first:border-t-0 active:bg-midnight-sky-50 disabled:opacity-40">
      <span className={cn('flex size-10 shrink-0 items-center justify-center rounded-xl', tone ?? 'bg-midnight-sky-100 text-midnight-sky-800')}>{icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-semibold text-midnight-sky-900">{title}</span>
        {sub && <span className="block text-xs leading-snug text-midnight-sky-500">{sub}</span>}
      </span>
      {switchOn !== undefined ? (
        <span className={cn('relative h-[26px] w-11 shrink-0 rounded-full transition-colors', switchOn ? 'bg-golden-sun' : 'bg-midnight-sky-300')}>
          <span className={cn('absolute top-[3px] size-5 rounded-full bg-white shadow transition-all', switchOn ? 'left-[21px]' : 'left-[3px]')} />
        </span>
      ) : right ?? <ChevronRight className="size-4 shrink-0 text-midnight-sky-300" />}
    </button>
  )
}

function PhoneAddGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="mt-3">
      <p className="mb-2 px-1 text-[11.5px] font-semibold uppercase tracking-wider text-midnight-sky-500">{label}</p>
      <div className="grid grid-cols-2 gap-2">{children}</div>
    </div>
  )
}

function PhoneAddTile({ icon, label, sub, tone, frame, onClick, disabled = false }: {
  icon: ReactNode; label: string; sub?: string; tone?: string; frame?: string; onClick?: () => void; disabled?: boolean
}) {
  return (
    <button onClick={onClick} disabled={disabled}
      className={cn('flex min-h-[52px] items-center gap-2.5 rounded-2xl border px-2.5 py-2 text-left transition active:scale-[0.98]',
        disabled ? 'border-dashed border-midnight-sky-300 bg-midnight-sky-50 text-midnight-sky-500' : frame ?? 'border-midnight-sky-150 bg-white text-midnight-sky-900')}>
      <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg', disabled ? 'bg-midnight-sky-150 text-midnight-sky-500' : tone ?? 'bg-midnight-sky-100 text-midnight-sky-800')}>{icon}</span>
      <span className="min-w-0">
        <span className="block text-[14px] font-medium leading-tight">{label}</span>
        {sub && <span className="block text-[11px] leading-tight">{sub}</span>}
      </span>
    </button>
  )
}

/** Custom and imported HTML slides are changed on a laptop: on a phone they
 *  show as they look, with a clear note instead of an editor that won't fit. */
function PhoneLaptopOnly({ slide, onDuplicate, onDelete }: { slide: Slide; onDuplicate: () => void; onDelete: () => void }) {
  const custom = slide.type === 'canvas'
  return (
    <div className="px-4 py-4">
      <div className="rounded-2xl bg-white p-4 shadow-[0_2px_16px_-2px_rgba(0,0,121,0.09)]">
        <span className="inline-flex rounded-full bg-midnight-sky-100 px-3 py-1 text-xs font-bold text-midnight-sky-800">{custom ? 'Custom slide' : 'HTML slide'}</span>
        <div className="mt-3 aspect-video w-full overflow-hidden rounded-xl bg-midnight-sky-800">{renderThumbContent(slide)}</div>
        <div className="mt-3 flex gap-3 rounded-2xl bg-midnight-sky-50 p-4">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-white text-midnight-sky-800"><Laptop className="size-5" /></span>
          <div>
            <p className="text-[15px] font-semibold text-midnight-sky-900">{custom ? 'Designed on a laptop' : 'Imported on a laptop'}</p>
            <p className="mt-0.5 text-[13px] leading-relaxed text-midnight-sky-600">
              You can preview this slide, copy it or delete it here. To change it, open this deck on a laptop.
            </p>
          </div>
        </div>
        <div className="mt-3 flex gap-2.5">
          <button onClick={onDuplicate} className={PHONE_FOOT_BTN}><Copy className="size-4" />Make a copy</button>
          <button onClick={onDelete} className={cn(PHONE_FOOT_BTN, 'border-[#ffc2d8] text-[#d40054]')}><Trash2 className="size-4" />Delete</button>
        </div>
      </div>
    </div>
  )
}

/** One slide as it looks on the big screen, sized to fit a phone. */
function PhoneSlidePreview({ slide, slides }: { slide: Slide; slides: Slide[] }) {
  const ranges = testRanges(slides)
  const box = 'relative aspect-video w-full overflow-hidden rounded-2xl'
  if (QTYPES.some(t => t.type === slide.type)) {
    const q = slide as QuestionSlide
    const r = ranges.find(x => x.memberIds.includes(q.id))
    const theme = r
      ? (TEST_THEMES.some(t => t.id === q.theme) ? q.theme : (slides[r.start] as TestHeaderSlide).theme ?? 'navy')
      : q.theme
    return <ScaledSlide><SlidePreviewCard slide={{ ...q, theme }} /></ScaledSlide>
  }
  if (slide.type === 'content') return <ScaledSlide><ContentSlidePreview slide={slide as ContentSlide} /></ScaledSlide>
  if (slide.type === 'testblock') {
    const h = slide as TestHeaderSlide
    const th = testTheme(h.theme)
    const n = ranges.find(x => x.headerId === h.id)?.memberIds.length ?? 0
    const survey = blockKind(h) === 'survey'
    return (
      <div className={cn(box, 'flex flex-col items-center justify-center px-6 text-center')} style={{ background: th.fill ?? th.bg, color: th.fg }}>
        <p className="flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.2em]" style={{ color: th.accent }}>
          {survey ? <ClipboardList className="size-3" /> : <ClipboardCheck className="size-3" />}{survey ? 'Survey' : 'Self-paced test'}
        </p>
        <p className="mt-1.5 text-lg font-extrabold leading-tight tracking-tight">
          {survey ? (h.title?.trim() || 'Survey') : `${n} question${n !== 1 ? 's' : ''} · ${h.timeLimit} minutes`}
        </p>
        <p className="mt-1 text-xs opacity-75">{survey ? `${n} question${n !== 1 ? 's' : ''} · answer on your phone` : 'Answer on your phone, at your own pace'}</p>
        <span className="mt-3 rounded-lg px-3 py-1 text-[11px] font-extrabold" style={{ backgroundColor: th.start, color: th.startInk }}>{survey ? 'Scan to answer' : 'Start test'}</span>
      </div>
    )
  }
  if (slide.type === 'leaderboard') {
    const bg = (slide as LeaderboardSlide).bg ?? { type: 'color' as const, value: '#000079' }
    const style: React.CSSProperties = bg.type === 'color' ? { backgroundColor: bg.value } : bg.type === 'gradient' ? { backgroundImage: bg.value } : { backgroundImage: `url(${bg.value})`, backgroundSize: 'cover', backgroundPosition: 'center' }
    return (
      <div className={cn(box, 'flex flex-col items-center justify-center gap-2 text-center')} style={style}>
        <div className="flex items-center gap-2">
          <Trophy className="size-5 text-golden-sun" />
          <span className="text-lg font-extrabold tracking-tight text-white">LEADERBOARD</span>
          <Trophy className="size-5 text-golden-sun" />
        </div>
        <p className="text-[11px] font-light text-white/60">Top 10 scores appear here during a live session</p>
      </div>
    )
  }
  return <div className={cn(box, 'bg-midnight-sky-800')}>{renderThumbContent(slide)}</div>
}

/** Draws a slide preview at the width it was designed for (the laptop
 *  editor's preview) and shrinks it to fit, so nothing spills out of the
 *  slide on a narrow phone and the text keeps its proportions. */
function ScaledSlide({ width = 640, children }: { width?: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [scale, setScale] = useState(0.5)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const fit = () => setScale(el.clientWidth / width)
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [width])
  return (
    <div ref={ref} data-phone-preview-slide className="relative aspect-video w-full overflow-hidden rounded-2xl">
      <div className="absolute left-0 top-0" style={{ width, transform: `scale(${scale})`, transformOrigin: 'top left' }}>
        {children}
      </div>
    </div>
  )
}

/** Full-screen preview on a phone: the slides as the big screen shows them,
 *  one at a time, without leaving the editor. */
function PhonePreview({ slides, ids, startId, onClose }: { slides: Slide[]; ids: string[]; startId: string | null; onClose: () => void }) {
  const [i, setI] = useState(() => Math.max(0, ids.indexOf(startId ?? '')))
  const slide = slides.find(s => s.id === ids[i])
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current()
      if (e.key === 'ArrowRight') setI(v => Math.min(ids.length - 1, v + 1))
      if (e.key === 'ArrowLeft') setI(v => Math.max(0, v - 1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ids.length])
  return (
    <motion.div role="dialog" aria-modal="true" aria-label="Preview"
      initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}
      className="fixed inset-0 z-50 flex flex-col bg-[#08081c] text-white">
      <div className="flex shrink-0 items-center justify-between gap-3 px-4 pb-2 pt-[max(env(safe-area-inset-top),14px)]">
        <div className="min-w-0">
          <p className="text-[15px] font-semibold">Preview <span className="font-normal text-white/55">· {i + 1} of {ids.length}</span></p>
          <p className="truncate text-xs text-white/55">How it looks on the big screen</p>
        </div>
        <button onClick={onClose} aria-label="Close preview" className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-white/10 transition active:bg-white/20">
          <X className="size-5" />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center px-3">
        <div className="w-full" style={{ maxWidth: 'calc((100dvh - 170px) * 16 / 9)' }}>
          {slide && <PhoneSlidePreview slide={slide} slides={slides} />}
        </div>
      </div>
      <div className="flex shrink-0 flex-col items-center gap-3 px-4 pb-[max(env(safe-area-inset-bottom),16px)] pt-2">
        <div className="flex items-center gap-5">
          <button onClick={() => setI(v => Math.max(0, v - 1))} disabled={i === 0} aria-label="Previous slide"
            className="flex size-12 items-center justify-center rounded-full bg-white/10 transition active:bg-white/20 disabled:opacity-25">
            <ChevronLeft className="size-5" />
          </button>
          <span className="min-w-[4.5rem] text-center text-sm tabular-nums text-white/70">{i + 1} / {ids.length}</span>
          <button onClick={() => setI(v => Math.min(ids.length - 1, v + 1))} disabled={i >= ids.length - 1} aria-label="Next slide"
            className="flex size-12 items-center justify-center rounded-full bg-white/10 transition active:bg-white/20 disabled:opacity-25">
            <ChevronRight className="size-5" />
          </button>
        </div>
        <p className="flex items-center gap-2 text-xs text-white/50 landscape:hidden">
          <Smartphone className="size-3.5 -rotate-90" />Turn your phone sideways for a bigger preview
        </p>
      </div>
    </motion.div>
  )
}
