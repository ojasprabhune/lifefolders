use axum::extract::{Path, Query, State};
use axum::http::{header::AUTHORIZATION, HeaderMap, StatusCode};
use axum::Json;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use uuid::Uuid;

use crate::models::{FocusSessionData, TaskRequest};
use crate::routes::AppError;
use crate::undo::{self, Effect};
use crate::{cadences, tasks, AppState};

#[derive(Debug, Serialize, FromRow)]
pub struct FocusSession {
    pub id: Uuid,
    pub task_id: Option<Uuid>,
    pub cadence_id: Option<Uuid>,
    pub planned_minutes: i32,
    pub actual_minutes: Option<i32>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub completed: bool,
    pub paused_at: Option<DateTime<Utc>>,
    pub paused_seconds: i32,
    pub timed_out: bool,
    pub afk_seconds: i32,
    pub afk_at: Option<DateTime<Utc>>,
}

const SESSION_COLUMNS: &str = "id, task_id, cadence_id, planned_minutes, actual_minutes, \
    started_at, ended_at, completed, paused_at, paused_seconds, timed_out, afk_seconds, afk_at";

#[derive(Debug, Deserialize)]
pub struct NewTask {
    pub title: String,
    pub category: Option<String>,
    pub due_date: Option<String>,
    pub effort_minutes: Option<i32>,
}

#[derive(Debug, Deserialize)]
pub struct CreateFocus {
    pub task_id: Option<Uuid>,
    pub new_task: Option<NewTask>,
    pub cadence_id: Option<Uuid>,
    /// A session for something that is neither a sidequest nor a cadence, like
    /// a custom block in the day plan. Only used when no task or cadence is given.
    pub label: Option<String>,
    pub planned_minutes: i32,
}

#[derive(Debug, Serialize)]
pub struct StartedSession {
    #[serde(flatten)]
    pub session: FocusSession,
    pub title: String,
}

/// What a session is for: an existing sidequest, a new one made on the spot,
/// a cadence, or a free label (a custom plan block). Shared by create_session
/// and log_manual_session so both accept exactly the same targeting and both
/// fail the same way when the target doesn't exist.
async fn resolve_target(
    state: &AppState,
    task_id: Option<Uuid>,
    new_task: Option<NewTask>,
    cadence_id: Option<Uuid>,
    label: Option<String>,
) -> Result<(Option<Uuid>, Option<Uuid>, String), AppError> {
    if let Some(cid) = cadence_id {
        let row: Option<(String,)> = sqlx::query_as("SELECT name FROM cadences WHERE id = $1 AND active")
            .bind(cid)
            .fetch_optional(&state.pool)
            .await?;
        return Ok((None, Some(cid), row.ok_or(AppError::NotFound)?.0));
    }
    match (task_id, new_task) {
        (Some(id), _) => {
            let row: Option<(String,)> = sqlx::query_as(
                "SELECT title FROM tasks WHERE id = $1 AND archived_at IS NULL",
            )
            .bind(id)
            .fetch_optional(&state.pool)
            .await?;
            Ok((Some(id), None, row.ok_or(AppError::NotFound)?.0))
        }
        (None, Some(nt)) => {
            let req = TaskRequest {
                title: nt.title,
                category: nt.category,
                due_date: nt.due_date,
                due_time: None,
                effort_minutes: nt.effort_minutes,
                status: None,
                is_exam: None,
                note: None,
                clear_due_date: false,
            };
            let task = tasks::create_task(state, &req).await?;
            Ok((Some(task.id), None, task.title))
        }
        (None, None) => match label.as_deref().map(str::trim).filter(|l| !l.is_empty()) {
            Some(l) => Ok((None, None, l.to_string())),
            None => Err(AppError::BadRequest(
                "task_id, cadence_id, new_task, or label required".into(),
            )),
        },
    }
}

pub async fn create_session(
    State(state): State<AppState>,
    Json(body): Json<CreateFocus>,
) -> Result<Json<StartedSession>, AppError> {
    if !(1..=600).contains(&body.planned_minutes) {
        return Err(AppError::BadRequest("planned_minutes out of range".into()));
    }

    let (task_id, cadence_id, title) =
        resolve_target(&state, body.task_id, body.new_task, body.cadence_id, body.label).await?;

    let started =
        open_session(&state, task_id, cadence_id, title, body.planned_minutes).await?;
    Ok(Json(started))
}

/// Insert the session row and pair it with the display title. Split out of
/// create_session so a command ("/start 30 on psych notes") starts a timer
/// through exactly the same path the picker does, having resolved the
/// task or cadence its own way. `label` is the display target when the session
/// is for neither a task nor a cadence (a custom plan block) — otherwise the
/// title is read from the task or cadence at read time — and it is written in
/// the insert itself rather than a follow-up UPDATE, so the row is never
/// observable without it.
pub(crate) async fn open_session(
    state: &AppState,
    task_id: Option<Uuid>,
    cadence_id: Option<Uuid>,
    title: String,
    planned_minutes: i32,
) -> Result<StartedSession, AppError> {
    let label: Option<&str> = if task_id.is_none() && cadence_id.is_none() {
        Some(&title)
    } else {
        None
    };
    let session: FocusSession = sqlx::query_as(&format!(
        "INSERT INTO focus_sessions (task_id, cadence_id, label, planned_minutes) \
         VALUES ($1, $2, $3, $4) \
         RETURNING {SESSION_COLUMNS}"
    ))
    .bind(task_id)
    .bind(cadence_id)
    .bind(label)
    .bind(planned_minutes)
    .fetch_one(&state.pool)
    .await?;
    Ok(StartedSession { session, title })
}

#[derive(Debug, Deserialize)]
pub struct LogFocus {
    pub task_id: Option<Uuid>,
    pub cadence_id: Option<Uuid>,
    /// Same escape hatch as create_session's: a session for something that is
    /// neither a sidequest nor a cadence.
    pub label: Option<String>,
    pub minutes: i32,
    /// When the session started; left out, it is taken to have just ended
    /// (started `minutes` ago). A manual log is always already over - the
    /// live route is create_session + end_session.
    pub started_at: Option<DateTime<Utc>>,
}

/// Log a focus session that already happened, without running the timer.
/// Writes the same already-ended session row and the same `focus_session`
/// timeline entry end_session writes, with the log's created_at set to when
/// the session ended so it lands on the day it belongs to.
pub async fn log_manual_session(
    State(state): State<AppState>,
    Json(body): Json<LogFocus>,
) -> Result<Json<StartedSession>, AppError> {
    if !(1..=600).contains(&body.minutes) {
        return Err(AppError::BadRequest("minutes out of range".into()));
    }
    let now = Utc::now();
    let duration = chrono::Duration::minutes(i64::from(body.minutes));
    let started_at = body.started_at.unwrap_or(now - duration);
    let ended_at = started_at
        .checked_add_signed(duration)
        .ok_or_else(|| AppError::BadRequest("invalid start time".into()))?;
    if ended_at > now {
        return Err(AppError::BadRequest("that session hasn't finished yet".into()));
    }
    let (task_id, cadence_id, title) =
        resolve_target(&state, body.task_id, None, body.cadence_id, body.label).await?;
    let label: Option<&str> = if task_id.is_none() && cadence_id.is_none() {
        Some(&title)
    } else {
        None
    };

    let mut tx = state.pool.begin().await?;
    let session: FocusSession = sqlx::query_as(&format!(
        "INSERT INTO focus_sessions \
         (task_id, cadence_id, label, planned_minutes, actual_minutes, started_at, ended_at, completed) \
         VALUES ($1, $2, $3, $4, $4, $5, $6, true) \
         RETURNING {SESSION_COLUMNS}"
    ))
    .bind(task_id)
    .bind(cadence_id)
    .bind(label)
    .bind(body.minutes)
    .bind(started_at)
    .bind(ended_at)
    .fetch_one(&mut *tx)
    .await?;

    let data = FocusSessionData {
        session_id: session.id,
        task_id: session.task_id,
        cadence_id: session.cadence_id,
        title: title.clone(),
        planned_minutes: session.planned_minutes,
        actual_minutes: body.minutes,
        completed: true,
    };
    let log: crate::models::Log = sqlx::query_as(
        "INSERT INTO logs (raw_input, parsed_type, data, created_at) \
         VALUES ($1, 'focus_session', $2, $3) \
         RETURNING id, created_at, raw_input, parsed_type, data",
    )
    .bind(format!("focus: {title}"))
    .bind(serde_json::to_value(&data).unwrap())
    .bind(ended_at)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;

    // Logging time does not retroactively check off a cadence or sidequest.
    undo::begin(&state);
    undo::record(&state, Effect::FocusLogged { session_id: session.id, log_id: log.id });
    Ok(Json(StartedSession { session, title }))
}

/// The session still running, if there is one, so a page load can pick the
/// timer back up instead of losing it. A reload fires the same unload events
/// as closing the tab, so the browser can't tell them apart and used to end
/// the session on both; the server knows perfectly well it's still open.
///
/// A session whose planned time already ran out while nothing was watching is
/// closed out here rather than handed back, capped at what was planned - the
/// same treatment (and the same reasoning) as the open-session check in
/// `commands::StartFocus`. Without the cap, a tab closed on a 30 minute timer
/// and reopened the next day would bank a day of focus.
pub async fn active_session(
    State(state): State<AppState>,
) -> Result<Json<Option<StartedSession>>, AppError> {
    let open: Option<FocusSession> = sqlx::query_as(&format!(
        "SELECT {SESSION_COLUMNS} FROM focus_sessions \
         WHERE ended_at IS NULL ORDER BY started_at DESC LIMIT 1"
    ))
    .fetch_optional(&state.pool)
    .await?;
    let Some(session) = open else { return Ok(Json(None)) };

    // Mirrors end_session's arithmetic: wall clock minus banked pause minus
    // the pause currently open, so a session left paused doesn't age out.
    let paused_now = session.paused_at.map(|p| (Utc::now() - p).num_seconds()).unwrap_or(0);
    let active_secs =
        (Utc::now() - session.started_at).num_seconds() - session.paused_seconds as i64 - paused_now;
    if active_secs >= session.planned_minutes as i64 * 60 {
        sqlx::query(
            "UPDATE focus_sessions SET ended_at = now(), actual_minutes = $2, completed = false \
             WHERE id = $1 AND ended_at IS NULL",
        )
        .bind(session.id)
        .bind(session.planned_minutes)
        .execute(&state.pool)
        .await?;
        return Ok(Json(None));
    }

    let title: (String,) = sqlx::query_as(
        "SELECT COALESCE(t.title, c.name, f.label, 'something') FROM focus_sessions f \
         LEFT JOIN tasks t ON t.id = f.task_id \
         LEFT JOIN cadences c ON c.id = f.cadence_id \
         WHERE f.id = $1",
    )
    .bind(session.id)
    .fetch_one(&state.pool)
    .await?;
    Ok(Json(Some(StartedSession { session, title: title.0 })))
}

/// The most recently ended session, `timed_out` and all - polled by a local
/// script (not the web app) so a desktop notification can fire when a
/// session's planned time actually ran out while you were away from the
/// screen, which is the one moment the in-tab chime can't reach you.
pub async fn last_ended_session(
    State(state): State<AppState>,
) -> Result<Json<Option<StartedSession>>, AppError> {
    let ended: Option<FocusSession> = sqlx::query_as(&format!(
        "SELECT {SESSION_COLUMNS} FROM focus_sessions \
         WHERE ended_at IS NOT NULL ORDER BY ended_at DESC LIMIT 1"
    ))
    .fetch_optional(&state.pool)
    .await?;
    let Some(session) = ended else { return Ok(Json(None)) };

    let title: (String,) = sqlx::query_as(
        "SELECT COALESCE(t.title, c.name, f.label, 'something') FROM focus_sessions f \
         LEFT JOIN tasks t ON t.id = f.task_id \
         LEFT JOIN cadences c ON c.id = f.cadence_id \
         WHERE f.id = $1",
    )
    .bind(session.id)
    .fetch_one(&state.pool)
    .await?;
    Ok(Json(Some(StartedSession { session, title: title.0 })))
}

#[derive(Debug, Deserialize)]
struct EndBody {
    completed: bool,
    token: Option<String>,
    tz_offset_min: Option<i32>,
    // Set only by the client's own planned-time-elapsed detection
    // (focusEngine.ts's scheduleTick), never by the Stop/finish-early buttons -
    // the one place that can tell a timeout from a deliberate early stop,
    // since the server sees identical requests for both. Drives whether the
    // local poller in scripts/clarity-notify.sh/.plist should ping a desktop
    // notification for this session.
    #[serde(default)]
    timed_out: bool,
}

fn authorized(state: &AppState, headers: &HeaderMap, body_token: Option<&str>) -> bool {
    let provided = headers
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .or(body_token);
    provided == Some(state.auth_token.as_str())
}

/// Ends a running session. Reached two ways: the interactive Stop/complete
/// button (bearer header) and `navigator.sendBeacon` on tab close (which can't
/// set headers, so the token rides in the body). This route therefore lives
/// outside the shared bearer middleware and checks the token itself, and reads
/// a raw String body so a text/plain beacon (no CORS preflight) parses too.
///
/// Idempotent: the UPDATE only touches a session that hasn't ended yet, so a
/// beacon and a Stop click racing on the same session write exactly one logs
/// row between them.
pub async fn end_session(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    body: String,
) -> Result<Json<FocusSession>, AppError> {
    let end: EndBody =
        serde_json::from_str(&body).map_err(|_| AppError::BadRequest("bad body".into()))?;
    if !authorized(&state, &headers, end.token.as_deref()) {
        return Err(AppError::Unauthorized);
    }
    undo::begin(&state);

    // Subtract accumulated paused_seconds, plus whatever's elapsed in an
    // still-open pause (ending mid-pause is allowed), from the wall-clock
    // span so actual_minutes reflects time actually worked.
    let updated: Option<FocusSession> = sqlx::query_as(&format!(
        "UPDATE focus_sessions SET \
            ended_at = now(), \
            actual_minutes = GREATEST(0, ROUND(( \
                EXTRACT(EPOCH FROM (now() - started_at)) - paused_seconds \
                - COALESCE(EXTRACT(EPOCH FROM (now() - paused_at)), 0) \
                - afk_seconds - COALESCE(EXTRACT(EPOCH FROM (now() - afk_at)), 0) \
            ) / 60.0))::int, \
            completed = $2, \
            timed_out = $3 \
         WHERE id = $1 AND ended_at IS NULL \
         RETURNING {SESSION_COLUMNS}"
    ))
    .bind(id)
    .bind(end.completed)
    .bind(end.timed_out)
    .fetch_optional(&state.pool)
    .await?;

    let Some(session) = updated else {
        // Already ended (or never existed): return the current row if present
        // and write no second logs entry.
        let existing: Option<FocusSession> =
            sqlx::query_as(&format!("SELECT {SESSION_COLUMNS} FROM focus_sessions WHERE id = $1"))
                .bind(id)
                .fetch_optional(&state.pool)
                .await?;
        return existing.map(Json).ok_or(AppError::NotFound);
    };

    let title = if let Some(task_id) = session.task_id {
        let (title,): (String,) = sqlx::query_as("SELECT title FROM tasks WHERE id = $1")
            .bind(task_id)
            .fetch_one(&state.pool)
            .await?;
        title
    } else if let Some(cadence_id) = session.cadence_id {
        let (name,): (String,) = sqlx::query_as("SELECT name FROM cadences WHERE id = $1")
            .bind(cadence_id)
            .fetch_one(&state.pool)
            .await?;
        name
    } else {
        let (label,): (Option<String>,) = sqlx::query_as("SELECT label FROM focus_sessions WHERE id = $1")
            .bind(session.id)
            .fetch_one(&state.pool)
            .await?;
        label.unwrap_or_else(|| "something".into())
    };

    let data = FocusSessionData {
        session_id: session.id,
        task_id: session.task_id,
        cadence_id: session.cadence_id,
        title: title.clone(),
        planned_minutes: session.planned_minutes,
        actual_minutes: session.actual_minutes.unwrap_or(0),
        completed: session.completed,
    };
    let log: crate::models::Log = sqlx::query_as(
        "INSERT INTO logs (raw_input, parsed_type, data) VALUES ($1, 'focus_session', $2) \
         RETURNING id, created_at, raw_input, parsed_type, data",
    )
    .bind(format!("focus: {title}"))
    .bind(serde_json::to_value(&data).unwrap())
    .fetch_one(&state.pool)
    .await?;
    let mut log_ids = vec![log.id];

    // A completed cadence-tied session also counts as today's cadence
    // completion, same as saying "did sat practice" through the text input.
    if session.completed {
        if let Some(cadence_id) = session.cadence_id {
            let completion = cadences::log_completion(
                &state,
                cadence_id,
                &title,
                &format!("focus: {title}"),
                end.tz_offset_min.unwrap_or(0),
                None,
            )
            .await?;
            if let Some(completion) = completion {
                log_ids.push(completion.id);
            }
        }
    }

    undo::record(&state, Effect::LogsCreated(log_ids));

    Ok(Json(session))
}

pub async fn pause_session(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
) -> Result<Json<FocusSession>, AppError> {
    let session: Option<FocusSession> = sqlx::query_as(&format!(
        "UPDATE focus_sessions SET paused_at = now() \
         WHERE id = $1 AND ended_at IS NULL AND paused_at IS NULL \
         RETURNING {SESSION_COLUMNS}"
    ))
    .bind(id)
    .fetch_optional(&state.pool)
    .await?;
    session.map(Json).ok_or(AppError::NotFound)
}

pub async fn resume_session(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
) -> Result<Json<FocusSession>, AppError> {
    let session: Option<FocusSession> = sqlx::query_as(&format!(
        "UPDATE focus_sessions SET \
            paused_seconds = paused_seconds + GREATEST(0, EXTRACT(EPOCH FROM (now() - paused_at)))::int, \
            paused_at = NULL \
         WHERE id = $1 AND ended_at IS NULL AND paused_at IS NOT NULL \
         RETURNING {SESSION_COLUMNS}"
    ))
    .bind(id)
    .fetch_optional(&state.pool)
    .await?;
    session.map(Json).ok_or(AppError::NotFound)
}

#[derive(Debug, Deserialize)]
pub struct AfkBody {
    pub on: bool,
}

/// Away from keyboard. The session keeps running, so the planned end and the
/// schedule don't move, but the time spent away is left out of
/// `actual_minutes` when the session ends. Not allowed while paused: a pause
/// already takes the time off the clock, and doing both would subtract it twice.
pub async fn afk_session(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Json(body): Json<AfkBody>,
) -> Result<Json<FocusSession>, AppError> {
    let sql = if body.on {
        format!(
            "UPDATE focus_sessions SET afk_at = now() \
             WHERE id = $1 AND ended_at IS NULL AND afk_at IS NULL AND paused_at IS NULL \
             RETURNING {SESSION_COLUMNS}"
        )
    } else {
        format!(
            "UPDATE focus_sessions SET \
                afk_seconds = afk_seconds + GREATEST(0, EXTRACT(EPOCH FROM (now() - afk_at)))::int, \
                afk_at = NULL \
             WHERE id = $1 AND ended_at IS NULL AND afk_at IS NOT NULL \
             RETURNING {SESSION_COLUMNS}"
        )
    };
    let session: Option<FocusSession> = sqlx::query_as(&sql)
        .bind(id)
        .fetch_optional(&state.pool)
        .await?;
    session.map(Json).ok_or(AppError::NotFound)
}

#[derive(Debug, Deserialize)]
pub struct ExtendBody {
    pub minutes: i32,
}

pub async fn extend_session(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Json(body): Json<ExtendBody>,
) -> Result<Json<FocusSession>, AppError> {
    if !(1..=120).contains(&body.minutes) {
        return Err(AppError::BadRequest("minutes out of range".into()));
    }
    let session: Option<FocusSession> = sqlx::query_as(&format!(
        "UPDATE focus_sessions SET planned_minutes = planned_minutes + $2 \
         WHERE id = $1 AND ended_at IS NULL \
         RETURNING {SESSION_COLUMNS}"
    ))
    .bind(id)
    .bind(body.minutes)
    .fetch_optional(&state.pool)
    .await?;
    session.map(Json).ok_or(AppError::NotFound)
}

pub async fn list_for_task(
    State(state): State<AppState>,
    Path(task_id): Path<Uuid>,
) -> Result<Json<Vec<FocusSession>>, AppError> {
    let sessions: Vec<FocusSession> = sqlx::query_as(&format!(
        "SELECT {SESSION_COLUMNS} FROM focus_sessions \
         WHERE task_id = $1 AND ended_at IS NOT NULL ORDER BY started_at DESC"
    ))
    .bind(task_id)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(sessions))
}

#[derive(Debug, Deserialize)]
pub struct HistoryQuery {
    pub days: Option<i64>,
}

/// One ended session with everything the clarity wall needs in a single round
/// trip: the display title (task title, cadence name, or free label) and the
/// task's due date when it has one, so the deadline-proximity chart can be
/// computed client-side from the same list.
#[derive(Debug, Serialize, FromRow)]
pub struct SessionHistory {
    pub id: Uuid,
    pub task_id: Option<Uuid>,
    pub cadence_id: Option<Uuid>,
    pub planned_minutes: i32,
    pub actual_minutes: Option<i32>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub completed: bool,
    pub paused_at: Option<DateTime<Utc>>,
    pub paused_seconds: i32,
    pub timed_out: bool,
    pub afk_seconds: i32,
    pub afk_at: Option<DateTime<Utc>>,
    pub title: String,
    pub due_date: Option<chrono::NaiveDate>,
}

pub async fn list_sessions(
    State(state): State<AppState>,
    Query(q): Query<HistoryQuery>,
) -> Result<Json<Vec<SessionHistory>>, AppError> {
    let days = q.days.unwrap_or(180).clamp(7, 730);
    let sessions: Vec<SessionHistory> = sqlx::query_as(
        "SELECT f.id, f.task_id, f.cadence_id, f.planned_minutes, f.actual_minutes, \
                f.started_at, f.ended_at, f.completed, f.paused_at, f.paused_seconds, \
                f.timed_out, f.afk_seconds, f.afk_at, \
                COALESCE(t.title, c.name, f.label, 'something') AS title, t.due_date AS due_date \
         FROM focus_sessions f \
         LEFT JOIN tasks t ON t.id = f.task_id \
         LEFT JOIN cadences c ON c.id = f.cadence_id \
         WHERE f.ended_at IS NOT NULL AND f.started_at >= $1 \
         ORDER BY f.started_at DESC",
    )
    .bind(Utc::now() - chrono::Duration::days(days))
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(sessions))
}
/// Minutes already sunk into each task over the last `days`, as
/// (task_id, minutes, sessions, last date). Lets the day plan tell a sidequest
/// that's nearly finished apart from one that hasn't been started.
pub async fn minutes_by_task(
    state: &AppState,
    days: i64,
) -> Result<Vec<(Uuid, i64, i64, DateTime<Utc>)>, AppError> {
    Ok(sqlx::query_as(
        "SELECT task_id, COALESCE(SUM(actual_minutes), 0)::bigint, COUNT(*)::bigint, \
                MAX(started_at) \
         FROM focus_sessions \
         WHERE task_id IS NOT NULL AND ended_at IS NOT NULL AND started_at >= $1 \
         GROUP BY task_id",
    )
    .bind(Utc::now() - chrono::Duration::days(days))
    .fetch_all(&state.pool)
    .await?)
}

/// Drop a finished session and the timeline row it wrote. Both or neither -
/// leaving the log behind would keep showing a session the sidequest no longer
/// lists, which is the confusion this button exists to clear up.
pub async fn delete_session(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, AppError> {
    let deleted: Option<(Uuid,)> =
        sqlx::query_as("DELETE FROM focus_sessions WHERE id = $1 RETURNING id")
            .bind(id)
            .fetch_optional(&state.pool)
            .await?;
    if deleted.is_none() {
        return Err(AppError::NotFound);
    }
    sqlx::query(
        "UPDATE logs SET deleted_at = now() \
         WHERE parsed_type = 'focus_session' AND deleted_at IS NULL \
         AND data->>'session_id' = $1",
    )
    .bind(id.to_string())
    .execute(&state.pool)
    .await?;
    Ok(StatusCode::NO_CONTENT)
}
