//! The reader's only listener: a Unix socket in a folder that only the Mac user
//! can open. The rules are those of `crates/service/src/socket.rs`, which gives
//! a server and not the socket itself. A change there would change the bytes of
//! the other three readers, and macOS would forget their permissions.

use std::fs::{self, DirBuilder, Permissions};
use std::io::ErrorKind;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;

use mac_readers_service::socket::ListenError;

fn io(action: &'static str, path: &Path) -> impl FnOnce(std::io::Error) -> ListenError {
    let path = path.to_owned();
    move |source| ListenError::Io {
        action,
        path,
        source,
    }
}

/// Listens on `socket`. Creates its folder with mode `0700` when it is missing,
/// replaces a stale socket that nothing listens on, and sets the socket to
/// `0600`. `user` must own the folder.
///
/// Refuses, without touching the socket path, when the folder is a symlink,
/// belongs to another user, or lets other users in through its mode bits or an
/// access control list; when the path holds something other than a socket; or
/// when another process listens on it.
pub fn listen(socket: &Path, user: u32) -> Result<UnixListener, ListenError> {
    let folder = socket
        .parent()
        .ok_or_else(|| ListenError::NoFolder(socket.to_owned()))?;
    make_private_folder(folder, user)?;
    remove_stale_socket(socket)?;
    let listener = UnixListener::bind(socket).map_err(io("listen on", socket))?;
    fs::set_permissions(socket, Permissions::from_mode(0o600)).map_err(io("restrict", socket))?;
    Ok(listener)
}

fn make_private_folder(folder: &Path, user: u32) -> Result<(), ListenError> {
    if let Some(parent) = folder.parent() {
        fs::create_dir_all(parent).map_err(io("create", parent))?;
    }
    if let Err(error) = DirBuilder::new().mode(0o700).create(folder)
        && error.kind() != ErrorKind::AlreadyExists
    {
        return Err(io("create", folder)(error));
    }
    let meta = fs::symlink_metadata(folder).map_err(io("inspect", folder))?;
    let mode = meta.mode() & 0o7777;
    let path = folder.to_owned();
    if !meta.is_dir() {
        Err(ListenError::NotAFolder(path))
    } else if meta.uid() != user {
        let owner = meta.uid();
        Err(ListenError::WrongOwner { path, owner, user })
    } else if mode & 0o077 != 0 {
        Err(ListenError::OpenToOthers { path, mode })
    } else if has_acl(folder)? {
        Err(ListenError::HasAcl(path))
    } else {
        Ok(())
    }
}

/// True when `folder` carries an access control list, which mode bits cannot
/// show. `ls -led` prints the folder and then each entry on a line of its own.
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
    Ok(listed.stdout.trim_ascii_end().contains(&b'\n'))
}

/// Removes a socket left by a reader that exited without cleaning up. One that
/// still accepts connections belongs to a running reader and stays.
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

#[cfg(test)]
mod tests {
    use super::*;

    /// The other refusals are tested on the finished program, in
    /// `tests/messages-reader.test.ts`. A test cannot give a folder away.
    #[test]
    fn a_folder_of_another_user_is_refused() -> std::io::Result<()> {
        let home = tempfile::tempdir()?;
        let socket = home.path().join("run/test.sock");
        let user = rustix::process::geteuid().as_raw() + 1;
        assert!(matches!(
            listen(&socket, user),
            Err(ListenError::WrongOwner { .. })
        ));
        assert!(!socket.exists());
        Ok(())
    }
}
