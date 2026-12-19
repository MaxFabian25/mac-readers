//! The Calendar reader's routes: `GET /v1/health`, `/v1/calendars` and
//! `/v1/events?from=ISO&to=ISO`. [`route`] is a pure function of the request
//! and a [`CalendarSource`], so the tests drive it with made-up events.

use mac_readers_service::http::{
    API_VERSION, Access, Reply, check_request, failure, health, json, no_access, unknown_route,
};
use mac_readers_service::iso::{WindowError, iso_utc, parse_window};
use serde::Serialize;
use time::{Duration, OffsetDateTime};

use crate::model::{Calendar, Event};

pub const READER: &str = "calendar";
pub const ROUTES: [&str; 3] = ["/v1/health", "/v1/calendars", "/v1/events"];

/// The longest window one request may ask for.
pub const MAX_DAYS: i64 = 62;

/// Where events come from: `EventKit`, or made-up ones in tests. The reads run
/// only when [`CalendarSource::access`] is granted.
pub trait CalendarSource {
    fn access(&self) -> Access;
    fn calendars(&self) -> Vec<Calendar>;
    /// Every occurrence that overlaps `from` to `to`.
    fn events(&self, from: OffsetDateTime, to: OffsetDateTime) -> Vec<Event>;
}

#[derive(Serialize)]
struct CalendarList {
    version: u32,
    calendars: Vec<Calendar>,
}

#[derive(Serialize)]
struct EventList {
    version: u32,
    from: Option<String>,
    to: Option<String>,
    events: Vec<Event>,
}

fn window(query: &str) -> Result<(OffsetDateTime, OffsetDateTime), WindowError> {
    let (from, to) = parse_window(query)?;
    let from = from.ok_or(WindowError::Missing("from"))?;
    let to = to.ok_or(WindowError::Missing("to"))?;
    if to - from > Duration::days(MAX_DAYS) {
        return Err(WindowError::TooLong(MAX_DAYS));
    }
    Ok((from, to))
}

/// Calendar gives an empty list when its service does not answer. A Mac that
/// may be read has at least one calendar, so none at all is a failure.
fn no_calendars() -> Reply {
    failure(
        500,
        "noCalendars",
        "macOS gave it no calendars at all, so nothing was read",
    )
}

/// Answers one request.
pub fn route(method: &str, host: Option<&str>, url: &str, source: &impl CalendarSource) -> Reply {
    if let Err(refusal) = check_request(method, host) {
        return refusal;
    }
    let (path, query) = url.split_once('?').unwrap_or((url, ""));
    let access = source.access();
    match path {
        "/v1/health" if access == Access::Granted && source.calendars().is_empty() => {
            no_calendars()
        }
        "/v1/health" => health(READER, access),
        "/v1/calendars" | "/v1/events" if access != Access::Granted => {
            no_access("Calendar", access)
        }
        "/v1/calendars" => match source.calendars() {
            calendars if calendars.is_empty() => no_calendars(),
            calendars => json(
                200,
                &CalendarList {
                    version: API_VERSION,
                    calendars,
                },
            ),
        },
        "/v1/events" => match window(query) {
            Err(error) => failure(400, "badRequest", error.to_string()),
            Ok((from, to)) => {
                let mut events = source.events(from, to);
                if events.is_empty() && source.calendars().is_empty() {
                    return no_calendars();
                }
                events.sort_by(|a, b| a.start.cmp(&b.start));
                json(
                    200,
                    &EventList {
                        version: API_VERSION,
                        from: iso_utc(from),
                        to: iso_utc(to),
                        events,
                    },
                )
            }
        },
        _ => unknown_route(&ROUTES),
    }
}
