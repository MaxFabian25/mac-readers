//! The panic hook every reader installs first. A panic's message can carry a
//! text, a name or an address that the reader just read, so the hook writes
//! only where the panic happened.

/// Replaces the default panic hook with one that writes only
/// `READER: panicked at FILE:LINE` to stderr, never the message.
pub fn log_location_only(reader: &'static str) {
    std::panic::set_hook(Box::new(move |info| match info.location() {
        Some(location) => eprintln!(
            "{reader}: panicked at {}:{}",
            location.file(),
            location.line()
        ),
        None => eprintln!("{reader}: panicked"),
    }));
}
