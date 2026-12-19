//! What the reader makes of `EventKit`'s answers: a list or none, the access
//! status, and when a reminder is due, from made-up date parts. Opens no event
//! store and asks macOS for nothing.

use mac_readers_reminders::eventkit::{access_of, due, read_all};
use mac_readers_reminders::model::Due;
use mac_readers_service::http::Access;
use objc2::rc::Retained;
use objc2_event_kit::EKAuthorizationStatus;
use objc2_foundation::{NSArray, NSDateComponents, NSString, NSTimeZone};
use time::OffsetDateTime;
use time::macros::{date, datetime};

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn zone(name: &str) -> Result<Retained<NSTimeZone>, String> {
    NSTimeZone::timeZoneWithName(&NSString::from_str(name)).ok_or(format!("no zone {name}"))
}

fn parts(
    (year, month, day): (isize, isize, isize),
    time: Option<(isize, isize)>,
    own_zone: Option<&str>,
) -> Result<Retained<NSDateComponents>, String> {
    let parts = NSDateComponents::new();
    parts.setYear(year);
    parts.setMonth(month);
    parts.setDay(day);
    if let Some((hour, minute)) = time {
        parts.setHour(hour);
        parts.setMinute(minute);
    }
    if let Some(name) = own_zone {
        parts.setTimeZone(Some(&*zone(name)?));
    }
    Ok(parts)
}

fn at(instant: OffsetDateTime) -> Due {
    Due {
        at: instant,
        day: None,
    }
}

/// `EventKit` passes nil when the fetch fails, and an empty list when there
/// are no reminders.
#[test]
fn no_list_is_a_failure_and_an_empty_list_is_not() -> TestResult {
    let zone = zone("Europe/Paris")?;
    assert_eq!(read_all(None, &zone), None);
    assert_eq!(read_all(Some(&*NSArray::new()), &zone), Some(Vec::new()));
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

#[test]
fn a_due_time_is_read_in_its_own_zone_or_else_the_macs() -> TestResult {
    let morning = (2026, 12, 10);
    for mac in ["Europe/Paris", "America/Los_Angeles"] {
        assert_eq!(
            due(
                &*parts(morning, Some((9, 30)), Some("Asia/Tokyo"))?,
                &*zone(mac)?
            ),
            Some(at(datetime!(2026-12-10 00:30 UTC))),
            "{mac}"
        );
    }
    let floating = parts(morning, Some((9, 30)), None)?;
    assert_eq!(
        due(&floating, &*zone("Asia/Tokyo")?),
        Some(at(datetime!(2026-12-10 00:30 UTC)))
    );
    assert_eq!(
        due(&floating, &*zone("America/New_York")?),
        Some(at(datetime!(2026-12-10 14:30 UTC)))
    );
    assert!(
        floating.timeZone().is_none(),
        "the reminder's parts changed"
    );
    Ok(())
}

#[test]
fn a_due_date_without_a_time_starts_at_midnight_on_this_mac() -> TestResult {
    for (own_zone, mac, start) in [
        (None, "Europe/Paris", datetime!(2026-12-09 23:00 UTC)),
        (None, "America/Los_Angeles", datetime!(2026-12-10 08:00 UTC)),
        (
            Some("Asia/Tokyo"),
            "America/Los_Angeles",
            datetime!(2026-12-10 08:00 UTC),
        ),
        (None, "Pacific/Kiritimati", datetime!(2026-12-09 10:00 UTC)),
    ] {
        assert_eq!(
            due(&*parts((2026, 12, 10), None, own_zone)?, &*zone(mac)?),
            Some(Due {
                at: start,
                day: Some(date!(2026 - 12 - 10)),
            }),
            "{mac}"
        );
    }
    Ok(())
}

/// Inside the hour that summer time skips, the time moves on by an hour; in
/// the hour that repeats, the first one counts.
#[test]
fn changes_to_and_from_summer_time_are_followed() -> TestResult {
    let paris = zone("Europe/Paris")?;
    for (day, time, expected) in [
        ((2026, 3, 29), (2, 30), datetime!(2026-03-29 01:30 UTC)),
        ((2026, 7, 1), (12, 0), datetime!(2026-07-01 10:00 UTC)),
        ((2026, 10, 25), (2, 30), datetime!(2026-10-25 00:30 UTC)),
    ] {
        assert_eq!(
            due(&*parts(day, Some(time), None)?, &paris),
            Some(at(expected)),
            "{day:?}"
        );
    }
    Ok(())
}
