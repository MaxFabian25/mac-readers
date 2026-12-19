//! What the four readers share: the private Unix socket they listen on, the
//! sandbox they put themselves in, the serve loop with its replies, and the
//! helpers for timestamps and query strings.

pub mod http;
pub mod iso;
pub mod panic;
pub mod sandbox;
pub mod socket;
mod unwind;

use std::process::ExitCode;

use tiny_http::Server;

use sandbox::{Inside, Needs};

/// The folder under the user's home that holds everything `mac-readers`
/// installs. The TypeScript side names the same path in `src/readers.ts`.
pub const FOLDER_IN_HOME: &str = ".mac-readers";

/// Starts the reader `name` in a fixed order: the panic hook, the socket, then
/// the sandbox, so that nothing that reads user data runs outside it. Gives
/// the server and the proof that the sandbox holds.
///
/// # Errors
///
/// Returns the exit code to leave `main` with, after logging why.
pub fn start<N: Needs>(name: &'static str, needs: N) -> Result<(Server, Inside<N>), ExitCode> {
    panic::log_location_only(name);
    let fail = |reason: String| {
        eprintln!("{name}: will not start: {reason}");
        ExitCode::FAILURE
    };
    let home = std::env::home_dir()
        .and_then(|home| home.canonicalize().ok())
        .ok_or_else(|| fail("cannot find the home folder".to_owned()))?;
    let socket = home
        .join(FOLDER_IN_HOME)
        .join("run")
        .join(format!("{name}.sock"));
    let server = socket::listen(&socket, rustix::process::geteuid().as_raw())
        .map_err(|error| fail(error.to_string()))?;
    let inside = sandbox::enter(needs, home).map_err(|error| fail(error.to_string()))?;
    eprintln!("{name}: listening on {}", socket.display());
    Ok((server, inside))
}
