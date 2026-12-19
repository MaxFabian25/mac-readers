//! The shared serve loop: what it writes to the log, in a child run of this
//! test binary whose stderr the test reads, and that one client cannot hold up
//! the others.

use std::fs::{self, DirBuilder};
use std::io::{Read, Write};
use std::net::Shutdown;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, mpsc};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use mac_readers_service::http::{Reply, serve_routes, unknown_route};
use mac_readers_service::socket::listen;
use tempfile::TempDir;
use tiny_http::Server;

type TestResult = Result<(), Box<dyn std::error::Error>>;

const CHILD: &str = "MAC_READERS_LOG_CHILD";
const ROUTES: [&str; 3] = ["/v1/names", "/v1/slow", "/v1/big"];

/// The serve loop on a socket in a folder of its own.
struct Running {
    _home: TempDir,
    socket: PathBuf,
    server: Arc<Server>,
    worker: JoinHandle<()>,
}

impl Running {
    /// `/v1/slow` waits until `slow` hears something, and `/v1/big` answers
    /// with more than a socket holds.
    fn start(slow: mpsc::Receiver<()>) -> Result<Self, Box<dyn std::error::Error>> {
        let home = tempfile::Builder::new()
            .prefix("mac-readers-log-")
            .tempdir_in("/tmp")?;
        let folder = home.path().join("run");
        DirBuilder::new().mode(0o700).create(&folder)?;
        let socket = folder.join("test.sock");
        let server = Arc::new(listen(&socket, fs::metadata(&folder)?.uid())?);
        let serving = Arc::clone(&server);
        let worker = thread::spawn(move || {
            serve_routes(&serving, "log-test", &ROUTES, |_, _, url| {
                let body = match url.split('?').next() {
                    Some("/v1/names") => r#"{"ok":true}"#.to_owned(),
                    Some("/v1/slow") => {
                        let _ = slow.recv_timeout(Duration::from_secs(2));
                        "x".repeat(256 * 1024)
                    }
                    Some("/v1/big") => "x".repeat(4 * 1024 * 1024),
                    _ => return unknown_route(&ROUTES),
                };
                Reply { status: 200, body }
            });
        });
        Ok(Self {
            _home: home,
            socket,
            server,
            worker,
        })
    }

    fn stop(self) {
        self.server.unblock();
        let _ = self.worker.join();
    }
}

fn send(socket: &Path, line: &str) -> std::io::Result<UnixStream> {
    let mut stream = UnixStream::connect(socket)?;
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    write!(
        stream,
        "{line} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"
    )?;
    Ok(stream)
}

fn status(mut stream: UnixStream) -> Result<String, Box<dyn std::error::Error>> {
    let mut reply = String::new();
    stream.read_to_string(&mut reply)?;
    Ok(reply.get(9..12).ok_or("no status")?.to_owned())
}

/// A request line can hold a name or a number anywhere, so the log takes none
/// of it but a path the reader knows.
fn requests() -> TestResult {
    // Sending waits until the route listens, so the request has arrived then.
    let (dropped, slow) = mpsc::sync_channel(0);
    let running = Running::start(slow)?;
    for (line, expected) in [
        ("GET /v1/names?handle=%2B12025550105", "200"),
        ("GET /v1/names/Made-up%20Person", "404"),
        ("GET /Made-up-Person?handle=x", "404"),
        ("MADEUP /v1/names", "200"),
    ] {
        assert_eq!(status(send(&running.socket, line)?)?, expected, "{line}");
    }
    let gone = send(&running.socket, "GET /v1/slow?handle=%2B12025550199")?;
    gone.shutdown(Shutdown::Both)?;
    drop(gone);
    dropped.send(())?;
    running.stop();
    Ok(())
}

#[test]
fn the_log_holds_known_paths_and_nothing_else_of_a_request() -> TestResult {
    if std::env::var_os(CHILD).is_some() {
        return requests();
    }
    let output = Command::new(std::env::current_exe()?)
        .args([
            "--exact",
            "the_log_holds_known_paths_and_nothing_else_of_a_request",
            "--nocapture",
        ])
        .env(CHILD, "1")
        .output()?;
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stderr}");
    let lines: Vec<&str> = stderr
        .lines()
        .filter(|line| line.starts_with("log-test: "))
        .collect();
    assert_eq!(
        lines,
        [
            "log-test: GET /v1/names 200",
            "log-test: unknown request 404",
            "log-test: unknown request 404",
            "log-test: unknown request 200",
            "log-test: GET /v1/slow 200",
        ]
    );
    for private in ["handle", "2025550", "Made-up", "MADEUP"] {
        assert!(!stderr.contains(private), "{private} in the log:\n{stderr}");
    }
    Ok(())
}

#[test]
fn a_client_that_does_not_read_its_reply_holds_up_nobody() -> TestResult {
    let (_wake, slow) = mpsc::channel();
    let running = Running::start(slow)?;
    let stalled = send(&running.socket, "GET /v1/big")?;
    for _ in 0..3 {
        assert_eq!(status(send(&running.socket, "GET /v1/names")?)?, "200");
    }
    drop(stalled);
    running.stop();
    Ok(())
}
