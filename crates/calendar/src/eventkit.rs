//! Reads Calendar through `EventKit`. Apple declares these calls without the
//! promises Rust needs, so objc2 marks them `unsafe`.
//!
//! The file calls only getters, the access request and the fetch by date.
//! `crates/service/tests/read_only.rs` lists every call it may make.
#![allow(unsafe_code)]

use block2::RcBlock;
use mac_readers_service::http::Access;
use mac_readers_service::sandbox::{Frameworks, Inside};
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::Bool;
use objc2_event_kit::{
    EKAuthorizationStatus, EKCalendar, EKEntityType, EKEvent, EKEventAvailability, EKEventStatus,
    EKEventStore,
};
use objc2_foundation::{NSDate, NSError, NSTimeZone};
use time::OffsetDateTime;

use crate::model::{Calendar, Event, RawEvent, RawStatus};
use crate::routes::CalendarSource;

/// Calendar data from the accounts on this Mac.
pub struct EventKitSource {
    /// Kept alive so that the pending access request has a store.
    request_store: Retained<EKEventStore>,
}

impl EventKitSource {
    #[must_use]
    pub fn new(_: &Inside<Frameworks>) -> Self {
        Self {
            request_store: new_store(),
        }
    }

    /// Asks macOS for Calendar access. The first call shows the Allow prompt;
    /// later ones answer from the stored choice.
    pub fn request_access(&self) {
        let completion = RcBlock::new(|granted: Bool, _: *mut NSError| {
            eprintln!("calendar: access granted: {}", granted.as_bool());
        });
        // SAFETY: the block pointer is valid for this call, and EventKit
        // copies the block before it returns.
        unsafe {
            self.request_store
                .requestFullAccessToEventsWithCompletion(RcBlock::as_ptr(&completion));
        }
    }
}

fn new_store() -> Retained<EKEventStore> {
    // SAFETY: `new` runs EKEventStore's plain initialiser with no arguments.
    unsafe { EKEventStore::new() }
}

/// The Mac's time zone now. Foundation caches it for the life of the process,
/// and a reader runs for weeks, so the cache is dropped first.
fn mac_time_zone() -> Retained<NSTimeZone> {
    NSTimeZone::resetSystemTimeZone();
    NSTimeZone::systemTimeZone()
}

fn ns_date(instant: OffsetDateTime) -> Retained<NSDate> {
    NSDate::dateWithTimeIntervalSince1970((instant - OffsetDateTime::UNIX_EPOCH).as_seconds_f64())
}

fn calendar_of(calendar: &EKCalendar) -> Calendar {
    // SAFETY: property getters on a live EKCalendar the store returned.
    unsafe {
        Calendar {
            id: calendar.calendarIdentifier().to_string(),
            name: calendar.title().to_string(),
            account: calendar
                .source()
                .map_or_else(String::new, |source| source.title().to_string()),
        }
    }
}

/// What `status` lets the reader do.
#[must_use]
pub fn access_of(status: EKAuthorizationStatus) -> Access {
    match status {
        EKAuthorizationStatus::FullAccess => Access::Granted,
        EKAuthorizationStatus::NotDetermined => Access::NotDetermined,
        _ => Access::Denied,
    }
}

fn raw_event(event: &EKEvent) -> RawEvent {
    // SAFETY: property getters on a live EKEvent the store returned.
    unsafe {
        let calendar = event.calendar();
        RawEvent {
            id: event.eventIdentifier().map_or_else(
                || event.calendarItemIdentifier().to_string(),
                |id| id.to_string(),
            ),
            calendar_id: calendar
                .as_ref()
                .map(|calendar| calendar.calendarIdentifier().to_string()),
            calendar: calendar.map_or_else(String::new, |calendar| calendar.title().to_string()),
            title: event.title().to_string(),
            start_unix: event.startDate().timeIntervalSince1970(),
            end_unix: event.endDate().timeIntervalSince1970(),
            all_day: event.isAllDay(),
            time_zone: event.timeZone().map(|zone| zone.name().to_string()),
            status: match event.status() {
                EKEventStatus::Canceled => RawStatus::Cancelled,
                EKEventStatus::Tentative => RawStatus::Tentative,
                EKEventStatus::Confirmed => RawStatus::Confirmed,
                _ => RawStatus::Unset,
            },
            free: event.availability() == EKEventAvailability::Free,
            location: event.location().map(|text| text.to_string()),
        }
    }
}

// Each read opens a fresh store, so a store made before the user granted
// access never answers, and no cache outlives one request.
impl CalendarSource for EventKitSource {
    fn access(&self) -> Access {
        // SAFETY: a class method that takes a plain enum value.
        access_of(unsafe { EKEventStore::authorizationStatusForEntityType(EKEntityType::Event) })
    }

    fn calendars(&self) -> Vec<Calendar> {
        autoreleasepool(|_| {
            // SAFETY: a getter on a live store that takes a plain enum value.
            let calendars = unsafe { new_store().calendarsForEntityType(EKEntityType::Event) };
            calendars
                .iter()
                .map(|calendar| calendar_of(&calendar))
                .collect()
        })
    }

    fn events(&self, from: OffsetDateTime, to: OffsetDateTime) -> Vec<Event> {
        autoreleasepool(|_| {
            let store = new_store();
            let zone = mac_time_zone();
            let offset_at = |unix: f64| {
                zone.secondsFromGMTForDate(&NSDate::dateWithTimeIntervalSince1970(unix))
            };
            // SAFETY: both dates and the store are live. None means every
            // calendar.
            let found = unsafe {
                let predicate = store.predicateForEventsWithStartDate_endDate_calendars(
                    &ns_date(from),
                    &ns_date(to),
                    None,
                );
                store.eventsMatchingPredicate(&predicate)
            };
            found
                .iter()
                .filter_map(|event| raw_event(&event).into_event(offset_at))
                .collect()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::mac_time_zone;

    #[test]
    fn a_time_zone_change_is_seen_without_a_restart() {
        for zone in ["Asia/Tokyo", "America/New_York"] {
            // SAFETY: this is the only test in the library's test binary, so
            // no other thread reads the environment while it changes.
            unsafe { std::env::set_var("TZ", zone) };
            assert_eq!(mac_time_zone().name().to_string(), zone);
        }
    }
}
