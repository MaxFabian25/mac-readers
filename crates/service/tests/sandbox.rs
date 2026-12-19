//! The sandbox, each set of rules in a child run of this test binary, because
//! a process that enters it never leaves. The child tries what a reader must
//! not be able to do, before and after it enters, so a check that could not
//! have worked anyway fails too.
#![allow(unsafe_code)]

use std::ffi::{CString, c_char, c_int, c_uint};
use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use mac_readers_service::sandbox::{Database, Frameworks, enter};
use rustix::process::{getppid, test_kill_process};
use tempfile::TempDir;

type TestResult = Result<(), Box<dyn std::error::Error>>;

const HOME: &str = "MAC_READERS_SANDBOX_HOME";
const PORT: &str = "MAC_READERS_SANDBOX_PORT";
const DATABASE: &str = "Library/Messages/chat.db";
/// Quotes and backslashes mean something in the rules, and a home folder may
/// hold them.
const ODD_NAME: &str = r#"a "quoted" \ home"#;

unsafe extern "C" {
    /// macOS's own answer to what a process may do, without doing it.
    fn sandbox_check(pid: c_int, operation: *const c_char, kind: c_int, ...) -> c_int;
    static bootstrap_port: c_uint;
    fn bootstrap_look_up(bootstrap: c_uint, name: *const c_char, port: *mut c_uint) -> c_int;
}

fn may(operation: &str) -> Result<bool, Box<dyn std::error::Error>> {
    let pid = c_int::try_from(std::process::id())?;
    let operation = CString::new(operation)?;
    // SAFETY: `operation` is a live C string, and kind 0 takes no name.
    Ok(unsafe { sandbox_check(pid, operation.as_ptr(), 0) } == 0)
}

/// Which name a lookup asks for, in macOS's numbers.
const A_SERVICE: c_int = 2;
const A_HELPER: c_int = 12;

/// What the rules say about a name, whether anything has it or not.
fn may_look_up(kind: c_int, name: &str) -> Result<bool, Box<dyn std::error::Error>> {
    let pid = c_int::try_from(std::process::id())?;
    let name = CString::new(name)?;
    // SAFETY: both are live C strings, and these kinds take one name.
    Ok(unsafe { sandbox_check(pid, c"mach-lookup".as_ptr(), kind, name.as_ptr()) } == 0)
}

/// Looks the service of macOS up for real, so a name that no service has is
/// never found.
fn finds(service: &str) -> Result<bool, Box<dyn std::error::Error>> {
    let service = CString::new(service)?;
    let mut port = 0;
    // SAFETY: the name is a live C string and `port` a live integer. libSystem
    // sets `bootstrap_port` before `main`.
    Ok(unsafe { bootstrap_look_up(bootstrap_port, service.as_ptr(), &raw mut port) } == 0)
}

type Attempt = (String, io::Result<()>);

fn attempt<T>(what: impl Into<String>, result: io::Result<T>) -> Attempt {
    (what.into(), result.map(drop))
}

fn create(path: &Path) -> Attempt {
    attempt(format!("create {}", path.display()), File::create(path))
}

/// The network, another program's socket, and starting or ending a program.
fn ways_out(home: &Path, port: u16) -> Vec<Attempt> {
    let loopback = ("127.0.0.1", port);
    let datagram =
        UdpSocket::bind("127.0.0.1:0").and_then(|socket| socket.send_to(b"x", loopback).map(drop));
    vec![
        attempt("connect to an address", TcpStream::connect(loopback)),
        attempt("listen on a port", TcpListener::bind("127.0.0.1:0")),
        attempt("send a datagram", datagram),
        attempt(
            "connect to another program's socket",
            UnixStream::connect(home.join("other.sock")),
        ),
        attempt("start a program", Command::new("/usr/bin/true").status()),
        // Asks whether a signal would arrive, without sending one.
        attempt(
            "signal another program",
            getppid()
                .ok_or_else(|| io::Error::other("no parent"))
                .and_then(|parent| Ok(test_kill_process(parent)?)),
        ),
    ]
}

fn all_work(attempts: Vec<Attempt>) {
    for (what, result) in attempts {
        assert!(result.is_ok(), "{what}: {result:?}");
    }
}

fn all_refused(attempts: Vec<Attempt>) {
    for (what, result) in attempts {
        assert!(
            result
                .as_ref()
                .is_err_and(|error| error.kind() == ErrorKind::PermissionDenied),
            "{what}: {result:?}"
        );
    }
}

/// A home folder at the second part, with every folder the tests write to and
/// the made-up files.
struct Home(TempDir, PathBuf);

impl Home {
    fn new() -> Result<Self, Box<dyn std::error::Error>> {
        // Not where temporary files go, because the rules allow that folder.
        let folder = tempfile::Builder::new()
            .prefix("mac-readers-")
            .tempdir_in("/private/tmp")?;
        let home = folder.path().join(ODD_NAME);
        for folder in CLOSED_FOLDERS.iter().chain(&OPEN_FOLDERS) {
            fs::create_dir_all(home.join(folder))?;
        }
        fs::create_dir_all(home.join("Library/Messages/Attachments"))?;
        for file in [
            DATABASE,
            "Library/Messages/chat.db-wal",
            "Library/Messages/chat.db-shm",
            "Library/Messages/Attachments/photo.jpg",
            "Library/Mail",
        ] {
            fs::write(home.join(file), "made-up")?;
        }
        Ok(Self(folder, home))
    }
}

/// Runs the test `name` of this binary again as the child, and then talks to
/// the socket the child opened before it entered the sandbox, if it has one.
fn run_child(name: &str, talks: bool) -> TestResult {
    let Home(_folder, home) = Home::new()?;
    let _other = UnixListener::bind(home.join("other.sock"))?;
    let server = TcpListener::bind("127.0.0.1:0")?;
    let child = Command::new(std::env::current_exe()?)
        .args(["--exact", name, "--nocapture"])
        .env(HOME, &home)
        .env(PORT, server.local_addr()?.port().to_string())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let started = Instant::now();
    while talks && started.elapsed() < Duration::from_secs(20) {
        if let Ok(mut client) = UnixStream::connect(home.join("own.sock")) {
            client.write_all(b"hi")?;
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let output = child.wait_with_output()?;
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

fn child() -> Result<Option<(PathBuf, u16)>, Box<dyn std::error::Error>> {
    match std::env::var_os(HOME) {
        None => Ok(None),
        Some(home) => Ok(Some((home.into(), std::env::var(PORT)?.parse()?))),
    }
}

/// Folders that macOS starts programs from, uploads, or keeps the user's own
/// files and settings in.
const CLOSED_FOLDERS: [&str; 14] = [
    "",
    ".mac-readers/bin",
    "Desktop",
    "Documents",
    "Library",
    "Library/Application Scripts",
    "Library/Application Support",
    "Library/Caches",
    "Library/CloudStorage",
    "Library/Containers",
    "Library/Keychains",
    "Library/LaunchAgents",
    "Library/Mobile Documents",
    "Library/Preferences",
];
const OPEN_FOLDERS: [&str; 3] = [
    "Library/Application Support/AddressBook",
    "Library/Calendars",
    "Library/Group Containers",
];

/// What macOS says about each way to steer another program, from outside the
/// sandbox and inside.
const CLOSED_OPERATIONS: [&str; 6] = [
    "appleevent-send",
    "job-creation",
    "lsopen",
    "network-outbound",
    "process-exec*",
    "user-preference-write",
];
const CLOSED_SERVICES: [&str; 6] = [
    "com.apple.cfnetwork.AuthBrokerAgent",
    "com.apple.cfnetwork.cfnetworkagent",
    "com.apple.dnssd.service",
    "com.apple.nsurlsessiond",
    "com.apple.nsurlsessiond-launchondemand",
    "com.apple.pasteboard.1",
];
const CLOSED_HELPER: &str = "com.apple.WebKit.Networking";
/// Apple's frameworks ask these for the permission and the data.
const OPEN_SERVICES: [&str; 5] = [
    "com.apple.CalendarAgent",
    "com.apple.contactsd.persistence",
    "com.apple.contactsd.support",
    "com.apple.remindd",
    "com.apple.tccd",
];
/// Calendar's other service. macOS lists it only while it runs, so a test can
/// only ask what the rules say about its name.
const IDLE_SERVICE: &str = "com.apple.calaccessd.xpc";

#[test]
fn a_reader_of_apples_frameworks_cannot_reach_out() -> TestResult {
    let Some((home, port)) = child()? else {
        return run_child("a_reader_of_apples_frameworks_cannot_reach_out", true);
    };
    let own = UnixListener::bind(home.join("own.sock"))?;
    let writes = |file: &str| {
        CLOSED_FOLDERS
            .iter()
            .map(|folder| create(&home.join(folder).join(file)))
            .chain([create(&home.with_file_name(file))])
            .collect()
    };
    for operation in CLOSED_OPERATIONS {
        assert!(may(operation)?, "{operation} was refused before");
    }
    for service in CLOSED_SERVICES.iter().chain(&OPEN_SERVICES) {
        assert!(finds(service)?, "{service} was not found before");
    }
    assert!(may_look_up(A_HELPER, CLOSED_HELPER)?);
    all_work(ways_out(&home, port));
    all_work(writes("before"));

    for folder in OPEN_FOLDERS {
        fs::write(home.join(folder).join("data"), "made-up")?;
    }

    enter(Frameworks, home.clone())?;

    all_refused(ways_out(&home, port));
    all_refused(writes("after"));
    all_refused(vec![
        attempt("change a file", fs::write(home.join(DATABASE), "x")),
        attempt("remove a file", fs::remove_file(home.join(DATABASE))),
    ]);
    for operation in CLOSED_OPERATIONS {
        assert!(!may(operation)?, "{operation}");
    }
    for service in CLOSED_SERVICES {
        assert!(!finds(service)?, "{service}");
    }
    assert!(!may_look_up(A_HELPER, CLOSED_HELPER)?);

    // What the frameworks need, and the reader's own socket.
    for service in OPEN_SERVICES {
        assert!(finds(service)?, "{service}");
    }
    assert!(may_look_up(A_SERVICE, IDLE_SERVICE)?);
    for folder in OPEN_FOLDERS {
        let folder = home.join(folder);
        assert_eq!(fs::read_to_string(folder.join("data"))?, "made-up");
        fs::write(folder.join("after"), "x")?;
    }
    fs::write("/dev/null", "x")?;
    tempfile::tempfile()?;
    assert_eq!(fs::read_to_string(home.join(DATABASE))?, "made-up");
    let mut heard = String::new();
    own.accept()?.0.read_to_string(&mut heard)?;
    assert_eq!(heard, "hi");
    Ok(())
}

/// Reading everything but the database.
fn other_files(home: &Path) -> Vec<Attempt> {
    let list = |folder: &Path| attempt(format!("list {}", folder.display()), fs::read_dir(folder));
    let look = |file: &str| attempt(format!("look at {file}"), fs::metadata(home.join(file)));
    let messages = home.join("Library/Messages");
    vec![
        attempt("read another file", fs::read(home.join("Library/Mail"))),
        look("Library/Mail"),
        look("Library/Messages/Attachments"),
        attempt(
            "read an attachment",
            fs::read(messages.join("Attachments/photo.jpg")),
        ),
        attempt("read a file of macOS", fs::read("/etc/hosts")),
        list(home),
        list(&messages),
        list(&messages.join("Attachments")),
        list(Path::new("/Users")),
        list(Path::new("/Volumes")),
        list(Path::new("/private/tmp")),
        attempt("look at other disks", fs::metadata("/Volumes")),
    ]
}

#[test]
fn the_reader_of_one_database_reaches_nothing_else() -> TestResult {
    let Some((home, port)) = child()? else {
        return run_child("the_reader_of_one_database_reaches_nothing_else", false);
    };
    let beside = |suffix: &str| home.join(format!("{DATABASE}{suffix}"));
    let open = |suffix: &str| {
        attempt(
            format!("open chat.db{suffix} for writing"),
            OpenOptions::new().write(true).open(beside(suffix)),
        )
    };
    all_work(ways_out(&home, port));
    all_work(other_files(&home));
    all_work(vec![open(""), open("-wal"), open("-shm")]);

    let inside = enter(Database(DATABASE), home.clone())?;
    assert_eq!(inside.path(), beside(""));

    for suffix in ["", "-wal", "-shm"] {
        assert_eq!(fs::read_to_string(beside(suffix))?, "made-up", "{suffix}");
    }
    assert!(open("-shm").1.is_ok(), "SQLite shares its lock table");
    assert_eq!(
        fs::metadata(beside("-journal"))
            .err()
            .map(|error| error.kind()),
        Some(ErrorKind::NotFound),
        "SQLite looks for an unfinished change"
    );

    all_refused(ways_out(&home, port));
    all_refused(other_files(&home));
    all_refused(vec![
        open(""),
        open("-wal"),
        create(&beside("-journal")),
        create(&home.join("Library/Caches/after")),
        create(&std::env::temp_dir().join("mac-readers-after")),
        create(&home.with_file_name("after")),
        attempt("remove the database", fs::remove_file(beside(""))),
        attempt("remove the lock table", fs::remove_file(beside("-shm"))),
    ]);
    for service in CLOSED_SERVICES.iter().chain(&OPEN_SERVICES) {
        assert!(!finds(service)?, "{service}");
    }
    assert!(!may_look_up(A_SERVICE, IDLE_SERVICE)?);
    assert!(!may_look_up(A_HELPER, CLOSED_HELPER)?);
    Ok(())
}

/// macOS refuses other rules to a process that has some, which shows what a
/// reader gets when macOS refuses.
#[test]
fn rules_that_macos_refuses_are_an_error_and_not_an_open_door() -> TestResult {
    let Some((home, _)) = child()? else {
        return run_child(
            "rules_that_macos_refuses_are_an_error_and_not_an_open_door",
            false,
        );
    };
    enter(Database(DATABASE), home.clone())?;
    let error = enter(Frameworks, home).err().map(|error| error.to_string());
    assert!(
        error
            .as_deref()
            .is_some_and(|error| error.starts_with("macOS refused the sandbox: ")),
        "{error:?}"
    );
    Ok(())
}
