//! The Messages reader: serves conversations and texts (iMessage, SMS, MMS and
//! RCS) from `~/Library/Messages/chat.db` on its own private socket, with
//! one-time codes removed.

pub mod codes;
pub mod cursor;
pub mod model;
pub mod routes;
pub mod sql;
pub mod store;
pub mod typedstream;

/// The Messages database under the user's home folder. Opening it needs Full
/// Disk Access, which would let the process read Mail, Safari and every other
/// file too, so the reader's sandbox allows this one file.
pub const CHAT_DB_IN_HOME: &str = "Library/Messages/chat.db";
