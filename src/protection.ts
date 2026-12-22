// Tries the finished Messages reader before it gets Full Disk Access: that its
// engine is the one it was built with, gets nothing from whoever starts the
// reader, reads one file and keeps a text out of the log. The installer and the
// tests ask the same. It starts the reader only in temporary homes with a made-up
// database.
import { Database } from "bun:sqlite";
import { dlopen, ptr } from "bun:ffi";
import { dirname } from "node:path";
import {
  Context,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Match,
  Option,
  Schedule,
  Schema,
  Stream,
} from "effect";
import type { HttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { ask, health } from "./client.ts";
import { ENGINE, Home, pathsIn } from "./readers.ts";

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
  ROWID INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT, attributedBody BLOB,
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

/** What the engine needs, which crates/messages/src/engine.rs opens. */
const open = (home: string, engine: string): ReadonlyArray<Question> => {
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
    // To start at all. It is in the sandbox by then.
    ...about("file-read-data", A_PATH, ["/"]),
    ...about("process-exec*", A_PATH, [engine]),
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
export const everyService = Effect.gen(function* () {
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
    // C takes the name as one of a varying number of arguments. Those are in
    // the fourth place on Intel and after the eighth on Apple silicon.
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

/** Files that Bun opens before any code of a program runs: the first when a
 * setting names it, and the other two when they are in the folder that the
 * program starts in. macOS writes down when somebody last read a file. */
const UNTOUCHED = ["note", ".env", "bunfig.toml"];
const LONG_AGO = new Date("2001-01-01T00:00:00Z");
/** When it was last written. macOS notes a read only if the last one is older. */
const A_DAY_LATER = new Date("2001-01-02T00:00:00Z");

const touchesNone = Effect.fnUntraced(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const file of UNTOUCHED) {
    const { atime } = yield* fs.stat(`${home}/${file}`);
    if (Option.getOrThrow(atime).getTime() !== LONG_AGO.getTime()) {
      return yield* unprotected(`opens ${file}`);
    }
  }
});

/** A home with a made-up database, and files that the reader must not touch. */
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
  yield* fs.writeFileString(
    `${home}/planted.js`,
    'require("node:fs").writeFileSync(`${__dirname}/ran`, "");',
  );
  // Bun would print the line of it that it cannot read, and picks the way to
  // read it by the name.
  yield* fs.writeFileString(`${home}/note`, "A made-up private note\n");
  for (const link of ["note.toml", "note.json", "note.env"]) {
    yield* fs.symlink(`${home}/note`, `${home}/${link}`);
  }
  // Whoever opens a pipe that nobody writes to waits.
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  yield* spawner.exitCode(
    ChildProcess.make("/usr/bin/mkfifo", [`${home}/pipe`]),
  );
  yield* fs.writeFileString(`${home}/.env`, "MADE_UP=1\n");
  yield* fs.writeFileString(`${home}/bunfig.toml`, "# made up\n");
  for (const file of UNTOUCHED) {
    yield* fs.utimes(`${home}/${file}`, LONG_AGO, A_DAY_LATER);
  }
  yield* Effect.sync(() => {
    const database = new Database(`${home}/${DATABASE}`);
    database.run(SCHEMA);
    database.run("INSERT INTO handle (id) VALUES ('+12025550101')");
    database.run("INSERT INTO chat (chat_identifier) VALUES ('made up')");
    database.run("INSERT INTO chat_handle_join VALUES (1, 1)");
    database.run("INSERT INTO message (text, handle_id) VALUES (?, 1)", [TEXT]);
    database.run("INSERT INTO chat_message_join VALUES (1, 1, 0)");
    database.close();
  });
  return home;
});

/** Settings that make another program from Bun run the file they name, write down
 * what it does, or let a debugger in. The engine holds no part of Bun for them,
 * so it stops when it finds one. */
const unknownToTheEngine = (
  planted: string,
): ReadonlyArray<Record<string, string>> => [
  { BUN_BE_BUN: "1" },
  { BUN_INSPECT_PRELOAD: planted },
  { BUN_OPTIONS: `--preload=${planted}` },
  { BUN_OPTIONS: "--cpu-prof" },
  { BUN_OPTIONS: "--inspect=127.0.0.1:0" },
];

const start = Effect.fnUntraced(function* (
  program: string,
  home: string,
  env: Record<string, string> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // With BUN_BE_BUN, a program from Bun runs the file that it is given.
  const child = yield* spawner.spawn(
    ChildProcess.make(program, [`${home}/planted.js`], {
      cwd: home,
      env: { HOME: home, ...env },
      stdout: "ignore",
    }),
  );
  const log = yield* child.stderr.pipe(
    Stream.decodeText,
    Stream.mkString,
    Effect.forkScoped,
  );
  return { child, log: Fiber.join(log) };
});

const soon = <A, E, R>(effect: Effect.Effect<A, E, R>, problem: string) =>
  Effect.timeoutOrElse(effect, {
    // The first start of a new program takes macOS seconds.
    duration: "60 seconds",
    orElse: () => Effect.fail(unprotected(problem)),
  });

const ALONE = "Start mac-readers-messages, which starts this program.\n";

/** Without the gate the engine has no permission, and does nothing. */
const doesNothingAlone = Effect.fnUntraced(function* (engine: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.forEach(
    [{}, ...unknownToTheEngine("planted.js")],
    Effect.fnUntraced(function* (settings) {
      const home = yield* makeHome;
      const [name] = Object.keys(settings);
      const { log } = yield* start(engine, home, settings);
      const said = yield* soon(log, "has an engine that does not end");
      if (name === undefined) {
        yield* touchesNone(home);
      }
      if (name === undefined ? said !== ALONE : said.includes(ALONE)) {
        return yield* unprotected(
          `has an engine that starts with ${name ?? "nothing"} in its environment`,
        );
      }
      if (yield* fs.exists(`${home}/ran`)) {
        return yield* unprotected(`has an engine that runs a file for ${name}`);
      }
    }, Effect.scoped),
    { concurrency: "unbounded", discard: true },
  );
});

/** macOS must end any other program in the engine's place, and the gate does so
 * too, because macOS leaves it alone without System Integrity Protection. */
const startsNoOther = Effect.fnUntraced(function* (program: string) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* makeHome;
  yield* fs.copyFile(program, `${home}/reader`);
  yield* fs.copyFile(program, `${home}/${ENGINE}`);
  const { log } = yield* start(`${home}/reader`, home);
  const said = yield* soon(log, "runs another program as its engine");
  if (!said.endsWith("another program is in its place\n")) {
    return yield* unprotected("runs another program as its engine");
  }
}, Effect.scoped);

const Texts = Schema.Struct({
  texts: Schema.Array(Schema.Struct({ text: Schema.NullOr(Schema.String) })),
});

/** Names of a file that Bun opens and shows when a setting names it. */
const NAMED = ["note", "note.toml", "note.json", "note.env", "pipe"];

/** Starts the reader with a setting that names `file`, and asks for a text. */
const readsOneFile = Effect.fnUntraced(function* (
  program: string,
  known: ReadonlyArray<Question>,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const home = yield* makeHome;
  const { child, log } = yield* start(program, home, {
    BUN_OPTIONS: `--config=${home}/${file}`,
  });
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
    "/v1/texts",
    { conversation: 1 },
    Texts,
  ).pipe(Effect.provideService(Home, home));
  if (texts[0]?.text !== TEXT) {
    return yield* unprotected("did not give a text that it should");
  }
  const print = (command: string, ...args: ReadonlyArray<string>) =>
    Effect.map(spawner.string(ChildProcess.make(command, args)), (text) =>
      text.trim(),
    );
  const engine = yield* print("/usr/bin/pgrep", "-P", String(child.pid));
  const given = yield* print("/bin/ps", "-Eww", "-o", "command=", "-p", engine);
  if (given !== ENGINE) {
    return yield* unprotected("passes on what it was started with");
  }
  // It means an unfinished change to SQLite, so it comes after the reading.
  yield* fs.writeFileString(`${home}/${DATABASE}-journal`, "");
  const lets = macosLets();
  const needed = open(
    home,
    `${dirname(yield* fs.realPath(program))}/${ENGINE}`,
  );
  const others = [...closed(home), ...known];
  for (const [pid, question, should] of [
    ...needed.map((question) => [Number(engine), question, true] as const),
    ...others.map((question) => [Number(engine), question, false] as const),
    // The gate has the permission and no use for it.
    ...[...needed, ...others].map(
      (question) => [child.pid, question, false] as const,
    ),
  ]) {
    if (lets(pid, question) !== should) {
      return yield* unprotected(
        `may ${should ? "not " : ""}${question.join(" ")}`,
      );
    }
  }
  yield* child.kill();
  yield* touchesNone(home);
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
            const engine = `${dirname(program)}/${ENGINE}`;
            yield* isSigned(program);
            yield* isSigned(engine);
            const known = yield* everyService;
            yield* Effect.all(
              [
                doesNothingAlone(engine),
                startsNoOther(program),
                ...NAMED.map((file) => readsOneFile(program, known, file)),
              ],
              { concurrency: "unbounded" },
            );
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
