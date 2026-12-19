//! The events the reader serves, and how the values read off an `EKEvent`
//! become one.

use mac_readers_service::iso::{iso_date, iso_utc};
use serde::Serialize;
use time::{Date, Duration, OffsetDateTime, UtcOffset};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Calendar {
    pub id: String,
    pub name: String,
    /// The account that holds the calendar, such as `iCloud`.
    pub account: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Confirmed,
    Tentative,
}

/// One occurrence of an event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    pub id: String,
    pub calendar_id: Option<String>,
    pub calendar: String,
    pub title: String,
    /// An instant in UTC, or for an all-day event its first day.
    pub start: String,
    /// An instant in UTC, or for an all-day event its last day.
    pub end: String,
    pub all_day: bool,
    /// The event's own time zone, or null when it has none.
    pub time_zone: Option<String>,
    pub status: Status,
    /// False for an event marked as free time.
    pub busy: bool,
    pub location: Option<String>,
}

/// `EventKit`'s status values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RawStatus {
    Unset,
    Confirmed,
    Tentative,
    Cancelled,
}

/// The values read off one `EKEvent`.
#[derive(Debug, Clone, PartialEq)]
pub struct RawEvent {
    pub id: String,
    pub calendar_id: Option<String>,
    pub calendar: String,
    pub title: String,
    /// Seconds since 1970.
    pub start_unix: f64,
    pub end_unix: f64,
    pub all_day: bool,
    pub time_zone: Option<String>,
    pub status: RawStatus,
    pub free: bool,
    pub location: Option<String>,
}

fn instant(unix: f64) -> Option<OffsetDateTime> {
    OffsetDateTime::UNIX_EPOCH.checked_add(Duration::checked_seconds_f64(unix)?)
}

/// The calendar day at `unix` where `offset` seconds are ahead of UTC.
fn local_day(unix: f64, offset: isize) -> Option<Date> {
    let offset = UtcOffset::from_whole_seconds(i32::try_from(offset).ok()?).ok()?;
    Some(instant(unix)?.checked_to_offset(offset)?.date())
}

impl RawEvent {
    /// The first and last day of an all-day event. `EventKit` ends one at
    /// 23:59:59 on its last day or at the midnight after it, so the last day is
    /// the one that holds the second before the end.
    fn days(&self, offset_at: impl Fn(f64) -> isize) -> Option<(Date, Date)> {
        let day = |unix| local_day(unix, offset_at(unix));
        let first = day(self.start_unix)?;
        Some((first, day(self.end_unix - 1.0)?.max(first)))
    }

    /// The served event, or `None` for a cancelled one or one whose dates
    /// cannot be written. `offset_at` gives the Mac's offset from UTC, in
    /// seconds, at a time in seconds since 1970.
    #[must_use]
    pub fn into_event(self, offset_at: impl Fn(f64) -> isize) -> Option<Event> {
        let status = match self.status {
            RawStatus::Cancelled => return None,
            RawStatus::Tentative => Status::Tentative,
            RawStatus::Unset | RawStatus::Confirmed => Status::Confirmed,
        };
        let (start, end) = if self.all_day {
            let (first, last) = self.days(offset_at)?;
            (iso_date(first)?, iso_date(last)?)
        } else {
            (
                iso_utc(instant(self.start_unix)?)?,
                iso_utc(instant(self.end_unix)?)?,
            )
        };
        Some(Event {
            id: self.id,
            calendar_id: self.calendar_id,
            calendar: self.calendar,
            title: self.title,
            start,
            end,
            all_day: self.all_day,
            time_zone: self.time_zone.filter(|_| !self.all_day),
            status,
            busy: !self.free,
            location: self.location.filter(|text| !text.trim().is_empty()),
        })
    }
}
