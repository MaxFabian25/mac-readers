//! The Calendar reader's routes, driven with made-up calendars and events.

use std::cell::RefCell;

use mac_readers_calendar::model::{Calendar, Event, Status};
use mac_readers_calendar::routes::{CalendarSource, route};
use mac_readers_service::http::Access;
use serde_json::{Value, json};
use time::OffsetDateTime;
use time::macros::datetime;

type TestResult = Result<(), Box<dyn std::error::Error>>;

const WEEK: &str = "/v1/events?from=2026-12-10T00:00:00Z&to=2026-12-17T00:00:00%2B01:00";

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
    /// `EventKit` gives empty lists when Calendar's service does not answer.
    silent: bool,
    asked: RefCell<Vec<(OffsetDateTime, OffsetDateTime)>>,
}

impl Fake {
    fn new(access: Access) -> Self {
        Self {
            access,
            silent: false,
            asked: RefCell::new(Vec::new()),
        }
    }
}

fn event(id: &str, start: &str) -> Event {
    Event {
        id: id.into(),
        calendar_id: None,
        calendar: "Work".into(),
        title: "Planning".into(),
        start: start.into(),
        end: start.into(),
        all_day: false,
        time_zone: None,
        status: Status::Confirmed,
        busy: true,
        location: None,
    }
}

impl CalendarSource for Fake {
    fn access(&self) -> Access {
        self.access
    }

    fn calendars(&self) -> Vec<Calendar> {
        if self.silent {
            return Vec::new();
        }
        vec![Calendar {
            id: "calendar-1".into(),
            name: "Work".into(),
            account: "iCloud".into(),
        }]
    }

    fn events(&self, from: OffsetDateTime, to: OffsetDateTime) -> Vec<Event> {
        self.asked.borrow_mut().push((from, to));
        if self.silent || from == datetime!(2026-12-20 00:00 UTC) {
            return Vec::new();
        }
        vec![
            Event {
                location: Some("Room 1".into()),
                time_zone: Some("Europe/Paris".into()),
                end: "2026-12-12T10:30:00.000Z".into(),
                ..event("second", "2026-12-12T09:00:00.000Z")
            },
            Event {
                calendar_id: Some("calendar-1".into()),
                end: "2026-12-12".into(),
                all_day: true,
                status: Status::Tentative,
                busy: false,
                ..event("first", "2026-12-11")
            },
        ]
    }
}

fn get(source: &Fake, url: &str) -> Result<(u16, Value), serde_json::Error> {
    let reply = route("GET", Some("localhost"), url, source);
    Ok((reply.status, serde_json::from_str(&reply.body)?))
}

#[test]
fn health_reports_each_access_state() -> TestResult {
    for (access, word) in [
        (Access::Granted, "granted"),
        (Access::Denied, "denied"),
        (Access::NotDetermined, "notDetermined"),
    ] {
        assert_eq!(
            get(&Fake::new(access), "/v1/health")?,
            (
                200,
                json!({"version": 1, "reader": "calendar", "access": word})
            )
        );
    }
    Ok(())
}

#[test]
fn calendars_and_events_in_order_are_served() -> TestResult {
    let source = Fake::new(Access::Granted);
    assert_eq!(
        get(&source, "/v1/calendars")?,
        (200, example!("calendars")?)
    );
    let (status, body) = get(&source, WEEK)?;
    assert_eq!((status, &body), (200, &example!("events")?), "{body}");
    assert_eq!(
        *source.asked.borrow(),
        [(
            datetime!(2026-12-10 00:00 UTC),
            datetime!(2026-12-16 23:00 UTC)
        )]
    );
    Ok(())
}

/// A reader that may read and gets nothing must not say that all is well, nor
/// that the week is free.
#[test]
fn a_calendar_that_does_not_answer_is_an_error_and_not_a_free_week() -> TestResult {
    let mut source = Fake::new(Access::Granted);
    let free_day = "/v1/events?from=2026-12-20T00:00:00Z&to=2026-12-21T00:00:00Z";
    let (status, body) = get(&source, free_day)?;
    assert_eq!((status, &body["events"]), (200, &json!([])), "{body}");
    source.silent = true;
    for url in ["/v1/health", "/v1/calendars", WEEK] {
        let (status, body) = get(&source, url)?;
        assert_eq!(
            (status, &body["error"]),
            (500, &json!("noCalendars")),
            "{url}"
        );
    }
    Ok(())
}

#[test]
fn nothing_is_read_until_access_is_granted() -> TestResult {
    for access in [Access::Denied, Access::NotDetermined] {
        let source = Fake::new(access);
        for url in ["/v1/calendars", WEEK] {
            let (status, body) = get(&source, url)?;
            assert_eq!(status, 403);
            assert_eq!(body["error"], "accessNotGranted");
        }
        assert!(source.asked.borrow().is_empty(), "events were read");
    }
    Ok(())
}

#[test]
fn bad_windows_paths_methods_and_hosts_are_refused_unread() -> TestResult {
    let source = Fake::new(Access::Granted);
    for query in [
        "",
        "?from=2026-12-10T00:00:00Z",
        "?to=2026-12-10T00:00:00Z",
        "?from=2026-12-10T00:00:00Z&to=2026-12-10T00:00:00Z",
        "?from=2026-12-11T00:00:00Z&to=2026-12-10T00:00:00Z",
        "?from=2026-12-01T00:00:00Z&to=2027-02-01T00:00:01Z",
        "?from=2026-12-10&to=2026-12-11T00:00:00Z",
        "?from=2026-12-10T00:00:00&to=2026-12-11T00:00:00Z",
        "?from=2026-12-10T00:00:00Z&to=2026-12-11T00:00:00%2",
        "?from=2026-12-10T00:00:00Z&to=%FF",
        "?from=2026-12-10T00:00:00Z&from=2026-12-10T00:00:00Z&to=2026-12-11T00:00:00Z",
        "?from=2026-12-10T00:00:00Z&to=2026-12-11T00:00:00Z&calendar=x",
    ] {
        let (status, body) = get(&source, &format!("/v1/events{query}"))?;
        assert_eq!(
            (status, &body["error"]),
            (400, &json!("badRequest")),
            "{query}"
        );
    }
    assert_eq!(get(&source, "/v1/attendees")?.0, 404);
    for method in ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] {
        assert_eq!(route(method, Some("localhost"), WEEK, &source).status, 405);
    }
    for host in [None, Some("evil.example"), Some("localhost.evil.example")] {
        assert_eq!(route("GET", host, WEEK, &source).status, 403, "{host:?}");
    }
    assert!(source.asked.borrow().is_empty(), "events were read");
    let longest = "/v1/events?from=2026-12-01T00:00:00Z&to=2027-02-01T00:00:00Z";
    assert_eq!(get(&source, longest)?.0, 200, "62 days are allowed");
    Ok(())
}
