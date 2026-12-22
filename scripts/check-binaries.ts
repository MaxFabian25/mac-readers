// Looks inside the built readers for what they can ask macOS to do. Each list
// is complete, so one more library, call or permission fails here. Run
// `bun run check build` first. Anyone can do the same by hand with `otool -L`
// and `strings` on an installed reader. What the engine of the Messages reader
// can do does not show from the outside, so tests/messages-reader.test.ts runs it.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { BUILT } from "../src/install.ts";
import { ENGINE, labelOf } from "../src/readers.ts";

/** Reading lists, texts and dates, which changes nothing. */
const PLAIN = [
  "countByEnumeratingWithState:objects:count:",
  "lengthOfBytesUsingEncoding:",
];

interface Expected {
  readonly identifier: string;
  readonly frameworks: ReadonlyArray<string>;
  readonly permission: ReadonlyArray<string>;
  /** What the signature asks of macOS. */
  readonly entitlements: ReadonlyArray<string>;
  /** Every Objective-C method that takes an argument. A method without one
   * cannot name anything to save or remove. */
  readonly calls: ReadonlyArray<string>;
  /** Every other library, for a program that uses no framework. */
  readonly libraries?: ReadonlyArray<string>;
}

const EXPECTED: Readonly<Record<string, Expected>> = {
  "mac-readers-calendar": {
    identifier: labelOf("calendar"),
    frameworks: ["EventKit", "Foundation"],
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
    permission: ["NSRemindersFullAccessUsageDescription"],
    entitlements: [],
    calls: [
      ...PLAIN,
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
    ],
  },
  "mac-readers-contacts": {
    identifier: labelOf("contacts"),
    frameworks: ["Contacts", "Foundation"],
    permission: ["NSContactsUsageDescription"],
    entitlements: ["com.apple.security.personal-information.addressbook"],
    calls: [
      "authorizationStatusForEntityType:",
      "enumerateContactsWithFetchRequest:error:usingBlock:",
      "initWithBytes:length:encoding:",
      "initWithKeysToFetch:",
      "initWithObjects:count:",
      "lengthOfBytesUsingEncoding:",
      "phoneNumberWithStringValue:",
      "predicateForContactsMatchingEmailAddress:",
      "predicateForContactsMatchingPhoneNumber:",
      "requestAccessForEntityType:completionHandler:",
      // On a request that the reader made itself.
      "setPredicate:",
    ],
  },
  // It starts the next one and reads nothing.
  "mac-readers-messages": {
    identifier: labelOf("messages"),
    frameworks: [],
    permission: [],
    entitlements: [],
    // How it starts the engine: in a sandbox, as the program with the right hash
    // by macOS's rule, and by its own look at what runs.
    calls: [
      "amfi_launch_constraint_set_spawnattr",
      "csops",
      "sandbox_free_error",
      "sandbox_init",
    ],
    // Rust's own library names the second one and uses nothing of it here.
    libraries: ["libSystem.B", "libiconv.2"],
  },
  // It opens a file and calls no Apple framework at all. These libraries are what
  // Bun itself needs. It opens one more when it reads, which is SQLite.
  [ENGINE]: {
    identifier: `${labelOf("messages")}.engine`,
    frameworks: [],
    permission: [],
    entitlements: [],
    calls: [],
    libraries: ["libSystem.B", "libc++.1", "libicucore.A", "libresolv.9"],
  },
};

class BinaryCheckFailed extends Schema.TaggedError<
  BinaryCheckFailed,
  { readonly brand: unique symbol }
>()("BinaryCheckFailed", { message: Schema.String }) {}

const found = (text: string, pattern: RegExp) =>
  [...new Set([...text.matchAll(pattern)].map(([, name = ""]) => name))].sort();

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
    const { frameworks, permission, entitlements, calls, libraries } = expected;
    // Without `-a` it leaves out the machine code, where bytes can look like text.
    // It cannot read a program from Bun, and that has no machine code to confuse.
    const strings =
      name === ENGINE
        ? new TextDecoder("latin1").decode(yield* fs.readFile(binary))
        : yield* print("/usr/bin/strings", binary);
    const linked = yield* print("/usr/bin/otool", "-L", binary);
    compare("frameworks", found(linked, /\/(\w+)\.framework\//g), frameworks);
    if (libraries !== undefined) {
      compare("libraries", found(linked, /\/([^/]+)\.dylib /g), libraries);
    }
    compare(
      "permissions",
      found(strings, /<key>(\w+UsageDescription)<\/key>/g),
      permission,
    );
    if (frameworks.length > 0) {
      compare("calls", found(strings, /^([a-zA-Z]\w*:(?:\w+:)*)$/gm), calls);
    } else if (name !== ENGINE) {
      const imports = yield* print("/usr/bin/nm", "-u", binary);
      compare(
        "calls",
        found(imports, /^_((?:amfi_|csops|sandbox_)\w*)/gm),
        calls,
      );
    }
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
    "Each reader links only its own framework, names only its own permission and makes only the listed calls.",
  );
});

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)));
