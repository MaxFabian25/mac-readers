//! The only listener a reader opens, in a temporary folder, with a made-up
//! route behind it.

use std::fs::{self, DirBuilder, Permissions};
use std::io::{ErrorKind, Read, Write};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use mac_readers_service::http::{Access, check_request, health, serve_routes};
use mac_readers_service::socket::{ListenError, listen};
use tempfile::TempDir;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn me() -> u32 {
    rustix::process::geteuid().as_raw()
}

/// A temporary home under `/tmp`: macOS limits socket paths to 104 bytes, and
/// its per-user temporary folder is long.
fn home() -> std::io::Result<TempDir> {
    tempfile::Builder::new()
        .prefix("mac-readers-")
        .tempdir_in("/tmp")
}

/// A socket path in a `0700` folder that exists already.
fn private_socket(home: &TempDir) -> std::io::Result<PathBuf> {
    let folder = home.path().join("run");
    DirBuilder::new().mode(0o700).create(&folder)?;
    Ok(folder.join("test.sock"))
}

fn mode(path: &Path) -> std::io::Result<u32> {
    Ok(fs::symlink_metadata(path)?.permissions().mode() & 0o777)
}

fn exchange(socket: &Path, request: &str) -> std::io::Result<String> {
    let mut stream = UnixStream::connect(socket)?;
    stream.write_all(request.as_bytes())?;
    let mut reply = String::new();
    stream.read_to_string(&mut reply)?;
    Ok(reply)
}

fn request(method: &str, path: &str) -> String {
    format!("{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
}

#[expect(clippy::panic, reason = "stands in for an objc2 nil panic")]
fn start(socket: &Path) -> Result<Arc<tiny_http::Server>, ListenError> {
    let server = Arc::new(listen(socket, me())?);
    let worker = Arc::clone(&server);
    std::thread::spawn(move || {
        serve_routes(
            &worker,
            "test",
            &["/v1/health"],
            |method, host, url| match check_request(method, host) {
                Err(refusal) => refusal,
                Ok(()) if url == "/v1/health" => health("test", Access::Granted),
                Ok(()) => panic!("unexpected nil"),
            },
        );
    });
    Ok(server)
}

const HEALTH_BODY: &str = r#"{"version":1,"reader":"test","access":"granted"}"#;

#[test]
fn a_first_start_makes_a_private_folder_and_serves_on_the_socket_only() -> TestResult {
    let home = home()?;
    let socket = home.path().join(".mac-readers/run/test.sock");
    let folder = socket.parent().ok_or("no folder")?;
    let server = start(&socket)?;

    assert!(server.server_addr().to_ip().is_none(), "a TCP listener");
    assert_eq!(mode(folder)?, 0o700);
    assert!(fs::symlink_metadata(&socket)?.file_type().is_socket());
    assert_eq!(mode(&socket)?, 0o600);

    let health = exchange(&socket, &request("GET", "/v1/health"))?;
    assert!(health.starts_with("HTTP/1.1 200"), "{health}");
    assert!(
        health
            .to_ascii_lowercase()
            .contains("content-type: application/json")
    );
    assert!(health.ends_with(HEALTH_BODY), "{health}");

    let delete = exchange(&socket, &request("DELETE", "/v1/health"))?;
    assert!(delete.starts_with("HTTP/1.1 405"), "{delete}");
    assert!(delete.to_ascii_lowercase().contains("allow: get"));
    server.unblock();
    Ok(())
}

#[test]
fn a_panic_while_reading_is_a_500_and_the_reader_keeps_serving() -> TestResult {
    let home = home()?;
    let socket = private_socket(&home)?;
    let server = start(&socket)?;
    let reply = exchange(&socket, &request("GET", "/v1/panics"))?;
    assert!(reply.starts_with("HTTP/1.1 500"), "{reply}");
    assert!(reply.contains(r#""error":"internal""#), "{reply}");
    assert!(!reply.contains("unexpected nil"), "{reply}");
    assert!(exchange(&socket, &request("GET", "/v1/health"))?.ends_with(HEALTH_BODY));
    server.unblock();
    Ok(())
}

#[test]
fn a_folder_other_users_may_open_is_refused() -> TestResult {
    for loose in [0o750, 0o710, 0o705, 0o777] {
        let home = home()?;
        let socket = private_socket(&home)?;
        let folder = socket.parent().ok_or("no folder")?;
        fs::set_permissions(folder, Permissions::from_mode(loose))?;

        let error = listen(&socket, me()).err().ok_or("listened")?;
        assert!(
            matches!(error, ListenError::OpenToOthers { mode, .. } if mode == loose),
            "{loose:o}: {error}"
        );
        assert!(!socket.exists(), "{loose:o}: a socket was made");
        assert_eq!(mode(folder)?, loose, "the folder was changed");
    }
    Ok(())
}

#[test]
fn a_folder_with_an_access_control_list_is_refused() -> TestResult {
    let home = home()?;
    let socket = private_socket(&home)?;
    let folder = socket.parent().ok_or("no folder")?;
    let added = std::process::Command::new("/bin/chmod")
        .arg("+a")
        .arg("everyone allow list,search")
        .arg(folder)
        .status()?;
    assert!(added.success(), "chmod +a: {added}");
    assert_eq!(mode(folder)?, 0o700, "the ACL changed the mode bits");

    let error = listen(&socket, me()).err().ok_or("listened")?;
    assert!(matches!(error, ListenError::HasAcl(_)), "{error}");
    assert!(!socket.exists(), "a socket was made");
    Ok(())
}

#[test]
fn a_folder_another_user_owns_is_refused() -> TestResult {
    let home = home()?;
    let socket = private_socket(&home)?;
    let error = listen(&socket, me().wrapping_add(1))
        .err()
        .ok_or("listened")?;
    assert!(matches!(error, ListenError::WrongOwner { .. }), "{error}");
    assert!(!socket.exists(), "a socket was made");
    Ok(())
}

#[test]
fn a_symlink_in_place_of_the_folder_is_refused() -> TestResult {
    let home = home()?;
    let private = home.path().join("private");
    DirBuilder::new().mode(0o700).create(&private)?;
    let folder = home.path().join("run");
    std::os::unix::fs::symlink(&private, &folder)?;

    let error = listen(&folder.join("test.sock"), me())
        .err()
        .ok_or("listened")?;
    assert!(matches!(error, ListenError::NotAFolder(_)), "{error}");
    assert!(!private.join("test.sock").exists(), "a socket was made");
    Ok(())
}

#[test]
fn a_stale_socket_is_replaced_and_a_live_one_left_alone() -> TestResult {
    let home = home()?;
    let socket = private_socket(&home)?;
    let running = UnixListener::bind(&socket)?;
    let error = listen(&socket, me()).err().ok_or("listened")?;
    assert!(matches!(error, ListenError::InUse(_)), "{error}");
    drop(running);

    let server = start(&socket)?;
    assert!(exchange(&socket, &request("GET", "/v1/health"))?.ends_with(HEALTH_BODY));
    server.unblock();
    Ok(())
}

#[test]
fn a_file_that_is_not_a_socket_is_left_alone() -> TestResult {
    let home = home()?;
    let socket = private_socket(&home)?;
    fs::write(&socket, "keep")?;
    let error = listen(&socket, me()).err().ok_or("listened")?;
    assert!(matches!(error, ListenError::NotASocket(_)), "{error}");
    assert_eq!(fs::read_to_string(&socket)?, "keep");
    Ok(())
}

#[test]
fn a_socket_that_fails_its_check_for_another_reason_is_left_alone() -> TestResult {
    let home = home()?;
    let socket = private_socket(&home)?;
    drop(UnixListener::bind(&socket)?);
    // Connecting needs write permission on the socket, so mode 0000 turns
    // the stale socket's "connection refused" into "permission denied".
    fs::set_permissions(&socket, Permissions::from_mode(0o000))?;
    match UnixStream::connect(&socket) {
        Err(error) if error.kind() == ErrorKind::PermissionDenied => {}
        other => return Err(format!("connect gave {other:?}; run as a normal user").into()),
    }
    let error = listen(&socket, me()).err().ok_or("listened")?;
    assert!(matches!(error, ListenError::Io { .. }), "{error}");
    assert!(
        fs::symlink_metadata(&socket)?.file_type().is_socket(),
        "the socket was removed"
    );
    Ok(())
}
