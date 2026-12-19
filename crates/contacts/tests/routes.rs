//! The Contacts reader's routes, driven with stand-in sources that hold made-up
//! contacts: which addresses are accepted, which name each one gets, and
//! which requests are refused before anything is read.

use std::cell::{Cell, RefCell};

use mac_readers_contacts::contacts_kit::{access_of, keys_for};
use mac_readers_contacts::routes::{
    Handle, MAX_HANDLES, NameSource, RawName, ReadFailed, name_of, route,
};
use mac_readers_service::http::Access;
use objc2::runtime::AnyObject;
use objc2_contacts::CNAuthorizationStatus;
use objc2_foundation::NSString;
use serde_json::{Value, json};

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn person(given: &str, family: &str, organization: &str) -> RawName {
    RawName {
        given: given.to_owned(),
        family: family.to_owned(),
        organization: organization.to_owned(),
    }
}

/// An example reply that the tools' tests serve too, so that both sides agree on
/// every field.
macro_rules! example {
    ($name:literal) => {
        serde_json::from_str::<Value>(include_str!(concat!(
            "../../../tests/replies/",
            $name,
            ".json"
        )))
    };
}

/// Made-up contacts by address, and a count of lookups.
struct Fake {
    access: Access,
    /// Contacts gives an error for every lookup.
    broken: bool,
    asked: RefCell<Vec<String>>,
    reads: Cell<usize>,
}

impl Fake {
    fn new(access: Access) -> Self {
        Self {
            access,
            broken: false,
            asked: RefCell::new(Vec::new()),
            reads: Cell::new(0),
        }
    }
}

impl NameSource for Fake {
    fn access(&self) -> Access {
        self.access
    }

    fn matches(&self, handle: &Handle) -> Result<Vec<RawName>, ReadFailed> {
        self.reads.set(self.reads.get() + 1);
        self.asked.borrow_mut().push(handle.as_str().to_owned());
        if self.broken {
            return Err(ReadFailed);
        }
        Ok(match handle.as_str() {
            "broken@example.invalid" => return Err(ReadFailed),
            "+12025550101" => vec![person("Made-up", "Person", "")],
            "someone@example.invalid" => vec![person(" Only ", "", "Ignored Org")],
            "+12025550102" => vec![person("", "", "Made-up Org")],
            "+12025550103" => vec![person("First", "Match", ""), person("Second", "Match", "")],
            "+12025550104" => vec![person("", "", "")],
            _ => Vec::new(),
        })
    }
}

fn get(source: &impl NameSource, url: &str) -> Result<(u16, Value), serde_json::Error> {
    let reply = route("GET", Some("localhost"), url, source);
    Ok((reply.status, serde_json::from_str(&reply.body)?))
}

#[test]
fn health_reports_each_access_state() -> TestResult {
    for (access, served) in [
        (Access::Granted, "granted"),
        (Access::Limited, "limited"),
        (Access::Denied, "denied"),
        (Access::NotDetermined, "notDetermined"),
    ] {
        let (status, body) = get(&Fake::new(access), "/v1/health")?;
        assert_eq!(status, 200);
        assert_eq!(
            body,
            json!({"version": 1, "reader": "contacts", "access": served})
        );
    }
    Ok(())
}

#[test]
fn a_name_is_served_only_when_the_matching_contacts_agree_on_it() -> TestResult {
    let fake = Fake::new(Access::Granted);
    let (status, body) = get(
        &fake,
        "/v1/names?handle=%2B12025550101&handle=someone%40example.invalid&handle=+12025550102&handle=%2B12025550103&handle=%2B12025550105&handle=%2B12025550104",
    )?;
    assert_eq!((status, &body), (200, &example!("names")?), "{body}");
    assert_eq!(fake.reads.get(), 6);
    Ok(())
}

/// An error from Contacts must not look like "nobody has this number".
#[test]
fn a_failed_lookup_is_an_error_and_not_an_unknown_name() -> TestResult {
    let fake = Fake::new(Access::Granted);
    let (status, body) = get(
        &fake,
        "/v1/names?handle=%2B12025550101&handle=broken%40example.invalid",
    )?;
    assert_eq!(status, 500, "{body}");
    assert!(body.get("names").is_none(), "{body}");
    Ok(())
}

#[test]
fn health_looks_up_nobodys_number_and_says_when_contacts_fails() -> TestResult {
    for access in [Access::Granted, Access::Limited] {
        let mut fake = Fake::new(access);
        assert_eq!(get(&fake, "/v1/health")?.0, 200);
        assert_eq!(*fake.asked.borrow(), ["+12025550100"]);
        fake.broken = true;
        let (status, body) = get(&fake, "/v1/health")?;
        assert_eq!((status, &body["error"]), (500, &json!("internal")));
    }
    let denied = Fake::new(Access::Denied);
    assert_eq!(get(&denied, "/v1/health")?.0, 200);
    assert_eq!(denied.reads.get(), 0);
    Ok(())
}

/// Real contacts showed that macOS says "nobody" when a lookup by number
/// doesn't ask for the numbers too. No test can read real contacts, so this
/// one holds what the reader asks for.
#[test]
fn a_lookup_asks_for_the_field_that_macos_compares() -> TestResult {
    for (handle, compared) in [
        ("+12025550101", "phoneNumbers"),
        ("someone@example.invalid", "emailAddresses"),
    ] {
        let keys = keys_for(&Handle::parse(handle).ok_or("no handle")?);
        let asked: Vec<_> = keys
            .iter()
            .filter_map(|key| {
                let key: &AnyObject = (*key).as_ref();
                key.downcast_ref::<NSString>().map(ToString::to_string)
            })
            .collect();
        assert_eq!(
            asked,
            ["givenName", "familyName", "organizationName", compared]
        );
    }
    Ok(())
}

#[test]
fn the_name_rule_needs_one_name() {
    assert_eq!(name_of(&[]), None);
    assert_eq!(name_of(&[person("A", "B", "")]), Some("A B".to_owned()));
    assert_eq!(name_of(&[person("", "B", "Org")]), Some("B".to_owned()));
    assert_eq!(name_of(&[person("", "", "Org")]), Some("Org".to_owned()));
    assert_eq!(name_of(&[person("A", "B", ""), person("C", "D", "")]), None);
    let twice = [
        person("A", "B", ""),
        person(" A", "B ", "Org"),
        person("", "", ""),
    ];
    assert_eq!(name_of(&twice), Some("A B".to_owned()));
}

#[test]
fn limited_access_still_reads_and_no_access_refuses() -> TestResult {
    let limited = Fake::new(Access::Limited);
    let (status, _) = get(&limited, "/v1/names?handle=%2B12025550101")?;
    assert_eq!(status, 200);
    for access in [Access::Denied, Access::NotDetermined] {
        let fake = Fake::new(access);
        let (status, body) = get(&fake, "/v1/names?handle=%2B12025550101")?;
        assert_eq!(status, 403);
        assert_eq!(body["error"], "accessNotGranted");
        assert_eq!(fake.reads.get(), 0);
    }
    Ok(())
}

#[test]
fn bad_requests_are_refused_before_anything_is_read() -> TestResult {
    let fake = Fake::new(Access::Granted);
    let too_many = (0..=MAX_HANDLES)
        .map(|n| format!("handle=%2B45{n:08}"))
        .collect::<Vec<_>>()
        .join("&");
    for url in [
        "/v1/names".to_owned(),
        "/v1/names?handle=".to_owned(),
        "/v1/names?handle=4512345678".to_owned(),
        "/v1/names?handle=%2B45".to_owned(),
        "/v1/names?handle=%2B1234567890123456".to_owned(),
        "/v1/names?handle=Example%20Bank".to_owned(),
        "/v1/names?handle=1272".to_owned(),
        "/v1/names?handle=someone%40localhost".to_owned(),
        "/v1/names?handle=o'brien%40example.invalid".to_owned(),
        "/v1/names?handle=%ZZ".to_owned(),
        "/v1/names?name=Made-up".to_owned(),
        "/v1/names?handle=%2B12025550101&all=1".to_owned(),
        format!("/v1/names?{too_many}"),
    ] {
        let (status, body) = get(&fake, &url)?;
        assert_eq!(
            (status, body["error"].clone()),
            (400, Value::from("badRequest")),
            "{url}"
        );
    }
    assert_eq!(fake.reads.get(), 0);
    let fifty = (1..=MAX_HANDLES)
        .map(|n| format!("handle=%2B45{n:08}"))
        .collect::<Vec<_>>()
        .join("&");
    let (status, body) = get(&fake, &format!("/v1/names?{fifty}"))?;
    assert_eq!(status, 200);
    assert_eq!(body["names"].as_array().map(Vec::len), Some(MAX_HANDLES));
    Ok(())
}

#[test]
fn only_full_or_limited_access_lets_the_reader_read() {
    for (status, access) in [
        (CNAuthorizationStatus::Authorized, Access::Granted),
        (CNAuthorizationStatus::Limited, Access::Limited),
        (CNAuthorizationStatus::NotDetermined, Access::NotDetermined),
        (CNAuthorizationStatus::Denied, Access::Denied),
        (CNAuthorizationStatus::Restricted, Access::Denied),
        (CNAuthorizationStatus(99), Access::Denied),
    ] {
        assert_eq!(access_of(status), access, "{status:?}");
    }
}

#[test]
fn there_is_no_route_that_lists_contacts() -> TestResult {
    let fake = Fake::new(Access::Granted);
    for path in ["/v1/contacts", "/v1/names/all", "/v1/me", "/v1/groups"] {
        let (status, _) = get(&fake, path)?;
        assert_eq!(status, 404, "{path}");
    }
    assert_eq!(
        route(
            "POST",
            Some("localhost"),
            "/v1/names?handle=%2B12025550101",
            &fake
        )
        .status,
        405
    );
    assert_eq!(
        route("GET", Some("evil.example"), "/v1/health", &fake).status,
        403
    );
    assert_eq!(fake.reads.get(), 0);
    Ok(())
}
