//! The waiting code under the Reminders fetch, driven by fake asynchronous
//! calls on threads.

use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use mac_readers_reminders::completion::{Completion, Outcome, wait};

const TIMEOUT: Duration = Duration::from_millis(200);

/// Runs `body` on its own thread and returns its value, or `None` when it
/// panics or has not finished within 5 s, so a delivery that blocks fails
/// its test instead of hanging the run.
fn finished<T: Send + 'static>(body: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let (sender, receiver) = mpsc::channel();
    thread::spawn(move || {
        let _ = sender.send(body());
    });
    receiver.recv_timeout(Duration::from_secs(5)).ok()
}

#[expect(clippy::panic, reason = "stands in for an objc2 nil panic")]
fn nil_panic() -> Option<u32> {
    panic!("unexpected nil from EventKit")
}

#[test]
fn a_value_delivered_in_time_is_returned_and_nothing_is_cancelled() {
    let checked = finished(|| {
        let mut cancelled = false;
        let outcome = wait(
            TIMEOUT,
            |done: Completion<u32>| {
                thread::spawn(move || done.deliver(|| Some(7)));
            },
            |()| cancelled = true,
        );
        assert_eq!(outcome, Outcome::Done(7));
        assert!(!cancelled);
    });
    assert_eq!(checked, Some(()), "None: hung or panicked");
}

#[test]
fn a_call_that_never_delivers_times_out_and_is_cancelled() {
    let checked = finished(|| {
        let started = Instant::now();
        let mut cancelled = None;
        // The handle holds the completion, as EventKit holds its block.
        let outcome = wait(
            TIMEOUT,
            |done: Completion<u32>| done,
            |held| {
                cancelled = Some(held);
            },
        );
        let elapsed = started.elapsed();
        assert_eq!(outcome, Outcome::TimedOut);
        assert!(cancelled.is_some(), "cancel did not get the call's handle");
        assert!(
            elapsed >= TIMEOUT && elapsed < TIMEOUT + Duration::from_secs(1),
            "{elapsed:?}"
        );
    });
    assert_eq!(checked, Some(()), "None: hung or panicked");
}

#[test]
fn a_panic_while_reading_is_a_failure_and_never_leaves_deliver() {
    let checked = finished(|| {
        let mut delivering = None;
        let outcome = wait(
            TIMEOUT,
            |done: Completion<u32>| {
                delivering = Some(thread::spawn(move || done.deliver(nil_panic)));
            },
            |()| {},
        );
        assert_eq!(outcome, Outcome::Failed);
        // Inside EventKit's block, a panic that left `deliver` would abort the
        // daemon instead of failing one request.
        assert!(
            delivering.is_some_and(|thread| thread.join().is_ok()),
            "the panic left deliver"
        );
    });
    assert_eq!(checked, Some(()), "None: hung or panicked");
}

#[test]
fn only_the_first_of_two_deliveries_counts() {
    let outcome = finished(|| {
        wait(
            TIMEOUT,
            |done: Completion<u32>| {
                done.deliver(|| Some(1));
                done.deliver(|| Some(2));
            },
            |()| {},
        )
    });
    assert_eq!(outcome, Some(Outcome::Done(1)), "None: hung or panicked");
}

#[test]
fn a_late_delivery_changes_nothing_and_the_next_wait_gets_its_own_value() {
    let checked = finished(late_delivery_changes_nothing);
    assert_eq!(checked, Some(()), "None: hung or failed");
}

fn late_delivery_changes_nothing() {
    let (late_sender, late) = mpsc::channel();
    let first = wait(
        TIMEOUT,
        |done: Completion<u32>| done,
        |held| {
            let _ = late_sender.send(held);
        },
    );
    assert_eq!(first, Outcome::TimedOut);
    let held = late.recv_timeout(TIMEOUT).ok();
    let second = wait(
        TIMEOUT,
        |done: Completion<u32>| {
            if let Some(held) = &held {
                held.deliver(|| Some(1));
            }
            thread::spawn(move || done.deliver(|| Some(2)));
        },
        |()| {},
    );
    assert!(held.is_some(), "cancel did not get the first call's handle");
    assert_eq!(second, Outcome::Done(2));
}

#[test]
fn a_completion_dropped_without_delivering_fails_at_once() {
    let checked = finished(|| {
        let started = Instant::now();
        let outcome = wait(TIMEOUT, |done: Completion<u32>| drop(done), |()| {});
        assert_eq!(outcome, Outcome::Failed);
        assert!(started.elapsed() < TIMEOUT);
    });
    assert_eq!(checked, Some(()), "None: hung or panicked");
}
