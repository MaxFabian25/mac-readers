//! Reads the Messages database. [`open`] is the only place that opens it:
//! read-only by the open flag and the URI, with `query_only` on and an
//! authorizer that lets a statement only read. Each request opens and closes
//! its own connection, so no long read holds up Messages.

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags, Row, params};

use crate::cursor::Cursor;
use crate::model::{Attachment, RawConversation, RawText, RawThread};
use crate::routes::{MessageSource, Page};
use crate::sql;

const HEX: &[u8; 16] = b"0123456789ABCDEF";

/// How long a read waits while Messages holds a lock.
const BUSY_TIMEOUT: Duration = Duration::from_secs(2);

/// Why a read failed. None of these carries data from the database.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum StoreError {
    /// macOS refused to open the file, which needs Full Disk Access.
    #[error("macOS refused to open chat.db")]
    Denied,
    /// A statement names a table or column the database lacks. Holds
    /// `SQLite`'s message, which names it.
    #[error("this macOS version's chat.db lacks a table or column the reader needs: {0}")]
    SchemaChanged(String),
    /// Any other reason, in fixed words.
    #[error("reading chat.db failed, so nothing was read: {0}")]
    Failed(String),
}

impl From<rusqlite::Error> for StoreError {
    fn from(error: rusqlite::Error) -> Self {
        match error {
            rusqlite::Error::SqliteFailure(_, Some(message))
            | rusqlite::Error::SqlInputError { msg: message, .. }
                if message.starts_with("no such ") =>
            {
                Self::SchemaChanged(message)
            }
            // The code's own description. SQLite's message could name more.
            rusqlite::Error::SqliteFailure(code, _) => Self::Failed(code.to_string()),
            _ => Self::Failed("a value of another kind than expected".to_owned()),
        }
    }
}

/// The reader's authorizer: a statement may select, read a column, call a
/// function and recurse, and nothing else, so a write, `ATTACH` or a pragma
/// fails when it is prepared.
fn reads_only(context: AuthContext<'_>) -> Authorization {
    match context.action {
        AuthAction::Select
        | AuthAction::Read { .. }
        | AuthAction::Function { .. }
        | AuthAction::Recursive => Authorization::Allow,
        _ => Authorization::Deny,
    }
}

/// `path` written for an `SQLite` URI: every byte outside the unreserved set
/// and `/` is percent-encoded, so `?`, `#` and `%` in a folder name stay part
/// of the path.
fn uri_path(path: &Path) -> String {
    let mut encoded = String::new();
    for &byte in path.as_os_str().as_encoded_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'-' | b'.' | b'_' | b'~') {
            encoded.push(char::from(byte));
        } else {
            encoded.push('%');
            for nibble in [byte >> 4, byte & 0x0f] {
                encoded.push(char::from(HEX[usize::from(nibble)]));
            }
        }
    }
    encoded
}

/// Opens the database at `path` read-only, turns `query_only` on and reads it
/// back, keeps temporary tables in memory so that no text reaches a temporary
/// file, installs [`reads_only`], and prepares every statement in [`sql::ALL`]
/// to check the schema.
///
/// # Errors
///
/// Returns [`StoreError`] saying why it could not.
pub fn open(path: &Path) -> Result<Connection, StoreError> {
    let mut connection = Connection::open_with_flags(
        format!("file:{}?mode=ro", uri_path(path)),
        OpenFlags::SQLITE_OPEN_READ_ONLY
            | OpenFlags::SQLITE_OPEN_URI
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    // Only the file itself is opened so far, so this is macOS's answer. What
    // fails from here on is the database's doing and no missing permission.
    .map_err(|_| match path.try_exists() {
        Ok(false) => StoreError::Failed("there is no such file".to_owned()),
        _ => StoreError::Denied,
    })?;
    connection.pragma_update(None, "query_only", true)?;
    if !connection.pragma_query_value(None, "query_only", |row| row.get(0))? {
        return Err(StoreError::Failed("query_only stayed off".to_owned()));
    }
    connection.pragma_update(None, "temp_store", "MEMORY")?;
    connection.busy_timeout(BUSY_TIMEOUT)?;
    connection.authorizer(Some(reads_only))?;
    for statement in sql::ALL {
        connection.prepare(statement)?;
    }
    Ok(connection)
}

/// A column as bytes, from text or a blob; `None` for null or a number.
fn bytes(row: &Row<'_>, column: usize) -> rusqlite::Result<Option<Vec<u8>>> {
    Ok(match row.get_ref(column)? {
        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => Some(bytes.to_vec()),
        ValueRef::Null | ValueRef::Integer(_) | ValueRef::Real(_) => None,
    })
}

/// A text column, or `None` when it is null or not UTF-8.
fn text(row: &Row<'_>, column: usize) -> rusqlite::Result<Option<String>> {
    Ok(bytes(row, column)?.and_then(|bytes| String::from_utf8(bytes).ok()))
}

fn flag(row: &Row<'_>, column: usize) -> rusqlite::Result<bool> {
    Ok(row.get::<_, Option<i64>>(column)?.unwrap_or(0) != 0)
}

fn participants(connection: &Connection, conversation: i64) -> rusqlite::Result<Vec<String>> {
    let mut statement = connection.prepare(sql::PARTICIPANTS)?;
    let rows = statement.query_map(params![conversation], |row| text(row, 0))?;
    rows.filter_map(Result::transpose).collect()
}

fn attachments(connection: &Connection, text_id: i64) -> rusqlite::Result<Vec<Attachment>> {
    let mut statement = connection.prepare(sql::ATTACHMENTS)?;
    let rows = statement.query_map(params![text_id], |row| {
        let mime = text(row, 1)?.filter(|mime| !mime.is_empty());
        Ok(Attachment {
            name: text(row, 0)?,
            kind: mime.or(text(row, 2)?),
        })
    })?;
    rows.collect()
}

fn cursor_parts(after: Option<Cursor>) -> (Option<i64>, Option<i64>) {
    (after.map(|cursor| cursor.at), after.map(|cursor| cursor.id))
}

/// The Messages database at a path, opened afresh for each request.
pub struct ChatDb {
    path: PathBuf,
}

impl ChatDb {
    #[must_use]
    pub fn new(path: PathBuf) -> Self {
        Self { path }
    }
}

impl MessageSource for ChatDb {
    fn check(&self) -> Result<(), StoreError> {
        open(&self.path)?.prepare(sql::PROBE)?.exists([])?;
        Ok(())
    }

    fn conversations(
        &self,
        page: &Page,
        filtered: bool,
    ) -> Result<Vec<RawConversation>, StoreError> {
        let connection = open(&self.path)?;
        let (after_at, after_id) = cursor_parts(page.after);
        let mut statement = connection.prepare(sql::CONVERSATIONS)?;
        let rows = statement.query_map(
            params![page.since, after_at, after_id, page.take, filtered],
            |row| {
                let id = row.get(0)?;
                Ok(RawConversation {
                    id,
                    group_name: text(row, 1)?,
                    list: row.get(2)?,
                    blocked: row.get(3)?,
                    people: row.get(4)?,
                    at: row.get(5)?,
                    service: text(row, 6)?,
                    unread: row.get(7)?,
                    participants: participants(&connection, id)?,
                })
            },
        )?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    fn thread(&self, conversation: i64, page: &Page) -> Result<Option<RawThread>, StoreError> {
        let connection = open(&self.path)?;
        let filtered = connection
            .prepare(sql::CONVERSATION)?
            .query_map(params![conversation], |row| flag(row, 0))?
            .next()
            .transpose()?;
        let Some(filtered) = filtered else {
            return Ok(None);
        };
        let (after_at, after_id) = cursor_parts(page.after);
        let mut statement = connection.prepare(sql::TEXTS)?;
        let rows = statement.query_map(
            params![conversation, page.since, after_at, after_id, page.take],
            |row| {
                let id = row.get(0)?;
                Ok(RawText {
                    id,
                    at: row.get(1)?,
                    from_me: flag(row, 2)?,
                    sender: text(row, 3)?,
                    service: text(row, 4)?,
                    is_read: flag(row, 5)?,
                    text: bytes(row, 6)?,
                    body: bytes(row, 7)?,
                    attachments: attachments(&connection, id)?,
                })
            },
        )?;
        let texts = rows.collect::<rusqlite::Result<_>>()?;
        Ok(Some(RawThread {
            filtered,
            participants: participants(&connection, conversation)?,
            texts,
        }))
    }
}
