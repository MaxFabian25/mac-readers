use std::process::ExitCode;

use mac_readers_reminders::eventkit::EventKitSource;
use mac_readers_reminders::routes::{READER, ROUTES, route};
use mac_readers_service::{http::serve_routes, sandbox::Frameworks, start};

fn main() -> ExitCode {
    let (server, inside) = match start(READER, Frameworks) {
        Ok(started) => started,
        Err(code) => return code,
    };
    let source = EventKitSource::new(&inside);
    source.request_access();
    serve_routes(&server, READER, &ROUTES, |method, host, url| {
        route(method, host, url, &source)
    });
    ExitCode::FAILURE
}
