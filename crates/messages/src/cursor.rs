//! The `next` cursor of a list reply: the sort key of the page's last row,
//! its time in nanoseconds since 2001 and its row id, written `AT-ID`. The
//! following page starts after that key, so rows with the same time are
//! neither skipped nor repeated.

use std::fmt;

/// Where a page ends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cursor {
    pub at: i64,
    pub id: i64,
}

fn digits(text: &str, longest: usize) -> Option<i64> {
    if text.is_empty() || text.len() > longest || !text.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    text.parse().ok()
}

impl Cursor {
    /// Reads `AT-ID`: 1 to 20 digits, a hyphen, and 1 to 10 digits.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        let (at, id) = text.split_once('-')?;
        Some(Self {
            at: digits(at, 20)?,
            id: digits(id, 10)?,
        })
    }
}

impl fmt::Display for Cursor {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}-{}", self.at, self.id)
    }
}
