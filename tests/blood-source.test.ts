// Promises about the readers that hold because of what their source in blood/
// does not say. Each list is complete: a new call, log line, dependency or
// permission fails here until someone adds it to the list, where a reviewer sees
// it. The compiler refuses a call to macOS that a package.blood does not name.
//
// scripts/check-binaries.ts checks the finished programs for the same, and
// messages-source.test.ts the engine of the Messages reader.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { READERS } from "../src/readers.ts";

const BLOOD = `${import.meta.dir}/../blood`;
/** Only for the tests, and in no reader. */
const TESTS = "rehearsal";

/** Every file that ends up in a reader, without comments. */
const files = new Map(
  fs
    .readdirSync(BLOOD, { recursive: true, encoding: "utf8" })
    .filter(
      (path) =>
        /\.(?:blood|c)$/.test(path) &&
        !/^(?:\.blood|rehearsal)(?:\/|$)/.test(path),
    )
    .sort()
    .map((path) => [
      path,
      fs
        .readFileSync(`${BLOOD}/${path}`, "utf8")
        // Blood has no comments between /* and */, so code there would run.
        .replace(
          path.endsWith(".c") ? /\/\*[\s\S]*?\*\//g : /^\s*\/\/.*$/gm,
          "",
        ),
    ]),
);
/** The same without what stands between quotes. */
const code = new Map(
  [...files].map(([path, source]) => [
    path,
    source
      .replace(/"""[\s\S]*?"""/g, '""')
      .replace(/"(?:[^"\\\n]|\\.)*"/g, '""'),
  ]),
);

/** The files in which `pattern` finds something. */
const where = (pattern: RegExp) =>
  [...code]
    .filter(([, source]) => pattern.test(source))
    .map(([path]) => path)
    .sort();

const strings = (list = "") =>
  [...list.matchAll(/"([^"]+)"/g)].map(([, name = ""]) => name);

/** Which part of each reader's manifest says what, as text. */
const manifest = (name: string) => {
  const source = files.get(`${name}/package.blood`) ?? "";
  const list = (key: string) =>
    strings(new RegExp(`${key}: \\[([^\\]]*)\\]`).exec(source)?.[1]);
  return {
    caps: /caps: \[([^\]]*)\]/.exec(source)?.[1],
    dependencies: [...source.matchAll(/Dep \{ name: "(\w+)"/g)].map(
      ([, one = ""]) => one,
    ),
    frameworks: list("frameworks"),
    sources: list("c_sources"),
    calls: list("symbols").sort(),
    keys: [...source.matchAll(/(\w+): /g)].map(([, key = ""]) => key),
  };
};

test("the readers are made of these files", () => {
  expect([...files.keys()]).toEqual(
    [
      "apple/answer.blood",
      "apple/foundation.blood",
      "apple/package.blood",
      "calendar/eventkit.blood",
      "calendar/info.c",
      "calendar/main.blood",
      "calendar/model.blood",
      "calendar/package.blood",
      "calendar/routes.blood",
      "contacts/contacts_kit.blood",
      "contacts/info.c",
      "contacts/main.blood",
      "contacts/model.blood",
      "contacts/package.blood",
      "contacts/routes.blood",
      "messages/engine.blood",
      "messages/engine_code.blood",
      "messages/info.c",
      "messages/main.blood",
      "messages/package.blood",
      "reminders/eventkit.blood",
      "reminders/info.c",
      "reminders/main.blood",
      "reminders/model.blood",
      "reminders/package.blood",
      "reminders/routes.blood",
      "service/access.blood",
      "service/instant.blood",
      "service/log.blood",
      "service/package.blood",
      "service/query.blood",
      "service/reply.blood",
      "service/request.blood",
      "service/sandbox.blood",
      "service/serve.blood",
      "service/socket.blood",
      "service/start.blood",
      "service/text.blood",
      "workspace.blood",
    ].sort(),
  );
});

// Nothing here saves, removes or commits. The setters change a date, a calendar
// or a request that the reader made itself.
const APPLE = `
  NSDate NSMutableArray NSString NSTimeZone
  dataUsingEncoding:allowLossyConversion: dateWithTimeIntervalSince1970:
  getBytes:length: length name new resetSystemTimeZone secondsFromGMTForDate:
  stringWithUTF8String: systemTimeZone timeIntervalSince1970
  dispatch_release dispatch_retain dispatch_semaphore_create
  dispatch_semaphore_signal dispatch_semaphore_wait dispatch_time
  objc_release objc_retain
`;
const CALENDAR = `
  EKEventStore authorizationStatusForEntityType: availability calendar
  calendarIdentifier calendarItemIdentifier calendarsForEntityType: count
  endDate eventIdentifier eventsMatchingPredicate: isAllDay location new
  objectAtIndex: predicateForEventsWithStartDate:endDate:calendars:
  requestFullAccessToEventsWithCompletion: source startDate status timeZone
  title _Block_copy
`;
const REMINDERS = `
  EKEventStore NSCalendar addObject: authorizationStatusForEntityType: calendar
  calendarItemIdentifier calendarWithIdentifier: cancelFetchRequest: copy count
  dateFromComponents: day dueDateComponents
  fetchRemindersMatchingPredicate:completion: hour isCompleted month new notes
  objectAtIndex:
  predicateForIncompleteRemindersWithDueDateStarting:ending:calendars: priority
  requestFullAccessToRemindersWithCompletion: setTimeZone: timeZone title year
  _Block_copy objc_release objc_retain
`;
const CONTACTS = `
  CNContact CNContactFetchRequest CNContactStore CNPhoneNumber addObject: alloc
  authorizationStatusForEntityType: count
  enumerateContactsWithFetchRequest:error:usingBlock: familyName givenName
  initWithKeysToFetch: new objectAtIndex: organizationName
  phoneNumberWithStringValue: predicateForContactsMatchingEmailAddress:
  predicateForContactsMatchingPhoneNumber:
  requestAccessForEntityType:completionHandler: setPredicate: _Block_copy
`;
/** Of files, they touch the private folder and socket. */
const SERVICE = `
  __error accept acl_free acl_get_link_np bind chmod clock_gettime_nsec_np close
  connect fcntl getenv geteuid listen lstat memcpy mkdir poll read realpath
  sandbox_free_error sandbox_init setsockopt socket strerror strlcpy unlink write
`;
/** The gate holds Full Disk Access. The one file it opens is /dev/null. */
const MESSAGES = `
  _NSGetExecutablePath _exit amfi_launch_constraint_set_spawnattr chdir close
  csops dup2 fcntl fork kill open pipe posix_spawn
  posix_spawn_file_actions_adddup2 posix_spawn_file_actions_init
  posix_spawnattr_init posix_spawnattr_setflags read waitpid write
`;
const listed = (names: string) => names.trim().split(/\s+/).sort();

test("each part makes only the listed calls to macOS and Apple", () => {
  for (const [name, calls, dependencies, frameworks] of [
    ["apple", APPLE, ["objc"], ["Foundation"]],
    ["service", SERVICE, [], []],
    ["calendar", CALENDAR, ["apple", "objc", "service"], ["EventKit"]],
    ["reminders", REMINDERS, ["apple", "objc", "service"], ["EventKit"]],
    ["contacts", CONTACTS, ["apple", "objc", "service"], ["Contacts"]],
    ["messages", MESSAGES, ["service"], []],
  ] as const) {
    const found = manifest(name);
    expect(found.calls, name).toEqual(listed(calls));
    // No way into files, the network, the clock or another program from Blood's
    // own library.
    expect(found.caps, name).toBe("");
    expect(found.dependencies, name).toEqual([...dependencies]);
    expect(found.frameworks, name).toEqual([...frameworks]);
    expect(found.sources, name).toEqual(
      name === "apple" || name === "service" ? [] : ["info.c"],
    );
    for (const key of found.keys) {
      expect(
        [
          "name",
          "entry",
          "caps",
          "deps",
          "source",
          "allow_ffi",
          "ffi",
          "symbols",
          "macos",
          "c_sources",
          "frameworks",
        ],
        name,
      ).toContain(key);
    }
  }
  const workspace = files.get("workspace.blood") ?? "";
  expect(strings(workspace).sort()).toEqual(
    ["apple", "service", ...READERS, TESTS].sort(),
  );
});

// The compiler gives these only to a package that may use C, and each of ours may.
test("no file leaves the checks of the compiler", () => {
  expect(
    where(
      /\bstd\.(?:Unsafe|sys|perf|hot)\b|\bLibc\b|@(?:intrinsic|export|c_fn|c_symbol|overflow|interior_mut)\b|from_raw|unchecked/,
    ),
  ).toEqual([]);
  expect(
    [...files.values()].filter((source) => source.includes('"@indirect"')),
  ).toEqual([]);
  expect(where(/\basm\b|dlopen|dlsym/)).toEqual([]);
});

// The lists below find a call only as this code writes it, and Blood also takes
// `log (`, a dot on the next line, `="write"` and a comment behind any part.
test("no line writes a listed call in another way", () => {
  expect(
    where(/\b(?:log|listen|enter|open|read|socket|send|write)\s+\(/),
  ).toEqual([]);
  expect(
    where(/(?:\s\.|\.\s)\s*(?:log|listen|open|read|socket|send|write)\b/),
  ).toEqual([]);
  expect(where(/=(?! ")\s*"/)).toEqual([]);
  expect(where(/\/\//)).toEqual([]);
  expect(where(/\bInside(?! \{ )\s*\{/)).toEqual([]);
});

// Only the files of Apple's frameworks reach the data, `start` is the one way to
// a socket and enters the sandbox, and the gate hands its socket to an engine
// that is in the sandbox.
test("only the listed files name calls, listen or enter the sandbox", () => {
  expect(where(/\bextern\b/)).toEqual([
    "apple/answer.blood",
    "apple/foundation.blood",
    "calendar/eventkit.blood",
    "contacts/contacts_kit.blood",
    "messages/engine.blood",
    "reminders/eventkit.blood",
    "service/log.blood",
    "service/sandbox.blood",
    "service/serve.blood",
    "service/socket.blood",
  ]);
  expect(where(/(?<!Sockets\.|fn )\blisten\(/)).toEqual([
    "messages/main.blood",
    "service/start.blood",
  ]);
  expect(where(/(?<!fn )\benter\(/)).toEqual([
    "messages/engine.blood",
    "messages/main.blood",
    "service/start.blood",
  ]);
  expect(where(/\bInside \{ (?!priv)/)).toEqual(["service/start.blood"]);
  expect(where(/\bpub struct Inside \{ priv listener: i32 \}/)).toEqual([
    "service/start.blood",
  ]);
  // What needs the sandbox asks for the proof.
  for (const [file, call] of [
    ["calendar/eventkit.blood", "request_access"],
    ["reminders/eventkit.blood", "request_access"],
    ["contacts/contacts_kit.blood", "request_access"],
    ["service/serve.blood", "serve"],
  ] as const) {
    expect(code.get(file), file).toMatch(
      new RegExp(`fn ${call}\\(inside: (?:service\\.)?Inside`),
    );
  }
});

// The gate could open any of the user's files, so it opens nothing by a name that
// it was given, and no reader opens a network port.
test("the calls that could open more name what they open", () => {
  const calls = [...files].flatMap(([path, source]) =>
    [
      ...source.matchAll(
        /(?:= "(?:open|read|socket)"|\b(?:Launch|Clients|Sockets)\.(?:open|read|socket)\(.*?\))/gs,
      ),
    ].map(([call]) => `${path} ${call}`),
  );
  expect(calls.sort()).toEqual(
    [
      'messages/engine.blood = "open"',
      'messages/engine.blood = "read"',
      'messages/engine.blood Launch.open(c"/dev/null", 1, 0)',
      "messages/engine.blood Launch.read(failed, mut error, 1)",
      'service/serve.blood = "read"',
      "service/serve.blood Clients.read(client.fd, mut part, 16384)",
      'service/socket.blood = "socket"',
      "service/socket.blood Sockets.socket(1, 1, 0)",
    ].sort(),
  );
});

// What was read leaves a reader in a reply and in no other way.
test("only the listed calls write", () => {
  const calls = [...files].flatMap(([path, source]) =>
    [...source.matchAll(/= "write"|\b\w+\.(?:send|write)\b(?:\(.*?\))?/gm)].map(
      ([call]) => `${path} ${call}`,
    ),
  );
  expect(calls.sort()).toEqual(
    [
      'messages/engine.blood = "write"',
      "messages/engine.blood Launch.write(failure, [error.to_u8()",
      "messages/main.blood Launch.write(engine.input, database, database.len()",
      'service/log.blood = "write"',
      "service/log.blood LogFile.write(2, whole, whole.len()",
      'service/serve.blood = "write"',
      "service/serve.blood Clients.send(client.fd, rest, rest.len()",
    ].sort(),
  );
});

// A line may hold the reader's name, a path of its own, a status and an error of
// its own, and nothing that was read or asked.
test("the log lines are the listed ones", () => {
  const lines = [...files].flatMap(([path, source]) =>
    [
      ...source.matchAll(/(?<!fn )\blog\(((?:"(?:[^"\\\n]|\\.)*"|[^"()])*)/g),
    ].map(([, line = ""]) => `${path} ${line}`),
  );
  expect(lines.sort()).toEqual(
    [
      'calendar/eventkit.blood "calendar", "access granted: $granted"',
      'calendar/main.blood READER, "will not start: $reason"',
      'contacts/contacts_kit.blood "contacts", "access granted: $granted"',
      'contacts/main.blood READER, "will not start: $reason"',
      'messages/engine.blood "messages", "will not start: $reason"',
      'messages/main.blood "messages", "listening on $path"',
      'messages/main.blood "messages", "the engine ended: ${run()?}"',
      'messages/main.blood "messages", "will not start: $reason"',
      'reminders/eventkit.blood "reminders", "access granted: $granted"',
      'reminders/main.blood READER, "will not start: $reason"',
      'service/serve.blood reader, "GET $path ${reply.status}"',
      'service/serve.blood reader, "could not send the reply: ${error_text(code)}"',
      'service/serve.blood reader, "unknown request ${reply.status}"',
      'service/serve.blood reader, "unknown request 400"',
      'service/start.blood name, "listening on $path"',
    ].sort(),
  );
  expect(where(/LogFile\.write/)).toEqual(["service/log.blood"]);
  expect(where(/\bdbg\b|eprintln|println|panic/)).toEqual([]);
});

// macOS ends a program that asks for data without the matching sentence in its
// Info.plist, so a reader with one sentence can ask for one thing.
test("each reader names at most its one permission", () => {
  for (const [reader, permission, entitlement] of [
    [
      "calendar",
      ["NSCalendarsFullAccessUsageDescription"],
      ["com.apple.security.personal-information.calendars"],
    ],
    ["reminders", ["NSRemindersFullAccessUsageDescription"], []],
    [
      "contacts",
      ["NSContactsUsageDescription"],
      ["com.apple.security.personal-information.addressbook"],
    ],
    ["messages", [], []],
  ] as const) {
    const keys = (file: string) => {
      const path = `${BLOOD}/${reader}/${file}.plist`;
      return fs.existsSync(path)
        ? [...fs.readFileSync(path, "utf8").matchAll(/<key>(.*?)<\/key>/g)]
            .map(([, key = ""]) => key)
            .filter((key) => !key.startsWith("CFBundle"))
        : [];
    };
    expect(keys("Info"), reader).toEqual([...permission]);
    expect(keys("Entitlements"), reader).toEqual([...entitlement]);
    expect(fs.readFileSync(`${BLOOD}/${reader}/Info.plist`, "utf8")).toContain(
      `<string>dev.maximilianfabian.mac-readers.${reader}</string>`,
    );
    expect(files.get(`${reader}/info.c`)?.trim(), reader).toBe(
      '__attribute__((used, section("__TEXT,__info_plist"))) static const char info[] = {\n#embed "Info.plist"\n};',
    );
  }
});
