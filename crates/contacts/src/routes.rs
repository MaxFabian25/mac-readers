//! The Contacts reader's routes: `GET /v1/health` and
//! `/v1/names?handle=A[&handle=B...]`, which answers the contact name of each
//! phone number or email address it is given. No route lists contacts.

use mac_readers_service::http::{
    API_VERSION, Access, Reply, check_request, failure, health, json, no_access, unknown_route,
};
use mac_readers_service::iso::percent_decode;
use serde::Serialize;

pub const READER: &str = "contacts";
pub const ROUTES: [&str; 2] = ["/v1/health", "/v1/names"];

/// A number from the range kept for fiction, so nobody has it.
const NOBODY: &str = "+12025550100";

/// The most addresses one request may name.
pub const MAX_HANDLES: usize = 50;

/// A phone number or an email address to look up.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Handle {
    /// `+` and 3 to 15 digits.
    Phone(String),
    /// `local@domain`, with a dot in the domain.
    Email(String),
}

impl Handle {
    /// Reads a decoded address, or `None` when it is neither shape.
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        if let Some(digits) = text.strip_prefix('+') {
            let digits_only = digits.bytes().all(|byte| byte.is_ascii_digit());
            return (digits_only && (3..=15).contains(&digits.len()))
                .then(|| Self::Phone(text.to_owned()));
        }
        let (local, domain) = text.split_once('@')?;
        let local_ok = !local.is_empty()
            && local
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"._%+-".contains(&byte));
        let domain_ok = domain.contains('.')
            && !domain.starts_with('.')
            && !domain.ends_with('.')
            && domain
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b".-".contains(&byte));
        (local_ok && domain_ok && text.len() <= 254).then(|| Self::Email(text.to_owned()))
    }

    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Phone(text) | Self::Email(text) => text,
        }
    }
}

/// The three name fields of one matching contact.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RawName {
    pub given: String,
    pub family: String,
    pub organization: String,
}

/// Contacts could not be read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReadFailed;

/// Where names come from: the Contacts framework, or made-up ones in tests.
pub trait NameSource {
    fn access(&self) -> Access;

    /// The name fields of every contact that matches `handle`. Called only
    /// when access is granted or limited.
    ///
    /// # Errors
    ///
    /// Returns [`ReadFailed`] when Contacts says that the lookup failed.
    fn matches(&self, handle: &Handle) -> Result<Vec<RawName>, ReadFailed>;
}

impl RawName {
    /// "Given Family", or the organisation when both are empty.
    fn written(&self) -> Option<String> {
        let person = [self.given.trim(), self.family.trim()]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        [person, self.organization.trim().to_owned()]
            .into_iter()
            .find(|name| !name.is_empty())
    }
}

/// The name to serve for a handle's matches: the one that all of them with a
/// name have, because many people have a contact twice. No match, or different
/// names, gives `None`.
#[must_use]
pub fn name_of(matches: &[RawName]) -> Option<String> {
    let mut names = matches.iter().filter_map(RawName::written);
    let first = names.next()?;
    names.all(|name| name == first).then_some(first)
}

#[derive(Serialize)]
struct Name {
    handle: String,
    name: Option<String>,
}

#[derive(Serialize)]
struct Names {
    version: u32,
    names: Vec<Name>,
}

/// The handles of a query string, or why it is refused.
fn handles(query: &str) -> Result<Vec<Handle>, String> {
    let mut found = Vec::new();
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        if key != "handle" {
            return Err(format!(
                "unknown query parameter `{key}`; only `handle` is accepted"
            ));
        }
        let handle = percent_decode(value)
            .as_deref()
            .and_then(Handle::parse)
            .ok_or_else(|| {
                format!(
                    "`handle` number {} is not a phone number (+ and 3 to 15 digits) or an email address",
                    found.len() + 1
                )
            })?;
        found.push(handle);
    }
    if found.is_empty() || found.len() > MAX_HANDLES {
        return Err(format!(
            "give 1 to {MAX_HANDLES} `handle` values; got {}",
            found.len()
        ));
    }
    Ok(found)
}

fn names(handles: &[Handle], source: &impl NameSource) -> Result<Vec<Name>, ReadFailed> {
    handles
        .iter()
        .map(|handle| {
            Ok(Name {
                handle: handle.as_str().to_owned(),
                name: name_of(&source.matches(handle)?),
            })
        })
        .collect()
}

fn read_failed() -> Reply {
    failure(
        500,
        "internal",
        "Contacts gave an error instead of an answer",
    )
}

/// Answers one request.
pub fn route(method: &str, host: Option<&str>, url: &str, source: &impl NameSource) -> Reply {
    if let Err(refusal) = check_request(method, host) {
        return refusal;
    }
    let (path, query) = url.split_once('?').unwrap_or((url, ""));
    let access = source.access();
    let allowed = matches!(access, Access::Granted | Access::Limited);
    match path {
        "/v1/health" if allowed && source.matches(&Handle::Phone(NOBODY.to_owned())).is_err() => {
            read_failed()
        }
        "/v1/health" => health(READER, access),
        "/v1/names" if !allowed => no_access("Contacts", access),
        "/v1/names" => match handles(query) {
            Err(detail) => failure(400, "badRequest", detail),
            Ok(handles) => match names(&handles, source) {
                Ok(names) => json(
                    200,
                    &Names {
                        version: API_VERSION,
                        names,
                    },
                ),
                Err(ReadFailed) => read_failed(),
            },
        },
        _ => unknown_route(&ROUTES),
    }
}
