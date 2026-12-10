import { useMemo, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Check, ChevronDown, ChevronRight, Search, Table2, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { DeckResults } from '@/lib/deckStorage'
import { peopleOf, groupTitle, fmtDuration, placeWord, everyoneRows, type GroupPeople, type Person } from '@/lib/people'

/* ─────────────────────────────────────────────────────────────────────────
   Results → People by group
   Everyone who took part, under the group (session) they were in, with their
   results in one row. Click a person for every answer they gave.
   ───────────────────────────────────────────────────────────────────────── */

type Sort = 'name' | 'score' | 'first'

export function PeopleByGroup({ sessions, deckTitle }: { sessions: DeckResults[]; deckTitle: string }) {
  const groups = useMemo(() => sessions.map(peopleOf), [sessions])
  const [query, setQuery] = useState('')
  const [groupId, setGroupId] = useState<string>('all')
  const [sort, setSort] = useState<Sort>('name')
  const [open, setOpen] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)

  const shown = groups.filter(g => groupId === 'all' || g.r.id === groupId)
  const q = query.trim().toLowerCase()
  const listed = (g: GroupPeople) => {
    const ps = g.people.filter(p => !q || p.name.toLowerCase().includes(q))
    const best = (p: Person) => (p.tests[0] ? p.tests[0].correct * 1e7 - p.tests[0].timeMs : -1e15)
    return [...ps].sort((a, b) =>
      sort === 'name' ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
      : sort === 'score' ? best(b) - best(a)
      : a.firstAt - b.firstAt)
  }
  const totalPeople = shown.reduce((n, g) => n + g.people.length, 0)
  const totalAnon = shown.reduce((n, g) => n + g.anonymous, 0)

  const download = async () => {
    setExporting(true)
    try {
      const XLSX = await import('xlsx')
      const rows = everyoneRows(shown)
      const ws = XLSX.utils.aoa_to_sheet([[`${deckTitle} — everyone, by group. Filter the Group column to see one group.`], [], ...rows])
      ws['!cols'] = rows[0].map((h, i) => ({ wch: i < 4 ? 22 : Math.min(40, Math.max(12, String(h).length)) }))
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, ws, 'Everyone by group')
      XLSX.writeFile(wb, `${deckTitle.replace(/[\\/:*?"<>|]+/g, '').trim() || 'Results'} - everyone by group.xlsx`)
    } catch (e) {
      console.error('Excel export failed:', e)
      alert('Could not make the Excel file — please try again.')
    } finally {
      setExporting(false)
    }
  }

  return (
    <section className="mx-auto max-w-6xl px-6 pb-20">
      <p className="mb-3 text-sm text-midnight-sky-600">
        {shown.length} {shown.length === 1 ? 'group' : 'groups'} · {totalPeople} {totalPeople === 1 ? 'person' : 'people'}
        {totalAnon > 0 && <> · {totalAnon} without a name</>}
      </p>

      {/* Find, filter, sort, download */}
      <div className="mb-5 flex flex-wrap items-center gap-2.5">
        <label className="flex min-w-[220px] flex-1 items-center gap-2 rounded-xl border border-midnight-sky-200 bg-white px-3 py-2 focus-within:border-sky-blue">
          <Search className="size-4 shrink-0 text-midnight-sky-400" />
          <input value={query} onChange={e => setQuery(e.target.value)} placeholder="Find a person…" aria-label="Find a person"
            className="min-w-0 flex-1 bg-transparent text-sm text-midnight-sky-900 outline-none placeholder:text-midnight-sky-400" />
          {query && <button onClick={() => setQuery('')} aria-label="Clear"><X className="size-3.5 text-midnight-sky-400" /></button>}
        </label>
        <Pick label="Group" value={groupId} onChange={setGroupId}
          options={[['all', 'All groups'], ...groups.map(g => [g.r.id, groupTitle(g.r)] as [string, string])]} />
        <Pick label="Sort" value={sort} onChange={v => setSort(v as Sort)}
          options={[['name', 'Name'], ['score', 'Test score'], ['first', 'First to answer']]} />
        <button onClick={download} disabled={exporting || totalPeople === 0}
          className="flex items-center gap-1.5 rounded-xl bg-midnight-sky-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-midnight-sky-800 disabled:opacity-50">
          <Table2 className="size-3.5" /> {exporting ? 'Exporting…' : 'Excel: everyone by group'}
        </button>
      </div>

      <div className="space-y-6">
        {shown.map(g => {
          const ps = listed(g)
          if (q && !ps.length) return null
          return (
            <div key={g.r.id} className="overflow-hidden rounded-2xl border border-midnight-sky-100 bg-white shadow-[0_2px_12px_-4px_rgba(0,0,121,0.06)]">
              <div className="flex flex-wrap items-center gap-2.5 border-b border-midnight-sky-100 px-5 py-3.5">
                <h3 className="text-base font-semibold text-midnight-sky-900">{groupTitle(g.r)}</h3>
                <span className="rounded-full border border-midnight-sky-200 px-2 py-0.5 font-mono text-[11px] font-semibold tracking-wider text-midnight-sky-600">{g.r.sessionCode}</span>
                <span className="text-xs text-midnight-sky-500">
                  {g.r.preworkOnly ? 'Pre-work only so far' : `Session ${new Date(g.r.conductedAt).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' })}`}
                  {' · '}{g.people.length} {g.people.length === 1 ? 'person' : 'people'}
                </span>
              </div>
              {ps.length === 0 ? (
                <p className="px-5 py-5 text-sm text-midnight-sky-500">{g.anonymous ? 'Everyone here answered without a name.' : 'Nobody took part in this one.'}</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[760px] table-fixed border-collapse text-sm">
                    {/* Same columns in every group, so they line up down the page */}
                    <colgroup>
                      <col className="w-[33%]" /><col className="w-[12%]" /><col className="w-[18%]" /><col className="w-[17%]" /><col className="w-[17%]" /><col className="w-[3%]" />
                    </colgroup>
                    <thead>
                      <tr className="text-left text-[10.5px] font-semibold uppercase tracking-wider text-midnight-sky-500">
                        <th className="px-5 py-2.5">Person</th>
                        <th className="px-3 py-2.5">Before the show</th>
                        <th className="px-3 py-2.5">Live questions</th>
                        <th className="px-3 py-2.5">Self-paced test</th>
                        <th className="px-3 py-2.5">Survey</th>
                        <th className="w-10" />
                      </tr>
                    </thead>
                    <tbody>
                      {ps.map(p => {
                        const id = `${g.r.id}:${p.key}`
                        const isOpen = open === id
                        return (
                          <PersonRows key={id} g={g} p={p} isOpen={isOpen} onToggle={() => setOpen(isOpen ? null : id)} />
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {g.anonymous > 0 && (
                <p className="border-t border-midnight-sky-100 bg-midnight-sky-50/50 px-5 py-2.5 text-xs text-midnight-sky-500">
                  + {g.anonymous} {g.anonymous === 1 ? 'person' : 'people'} answered without a name — counted in the charts, not listed here.
                </p>
              )}
            </div>
          )
        })}
        {q && shown.every(g => !listed(g).length) && (
          <p className="rounded-2xl bg-white px-5 py-8 text-center text-sm text-midnight-sky-500">Nobody called “{query.trim()}”.</p>
        )}
      </div>
      <p className="mt-6 text-xs leading-relaxed text-midnight-sky-400">
        People are told apart by the phone or computer they used and the name they typed, so two people with the same name show as two rows.
        One person who used two devices also shows twice — those rows are marked. Anonymous answers are never linked to anyone.
      </p>
    </section>
  )
}

/* ── A small labelled drop-down ─────────────────────────────────────────── */
function Pick({ label, value, onChange, options }: { label: string; value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <label className="flex items-center gap-2 rounded-xl border border-midnight-sky-200 bg-white py-2 pl-3 pr-2 text-sm text-midnight-sky-600">
      {label}:
      <select value={value} onChange={e => onChange(e.target.value)}
        className="max-w-[14rem] cursor-pointer truncate bg-transparent pr-1 font-semibold text-midnight-sky-900 outline-none">
        {options.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
      </select>
    </label>
  )
}

/* ── One person: their row, and all their answers when opened ───────────── */
function PersonRows({ g, p, isOpen, onToggle }: { g: GroupPeople; p: Person; isOpen: boolean; onToggle: () => void }) {
  const right = p.live.filter(x => x.ok === true).length
  const scored = p.live.some(x => x.ok !== null)
  const dash = <span className="text-midnight-sky-300">—</span>
  return (
    <>
      <tr onClick={onToggle} className={cn('cursor-pointer border-t border-midnight-sky-100 align-middle transition', isOpen ? 'bg-midnight-sky-50/60' : 'hover:bg-midnight-sky-50/40')}>
        <td className="px-5 py-3">
          <div className="flex items-center gap-2.5">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-midnight-sky-50 text-xs font-bold text-midnight-sky-700">{p.name.trim()[0]?.toUpperCase() ?? '?'}</span>
            <span className="min-w-0">
              <span className="block font-semibold text-midnight-sky-900">{p.name}</span>
              {p.sameName && <span className="block text-[11px] leading-snug text-[#a07800]">Same name as another person — could be two people, or one person on two devices</span>}
              {p.surveyOnly && !p.sameName && <span className="block text-[11px] text-midnight-sky-400">Survey only</span>}
            </span>
          </div>
        </td>
        <td className="px-3 py-3">{p.prework ? <span className="inline-flex items-center gap-1 font-medium text-[#0b6b2c]"><Check className="size-3.5" />Yes</span> : dash}</td>
        <td className="px-3 py-3 text-midnight-sky-800">
          {g.liveCount ? <>{p.live.length} of {g.liveCount} answered{scored && <span className="text-midnight-sky-500"> · {right} right</span>}</> : dash}
        </td>
        <td className="px-3 py-3">
          {p.tests.length ? p.tests.map(t => (
            <span key={t.blockId} className="block whitespace-nowrap">
              <span className="font-bold text-midnight-sky-900">{t.correct}/{t.total}</span>
              <span className="text-midnight-sky-500"> · {fmtDuration(t.timeMs)}</span>
              {t.place > 0 && <span className="ml-1.5 rounded-md bg-golden-sun/20 px-1.5 py-px text-[11px] font-semibold text-[#8a6a00]">{placeWord(t.place)}</span>}
            </span>
          )) : dash}
        </td>
        <td className="px-3 py-3">
          {p.surveys.length ? p.surveys.map(s => (
            <span key={s.blockId} className="flex items-center gap-1 whitespace-nowrap font-medium text-[#0b6b2c]">
              <Check className="size-3.5" />Sent {new Date(s.submittedAt).toLocaleString('en-AU', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}
            </span>
          )) : dash}
        </td>
        <td className="pr-4 text-right text-midnight-sky-400">{isOpen ? <ChevronDown className="ml-auto size-4" /> : <ChevronRight className="ml-auto size-4" />}</td>
      </tr>
      <AnimatePresence initial={false}>
        {isOpen && (
          <tr className="bg-midnight-sky-50/60">
            <td colSpan={6} className="px-5 pb-5 pt-1">
              <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {g.liveCount > 0 && (
                  <Card title="Live questions" tone="text-[#0077b3]">
                    {g.r.questions.map((q, i) => {
                      const a = p.live.find(x => x.slideId === q.slideId)
                      return <Line key={q.slideId} q={`Q${i + 1}. ${q.question}`} a={a ? a.text : 'Not answered'} tone={!a ? 'muted' : a.ok === true ? 'right' : a.ok === false ? 'wrong' : undefined} />
                    })}
                  </Card>
                )}
                {p.tests.map(t => (
                  <Card key={t.blockId} title={`${t.title} · ${t.correct}/${t.total} · ${fmtDuration(t.timeMs)}${t.place ? ` · ${placeWord(t.place)}` : ''}`} tone="text-[#8a6a00]">
                    {t.answers.map((a, i) => (
                      <Line key={a.id} q={`Q${i + 1}. ${a.question}`}
                        a={a.verdict === 'none' ? 'Not answered' : a.text + (a.verdict === 'mark' ? ' (to mark)' : '')}
                        tone={a.verdict === 'none' ? 'muted' : a.verdict === 'right' ? 'right' : a.verdict === 'wrong' ? 'wrong' : undefined} />
                    ))}
                  </Card>
                ))}
                {p.surveys.map(s => (
                  <Card key={s.blockId} title={`Survey · ${s.title}`} tone="text-hot-pink">
                    {s.answers.map((a, i) => <Line key={a.id} q={`Q${i + 1}. ${a.question}`} a={a.text || 'Not answered'} tone={a.text ? undefined : 'muted'} />)}
                  </Card>
                ))}
                {!p.live.length && !p.tests.length && !p.surveys.length && <p className="text-sm text-midnight-sky-500">No answers.</p>}
              </motion.div>
            </td>
          </tr>
        )}
      </AnimatePresence>
    </>
  )
}

function Card({ title, tone, children }: { title: string; tone: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-midnight-sky-100 bg-white px-4 py-3">
      <p className={cn('mb-1.5 text-[11px] font-semibold uppercase tracking-wider', tone)}>{title}</p>
      <div className="divide-y divide-dashed divide-midnight-sky-100">{children}</div>
    </div>
  )
}

function Line({ q, a, tone }: { q: string; a: string; tone?: 'right' | 'wrong' | 'muted' }) {
  return (
    <div className="flex gap-3 py-1.5 text-[12.5px]">
      <span className="min-w-0 flex-1 text-midnight-sky-500">{q}</span>
      <span className={cn('max-w-[55%] text-right font-semibold',
        tone === 'right' ? 'text-[#0b6b2c]' : tone === 'wrong' ? 'text-hot-pink' : tone === 'muted' ? 'font-normal text-midnight-sky-300' : 'text-midnight-sky-900')}>
        {a}{tone === 'right' ? ' ✓' : tone === 'wrong' ? ' ✗' : ''}
      </span>
    </div>
  )
}
