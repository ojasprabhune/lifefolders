import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getPublicView, logIn, type PublicView } from './api'
import './visitor.css'

// The nights happened here, whatever clock the visitor's own computer is on.
const HOME_ZONE = 'America/Los_Angeles'
const DAY_MIN = 24 * 60

// Dial geometry, in the units of its viewBox: 400 wide, centred on 0,0.
const INNER = 94
const OUTER = 166
const TICKS = 96

interface Night {
  date: string
  from: number
  to: number
  minutes: number
}

const homeTime = new Intl.DateTimeFormat('en-US', {
  timeZone: HOME_ZONE,
  hour: 'numeric',
  minute: 'numeric',
  hourCycle: 'h23',
})

function minuteOfDay(at: Date): number {
  const part = (type: string) => Number(homeTime.formatToParts(at).find((p) => p.type === type)?.value)
  return part('hour') * 60 + part('minute')
}

function clock(min: number): string {
  const h = Math.floor(min / 60)
  return `${h % 12 || 12}:${String(min % 60).padStart(2, '0')}${h < 12 ? 'am' : 'pm'}`
}

function length(min: number): string {
  return `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`
}

function dayName(date: string): string {
  return new Date(date + 'T12:00:00')
    .toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })
    .toLowerCase()
}

/** Midnight is at the top and the day runs clockwise. */
function point(min: number, r: number): string {
  const a = (min / DAY_MIN) * 2 * Math.PI
  return `${(Math.sin(a) * r).toFixed(2)} ${(-Math.cos(a) * r).toFixed(2)}`
}

function arc(from: number, to: number, r: number): string {
  const span = (to - from + DAY_MIN) % DAY_MIN
  return `M ${point(from, r)} A ${r} ${r} 0 ${span > DAY_MIN / 2 ? 1 : 0} 1 ${point(to, r)}`
}

/**
 * What everyone without the password sees. It is its own page and not the app
 * with the buttons taken off, so there is nothing on it that could edit.
 */
export function Visitor({ onUnlock }: { onUnlock: () => void }) {
  const [view, setView] = useState<PublicView | null>(null)
  const [failed, setFailed] = useState(false)
  const [loggingIn, setLoggingIn] = useState(false)
  // Which night the dial and the hours are both pointing at. Null is the latest.
  const [picked, setPicked] = useState<number | null>(null)

  useEffect(() => {
    const root = document.documentElement
    const tint = document.getElementById('theme-color-meta')
    const was = tint?.getAttribute('content') ?? ''
    root.classList.add('visiting')
    tint?.setAttribute('content', '#000000')
    return () => {
      root.classList.remove('visiting')
      tint?.setAttribute('content', was)
    }
  }, [])

  const load = useCallback(() => {
    setFailed(false)
    getPublicView()
      .then(setView)
      .catch(() => setFailed(true))
  }, [])
  useEffect(load, [load])

  // Oldest first, so the newest night is the outermost ring.
  const nights = useMemo<Night[]>(
    () =>
      (view?.nights ?? [])
        .map((n) => ({
          date: n.night_date,
          from: minuteOfDay(new Date(n.sleep_start)),
          to: minuteOfDay(new Date(n.sleep_end)),
          minutes: n.duration_min,
        }))
        .reverse(),
    [view],
  )

  if (loggingIn) return <Gate onUnlock={onUnlock} onCancel={() => setLoggingIn(false)} />

  const on = picked ?? nights.length - 1
  return (
    <div className="visitor">
      <a href="/">back</a>
      <h1>lifefolders</h1>
      <Dial nights={nights} on={on} onPick={setPicked}>
        {failed ? (
          <button onClick={load}>didn’t load, try again</button>
        ) : !view ? (
          'waking up'
        ) : nights[on] ? (
          <>
            <strong>{length(nights[on].minutes)}</strong>
            <span>{dayName(nights[on].date)}</span>
            <span>
              {clock(nights[on].from)} to {clock(nights[on].to)}
            </span>
          </>
        ) : (
          'no nights yet'
        )}
      </Dial>
      {view && nights.length > 1 && <Hours nights={nights} days={view.days} on={on} onPick={setPicked} />}
      {view && view.cadences.length > 0 && (
        <div className="rings">
          {view.cadences.map((c) => (
            <Ring key={c.name} cadence={c} today={view.today} />
          ))}
        </div>
      )}
      {view && <Sidequests view={view} />}
      {view && view.albums.length > 0 && (
        <section className="listing">
          <h2>
            albums <span>out of 10</span>
          </h2>
          {view.albums.map((a) => (
            <p key={`${a.artist}${a.title}`}>
              <Gauge of={a.rating / 10} />
              <span>
                {a.title.toLowerCase()} <small>{a.artist.toLowerCase()}</small>
              </span>
              <b>{a.rating.toFixed(1)}</b>
            </p>
          ))}
        </section>
      )}
      <button className="visitor-foot" onClick={() => setLoggingIn(true)}>
        log in
      </button>
    </div>
  )
}

/**
 * A 24 hour clock with a ring for every night, drawn from when it began to
 * when it ended. Moving in or out across the rings goes back through the month.
 */
function Dial({
  nights,
  on,
  onPick,
  children,
}: {
  nights: Night[]
  on: number
  onPick: (i: number | null) => void
  children: React.ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [now, setNow] = useState(() => minuteOfDay(new Date()))
  const step = nights.length > 1 ? (OUTER - INNER) / (nights.length - 1) : 0
  const radius = (i: number) => (nights.length > 1 ? INNER + i * step : OUTER)

  useEffect(() => {
    const t = setInterval(() => setNow(minuteOfDay(new Date())), 30_000)
    return () => clearInterval(t)
  }, [])

  // The tilt eases toward the pointer, and the loop stops once it gets there.
  // It writes to the element directly: nothing about it belongs in a render.
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const at = { x: 0, y: 0 }
    const to = { x: 0, y: 0 }
    let raf = 0
    const tick = () => {
      at.x += (to.x - at.x) * 0.08
      at.y += (to.y - at.y) * 0.08
      ref.current?.style.setProperty('--rx', `${(-at.y * 14).toFixed(2)}deg`)
      ref.current?.style.setProperty('--ry', `${(at.x * 14).toFixed(2)}deg`)
      raf = Math.abs(to.x - at.x) + Math.abs(to.y - at.y) > 0.002 ? requestAnimationFrame(tick) : 0
    }
    const move = (e: PointerEvent) => {
      to.x = (e.clientX / window.innerWidth) * 2 - 1
      to.y = (e.clientY / window.innerHeight) * 2 - 1
      if (!raf) raf = requestAnimationFrame(tick)
    }
    window.addEventListener('pointermove', move)
    return () => {
      window.removeEventListener('pointermove', move)
      cancelAnimationFrame(raf)
    }
  }, [])

  const pick = (e: React.PointerEvent) => {
    const box = ref.current?.getBoundingClientRect()
    if (!box || nights.length === 0) return
    const scale = 400 / box.width
    const r = Math.hypot(e.clientX - box.left - box.width / 2, e.clientY - box.top - box.height / 2) * scale
    const i = step ? Math.round((r - INNER) / step) : 0
    onPick(Math.min(nights.length - 1, Math.max(0, i)))
  }

  const key = (e: React.KeyboardEvent) => {
    const by = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key]
    if (!by || nights.length === 0) return
    e.preventDefault()
    onPick(Math.min(nights.length - 1, Math.max(0, on + by)))
  }

  const night = nights[on]
  return (
    <div
      className="dial"
      ref={ref}
      role="slider"
      tabIndex={0}
      aria-label="nights of sleep"
      aria-valuemin={0}
      aria-valuemax={Math.max(0, nights.length - 1)}
      aria-valuenow={Math.max(0, on)}
      aria-valuetext={night && `${dayName(night.date)}, ${length(night.minutes)}, ${clock(night.from)} to ${clock(night.to)}`}
      onPointerDown={pick}
      onPointerMove={pick}
      onPointerLeave={(e) => e.pointerType === 'mouse' && onPick(null)}
      onKeyDown={key}
    >
      <div className="dial-tilt">
        <svg className="dial-outer" viewBox="-200 -200 400 400" aria-hidden="true">
          {Array.from({ length: TICKS }, (_, i) => {
            const min = (i / TICKS) * DAY_MIN
            const hour = i % (TICKS / 24) === 0
            return <path key={i} className={`tick ${hour ? 'hour' : ''}`} d={`M ${point(min, hour ? 174 : 177)} L ${point(min, 180)}`} />
          })}
          {[0, 6, 12, 18].map((h) => {
            const [x, y] = point(h * 60, 192).split(' ')
            return (
              <text key={h} x={x} y={y}>
                {h % 12 || 12}
              </text>
            )
          })}
          <path className="now" d={`M ${point(now, 170)} L ${point(now, 183)}`} />
        </svg>
        <svg className="dial-nights" viewBox="-200 -200 400 400" aria-hidden="true">
          {nights.map((n, i) => (
            <circle key={`t${n.date}${i}`} className="track" r={radius(i)} />
          ))}
          {nights.map((n, i) => (
            <path
              key={`${n.date}${i}`}
              className={`night ${i === on ? 'on' : ''}`}
              pathLength={1}
              d={arc(n.from, n.to, radius(i))}
              style={{ ['--o' as string]: 0.25 + (0.65 * (i + 1)) / nights.length, ['--d' as string]: `${i * 35}ms` }}
            />
          ))}
        </svg>
        <svg className="dial-inner" viewBox="-200 -200 400 400" aria-hidden="true">
          <path className="spin" d={arc(0, 300, 84)} />
          <path className="spin back" d={arc(600, 1300, 79)} />
        </svg>
        <div className="dial-read">{children}</div>
      </div>
    </div>
  )
}

/** Sleep goes up and the same day's focus hangs down, on the dial's selection. */
function Hours({
  nights,
  days,
  on,
  onPick,
}: {
  nights: Night[]
  days: PublicView['days']
  on: number
  onPick: (i: number | null) => void
}) {
  const byDate = new Map(days.map((d) => [d.date, d]))
  const focus = nights.map((n) => byDate.get(n.date)?.focus_min ?? 0)
  const most = Math.max(...focus)
  const longest = Math.max(...nights.map((n) => n.minutes))
  const average = Math.round(nights.reduce((sum, n) => sum + n.minutes, 0) / nights.length)
  return (
    <>
      <p className="hours-note">
        <span>sleep</span>
        <span>{length(average)} on average</span>
      </p>
      <div className="hours" aria-hidden="true" onPointerLeave={() => onPick(null)}>
        {nights.map((n, i) => (
          <span key={`${n.date}${i}`} className={i === on ? 'on' : ''} onPointerEnter={() => onPick(i)}>
            <i style={{ ['--h' as string]: `${(n.minutes / longest) * 100}%`, ['--d' as string]: `${i * 20}ms` }} />
            {most > 0 && (
              <i style={{ ['--h' as string]: `${(focus[i] / most) * 100}%`, ['--d' as string]: `${i * 20}ms` }} />
            )}
          </span>
        ))}
      </div>
      {most > 0 && (
        <p className="hours-note">
          <span>focus</span>
          <span>{focus[on] ? `${length(focus[on])} that day` : 'none that day'}</span>
        </p>
      )}
    </>
  )
}

/** A small dial filled part way round. */
function Gauge({ of }: { of: number }) {
  const full = Math.min(1, Math.max(0, of))
  return (
    <svg className="gauge" viewBox="-10 -10 20 20" aria-hidden="true">
      <circle r={8} />
      {full >= 1 ? <circle className="fill" r={8} /> : full > 0 && <path className="fill" d={arc(0, full * DAY_MIN, 8)} />}
    </svg>
  )
}

const PROGRESS = { not_started: 0, in_progress: 0.5, done: 1 }

function Sidequests({ view }: { view: PublicView }) {
  const month = new Date(view.today + 'T12:00:00Z')
  month.setUTCDate(month.getUTCDate() - 29)
  const since = month.toISOString().slice(0, 10)
  const done = view.days.reduce((sum, d) => sum + (d.date >= since ? d.done : 0), 0)
  if (done === 0 && view.tasks.length === 0) return null
  return (
    <section className="listing">
      <h2>
        sidequests <span>{done} done in 30 days</span>
      </h2>
      {view.tasks.map((t, i) => (
        <p key={i} className={t.status}>
          <Gauge of={PROGRESS[t.status]} />
          <span>{t.title.toLowerCase()}</span>
          <small>{t.status === 'done' ? 'done' : t.status === 'in_progress' ? 'on it' : 'up next'}</small>
        </p>
      ))}
    </section>
  )
}

const RING_DAYS = 28

function Ring({ cadence, today }: { cadence: PublicView['cadences'][number]; today: string }) {
  const done = new Set(cadence.dates)
  const due = new Set(cadence.due_dates)
  const slice = DAY_MIN / RING_DAYS
  const count = cadence.current_streak
  return (
    <section className="ring">
      <div>
        <svg viewBox="-50 -50 100 100" aria-hidden="true">
          {Array.from({ length: RING_DAYS }, (_, i) => {
            const d = new Date(today + 'T12:00:00Z')
            d.setUTCDate(d.getUTCDate() - (RING_DAYS - 1 - i))
            const day = d.toISOString().slice(0, 10)
            return (
              <path
                key={day}
                className={done.has(day) ? 'done' : due.has(day) ? 'due' : ''}
                d={arc(i * slice + slice * 0.14, (i + 1) * slice - slice * 0.14, 44)}
              />
            )
          })}
        </svg>
        <strong>{count}</strong>
      </div>
      <h2>{cadence.name.toLowerCase()}</h2>
      <span>
        {cadence.unit === 'week' ? 'week' : 'day'} streak
      </span>
    </section>
  )
}

function Gate({ onUnlock, onCancel }: { onUnlock: () => void; onCancel: () => void }) {
  const [value, setValue] = useState('')
  const [state, setState] = useState<'idle' | 'checking' | 'wrong' | 'unreachable'>('idle')

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!value.trim() || state === 'checking') return
    setState('checking')
    try {
      if (await logIn(value.trim())) onUnlock()
      else setState('wrong')
    } catch {
      setState('unreachable')
    }
  }

  return (
    <div className="visitor">
      <button style={{ alignSelf: 'flex-start' }} onClick={onCancel}>
        back
      </button>
      <h1>log in</h1>
      <form onSubmit={submit}>
        <input
          type="password"
          autoComplete="current-password"
          aria-label="password"
          value={value}
          onChange={(e) => {
            setValue(e.target.value)
            if (state !== 'checking') setState('idle')
          }}
          placeholder="password"
          autoFocus
        />
      </form>
      <p className="visitor-status" role="status">
        {state === 'checking' && 'checking'}
        {state === 'wrong' && "that's not the password"}
        {state === 'unreachable' && "couldn't reach the server, try again in a moment"}
      </p>
    </div>
  )
}
