// Looks inside the built readers for what they can ask macOS to do. Each list
// is complete, so one more framework, call or permission fails here. Run
// `bun run check build` first. Anyone can do the same by hand with `otool -L`
// and `strings` on an installed reader.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { BUILT } from "../src/install.ts";
import { labelOf, READERS } from "../src/readers.ts";
import type { Reader } from "../src/readers.ts";

/** Reading lists, texts and dates, which changes nothing. */
const PLAIN = [
  "countByEnumeratingWithState:objects:count:",
  "lengthOfBytesUsingEncoding:",
];

const EXPECTED: Readonly<
  Record<
    Reader,
    {
      readonly frameworks: ReadonlyArray<string>;
      readonly permission: ReadonlyArray<string>;
      /** What the signature asks of macOS. */
      readonly entitlements: ReadonlyArray<string>;
      /** Every Objective-C method that takes an argument. A method without one
       * cannot name anything to save or remove. */
      readonly calls: ReadonlyArray<string>;
    }
  >
> = {
  calendar: {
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
  reminders: {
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
  contacts: {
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
  // It opens a file and calls no Apple framework at all.
  messages: { frameworks: [], permission: [], entitlements: [], calls: [] },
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
  for (const reader of READERS) {
    const binary = `${BUILT}/mac-readers-${reader}`;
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
          `${reader}: ${what}: not on the list: ${more.join(", ") || "none"}; missing: ${less.join(", ") || "none"}`,
        );
      }
    };
    const { frameworks, permission, entitlements, calls } = EXPECTED[reader];
    // Without `-a` it leaves out the machine code, where bytes can look like text.
    const strings = yield* print("/usr/bin/strings", binary);
    compare(
      "frameworks",
      found(
        yield* print("/usr/bin/otool", "-L", binary),
        /\/(\w+)\.framework\//g,
      ),
      frameworks,
    );
    compare(
      "permissions",
      found(strings, /<key>(\w+UsageDescription)<\/key>/g),
      permission,
    );
    if (frameworks.length > 0) {
      compare("calls", found(strings, /^([a-zA-Z]\w*:(?:\w+:)*)$/gm), calls);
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
      labelOf(reader),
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
