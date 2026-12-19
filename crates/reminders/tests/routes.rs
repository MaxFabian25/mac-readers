//! The Reminders reader's routes, driven with made-up reminders.

use std::cell::{Cell, RefCell};
use std::time::Duration;

use mac_readers_reminders::completion::Completion;
use mac_readers_reminders::eventkit::read_all;
use mac_readers_reminders::model::{Due, Priority, RawReminder, Window};
use mac_readers_reminders::routes::{ReminderSource, route};
use mac_readers_service::http::Access;
use objc2_foundation::NSTimeZone;
use serde_json::{Value, json};
use time::macros::{date, datetime};
use time::{OffsetDateTime, UtcOffset};

type TestResult = Result<(), Box<dyn std::error::Error>>;

/// An example reply that the tools' tests serve too, so that both sides agree on
/// every field.
macro_rules! example {
    ($name:literal) => {
        serde_json::from_str::<Value>(include_str!(concat!(
            "../../../tests/replies/",
            $name,
            ".json"
        )))
    };
}

struct Fake {
    access: Access,
    found: Vec<RawReminder>,
    asked: RefCell<Vec<Window>>,
}

impl Fake {
    fn new(access: Access, found: Vec<RawReminder>) -> Self {
        Self {
            access,
            found,
            asked: RefCell::new(Vec::new()),
        }
    }
}

impl ReminderSource for Fake {
    type Fetch = ();

    fn access(&self) -> Access {
        self.access
    }

    fn start(&self, window: &Window, completion: Completion<Vec<RawReminder>>) {
        self.asked.borrow_mut().push(*window);
        completion.deliver(|| Some(self.found.clone()));
    }

    fn cancel(&self, (): ()) {}
}

fn raw(id: &str, due: Option<Due>) -> RawReminder {
    RawReminder {
        id: id.into(),
        list: "Home".into(),
        title: id.into(),
        notes: None,
        due,
        priority: 0,
        completed: false,
    }
}

fn at(instant: OffsetDateTime) -> Due {
    Due {
        at: instant,
        day: None,
    }
}

/// A due date without a time, on a Mac `hours` from UTC.
fn day(date: time::Date, hours: i8) -> Result<Option<Due>, time::error::ComponentRange> {
    Ok(Some(Due {
        at: date
            .midnight()
            .assume_offset(UtcOffset::from_hms(hours, 0, 0)?),
        day: Some(date),
    }))
}

fn get(source: &impl ReminderSource, url: &str) -> Result<(u16, Value), serde_json::Error> {
    let reply = route("GET", Some("localhost"), url, source);
    Ok((reply.status, serde_json::from_str(&reply.body)?))
}

fn ids(body: &Value) -> Vec<&str> {
    body["reminders"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|reminder| reminder["id"].as_str())
        .collect()
}

#[test]
fn a_reminder_has_exactly_these_fields() -> TestResult {
    let mut timed = raw("timed", Some(at(datetime!(2026-12-10 09:30 UTC))));
    timed.priority = 5;
    timed.notes = Some("Bring the form".into());
    let mut undated = raw("undated", None);
    undated.notes = Some(" \n".into());
    let source = Fake::new(
        Access::Granted,
        vec![undated, timed, raw("day", day(date!(2026 - 12 - 10), 1)?)],
    );
    let (status, body) = get(&source, "/v1/reminders")?;
    assert_eq!((status, &body), (200, &example!("reminders")?), "{body}");
    // Health reads the same reminders and gives none of them.
    assert_eq!(
        get(&source, "/v1/health")?,
        (
            200,
            json!({"version": 1, "reader": "reminders", "access": "granted"})
        )
    );
    Ok(())
}

#[test]
fn only_open_reminders_due_in_the_window_are_served_in_order() -> TestResult {
    let mut done = raw("done", Some(at(datetime!(2026-12-11 08:00 UTC))));
    done.completed = true;
    let source = Fake::new(
        Access::Granted,
        vec![
            raw("later", Some(at(datetime!(2026-12-12 08:00 UTC)))),
            raw("undated", None),
            done,
            raw("b", Some(at(datetime!(2026-12-11 08:00 UTC)))),
            raw("a", Some(at(datetime!(2026-12-11 08:00 UTC)))),
            raw("at-from", Some(at(datetime!(2026-12-10 00:00 UTC)))),
            raw("before", Some(at(datetime!(2026-12-09 23:59:59 UTC)))),
            raw("at-to", Some(at(datetime!(2026-12-17 00:00 UTC)))),
        ],
    );
    let (_, body) = get(
        &source,
        "/v1/reminders?from=2026-12-10T00:00:00Z&to=2026-12-17T00:00:00Z",
    )?;
    assert_eq!(ids(&body), ["at-from", "a", "b", "later"]);
    let (_, overdue) = get(&source, "/v1/reminders?to=2026-12-10T00:00:00Z")?;
    assert_eq!(ids(&overdue), ["before"]);
    Ok(())
}

/// "Due today" must mean today on this Mac, east and west of Greenwich.
#[test]
fn a_due_date_without_a_time_belongs_to_its_day_on_this_mac() -> TestResult {
    for (hours, offset) in [
        (-11, "-11:00"),
        (-8, "-08:00"),
        (1, "%2B01:00"),
        (14, "%2B14:00"),
    ] {
        let source = Fake::new(
            Access::Granted,
            vec![
                raw("yesterday", day(date!(2026 - 12 - 09), hours)?),
                raw("today", day(date!(2026 - 12 - 10), hours)?),
                raw("tomorrow", day(date!(2026 - 12 - 11), hours)?),
            ],
        );
        let (status, body) = get(
            &source,
            &format!(
                "/v1/reminders?from=2026-12-10T00:00:00{offset}&to=2026-12-11T00:00:00{offset}"
            ),
        )?;
        assert_eq!(status, 200, "{body}");
        assert_eq!(ids(&body), ["today"], "{hours}");
        assert_eq!(body["reminders"][0]["due"], "2026-12-10", "{hours}");
    }
    Ok(())
}

#[test]
fn the_fetch_asks_for_a_day_more_on_each_side() {
    let window = Window {
        from: Some(datetime!(2026-12-10 00:00 UTC)),
        to: Some(datetime!(2026-12-17 00:00 UTC)),
    };
    assert_eq!(
        window.fetch_bounds(),
        (
            Some(datetime!(2026-12-09 00:00 UTC)),
            Some(datetime!(2026-12-18 00:00 UTC))
        )
    );
    let open = Window {
        from: None,
        to: None,
    };
    assert_eq!(open.fetch_bounds(), (None, None));
}

#[test]
fn nothing_is_fetched_without_access_or_for_a_bad_request() -> TestResult {
    for access in [Access::Denied, Access::NotDetermined] {
        let source = Fake::new(access, Vec::new());
        let (status, body) = get(&source, "/v1/reminders")?;
        assert_eq!((status, &body["error"]), (403, &json!("accessNotGranted")));
        assert!(source.asked.borrow().is_empty(), "a fetch ran");
    }
    let source = Fake::new(Access::Granted, Vec::new());
    for query in [
        "?from=2026-12-17T00:00:00Z&to=2026-12-10T00:00:00Z",
        "?to=2026-12-17T00:00:00",
        "?to=tomorrow",
        "?to=2026-12-17T00:00:00Z&list=x",
        "?to=2026-12-17T00:00:00Z&to=2026-12-18T00:00:00Z",
    ] {
        assert_eq!(
            get(&source, &format!("/v1/reminders{query}"))?.0,
            400,
            "{query}"
        );
    }
    assert_eq!(get(&source, "/v1/completed")?.0, 404);
    assert_eq!(
        route("DELETE", Some("localhost"), "/v1/reminders", &source).status,
        405
    );
    assert!(source.asked.borrow().is_empty(), "a fetch ran");
    Ok(())
}

#[derive(Clone, Copy)]
enum Answer {
    Never,
    Nil,
    Panic,
    Twice,
}

/// A source whose fetch misbehaves the way `EventKit` could.
struct Odd {
    answer: Answer,
    held: RefCell<Option<Completion<Vec<RawReminder>>>>,
    cancelled: Cell<bool>,
}

impl ReminderSource for Odd {
    type Fetch = ();

    fn access(&self) -> Access {
        Access::Granted
    }

    #[expect(clippy::panic, reason = "stands in for an objc2 nil panic")]
    fn start(&self, _: &Window, completion: Completion<Vec<RawReminder>>) {
        match self.answer {
            Answer::Never => *self.held.borrow_mut() = Some(completion),
            Answer::Nil => completion.deliver(|| read_all(None, &NSTimeZone::systemTimeZone())),
            Answer::Panic => completion.deliver(|| panic!("unexpected nil")),
            Answer::Twice => {
                completion.deliver(|| Some(vec![raw("first", None)]));
                completion.deliver(|| Some(Vec::new()));
            }
        }
    }

    fn cancel(&self, (): ()) {
        self.cancelled.set(true);
    }

    fn timeout(&self) -> Duration {
        Duration::from_millis(50)
    }
}

#[test]
fn a_fetch_that_hangs_fails_or_answers_twice_never_looks_empty() -> TestResult {
    let odd = |answer| Odd {
        answer,
        held: RefCell::new(None),
        cancelled: Cell::new(false),
    };
    let never = odd(Answer::Never);
    // Health reads too, so that it says the same.
    for url in ["/v1/reminders", "/v1/health"] {
        let (status, body) = get(&never, url)?;
        assert_eq!((status, &body["error"]), (504, &json!("timedOut")), "{url}");
        assert!(never.cancelled.take(), "the fetch was not cancelled");
        for failing in [Answer::Nil, Answer::Panic] {
            let (status, body) = get(&odd(failing), url)?;
            assert_eq!((status, &body["error"]), (500, &json!("internal")), "{url}");
        }
    }
    let (status, body) = get(&odd(Answer::Twice), "/v1/reminders")?;
    assert_eq!((status, ids(&body)), (200, vec!["first"]));
    Ok(())
}

#[test]
fn priorities_follow_rfc_5545() {
    for (value, priority) in [
        (0, Priority::None),
        (1, Priority::High),
        (4, Priority::High),
        (5, Priority::Medium),
        (6, Priority::Low),
        (9, Priority::Low),
        (10, Priority::None),
    ] {
        assert_eq!(Priority::from_rfc5545(value), priority, "{value}");
    }
}
