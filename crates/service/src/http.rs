//! Replies and the serve loop. Each reader routes its own paths with a pure
//! function of the request line and the `Host` header, and [`serve_routes`]
//! serves it on the socket that [`crate::socket::listen`] opens.

use std::panic::{AssertUnwindSafe, catch_unwind};

use serde::Serialize;
use tiny_http::{Header, Response, Server};

/// Version of every JSON reply; bump it when a field changes meaning.
pub const API_VERSION: u32 = 1;

/// Whether a reader may read its data.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Access {
    Granted,
    /// Contacts only: just the contacts the user shared with the reader.
    Limited,
    /// Refused, restricted by policy, or write-only.
    Denied,
    /// The user has not answered the Allow prompt yet.
    NotDetermined,
}

/// An HTTP status code and a JSON body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reply {
    pub status: u16,
    pub body: String,
}

#[derive(Serialize)]
struct Health {
    version: u32,
    reader: &'static str,
    access: Access,
}

#[derive(Serialize)]
struct Failure {
    version: u32,
    error: &'static str,
    detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    access: Option<Access>,
}

/// `value` as a JSON reply with `status`.
pub fn json(status: u16, value: &impl Serialize) -> Reply {
    match serde_json::to_string(value) {
        Ok(body) => Reply { status, body },
        Err(_) => Reply {
            status: 500,
            body: format!(
                r#"{{"version":{API_VERSION},"error":"internal","detail":"reply could not be encoded"}}"#
            ),
        },
    }
}

/// The reply to `GET /v1/health`.
#[must_use]
pub fn health(reader: &'static str, access: Access) -> Reply {
    json(
        200,
        &Health {
            version: API_VERSION,
            reader,
            access,
        },
    )
}

/// A refusal.
#[must_use]
pub fn failure(status: u16, error: &'static str, detail: impl Into<String>) -> Reply {
    json(
        status,
        &Failure {
            version: API_VERSION,
            error,
            detail: detail.into(),
            access: None,
        },
    )
}

/// The `403` of a reader that macOS does not let read `app`.
#[must_use]
pub fn no_access(app: &str, access: Access) -> Reply {
    json(
        403,
        &Failure {
            version: API_VERSION,
            error: "accessNotGranted",
            detail: format!("macOS does not let this reader read {app}"),
            access: Some(access),
        },
    )
}

/// True when `host` names this machine's loopback interface. A browser cannot
/// open a Unix socket, so this check matters only if someone bridges the
/// socket to a TCP port: then a web page that rebinds its own name to
/// 127.0.0.1 is refused.
fn is_loopback_host(host: &str) -> bool {
    let name = host.rsplit_once(':').map_or(host, |(name, port)| {
        if port.bytes().all(|byte| byte.is_ascii_digit()) {
            name
        } else {
            host
        }
    });
    name == "127.0.0.1" || name.eq_ignore_ascii_case("localhost")
}

/// Refuses a request whose `Host` is not loopback (`403`) or whose method is
/// not `GET` (`405`), in that order. Every reader checks this first.
///
/// # Errors
///
/// Returns the refusal to send.
pub fn check_request(method: &str, host: Option<&str>) -> Result<(), Reply> {
    if !host.is_some_and(is_loopback_host) {
        return Err(failure(
            403,
            "forbiddenHost",
            "the Host header must be 127.0.0.1 or localhost",
        ));
    }
    if method != "GET" {
        return Err(failure(
            405,
            "methodNotAllowed",
            format!("{method} is not allowed; a reader answers GET only"),
        ));
    }
    Ok(())
}

/// The reply to a path that is none of `routes`.
#[must_use]
pub fn unknown_route(routes: &[&str]) -> Reply {
    failure(
        404,
        "notFound",
        format!("the routes are {}", routes.join(", ")),
    )
}

/// Serves `route` one request at a time on the calling thread until the
/// listener closes. Logs the path, if it is one of `routes`, and the status of
/// each request, never a query or a body.
///
/// A panic while answering, such as objc2 meeting a nil where a framework's
/// headers promise an object, becomes a `500`, and the reader keeps serving.
pub fn serve_routes(
    server: &Server,
    reader: &'static str,
    routes: &[&str],
    route: impl Fn(&str, Option<&str>, &str) -> Reply,
) {
    for request in server.incoming_requests() {
        let host = request
            .headers()
            .iter()
            .find(|header| header.field.equiv("Host"))
            .map(|header| header.value.as_str().to_owned());
        let method = request.method().as_str().to_owned();
        let url = request.url().to_owned();
        let reply = catch_unwind(AssertUnwindSafe(|| route(&method, host.as_deref(), &url)))
            .unwrap_or_else(|_| {
                failure(
                    500,
                    "internal",
                    "reading failed inside the reader; nothing was read",
                )
            });
        let path = url.split_once('?').map_or(url.as_str(), |(path, _)| path);
        if method == "GET" && routes.contains(&path) {
            eprintln!("{reader}: GET {path} {}", reply.status);
        } else {
            // Another method or path can hold anything, also a name.
            eprintln!("{reader}: unknown request {}", reply.status);
        }
        let mut response = Response::from_string(reply.body).with_status_code(reply.status);
        if let Ok(header) = "Content-Type: application/json".parse::<Header>() {
            response.add_header(header);
        }
        if reply.status == 405
            && let Ok(header) = "Allow: GET".parse::<Header>()
        {
            response.add_header(header);
        }
        // On a thread of its own, because sending waits for a client that does
        // not read, and the other clients must not wait with it.
        std::thread::spawn(move || {
            if let Err(error) = request.respond(response) {
                eprintln!("{reader}: could not send the reply: {error}");
            }
        });
    }
}
