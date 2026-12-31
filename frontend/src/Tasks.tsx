import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  createCheckpoint,
  deleteCheckpoint,
  deleteFocusSession,
  deleteTask,
  listTaskFocusSessions,
  listTasks,
  patchCheckpoint,
  patchTask,
} from './api'
import { assembleElapsed, STRIP_RUN_MS, STRIP_START_MS } from './assemble'
import { cacheTasks, cachedTasks } from './cache'
import { dayLabel, dueLabel } from './dates'
import { Expand } from './Expand'
import { DayPlanner } from './DayPlanner'
import { collapseAndRemove, flingOut, strikeOut, unfold, useFlipList } from './motion'
import { lastTaskDay, rememberTaskDay } from './lastPanel'
import { clearSettled, isOptimistic, optimisticTasks, subscribeOptimistic } from './optimistic'
import { Panel, usePanelState } from './Panel'
import type { FocusSession, TaskCheckpoint, TaskWithCheckpoints } from './types'
import { Quip } from './Quip'
import { withHistory } from './history'
import { useKbAction } from './keyboardNav'

const DUE_STRIP_DAYS_BEFORE = 5
const DUE_STRIP_DAYS_AFTER = 16
// Has to outlast the longest of these, which is the done sweep at 1100ms -
// clearing the marker early strips the class mid-animation.
const CHANGE_MS = 1300

// What visibly happened to a sidequest, worked out by diffing the list against
// the one before it rather than reported by each caller. Everything that can
// change a task goes through the same refresh - a typed entry, a slash
// command, a drag between sections, the inline editor - so diffing here is the
// only place that catches all of them.
export type TaskChange =
  | { kind: 'done' }
  | { kind: 'undone' }
  | { kind: 'reschedule'; from: string | null }
  | { kind: 'recategorize' }
  | { kind: 'note' }

function diffTask(before: TaskWithCheckpoints, after: TaskWithCheckpoints): TaskChange | null {
  if (before.status !== 'done' && after.status === 'done') return { kind: 'done' }
  // Coming back - an undo, or clicking the circle round again. Worth its own
  // marker because the row has to unfold rather than simply appear.
  if (before.status === 'done' && after.status !== 'done') return { kind: 'undone' }
  if (before.due_date !== after.due_date) return { kind: 'reschedule', from: before.due_date }
  if (before.is_exam !== after.is_exam || before.category !== after.category) {
    return { kind: 'recategorize' }
  }
  if ((before.note ?? '') !== (after.note ?? '')) return { kind: 'note' }
  return null
}

// Checking off the review that put an exam on the day takes it off the day,
// and that is the day's version of finishing it, so it leaves the same way.
function reviewedOff(
  before: TaskWithCheckpoints,
  after: TaskWithCheckpoints,
  day: string | null,
  today: string,
): TaskChange | null {
  if (!day || !onPlate(before, day, today) || onPlate(after, day, today)) return null
  const checked = after.checkpoints.some(
    (cp) => cp.status === 'done' && before.checkpoints.some((b) => b.id === cp.id && b.status === 'todo'),
  )
  return checked ? { kind: 'done' } : null
}

// A row still on screen after the change that removed it, kept in its old
// shape so its exit has something to animate.
type Held = { task: TaskWithCheckpoints; mode: 'done' | 'away' }

export function Tasks({ open }: { open: boolean }) {
  // Seeded from the last visit so the panel has rows on its first frame
  // instead of after a round trip to a backend that sleeps. `previous` is
  // deliberately left empty: the diff below only marks ids it has seen
  // before, so the real list arriving cannot animate a change against a cache
  // that may be a day stale.
  const [tasks, setTasks] = useState<TaskWithCheckpoints[]>(() => cachedTasks() ?? [])
  // Which day the list is pinned to (a yyyy-mm-dd), or null for everything
  // grouped by category. The today button is just this set to today. Restored
  // from the session so a reload, or a trip out to a full-page route, comes
  // back to the day you were on rather than to the backlog.
  const [selected, setSelected] = useState<string | null>(() =>
    lastTaskDay(dateToStr(new Date())),
  )
  // apply() has to know which day is on screen to tell whether a change took a
  // row off it, but it must not be rebuilt when that changes: the effect that
  // owns the refresh listener hangs off it and would refetch the whole list
  // every time you touched the strip.
  const selectedDay = useRef(selected)
  selectedDay.current = selected
  const { mounted, closing } = usePanelState(open)
  const previous = useRef<Map<string, TaskWithCheckpoints>>(new Map())
  const [changes, setChanges] = useState<Map<string, TaskChange>>(new Map())
  // A row that is on its way out is held here in the shape it had before the
  // change, because otherwise it leaves the list on the same frame and is
  // yanked out from under its own animation. Two ways out: `done`, which
  // strikes itself through in place, and `away` - moved to a day other than
  // the one you are looking at, which has nowhere to go in this list and so
  // leaves sideways instead.
  const [leaving, setLeaving] = useState<Held[]>([])
  const { ref: listRef, capture: captureRows } = useFlipList<HTMLElement>()

  const apply = useCallback(
    (next: TaskWithCheckpoints[]) => {
      const before = previous.current
      const found = new Map<string, TaskChange>()
      const held: Held[] = []
      const day = selectedDay.current
      const today = dateToStr(new Date())
      for (const t of next) {
        const was = before.get(t.id)
        const change = was && (diffTask(was, t) ?? reviewedOff(was, t, day, today))
        if (!was || !change) continue
        found.set(t.id, change)
        if (change.kind === 'done') {
          // A review is held exactly as it was: the task itself isn't done.
          held.push({ task: t.status === 'done' ? { ...was, status: 'not_started' } : was, mode: 'done' })
        }
        // A reschedule that takes the row off the day on screen. Every other
        // change leaves it somewhere you can still see it, and the backlog
        // view has no day to fall off in the first place.
        else if (
          change.kind === 'reschedule' &&
          day &&
          onPlate(was, day, today) &&
          !onPlate(t, day, today)
        ) {
          held.push({ task: was, mode: 'away' })
        }
      }
      previous.current = new Map(next.map((t) => [t.id, t]))
      cacheTasks(next)
      // Anything the server is now reporting for itself has been handed over,
      // so the local copy standing in for it can go.
      clearSettled(new Set(next.map((t) => t.id)))
      // Captured before the state change, while the old layout is still on
      // screen - a reschedule or a recategorize moves the row to a new place
      // in the sort, and the glide needs where it used to be.
      const moves = [...found.values()].some(
        (c) => c.kind === 'reschedule' || c.kind === 'recategorize' || c.kind === 'undone',
      )
      if (moves) captureRows()
      // Merged rather than replaced: a second refresh landing mid-flight - a
      // typed entry, the planner - would otherwise drop a row out of the DOM
      // halfway through its own exit.
      setLeaving((current) => [
        ...current.filter((h) => !held.some((n) => n.task.id === h.task.id)),
        ...held,
      ])
      setTasks(next)
      if (found.size > 0) setChanges(found)
    },
    [captureRows],
  )

  // One timer for the whole batch: the markers only drive entrance animations,
  // so clearing them together can't interrupt anything mid-flight.
  useEffect(() => {
    if (changes.size === 0) return
    const t = setTimeout(() => setChanges(new Map()), CHANGE_MS)
    return () => clearTimeout(t)
  }, [changes])

  const refresh = useCallback(() => {
    listTasks().then(apply).catch(() => {})
  }, [apply])

  useEffect(() => {
    if (!mounted) return
    refresh()
    window.addEventListener('life-log-created', refresh)
    return () => window.removeEventListener('life-log-created', refresh)
  }, [mounted, refresh])

  const setStatus = async (t: TaskWithCheckpoints, status: TaskWithCheckpoints['status']) => {
    await withHistory(t, { status }, () => patchTask(t.id, { status }).then((r) => r.history))
    refresh()
  }

  const cycleStatus = (t: TaskWithCheckpoints) =>
    setStatus(t, t.status === 'not_started' ? 'in_progress' : t.status === 'in_progress' ? 'done' : 'not_started')

  // x from the keyboard means done, not "one step along the cycle" - and on
  // something already done, it takes it back.
  const toggleDone = (t: TaskWithCheckpoints) => setStatus(t, t.status === 'done' ? 'not_started' : 'done')

  const toggleCheckpoint = async (id: string, status: 'todo' | 'done') => {
    await patchCheckpoint(id, { status }).catch(() => {})
    refresh()
  }

  const remove = async (t: TaskWithCheckpoints) => {
    await withHistory(t, 'deleted', () => deleteTask(t.id))
    refresh()
  }

  // "exam" is a section, not a category - groupByCategory keys off is_exam
  // first, so patching only the category left anything the parser had flagged
  // as an exam stuck in that section wherever it was dropped. Dropping into
  // the section sets the flag (and keeps whatever category it already had);
  // dropping anywhere else clears it, which is also what takes its spaced
  // study checkpoints away.
  const moveToCategory = async (id: string, category: string) => {
    const patch = category === 'exam' ? { is_exam: true } : { category, is_exam: false }
    const t = tasks.find((x) => x.id === id)
    if (!t) return
    await withHistory(t, patch, () => patchTask(id, patch).then((r) => r.history))
    refresh()
  }

  const [dragOver, setDragOver] = useState<string | null>(null)

  // Substituted in place rather than appended: tasks sharing a due date are
  // ordered by their position in this array, so a held row pushed onto the end
  // visibly jumped down past its neighbours before it collapsed.
  // Sidequests read out of a typed entry and drawn before their write came
  // back. They live outside this tree - Home creates them - so they arrive
  // through a subscription rather than a prop.
  const [pending, setPending] = useState<TaskWithCheckpoints[]>(optimisticTasks)
  useEffect(() => subscribeOptimistic(() => setPending(optimisticTasks())), [])
  const allTasks = useMemo(() => {
    if (pending.length === 0) return tasks
    const have = new Set(tasks.map((t) => t.id))
    const extra = pending.filter((t) => !have.has(t.id))
    return extra.length === 0 ? tasks : [...tasks, ...extra]
  }, [tasks, pending])

  const openTasks = useMemo(() => {
    const held = new Map(leaving.map((h) => [h.task.id, h.task]))
    return allTasks
      .flatMap((t) => {
        const standIn = held.get(t.id)
        if (standIn) return [standIn]
        return t.status !== 'done' ? [t] : []
      })
      // The order the server sends is by due date, then age, and both views
      // below fall back on it. It has to be re-derived from the rows in hand
      // rather than trusted, because a held row carries the date it had before
      // the change: left in the server's order, a sidequest moved off today
      // jumped to wherever its new date put it and flew off from there.
      .sort((a, b) => {
        if (a.due_date !== b.due_date) {
          if (!a.due_date) return 1
          if (!b.due_date) return -1
          return a.due_date.localeCompare(b.due_date)
        }
        // The id is here to make the tie total. Two sidequests can share a due
        // date and a creation time, and the server is free to hand those back
        // in either order - which would be invisible, except that a held row
        // has to land in the same place two renders running.
        return a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)
      })
  }, [allTasks, leaving])
  const heldMode = useMemo(() => new Map(leaving.map((h) => [h.task.id, h.mode])), [leaving])
  const grouped = useMemo(() => groupByCategory(openTasks), [openTasks])
  const todayStr = dateToStr(new Date())
  useEffect(() => {
    rememberTaskDay(selected, todayStr)
  }, [selected, todayStr])
  // "today's plate" is the task's own due date or one of its spaced-review
  // checkpoints (7d/3d/1d out from an exam) coming due - not just tasks due
  // today themselves. Anything with such a date already behind us is overdue
  // and belongs on the same screen: a deadline you missed is still today's
  // problem, and hiding it here was the only place it could go unnoticed.
  const { overdue, dueOnDay, checkpointReasons } = useMemo(() => {
    const today = dateToStr(new Date())
    const day = selected ?? today
    const late: TaskWithCheckpoints[] = []
    const on: TaskWithCheckpoints[] = []
    const reasons = new Map<string, TaskCheckpoint>()
    for (const t of openTasks) {
      if (!onPlate(t, day, today)) continue
      // Overdue hangs off today only, which onPlate is already the rule for.
      // On a day you picked from the strip it would be a list of things that
      // have nothing to do with that day.
      if (plateDates(t).includes(day)) {
        on.push(t)
        // The heading above this list reads "due {day}", so a task that only
        // landed here via a spaced-review checkpoint (not its own due_date)
        // needs to say so on the row, or it looks like Oct 26 is the
        // deadline when the task card right below it says Oct 29.
        if (t.due_date !== day) {
          const cp = t.checkpoints.find((c) => c.status === 'todo' && c.due_date === day)
          if (cp) reasons.set(t.id, cp)
        }
      } else late.push(t)
    }
    return {
      overdue: late.sort((a, b) => oldestPlateDate(a).localeCompare(oldestPlateDate(b))),
      dueOnDay: on.sort((a, b) => (a.due_time ?? '99:99').localeCompare(b.due_time ?? '99:99')),
      checkpointReasons: reasons,
    }
  }, [openTasks, selected])
  const dayCounts = useMemo(
    () => buildDayCounts(openTasks, DUE_STRIP_DAYS_BEFORE, DUE_STRIP_DAYS_AFTER),
    [openTasks],
  )
  // The list under the strip is entirely different content on a different day,
  // so it arrives as one block rather than swapping in place. Same reasoning
  // as the timeline's day slide, including the important part: the class and
  // the key are set in the same handler as the day itself, so the animation is
  // committed in the render that first shows the rows it belongs to.
  const [showResolved, setShowResolved] = useState(false)
  const [view, setView] = useState<{ key: string; dir: 'left' | 'right' | 'in' }>({
    key: selected ?? 'all',
    dir: 'in',
  })
  const pick = (day: string | null) => {
    const next = selected === day ? null : day
    if (next === selected) return
    setView({
      key: next ?? 'all',
      dir: selected && next ? (next > selected ? 'right' : 'left') : 'in',
    })
    setSelected(next)
  }

  // g t and g d (keyboardNav.tsx) name a day outright, where pick toggles -
  // asking for today while already on it must not drop you on the backlog.
  // Kept in a ref so the listener isn't re-added on every render.
  const showDay = useRef((_: string | null) => {})
  showDay.current = (day) => {
    if (day === selected) return
    setView({ key: day ?? 'all', dir: selected && day ? (day > selected ? 'right' : 'left') : 'in' })
    setSelected(day)
  }
  useEffect(() => {
    const on = (e: Event) => showDay.current((e as CustomEvent<string | null>).detail)
    window.addEventListener('life-task-day', on)
    return () => window.removeEventListener('life-task-day', on)
  }, [])

  const resolvedTasks = useMemo(
    () =>
      tasks
        .filter((t) => t.status === 'done')
        .sort((a, b) => (b.completed_at ?? '').localeCompare(a.completed_at ?? '')),
    [tasks],
  )

  // The overdue heading is a section of its own, so moving your last late
  // sidequest forward took the row *and* seventy pixels of heading with it on
  // the frame the row finished leaving. Held through its own collapse, same
  // shape as the planner's overflow warning.
  const overdueRef = useRef<HTMLElement>(null)
  const [overdueShown, setOverdueShown] = useState(false)
  // The heading keeps the count it had. It is on screen for the length of the
  // collapse, and "overdue (0)" is not a thing anyone has ever been.
  const lastOverdue = useRef(0)
  if (overdue.length > 0) lastOverdue.current = overdue.length
  useEffect(() => {
    if (overdue.length > 0) {
      const el = overdueRef.current
      // A section caught mid-collapse is still carrying that animation, filled
      // forwards at zero height, and has to be let go of before it can show
      // anything again.
      if (el) {
        el.getAnimations().forEach((a) => a.cancel())
        el.style.overflow = ''
      }
      setOverdueShown(true)
      return
    }
    setOverdueShown((shown) => {
      if (shown) {
        collapseAndRemove(overdueRef.current, () => setOverdueShown(false), {
          ms: 240,
          easing: 'cubic-bezier(0.33, 1, 0.68, 1)',
        })
      }
      return shown
    })
  }, [overdue.length])

  if (!mounted) return null

  // One cascade for the whole panel rather than one per section. The count runs
  // straight down the list with the headings in it, so a category arrives and
  // its own sidequests fall in behind it before the next heading shows up -
  // counting per section landed every heading at once and then every row at
  // once. Read only by the assemble, and a plain counter rather than a
  // precomputed map because the order it wants is the order the JSX is in.
  let step = 0
  const at = () => step++

  return (
    <Panel closing={closing}>
      <header>
        <h1 className="brand">
          {/* Wrapped so the assemble can type it: the reveal's travel is a
              percentage of its own box, so it needs one the width of the word
              rather than of the header. */}
          <span className="brand-word">sidequests</span>
          <Quip domain="tasks" />
        </h1>
        <div className="header-nav">
          <button
            className={`guide-link today-filter-btn ${selected === todayStr ? 'active' : ''}`}
            onClick={() => pick(todayStr)}
          >
            today
          </button>
          <button className="guide-link refresh-btn" onClick={refresh}>
            ↻
          </button>
          <a className="guide-link" href="#/">
            back
          </a>
        </div>
      </header>

      <DueStrip
        days={dayCounts}
        todayIndex={DUE_STRIP_DAYS_BEFORE}
        selected={selected}
        onSelect={pick}
      />

      {/* Above the day's sections, exactly where you look before deciding what
          to start - but only once today is the day you've picked. A plan for a
          day you aren't in has no "now" to work forward from, and the default
          view isn't a day at all, it's the whole backlog. */}
      {selected === todayStr && (
        <DayPlanner date={todayStr} isToday tasks={tasks} onChanged={refresh} />
      )}

      <main className="list" ref={listRef}>
        {/* A drag cancelled with Esc leaves no dragleave behind, so the last
            highlight would sit there until the next drag. dragend bubbles from
            the row that started it. */}
        <div
          className={`task-list-view slide-${view.dir}`}
          key={view.key}
          onDragEnd={() => setDragOver(null)}
        >
        {selected ? (
          <>
            {(overdue.length > 0 || overdueShown) && (
              <section className="music-section task-section" ref={overdueRef} data-kb-section="overdue">
                <h2 className="section-title overdue-title" style={{ ['--i' as string]: at() }}>
                  overdue ({lastOverdue.current})
                </h2>
                {overdue.map((t) => (
                  <TaskRow
                    key={t.id}
                    task={t}
                    index={at()}
                    pending={isOptimistic(t.id)}
                    onCycle={() => void cycleStatus(t)} onDone={() => void toggleDone(t)}
                    onCheckpoint={toggleCheckpoint}
                    onDelete={() => void remove(t)}
                    onRefresh={refresh}
                    change={changes.get(t.id) ?? null}
                    leaving={heldMode.get(t.id) ?? null}
                    onLeft={() => setLeaving((l) => l.filter((h) => h.task.id !== t.id))}
                  />
                ))}
              </section>
            )}
            <section className="music-section task-section" data-kb-section="due">
              <h2 className="section-title" style={{ ['--i' as string]: at() }}>
                due {dueLabel(selected)}
              </h2>
              {dueOnDay.map((t) => (
                <TaskRow
                  key={t.id}
                  task={t}
                  index={at()}
                  pending={isOptimistic(t.id)}
                  onCycle={() => void cycleStatus(t)} onDone={() => void toggleDone(t)}
                  onCheckpoint={toggleCheckpoint}
                  onDelete={() => void remove(t)}
                  onRefresh={refresh}
                  change={changes.get(t.id) ?? null}
                  leaving={heldMode.get(t.id) ?? null}
                  onLeft={() => setLeaving((l) => l.filter((h) => h.task.id !== t.id))}
                  checkpointReason={checkpointReasons.get(t.id) ?? null}
                />
              ))}
              {dueOnDay.length === 0 && (
                <div className="empty">nothing due {dueLabel(selected)}</div>
              )}
            </section>
          </>
        ) : (
          Object.entries(grouped).map(([category, items]) => (
            <section
              key={category}
              className={`music-section task-section ${dragOver === category ? 'drag-over' : ''}`}
              data-kb-section={category}
              onDragOver={(e) => {
                e.preventDefault()
                if (dragOver !== category) setDragOver(category)
              }}
              // dragleave fires for every child the cursor crosses into as
              // well, and it bubbles, so the rows inside the section blinked
              // the highlight off and the next dragover turned it back on.
              // Only a leave we can watch land outside the section counts: a
              // null relatedTarget tells us nothing, and the dragend below is
              // the backstop for the case it really was the last one.
              onDragLeave={(e) => {
                const to = e.relatedTarget as Node | null
                if (!to || e.currentTarget.contains(to)) return
                setDragOver((c) => (c === category ? null : c))
              }}
              onDrop={(e) => {
                e.preventDefault()
                setDragOver(null)
                const id = e.dataTransfer.getData('text/plain')
                if (id) void moveToCategory(id, category)
              }}
            >
              <h2 className="section-title" style={{ ['--i' as string]: at() }}>
                {category}
              </h2>
              {items.map((t) => (
                <TaskRow
                  key={t.id}
                  task={t}
                  index={at()}
                  pending={isOptimistic(t.id)}
                  onCycle={() => void cycleStatus(t)} onDone={() => void toggleDone(t)}
                  onCheckpoint={toggleCheckpoint}
                  onDelete={() => void remove(t)}
                  onRefresh={refresh}
                  change={changes.get(t.id) ?? null}
                  leaving={heldMode.get(t.id) ?? null}
                  onLeft={() => setLeaving((l) => l.filter((h) => h.task.id !== t.id))}
                />
              ))}
            </section>
          ))
        )}
        {!selected && openTasks.length === 0 && <div className="empty">nothing due</div>}

        {!selected && resolvedTasks.length > 0 && (
          <div className="resolved-section">
            {/* A <details> here for the markup's sake, but its open and close
                are both instant - and this is a long list, so it snapped a
                screenful of rows into place. */}
            <button
              className="section-title resolved-summary"
              style={{ ['--i' as string]: at() }}
              onClick={() => setShowResolved((v) => !v)}
            >
              resolved ({resolvedTasks.length})
            </button>
            <Expand open={showResolved}>
              <div className="resolved-list" data-kb-section="resolved">
                {resolvedTasks.map((t) => (
                  <ResolvedRow key={t.id} task={t} onCycle={() => void cycleStatus(t)} onDone={() => void toggleDone(t)} onDelete={() => void remove(t)} />
                ))}
              </div>
            </Expand>
          </div>
        )}
        </div>
      </main>
    </Panel>
  )
}

function plateDates(t: TaskWithCheckpoints): string[] {
  const dates = t.checkpoints.filter((cp) => cp.status === 'todo').map((cp) => cp.due_date)
  if (t.due_date) dates.push(t.due_date)
  return dates
}

// Whether a sidequest shows up on the day you're looking at: one of its dates
// falls on that day, or - on today only - has already gone by, which is the
// overdue section. The day's two sections are built from this, and so is the
// question of whether a change has just taken a row off the screen.
function onPlate(t: TaskWithCheckpoints, day: string, today: string): boolean {
  const dates = plateDates(t)
  return dates.includes(day) || (day === today && dates.some((d) => d < today))
}

function oldestPlateDate(t: TaskWithCheckpoints): string {
  return plateDates(t).sort()[0] ?? ''
}

function groupByCategory(tasks: TaskWithCheckpoints[]): Record<string, TaskWithCheckpoints[]> {
  const groups: Record<string, TaskWithCheckpoints[]> = {}
  for (const t of tasks) {
    // is_exam is a real, LLM-validated flag; category is free text the LLM
    // picks loosely (often "homework" for schoolwork in general, exams
    // included). Group on is_exam first so exams always get their own
    // section instead of blending into whatever category string landed.
    const cat = t.is_exam ? 'exam' : t.category || 'other'
    if (!groups[cat]) groups[cat] = []
    groups[cat].push(t)
  }
  for (const items of Object.values(groups)) {
    items.sort((a, b) => {
      if (a.due_date === null) return 1
      if (b.due_date === null) return -1
      return a.due_date.localeCompare(b.due_date)
    })
  }
  return Object.fromEntries(
    Object.entries(groups).sort((a, b) => {
      if (a[0] === 'exam') return -1
      if (b[0] === 'exam') return 1
      return a[0].localeCompare(b[0])
    }),
  )
}

function buildDayCounts(
  tasks: TaskWithCheckpoints[],
  daysBefore: number,
  daysAfter: number,
): { date: string; count: number }[] {
  const today = new Date()
  const counts: Record<string, number> = {}
  for (let i = -daysBefore; i < daysAfter; i++) {
    const d = new Date(today)
    d.setDate(d.getDate() + i)
    const dateStr = dateToStr(d)
    counts[dateStr] = 0
  }
  for (const t of tasks) {
    if (t.due_date && counts[t.due_date] !== undefined) counts[t.due_date]++
    for (const cp of t.checkpoints) {
      if (cp.status === 'todo' && counts[cp.due_date] !== undefined) counts[cp.due_date]++
    }
  }
  return Object.entries(counts).map(([date, count]) => ({ date, count }))
}

function dateToStr(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function shortDayLabel(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00')
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  return days[d.getDay()]
}

function dayOfMonth(dateStr: string): number {
  return new Date(dateStr + 'T00:00').getDate()
}

export function formatEffort(minutes: number): string {
  if (minutes < 60) return `${minutes}m`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m === 0 ? `${h}h` : `${h}h${m}`
}

// Deliberately forgiving, because this is a box you type into in a hurry:
// "90", "90m", "1.5h", "1h30", "2 hours" all mean what they look like. A bare
// number is minutes, which is the only reading that makes sense in a field
// labelled with a duration.
function parseEffort(text: string): number | null {
  const s = text.trim().toLowerCase()
  if (!s) return null
  const compact = s.match(/^(\d+)\s*h\s*(\d+)\s*m?$/)
  if (compact) return Number(compact[1]) * 60 + Number(compact[2])
  const single = s.match(/^(\d+(?:\.\d+)?)\s*([a-z]*)$/)
  if (!single) return null
  const n = Number(single[1])
  const unit = single[2]
  if (unit.startsWith('h')) return Math.round(n * 60)
  if (unit === '' || unit === 'm' || unit.startsWith('min')) return Math.round(n)
  return null
}

function formatDueTime(timeStr: string): string {
  return new Date(`2000-01-01T${timeStr}`)
    .toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    .toLowerCase()
    .replace(' ', '')
}

// How many extra days are laid down to the left of the strip for the assemble
// to travel over, and how long it stays there. The strip only reaches five days
// into the past, which is a hundred and fifty pixels - nothing to scroll. These
// are borrowed for the run and taken away again the moment it stops.
const RUNWAY_DAYS = 42

// Where the strip has to be scrolled to for today to sit at its left edge.
// Measured off the rects rather than offsetLeft, which is the trap here: the
// strip is not positioned, so a column's offsetParent is the *panel*, and the
// number came back 24px large - the panel's own padding - and the strip landed
// a sliver past the day it was aiming at.
function todayScroll(strip: HTMLElement, today: HTMLElement): number {
  return strip.scrollLeft + (today.getBoundingClientRect().left - strip.getBoundingClientRect().left)
}

function DueStrip({
  days,
  todayIndex,
  selected,
  onSelect,
}: {
  days: { date: string; count: number }[]
  todayIndex: number
  selected: string | null
  onSelect: (date: string) => void
}) {
  const max = Math.max(1, ...days.map((d) => d.count))
  const todayRef = useRef<HTMLButtonElement>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const [runway, setRunway] = useState(0)

  // The strip spans a couple weeks each side of today so it scrolls left
  // (past) and right (future), but should still open with today in view
  // instead of the earliest past day.
  useEffect(() => {
    todayRef.current?.scrollIntoView({ inline: 'start', block: 'nearest' })
  }, [])

  // The assemble's strip run. The days to the left are real columns, laid down
  // so there is something to travel over, and the scroll itself is by hand -
  // a transform would have been a picture of scrolling rather than the thing,
  // and it could not land on a column. When it stops, the borrowed days go and
  // the scroll is re-pinned to today: today is at the left edge either way, so
  // taking them away moves nothing.
  useEffect(() => {
    const begin = () => {
      const elapsed = assembleElapsed()
      if (elapsed === null || elapsed > STRIP_START_MS) return
      setRunway(RUNWAY_DAYS)
      const startIn = STRIP_START_MS - elapsed
      const go = window.setTimeout(() => {
        const strip = stripRef.current
        const today = todayRef.current
        if (!strip || !today) return setRunway(0)
        const to = todayScroll(strip, today)
        strip.scrollLeft = 0
        const t0 = performance.now()
        const step = () => {
          const p = Math.min(1, (performance.now() - t0) / STRIP_RUN_MS)
          // Thrown, then friction: all of the speed is at the start and it
          // runs out on its own. Nothing here is at a constant rate.
          strip.scrollLeft = to * (1 - Math.pow(1 - p, 3))
          if (p < 1) requestAnimationFrame(step)
          else setRunway(0)
        }
        requestAnimationFrame(step)
      }, startIn)
      return () => window.clearTimeout(go)
    }
    const stop = begin()
    window.addEventListener('life-assemble', begin)
    return () => {
      stop?.()
      window.removeEventListener('life-assemble', begin)
    }
  }, [])

  // Re-pinned after the borrowed days leave, in the layout effect so it lands
  // in the same frame they do and there is nothing to see.
  useLayoutEffect(() => {
    if (runway !== 0) return
    const strip = stripRef.current
    const today = todayRef.current
    if (strip && today) strip.scrollLeft = todayScroll(strip, today)
  }, [runway])

  const runwayDays = useMemo(() => {
    if (runway === 0) return []
    const first = new Date(`${days[0].date}T00:00:00`)
    return Array.from({ length: runway }, (_, i) => {
      const d = new Date(first)
      d.setDate(d.getDate() - (runway - i))
      return dateToStr(d)
    })
  }, [runway, days])

  return (
    <div className="due-strip" ref={stripRef}>
      {runwayDays.map((date) => (
        <div key={`runway-${date}`} className="due-col runway" aria-hidden="true">
          <span className="due-count" />
          <div className="due-bar" style={{ height: '0%' }} />
          <span className="due-label">{shortDayLabel(date)}</span>
          <span className="due-date">{dayOfMonth(date)}</span>
        </div>
      ))}
      {days.map((d, i) => (
        <button
          key={d.date}
          ref={i === todayIndex ? todayRef : undefined}
          className={`due-col ${i === todayIndex ? 'today' : ''} ${d.date === selected ? 'selected' : ''}`}
          title={d.date}
          onClick={() => onSelect(d.date)}
        >
          <span className="due-count">{d.count || ''}</span>
          <div className="due-bar" style={{ height: `${(d.count / max) * 100}%` }} />
          <span className="due-label">{shortDayLabel(d.date)}</span>
          <span className="due-date">{dayOfMonth(d.date)}</span>
        </button>
      ))}
    </div>
  )
}

function AddCheckpointPill({ taskId, onRefresh }: { taskId: string; onRefresh: () => void }) {
  const [draft, setDraft] = useState<string | null>(null)

  const commit = async () => {
    const offset = Number(draft)
    setDraft(null)
    if (!Number.isInteger(offset) || offset < 1 || offset > 90) return
    await createCheckpoint(taskId, offset).catch(() => {})
    onRefresh()
  }

  if (draft !== null) {
    return (
      <input
        className="checkpoint-pill-input"
        autoFocus
        placeholder="d"
        value={draft}
        onChange={(e) => setDraft(e.target.value.replace(/\D/g, '').slice(0, 2))}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') setDraft(null)
        }}
      />
    )
  }

  return (
    <button
      className="checkpoint-pill add"
      title="add a study reminder"
      onClick={() => setDraft('')}
    >
      +
    </button>
  )
}

function CheckpointPill({
  cp,
  onToggle,
  onRefresh,
}: {
  cp: TaskCheckpoint
  onToggle: (next: 'todo' | 'done') => void
  onRefresh: () => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  // One click toggles and two edit the offset, so the toggle has to wait long
  // enough to find out which it was - React fires onClick twice before
  // onDoubleClick, which would otherwise flip the checkpoint and flip it back.
  const clickTimer = useRef<number | null>(null)
  useEffect(() => () => window.clearTimeout(clickTimer.current ?? undefined), [])
  // The toggle is a PATCH and then a refetch of the whole list, so the pill
  // shows where it is going straight away and lets the server catch up. If the
  // write fails nothing ever arrives to match, and it falls back after a while.
  const [optimistic, setOptimistic] = useState<'todo' | 'done' | null>(null)
  const [flip, setFlip] = useState<'cp-check' | 'cp-uncheck' | null>(null)
  useEffect(() => {
    if (optimistic === null) return
    if (cp.status === optimistic) {
      setOptimistic(null)
      return
    }
    const t = window.setTimeout(() => setOptimistic(null), 6000)
    return () => window.clearTimeout(t)
  }, [cp.status, optimistic])
  const status = optimistic ?? cp.status

  const commit = async () => {
    const offset = Number(draft)
    setDraft(null)
    if (!Number.isInteger(offset) || offset < 1 || offset > 90 || offset === cp.offset_days) return
    await patchCheckpoint(cp.id, { offset_days: offset }).catch(() => {})
    onRefresh()
  }

  if (draft !== null) {
    return (
      <input
        className="checkpoint-pill-input"
        autoFocus
        value={draft}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setDraft(e.target.value.replace(/\D/g, '').slice(0, 2))}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') setDraft(null)
        }}
      />
    )
  }

  return (
    <button
      className={`checkpoint-pill ${status} ${status === 'todo' && daysUntil(cp.due_date) <= 0 ? 'due' : ''} ${flip ?? ''}`}
      title="double-click to change how many days out"
      onAnimationEnd={() => setFlip(null)}
      onClick={() => {
        if (clickTimer.current !== null) return
        clickTimer.current = window.setTimeout(() => {
          clickTimer.current = null
          const next = status === 'todo' ? 'done' : 'todo'
          setOptimistic(next)
          setFlip(next === 'done' ? 'cp-check' : 'cp-uncheck')
          onToggle(next)
        }, 220)
      }}
      onDoubleClick={() => {
        window.clearTimeout(clickTimer.current ?? undefined)
        clickTimer.current = null
        setDraft(String(cp.offset_days))
      }}
    >
      {cp.offset_days}d
    </button>
  )
}

// Sits next to the title in the expanded card. The estimate matters because
// the day plan builds its blocks out of it - a sidequest with no estimate gets
// a flat thirty minutes, which is how the plan ended up scheduling three hours
// of research into half an hour.
function EffortPill({ task, onRefresh }: { task: TaskWithCheckpoints; onRefresh: () => void }) {
  const [draft, setDraft] = useState<string | null>(null)

  const commit = async (raw: string | null) => {
    setDraft(null)
    if (raw === null) return
    const next = raw.trim() === '' ? null : parseEffort(raw)
    // Something typed that isn't a duration leaves the estimate alone rather
    // than silently wiping it.
    if (raw.trim() !== '' && next === null) return
    if (next === task.effort_minutes) return
    // Emptying the box takes the estimate off; the patch COALESCEs, so
    // clearing needs its own flag rather than a null.
    const patch = next === null ? { clear_effort: true } : { effort_minutes: next }
    await patchTask(task.id, patch).catch(() => {})
    onRefresh()
  }

  if (draft !== null) {
    return (
      <input
        className="effort-pill-input"
        autoFocus
        placeholder="1h30"
        value={draft}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={(e) => void commit(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur()
          if (e.key === 'Escape') setDraft(null)
        }}
      />
    )
  }

  return (
    <button
      className={`effort-pill ${task.effort_minutes ? 'set' : ''}`}
      title="how long you think this takes - the day plan uses it"
      onClick={() => setDraft(task.effort_minutes ? formatEffort(task.effort_minutes) : '')}
    >
      {task.effort_minutes ? formatEffort(task.effort_minutes) : '+ time'}
    </button>
  )
}

function TaskRow({
  task,
  index = 0,
  pending = false,
  onCycle,
  onDone,
  onCheckpoint,
  onDelete,
  onRefresh,
  change,
  leaving,
  onLeft,
  checkpointReason = null,
}: {
  task: TaskWithCheckpoints
  // Place in the list, read only by the assemble cascade in styles.css.
  index?: number
  // Drawn from a local parse, with no row on the server yet. It reads exactly
  // like any other sidequest; it just can't be acted on for the second or so
  // before its write lands, because there is no id to act against.
  pending?: boolean
  onCycle: () => void
  onDone: () => void
  onCheckpoint: (id: string, status: 'todo' | 'done') => void
  onDelete: () => void
  onRefresh: () => void
  change: TaskChange | null
  leaving: 'done' | 'away' | null
  onLeft: () => void
  // Set when this row only appears in the selected day's list because a
  // spaced-review checkpoint falls here, not the task's own due date - the
  // section heading above still reads "due {day}", so the row has to say
  // why it's on the plate or the real due date in task-due reads as wrong.
  checkpointReason?: TaskCheckpoint | null
}) {
  // A row on its way off the day is the copy from before the change, so its
  // reschedule marker would roll the old date up against itself. It is leaving
  // - where it landed is a matter for the day it landed on.
  const marker = leaving === 'away' ? null : change
  const isOverdue = task.due_date && task.due_date < dateToStr(new Date())
  const isSoon = !isOverdue && task.due_date && daysUntil(task.due_date) <= 2
  // Every line, not just the most recent one. A note builds up as you check in
  // on something, and the earlier lines are the part you'd want back.
  const noteLines = (task.note ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const [expanded, setExpanded] = useState(false)
  const [sessions, setSessions] = useState<FocusSession[] | null>(null)
  const [dragging, setDragging] = useState(false)
  const ghostRef = useRef<HTMLElement | null>(null)
  const [noteDraft, setNoteDraft] = useState(task.note ?? '')
  const [titleDraft, setTitleDraft] = useState(task.title)
  const wrapRef = useRef<HTMLDivElement>(null)
  const noteFieldRef = useRef<HTMLTextAreaElement>(null)
  useKbAction(wrapRef, 'done', onDone)

  // Grows with the text rather than needing a drag - same pattern as the
  // daily-notes field. This has to be a layout effect, not a plain one:
  // <Expand> measures its own height in a plain effect that also depends on
  // `children` (a new node every keystroke), and effects fire parent-last,
  // so on a shared commit its measurement would otherwise land before this
  // resize did and cap the box at the pre-grow height every time.
  useLayoutEffect(() => {
    const el = noteFieldRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [noteDraft, expanded])

  // Keyed to the hold rather than to the change, so it runs on the one render
  // where the hold begins - the change marker is cleared on a timer of its own
  // and would otherwise send the row off a second time.
  useEffect(() => {
    if (leaving === 'away') flingOut(wrapRef.current, onLeft)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaving])

  // A sidequest that has just been typed. It arrives without going through
  // the diff at all - it comes from the local parse, not from a fetch - so it
  // opens itself rather than shoving the rows below it down in one frame.
  useEffect(() => {
    if (pending) unfold(wrapRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Both of these need a measured height - `auto` is not animatable - so they
  // run from here rather than as CSS on the row.
  useEffect(() => {
    if (change?.kind === 'undone') {
      unfold(wrapRef.current)
      return
    }
    if (change?.kind !== 'done') return
    strikeOut(wrapRef.current, onLeft)
    // onLeft is a fresh closure every render and re-running this would restart
    // the sweep; the marker changing is the only thing that should trigger it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [change])

  // Re-sync when the task changes underneath (a typed entry appended a line,
  // or the same note was edited from the timeline row), but never while it's
  // focused - that would yank the text out from under the cursor.
  useEffect(() => {
    setNoteDraft((d) => (d === '' || document.activeElement?.tagName !== 'TEXTAREA' ? task.note ?? '' : d))
  }, [task.note])

  useEffect(() => {
    setTitleDraft((d) => (document.activeElement?.tagName !== 'INPUT' ? task.title : d))
  }, [task.title])

  const saveNote = async () => {
    const next = noteDraft.trim()
    if (next === (task.note ?? '')) return
    await withHistory(task, { note: next || null }, () => patchTask(task.id, { note: next }).then((r) => r.history))
    onRefresh()
  }

  // A sidequest with no name can't be found again, so an emptied box reverts
  // rather than saving.
  const saveTitle = async () => {
    const next = titleDraft.trim()
    if (!next) {
      setTitleDraft(task.title)
      return
    }
    if (next === task.title) return
    await withHistory(task, { title: next }, () => patchTask(task.id, { title: next }).then((r) => r.history))
    onRefresh()
  }

  const toggle = () => {
    const next = !expanded
    setExpanded(next)
    if (next && sessions === null) {
      listTaskFocusSessions(task.id).then(setSessions).catch(() => setSessions([]))
    }
  }

  return (
    <div
      className={`task-row-wrap ${expanded ? 'open' : ''} ${pending ? 'unsent' : ''} ${
        marker ? `did-${marker.kind}` : ''
      }`}
      ref={wrapRef}
      data-flip-id={task.id}
      // Neither a row still waiting on its write nor one on its way out has
      // anything a key could act on.
      data-kb-item={pending || leaving ? undefined : ''}
      data-kb-expanded={expanded || undefined}
      style={{ ['--i' as string]: index }}
    >
      <div
        className={`task-row ${dragging ? 'dragging' : ''}`}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData('text/plain', task.id)
          e.dataTransfer.effectAllowed = 'move'
          setDragging(true)
          // The browser's own drag image comes back blank inside .side-panel,
          // whose panel-in animation puts the subtree on its own compositing
          // layer. Handing it an explicit off-screen clone sidesteps the
          // snapshot heuristic entirely, so the row tracks the cursor again.
          const row = e.currentTarget
          const rect = row.getBoundingClientRect()
          const ghost = row.cloneNode(true) as HTMLElement
          ghost.style.position = 'fixed'
          ghost.style.top = '-1000px'
          ghost.style.left = '0'
          ghost.style.width = `${rect.width}px`
          ghost.style.background = 'var(--bg)'
          ghost.style.pointerEvents = 'none'
          document.body.appendChild(ghost)
          ghostRef.current = ghost
          e.dataTransfer.setDragImage(ghost, e.clientX - rect.left, e.clientY - rect.top)
        }}
        onDragEnd={() => {
          setDragging(false)
          ghostRef.current?.remove()
          ghostRef.current = null
        }}
      >
        <button className={`task-status ${task.status}`} onClick={onCycle}>
          {task.status === 'done' ? '✓' : task.status === 'in_progress' ? '→' : '○'}
        </button>
        <div className="task-main" onClick={toggle} data-kb-open="">
          <div className="task-title">{task.title}</div>
          {task.due_date && (
            <div
              className={`task-due ${isOverdue ? 'overdue' : isSoon ? 'soon' : ''}`}
              title={task.due_date}
            >
              {/* Both dates are on screen at once mid-roll, the old one
                  leaving upward and the new one arriving from below, so the
                  clip has to come from the wrapper rather than either span. */}
              <span className="task-due-now">
                {dueLabel(task.due_date)}
                {task.due_time && ` · ${formatDueTime(task.due_time)}`}
              </span>
              {marker?.kind === 'reschedule' && marker.from && (
                <span className="task-due-was" aria-hidden="true">
                  {dueLabel(marker.from)}
                </span>
              )}
            </div>
          )}
          {checkpointReason && (
            <div
              className="task-checkpoint-reason"
              title={`due date is still ${dueLabel(task.due_date!)} - this is its ${checkpointReason.offset_days}d review checkpoint`}
            >
              {checkpointReason.offset_days}d review
            </div>
          )}
          {task.effort_minutes && (
            <div className="task-effort">{formatEffort(task.effort_minutes)}</div>
          )}
        </div>
        {task.is_exam && task.due_date && (
          <div className="checkpoints">
            {task.checkpoints.map((cp) => (
              <CheckpointPill
                key={cp.id}
                cp={cp}
                onToggle={(next) => onCheckpoint(cp.id, next)}
                onRefresh={onRefresh}
              />
            ))}
            <AddCheckpointPill taskId={task.id} onRefresh={onRefresh} />
          </div>
        )}
        <a
          className="task-focus"
          href={`#/focus?task=${task.id}`}
          aria-label="clarity session for this sidequest"
          data-kb-focus=""
        >
          ▷
        </a>
        <button className="delete-btn" onClick={onDelete}>
          ✕
        </button>
        {noteLines.length > 0 && (
          <div className="task-note" onClick={toggle}>
            {noteLines.map((line, i) => (
              <span key={i}>{line}</span>
            ))}
          </div>
        )}
      </div>
      <Expand open={expanded}>
        <div className="task-note-edit">
          <div className="task-title-row">
            <input
              className="task-title-input"
              value={titleDraft}
              placeholder="title"
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={() => void saveTitle()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
                if (e.key === 'Escape') {
                  setTitleDraft(task.title)
                  e.currentTarget.blur()
                }
              }}
            />
            <EffortPill task={task} onRefresh={onRefresh} />
          </div>
          <textarea
            ref={noteFieldRef}
            rows={2}
            value={noteDraft}
            placeholder="note"
            onChange={(e) => setNoteDraft(e.target.value)}
            onBlur={() => void saveNote()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.blur()
            }}
          />
          {noteDraft !== (task.note ?? '') && <span className="task-note-hint">unsaved</span>}
          <button
            className={`filter task-public ${task.public ? 'active' : ''}`}
            aria-pressed={task.public}
            title={task.public ? 'anyone can see this one' : 'only you can see this one'}
            onClick={() => void patchTask(task.id, { public: !task.public }).catch(() => {}).then(onRefresh)}
          >
            {task.public ? 'public' : 'private'}
          </button>
        </div>
        {task.is_exam && task.checkpoints.length > 0 && (
          <div className="task-checkpoint-dates">
            {/* The checkpoints a task actually has, not the 7/3/1 it was born
                with: one made after its own mark never exists, and offsets are
                editable, so a fixed list invents rows that aren't there. */}
            {[...task.checkpoints]
              .sort((a, b) => b.offset_days - a.offset_days)
              .map((cp) => {
                const isDue = cp.status === 'todo' && daysUntil(cp.due_date) <= 0
                return (
                  <div key={cp.id} className={`checkpoint-date-row ${isDue ? 'due' : ''} ${cp.status}`}>
                    <span className="checkpoint-date-label">{cp.offset_days}d</span>
                    <span className="checkpoint-date-value" title={cp.due_date}>
                      {cp.status === 'done' ? dayLabel(cp.due_date) : dueLabel(cp.due_date)}
                    </span>
                    {cp.status === 'done' && <span>✓</span>}
                    <button
                      className="checkpoint-date-remove"
                      title="remove this reminder"
                      onClick={() => void deleteCheckpoint(cp.id).catch(() => {}).then(onRefresh)}
                    >
                      ✕
                    </button>
                  </div>
                )
              })}
          </div>
        )}
        {sessions !== null && (
          <div className="task-sessions">
            {sessions.length === 0 && <div className="task-session-empty">no clarity sessions yet</div>}
            {sessions.length > 1 && (
              <div className="task-session-total">
                {sessions.reduce((sum, s) => sum + (s.actual_minutes ?? 0), 0)}m across{' '}
                {sessions.length} sessions
              </div>
            )}
            {sessions.map((s) => (
              <div key={s.id} className="task-session">
                <button
                  className="session-delete"
                  aria-label="remove this clarity session"
                  onClick={() => {
                    setSessions((cur) => (cur ?? []).filter((x) => x.id !== s.id))
                    deleteFocusSession(s.id).catch(() => {
                      listTaskFocusSessions(task.id).then(setSessions).catch(() => {})
                    })
                  }}
                >
                  ✕
                </button>
                <span>{s.started_at.slice(5, 10)}</span>
                <span>
                  {s.actual_minutes ?? 0} / {s.planned_minutes}m
                </span>
                <span className={s.completed ? 'done' : 'stopped'}>{s.completed ? '✓' : '⊘'}</span>
              </div>
            ))}
          </div>
        )}
      </Expand>
    </div>
  )
}

function ResolvedRow({
  task,
  onCycle,
  onDone,
  onDelete,
}: {
  task: TaskWithCheckpoints
  // Place in the list, read only by the assemble cascade in styles.css.
  index?: number
  // Drawn from a local parse, with no row on the server yet. It reads exactly
  // like any other sidequest; it just can't be acted on for the second or so
  // before its write lands, because there is no id to act against.
  pending?: boolean
  onCycle: () => void
  onDone: () => void
  onDelete: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useKbAction(ref, 'done', onDone)
  return (
    <div className="resolved-row" ref={ref} data-kb-item="">
      <div className="task-row">
        <button className={`task-status ${task.status}`} onClick={onCycle}>
          ✓
        </button>
        <div className="task-main">
          <div className="task-title">{task.title}</div>
          {task.due_date && (
            <div className="task-due" title={task.due_date}>
              {dayLabel(task.due_date)}
              {task.due_time && ` · ${formatDueTime(task.due_time)}`}
            </div>
          )}
        </div>
        <button className="delete-btn" onClick={onDelete}>
          ✕
        </button>
      </div>
      <span className={`badge resolved-tag ${task.is_exam ? 'exam' : 'task'}`}>
        {task.is_exam ? 'exam' : task.category}
      </span>
    </div>
  )
}

function daysUntil(dateStr: string): number {
  const d = new Date(dateStr + 'T00:00')
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  return Math.ceil((d.getTime() - today.getTime()) / (1000 * 60 * 60 * 24))
}

