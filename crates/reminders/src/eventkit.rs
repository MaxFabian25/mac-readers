//! Reads Reminders through `EventKit`. Apple declares these calls without the
//! promises Rust needs, so objc2 marks them `unsafe`.
//!
//! The file calls only getters, the access request, the query for open
//! reminders, its fetch and its cancel. The two setters it calls change a copy
//! of a date and a calendar it made itself, to work out a time.
//! `crates/service/tests/read_only.rs` lists every call it may make.
#![allow(unsafe_code)]

use block2::RcBlock;
use mac_readers_service::http::Access;
use mac_readers_service::sandbox::{Frameworks, Inside};
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::{AnyObject, Bool};
use objc2_event_kit::{EKAuthorizationStatus, EKEntityType, EKEventStore, EKReminder};
use objc2_foundation::{
    NSArray, NSCalendar, NSCalendarIdentifierGregorian, NSCopying, NSDate,
    NSDateComponentUndefined, NSDateComponents, NSError, NSTimeZone,
};
use time::{Date, Month, OffsetDateTime};

use crate::completion::Completion;
use crate::model::{Due, RawReminder, Window};
use crate::routes::ReminderSource;

/// Reminders from the accounts on this Mac.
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

    /// Asks macOS for Reminders access. The first call shows the Allow prompt;
    /// later ones answer from the stored choice.
    pub fn request_access(&self) {
        let completion = RcBlock::new(|granted: Bool, _: *mut NSError| {
            eprintln!("reminders: access granted: {}", granted.as_bool());
        });
        // SAFETY: the block pointer is valid for this call, and EventKit
        // copies the block before it returns.
        unsafe {
            self.request_store
                .requestFullAccessToRemindersWithCompletion(RcBlock::as_ptr(&completion));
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

fn day_of(parts: &NSDateComponents) -> Option<Date> {
    Date::from_calendar_date(
        i32::try_from(parts.year()).ok()?,
        Month::try_from(u8::try_from(parts.month()).ok()?).ok()?,
        u8::try_from(parts.day()).ok()?,
    )
    .ok()
}

/// When `parts` say a reminder is due. A due time is read in the reminder's
/// own zone, or in `mac_zone` when it has none. A due date without a time
/// means that day on this Mac.
#[must_use]
pub fn due(parts: &NSDateComponents, mac_zone: &NSTimeZone) -> Option<Due> {
    let all_day = parts.hour() == NSDateComponentUndefined;
    let parts = parts.copy();
    if all_day || parts.timeZone().is_none() {
        parts.setTimeZone(Some(mac_zone));
    }
    // SAFETY: the identifier is a constant string that Foundation keeps alive.
    let calendar = NSCalendar::calendarWithIdentifier(unsafe { NSCalendarIdentifierGregorian })?;
    calendar.setTimeZone(mac_zone);
    let unix = calendar.dateFromComponents(&parts)?.timeIntervalSince1970();
    let since = time::Duration::checked_seconds_f64(unix)?;
    Some(Due {
        at: OffsetDateTime::UNIX_EPOCH.checked_add(since)?,
        day: if all_day { Some(day_of(&parts)?) } else { None },
    })
}

fn raw_reminder(reminder: &EKReminder, mac_zone: &NSTimeZone) -> RawReminder {
    // SAFETY: property getters on a live EKReminder that EventKit passed to
    // the fetch's completion block.
    unsafe {
        RawReminder {
            id: reminder.calendarItemIdentifier().to_string(),
            list: reminder
                .calendar()
                .map_or_else(String::new, |list| list.title().to_string()),
            title: reminder.title().to_string(),
            notes: reminder.notes().map(|notes| notes.to_string()),
            due: reminder
                .dueDateComponents()
                .and_then(|parts| due(&parts, mac_zone)),
            priority: reminder.priority(),
            completed: reminder.isCompleted(),
        }
    }
}

/// Copies the reminders that `EventKit` passed to the completion block, or
/// gives `None` when it passed none at all, which is not an empty list.
#[must_use]
pub fn read_all(
    found: Option<&NSArray<EKReminder>>,
    mac_zone: &NSTimeZone,
) -> Option<Vec<RawReminder>> {
    autoreleasepool(|_| {
        let found = found?.iter();
        Some(found.map(|one| raw_reminder(&one, mac_zone)).collect())
    })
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

// Each read opens a fresh store, so a store made before the user granted
// access never answers, and no cache outlives one request.
impl ReminderSource for EventKitSource {
    /// The store that runs the fetch, and the value `cancelFetchRequest` takes.
    type Fetch = (Retained<EKEventStore>, Retained<AnyObject>);

    fn access(&self) -> Access {
        // SAFETY: a class method that takes a plain enum value.
        access_of(unsafe { EKEventStore::authorizationStatusForEntityType(EKEntityType::Reminder) })
    }

    fn start(&self, window: &Window, completion: Completion<Vec<RawReminder>>) -> Self::Fetch {
        let store = new_store();
        let mac_zone = mac_time_zone();
        let (from, to) = window.fetch_bounds();
        let held = store.clone();
        let block = RcBlock::new(move |found: *mut NSArray<EKReminder>| {
            // The block holds the fetch's store for as long as EventKit holds
            // the block.
            let _ = &held;
            // SAFETY: EventKit passes nil or an array that stays valid while
            // the block runs.
            completion.deliver(|| read_all(unsafe { found.as_ref() }, &mac_zone));
        });
        // SAFETY: the dates are live, `None` means every list, and EventKit
        // copies the block before it returns. The block may run on another
        // thread; it touches only the completion's channel, the immutable
        // zone and a retain of the store.
        let fetch = unsafe {
            let predicate = store
                .predicateForIncompleteRemindersWithDueDateStarting_ending_calendars(
                    from.map(ns_date).as_deref(),
                    to.map(ns_date).as_deref(),
                    None,
                );
            store.fetchRemindersMatchingPredicate_completion(&predicate, &block)
        };
        (store, fetch)
    }

    fn cancel(&self, (store, fetch): Self::Fetch) {
        // SAFETY: `fetch` is the value that fetchRemindersMatchingPredicate
        // returned on this store.
        unsafe { store.cancelFetchRequest(&fetch) };
    }
}
