import type {
  AlbumGroups,
  Category,
  CreateResponse,
  DailyNote,
  Field,
  FieldDetail,
  FieldSummary,
  Cadence,
  CadenceCompletions,
  CadenceSchedule,
  FocusSession,
  Log,
  SessionHistory,
  StartedSession,
  ProposedTopic,
  RankComparison,
  RankResponse,
  Resource,
  Task,
  TaskCheckpoint,
  TaskWithCheckpoints,
  Tier,
  Topic,
  WishlistItem,
} from './types'
import { clearCaches } from './cache'

const API = import.meta.env.VITE_API_URL ?? 'https://lifefolders-api.onrender.com'
const TOKEN_KEY = 'life_token'

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY)
}

export function setToken(token: string) {
  localStorage.setItem(TOKEN_KEY, token)
}

export function clearToken() {
  localStorage.removeItem(TOKEN_KEY)
  // The cached lists are somebody's day; they don't outlive the token that
  // fetched them.
  clearCaches()
}

const HIDDEN_DOMAINS_KEY = 'life_hidden_domains'

export function getHiddenDomains(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(HIDDEN_DOMAINS_KEY) ?? '[]')
    return Array.isArray(raw) ? raw : []
  } catch {
    return []
  }
}

export function saveHiddenDomains(ids: string[]) {
  localStorage.setItem(HIDDEN_DOMAINS_KEY, JSON.stringify(ids))
}

export type Theme = 'light' | 'dark' | 'slate' | 'graphite' | 'teal' | 'atlantic' | 'moss' | 'plum' | 'clay'
const THEME_KEY = 'life_theme'
const THEME_COLORS: Record<Theme, string> = {
  light: '#fbf3ea',
  dark: '#1c1713',
  slate: '#10131a',
  graphite: '#121212',
  teal: '#0f1613',
  atlantic: '#0d151c',
  moss: '#121710',
  plum: '#16121a',
  clay: '#181410',
}

const THEMES: Theme[] = ['light', 'dark', 'slate', 'graphite', 'teal', 'atlantic', 'moss', 'plum', 'clay']

// null means "no explicit choice yet" - CSS falls back to the OS preference
// via prefers-color-scheme until the switch in the guide is used once.
export function getTheme(): Theme | null {
  const t = localStorage.getItem(THEME_KEY)
  return (THEMES as string[]).includes(t ?? '') ? (t as Theme) : null
}

export function setTheme(theme: Theme) {
  localStorage.setItem(THEME_KEY, theme)
  document.documentElement.setAttribute('data-theme', theme)
  document.getElementById('theme-color-meta')?.setAttribute('content', THEME_COLORS[theme])
}

export type FontTheme = 'default' | 'folio' | 'press' | 'signal'
const FONT_KEY = 'life_font'
const FONT_THEMES: FontTheme[] = ['default', 'folio', 'press', 'signal']

// 'default' falls back to the Typekit trio in :root and is never written by
// the daily rotation in index.html - only the other three are.
export function getFontTheme(): FontTheme {
  const f = localStorage.getItem(FONT_KEY)
  return (FONT_THEMES as string[]).includes(f ?? '') ? (f as FontTheme) : 'default'
}

export function setFontTheme(font: FontTheme) {
  localStorage.setItem(FONT_KEY, font)
  if (font === 'default') {
    document.documentElement.removeAttribute('data-font')
  } else {
    document.documentElement.setAttribute('data-font', font)
  }
}

// Read by the boot script in index.html, so turning one off takes effect on
// the next load: whatever is pinned then stays pinned past midnight.
const THEME_ROTATE_KEY = 'life_theme_rotate'
const FONT_ROTATE_KEY = 'life_font_rotate'

export function getThemeRotates(): boolean {
  return localStorage.getItem(THEME_ROTATE_KEY) !== '0'
}

export function setThemeRotates(on: boolean) {
  localStorage.setItem(THEME_ROTATE_KEY, on ? '1' : '0')
}

export function getFontRotates(): boolean {
  return localStorage.getItem(FONT_ROTATE_KEY) !== '0'
}

export function setFontRotates(on: boolean) {
  localStorage.setItem(FONT_ROTATE_KEY, on ? '1' : '0')
}

const SHOW_CLOCK_KEY = 'life_show_clock'

export function getShowClock(): boolean {
  return localStorage.getItem(SHOW_CLOCK_KEY) === '1'
}

// Read from the guide's toggle and the always-mounted App shell separately,
// so the corner clock can appear/disappear immediately without a reload.
export function setShowClock(show: boolean) {
  localStorage.setItem(SHOW_CLOCK_KEY, show ? '1' : '0')
  window.dispatchEvent(new Event('life-clock-pref-changed'))
}

const SLEEP_GOAL_KEY = 'life_sleep_goal_min'

export function getSleepGoalMin(): number {
  const n = Number(localStorage.getItem(SLEEP_GOAL_KEY))
  return Number.isFinite(n) && n > 0 ? n : 480
}

export function setSleepGoalMin(min: number) {
  localStorage.setItem(SLEEP_GOAL_KEY, String(min))
}

// Unauthenticated and DB-free on the backend, so this succeeds the instant
// the process is up even if the Postgres connection or a real query would
// still be slow - the cheapest possible "is it alive" probe.
// The timeout is the whole point. A sleeping Render service doesn't refuse the
// connection, it holds it open for the 30-60s the container takes to boot and
// then answers 200 - so without a deadline this never returns false and the
// "waking up the server" notice never appeared for the one case it exists for.
// An awake backend answers this in well under a second.
const HEALTH_TIMEOUT_MS = 3000

export async function checkHealth(): Promise<boolean> {
  try {
    const res = await fetch(`${API}/health`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    })
    return res.ok
  } catch {
    return false
  }
}

function authHeaders(): Record<string, string> {
  const token = getToken()
  return token ? { authorization: `Bearer ${token}` } : {}
}

async function check(res: Response): Promise<Response> {
  if (res.status === 401) {
    clearToken()
    window.dispatchEvent(new Event('life-unauthorized'))
    throw new Error('unauthorized')
  }
  if (!res.ok) {
    let message = `request failed (${res.status})`
    try {
      const body = await res.json()
      if (body.error) message = body.error
    } catch {
      // keep the status message
    }
    throw new Error(message)
  }
  return res
}

/** The only data anyone can read without the password. The server picks it: see public.rs. */
export interface PublicView {
  today: string
  nights: { night_date: string; sleep_start: string; sleep_end: string; duration_min: number }[]
  cadences: (Pick<CadenceCompletions, 'dates' | 'due_dates' | 'current_streak' | 'unit'> & { name: string })[]
  days: { date: string; done: number; focus_min: number }[]
  tasks: Pick<Task, 'title' | 'status'>[]
  albums: { title: string; artist: string; rating: number }[]
}

export async function getPublicView(): Promise<PublicView> {
  const res = await fetch(`${API}/api/public`)
  if (!res.ok) throw new Error(`request failed (${res.status})`)
  return res.json()
}

/** Keeps the password only if the server accepts it. Throws if the server can't be reached. */
export async function logIn(password: string): Promise<boolean> {
  // A header can't carry anything else, so it can't be right.
  if (!/^[\x20-\x7e]+$/.test(password)) return false
  const res = await fetch(`${API}/api/wishlist`, { headers: { authorization: `Bearer ${password}` } })
  if (res.status === 401) return false
  if (!res.ok) throw new Error(`request failed (${res.status})`)
  setToken(password)
  return true
}

export async function createLog(rawText: string, forDate?: string): Promise<CreateResponse> {
  const res = await fetch(`${API}/api/logs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify({
      raw_text: rawText,
      tz_offset_min: new Date().getTimezoneOffset(),
      for_date: forDate,
    }),
  })
  return (await check(res)).json()
}

export async function listWorkouts(): Promise<Log[]> {
  const res = await fetch(`${API}/api/workouts`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function listWeights(): Promise<Log[]> {
  const res = await fetch(`${API}/api/weights`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function listLogs(date: string, category: Category): Promise<Log[]> {
  const params = new URLSearchParams({
    date,
    category,
    tz_offset_min: String(new Date().getTimezoneOffset()),
  })
  const res = await fetch(`${API}/api/logs?${params}`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function searchLogs(q: string): Promise<Log[]> {
  const res = await fetch(`${API}/api/search?q=${encodeURIComponent(q)}`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function listWishlist(): Promise<WishlistItem[]> {
  const res = await fetch(`${API}/api/wishlist`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function addWishlistItem(body: {
  kind: string
  title: string
  detail?: string
}): Promise<WishlistItem> {
  const res = await fetch(`${API}/api/wishlist`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function patchWishlistItem(
  id: string,
  body: { kind?: string; title?: string; detail?: string; resolved?: boolean },
): Promise<WishlistItem> {
  const res = await fetch(`${API}/api/wishlist/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function archiveWishlistItem(id: string): Promise<void> {
  const res = await fetch(`${API}/api/wishlist/${id}`, { method: 'DELETE', headers: authHeaders() })
  await check(res)
}

export async function listAlbums(): Promise<AlbumGroups> {
  const res = await fetch(`${API}/api/albums`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function listSongs(status: string): Promise<Log[]> {
  const res = await fetch(`${API}/api/songs?status=${status}`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function rankItem(
  domain: string,
  category: string | null,
  itemId: string,
  tier: Tier,
  comparisons: RankComparison[],
): Promise<RankResponse> {
  const res = await fetch(`${API}/api/rank`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ domain, category, item_id: itemId, tier, comparisons }),
  })
  return (await check(res)).json()
}

export async function rankList(domain: string, category?: string): Promise<AlbumGroups> {
  const params = new URLSearchParams({ domain })
  if (category) params.set('category', category)
  const res = await fetch(`${API}/api/rank/list?${params}`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function listSleep(): Promise<Log[]> {
  const res = await fetch(`${API}/api/sleep`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function getSleepInsight(
  goalMin: number,
): Promise<{ blurb: string; generated_for: string }> {
  const params = new URLSearchParams({
    tz_offset_min: String(new Date().getTimezoneOffset()),
    goal_min: String(goalMin),
  })
  const res = await fetch(`${API}/api/sleep/insight?${params}`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function transcribe(blob: Blob): Promise<string> {
  const form = new FormData()
  const ext = blob.type.includes('mp4') ? 'm4a' : 'webm'
  form.append('file', blob, `audio.${ext}`)
  const res = await fetch(`${API}/api/transcribe`, {
    method: 'POST',
    headers: authHeaders(),
    body: form,
  })
  return (((await (await check(res)).json()) as { text: string }).text ?? '').trim()
}

export async function updateLog(
  id: string,
  patch: { raw_input?: string; data?: Record<string, unknown> },
): Promise<Log> {
  const res = await fetch(`${API}/api/logs/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(patch),
  })
  return (await check(res)).json()
}

export async function deleteLog(id: string): Promise<void> {
  const res = await fetch(`${API}/api/logs/${id}`, { method: 'DELETE', headers: authHeaders() })
  await check(res)
}

export async function undoLast(): Promise<void> {
  const res = await fetch(`${API}/api/undo`, { method: 'POST', headers: authHeaders() })
  await check(res)
}

const tz = () => String(new Date().getTimezoneOffset())

export async function listFields(): Promise<FieldSummary[]> {
  const res = await fetch(`${API}/api/fields?tz_offset_min=${tz()}`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function getField(id: string): Promise<FieldDetail> {
  const res = await fetch(`${API}/api/fields/${id}?tz_offset_min=${tz()}`, {
    headers: authHeaders(),
  })
  return (await check(res)).json()
}

export async function createField(body: {
  name: string
  goal_text?: string
  timeline_text?: string
}): Promise<Field> {
  const res = await fetch(`${API}/api/fields`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function addResource(
  fieldId: string,
  form: FormData,
): Promise<Resource & { notice: string | null }> {
  const res = await fetch(`${API}/api/fields/${fieldId}/resources`, {
    method: 'POST',
    headers: authHeaders(),
    body: form,
  })
  return (await check(res)).json()
}

export async function generatePlan(fieldId: string): Promise<ProposedTopic[]> {
  const res = await fetch(`${API}/api/fields/${fieldId}/plan/generate`, {
    method: 'POST',
    headers: authHeaders(),
  })
  return (await check(res)).json()
}

export async function savePlan(fieldId: string, topics: ProposedTopic[]): Promise<Topic[]> {
  const res = await fetch(`${API}/api/fields/${fieldId}/plan`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(topics),
  })
  return (await check(res)).json()
}

export async function patchTopic(
  id: string,
  body: { status?: string; confidence?: number; name?: string },
): Promise<Topic> {
  const res = await fetch(`${API}/api/topics/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function patchResource(
  id: string,
  body: { current_unit?: number; total_units?: number; title?: string },
): Promise<Resource> {
  const res = await fetch(`${API}/api/resources/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function listTasks(): Promise<TaskWithCheckpoints[]> {
  const res = await fetch(`${API}/api/tasks`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function patchTask(
  id: string,
  body: Partial<{
    title: string
    status: string
    due_date: string
    due_time: string
    category: string
    effort_minutes: number
    clear_effort: boolean
    is_exam: boolean
    note: string
    quiet: boolean
    public: boolean
  }>,
): Promise<Task & { history: Log | null }> {
  const res = await fetch(`${API}/api/tasks/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

// Resolves to the "deleted" row it leaves on the timeline.
export async function deleteTask(id: string): Promise<Log> {
  const res = await fetch(`${API}/api/tasks/${id}`, { method: 'DELETE', headers: authHeaders() })
  return (await check(res)).json()
}

export async function createCheckpoint(taskId: string, offsetDays: number): Promise<TaskCheckpoint> {
  const res = await fetch(`${API}/api/tasks/${taskId}/checkpoints`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ offset_days: offsetDays }),
  })
  return (await check(res)).json()
}

export async function deleteCheckpoint(id: string): Promise<void> {
  const res = await fetch(`${API}/api/task-checkpoints/${id}`, {
    method: 'DELETE',
    headers: authHeaders(),
  })
  await check(res)
}

export async function patchCheckpoint(
  id: string,
  patch: { status?: 'todo' | 'done'; offset_days?: number },
): Promise<TaskCheckpoint> {
  const res = await fetch(`${API}/api/task-checkpoints/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(patch),
  })
  return (await check(res)).json()
}

export async function listCadences(): Promise<Cadence[]> {
  const res = await fetch(`${API}/api/cadences`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function createCadence(
  body: { name: string } & Partial<CadenceSchedule>,
): Promise<Cadence> {
  const res = await fetch(`${API}/api/cadences`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function patchCadence(
  id: string,
  body: Partial<{ name: string; public: boolean } & CadenceSchedule>,
): Promise<Cadence> {
  const res = await fetch(`${API}/api/cadences/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function archiveCadence(id: string): Promise<void> {
  const res = await fetch(`${API}/api/cadences/${id}`, { method: 'DELETE', headers: authHeaders() })
  await check(res)
}

export async function getCadenceCompletions(id: string, days = 90): Promise<CadenceCompletions> {
  const params = new URLSearchParams({ days: String(days), tz_offset_min: tz() })
  const res = await fetch(`${API}/api/cadences/${id}/completions?${params}`, {
    headers: authHeaders(),
  })
  return (await check(res)).json()
}

export async function listAllCadenceCompletions(
  days = 90,
): Promise<Record<string, CadenceCompletions>> {
  const params = new URLSearchParams({ days: String(days), tz_offset_min: tz() })
  const res = await fetch(`${API}/api/cadence-completions?${params}`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function listDailyNotes(days = 7): Promise<DailyNote[]> {
  const params = new URLSearchParams({ days: String(days), tz_offset_min: tz() })
  const res = await fetch(`${API}/api/daily-notes?${params}`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function patchDailyNote(
  date: string,
  body: { today_text?: string; tomorrow_text?: string },
): Promise<DailyNote> {
  const res = await fetch(`${API}/api/daily-notes/${date}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function startFocusSession(body: {
  task_id?: string
  new_task?: { title: string; category?: string }
  cadence_id?: string
  label?: string
  planned_minutes: number
}): Promise<StartedSession> {
  const res = await fetch(`${API}/api/focus-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function getActiveFocusSession(): Promise<StartedSession | null> {
  const res = await fetch(`${API}/api/focus-sessions/active`, { headers: authHeaders() })
  return (await check(res)).json()
}

// A session that already happened, entered after the fact - same endpoint
// family as the timer, but the row arrives already ended and the timeline
// entry is written on the spot, dated to when the session ended.
export async function logFocusSession(body: {
  task_id?: string
  cadence_id?: string
  label?: string
  minutes: number
  started_at?: string
}): Promise<StartedSession> {
  const res = await fetch(`${API}/api/focus-sessions/log`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function pauseFocusSession(id: string): Promise<FocusSession> {
  const res = await fetch(`${API}/api/focus-sessions/${id}/pause`, {
    method: 'POST',
    headers: authHeaders(),
  })
  return (await check(res)).json()
}

export async function resumeFocusSession(id: string): Promise<FocusSession> {
  const res = await fetch(`${API}/api/focus-sessions/${id}/resume`, {
    method: 'POST',
    headers: authHeaders(),
  })
  return (await check(res)).json()
}

export async function afkFocusSession(id: string, on: boolean): Promise<FocusSession> {
  const res = await fetch(`${API}/api/focus-sessions/${id}/afk`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ on }),
  })
  return (await check(res)).json()
}

export async function extendFocusSession(id: string, minutes: number): Promise<FocusSession> {
  const res = await fetch(`${API}/api/focus-sessions/${id}/extend`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ minutes }),
  })
  return (await check(res)).json()
}

export async function endFocusSession(id: string, completed: boolean, timedOut = false): Promise<void> {
  const res = await fetch(`${API}/api/focus-sessions/${id}/end`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify({
      completed,
      timed_out: timedOut,
      tz_offset_min: new Date().getTimezoneOffset(),
    }),
  })
  await check(res)
}

// Fire-and-forget end for tab close. sendBeacon can't set an auth header, so
// the token rides in the body; text/plain keeps it a "simple" request (no CORS
// preflight) so it actually goes out during unload.
export async function listTaskFocusSessions(taskId: string): Promise<FocusSession[]> {
  const res = await fetch(`${API}/api/tasks/${taskId}/focus-sessions`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function deleteFocusSession(id: string): Promise<void> {
  const res = await fetch(`${API}/api/focus-sessions/${id}`, {
    method: 'DELETE',
    headers: authHeaders(),
  })
  await check(res)
}

// Every ended session in one request — the clarity wall works the whole page
// from this list, the same way the solace wall works from listSleep().
export async function listFocusSessions(days = 180): Promise<SessionHistory[]> {
  const res = await fetch(`${API}/api/focus-sessions?days=${days}`, { headers: authHeaders() })
  return (await check(res)).json()
}

export interface PlanBlock {
  id: string
  position: number
  kind: 'task' | 'break' | 'custom'
  task_id: string | null
  label: string
  minutes: number
  pinned_start: string | null
  source?: string | null
  start: string
  end: string
}

export interface DayPlan {
  plan_date: string
  starts_at: string
  ends_at: string | null
  blocks: PlanBlock[]
  overflow_minutes: number
  push_suggestion: { task_id: string; label: string; minutes: number; due_date: string | null } | null
}

// Every one of these returns the whole plan back, because a single edit
// re-times every block below it - there is no useful partial response.
function planParams(date: string): string {
  return new URLSearchParams({
    date,
    tz_offset_min: String(new Date().getTimezoneOffset()),
    goal_min: String(getSleepGoalMin()),
  }).toString()
}

export async function getDayPlan(date: string): Promise<DayPlan> {
  const res = await fetch(`${API}/api/day-plan?${planParams(date)}`, { headers: authHeaders() })
  return (await check(res)).json()
}

export async function generateDayPlan(date: string): Promise<DayPlan> {
  const res = await fetch(`${API}/api/day-plan/generate?${planParams(date)}`, {
    method: 'POST',
    headers: authHeaders(),
  })
  return (await check(res)).json()
}

export async function patchDayPlan(
  date: string,
  body: Partial<{ starts_at: string; ends_at: string; clear_ends_at: boolean }>,
): Promise<DayPlan> {
  const res = await fetch(`${API}/api/day-plan?${planParams(date)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function addPlanBlock(
  date: string,
  body: Partial<{ kind: string; task_id: string; label: string; minutes: number; after: string; source: string }>,
): Promise<DayPlan> {
  const res = await fetch(`${API}/api/day-plan/blocks?${planParams(date)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function patchPlanBlock(
  date: string,
  id: string,
  body: Partial<{ label: string; minutes: number; pinned_start: string; clear_pin: boolean; position: number }>,
): Promise<DayPlan> {
  const res = await fetch(`${API}/api/day-plan/blocks/${id}?${planParams(date)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  })
  return (await check(res)).json()
}

export async function deletePlanBlock(date: string, id: string): Promise<DayPlan> {
  const res = await fetch(`${API}/api/day-plan/blocks/${id}?${planParams(date)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  })
  return (await check(res)).json()
}
