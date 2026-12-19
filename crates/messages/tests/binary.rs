//! The Messages reader's own binary, started with a temporary folder as its
//! home and a made-up `chat.db` in it. This is the only reader a test may
//! start: the others ask macOS for a permission when they start.

mod common;

use std::fs;
use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use common::{ChatDbFile, Msg, TestResult, ns};
use rusqlite::params;
use serde_json::Value;
use tempfile::TempDir;

const SECRET: &str = "The made-up dinner is at seven";

/// A running reader, stopped when the test ends.
struct Reader {
    child: Child,
    home: TempDir,
}

impl Drop for Reader {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Reader {
    fn socket(&self) -> PathBuf {
        self.home.path().join(".mac-readers/run/messages.sock")
    }

    fn log(&self) -> std::io::Result<String> {
        fs::read_to_string(self.home.path().join("log"))
    }

    fn get(&self, url: &str) -> Result<(u16, Value), Box<dyn std::error::Error>> {
        let mut stream = UnixStream::connect(self.socket())?;
        write!(stream, "GET {url} HTTP/1.0\r\nHost: localhost\r\n\r\n")?;
        let mut reply = String::new();
        stream.read_to_string(&mut reply)?;
        let status = reply.get(9..12).ok_or("no status")?.parse()?;
        let body = reply.split_once("\r\n\r\n").ok_or("no body")?.1;
        Ok((status, serde_json::from_str(body)?))
    }
}

/// Puts `file` where the reader looks, under a new home, and starts it.
fn start(file: &ChatDbFile) -> Result<Reader, Box<dyn std::error::Error>> {
    let home = tempfile::Builder::new()
        .prefix("mac-readers-")
        .tempdir_in("/tmp")?;
    let folder = home.path().join("Library/Messages");
    fs::create_dir_all(&folder)?;
    for suffix in ["", "-wal", "-shm"] {
        let from = format!("{}{suffix}", file.path.display());
        if Path::new(&from).exists() {
            fs::copy(from, folder.join(format!("chat.db{suffix}")))?;
        }
    }
    let log = fs::File::create(home.path().join("log"))?;
    let child = Command::new(env!("CARGO_BIN_EXE_mac-readers-messages"))
        .env_clear()
        .env("HOME", home.path())
        .stdin(Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log)
        .spawn()?;
    let reader = Reader { child, home };
    let started = Instant::now();
    while UnixStream::connect(reader.socket()).is_err() {
        if started.elapsed() > Duration::from_secs(20) {
            return Err(format!("the reader did not start: {}", reader.log()?).into());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Ok(reader)
}

#[test]
fn texts_are_served_and_stay_out_of_the_log() -> TestResult {
    let file = ChatDbFile::new()?;
    file.writer.pragma_update(None, "journal_mode", "WAL")?;
    file.handle(1, "+12025550101")?;
    file.chat(1, Some("Made-up group"), 0, false, &[1])?;
    file.add(&Msg::new(1, 1, ns(1_796_947_200)).from(1).says(SECRET))?;
    let reader = start(&file)?;

    let (status, body) = reader.get("/v1/conversations?limit=1")?;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["conversations"][0]["groupName"], "Made-up group");
    let (status, body) = reader.get("/v1/texts?conversation=1&since=2026-12-01T00:00:00Z")?;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["texts"][0]["text"], SECRET);
    assert_eq!(reader.get("/v1/texts?conversation=%2B12025550101")?.0, 400);

    let log = reader.log()?;
    for private in [SECRET, "dinner", "Made-up", "2025550101", "2026-12-01"] {
        assert!(!log.contains(private), "{private} in the log:\n{log}");
    }
    assert!(log.contains("messages: GET /v1/texts 200"), "{log}");
    Ok(())
}

/// A database too large for `SQLite`'s cache makes it want a temporary file.
/// The sandbox allows none, so the sort must stay in memory.
#[test]
fn a_large_database_reads_inside_the_sandbox() -> TestResult {
    let file = ChatDbFile::new()?;
    file.writer.execute_batch("BEGIN")?;
    for chat in 1..=40 {
        file.handle(chat, &format!("+1202555{chat:04}"))?;
        file.chat(chat, None, 0, false, &[chat])?;
    }
    file.writer.execute(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 120000)
         INSERT INTO message (ROWID, text, handle_id, service, date)
         SELECT i, 'Made-up text ' || i, 1 + i % 40, 'iMessage', ?1 + (i * 7919 % 120000) FROM n",
        params![ns(1_796_947_200)],
    )?;
    file.writer.execute(
        "INSERT INTO chat_message_join (chat_id, message_id) SELECT 1 + ROWID % 40, ROWID FROM message",
        [],
    )?;
    file.writer.execute_batch("COMMIT")?;
    let reader = start(&file)?;
    let (status, body) = reader.get("/v1/conversations")?;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["conversations"].as_array().map(Vec::len), Some(40));
    assert_eq!(body["conversations"][0]["unreadCount"], 3_000);
    let (status, body) = reader.get("/v1/texts?conversation=1&limit=200")?;
    assert_eq!(status, 200);
    assert_eq!(body["texts"].as_array().map(Vec::len), Some(200));
    Ok(())
}

/// The reader's own rules, from outside: with Full Disk Access it could open
/// every file, so macOS must refuse it a database that is only a link to
/// another file, and it must still read the real one.
#[test]
fn the_reader_can_open_no_file_but_the_database() -> TestResult {
    let file = ChatDbFile::new()?;
    file.handle(1, "+12025550101")?;
    let reader = start(&file)?;
    assert_eq!(reader.get("/v1/health")?.1["access"], "granted");

    let database = reader.home.path().join("Library/Messages/chat.db");
    let elsewhere = reader.home.path().join("Library/elsewhere.db");
    fs::rename(&database, &elsewhere)?;
    std::os::unix::fs::symlink(&elsewhere, &database)?;
    assert_eq!(reader.get("/v1/health")?.1["access"], "denied");
    assert_eq!(reader.get("/v1/conversations")?.0, 403);

    fs::remove_file(&database)?;
    fs::rename(&elsewhere, &database)?;
    assert_eq!(reader.get("/v1/health")?.1["access"], "granted");
    Ok(())
}

/// Messages keeps two files beside its database while it runs. Without them
/// `SQLite` cannot read it, because the sandbox lets it make none, and that is
/// no missing permission.
#[test]
fn a_database_without_its_side_files_is_not_called_denied() -> TestResult {
    let file = ChatDbFile::new()?;
    file.writer.pragma_update(None, "journal_mode", "WAL")?;
    file.handle(1, "+12025550101")?;
    let reader = start(&file)?;
    assert_eq!(reader.get("/v1/health")?.1["access"], "granted");
    for suffix in ["-wal", "-shm"] {
        let path = format!("Library/Messages/chat.db{suffix}");
        fs::remove_file(reader.home.path().join(path))?;
    }
    for path in ["/v1/health", "/v1/conversations"] {
        let (status, body) = reader.get(path)?;
        assert_eq!(status, 500, "{path}: {body}");
        assert!(
            body["detail"]
                .as_str()
                .is_some_and(|detail| detail.contains("unable to open database file")),
            "{path}: {body}"
        );
    }
    Ok(())
}

/// macOS refuses the reader's rules when the process already has others, so
/// this is a reader without its sandbox. It must not run on.
#[test]
fn the_reader_does_not_start_when_macos_refuses_its_sandbox() -> TestResult {
    let home = tempfile::Builder::new()
        .prefix("mac-readers-")
        .tempdir_in("/tmp")?;
    let mut child = Command::new("/usr/bin/sandbox-exec")
        .args(["-p", "(version 1)(allow default)(deny file-write-xattr)"])
        .arg(env!("CARGO_BIN_EXE_mac-readers-messages"))
        .env_clear()
        .env("HOME", home.path())
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;
    let started = Instant::now();
    while child.try_wait()?.is_none() && started.elapsed() < Duration::from_secs(20) {
        std::thread::sleep(Duration::from_millis(20));
    }
    let ended = child.try_wait()?;
    child.kill()?;
    let output = child.wait_with_output()?;
    let log = String::from_utf8_lossy(&output.stderr);
    assert_eq!(ended.and_then(|status| status.code()), Some(1), "{log}");
    assert!(
        log.contains("messages: will not start: macOS refused the sandbox"),
        "{log}"
    );
    Ok(())
}

/// macOS's own list of what the running reader listens on: its one socket,
/// and no internet address.
#[test]
fn the_reader_listens_on_its_socket_and_nowhere_else() -> TestResult {
    let reader = start(&ChatDbFile::new()?)?;
    let id = reader.child.id().to_string();
    let open = |kind: &[&str]| -> std::io::Result<String> {
        let output = Command::new("/usr/sbin/lsof")
            .args(["-nP", "-a", "-p", &id])
            .args(kind)
            .output()?;
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    };
    assert_eq!(open(&["-i"])?, "", "an internet socket");
    let sockets = open(&["-U"])?;
    assert_eq!(sockets.matches("messages.sock").count(), 1, "{sockets}");
    assert_eq!(sockets.lines().count(), 2, "{sockets}");
    Ok(())
}
