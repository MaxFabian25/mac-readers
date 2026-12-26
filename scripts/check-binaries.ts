// Looks inside the built readers and server for what they can ask macOS to do.
// Each list is complete, so one more library, call or permission fails here. Run
// `bun run check build` first. Anyone can do the same by hand with `otool -L`
// and `strings` on an installed program.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { BUILT } from "../src/install.ts";
import { labelOf } from "../src/readers.ts";

/** Texts and lists, which hold only what the reader has already. The first one is
 * no call but what Blood prints before the places where a program stopped. */
const PLAIN = [
  "backtrace:",
  "dataUsingEncoding:allowLossyConversion:",
  "getBytes:length:",
  "objectAtIndex:",
];

const list = (names: string) => names.trim().split(/\s+/);

/** What Blood's own part of every program uses: memory, threads, and a line about
 * a mistake. */
const RUNTIME = list(`
  _Block_release _NSConcreteStackBlock _NSGetEnviron _Unwind_Resume
  __objc_personality_v0 __ulock_wait __ulock_wake _exit _tlv_bootstrap atexit
  bzero calloc dlerror dlsym dprintf fflush free getpagesize getpid getppid
  issetugid madvise malloc memchr memcmp memmove memset mmap mprotect munmap
  objc_autoreleasePoolPop objc_autoreleasePoolPush objc_begin_catch
  objc_end_catch objc_msgSend posix_memalign pthread_atfork
  pthread_is_threaded_np pthread_key_create pthread_self pthread_setspecific
  raise realloc sched_yield sigaction sigaltstack sigprocmask strlen sysctl
`);

/** The settings that Blood's own part obeys, whoever starts the program. They
 * change how it checks its memory, how many threads it may have, and what it
 * counts or prints about itself. None loads code or opens a file. */
const SETTINGS = list(`
  BLOOD_BACKTRACE BLOOD_PROFILE_ALLOC_SITES BLOOD_PROFILE_HEAP_LIVE
  BLOOD_PROFILE_STATS_FD BLOOD_PROFILE_STATS_PPID BLOOD_RT_GUARD
  BLOOD_RT_GUARD_QUARANTINE BLOOD_RT_GUARD_UNDERFLOW BLOOD_RT_LOCKDEP
  BLOOD_RT_NOCACHE BLOOD_RT_SCRUB BLOOD_THREADS
`);

/** The private socket, the sandbox and the log, which every reader has. */
const SHARED = `
  __error acl_free acl_get_link_np bind chmod close connect fcntl getenv geteuid
  listen lstat memcpy mkdir read realpath sandbox_free_error sandbox_init socket
  strerror strlcpy unlink write
`;
/** Answering on the socket, and letting go of what Apple's frameworks gave. */
const SERVING = `
  _Block_copy accept clock_gettime_nsec_np objc_release poll setsockopt
`;

/** Blood's own threads, with which the server answers several requests at once. */
const WORKERS = `
  clock_gettime clock_gettime_nsec_np getrlimit kevent64 mach_port_deallocate
  mach_thread_self nanosleep pthread_attr_destroy pthread_attr_init
  pthread_attr_set_qos_class_np pthread_attr_setguardsize
  pthread_attr_setstacksize pthread_create pthread_detach pthread_join sysconf
  sysctlbyname task_self_trap thread_info
`;

interface Expected {
  readonly identifier: string;
  readonly frameworks: ReadonlyArray<string>;
  readonly permission: ReadonlyArray<string>;
  /** What the signature asks of macOS. */
  readonly entitlements: ReadonlyArray<string>;
  /** Every Objective-C method that takes an argument. A method without one
   * cannot name anything to save or remove. */
  readonly calls: ReadonlyArray<string>;
  /** Every function and class of macOS, without those in RUNTIME. */
  readonly imports: ReadonlyArray<string>;
  /** Every other library. */
  readonly libraries: ReadonlyArray<string>;
}

const EXPECTED: Readonly<Record<string, Expected>> = {
  "mac-readers-calendar": {
    identifier: labelOf("calendar"),
    frameworks: ["CoreFoundation", "EventKit", "Foundation"],
    libraries: ["libSystem.B", "libobjc.A"],
    imports: list(`${SHARED} ${SERVING}
      OBJC_CLASS_$_EKEventStore OBJC_CLASS_$_NSDate OBJC_CLASS_$_NSTimeZone
    `),
    permission: ["NSCalendarsFullAccessUsageDescription"],
    entitlements: ["com.apple.security.personal-information.calendars"],
    calls: [
      ...PLAIN,
      "authorizationStatusForEntityType:",
      "calendarsForEntityType:",
      "dateWithTimeIntervalSince1970:",
      "eventsMatchingPredicate:",
      "predicateForEventsWithStartDate:endDate:calendars:",
      "requestFullAccessToEventsWithCompletion:",
      "secondsFromGMTForDate:",
    ],
  },
  "mac-readers-reminders": {
    identifier: labelOf("reminders"),
    frameworks: ["CoreFoundation", "EventKit", "Foundation"],
    libraries: ["libSystem.B", "libobjc.A"],
    imports: list(`${SHARED} ${SERVING}
      OBJC_CLASS_$_EKEventStore OBJC_CLASS_$_NSCalendar OBJC_CLASS_$_NSDate
      OBJC_CLASS_$_NSMutableArray OBJC_CLASS_$_NSString OBJC_CLASS_$_NSTimeZone
      dispatch_release dispatch_retain dispatch_semaphore_create
      dispatch_semaphore_signal dispatch_semaphore_wait dispatch_time objc_retain
    `),
    permission: ["NSRemindersFullAccessUsageDescription"],
    entitlements: [],
    calls: [
      ...PLAIN,
      // To a list of the reader's own.
      "addObject:",
      "authorizationStatusForEntityType:",
      "calendarWithIdentifier:",
      "cancelFetchRequest:",
      "dateFromComponents:",
      "dateWithTimeIntervalSince1970:",
      "fetchRemindersMatchingPredicate:completion:",
      "predicateForIncompleteRemindersWithDueDateStarting:ending:calendars:",
      "requestFullAccessToRemindersWithCompletion:",
      // On a copy of a date and a calendar that the reader made itself.
      "setTimeZone:",
      "stringWithUTF8String:",
    ],
  },
  "mac-readers-contacts": {
    identifier: labelOf("contacts"),
    frameworks: ["Contacts", "CoreFoundation", "Foundation"],
    libraries: ["libSystem.B", "libobjc.A"],
    imports: list(`${SHARED} ${SERVING}
      OBJC_CLASS_$_CNContact OBJC_CLASS_$_CNContactFetchRequest
      OBJC_CLASS_$_CNContactStore OBJC_CLASS_$_CNPhoneNumber
      OBJC_CLASS_$_NSMutableArray OBJC_CLASS_$_NSString
    `),
    permission: ["NSContactsUsageDescription"],
    entitlements: ["com.apple.security.personal-information.addressbook"],
    calls: [
      ...PLAIN,
      // To a list of the reader's own.
      "addObject:",
      "authorizationStatusForEntityType:",
      "enumerateContactsWithFetchRequest:error:usingBlock:",
      "initWithKeysToFetch:",
      "phoneNumberWithStringValue:",
      "predicateForContactsMatchingEmailAddress:",
      "predicateForContactsMatchingPhoneNumber:",
      "requestAccessForEntityType:completionHandler:",
      // On a request that the reader made itself.
      "setPredicate:",
      "stringWithUTF8String:",
    ],
  },
  "mac-readers-messages": {
    identifier: labelOf("messages"),
    frameworks: [],
    permission: [],
    entitlements: [],
    // No call but the start of the address that SQLite gets.
    calls: ["backtrace:", "file:"],
    // It opens its file through SQLite alone. `access` says whether that exists,
    // and `setenv` changes its own settings.
    imports: list(`${SHARED}
      accept access clock_gettime_nsec_np poll setenv setsockopt
      sqlite3_bind_int64 sqlite3_busy_timeout sqlite3_close sqlite3_column_blob
      sqlite3_column_bytes sqlite3_column_int64 sqlite3_column_type
      sqlite3_errmsg sqlite3_errstr sqlite3_extended_errcode sqlite3_finalize
      sqlite3_open_v2 sqlite3_prepare_v2 sqlite3_set_authorizer sqlite3_step
    `),
    libraries: ["libSystem.B", "libsqlite3"],
  },
  // The server, which an agent starts. It can open a socket to a reader and
  // start the program beside it, and has no call that opens a file.
  "mac-readers": {
    identifier: "dev.maximilianfabian.mac-readers",
    frameworks: [],
    permission: [],
    entitlements: [],
    calls: ["backtrace:"],
    imports: list(`${WORKERS}
      _NSGetArgc _NSGetArgv _NSGetExecutablePath __error access close connect
      execv fcntl getenv localtime_r memcpy read realpath setsockopt socket
      strlcpy write
    `),
    libraries: ["libSystem.B"],
  },
};

class BinaryCheckFailed extends Schema.TaggedError<
  BinaryCheckFailed,
  { readonly brand: unique symbol }
>()("BinaryCheckFailed", { message: Schema.String }) {}

const found = (text: string, pattern: RegExp) =>
  [...new Set([...text.matchAll(pattern)].map(([, name = ""]) => name))].sort();

/** What the machine code compares, one letter after the other. The compiler puts
 * some names there, where `strings` does not see them. */
const spelled = (code: string) =>
  [...code.matchAll(/\sc?cmp\s+[wx]\d+, #(\w+)/g)]
    .map(([, letter]) => String.fromCharCode(Number(letter)))
    .join("");

const program = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const print = (program: string, ...args: ReadonlyArray<string>) =>
    spawner.string(ChildProcess.make(program, args), { includeStderr: true });
  const wrong: Array<string> = [];
  for (const [name, expected] of Object.entries(EXPECTED)) {
    const binary = `${BUILT}/${name}`;
    if (!(yield* fs.exists(binary))) {
      return yield* new BinaryCheckFailed({ message: `${binary} is missing` });
    }
    const compare = (
      what: string,
      is: ReadonlyArray<string>,
      should: ReadonlyArray<string>,
    ) => {
      const more = is.filter((name) => !should.includes(name));
      const less = should.filter((name) => !is.includes(name));
      if (more.length > 0 || less.length > 0) {
        wrong.push(
          `${name}: ${what}: not on the list: ${more.join(", ") || "none"}; missing: ${less.join(", ") || "none"}`,
        );
      }
    };
    const { frameworks, permission, entitlements, calls, imports, libraries } =
      expected;
    // Without `-a` it leaves out the machine code, where bytes can look like text.
    const strings = yield* print("/usr/bin/strings", binary);
    const linked = yield* print("/usr/bin/otool", "-L", binary);
    compare("frameworks", found(linked, /\/(\w+)\.framework\//g), frameworks);
    compare("libraries", found(linked, /\/([^/]+)\.dylib /g), libraries);
    compare(
      "permissions",
      found(strings, /<key>(\w+UsageDescription)<\/key>/g),
      permission,
    );
    compare("calls", found(strings, /^([a-zA-Z]\w*:(?:\w+:)*)$/gm), calls);
    const code = spelled(yield* print("/usr/bin/otool", "-tv", binary));
    const settings = `${strings}\n${code.replaceAll("BLOOD_", "\nBLOOD_")}`;
    compare("settings", found(settings, /^(BLOOD_\w+)/gm), SETTINGS);
    compare(
      "imports",
      found(yield* print("/usr/bin/nm", "-u", binary), /^_(\S+)$/gm).filter(
        (one) => !RUNTIME.includes(one),
      ),
      imports,
    );
    const signature = yield* print(
      "/usr/bin/codesign",
      "-d",
      "--verbose=2",
      "--entitlements",
      "-",
      "--xml",
      binary,
    );
    compare("identifier", found(signature, /^Identifier=(.*)$/gm), [
      expected.identifier,
    ]);
    // It keeps other programs' libraries and debuggers out of the reader.
    compare("signing options", found(signature, /\((.*\bruntime\b.*)\)/g), [
      "adhoc,runtime",
    ]);
    compare(
      "entitlements",
      found(signature, /<key>(.*?)<\/key>/g),
      entitlements,
    );
  }
  if (wrong.length > 0) {
    return yield* new BinaryCheckFailed({ message: wrong.join("\n") });
  }
  yield* Console.log(
    "Each reader links only its own framework and names only its own permission, the server has neither, and each makes only the listed calls.",
  );
});

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)));
