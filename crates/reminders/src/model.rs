//! The reminders the reader serves, and how the values read off an
//! `EKReminder` become one.

use mac_readers_service::iso::{iso_date, iso_utc};
use serde::Serialize;
use time::{Date, Duration, OffsetDateTime};

/// Which reminders a request asks for: every open one when both are `None`,
/// otherwise those due at or after `from` and before `to`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Window {
    pub from: Option<OffsetDateTime>,
    pub to: Option<OffsetDateTime>,
}

impl Window {
    /// The bounds to ask `EventKit` for: a day wider on each side, because
    /// `EventKit` places a due date without a time in a time zone of its own
    /// choosing. [`Window::holds`] then cuts the list back.
    #[must_use]
    pub fn fetch_bounds(&self) -> (Option<OffsetDateTime>, Option<OffsetDateTime>) {
        (
            self.from.and_then(|from| from.checked_sub(Duration::DAY)),
            self.to.and_then(|to| to.checked_add(Duration::DAY)),
        )
    }

    fn holds(&self, due: Option<Due>) -> bool {
        match due {
            Some(due) => {
                self.from.is_none_or(|from| from <= due.at) && self.to.is_none_or(|to| due.at < to)
            }
            None => self.from.is_none() && self.to.is_none(),
        }
    }
}

/// When a reminder is due.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Due {
    /// For a due date without a time, the start of that day on this Mac.
    pub at: OffsetDateTime,
    /// The day, for a due date without a time.
    pub day: Option<Date>,
}

/// How urgent a reminder is. `EventKit` follows RFC 5545: 0 is none, 1 to 4
/// high, 5 medium and 6 to 9 low.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Priority {
    None,
    High,
    Medium,
    Low,
}

impl Priority {
    #[must_use]
    pub fn from_rfc5545(value: usize) -> Self {
        match value {
            1..=4 => Self::High,
            5 => Self::Medium,
            6..=9 => Self::Low,
            _ => Self::None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reminder {
    pub id: String,
    pub list: String,
    pub title: String,
    /// An instant in UTC, a day for a due date without a time, or null.
    pub due: Option<String>,
    pub all_day: bool,
    pub priority: Priority,
    pub notes: Option<String>,
}

/// The values read off one `EKReminder`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawReminder {
    pub id: String,
    pub list: String,
    pub title: String,
    pub notes: Option<String>,
    pub due: Option<Due>,
    /// `EventKit`'s priority, 0 to 9.
    pub priority: usize,
    pub completed: bool,
}

/// The served reminders: the open ones in `window`, in the order they are due
/// and then by title, with the undated ones last.
#[must_use]
pub fn served(mut found: Vec<RawReminder>, window: &Window) -> Vec<Reminder> {
    found.retain(|raw| !raw.completed && window.holds(raw.due));
    found.sort_by(|a, b| {
        let key = |raw: &RawReminder| (raw.due.is_none(), raw.due.map(|due| due.at));
        key(a).cmp(&key(b)).then_with(|| a.title.cmp(&b.title))
    });
    found
        .into_iter()
        .map(|raw| Reminder {
            id: raw.id,
            list: raw.list,
            title: raw.title,
            due: raw
                .due
                .and_then(|due| due.day.map_or_else(|| iso_utc(due.at), iso_date)),
            all_day: raw.due.is_some_and(|due| due.day.is_some()),
            priority: Priority::from_rfc5545(raw.priority),
            notes: raw.notes.filter(|text| !text.trim().is_empty()),
        })
        .collect()
}
