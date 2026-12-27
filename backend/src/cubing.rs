//! Practice history for the Learn Cubing app. It shares this backend and its
//! password. There are only two things to do here, read events and add events,
//! so even a mistake in the app can't change or delete what is already stored.

use axum::extract::{Query, State};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::routes::AppError;
use crate::AppState;

const PAGE: i64 = 2000;
const MAX_BATCH: usize = 500;
/// The longest real event is a solve with its scramble and splits, about 300 bytes.
const MAX_EVENT_BYTES: usize = 2048;
/// Any fixed number: it only has to differ from other advisory locks in this database.
const WRITE_LOCK: i64 = 0x6375_6265;

#[derive(Deserialize)]
pub struct After {
    #[serde(default)]
    after: i64,
}

#[derive(Serialize)]
pub struct Page {
    events: Vec<Value>,
    /// Pass this back as `after` next time.
    next: i64,
    more: bool,
}

#[derive(Deserialize)]
pub struct NewEvents {
    events: Vec<Value>,
}

#[derive(Serialize)]
pub struct Added {
    added: u64,
}

/// What every event must have, whatever kind it is. The kinds themselves belong
/// to the app, so adding one there doesn't need a deploy here.
fn check(event: &Value) -> Result<Uuid, String> {
    let fields = event.as_object().ok_or("each event must be an object")?;
    let id = fields
        .get("id")
        .and_then(Value::as_str)
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or("each event needs a uuid id")?;
    if !fields.get("at").and_then(Value::as_i64).is_some_and(|at| at > 0) {
        return Err("each event needs a time".into());
    }
    if !fields.get("type").and_then(Value::as_str).is_some_and(|t| !t.is_empty() && t.len() <= 20) {
        return Err("each event needs a type".into());
    }
    if event.to_string().len() > MAX_EVENT_BYTES {
        return Err("event too large".into());
    }
    Ok(id)
}

pub async fn list(State(state): State<AppState>, Query(q): Query<After>) -> Result<Json<Page>, AppError> {
    let mut rows: Vec<(i64, Value)> =
        sqlx::query_as("SELECT seq, body FROM cubing_events WHERE seq > $1 ORDER BY seq LIMIT $2")
            .bind(q.after)
            .bind(PAGE + 1)
            .fetch_all(&state.pool)
            .await?;
    let more = rows.len() as i64 > PAGE;
    rows.truncate(PAGE as usize);
    Ok(Json(Page {
        next: rows.last().map_or(q.after, |(seq, _)| *seq),
        more,
        events: rows.into_iter().map(|(_, body)| body).collect(),
    }))
}

pub async fn add(State(state): State<AppState>, Json(new): Json<NewEvents>) -> Result<Json<Added>, AppError> {
    if new.events.len() > MAX_BATCH {
        return Err(AppError::BadRequest(format!("at most {MAX_BATCH} events at once")));
    }
    let ids = new.events.iter().map(check).collect::<Result<Vec<_>, _>>().map_err(AppError::BadRequest)?;

    let mut tx = state.pool.begin().await?;
    // One writer at a time, so a lower `seq` can't show up after a device has
    // already read past it.
    sqlx::query("SELECT pg_advisory_xact_lock($1)").bind(WRITE_LOCK).execute(&mut *tx).await?;
    let added = sqlx::query(
        "INSERT INTO cubing_events (id, body) \
         SELECT id, body FROM unnest($1::uuid[], $2::jsonb[]) WITH ORDINALITY AS e(id, body, n) \
         ORDER BY n ON CONFLICT (id) DO NOTHING",
    )
    .bind(&ids)
    .bind(&new.events)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    tx.commit().await?;
    Ok(Json(Added { added }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ID: &str = "0b0f6f4e-7f0c-4a53-9d53-0a4f3c1f0a11";

    #[test]
    fn takes_a_real_event() {
        let e = json!({ "id": ID, "at": 1_798_000_000_000i64, "type": "attempt", "caseId": "pll-t", "rating": "got", "ms": 1840, "mode": "review" });
        assert_eq!(check(&e).unwrap().to_string(), ID);
    }

    #[test]
    fn refuses_anything_malformed() {
        for bad in [
            json!("text"),
            json!({ "at": 1, "type": "solve" }),
            json!({ "id": "nope", "at": 1, "type": "solve" }),
            json!({ "id": ID, "type": "solve" }),
            json!({ "id": ID, "at": -5, "type": "solve" }),
            json!({ "id": ID, "at": 1, "type": "" }),
            json!({ "id": ID, "at": 1, "type": "x".repeat(21) }),
            json!({ "id": ID, "at": 1, "type": "solve", "scramble": "R ".repeat(2000) }),
        ] {
            assert!(check(&bad).is_err(), "{bad}");
        }
    }
}
