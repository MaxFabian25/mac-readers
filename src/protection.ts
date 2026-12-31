// Tries the finished Messages reader before it gets Full Disk Access: that no
// other program can put code into it, that it can reach one file and nothing
// else, and that it keeps a text out of its log. The installer and the tests ask
// the same. It starts the reader only in a temporary home with a made-up database.
import { Database } from "bun:sqlite";
import { dlopen, ptr } from "bun:ffi";
import {
  Context,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Match,
  Schedule,
  Schema,
  Stream,
} from "effect";
import type { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ask, health } from "./client.ts";
import { Home, pathsIn } from "./readers.ts";

export class Unprotected extends Schema.TaggedError<
  Unprotected,
  { readonly brand: unique symbol }
>()("Unprotected", { message: Schema.String }) {}

const unprotected = (message: string) => new Unprotected({ message });

/** The tables and columns that the Messages reader names, as Apple makes them. */
export const SCHEMA = `
CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT);
CREATE TABLE chat (
  ROWID INTEGER PRIMARY KEY AUTOINCREMENT, chat_identifier TEXT, display_name TEXT,
  is_filtered INTEGER DEFAULT 0, is_blackholed INTEGER DEFAULT 0
);
CREATE TABLE message (
  ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT, text TEXT, attributedBody BLOB,
  handle_id INTEGER DEFAULT 0, service TEXT, date INTEGER DEFAULT 0,
  is_from_me INTEGER DEFAULT 0, is_read INTEGER DEFAULT 0,
  item_type INTEGER DEFAULT 0, associated_message_type INTEGER DEFAULT 0
);
CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER DEFAULT 0);
CREATE TABLE chat_recoverable_message_join (chat_id INTEGER, message_id INTEGER, delete_date INTEGER);
CREATE TABLE attachment (
  ROWID INTEGER PRIMARY KEY AUTOINCREMENT, filename TEXT, uti TEXT, mime_type TEXT, transfer_name TEXT
);
CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
`;

const TEXT = "A made-up dinner at seven";
const DATABASE = "Library/Messages/chat.db";

const A_PATH = 1;
const A_SERVICE = 2;
/** No line in the Mac's system log about a question. */
const QUIETLY = 0x4000_0000;

/** What to ask macOS: an operation, and what it would reach. A file must exist,
 * because macOS calls every operation on a missing one refused. */
type Question = readonly [operation: string, kind?: number, name?: string];

const about = (
  operation: string,
  kind: number,
  names: ReadonlyArray<string>,
): ReadonlyArray<Question> => names.map((name) => [operation, kind, name]);

/** What the reader needs. `database_rules` in blood/service/sandbox.blood opens it. */
const open = (home: string): ReadonlyArray<Question> => {
  const database = `${home}/${DATABASE}`;
  return [
    ...about("file-read-data", A_PATH, [
      database,
      `${database}-wal`,
      `${database}-shm`,
    ]),
    ...about("file-write-data", A_PATH, [`${database}-shm`]),
    ...about("file-read-metadata", A_PATH, [
      `${database}-journal`,
      `${home}/Library/Messages`,
      `${home}/Library`,
      home,
      "/",
    ]),
  ];
};

/** Ways to reach anything else. A program without a sandbox may do all of it. */
export const closed = (home: string): ReadonlyArray<Question> => {
  const database = `${home}/${DATABASE}`;
  const elsewhere = [
    `${home}/Library/Mail`,
    `${home}/Library/Messages/Attachments`,
    `${home}/Library/Messages/Attachments/photo.jpg`,
    "/Users",
    "/Volumes",
    "/private/etc/hosts",
  ];
  return [
    ["process-fork"],
    ["network-outbound"],
    ["network-inbound"],
    ["network-bind"],
    ["appleevent-send"],
    ["job-creation"],
    ["lsopen"],
    ["signal"],
    ["user-preference-read"],
    ["user-preference-write"],
    ...about("process-exec*", A_PATH, ["/bin/sh", "/usr/bin/curl"]),
    ...about("file-read-metadata", A_PATH, elsewhere),
    ...about("file-read-data", A_PATH, [
      ...elsewhere,
      `${home}/Library/Messages`,
      `${home}/Library`,
      home,
      "/",
      "/private/tmp",
    ]),
    ...about("file-write-data", A_PATH, [
      database,
      `${database}-wal`,
      `${database}-journal`,
      `${home}/Library/Mail`,
    ]),
    ...about("file-write-create", A_PATH, [
      `${database}-journal`,
      `${home}/Library/Mail`,
      `${home}/Library/Messages`,
      home,
      "/private/tmp",
    ]),
    ...about("file-write-unlink", A_PATH, [
      database,
      `${database}-wal`,
      `${database}-shm`,
    ]),
  ];
};

/** Every service that macOS runs for this user or for all, from launchd. */
const everyService = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lists = yield* Effect.forEach(
    ["system", `gui/${process.getuid?.()}`, `user/${process.getuid?.()}`],
    (domain) =>
      spawner.string(ChildProcess.make("/bin/launchctl", ["print", domain])),
    { concurrency: "unbounded" },
  );
  const names = new Set(lists.join().match(/[\w-]+(?:\.[\w-]+){2,}/g));
  if (!names.has("com.apple.tccd")) {
    return yield* unprotected("could not be tried: launchd names no services");
  }
  return about("mach-lookup", A_SERVICE, [...names]);
});

const c = (text: string) => ptr(Buffer.from(`${text}\0`));

/** Asks macOS what the process `pid` may do, without doing it: whether it may,
 * or null when macOS does not know the question. */
export const macosLets = () => {
  const { sandbox_check: check } = dlopen("/usr/lib/libSystem.B.dylib", {
    sandbox_check: {
      args: ["i32", "ptr", "i32", "ptr", "ptr", "ptr", "ptr", "ptr", "ptr"],
      returns: "i32",
    },
  }).symbols;
  return (pid: number, [operation, kind = 0, name]: Question) => {
    // C takes the name as one of a varying number of arguments, which Apple
    // silicon looks for after the eighth place. The others only fill the gap.
    const at = name === undefined ? null : c(name);
    const answer = check(
      pid,
      c(operation),
      kind | QUIETLY,
      at,
      at,
      at,
      at,
      at,
      at,
    );
    return Match.value(answer).pipe(
      Match.when(0, () => true),
      Match.when(1, () => false),
      Match.orElse(() => null),
    );
  };
};

/** A home with a made-up database, and files that the reader must not reach. */
export const makeHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  // Not in the folder for temporary files, whose name is too long for a socket.
  const home = yield* fs.makeTempDirectoryScoped({
    directory: "/private/tmp",
    prefix: "mac-readers-",
  });
  yield* fs.makeDirectory(`${home}/Library/Messages/Attachments`, {
    recursive: true,
  });
  for (const file of [
    "Mail",
    "Messages/Attachments/photo.jpg",
    "Messages/chat.db-wal",
    "Messages/chat.db-shm",
  ]) {
    yield* fs.writeFileString(`${home}/Library/${file}`, "");
  }
  yield* Effect.sync(() => {
    const database = new Database(`${home}/${DATABASE}`);
    database.run(SCHEMA);
    database.run("INSERT INTO handle (id) VALUES ('+12025550101')");
    database.run("INSERT INTO chat (chat_identifier) VALUES ('made up')");
    database.run("INSERT INTO chat_handle_join VALUES (1, 1)");
    // With a date, because the reader leaves out a text without one.
    database.run(
      "INSERT INTO message (text, handle_id, date) VALUES (?, 1, 600000000)",
      [TEXT],
    );
    database.run("INSERT INTO chat_message_join VALUES (1, 1, 0)");
    database.close();
  });
  return home;
});

const soon = <A, E, R>(effect: Effect.Effect<A, E, R>, problem: string) =>
  Effect.timeoutOrElse(effect, {
    // The first start of a new program takes macOS seconds.
    duration: "60 seconds",
    orElse: () => Effect.fail(unprotected(problem)),
  });

const Texts = Schema.Struct({
  texts: Schema.Array(Schema.Struct({ text: Schema.NullOr(Schema.String) })),
});

/** Starts the reader and asks it for a text, and macOS for what it may do. */
const readsOneFile = Effect.fnUntraced(function* (program: string) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const home = yield* makeHome;
  const child = yield* spawner.spawn(
    ChildProcess.make(program, [], {
      cwd: home,
      env: { HOME: home },
      stdout: "ignore",
    }),
  );
  const logging = yield* child.stderr.pipe(
    Stream.decodeText,
    Stream.mkString,
    Effect.forkScoped,
  );
  const log = Fiber.join(logging);
  const answers = yield* health("messages").pipe(
    Effect.provideService(Home, home),
    Effect.retry(Schedule.spaced("50 millis")),
    Effect.as(true),
    Effect.raceFirst(Effect.as(child.exitCode, false)),
    (tried) => soon(tried, "did not start or end"),
  );
  if (!answers) {
    return yield* unprotected(`did not start: ${yield* log}`);
  }
  const { texts } = yield* ask(
    "messages",
    "/v1/texts?conversation=1",
    Texts,
  ).pipe(Effect.provideService(Home, home));
  if (texts[0]?.text !== TEXT) {
    return yield* unprotected("did not give a text that it should");
  }
  // It means an unfinished change to SQLite, so it comes after the reading.
  yield* fs.writeFileString(`${home}/${DATABASE}-journal`, "");
  const lets = macosLets();
  const others = [
    ...closed(home),
    ...about("process-exec*", A_PATH, [yield* fs.realPath(program)]),
    ...(yield* everyService),
  ];
  for (const [question, should] of [
    ...open(home).map((question) => [question, true] as const),
    ...others.map((question) => [question, false] as const),
  ]) {
    if (lets(child.pid, question) !== should) {
      return yield* unprotected(
        `may ${should ? "not " : ""}${question.join(" ")}`,
      );
    }
  }
  yield* child.kill();
  const { socket } = pathsIn(home);
  const expected = `messages: listening on ${socket("messages")}
messages: GET /v1/health 200
messages: GET /v1/texts 200
`;
  if ((yield* log) !== expected) {
    return yield* unprotected("writes something else than routes in its log");
  }
}, Effect.scoped);

/** Keeps other programs' libraries and debuggers out. */
const isSigned = Effect.fnUntraced(function* (program: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const signature = yield* spawner.string(
    ChildProcess.make("/usr/bin/codesign", [
      "-d",
      "--verbose=2",
      "--entitlements",
      "-",
      "--xml",
      program,
    ]),
    { includeStderr: true },
  );
  if (
    !/^CodeDirectory .*\((?:adhoc,)?runtime\) /m.test(signature) ||
    signature.includes("<key>")
  ) {
    return yield* unprotected("lets other programs load code into it");
  }
});

/** What the installer asks before it lets a new Messages reader take over. */
export class Protection extends Context.Service<
  Protection,
  {
    /** Fails with the first protection that the reader at `program` lacks. */
    readonly check: (program: string) => Effect.Effect<void, Unprotected>;
  }
>()("mac-readers/protection") {
  static readonly layer = Layer.effect(
    Protection,
    Effect.gen(function* () {
      const services = yield* Effect.context<
        | ChildProcessSpawner.ChildProcessSpawner
        | FileSystem.FileSystem
        | HttpClient.HttpClient
      >();
      return {
        check: Effect.fnUntraced(
          function* (program) {
            yield* isSigned(program);
            yield* readsOneFile(program);
          },
          Effect.provideContext(services),
          Effect.catchTag(["PlatformError", "ReaderProblem"], ({ message }) =>
            Effect.fail(unprotected(`could not be tried: ${message}`)),
          ),
        ),
      };
    }),
  );
}
