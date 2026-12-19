//! Waits on the calling thread for a value that another thread delivers,
//! such as the reminders that `EventKit`'s fetch passes to its completion
//! block on a queue of its own.
//!
//! [`wait`] hands the asynchronous call a [`Completion`] and blocks for at
//! most a timeout. The first delivery wins. A second delivery, one that
//! arrives after the wait ended, or a panic while reading changes nothing for
//! the waiting thread.

use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::mpsc::{RecvTimeoutError, SyncSender, sync_channel};
use std::time::Duration;

/// How one wait ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome<T> {
    /// The call delivered this value within the timeout.
    Done(T),
    /// The call delivered `None` or panicked, or it dropped its [`Completion`]
    /// without delivering.
    Failed,
    /// Nothing arrived within the timeout, and the call was cancelled.
    TimedOut,
}

/// The sending half that [`wait`] hands to the asynchronous call.
pub struct Completion<T> {
    sender: SyncSender<Option<T>>,
}

impl<T> Completion<T> {
    /// Runs `read` and delivers its value, or a failure if it gives `None` or
    /// panics. Never blocks the delivering thread.
    pub fn deliver(&self, read: impl FnOnce() -> Option<T>) {
        let value = catch_unwind(AssertUnwindSafe(read)).ok().flatten();
        // A full channel already holds the first delivery, and a closed one
        // means the wait is over; either way this delivery is dropped.
        let _ = self.sender.try_send(value);
    }
}

/// Starts an asynchronous call with `start` and waits at most `timeout` for
/// its value. On a timeout it passes the handle `start` returned to `cancel`.
pub fn wait<T, H>(
    timeout: Duration,
    start: impl FnOnce(Completion<T>) -> H,
    cancel: impl FnOnce(H),
) -> Outcome<T> {
    let (sender, receiver) = sync_channel(1);
    let handle = start(Completion { sender });
    match receiver.recv_timeout(timeout) {
        Ok(Some(value)) => Outcome::Done(value),
        Ok(None) | Err(RecvTimeoutError::Disconnected) => Outcome::Failed,
        Err(RecvTimeoutError::Timeout) => {
            cancel(handle);
            Outcome::TimedOut
        }
    }
}
