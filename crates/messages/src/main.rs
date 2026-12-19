use std::process::ExitCode;

use mac_readers_messages::CHAT_DB_IN_HOME;
use mac_readers_messages::routes::{READER, ROUTES, route};
use mac_readers_messages::store::ChatDb;
use mac_readers_service::{http::serve_routes, sandbox::Database, start};

fn main() -> ExitCode {
    let (server, inside) = match start(READER, Database(CHAT_DB_IN_HOME)) {
        Ok(started) => started,
        Err(code) => return code,
    };
    let source = ChatDb::new(inside.path());
    serve_routes(&server, READER, &ROUTES, |method, host, url| {
        route(method, host, url, &source)
    });
    ExitCode::FAILURE
}
