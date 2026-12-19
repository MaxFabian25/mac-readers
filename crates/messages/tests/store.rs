//! How the reader opens the database: read-only by flag and URI, with
//! `query_only` on, seeing the newest rows in the `-wal` file, and failing
//! with a reason that holds no data.

mod common;

use std::fs;
use std::os::unix::fs::PermissionsExt;

use common::{ChatDbFile, Msg, TestResult, get, ns};
use mac_readers_messages::routes::MessageSource;
use mac_readers_messages::store::{ChatDb, StoreError, open};
use rusqlite::hooks::{AuthContext, Authorization};
use rusqlite::params;
use rusqlite::{Connection, ErrorCode};

const WRITES: [&str; 4] = [
    "INSERT INTO handle (id) VALUES ('+12025550102')",
    "UPDATE handle SET id = 'x'",
    "DELETE FROM handle",
    "CREATE TABLE planted (x)",
];

/// Takes the authorizer off the reader's connection, to reach the layers
/// below it.
fn lift_authorizer(reader: &mut Connection) -> rusqlite::Result<()> {
    reader.authorizer(None::<fn(AuthContext<'_>) -> Authorization>)
}

fn refused_by_the_authorizer(reader: &Connection, statement: &str) -> TestResult {
    let error = reader
        .execute(statement, [])
        .err()
        .ok_or_else(|| format!("{statement}: went through"))?;
    assert_eq!(
        error.sqlite_error_code(),
        Some(ErrorCode::AuthorizationForStatementDenied),
        "{statement}: {error}"
    );
    Ok(())
}

/// The authorizer refuses reading a pragma too, so the test lifts it to
/// read `query_only`.
#[test]
fn query_only_reads_back_as_on() -> TestResult {
    let file = ChatDbFile::new()?;
    let mut reader = open(&file.path)?;
    lift_authorizer(&mut reader)?;
    let query_only: i64 = reader.pragma_query_value(None, "query_only", |row| row.get(0))?;
    assert_eq!(query_only, 1);
    Ok(())
}

/// The authorizer refuses a write and turning `query_only` off. With the
/// authorizer lifted and `query_only` turned off again, the reader's
/// connection still cannot write: the open flag and `mode=ro` refuse it.
#[test]
fn a_write_through_the_readers_connection_fails() -> TestResult {
    let file = ChatDbFile::new()?;
    file.handle(1, "+12025550101")?;
    let mut reader = open(&file.path)?;
    for statement in WRITES.into_iter().chain(["PRAGMA query_only = 0"]) {
        refused_by_the_authorizer(&reader, statement)?;
    }
    lift_authorizer(&mut reader)?;
    reader.pragma_update(None, "query_only", false)?;
    for statement in WRITES {
        let error = reader
            .execute(statement, [])
            .err()
            .ok_or("the write went through")?;
        assert_eq!(
            error.sqlite_error_code(),
            Some(ErrorCode::ReadOnly),
            "{statement}: {error}"
        );
    }
    let count: i64 = file
        .writer
        .query_row("SELECT COUNT(*) FROM handle", [], |row| row.get(0))?;
    assert_eq!(count, 1);
    Ok(())
}

/// `ATTACH` passes the open flag, `mode=ro` and `query_only`; the
/// authorizer refuses it.
#[test]
fn an_attach_through_the_readers_connection_is_refused() -> TestResult {
    let file = ChatDbFile::new()?;
    let reader = open(&file.path)?;
    refused_by_the_authorizer(&reader, "ATTACH DATABASE ':memory:' AS planted")?;
    Ok(())
}

/// Messages keeps its newest rows in `chat.db-wal` until a checkpoint. The
/// reader must see them, which an `immutable` open would not.
#[test]
fn a_text_still_in_the_wal_file_is_served() -> TestResult {
    let file = ChatDbFile::new()?;
    file.writer.pragma_update(None, "journal_mode", "WAL")?;
    file.writer.pragma_update(None, "wal_autocheckpoint", 0)?;
    file.handle(1, "+12025550101")?;
    file.chat(1, None, 0, false, &[1])?;
    file.add(&Msg::new(1, 1, ns(1_797_000_000)).from(1))?;
    file.writer
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
    file.add(&Msg::new(2, 1, ns(1_797_000_060)).from(1))?;
    let wal = fs::metadata(file.path.with_extension("db-wal"))?;
    assert!(wal.len() > 0, "the newest row is not in the -wal file");

    let (status, body) = get(&file.db(), "/v1/texts?conversation=1")?;
    assert_eq!(status, 200, "{body}");
    let ids: Vec<i64> = body["texts"]
        .as_array()
        .ok_or("no texts")?
        .iter()
        .filter_map(|text| text["id"].as_i64())
        .collect();
    assert_eq!(ids, [2, 1]);
    Ok(())
}

/// The health check must give the same reason as a request for data, so that
/// nobody is sent to System Settings for a problem that lies elsewhere.
fn fails_for_the_same_reason(db: &ChatDb, reason: &str) -> TestResult {
    for path in [
        "/v1/health",
        "/v1/conversations",
        "/v1/texts?conversation=1",
    ] {
        let (status, body) = get(db, path)?;
        assert_eq!(status, 500, "{path}: {body}");
        assert!(
            body["detail"]
                .as_str()
                .is_some_and(|detail| detail.contains(reason)),
            "{path}: {body}"
        );
    }
    Ok(())
}

/// Without Full Disk Access, macOS refuses to open the file. A file that its
/// owner may not read stands in for it.
#[test]
fn a_database_that_may_not_be_opened_is_denied() -> TestResult {
    let file = ChatDbFile::new()?;
    fs::set_permissions(&file.path, fs::Permissions::from_mode(0o000))?;
    let (status, body) = get(&file.db(), "/v1/health")?;
    assert_eq!((status, &body["access"]), (200, &"denied".into()), "{body}");
    let (status, body) = get(&file.db(), "/v1/conversations")?;
    assert_eq!(status, 403);
    assert_eq!(body["error"], "accessNotGranted");
    assert_eq!(body["access"], "denied");
    Ok(())
}

#[test]
fn a_missing_database_is_no_missing_permission() -> TestResult {
    let file = ChatDbFile::new()?;
    let path = file.folder().join("missing.db");
    fails_for_the_same_reason(&ChatDb::new(path.clone()), "there is no such file")?;
    assert!(!path.exists(), "the open created a file");
    Ok(())
}

#[test]
fn a_locked_database_is_no_missing_permission() -> TestResult {
    let file = ChatDbFile::new()?;
    file.writer.execute_batch("BEGIN EXCLUSIVE")?;
    fails_for_the_same_reason(&file.db(), "database is locked")
}

#[test]
fn a_missing_column_is_named_and_no_data_is_served() -> TestResult {
    let schema = common::SCHEMA.replace(", is_blackholed INTEGER DEFAULT 0", "");
    let file = ChatDbFile::with_schema(&schema)?;
    file.writer.execute(
        "INSERT INTO chat (ROWID, display_name) VALUES (1, ?1)",
        params!["Made-up private name"],
    )?;
    assert!(
        matches!(open(&file.path), Err(StoreError::SchemaChanged(message)) if message.contains("is_blackholed"))
    );
    let (_, body) = get(&file.db(), "/v1/conversations")?;
    assert_eq!(body["error"], "schemaChanged");
    assert!(!body.to_string().contains("Made-up private name"));
    fails_for_the_same_reason(&file.db(), "is_blackholed")
}

/// SQLite's own words can name what is in the file. The reader gives only its
/// name for the kind of error.
#[test]
fn a_damaged_database_is_described_without_what_it_holds() -> TestResult {
    let file = ChatDbFile::new()?;
    file.writer.execute_batch(
        "PRAGMA writable_schema=ON;
         UPDATE sqlite_schema SET sql='CREATE TABLE (', name='Made-up private name'
         WHERE name='handle';",
    )?;
    let own_words = rusqlite::Connection::open(&file.path)?
        .prepare("SELECT 1 FROM chat")
        .err()
        .map(|error| error.to_string());
    assert!(
        own_words.is_some_and(|words| words.contains("Made-up private name")),
        "the case no longer shows what it is for"
    );
    fails_for_the_same_reason(&file.db(), "reading chat.db failed")?;
    for path in ["/v1/health", "/v1/conversations"] {
        let (_, body) = get(&file.db(), path)?;
        assert!(!body.to_string().contains("private name"), "{body}");
    }
    Ok(())
}

#[test]
fn a_folder_name_with_uri_characters_stays_part_of_the_path() -> TestResult {
    let file = ChatDbFile::new()?;
    let odd = file.folder().join("a?b#c%d e");
    fs::create_dir(&odd)?;
    let path = odd.join("chat.db");
    fs::copy(&file.path, &path)?;
    assert_eq!(ChatDb::new(path).check(), Ok(()));
    Ok(())
}
