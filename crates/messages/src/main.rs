//! The gate of the Messages reader: the program that holds Full Disk Access.
//! It reads nothing itself. It opens the private socket and starts the engine,
//! which is the Effect program in `src/messages`, as its child, so macOS lets
//! the engine read what it lets the gate read.
//!
//! Whoever starts a program chooses its settings, its arguments and the files
//! it has open, and Bun obeys such settings before any code of the engine runs.
//! So nothing that the gate was started with reaches the engine.

mod engine;
mod socket;

use std::io::Write;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::process::ExitCode;

use mac_readers_service::sandbox::{Needs, enter};
use mac_readers_service::{FOLDER_IN_HOME, panic};

/// The gate's own rules once the engine runs: it needs nothing more.
struct Nothing;

impl Needs for Nothing {
    fn rules(&self, _home: &Path) -> String {
        "(version 1)\n(deny default)\n".to_owned()
    }
}

/// Runs the engine until it ends, and gives why.
fn run() -> Result<String, String> {
    let home = std::env::home_dir()
        .and_then(|home| home.canonicalize().ok())
        .ok_or("cannot find the home folder")?;
    let path = home.join(FOLDER_IN_HOME).join("run").join("messages.sock");
    let user = rustix::process::geteuid().as_raw();
    let listener = socket::listen(&path, user).map_err(|error| error.to_string())?;
    let mut engine = engine::start(&home, &listener).map_err(|error| error.to_string())?;
    drop(listener);
    enter(Nothing, home.clone()).map_err(|error| error.to_string())?;
    eprintln!("messages: listening on {}", path.display());
    // The engine answers once it has the database's path, and ends when this
    // pipe closes, however the gate ends. If it is gone already, `wait` says why.
    let mut pipe = engine.stdin.take().ok_or("the engine has no pipe")?;
    let database = home.join(engine::DATABASE_IN_HOME);
    let _ = pipe
        .write_all(database.as_os_str().as_bytes())
        .and_then(|()| pipe.write_all(b"\0"));
    let ended = engine.wait().map_err(|error| error.to_string())?;
    Ok(ended.to_string())
}

fn main() -> ExitCode {
    panic::log_location_only("messages");
    match run() {
        Ok(ended) => {
            eprintln!("messages: the engine ended: {ended}");
        }
        Err(reason) => {
            eprintln!("messages: will not start: {reason}");
        }
    }
    ExitCode::FAILURE
}
