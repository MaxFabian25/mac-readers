//! The conversations and texts the reader serves, and how a database row
//! becomes one. A text's body comes from the `text` column of `message` or,
//! when that is empty, from `attributedBody`. Codes are removed before it is
//! cut to [`MAX_TEXT_CHARS`].

use mac_readers_service::iso::iso_utc;
use serde::Serialize;
use time::OffsetDateTime;

use crate::codes::{self, Sender};
use crate::typedstream;

/// The longest text served, in characters. A longer one is cut and marked
/// `truncated`.
pub const MAX_TEXT_CHARS: usize = 4_000;

/// 2001-01-01T00:00:00Z, where Messages counts its times from.
const MESSAGES_EPOCH_NANOS: i128 = 978_307_200 * 1_000_000_000;

/// Messages marks each attachment's place in the body with this character.
const ATTACHMENT_MARK: char = '\u{fffc}';

/// Which list Messages shows a conversation in, from `chat.is_filtered`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum List {
    Main,
    UnknownSenders,
    Junk,
    /// A value this reader does not know.
    Other,
}

impl List {
    #[must_use]
    pub fn from_code(code: Option<i64>) -> Self {
        match code {
            None | Some(0) => Self::Main,
            Some(1) => Self::UnknownSenders,
            Some(2) => Self::Junk,
            Some(_) => Self::Other,
        }
    }
}

/// The service a text went over.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum Service {
    #[serde(rename = "iMessage")]
    IMessage,
    #[serde(rename = "SMS")]
    Sms,
    #[serde(rename = "RCS")]
    Rcs,
    #[serde(rename = "satellite")]
    Satellite,
    #[serde(rename = "other")]
    Other,
}

impl Service {
    #[must_use]
    pub fn from_name(name: Option<&str>) -> Self {
        match name.map(str::trim) {
            Some("iMessage") => Self::IMessage,
            Some("SMS") => Self::Sms,
            Some("rcs" | "RCS") => Self::Rcs,
            Some("iMessageLite") => Self::Satellite,
            _ => Self::Other,
        }
    }
}

/// Why `text` is what it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TextStatus {
    /// `text` holds the text.
    Text,
    /// The text looked like it held a code, so `text` is null.
    CodeRemoved,
    /// The body could not be decoded, so `text` is null.
    Unreadable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    pub id: i64,
    pub is_group: bool,
    pub list: List,
    pub blocked: bool,
    pub group_name: Option<String>,
    /// The other participants' phone numbers, email addresses or sender names.
    pub participants: Vec<String>,
    /// The newest text's service and time.
    pub service: Service,
    pub last_text_at: Option<String>,
    pub unread_count: i64,
}

/// An attachment's file name and type, never its contents or place on disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Attachment {
    pub name: Option<String>,
    /// The MIME type, or Apple's type name when that is missing.
    #[serde(rename = "type")]
    pub kind: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Text {
    pub id: i64,
    pub sent_at: Option<String>,
    pub from_me: bool,
    /// The sender's address, or null for a text the user sent.
    pub sender: Option<String>,
    pub service: Service,
    /// Whether the user has read it, or null for a text the user sent.
    pub is_read: Option<bool>,
    pub text: Option<String>,
    pub text_status: TextStatus,
    pub truncated: bool,
    pub attachments: Vec<Attachment>,
}

/// A `chat` row with the counts the reader joined to it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawConversation {
    pub id: i64,
    pub group_name: Option<String>,
    pub list: Option<i64>,
    pub blocked: Option<i64>,
    pub people: i64,
    /// The newest text's time, in nanoseconds since 2001.
    pub at: i64,
    pub service: Option<String>,
    pub unread: i64,
    pub participants: Vec<String>,
}

/// A `message` row that is a text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawText {
    pub id: i64,
    /// Nanoseconds since 2001.
    pub at: i64,
    pub from_me: bool,
    pub sender: Option<String>,
    pub service: Option<String>,
    pub is_read: bool,
    /// The `text` column as stored, which may not be UTF-8.
    pub text: Option<Vec<u8>>,
    /// The `attributedBody` column.
    pub body: Option<Vec<u8>>,
    pub attachments: Vec<Attachment>,
}

/// One conversation's participants and a page of its texts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawThread {
    /// Whether Messages keeps the conversation out of its main list, or its
    /// sender is blocked.
    pub filtered: bool,
    pub participants: Vec<String>,
    pub texts: Vec<RawText>,
}

/// `at`, nanoseconds since 2001, as an instant in UTC.
#[must_use]
pub fn iso_at(at: i64) -> Option<String> {
    let nanos = MESSAGES_EPOCH_NANOS + i128::from(at);
    iso_utc(OffsetDateTime::from_unix_timestamp_nanos(nanos).ok()?)
}

/// `instant` in nanoseconds since 2001; 0 for an earlier one.
#[must_use]
pub fn at_of(instant: OffsetDateTime) -> i64 {
    let nanos = instant.unix_timestamp_nanos() - MESSAGES_EPOCH_NANOS;
    i64::try_from(nanos.max(0)).unwrap_or(i64::MAX)
}

impl RawConversation {
    #[must_use]
    pub fn into_conversation(self) -> Conversation {
        Conversation {
            id: self.id,
            is_group: self.people > 1,
            list: List::from_code(self.list),
            blocked: self.blocked == Some(1),
            group_name: self.group_name.filter(|name| !name.trim().is_empty()),
            participants: self.participants,
            service: Service::from_name(self.service.as_deref()),
            last_text_at: iso_at(self.at),
            unread_count: self.unread,
        }
    }
}

/// The body before codes are removed: `None` when it cannot be read.
fn body_of(text: Option<Vec<u8>>, body: Option<&[u8]>) -> Option<String> {
    match (text, body) {
        (Some(text), _) if !text.is_empty() => String::from_utf8(text)
            .ok()
            .or_else(|| body.and_then(typedstream::decode)),
        (_, Some(body)) => typedstream::decode(body),
        (_, None) => Some(String::new()),
    }
}

/// The code rule's sender for a text: its sender for a received text, and
/// for a sent one a person only when every other participant is a person.
fn code_sender(from_me: bool, sender: Option<&str>, participants: &[String]) -> Sender {
    let is_person = |address: &str| codes::sender_of(address) == Sender::Person;
    let person = if from_me {
        !participants.is_empty() && participants.iter().all(|address| is_person(address))
    } else {
        sender.is_some_and(is_person)
    };
    if person {
        Sender::Person
    } else {
        Sender::Other
    }
}

impl RawText {
    /// The served text, with codes removed by the rule for its sender.
    /// `participants` are the conversation's other participants.
    #[must_use]
    pub fn into_text(self, participants: &[String]) -> Text {
        let sender = if self.from_me { None } else { self.sender };
        let rule = code_sender(self.from_me, sender.as_deref(), participants);
        let (text, text_status, truncated) = match body_of(self.text, self.body.as_deref()) {
            None => (None, TextStatus::Unreadable, false),
            Some(body) => {
                let body: String = body.chars().filter(|c| *c != ATTACHMENT_MARK).collect();
                if codes::holds_code(&body, rule) {
                    (None, TextStatus::CodeRemoved, false)
                } else if body.chars().count() > MAX_TEXT_CHARS {
                    let cut = body.chars().take(MAX_TEXT_CHARS).collect();
                    (Some(cut), TextStatus::Text, true)
                } else {
                    (Some(body), TextStatus::Text, false)
                }
            }
        };
        Text {
            id: self.id,
            sent_at: iso_at(self.at),
            from_me: self.from_me,
            sender,
            service: Service::from_name(self.service.as_deref()),
            is_read: (!self.from_me).then_some(self.is_read),
            text,
            text_status,
            truncated,
            attachments: self.attachments,
        }
    }
}
