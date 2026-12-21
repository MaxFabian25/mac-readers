//! Promises that hold because of what the source does not say. Each list is
//! complete: a new call, log line, dependency or permission fails here until
//! someone adds it to the list, where a reviewer sees it.
//!
//! The sandbox (`sandbox.rs`), the Messages reader's own binary
//! (`crates/messages/tests/binary.rs`) and the release binaries
//! (`scripts/check-binaries.ts`) check the same promises from the outside.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn crates() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

/// `source` without comments, and with every string and character emptied.
fn code_of(source: &str) -> String {
    let mut code = String::new();
    let mut rest = source;
    while let Some(first) = rest.chars().next() {
        let after_hashes = rest.strip_prefix('r').map(|r| r.trim_start_matches('#'));
        let skipped = if rest.starts_with("//") {
            rest.find('\n').unwrap_or(rest.len())
        } else if rest.starts_with("/*") {
            rest.find("*/").map_or(rest.len(), |end| end + 2)
        } else if let Some(body) = after_hashes.and_then(|r| r.strip_prefix('"'))
            && !code.ends_with(|last: char| last.is_alphanumeric() || last == '_')
        {
            let hashes = rest.len() - body.len() - 2;
            let close = format!("\"{}", "#".repeat(hashes));
            code.push_str("\"\"");
            rest.len() - body.len() + body.find(&close).map_or(body.len(), |at| at + close.len())
        } else if first == '"' {
            code.push_str("\"\"");
            quoted_length(rest, '"')
        } else if first == '\'' && is_character(rest) {
            code.push_str("''");
            quoted_length(rest, '\'')
        } else {
            code.push(first);
            first.len_utf8()
        };
        rest = rest.get(skipped..).unwrap_or("");
    }
    code
}

/// Tells `'a'` and `'\n'` from a lifetime such as `'a`.
fn is_character(rest: &str) -> bool {
    let mut chars = rest.chars().skip(1);
    match (chars.next(), chars.next()) {
        (Some('\\'), _) => true,
        (_, second) => second == Some('\''),
    }
}

fn quoted_length(rest: &str, quote: char) -> usize {
    let mut escaped = false;
    for (at, char) in rest.char_indices().skip(1) {
        if escaped {
            escaped = false;
        } else if char == '\\' {
            escaped = true;
        } else if char == quote {
            return at + 1;
        }
    }
    rest.len()
}

fn words(code: &str) -> impl Iterator<Item = &str> {
    code.split(|char: char| !char.is_alphanumeric() && char != '_')
        .filter(|word| word.starts_with(|first: char| first.is_alphabetic() || first == '_'))
}

/// Every name a file can reach something with: a name after `.` or `::`, a
/// name in a `use` line, and a macro.
fn reached(code: &str) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    for statement in code.split(';') {
        if let Some((_, imported)) = statement.rsplit_once("use ") {
            names.extend(words(imported).map(str::to_owned));
        }
    }
    let starts = code.match_indices(['.', ':']).filter_map(|(at, _)| {
        let before = code.get(..at)?;
        let after = code.get(at + 1..)?;
        (code.get(at..=at) == Some(".") || before.ends_with(':')).then(|| after.trim_start())
    });
    for rest in starts {
        let end = rest
            .find(|char: char| !char.is_alphanumeric() && char != '_')
            .unwrap_or(rest.len());
        names.extend(words(&rest[..end]).map(str::to_owned));
    }
    for (at, _) in code.match_indices('!') {
        let name = words(&code[..at]).last();
        let is_macro = code[..at].ends_with(|last: char| last.is_alphanumeric() || last == '_')
            && !code[at + 1..].starts_with('=');
        if let (Some(name), true) = (name, is_macro) {
            names.insert(format!("{name}!"));
        }
    }
    names
}

/// Every source file that ends up in a reader, as `crate/src/file.rs`, without
/// its unit tests.
fn sources() -> Result<BTreeMap<String, String>, Box<dyn std::error::Error>> {
    let mut found = BTreeMap::new();
    for krate in fs::read_dir(crates())? {
        let krate = krate?.path();
        for file in fs::read_dir(krate.join("src"))? {
            let file = file?.path();
            assert!(file.is_file(), "{} is not looked into", file.display());
            let source = fs::read_to_string(&file)?;
            let name = file.strip_prefix(crates())?.display().to_string();
            let shipped = match source.split_once("\n#[cfg(test)]\n") {
                None => source.as_str(),
                Some((shipped, tests)) => {
                    assert!(only_a_module(tests), "{name} goes on after its tests");
                    shipped
                }
            };
            found.insert(name, shipped.to_owned());
        }
    }
    assert!(found.len() > 20, "{} files found", found.len());
    Ok(found)
}

/// True when `tests` is one module that ends the file. Cargo's formatter
/// indents everything inside it.
fn only_a_module(tests: &str) -> bool {
    tests
        .strip_prefix("mod tests {\n")
        .and_then(|rest| rest.strip_suffix("\n}\n"))
        .is_some_and(|inside| {
            inside
                .lines()
                .all(|line| line.is_empty() || line.starts_with(' '))
        })
}

fn listed(names: &str) -> BTreeSet<String> {
    names.split_whitespace().map(str::to_owned).collect()
}

fn compare(what: &str, found: &BTreeSet<String>, expected: &BTreeSet<String>) {
    let new: Vec<_> = found.difference(expected).collect();
    let gone: Vec<_> = expected.difference(found).collect();
    assert!(
        new.is_empty() && gone.is_empty(),
        "{what}\nnot on the list: {new:?}\non the list but not found: {gone:?}"
    );
}

/// Names from Rust, its libraries and this repository that the files below use.
/// None of them reads or changes personal data.
const PLAIN: &str = "
    Access AnyObject Attachment Bool Calendar CalendarSource Cancelled
    Completion Cursor Date Denied Due Duration Email Error Fetch Frameworks
    Granted Handle Inside Limited MessageSource Month NameSource OffsetDateTime Page Path
    PathBuf Phone ProtocolObject RawConversation RawEvent RawName RawReminder
    RawStatus RawText RawThread RcBlock ReadFailed Reminder ReminderSource
    Result Retained Text UNIX_EPOCH Unset Window action after and_then as_bool
    as_deref as_encoded_bytes as_os_str as_ptr as_ref as_seconds_f64 at
    autoreleasepool block2 checked_add checked_seconds_f64 clone collect
    completion copy crate cursor day deliver eprintln! fetch_bounds
    filter filter_map format! from from_calendar_date from_ref from_secs
    from_slice from_str from_utf8 get http id into_event is_ascii_alphanumeric
    is_empty is_none is_some iter mac_readers_service map map_err map_or_else matches!
    model new objc2 ok ok_or or path push rc request_store routes runtime
    sandbox since sql starts_with std take time to_owned to_string to_vec transpose
    try_from types unwrap_or
";

/// Apple's calls and types, with nothing that saves, removes or commits.
const CALENDAR: &str = "
    Canceled Confirmed EKAuthorizationStatus EKCalendar EKEntityType EKEvent
    EKEventAvailability EKEventStatus EKEventStore Event Free FullAccess
    NSDate NSError NSTimeZone NotDetermined Tentative
    authorizationStatusForEntityType availability calendar calendarIdentifier
    calendarItemIdentifier calendarsForEntityType
    dateWithTimeIntervalSince1970 endDate eventIdentifier
    eventsMatchingPredicate isAllDay location name objc2_event_kit
    objc2_foundation predicateForEventsWithStartDate_endDate_calendars
    requestFullAccessToEventsWithCompletion resetSystemTimeZone
    secondsFromGMTForDate source startDate status systemTimeZone
    timeIntervalSince1970 timeZone title
";
const REMINDERS: &str = "
    EKAuthorizationStatus EKEntityType EKEventStore EKReminder FullAccess
    NSArray NSCalendar NSCalendarIdentifierGregorian NSCopying NSDate
    NSDateComponentUndefined NSDateComponents NSError NSTimeZone NotDetermined
    authorizationStatusForEntityType calendar calendarItemIdentifier
    calendarWithIdentifier cancelFetchRequest dateFromComponents
    dateWithTimeIntervalSince1970 dueDateComponents
    fetchRemindersMatchingPredicate_completion hour isCompleted month notes
    objc2_event_kit objc2_foundation
    predicateForIncompleteRemindersWithDueDateStarting_ending_calendars
    priority requestFullAccessToRemindersWithCompletion resetSystemTimeZone
    setTimeZone systemTimeZone timeIntervalSince1970 timeZone title year
";
const CONTACTS: &str = "
    AnyThread Authorized CNAuthorizationStatus CNContact
    CNContactEmailAddressesKey CNContactFamilyNameKey CNContactFetchRequest
    CNContactGivenNameKey CNContactOrganizationNameKey
    CNContactPhoneNumbersKey CNContactStore CNEntityType CNKeyDescriptor
    CNPhoneNumber Contacts Message NSArray NSError NSPredicate NSString NonNull
    NotDetermined RefCell alloc authorizationStatusForEntityType borrow_mut cell
    enumerateContactsWithFetchRequest_error_usingBlock familyName givenName
    initWithKeysToFetch objc2_contacts objc2_foundation organizationName
    phoneNumberWithStringValue predicateForContactsMatchingEmailAddress
    predicateForContactsMatchingPhoneNumber ptr
    requestAccessForEntityType_completionHandler retain setPredicate
";
/// SQLite's, with nothing that runs a statement for its effect.
const MESSAGES: &str = "
    ALL ATTACHMENTS Allow AuthAction AuthContext Authorization Blob
    CONVERSATION CONVERSATIONS Connection Deny Failed Function Integer Null
    OpenFlags PARTICIPANTS PROBE Read Real Recursive Row SQLITE_OPEN_NO_MUTEX
    SQLITE_OPEN_READ_ONLY SQLITE_OPEN_URI SchemaChanged Select SqlInputError
    SqliteFailure TEXTS ValueRef authorizer busy_timeout exists get_ref hooks
    next open_with_flags params params! pragma_query_value pragma_update
    prepare query_map rusqlite try_exists
";

#[test]
fn the_files_that_reach_personal_data_make_only_the_listed_calls() -> TestResult {
    let sources = sources()?;
    let mut plain = BTreeSet::new();
    for (file, names) in [
        ("calendar/src/eventkit.rs", CALENDAR),
        ("reminders/src/eventkit.rs", REMINDERS),
        ("contacts/src/contacts_kit.rs", CONTACTS),
        ("messages/src/store.rs", MESSAGES),
    ] {
        let source = sources.get(file).ok_or(file)?;
        let found = reached(&code_of(source));
        let (known, calls) = found
            .into_iter()
            .partition(|name| listed(PLAIN).contains(name));
        compare(file, &calls, &listed(names));
        plain.append(&mut { known });
    }
    compare("plain names", &plain, &listed(PLAIN));
    Ok(())
}

/// Other repositories build this crate into their own readers, so the whole
/// crate is held to one list. It works on the bytes it is given and reaches
/// nothing else.
const MESSAGE_TEXT: &str = "
    Code Other Person Sender Unreadable User all and_then any as_bytes at
    bytes chars chunk_by codes collect contains count decode ends_with
    enumerate filter from from_le_bytes from_utf8 get holds_code
    is_alphanumeric is_ascii is_ascii_alphanumeric is_ascii_digit
    is_ascii_lowercase is_ascii_uppercase is_empty is_none_or is_some_and
    is_whitespace iter len length map match_indices new next_back ok ok_or
    or_else position replace sender_of split split_first split_once
    strip_prefix to_lowercase to_vec trim try_from try_into unwrap_or windows
";

#[test]
fn the_message_text_crate_uses_only_the_listed_names() -> TestResult {
    let mut found = BTreeSet::new();
    for (file, source) in sources()? {
        if file.starts_with("message-text/") {
            found.append(&mut reached(&code_of(&source)));
        }
    }
    compare("message-text", &found, &listed(MESSAGE_TEXT));
    Ok(())
}

/// Where each way out of plain Rust may appear. An empty list means nowhere.
#[test]
fn only_the_listed_files_leave_plain_rust() -> TestResult {
    let sources = sources()?;
    let frameworks = [
        "calendar/src/eventkit.rs",
        "contacts/src/contacts_kit.rs",
        "reminders/src/eventkit.rs",
    ];
    let unsafe_files = [&frameworks[..], &["service/src/sandbox.rs"]].concat();
    let rules: [(&[&str], &[&str]); 10] = [
        // `start` is the one way to a socket, and it enters the sandbox.
        (
            &["listen"],
            &["service/src/lib.rs", "service/src/socket.rs"],
        ),
        (&["unsafe", "unsafe_code"], &unsafe_files),
        (
            &["objc2", "block2", "objc2_event_kit", "objc2_contacts"],
            &frameworks,
        ),
        (&["rusqlite"], &["messages/src/store.rs"]),
        (&["extern"], &["service/src/sandbox.rs"]),
        (&["Command"], &["service/src/socket.rs"]),
        (&["UnixListener", "UnixStream"], &["service/src/socket.rs"]),
        (&["fs"], &["service/src/socket.rs"]),
        (&["net", "from_listener"], &["service/src/socket.rs"]),
        (
            &[
                "TcpListener",
                "TcpStream",
                "UdpSocket",
                "stderr",
                "print",
                "println",
                "eprint",
                "dbg",
                "File",
                "OpenOptions",
                "include",
                "include_str",
                "include_bytes",
                "asm",
                "global_asm",
                "no_mangle",
                "link",
                "libc",
                "msg_send",
                "dlopen",
            ],
            &[],
        ),
    ];
    for (names, allowed) in rules {
        let found: BTreeSet<String> = sources
            .iter()
            .filter(|(_, source)| words(&code_of(source)).any(|word| names.contains(&word)))
            .map(|(file, _)| file.clone())
            .collect();
        compare(&names.join(", "), &found, &listed(&allowed.join(" ")));
    }
    for (file, source) in &sources {
        let code: String = code_of(source).split_whitespace().collect();
        assert!(
            !code.contains("#[path="),
            "{file} loads code from elsewhere"
        );
        for made in code.split("Server::").skip(1) {
            assert!(
                made.starts_with("from_listener("),
                "{file} listens elsewhere"
            );
        }
    }
    Ok(())
}

/// A log line may hold the reader's name, a place in the code, a path of its
/// own, a status and an error of its own, and nothing that was read or asked.
#[test]
fn the_log_lines_are_the_listed_ones() -> TestResult {
    let mut found = BTreeSet::new();
    for (file, source) in sources()? {
        for part in source.split("eprintln!(").skip(1) {
            let end = part.find(";\n").or(part.find(")\n")).ok_or("no end")?;
            let call = part[..end].split_whitespace().collect::<Vec<_>>().join(" ");
            found.insert(format!(
                "{file} {}",
                call.trim_end_matches([')', ',', '}', ' '])
            ));
        }
    }
    let expected = LOG_LINES.iter().map(|line| (*line).to_owned()).collect();
    compare("log lines", &found, &expected);
    Ok(())
}

const LOG_LINES: &[&str] = &[
    r#"calendar/src/eventkit.rs "calendar: access granted: {}", granted.as_bool("#,
    r#"contacts/src/contacts_kit.rs "contacts: access granted: {}", granted.as_bool("#,
    r#"reminders/src/eventkit.rs "reminders: access granted: {}", granted.as_bool("#,
    r#"service/src/http.rs "{reader}: could not send the reply: {error}""#,
    r#"service/src/http.rs "{reader}: GET {path} {}", reply.status"#,
    r#"service/src/http.rs "{reader}: unknown request {}", reply.status"#,
    r#"service/src/lib.rs "{name}: listening on {}", socket.display("#,
    r#"service/src/lib.rs "{name}: will not start: {reason}""#,
    r#"service/src/panic.rs "{reader}: panicked at {}:{}", location.file(), location.line("#,
    r#"service/src/panic.rs "{reader}: panicked""#,
];

/// Cargo's own account of what each reader is built from.
#[test]
fn each_crate_has_only_the_listed_dependencies() -> TestResult {
    let output = std::process::Command::new(std::env::var("CARGO")?)
        .args([
            "metadata",
            "--no-deps",
            "--offline",
            "--format-version",
            "1",
        ])
        .current_dir(crates())
        .output()?;
    let metadata: serde_json::Value = serde_json::from_slice(&output.stdout)?;
    let mut found = BTreeSet::new();
    for package in metadata["packages"].as_array().ok_or("no packages")? {
        let mut names: Vec<_> = package["dependencies"]
            .as_array()
            .ok_or("no dependencies")?
            .iter()
            .filter(|dependency| dependency["kind"] != "dev")
            .filter_map(|dependency| dependency["name"].as_str())
            .collect();
        names.sort_unstable();
        let name = package["name"].as_str().ok_or("no name")?;
        found.insert(format!("{name}: {}", names.join(" ")));
    }
    let expected = [
        "mac-readers-calendar: block2 mac-readers-service objc2 objc2-event-kit objc2-foundation serde time",
        "mac-readers-contacts: block2 mac-readers-service objc2 objc2-contacts objc2-foundation serde",
        "mac-readers-message-text: ",
        "mac-readers-messages: mac-readers-message-text mac-readers-service rusqlite serde thiserror time",
        "mac-readers-reminders: block2 mac-readers-service objc2 objc2-event-kit objc2-foundation serde time",
        "mac-readers-service: rustix serde serde_json thiserror time tiny_http",
    ];
    compare(
        "dependencies",
        &found,
        &expected.iter().map(|line| (*line).to_owned()).collect(),
    );
    Ok(())
}

/// macOS ends a program that asks for data without the matching sentence in
/// its `Info.plist`, so a reader with one sentence can ask for one thing.
#[test]
fn each_reader_names_at_most_its_one_permission() -> TestResult {
    for (reader, permission) in [
        ("calendar", Some("NSCalendarsFullAccessUsageDescription")),
        ("reminders", Some("NSRemindersFullAccessUsageDescription")),
        ("contacts", Some("NSContactsUsageDescription")),
        ("messages", None),
    ] {
        let plist = fs::read_to_string(crates().join(reader).join("Info.plist"))?;
        let keys: Vec<_> = plist
            .split("<key>")
            .skip(1)
            .filter_map(|rest| rest.split_once("</key>"))
            .map(|(key, _)| key)
            .filter(|key| !key.starts_with("CFBundle"))
            .collect();
        assert_eq!(keys, permission.into_iter().collect::<Vec<_>>(), "{reader}");
        assert!(plist.contains(&format!(
            "<string>dev.maximilianfabian.mac-readers.{reader}</string>"
        )));
    }
    Ok(())
}

/// The scanner itself, so that a call cannot hide behind a string or comment.
#[test]
fn the_scanner_sees_calls_and_skips_strings_and_comments() {
    let source = r##"
use a::{b, c as d};
// x.comment()
/* y.block() */
let s = "z.string() \" still"; let r = r#"w.raw() " still"#; let q = '"';
fn f<'a>(v: &'a str) { v.one() . two(); E::three(); msg_send![v, four]; v
    .five(); a != b; }
"##;
    compare(
        "scanner",
        &reached(&code_of(source)),
        &listed("a b c as d one two three msg_send! five"),
    );
}
