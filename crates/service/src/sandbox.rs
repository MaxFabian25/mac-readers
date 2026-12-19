//! The macOS sandbox every reader puts itself in before it reads anything.
//! macOS enforces it, so it holds even if a later change to the code, or a
//! library it uses, tries to go further. A process cannot leave it again.
//!
//! All the rules are here. A reader picks one of the two sets and cannot add to
//! it. What reaches Apple's frameworks asks for [`Inside`], which only [`enter`]
//! makes, so it cannot come first or run with the wrong set.
#![allow(unsafe_code)]

use std::ffi::{CStr, CString, c_char, c_int};
use std::path::{Path, PathBuf};

/// What a reader has to reach, which decides its rules.
pub trait Needs {
    /// The rules in the sandbox's own language. The last one that matches wins.
    fn rules(&self, home: &Path) -> String;
}

/// Apple's frameworks for Calendar, Reminders or Contacts. They get the data
/// from services of macOS that Apple does not list, so these rules name what
/// is closed, and the rest stays open.
#[derive(Debug, Clone, Copy)]
pub struct Frameworks;

/// One `SQLite` database, at this path in the home folder. These rules name
/// what is open, and the rest is closed.
#[derive(Debug, Clone, Copy)]
pub struct Database(pub &'static str);

/// Shows that this process is in the sandbox with the rules of `N`.
#[derive(Debug)]
pub struct Inside<N> {
    needs: N,
    home: PathBuf,
}

impl Inside<Database> {
    /// The one file that the rules let this process read.
    #[must_use]
    pub fn path(&self) -> PathBuf {
        self.home.join(self.needs.0)
    }
}

/// Closed for [`Frameworks`]: the network with every other program's socket,
/// and each way to start, steer or end a program that the tests found. Files
/// can be written only where Apple's frameworks keep theirs, because macOS
/// starts programs from some folders and uploads others. The last five lines
/// name the services that download, fetch and run proxy scripts, look up names
/// and hold the clipboard for every program, and Apple's helper programs.
const FRAMEWORKS: &str = r#"(version 1)
(allow default)
(deny network* process-fork process-exec* lsopen appleevent-send user-preference-write file-write* signal)
(allow signal (target self))
(allow file-write* (literal "/dev/null") (subpath "/private/var/folders"))
(deny mach-lookup (global-name-prefix "com.apple.nsurlsessiond"))
(deny mach-lookup (global-name-prefix "com.apple.cfnetwork."))
(deny mach-lookup (global-name "com.apple.dnssd.service"))
(deny mach-lookup (global-name-prefix "com.apple.pasteboard"))
(deny mach-lookup (xpc-service-name-regex #"."))
"#;
const WRITABLE_IN_HOME: [&str; 3] = [
    "Library/Application Support/AddressBook",
    "Library/Calendars",
    "Library/Group Containers",
];

#[derive(Debug, thiserror::Error)]
pub enum SandboxError {
    #[error("macOS refused the sandbox: {0}")]
    Refused(String),
    #[error("the sandbox rules hold a zero byte")]
    ZeroByte,
}

unsafe extern "C" {
    fn sandbox_init(profile: *const c_char, flags: u64, error: *mut *mut c_char) -> c_int;
    fn sandbox_free_error(error: *mut c_char);
}

/// `path` as a filter in the sandbox's rule language.
fn filter(kind: &str, path: &Path) -> String {
    let escaped = path
        .to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"");
    format!(" ({kind} \"{escaped}\")")
}

impl Needs for Frameworks {
    fn rules(&self, home: &Path) -> String {
        let writable: String = WRITABLE_IN_HOME
            .iter()
            .map(|folder| filter("subpath", &home.join(folder)))
            .collect();
        format!("{FRAMEWORKS}(allow file-write*{writable})\n")
    }
}

impl Needs for Database {
    fn rules(&self, home: &Path) -> String {
        let database = home.join(self.0);
        let beside = |suffix: &str| {
            let mut path = database.clone().into_os_string();
            path.push(suffix);
            filter("literal", Path::new(&path))
        };
        // SQLite looks at each folder on the way to the database, and whether
        // an unfinished change lies beside it. It shares its lock table, the
        // -shm file, with Messages.
        let above: String = database
            .ancestors()
            .skip(1)
            .map(|folder| filter("literal", folder))
            .collect();
        format!(
            "(version 1)
(deny default)
(allow file-read-metadata{above}{journal})
(allow file-read*{database}{wal}{shm})
(allow file-write-data{shm})
",
            journal = beside("-journal"),
            database = beside(""),
            wal = beside("-wal"),
            shm = beside("-shm"),
        )
    }
}

/// Puts this process in the sandbox for the rest of its life. `home` must be
/// the home folder's real path, because macOS compares real paths.
///
/// # Errors
///
/// Returns [`SandboxError`] when macOS does not apply the rules. The caller
/// must stop then.
pub fn enter<N: Needs>(needs: N, home: PathBuf) -> Result<Inside<N>, SandboxError> {
    let rules = CString::new(needs.rules(&home)).map_err(|_| SandboxError::ZeroByte)?;
    let mut error: *mut c_char = std::ptr::null_mut();
    // SAFETY: `rules` is a live C string and `error` a live pointer that
    // sandbox_init sets when it fails.
    if unsafe { sandbox_init(rules.as_ptr(), 0, &raw mut error) } == 0 {
        return Ok(Inside { needs, home });
    }
    if error.is_null() {
        return Err(SandboxError::Refused("no reason given".to_owned()));
    }
    // SAFETY: sandbox_init set `error` to a C string that stays valid until
    // sandbox_free_error, which runs once.
    let reason = unsafe {
        let reason = CStr::from_ptr(error).to_string_lossy().into_owned();
        sandbox_free_error(error);
        reason
    };
    Err(SandboxError::Refused(reason))
}
