//! The Reminders reader's routes: `GET /v1/health` and
//! `/v1/reminders[?from=ISO][&to=ISO]`. [`route`] is a pure function of the
//! request and a [`ReminderSource`], so the tests drive it with made-up
//! reminders, including sources that answer late, twice or never.

use std::time::Duration;

use mac_readers_service::http::{
    API_VERSION, Access, Reply, check_request, failure, health, json, no_access, unknown_route,
};
use mac_readers_service::iso::{iso_utc, parse_window};
use serde::Serialize;

use crate::completion::{self, Completion, Outcome};
use crate::model::{RawReminder, Reminder, Window, served};

pub const READER: &str = "reminders";
pub const ROUTES: [&str; 2] = ["/v1/health", "/v1/reminders"];

/// Where reminders come from: `EventKit`, or made-up ones in tests.
pub trait ReminderSource {
    /// What [`ReminderSource::cancel`] needs to cancel a fetch.
    type Fetch;

    fn access(&self) -> Access;

    /// Starts fetching the open reminders within `window`'s
    /// [`Window::fetch_bounds`] and returns without waiting. Called only when
    /// access is granted.
    fn start(&self, window: &Window, completion: Completion<Vec<RawReminder>>) -> Self::Fetch;

    /// Cancels a fetch that did not deliver within [`ReminderSource::timeout`].
    fn cancel(&self, fetch: Self::Fetch);

    fn timeout(&self) -> Duration {
        Duration::from_secs(10)
    }
}

#[derive(Serialize)]
struct ReminderList {
    version: u32,
    from: Option<String>,
    to: Option<String>,
    reminders: Vec<Reminder>,
}

/// Answers one request.
pub fn route(method: &str, host: Option<&str>, url: &str, source: &impl ReminderSource) -> Reply {
    if let Err(refusal) = check_request(method, host) {
        return refusal;
    }
    let (path, query) = url.split_once('?').unwrap_or((url, ""));
    let access = source.access();
    match path {
        "/v1/health" if access == Access::Granted => {
            // Permission alone does not show that Reminders answers.
            let everything = Window {
                from: None,
                to: None,
            };
            match reminders(&everything, source) {
                reply if reply.status == 200 => health(READER, access),
                refusal => refusal,
            }
        }
        "/v1/health" => health(READER, access),
        "/v1/reminders" if access != Access::Granted => no_access("Reminders", access),
        "/v1/reminders" => match parse_window(query) {
            Err(error) => failure(400, "badRequest", error.to_string()),
            Ok((from, to)) => reminders(&Window { from, to }, source),
        },
        _ => unknown_route(&ROUTES),
    }
}

fn reminders(window: &Window, source: &impl ReminderSource) -> Reply {
    let outcome = completion::wait(
        source.timeout(),
        |completion| source.start(window, completion),
        |fetch| source.cancel(fetch),
    );
    match outcome {
        Outcome::Done(found) => json(
            200,
            &ReminderList {
                version: API_VERSION,
                from: window.from.and_then(iso_utc),
                to: window.to.and_then(iso_utc),
                reminders: served(found, window),
            },
        ),
        Outcome::TimedOut => failure(
            504,
            "timedOut",
            "Reminders did not answer in time; nothing was read",
        ),
        Outcome::Failed => failure(
            500,
            "internal",
            "reading failed inside the reader; nothing was read",
        ),
    }
}
