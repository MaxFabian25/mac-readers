//! A made-up Messages database built from the public schema: only the
//! tables and columns this reader uses, in a temporary folder, holding
//! made-up rows. No test reads a real database.
#![allow(dead_code, reason = "each test file uses part of this module")]

use std::path::{Path, PathBuf};

use mac_readers_messages::routes::{MessageSource, route};
use mac_readers_messages::store::ChatDb;
use rusqlite::{Connection, params};
use serde_json::Value;
use tempfile::TempDir;

pub type TestResult = Result<(), Box<dyn std::error::Error>>;

pub const SCHEMA: &str = r"
CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT);
CREATE TABLE chat (
    ROWID INTEGER PRIMARY KEY AUTOINCREMENT, chat_identifier TEXT, display_name TEXT,
    is_filtered INTEGER DEFAULT 0, is_blackholed INTEGER DEFAULT 0
);
CREATE TABLE message (
    ROWID INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT, attributedBody BLOB,
    handle_id INTEGER DEFAULT 0, service TEXT, date INTEGER DEFAULT 0,
    is_from_me INTEGER DEFAULT 0, is_read INTEGER DEFAULT 0,
    item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0
);
CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER DEFAULT 0);
CREATE TABLE chat_recoverable_message_join (chat_id INTEGER, message_id INTEGER, delete_date INTEGER);
CREATE TABLE attachment (
    ROWID INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT, uti TEXT, mime_type TEXT, transfer_name TEXT
);
CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
";

/// 2001-01-01T00:00:00Z in Unix seconds.
pub const MESSAGES_EPOCH: i64 = 978_307_200;

/// A Unix time in the nanoseconds since 2001 that `message.date` holds.
#[must_use]
pub fn ns(unix_seconds: i64) -> i64 {
    (unix_seconds - MESSAGES_EPOCH) * 1_000_000_000
}

/// One `message` row and its link to a conversation.
#[derive(Debug, Clone)]
pub struct Msg {
    pub id: i64,
    pub chat: i64,
    pub date: i64,
    pub handle: i64,
    pub from_me: bool,
    pub service: Option<&'static str>,
    pub is_read: bool,
    pub text: Option<String>,
    pub body: Option<Vec<u8>>,
    pub item_type: i64,
    pub associated: Option<i64>,
}

impl Msg {
    #[must_use]
    pub fn new(id: i64, chat: i64, date: i64) -> Self {
        Self {
            id,
            chat,
            date,
            handle: 0,
            from_me: false,
            service: Some("iMessage"),
            is_read: false,
            text: Some(format!("Made-up text {id}")),
            body: None,
            item_type: 0,
            associated: Some(0),
        }
    }

    #[must_use]
    pub fn from(mut self, handle: i64) -> Self {
        self.handle = handle;
        self
    }

    #[must_use]
    pub fn mine(mut self) -> Self {
        self.from_me = true;
        self
    }

    #[must_use]
    pub fn read(mut self) -> Self {
        self.is_read = true;
        self
    }

    #[must_use]
    pub fn says(mut self, text: &str) -> Self {
        self.text = Some(text.to_owned());
        self
    }

    #[must_use]
    pub fn over(mut self, service: Option<&'static str>) -> Self {
        self.service = service;
        self
    }
}

/// A made-up `chat.db` in its own temporary folder.
pub struct ChatDbFile {
    folder: TempDir,
    pub path: PathBuf,
    pub writer: Connection,
}

impl ChatDbFile {
    /// An empty database with the schema above.
    pub fn new() -> Result<Self, Box<dyn std::error::Error>> {
        Self::with_schema(SCHEMA)
    }

    /// An empty database with `schema`.
    pub fn with_schema(schema: &str) -> Result<Self, Box<dyn std::error::Error>> {
        let folder = tempfile::tempdir()?;
        let path = folder.path().join("chat.db");
        let writer = Connection::open(&path)?;
        writer.execute_batch(schema)?;
        Ok(Self {
            folder,
            path,
            writer,
        })
    }

    #[must_use]
    pub fn folder(&self) -> &Path {
        self.folder.path()
    }

    pub fn handle(&self, id: i64, address: &str) -> rusqlite::Result<()> {
        self.writer.execute(
            "INSERT INTO handle (ROWID, id, service) VALUES (?1, ?2, 'iMessage')",
            params![id, address],
        )?;
        Ok(())
    }

    /// A conversation with `handles` as its other participants.
    pub fn chat(
        &self,
        id: i64,
        name: Option<&str>,
        list: i64,
        blocked: bool,
        handles: &[i64],
    ) -> rusqlite::Result<()> {
        self.writer.execute(
            "INSERT INTO chat (ROWID, chat_identifier, display_name, is_filtered, is_blackholed) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, format!("chat{id}"), name.unwrap_or(""), list, i64::from(blocked)],
        )?;
        for handle in handles {
            self.writer.execute(
                "INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (?1, ?2)",
                params![id, handle],
            )?;
        }
        Ok(())
    }

    pub fn add(&self, msg: &Msg) -> rusqlite::Result<()> {
        self.writer.execute(
            "INSERT INTO message (ROWID, text, attributedBody, handle_id, service, date, is_from_me, is_read, item_type, associated_message_type) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                msg.id,
                msg.text,
                msg.body,
                msg.handle,
                msg.service,
                msg.date,
                i64::from(msg.from_me),
                i64::from(msg.is_read),
                msg.item_type,
                msg.associated
            ],
        )?;
        self.writer.execute(
            "INSERT INTO chat_message_join (chat_id, message_id, message_date) VALUES (?1, ?2, ?3)",
            params![msg.chat, msg.id, msg.date],
        )?;
        Ok(())
    }

    /// Moves a text to Recently Deleted, as Messages does.
    pub fn delete(&self, chat: i64, message: i64) -> rusqlite::Result<()> {
        self.writer.execute(
            "DELETE FROM chat_message_join WHERE chat_id = ?1 AND message_id = ?2",
            params![chat, message],
        )?;
        self.writer.execute(
            "INSERT INTO chat_recoverable_message_join (chat_id, message_id, delete_date) VALUES (?1, ?2, 1)",
            params![chat, message],
        )?;
        Ok(())
    }

    pub fn attach(
        &self,
        message: i64,
        id: i64,
        file_on_disk: &str,
        name: Option<&str>,
        mime_type: Option<&str>,
        uti: Option<&str>,
    ) -> rusqlite::Result<()> {
        self.writer.execute(
            "INSERT INTO attachment (ROWID, filename, transfer_name, mime_type, uti) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, file_on_disk, name, mime_type, uti],
        )?;
        self.writer.execute(
            "INSERT INTO message_attachment_join (message_id, attachment_id) VALUES (?1, ?2)",
            params![message, id],
        )?;
        Ok(())
    }

    #[must_use]
    pub fn db(&self) -> ChatDb {
        ChatDb::new(self.path.clone())
    }
}

/// Sends `GET url` with `Host: localhost` and returns the status and body.
pub fn get(source: &impl MessageSource, url: &str) -> Result<(u16, Value), serde_json::Error> {
    let reply = route("GET", Some("localhost"), url, source);
    Ok((reply.status, serde_json::from_str(&reply.body)?))
}

/// The sorted keys of a JSON object.
#[must_use]
pub fn keys(value: &Value) -> Vec<String> {
    let mut keys: Vec<String> = value
        .as_object()
        .map_or_else(Vec::new, |object| object.keys().cloned().collect());
    keys.sort();
    keys
}
