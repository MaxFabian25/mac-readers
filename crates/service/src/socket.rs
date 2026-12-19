//! A reader's only listener: a Unix socket in a folder that only the Mac
//! user can open. Other accounts on the Mac cannot connect. Any process that
//! runs as the same user can.

use std::fs::{self, DirBuilder, Permissions};
use std::io::ErrorKind;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};

use tiny_http::Server;

/// Why a reader will not listen.
#[derive(Debug, thiserror::Error)]
pub enum ListenError {
    #[error("the socket path {0} names no folder")]
    NoFolder(PathBuf),
    #[error("{0} is not a folder")]
    NotAFolder(PathBuf),
    #[error("{path} belongs to user {owner}, not to this user ({user})")]
    WrongOwner {
        path: PathBuf,
        owner: u32,
        user: u32,
    },
    #[error("{path} has mode {mode:04o}, so other users could open it; it must be 0700")]
    OpenToOthers { path: PathBuf, mode: u32 },
    #[error(
        "{0} has an access control list, which may let other users open it; remove it with chmod -N"
    )]
    HasAcl(PathBuf),
    #[error("{0} exists and is not a socket")]
    NotASocket(PathBuf),
    #[error("another process already listens on {0}")]
    InUse(PathBuf),
    #[error("cannot {action} {path}: {source}")]
    Io {
        action: &'static str,
        path: PathBuf,
        source: std::io::Error,
    },
    #[error("cannot serve on {path}: {reason}")]
    Serve { path: PathBuf, reason: String },
}

fn io(action: &'static str, path: &Path) -> impl FnOnce(std::io::Error) -> ListenError {
    let path = path.to_owned();
    move |source| ListenError::Io {
        action,
        path,
        source,
    }
}

/// Listens on `socket`. Creates the socket's folder with mode `0700` when it
/// is missing, replaces a stale socket that nothing listens on, and sets the
/// socket to `0600`. `user` is the user id that must own the folder: the
/// reader's own, from `rustix::process::geteuid`.
///
/// # Errors
///
/// Refuses, without touching the socket path, when the folder is a symlink,
/// belongs to another user, or lets other users in through its mode bits or
/// an access control list; when the path holds something other
/// than a socket; or when another process listens on it. Returns
/// [`ListenError::Io`] or [`ListenError::Serve`] when a step fails.
pub fn listen(socket: &Path, user: u32) -> Result<Server, ListenError> {
    let folder = socket
        .parent()
        .filter(|folder| !folder.as_os_str().is_empty())
        .ok_or_else(|| ListenError::NoFolder(socket.to_owned()))?;
    make_private_folder(folder, user)?;
    remove_stale_socket(socket)?;
    let listener = UnixListener::bind(socket).map_err(io("listen on", socket))?;
    fs::set_permissions(socket, Permissions::from_mode(0o600)).map_err(io("restrict", socket))?;
    Server::from_listener(listener, None).map_err(|error| ListenError::Serve {
        path: socket.to_owned(),
        reason: error.to_string(),
    })
}

fn make_private_folder(folder: &Path, user: u32) -> Result<(), ListenError> {
    if let Some(parent) = folder.parent() {
        fs::create_dir_all(parent).map_err(io("create", parent))?;
    }
    match DirBuilder::new().mode(0o700).create(folder) {
        Err(error) if error.kind() != ErrorKind::AlreadyExists => {
            return Err(io("create", folder)(error));
        }
        _ => {}
    }
    let meta = fs::symlink_metadata(folder).map_err(io("inspect", folder))?;
    if !meta.is_dir() {
        return Err(ListenError::NotAFolder(folder.to_owned()));
    }
    if meta.uid() != user {
        return Err(ListenError::WrongOwner {
            path: folder.to_owned(),
            owner: meta.uid(),
            user,
        });
    }
    let mode = meta.mode() & 0o7777;
    if mode & 0o077 != 0 {
        return Err(ListenError::OpenToOthers {
            path: folder.to_owned(),
            mode,
        });
    }
    if has_acl(folder)? {
        return Err(ListenError::HasAcl(folder.to_owned()));
    }
    Ok(())
}

/// True when `folder` carries an access control list. Mode bits cannot show
/// an ACL entry that lets another user in. `ls -led` prints the folder on one
/// line and then each ACL entry on a line of its own.
fn has_acl(folder: &Path) -> Result<bool, ListenError> {
    let listed = std::process::Command::new("/bin/ls")
        .arg("-led")
        .arg(folder)
        .output()
        .map_err(io("list the access control list of", folder))?;
    if !listed.status.success() {
        return Err(io("list the access control list of", folder)(
            std::io::Error::other(format!("/bin/ls exited with {}", listed.status)),
        ));
    }
    Ok(listed
        .stdout
        .split(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .count()
        > 1)
}

/// Removes a socket left by a reader that exited without cleaning up. A
/// socket that still accepts connections belongs to a running reader and
/// stays.
fn remove_stale_socket(socket: &Path) -> Result<(), ListenError> {
    let meta = match fs::symlink_metadata(socket) {
        Ok(meta) => meta,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(io("inspect", socket)(error)),
    };
    if !meta.file_type().is_socket() {
        return Err(ListenError::NotASocket(socket.to_owned()));
    }
    match UnixStream::connect(socket) {
        Ok(_) => Err(ListenError::InUse(socket.to_owned())),
        Err(error) if error.kind() == ErrorKind::ConnectionRefused => {
            fs::remove_file(socket).map_err(io("remove the stale socket", socket))
        }
        Err(error) => Err(io("check the old socket", socket)(error)),
    }
}
