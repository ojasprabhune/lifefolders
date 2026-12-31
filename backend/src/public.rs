//! What anyone can see without the password: the last month of finished nights,
//! how many sidequests were done and minutes focused each day, the latest rated
//! albums, and the cadences and sidequests switched to public by name. This is
//! the only route that reads data without the token, so every field is picked
//! by hand and nothing else is ever selected. Adding something here publishes it.

use std::collections::BTreeSet;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::State;
use axum::Json;
use chrono::{DateTime, NaiveDate, Utc};
use serde::Serialize;
use sqlx::FromRow;
use tokio::sync::Mutex;

use crate::cadences;
use crate::routes::AppError;
use crate::AppState;

/// Visitors share one answer for this long, so a busy page can't keep the
/// database awake (see the database budget in CLAUDE.md).
const FRESH_FOR: Duration = Duration::from_secs(10 * 60);
const CADENCE_DAYS: i64 = 28;
/// The days are the ones lived here, wherever the visitor is.
const HOME_ZONE: &str = "America/Los_Angeles";

#[derive(Serialize, FromRow, Clone)]
pub struct Night {
    night_date: String,
    sleep_start: DateTime<Utc>,
    sleep_end: DateTime<Utc>,
    duration_min: i32,
}

#[derive(Serialize, Clone)]
pub struct PublicCadence {
    name: String,
    dates: Vec<NaiveDate>,
    due_dates: Vec<NaiveDate>,
    current_streak: i64,
    unit: String,
}

/// Totals only: which sidequests, and what the focus was on, stay private.
#[derive(Serialize, FromRow, Clone)]
pub struct Day {
    date: NaiveDate,
    done: i64,
    focus_min: i64,
}

#[derive(Serialize, FromRow, Clone)]
pub struct PublicTask {
    title: String,
    status: String,
}

#[derive(Serialize, FromRow, Clone)]
pub struct Album {
    title: String,
    artist: String,
    rating: f64,
}

#[derive(Serialize, Clone)]
pub struct PublicView {
    today: NaiveDate,
    nights: Vec<Night>,
    cadences: Vec<PublicCadence>,
    days: Vec<Day>,
    tasks: Vec<PublicTask>,
    albums: Vec<Album>,
}

pub type PublicCache = Arc<Mutex<Option<(Instant, PublicView)>>>;

pub async fn view(State(state): State<AppState>) -> Result<Json<PublicView>, AppError> {
    // Held across the queries, so a crowd arriving at once asks only once.
    let mut cache = state.public_cache.lock().await;
    if let Some((at, view)) = cache.as_ref() {
        if at.elapsed() < FRESH_FOR {
            return Ok(Json(view.clone()));
        }
    }

    // Finished nights only: a night with no end would say "asleep right now".
    let nights: Vec<Night> = sqlx::query_as(
        "SELECT data->>'night_date' AS night_date, \
                (data->>'sleep_start')::timestamptz AS sleep_start, \
                (data->>'sleep_end')::timestamptz AS sleep_end, \
                (data->>'duration_min')::int AS duration_min \
         FROM logs \
         WHERE parsed_type = 'sleep' AND deleted_at IS NULL \
           AND data->>'night_date' IS NOT NULL AND data->>'sleep_start' IS NOT NULL \
           AND data->>'sleep_end' IS NOT NULL AND data->>'duration_min' IS NOT NULL \
         ORDER BY data->>'night_date' DESC, created_at DESC LIMIT 30",
    )
    .fetch_all(&state.pool)
    .await?;

    let (today,): (NaiveDate,) = sqlx::query_as("SELECT (now() AT TIME ZONE $1)::date")
        .bind(HOME_ZONE)
        .fetch_one(&state.pool)
        .await?;
    let mut shown = Vec::new();
    for cadence in cadences::active_cadences(&state).await?.into_iter().filter(|c| c.public) {
        // Every completion, so a streak older than the window is still whole.
        let done: Vec<(NaiveDate,)> = sqlx::query_as(
            "SELECT DISTINCT (created_at AT TIME ZONE $2)::date FROM logs \
             WHERE parsed_type = 'cadence_completion' AND deleted_at IS NULL \
               AND data->>'cadence_id' = $1 AND created_at > now() - interval '400 days'",
        )
        .bind(cadence.id.to_string())
        .bind(HOME_ZONE)
        .fetch_all(&state.pool)
        .await?;
        let done: BTreeSet<NaiveDate> = done.into_iter().map(|(d,)| d).collect();
        let c = cadences::summarize(&cadence, done, CADENCE_DAYS, today, today - chrono::Duration::days(400));
        shown.push(PublicCadence {
            name: cadence.name,
            dates: c.dates,
            due_dates: c.due_dates,
            current_streak: c.current_streak,
            unit: c.unit,
        });
    }

    let days: Vec<Day> = sqlx::query_as(
        "SELECT date, SUM(done)::bigint AS done, SUM(focus_min)::bigint AS focus_min FROM ( \
             SELECT (completed_at AT TIME ZONE $1)::date AS date, 1 AS done, 0 AS focus_min \
             FROM tasks WHERE status = 'done' AND archived_at IS NULL \
               AND completed_at > now() - interval '60 days' \
             UNION ALL \
             SELECT (started_at AT TIME ZONE $1)::date, 0, COALESCE(actual_minutes, 0) \
             FROM focus_sessions WHERE ended_at IS NOT NULL \
               AND started_at > now() - interval '60 days' \
         ) AS d GROUP BY date ORDER BY date",
    )
    .bind(HOME_ZONE)
    .fetch_all(&state.pool)
    .await?;

    let tasks: Vec<PublicTask> = sqlx::query_as(
        "SELECT title, status FROM tasks \
         WHERE public AND archived_at IS NULL \
           AND (status <> 'done' OR completed_at > now() - interval '30 days') \
         ORDER BY CASE status WHEN 'in_progress' THEN 0 WHEN 'not_started' THEN 1 ELSE 2 END, \
                  completed_at DESC NULLS LAST, created_at DESC LIMIT 8",
    )
    .fetch_all(&state.pool)
    .await?;

    let albums: Vec<Album> = sqlx::query_as(
        "SELECT data->>'title' AS title, data->>'artist' AS artist, \
                (data->>'rating')::float8 AS rating \
         FROM logs WHERE parsed_type = 'album' AND deleted_at IS NULL \
           AND data->>'title' IS NOT NULL AND data->>'artist' IS NOT NULL \
           AND data->>'rating' IS NOT NULL \
         ORDER BY created_at DESC LIMIT 4",
    )
    .fetch_all(&state.pool)
    .await?;

    let view = PublicView { today, nights, cadences: shown, days, tasks, albums };
    *cache = Some((Instant::now(), view.clone()));
    Ok(Json(view))
}
