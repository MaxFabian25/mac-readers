//! Timestamps in query strings and replies: RFC 3339 with an offset in, and
//! UTC with milliseconds out.

use thiserror::Error;
use time::{
    Date, OffsetDateTime, UtcOffset, format_description::FormatItem,
    format_description::well_known::Rfc3339, macros,
};

const ISO_MILLIS: &[FormatItem<'static>] = macros::format_description!(
    "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z"
);
const ISO_DATE: &[FormatItem<'static>] = macros::format_description!("[year]-[month]-[day]");

/// Why a query string does not name a time window.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum WindowError {
    #[error("query parameter `{0}` is required")]
    Missing(&'static str),
    #[error("query parameter `{0}` appears more than once")]
    Repeated(String),
    #[error("unknown query parameter `{0}`; only `from` and `to` are accepted")]
    Unknown(String),
    #[error("`{0}` is not an RFC 3339 timestamp with an offset, such as 2026-12-10T00:00:00Z")]
    Timestamp(&'static str),
    #[error("`from` must be before `to`")]
    Empty,
    #[error("the window is longer than {0} days")]
    TooLong(i64),
}

/// An instant in UTC with milliseconds, such as `2026-12-10T09:30:00.000Z`.
#[must_use]
pub fn iso_utc(instant: OffsetDateTime) -> Option<String> {
    instant.to_offset(UtcOffset::UTC).format(ISO_MILLIS).ok()
}

/// A day with no time, such as `2026-12-10`.
#[must_use]
pub fn iso_date(date: Date) -> Option<String> {
    date.format(ISO_DATE).ok()
}

/// Parses a still percent-encoded query value as an RFC 3339 timestamp with
/// an offset.
#[must_use]
pub fn parse_instant(raw: &str) -> Option<OffsetDateTime> {
    OffsetDateTime::parse(&percent_decode(raw)?, &Rfc3339).ok()
}

/// Decodes `%XX` escapes. A bare `+` stays a plus sign, because offsets and
/// phone numbers use it. Returns `None` for a broken escape or bytes that are
/// not UTF-8.
#[must_use]
pub fn percent_decode(raw: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(raw.len());
    let mut rest = raw.as_bytes();
    while let Some((&first, tail)) = rest.split_first() {
        if first == b'%' {
            let hex = tail.get(..2)?;
            if !hex.iter().all(u8::is_ascii_hexdigit) {
                return None;
            }
            let text = std::str::from_utf8(hex).ok()?;
            bytes.push(u8::from_str_radix(text, 16).ok()?);
            rest = tail.get(2..)?;
        } else {
            bytes.push(first);
            rest = tail;
        }
    }
    String::from_utf8(bytes).ok()
}

/// The `from` and `to` of a query string such as
/// `from=2026-12-10T00:00:00Z&to=2026-12-17T00:00:00Z`, with `from` before
/// `to` when both are given.
///
/// # Errors
///
/// Returns a [`WindowError`] naming the first problem found.
pub fn parse_window(
    query: &str,
) -> Result<(Option<OffsetDateTime>, Option<OffsetDateTime>), WindowError> {
    let (mut from, mut to) = (None, None);
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let (slot, name) = match key {
            "from" => (&mut from, "from"),
            "to" => (&mut to, "to"),
            other => return Err(WindowError::Unknown(other.to_owned())),
        };
        let instant = parse_instant(value).ok_or(WindowError::Timestamp(name))?;
        if slot.replace(instant).is_some() {
            return Err(WindowError::Repeated(key.to_owned()));
        }
    }
    if from.zip(to).is_some_and(|(from, to)| from >= to) {
        return Err(WindowError::Empty);
    }
    Ok((from, to))
}
