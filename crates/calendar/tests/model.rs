//! How the values read off an event become the served one, with made-up events.
//! Opens no event store and asks macOS for nothing.

use mac_readers_calendar::eventkit::access_of;
use mac_readers_calendar::model::{Event, RawEvent, RawStatus};
use mac_readers_service::http::Access;
use objc2_event_kit::EKAuthorizationStatus;
use objc2_foundation::{NSDate, NSString, NSTimeZone};
use serde_json::{Value, json};
use time::OffsetDateTime;
use time::macros::datetime;

type TestResult = Result<(), Box<dyn std::error::Error>>;

/// 2026-12-10T09:30:00Z.
const MORNING: f64 = 1_796_895_000.0;

fn raw() -> RawEvent {
    RawEvent {
        id: "event-1".into(),
        calendar_id: Some("calendar-1".into()),
        calendar: "Work".into(),
        title: "Planning".into(),
        start_unix: MORNING,
        end_unix: MORNING + 1800.0,
        all_day: false,
        time_zone: Some("Europe/Paris".into()),
        status: RawStatus::Confirmed,
        free: false,
        location: Some("Room 1".into()),
    }
}

/// The event as a Mac in `zone` serves it.
fn event_in(zone: &str, event: RawEvent) -> Result<Option<Event>, String> {
    let zone = NSTimeZone::timeZoneWithName(&NSString::from_str(zone))
        .ok_or_else(|| format!("no zone {zone}"))?;
    Ok(event.into_event(|unix| {
        zone.secondsFromGMTForDate(&NSDate::dateWithTimeIntervalSince1970(unix))
    }))
}

fn served(event: RawEvent) -> Result<Value, Box<dyn std::error::Error>> {
    let event = event_in("Europe/Paris", event)?.ok_or("event was dropped")?;
    Ok(serde_json::to_value(event)?)
}

#[test]
fn a_timed_event_has_exactly_these_fields_and_utc_times() -> TestResult {
    assert_eq!(
        served(raw())?,
        json!({
            "id": "event-1",
            "calendarId": "calendar-1",
            "calendar": "Work",
            "title": "Planning",
            "start": "2026-12-10T09:30:00.000Z",
            "end": "2026-12-10T10:00:00.000Z",
            "allDay": false,
            "timeZone": "Europe/Paris",
            "status": "confirmed",
            "busy": true,
            "location": "Room 1",
        })
    );
    Ok(())
}

/// The days depend on the Mac's zone, also far from UTC, on a day when the
/// clocks change and when they change at midnight, so that the next day starts
/// at one o'clock.
#[test]
fn an_all_day_event_names_its_first_and_last_day_in_every_zone() -> TestResult {
    for (zone, start, next_day, first, last) in [
        (
            "Europe/Paris",
            datetime!(2026-12-10 0:00 +1),
            datetime!(2026-12-11 0:00 +1),
            "2026-12-10",
            "2026-12-10",
        ),
        (
            "Europe/Paris",
            datetime!(2026-12-10 0:00 +1),
            datetime!(2026-12-13 0:00 +1),
            "2026-12-10",
            "2026-12-12",
        ),
        (
            "Europe/Paris",
            datetime!(2026-03-29 0:00 +1),
            datetime!(2026-03-30 0:00 +2),
            "2026-03-29",
            "2026-03-29",
        ),
        (
            "Europe/Paris",
            datetime!(2026-10-25 0:00 +2),
            datetime!(2026-10-26 0:00 +1),
            "2026-10-25",
            "2026-10-25",
        ),
        (
            "Pacific/Pago_Pago",
            datetime!(2026-12-10 0:00 -11),
            datetime!(2026-12-11 0:00 -11),
            "2026-12-10",
            "2026-12-10",
        ),
        (
            "Pacific/Kiritimati",
            datetime!(2026-12-10 0:00 +14),
            datetime!(2026-12-11 0:00 +14),
            "2026-12-10",
            "2026-12-10",
        ),
        (
            "Africa/Cairo",
            datetime!(2026-04-23 0:00 +2),
            datetime!(2026-04-24 1:00 +3),
            "2026-04-23",
            "2026-04-23",
        ),
        (
            "Africa/Cairo",
            datetime!(2026-04-24 1:00 +3),
            datetime!(2026-04-25 0:00 +3),
            "2026-04-24",
            "2026-04-24",
        ),
    ] {
        // EventKit ends the event at the next midnight or a second before it.
        for early in [0.0, 1.0] {
            let seconds = |at: OffsetDateTime| (at - OffsetDateTime::UNIX_EPOCH).as_seconds_f64();
            let mut event = raw();
            event.all_day = true;
            event.start_unix = seconds(start);
            event.end_unix = seconds(next_day) - early;
            let event = event_in(zone, event)?.ok_or("event was dropped")?;
            assert_eq!(
                (event.start.as_str(), event.end.as_str()),
                (first, last),
                "{zone}, {early} s before {next_day}"
            );
            assert!(event.all_day);
            assert_eq!(event.time_zone, None);
        }
    }
    Ok(())
}

#[test]
fn an_all_day_event_without_length_lasts_its_first_day() -> TestResult {
    let mut event = raw();
    event.all_day = true;
    event.start_unix =
        (datetime!(2026-12-10 0:00 +1) - OffsetDateTime::UNIX_EPOCH).as_seconds_f64();
    event.end_unix = event.start_unix;
    let value = served(event)?;
    assert_eq!(value["start"], "2026-12-10");
    assert_eq!(value["end"], "2026-12-10");
    Ok(())
}

#[test]
fn a_cancelled_event_and_one_without_a_real_date_are_dropped() -> TestResult {
    let mut cancelled = raw();
    cancelled.status = RawStatus::Cancelled;
    assert_eq!(event_in("Europe/Paris", cancelled)?, None);
    let mut undated = raw();
    undated.start_unix = f64::NAN;
    assert_eq!(event_in("Europe/Paris", undated)?, None);
    Ok(())
}

#[test]
fn status_free_time_and_a_blank_location_are_told_apart() -> TestResult {
    let mut event = raw();
    event.status = RawStatus::Tentative;
    event.free = true;
    event.location = Some("  ".into());
    let value = served(event)?;
    assert_eq!(value["status"], "tentative");
    assert_eq!(value["busy"], false);
    assert_eq!(value["location"], Value::Null);

    let mut unset = raw();
    unset.status = RawStatus::Unset;
    assert_eq!(served(unset)?["status"], "confirmed");
    Ok(())
}

#[test]
fn only_full_access_lets_the_reader_read() {
    for (status, access) in [
        (EKAuthorizationStatus::FullAccess, Access::Granted),
        (EKAuthorizationStatus::NotDetermined, Access::NotDetermined),
        (EKAuthorizationStatus::WriteOnly, Access::Denied),
        (EKAuthorizationStatus::Denied, Access::Denied),
        (EKAuthorizationStatus::Restricted, Access::Denied),
        (EKAuthorizationStatus(99), Access::Denied),
    ] {
        assert_eq!(access_of(status), access, "{status:?}");
    }
}
