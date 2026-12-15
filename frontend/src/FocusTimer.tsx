import { useEffect, useState } from 'react'
import { listCadences, listTasks, logFocusSession } from './api'
import { lastPanel } from './lastPanel'
import type { Cadence, TaskWithCheckpoints } from './types'
import {
  beginFocusSession,
  countedSeconds,
  extendFocus,
  getFocusSession,
  remainingSeconds,
  stopFocusSession,
  toggleFocusAfk,
  toggleFocusPause,
  type ActiveFocusSession,
  type FocusSummary,
} from './focusEngine'

const PRESETS = [25, 30, 45, 60]
const NEW_TASK = '__new__'

function mmss(totalSeconds: number): string {
  const s = Math.max(0, Math.round(totalSeconds))
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

// A block in the day plan already knows what it is and how long it runs, so
// its play button hands both over and asks for the timer to be running by the
// time the page arrives. The sidequest panel's play button deliberately does
// not: a sidequest's estimate is the whole job, not one sitting at it.
function focusParams(): { task: string; minutes: number | null; autostart: boolean } {
  const q = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
  const m = Number(q.get('minutes'))
  return {
    task: q.get('task') ?? '',
    minutes: Number.isFinite(m) && m > 0 ? Math.min(Math.round(m), 600) : null,
    autostart: q.get('start') === '1',
  }
}

export function FocusTimer() {
  const [tasks, setTasks] = useState<TaskWithCheckpoints[]>([])
  const [cadences, setCadences] = useState<Cadence[]>([])
  const [target, setTarget] = useState<'task' | 'cadence'>('task')
  const [mode, setMode] = useState<'setup' | 'running' | 'done'>('setup')
  const [taskId, setTaskId] = useState<string>(NEW_TASK)
  const [cadenceId, setCadenceId] = useState<string>('')
  const [newTitle, setNewTitle] = useState('')
  const [minutes, setMinutes] = useState(25)
  const [custom, setCustom] = useState('')
  const [active, setActive] = useState<ActiveFocusSession | null>(null)
  const [remaining, setRemaining] = useState(0)
  const [summary, setSummary] = useState<FocusSummary | null>(null)
  const [error, setError] = useState('')
  const [confirmingStop, setConfirmingStop] = useState(false)
  // Manual mode: log a session that already happened instead of running the
  // timer. Same target pickers and minutes; the only extra is when it started
  // (blank means it just ended).
  const [manual, setManual] = useState(false)
  const [startedAt, setStartedAt] = useState('')
  const [savingManual, setSavingManual] = useState(false)
  // Set once, by the effect above, when the URL asked for a running timer. Held
  // rather than started inline because the task list has to have resolved
  // first, and cleared immediately so a re-render can't start a second one.
  const [pending, setPending] = useState<{ taskId: string; minutes: number } | null>(null)

  useEffect(() => {
    const wanted = focusParams()
    if (wanted.minutes !== null) {
      setMinutes(wanted.minutes)
      // Anything that isn't one of the presets has to show up in the custom
      // box, or the page claims a length none of its controls agree with.
      if (!PRESETS.includes(wanted.minutes)) setCustom(String(wanted.minutes))
    }
    listTasks()
      .then((all) => {
        const open = all.filter((t) => t.status !== 'done')
        setTasks(all)
        const pre = wanted.task
        if (pre && open.some((t) => t.id === pre)) {
          setTaskId(pre)
          if (wanted.autostart) setPending({ taskId: pre, minutes: wanted.minutes ?? 25 })
        } else if (open.length > 0) setTaskId(open[0].id)
      })
      .catch(() => {})
    listCadences()
      .then((all) => {
        setCadences(all)
        if (all.length > 0) setCadenceId(all[0].id)
      })
      .catch(() => {})
  }, [])

  // A session already running (started here, or from the pill after
  // navigating away and back) should land on the running view, not setup.
  useEffect(() => {
    const s = getFocusSession()
    if (s) {
      setActive(s)
      setRemaining(remainingSeconds(s))
      setMode('running')
    }

    const onChange = (e: Event) => {
      const { session, summary: done } = (
        e as CustomEvent<{ session: ActiveFocusSession | null; summary: FocusSummary | null }>
      ).detail
      if (done) {
        setSummary(done)
        setMode('done')
        return
      }
      if (session) {
        setActive(session)
        setRemaining(remainingSeconds(session))
        setMode('running')
      }
    }
    window.addEventListener('life-focus-changed', onChange)
    return () => window.removeEventListener('life-focus-changed', onChange)
  }, [])

  // Mirrors the countdown into the browser tab title while this page is open.
  useEffect(() => {
    document.title =
      mode === 'running' && active
        ? active.pausedAtMs !== null
          ? `⏸ ${active.title}`
          : `${mmss(remaining)} · ${active.title}`
        : 'life'
  }, [mode, active, remaining])

  useEffect(() => () => {
    document.title = 'life'
  }, [])

  const startWith = async (body: Parameters<typeof beginFocusSession>[0]) => {
    setError('')
    try {
      const s = await beginFocusSession(body)
      setActive(s)
      setRemaining(remainingSeconds(s))
      setMode('running')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'could not start')
    }
  }

  const start = () =>
    startWith(
      target === 'cadence'
        ? { cadence_id: cadenceId, planned_minutes: minutes }
        : taskId === NEW_TASK
          ? { new_task: { title: newTitle.trim() }, planned_minutes: minutes }
          : { task_id: taskId, planned_minutes: minutes },
    )

  const logManual = async () => {
    if (savingManual) return
    setError('')
    setSavingManual(true)
    try {
      const saved = await logFocusSession({
        ...(target === 'cadence'
          ? { cadence_id: cadenceId }
          : taskId === NEW_TASK
            ? { label: newTitle.trim() }
            : { task_id: taskId }),
        minutes: manualMinutes,
        ...(startedAt ? { started_at: new Date(startedAt).toISOString() } : {}),
      })
      window.dispatchEvent(new Event('life-log-created'))
      if (!getFocusSession()) {
        setSummary({ title: saved.title, planned: saved.planned_minutes, actual: saved.actual_minutes ?? 0, completed: saved.completed })
        setMode('done')
      }
      setStartedAt('')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'could not log it')
    } finally {
      setSavingManual(false)
    }
  }

  useEffect(() => {
    if (!pending || mode !== 'setup') return
    setPending(null)
    void startWith({ task_id: pending.taskId, planned_minutes: pending.minutes })
    // startWith is stable enough for this - it only ever runs on the one
    // pending value the URL set, which is cleared on the line above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending, mode])

  const reset = () => {
    setSummary(null)
    setActive(null)
    setMode('setup')
  }

  const canStart =
    target === 'cadence'
      ? cadenceId.length > 0
      : taskId === NEW_TASK
        ? newTitle.trim().length > 0
        : taskId.length > 0

  const manualMinutes = custom === '' ? minutes : Number(custom)
  const validManualMinutes = Number.isInteger(manualMinutes) && manualMinutes >= 1 && manualMinutes <= 600
  const paused = active !== null && active.pausedAtMs !== null
  const afk = active !== null && active.afkAtMs !== null

  return (
    <div className="app">
      <header>
        <h1 className="brand">clarity</h1>
        <div className="header-nav">
          <a className="guide-link" href="#/focus/all">
            stats
          </a>
          <a className="guide-link" href={lastPanel()}>
            back
          </a>
        </div>
      </header>

      {mode === 'setup' && (
        <div className="focus-setup focus-view">
          <div className="focus-block">
            <span className="daily-label">focus on</span>
            <div className="status-buttons">
              <button
                className={`filter ${target === 'task' ? 'active' : ''}`}
                onClick={() => setTarget('task')}
              >
                sidequest
              </button>
              <button
                className={`filter ${target === 'cadence' ? 'active' : ''}`}
                onClick={() => setTarget('cadence')}
                disabled={cadences.length === 0}
              >
                cadence
              </button>
            </div>
          </div>

          {target === 'task' ? (
            <>
              <label className="focus-block">
                <span className="daily-label">sidequest</span>
                <select className="focus-select" value={taskId} onChange={(e) => setTaskId(e.target.value)}>
                  {tasks.filter((t) => manual || t.status !== 'done').map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title}
                    </option>
                  ))}
                  <option value={NEW_TASK}>{manual ? 'custom label…' : '+ new sidequest…'}</option>
                </select>
              </label>

              {taskId === NEW_TASK && (
                <input
                  className="entry-input"
                  value={newTitle}
                  onChange={(e) => setNewTitle(e.target.value)}
                  aria-label={manual ? 'focus label' : 'new sidequest title'}
                  placeholder={manual ? 'what did you work on?' : 'new sidequest title'}
                  autoFocus
                />
              )}
            </>
          ) : (
            <label className="focus-block">
              <span className="daily-label">cadence</span>
              <select className="focus-select" value={cadenceId} onChange={(e) => setCadenceId(e.target.value)}>
                {cadences.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="focus-block">
            <span className="daily-label">minutes</span>
            <div className="status-buttons">
              {PRESETS.map((m) => (
                <button
                  key={m}
                  className={`filter ${minutes === m && custom === '' ? 'active' : ''}`}
                  onClick={() => {
                    setMinutes(m)
                    setCustom('')
                  }}
                >
                  {m}
                </button>
              ))}
              <input
                className="focus-custom"
                inputMode="numeric"
                value={custom}
                placeholder="custom"
                onChange={(e) => {
                  setCustom(e.target.value)
                  const n = Number(e.target.value)
                  if (n > 0) setMinutes(Math.min(n, 600))
                }}
              />
            </div>
          </div>

          {manual && (
            <label className="focus-block">
              <span className="daily-label">start time (optional, defaults to ending now)</span>
              <input
                className="entry-input"
                type="datetime-local"
                value={startedAt}
                onChange={(e) => setStartedAt(e.target.value)}
              />
            </label>
          )}

          {error && <div className="focus-error" role="alert">{error}</div>}
          <button
            className="focus-start"
            onClick={() => void (manual ? logManual() : start())}
            disabled={!canStart || savingManual || (manual && !validManualMinutes)}
          >
            {manual ? (savingManual ? 'saving…' : validManualMinutes ? `log ${manualMinutes}m` : 'enter 1–600 minutes') : `start ${minutes}m`}
          </button>
          <button className="filter" style={{ alignSelf: 'flex-start' }} disabled={savingManual} onClick={() => {
            if (manual && tasks.find((t) => t.id === taskId)?.status === 'done') {
              setTaskId(tasks.find((t) => t.status !== 'done')?.id ?? NEW_TASK)
            }
            setError('')
            setManual((m) => !m)
          }}>
            {manual ? 'use the timer instead' : 'log one you already did'}
          </button>
        </div>
      )}

      {mode === 'running' && active && (
        <div className="focus-running focus-view">
          <div className={`focus-clock ${paused ? 'paused' : ''}`}>{mmss(remaining)}</div>
          <div className={`focus-task live ${paused ? 'paused' : ''}`}>{active.title}</div>
          {/* The clock counts down, so forty minutes in there is nothing left
              on screen saying what you asked for in the first place. */}
          <div className="focus-planned">
            {Math.max(0, Math.floor((active.planned * 60 - remaining) / 60))}m of {active.planned}m
            {(afk || active.afkSeconds > 0) && (
              <> · {afk ? 'afk, not counting' : `${Math.floor(countedSeconds(active) / 60)}m counted`}</>
            )}
          </div>
          {/* Stop and "finished early" both end the session but mean opposite
              things - one counts as done, the other doesn't - and stop sat
              right next to it with no way back. So it asks first. */}
          {confirmingStop ? (
            <div className="focus-confirm">
              <span className="focus-confirm-label">did you finish it?</span>
              <div className="focus-running-actions">
                <button className="focus-finish" onClick={() => void stopFocusSession(true)}>
                  finished early
                </button>
                <button className="focus-stop" onClick={() => void stopFocusSession(false)}>
                  no, just stop
                </button>
                <button className="focus-pause" onClick={() => setConfirmingStop(false)}>
                  keep going
                </button>
              </div>
            </div>
          ) : (
            <div className="focus-running-actions">
              <button className="focus-pause" disabled={afk} onClick={() => void toggleFocusPause()}>
                {paused ? 'resume' : 'pause'}
              </button>
              <button className="focus-pause" disabled={paused} onClick={() => void toggleFocusAfk()}>
                {afk ? 'back' : 'afk'}
              </button>
              <button className="focus-extend" onClick={() => void extendFocus(5)}>
                +5 min
              </button>
              <button className="focus-finish" onClick={() => void stopFocusSession(true)}>
                finished early
              </button>
              <button className="focus-stop" onClick={() => setConfirmingStop(true)}>
                stop
              </button>
            </div>
          )}
        </div>
      )}

      {mode === 'done' && summary && (
        <div className="focus-done focus-view">
          <div className={`focus-badge ${summary.completed ? 'complete' : 'stopped'}`}>
            {summary.completed ? 'completed' : 'stopped'}
          </div>
          <div className="focus-task">{summary.title}</div>
          <div className="focus-summary">
            {summary.actual} of {summary.planned} min
          </div>
          <button className="focus-start" onClick={reset}>
            new session
          </button>
        </div>
      )}
    </div>
  )
}
