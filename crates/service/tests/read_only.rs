//! Promises that hold because of what the source does not say. Each list is
//! complete: a new call, log line, dependency or permission fails here until
//! someone adds it to the list, where a reviewer sees it.
//!
//! The sandbox (`sandbox.rs`) and the release binaries
//! (`scripts/check-binaries.ts`) check the same promises from the outside. Of the
//! Messages reader only the gate is here. `tests/messages-*.test.ts` test its
//! engine, and the two together.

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
    Access AnyObject Bool Calendar CalendarSource Cancelled Completion Date
    Denied Due Duration Email Fetch Frameworks
    Granted Handle Inside Limited Month
    NameSource OffsetDateTime Phone ProtocolObject RawEvent RawName RawReminder
    RawStatus RcBlock ReadFailed Reminder ReminderSource Retained UNIX_EPOCH
    Unset Window and_then as_bool as_deref as_ptr as_ref as_seconds_f64
    autoreleasepool block2 checked_add checked_seconds_f64 clone collect
    completion copy crate day deliver eprintln! fetch_bounds filter_map
    from_calendar_date from_ref from_slice from_str http into_event is_none
    is_some iter mac_readers_service map map_or_else model new objc2 ok ok_or
    push rc request_store routes runtime sandbox std take time to_string
    try_from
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

#[test]
fn the_files_that_reach_personal_data_make_only_the_listed_calls() -> TestResult {
    let sources = sources()?;
    let mut plain = BTreeSet::new();
    for (file, names) in [
        ("calendar/src/eventkit.rs", CALENDAR),
        ("reminders/src/eventkit.rs", REMINDERS),
        ("contacts/src/contacts_kit.rs", CONTACTS),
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

/// The gate of the Messages reader holds Full Disk Access, so the whole of it is
/// held to one list. Of files it touches the private folder and socket, and
/// `Library/Messages/chat.db` is only a name to it.
const GATE: &str = "
    AlreadyExists AsRawFd CStr CString Child Command CommandExt
    ConnectionRefused DATABASE_IN_HOME Database DirBuilder DirBuilderExt EPERM
    Error ErrorKind ExitCode FAILURE FOLDER_IN_HOME FdFlags FileTypeExt HasAcl
    InUse Io ListenError MetadataExt Needs NoFolder NotAFolder NotASocket
    NotFound OpenToOthers OsStrExt OwnedFd Path PathBuf Permissions
    PermissionsExt Result Stdio UnixListener UnixStream Write WrongOwner
    and_then arg as_bytes as_mut_ptr as_os_str as_ptr as_raw as_raw_fd as_ref at bind
    c_int c_short c_uint c_void canonicalize cast cast_mut clone code collect concat
    connect contains create create_dir_all current_dir current_exe default display
    empty enter env eprintln! fcntl_dupfd_cloexec fcntl_setfd fd ffi file_type
    find format! from_mode from_raw_os_error from_str_radix fs get geteuid
    home_dir id into_iter io is_dir is_socket join kill kind len listen
    log_location_only mac_readers_service map map_err mode net new null
    null_mut ok ok_or ok_or_else option_env! os other output panic parent path
    piped posix_spawn posix_spawn_file_actions_adddup2
    posix_spawn_file_actions_init posix_spawn_file_actions_t
    posix_spawnattr_init posix_spawnattr_setflags posix_spawnattr_t pre_exec
    process ptr remove_file replace rules sandbox self set_permissions socket
    spawn start status std stdin stdout step_by success symlink_metadata take
    then_some to_owned to_string to_string_lossy trim_ascii_end try_from try_into uid unix
    unwrap_or_else wait with_file_name write_all
";

#[test]
fn the_gate_of_the_messages_reader_uses_only_the_listed_names() -> TestResult {
    let mut found = BTreeSet::new();
    for (file, source) in sources()? {
        if file.starts_with("messages/") {
            found.append(&mut reached(&code_of(&source)));
        }
    }
    compare("the gate", &found, &listed(GATE));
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
    let unsafe_files = [
        &frameworks[..],
        &["messages/src/engine.rs", "service/src/sandbox.rs"],
    ]
    .concat();
    let sockets = ["messages/src/socket.rs", "service/src/socket.rs"];
    let rules: [(&[&str], &[&str]); 9] = [
        // `start` is the one way to a socket, and it enters the sandbox. The gate
        // hands its socket to an engine that is in the sandbox.
        (
            &["listen"],
            &[
                "messages/src/main.rs",
                "messages/src/socket.rs",
                "service/src/lib.rs",
                "service/src/socket.rs",
            ],
        ),
        (&["unsafe", "unsafe_code"], &unsafe_files),
        (
            &["objc2", "block2", "objc2_event_kit", "objc2_contacts"],
            &frameworks,
        ),
        (
            &["extern"],
            &["messages/src/engine.rs", "service/src/sandbox.rs"],
        ),
        (&["libc"], &["messages/src/engine.rs"]),
        (
            &["Command"],
            &[
                "messages/src/engine.rs",
                "messages/src/socket.rs",
                "service/src/socket.rs",
            ],
        ),
        (
            &["UnixListener", "UnixStream", "net", "from_listener"],
            &[
                "messages/src/engine.rs",
                "messages/src/socket.rs",
                "service/src/socket.rs",
            ],
        ),
        (&["fs"], &sockets),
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
    r#"messages/src/engine.rs "messages: will not start: {error}""#,
    r#"messages/src/main.rs "messages: listening on {}", path.display("#,
    r#"messages/src/main.rs "messages: the engine ended: {ended}""#,
    r#"messages/src/main.rs "messages: will not start: {reason}""#,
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
        "mac-readers-messages: libc mac-readers-service rustix",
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
