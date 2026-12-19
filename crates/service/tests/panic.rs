//! The shared panic hook, in a child run of this test binary: an `assert!`
//! whose message carries a marker panics, and the marker stays out of the
//! child's output while the panic's file and line are written.

use std::process::Command;

type TestResult = Result<(), Box<dyn std::error::Error>>;

const CHILD: &str = "MAC_READERS_PANIC_CHILD";
const MARKER: &str = "made-up-text-7f3a";

#[test]
fn a_panic_message_never_reaches_the_log() -> TestResult {
    if std::env::var_os(CHILD).is_some() {
        mac_readers_service::panic::log_location_only("panic-test");
        let text = MARKER.to_owned();
        let caught = std::panic::catch_unwind(|| {
            assert!(text.is_empty(), "the text {text} was not empty");
        });
        assert!(caught.is_err());
        return Ok(());
    }
    let output = Command::new(std::env::current_exe()?)
        .args([
            "--exact",
            "a_panic_message_never_reaches_the_log",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(CHILD, "1")
        .output()?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(output.status.success(), "{stdout}\n{stderr}");
    assert!(!stderr.contains(MARKER), "{stderr}");
    assert!(!stdout.contains(MARKER), "{stdout}");
    let logged: Vec<&str> = stderr
        .lines()
        .filter(|line| line.starts_with("panic-test: "))
        .collect();
    assert_eq!(logged.len(), 1, "{stderr}");
    assert!(
        logged
            .iter()
            .all(|line| line.starts_with("panic-test: panicked at ") && line.contains("panic.rs:")),
        "{stderr}"
    );
    Ok(())
}
