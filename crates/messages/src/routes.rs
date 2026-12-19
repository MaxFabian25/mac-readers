//! The Messages reader's routes: `GET /v1/health`,
//! `/v1/conversations?[since=ISO][&cursor=C][&limit=N][&filtered=true]` and
//! `/v1/texts?conversation=ID[&since=ISO][&cursor=C][&limit=N][&filtered=true]`.
//! [`route`] is a pure function of the request and a [`MessageSource`], so the
//! tests drive it with a made-up database. Every query value is checked before
//! anything is read.

use mac_readers_service::http::{
    API_VERSION, Access, Reply, check_request, failure, health, json, no_access, unknown_route,
};
use mac_readers_service::iso::parse_instant;
use serde::Serialize;

use crate::cursor::Cursor;
use crate::model::{Conversation, RawConversation, RawThread, Text, at_of};
use crate::store::StoreError;

pub const READER: &str = "messages";
pub const ROUTES: [&str; 3] = ["/v1/health", "/v1/conversations", "/v1/texts"];

/// The most conversations one reply holds, and the default `limit`.
pub const MAX_CONVERSATIONS: u32 = 50;
/// The most texts one reply holds.
pub const MAX_TEXTS: u32 = 200;
/// The texts one reply holds when the request names no `limit`.
pub const DEFAULT_TEXTS: u32 = 100;

/// Which rows to read: at or after `since` and after `after`, at most `take`.
/// Times are nanoseconds since 2001.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Page {
    pub since: Option<i64>,
    pub after: Option<Cursor>,
    pub take: u32,
}

/// Where texts come from: the Messages database, or a stand-in in tests.
pub trait MessageSource {
    /// Whether the texts can be read, without giving any of them.
    ///
    /// # Errors
    ///
    /// Returns [`StoreError`] saying why not.
    fn check(&self) -> Result<(), StoreError>;

    /// Conversations, newest text first. `filtered` adds the ones Messages
    /// keeps out of its main list, and blocked ones.
    ///
    /// # Errors
    ///
    /// Returns [`StoreError`] when the database cannot be read.
    fn conversations(
        &self,
        page: &Page,
        filtered: bool,
    ) -> Result<Vec<RawConversation>, StoreError>;

    /// One conversation's participants and texts, newest first, or `None`
    /// when no conversation has this id.
    ///
    /// # Errors
    ///
    /// Returns [`StoreError`] when the database cannot be read.
    fn thread(&self, conversation: i64, page: &Page) -> Result<Option<RawThread>, StoreError>;
}

#[derive(Serialize)]
struct ConversationList {
    version: u32,
    conversations: Vec<Conversation>,
    next: Option<String>,
}

#[derive(Serialize)]
struct TextList {
    version: u32,
    conversation: i64,
    texts: Vec<Text>,
    next: Option<String>,
}

/// Why a query string was refused.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum QueryError {
    #[error("query parameter `{0}` is not accepted here")]
    Unknown(String),
    #[error("query parameter `{0}` appears more than once")]
    Repeated(String),
    #[error("`conversation` must be a conversation id of 1 to 10 digits")]
    Conversation,
    #[error("`since` must be an RFC 3339 timestamp with an offset, such as 2026-12-10T00:00:00Z")]
    Since,
    #[error("`cursor` must be the `next` value of an earlier reply")]
    Cursor,
    #[error("`limit` must be a whole number from 1 to {0}")]
    Limit(u32),
    #[error("`filtered` must be true or false")]
    Filtered,
}

/// The still-encoded values of the query string for the parameters `names`,
/// in the same order.
fn values<'a, const N: usize>(
    query: &'a str,
    names: [&str; N],
) -> Result<[Option<&'a str>; N], QueryError> {
    let mut found = [None; N];
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let slot = names
            .iter()
            .position(|name| *name == key)
            .ok_or_else(|| QueryError::Unknown(key.to_owned()))?;
        if found[slot].replace(value).is_some() {
            return Err(QueryError::Repeated(key.to_owned()));
        }
    }
    Ok(found)
}

/// The page to read, which asks for one row more than the limit to see whether
/// another page follows.
fn page(
    [since, cursor, limit]: [Option<&str>; 3],
    max: u32,
    default: u32,
) -> Result<Page, QueryError> {
    let since = since
        .map(|raw| parse_instant(raw).map(at_of).ok_or(QueryError::Since))
        .transpose()?;
    let after = cursor
        .map(|raw| Cursor::parse(raw).ok_or(QueryError::Cursor))
        .transpose()?;
    let limit = limit.map_or(Ok(default), |raw| {
        raw.parse::<u32>()
            .ok()
            .filter(|limit| {
                raw.bytes().all(|byte| byte.is_ascii_digit()) && (1..=max).contains(limit)
            })
            .ok_or(QueryError::Limit(max))
    })?;
    Ok(Page {
        since,
        after,
        take: limit + 1,
    })
}

fn conversation_id(raw: Option<&str>) -> Result<i64, QueryError> {
    raw.filter(|raw| raw.len() <= 10 && raw.bytes().all(|byte| byte.is_ascii_digit()))
        .and_then(|raw| raw.parse().ok())
        .ok_or(QueryError::Conversation)
}

/// The rows to serve, and the cursor after them when another page follows.
fn split<T>(
    mut found: Vec<T>,
    page: &Page,
    key: impl Fn(&T) -> Cursor,
) -> (Vec<T>, Option<String>) {
    let limit = usize::try_from(page.take - 1).unwrap_or(usize::MAX);
    if found.len() <= limit {
        return (found, None);
    }
    found.truncate(limit);
    let next = found.last().map(|row| key(row).to_string());
    (found, next)
}

fn bad_request(error: &QueryError) -> Reply {
    failure(400, "badRequest", error.to_string())
}

fn refusal(error: &StoreError) -> Reply {
    match error {
        StoreError::Denied => no_access("Messages", Access::Denied),
        StoreError::SchemaChanged(_) => failure(500, "schemaChanged", error.to_string()),
        StoreError::Failed(_) => failure(500, "internal", error.to_string()),
    }
}

fn wants_filtered(raw: Option<&str>) -> Result<bool, QueryError> {
    match raw {
        None | Some("false") => Ok(false),
        Some("true") => Ok(true),
        Some(_) => Err(QueryError::Filtered),
    }
}

fn conversations(query: &str, source: &impl MessageSource) -> Reply {
    let parsed = values(query, ["since", "cursor", "limit", "filtered"]).and_then(
        |[since, cursor, limit, filtered]| {
            let page = page([since, cursor, limit], MAX_CONVERSATIONS, MAX_CONVERSATIONS)?;
            Ok((page, wants_filtered(filtered)?))
        },
    );
    let (page, filtered) = match parsed {
        Ok(parsed) => parsed,
        Err(error) => return bad_request(&error),
    };
    match source.conversations(&page, filtered) {
        Err(error) => refusal(&error),
        Ok(found) => {
            let (rows, next) = split(found, &page, |row| Cursor {
                at: row.at,
                id: row.id,
            });
            json(
                200,
                &ConversationList {
                    version: API_VERSION,
                    conversations: rows
                        .into_iter()
                        .map(RawConversation::into_conversation)
                        .collect(),
                    next,
                },
            )
        }
    }
}

fn texts(query: &str, source: &impl MessageSource) -> Reply {
    let names = ["conversation", "since", "cursor", "limit", "filtered"];
    let parsed = values(query, names).and_then(|[conversation, since, cursor, limit, filtered]| {
        let page = page([since, cursor, limit], MAX_TEXTS, DEFAULT_TEXTS)?;
        Ok((
            conversation_id(conversation)?,
            page,
            wants_filtered(filtered)?,
        ))
    });
    let (conversation, page, filtered) = match parsed {
        Ok(parsed) => parsed,
        Err(error) => return bad_request(&error),
    };
    match source.thread(conversation, &page) {
        Err(error) => refusal(&error),
        Ok(None) => failure(404, "notFound", "no conversation has this id"),
        // Ids are small numbers, so an agent could guess one that the list of
        // conversations left out.
        Ok(Some(thread)) if thread.filtered && !filtered => failure(
            403,
            "filtered",
            "this conversation is with an unknown sender, junk or blocked, and is read only if you ask for filtered conversations",
        ),
        Ok(Some(thread)) => {
            let (rows, next) = split(thread.texts, &page, |row| Cursor {
                at: row.at,
                id: row.id,
            });
            json(
                200,
                &TextList {
                    version: API_VERSION,
                    conversation,
                    texts: rows
                        .into_iter()
                        .map(|row| row.into_text(&thread.participants))
                        .collect(),
                    next,
                },
            )
        }
    }
}

/// Answers one request.
pub fn route(method: &str, host: Option<&str>, url: &str, source: &impl MessageSource) -> Reply {
    if let Err(refusal) = check_request(method, host) {
        return refusal;
    }
    let (path, query) = url.split_once('?').unwrap_or((url, ""));
    match path {
        "/v1/health" => match source.check() {
            Ok(()) => health(READER, Access::Granted),
            Err(StoreError::Denied) => health(READER, Access::Denied),
            Err(error) => refusal(&error),
        },
        "/v1/conversations" => conversations(query, source),
        "/v1/texts" => texts(query, source),
        _ => unknown_route(&ROUTES),
    }
}
