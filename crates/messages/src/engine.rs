//! Starts the engine. macOS checks that it is the program this gate was built
//! for, and the gate looks for itself. The engine is in the sandbox before its
//! first instruction.
#![allow(unsafe_code)]

use std::ffi::{CStr, CString, c_int, c_short, c_uint, c_void};
use std::io;
use std::os::fd::{AsRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::net::UnixListener;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::ptr::null_mut;

use mac_readers_service::sandbox::{Database, Needs, enter};

/// Opening it needs Full Disk Access, which would let the process read Mail,
/// Safari and every other file too, so the sandbox allows this one file.
pub const DATABASE_IN_HOME: &str = "Library/Messages/chat.db";

/// Beside the gate.
const NAME: &CStr = c"mac-readers-messages-engine";
/// Where the engine finds the socket and the log. `src/messages/gate.ts` names
/// the same numbers.
const SOCKET: c_int = 3;
const LOG: c_int = 4;

/// The hash by which macOS knows a program. `codesign` calls it `CDHash`.
type Code = [u8; 20];
/// The engine's, and no other program may be in its place.
const CODE: Option<&str> = option_env!("MAC_READERS_ENGINE_CODE");
/// What Apple's `codesign` and `LightweightCodeRequirements` write for "the
/// program with this code hash", before and after the hash.
const BEFORE: &[u8] = b"\x70\x50\x02\x01\x01\xb0\x4b\x30\x09\x0c\x04ccat\x02\x01\x00\x30\x09\x0c\x04comp\x02\x01\x01\x30\x28\x0c\x04reqs\xb0\x20\x30\x1e\x0c\x06cdhash\x04\x14";
const AFTER: &[u8] = b"\x30\x09\x0c\x04vers\x02\x01\x01";

/// `POSIX_SPAWN_SETEXEC` and `POSIX_SPAWN_CLOEXEC_DEFAULT` in `<spawn.h>`: turn
/// this process into the program, and close every file that is not named.
const FLAGS: c_short = 0x4040;
/// `CS_OPS_CDHASH` in `<sys/codesign.h>`: the hash of a process's program.
const CODE_OF: c_uint = 5;

unsafe extern "C" {
    /// Behind Apple's `Process.launchRequirement`, from macOS 14.4.
    fn amfi_launch_constraint_set_spawnattr(
        attributes: *mut libc::posix_spawnattr_t,
        requirement: *const c_void,
        length: usize,
    ) -> c_int;
    fn csops(process: c_int, what: c_uint, answer: *mut c_void, length: usize) -> c_int;
}

fn code() -> Option<Code> {
    let code = CODE?;
    let hash = (0..code.len())
        .step_by(2)
        .map(|at| u8::from_str_radix(code.get(at..at + 2)?, 16).ok())
        .collect::<Option<Vec<_>>>()?;
    hash.try_into().ok()
}

/// The rule for macOS: start no program but the one with this hash.
fn only(code: &Code) -> Vec<u8> {
    [BEFORE, code, AFTER].concat()
}

/// The hash of the program that `process` runs, whatever is in its file by now.
fn code_of(process: &Child) -> Option<Code> {
    let pid = c_int::try_from(process.id()).ok()?;
    let mut code = Code::default();
    // SAFETY: `code` is live and as long as the length says.
    let failed = unsafe { csops(pid, CODE_OF, code.as_mut_ptr().cast(), code.len()) };
    (failed == 0).then_some(code)
}

/// Gives `engine` back if its program has the hash `code`, and ends it if not.
/// macOS does not apply its own rule while System Integrity Protection is off.
fn checked(mut engine: Child, code: &Code) -> io::Result<Child> {
    if code_of(&engine).as_ref() == Some(code) {
        return Ok(engine);
    }
    let _ = engine.kill();
    engine.wait()?;
    Err(io::Error::other("another program is in its place"))
}

/// The rules for reading the one database, and what macOS and Bun need to start:
/// this program, the list of folders at the top of the disk, and facts about the
/// hardware.
struct Engine(PathBuf);

impl Needs for Engine {
    fn rules(&self, home: &Path) -> String {
        let program = self
            .0
            .to_string_lossy()
            .replace('\\', "\\\\")
            .replace('"', "\\\"");
        let database = Database(DATABASE_IN_HOME).rules(home);
        format!(
            "{database}(allow process-exec* (literal \"{program}\"))
(allow file-read-data (literal \"/\"))
(allow sysctl-read (sysctl-name-prefix \"hw.\"))
"
        )
    }
}

/// Turns this process into the engine, with no setting, no argument and the five
/// open files it needs. Returns only when that failed.
fn become_engine(program: &CStr, requirement: &[u8], socket: c_int) -> io::Error {
    let arguments = [NAME.as_ptr().cast_mut(), null_mut()];
    let settings = [null_mut()];
    let mut attributes: libc::posix_spawnattr_t = null_mut();
    let mut files: libc::posix_spawn_file_actions_t = null_mut();
    // SAFETY: every pointer is to a live value of the type that macOS expects.
    // The two lists of C strings end with a null pointer, and the two objects are
    // set up before they are used.
    let failed = unsafe {
        let steps = [
            libc::posix_spawnattr_init(&raw mut attributes),
            libc::posix_spawnattr_setflags(&raw mut attributes, FLAGS),
            amfi_launch_constraint_set_spawnattr(
                &raw mut attributes,
                requirement.as_ptr().cast(),
                requirement.len(),
            ),
            libc::posix_spawn_file_actions_init(&raw mut files),
            libc::posix_spawn_file_actions_adddup2(&raw mut files, 0, 0),
            libc::posix_spawn_file_actions_adddup2(&raw mut files, socket, SOCKET),
            libc::posix_spawn_file_actions_adddup2(&raw mut files, 2, LOG),
            // What Bun itself prints goes nowhere.
            libc::posix_spawn_file_actions_adddup2(&raw mut files, 1, 1),
            libc::posix_spawn_file_actions_adddup2(&raw mut files, 1, 2),
        ];
        steps
            .into_iter()
            .find(|step| *step != 0)
            .unwrap_or_else(|| {
                libc::posix_spawn(
                    null_mut(),
                    program.as_ptr(),
                    &raw const files,
                    &raw const attributes,
                    arguments.as_ptr(),
                    settings.as_ptr(),
                )
            })
    };
    io::Error::from_raw_os_error(failed)
}

/// Starts the engine beside this program, answering on `listener`. It reads
/// nothing before it gets a path through its standard input.
pub fn start(home: &Path, listener: &UnixListener) -> io::Result<Child> {
    let code = code().ok_or_else(|| io::Error::other("this gate was built without its engine"))?;
    let requirement = only(&code);
    let program = std::env::current_exe()?
        .canonicalize()?
        .with_file_name(NAME.to_string_lossy().as_ref());
    let path = CString::new(program.as_os_str().as_bytes())?;
    // Out of the way of the numbers that the engine expects, and not marked for
    // closing, because macOS would do that before it renumbers the files.
    let socket: OwnedFd = rustix::io::fcntl_dupfd_cloexec(listener, 10)?;
    rustix::io::fcntl_setfd(&socket, rustix::io::FdFlags::empty())?;
    let mut command = Command::new(&program);
    command
        .current_dir("/")
        .stdin(Stdio::piped())
        .stdout(Stdio::null());
    let home = home.to_owned();
    // SAFETY: this process has one thread, so its child may do all that it may.
    unsafe {
        command.pre_exec(move || {
            enter(Engine(program.clone()), home.clone()).map_err(|error| {
                eprintln!("messages: will not start: {error}");
                io::Error::from_raw_os_error(libc::EPERM)
            })?;
            Err(become_engine(&path, &requirement, socket.as_raw_fd()))
        });
    }
    command
        .spawn()
        .and_then(|engine| checked(engine, &code))
        .map_err(|error| io::Error::other(format!("cannot start the engine: {error}")))
}

#[cfg(test)]
mod tests {
    use std::os::unix::process::ExitStatusExt;

    use super::*;

    type TestResult = Result<(), Box<dyn std::error::Error>>;

    /// Any program can stand in for the engine here. It waits for its input.
    const OTHER: &CStr = c"/bin/cat";

    /// Starts it as the engine, with the rule for `code`.
    fn start_other(code: Option<Code>) -> io::Result<Child> {
        let mut command = Command::new(OTHER.to_string_lossy().as_ref());
        command.stdin(Stdio::piped()).stdout(Stdio::null());
        if let Some(rule) = code.as_ref().map(only) {
            // SAFETY: the child makes system calls and uses no lock of this process.
            unsafe {
                command.pre_exec(move || Err(become_engine(OTHER, &rule, 0)));
            }
        }
        command.spawn()
    }

    /// The hash of that program, and one that no program has.
    fn right_and_wrong() -> Result<(Code, Code), Box<dyn std::error::Error>> {
        let mut any = start_other(None)?;
        let right = code_of(&any).ok_or("no hash")?;
        any.wait()?;
        let mut wrong = right;
        wrong[19] ^= 1;
        Ok((right, wrong))
    }

    #[test]
    fn macos_starts_only_the_program_with_the_right_hash() -> TestResult {
        let (right, wrong) = right_and_wrong()?;
        assert!(start_other(Some(right))?.wait()?.success());
        let ended = start_other(Some(wrong))?.wait()?;
        // Without this protection macOS applies no such rule.
        let status = Command::new("/usr/bin/csrutil").arg("status").output()?;
        let protected = String::from_utf8(status.stdout)?.contains("status: enabled");
        assert_eq!(
            ended.signal(),
            protected.then_some(libc::SIGKILL),
            "{ended}"
        );
        Ok(())
    }

    #[test]
    fn the_gate_ends_a_program_with_another_hash() -> TestResult {
        let (right, wrong) = right_and_wrong()?;
        // macOS lets both start, so only the gate can end one.
        let mut engine = checked(start_other(Some(right))?, &right)?;
        assert!(engine.try_wait()?.is_none(), "it was ended");
        engine.wait()?;
        assert!(checked(start_other(Some(right))?, &wrong).is_err());
        Ok(())
    }
}
