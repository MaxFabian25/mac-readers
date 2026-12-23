// Builds the readers and puts them in place. Doing it again changes only what
// differs, so a reader whose program is the same keeps running and keeps its
// permission.
import { Console, Effect, FileSystem, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { Launchd } from "./launchd.ts";
import { Protection } from "./protection.ts";
import { ENGINE, Home, labelOf, pathsIn, READERS } from "./readers.ts";
import type { Reader } from "./readers.ts";

const ROOT = `${import.meta.dir}/..`;
/** Where `build` leaves the signed programs. */
export const BUILT = `${ROOT}/target/mac-readers`;

export class InstallFailed extends Schema.TaggedError<
  InstallFailed,
  { readonly brand: unique symbol }
>()("InstallFailed", { message: Schema.String }) {}

const failed = (message: string) => new InstallFailed({ message });

/** The Bun that is built into the engine of the Messages reader. bun.lock holds
 * its version and checksum, so the reader stays the same whichever Bun the user
 * has, and keeps its permission until this repository moves to another one. */
export const PINNED_BUN = `${ROOT}/node_modules/@oven/bun-darwin-${
  process.arch === "arm64" ? "aarch64" : "x64-baseline"
}/bin/bun`;

const run = Effect.fnUntraced(function* (
  program: string,
  args: ReadonlyArray<string>,
  missing: string,
  env: Record<string, string> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner
    .exitCode(
      ChildProcess.make(program, args, {
        cwd: ROOT,
        env,
        extendEnv: true,
        stdout: "inherit",
        stderr: "inherit",
      }),
    )
    .pipe(Effect.mapError(() => failed(missing)));
  if (code !== 0) {
    return yield* failed(
      `${program} ${args[0]} failed. Nothing was installed.`,
    );
  }
});

/** Compiles the command. An agent may start it in any folder, so it must not
 * load that folder's .env or bunfig.toml. Tests compile a program of their
 * own, which prints what it got. */
export const compile = (to: string, program = `${ROOT}/src/main.ts`) =>
  run(
    process.execPath,
    [
      "build",
      "--compile",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--outfile",
      to,
      program,
    ],
    "bun did not start",
  );

/** What macOS enforces for a reader. Without "runtime", any program the user
 * runs could start the reader with a library of its own inside, or attach a
 * debugger to it, and so hold the reader's permission. With it, macOS lets a
 * program ask for Calendar or Contacts only if its signature says so. */
const signing = (reader: Reader) => [
  "--options",
  "runtime",
  ...(reader === "calendar" || reader === "contacts"
    ? ["--entitlements", `${ROOT}/crates/${reader}/Entitlements.plist`]
    : []),
];

const sign = (
  name: string,
  identifier: string,
  identity: string,
  options: ReadonlyArray<string>,
) =>
  run(
    "/usr/bin/codesign",
    [
      "--force",
      "--sign",
      identity,
      "--identifier",
      identifier,
      ...options,
      `${BUILT}/${name}`,
    ],
    "codesign is missing",
  );

/** Compiles and signs the engine of the Messages reader, and gives the hash by
 * which macOS knows it. Only the gate holds a permission, so the engine has a
 * name of its own. */
const buildEngine = Effect.fnUntraced(function* (identity: string) {
  yield* run(
    PINNED_BUN,
    [
      "run",
      "--no-env-file",
      `${ROOT}/src/build-messages.ts`,
      `${BUILT}/${ENGINE}`,
    ],
    'The pinned Bun is missing. Run "bun install --production --frozen-lockfile" and then this again.',
  );
  yield* sign(
    ENGINE,
    `${labelOf("messages")}.engine`,
    identity,
    signing("messages"),
  );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const signature = yield* spawner
    .string(
      ChildProcess.make("/usr/bin/codesign", [
        "-d",
        "--verbose=3",
        `${BUILT}/${ENGINE}`,
      ]),
      { includeStderr: true },
    )
    .pipe(Effect.mapError(() => failed("codesign is missing")));
  const [, code] = /^CDHash=([0-9a-f]{40})$/m.exec(signature) ?? [];
  if (code === undefined) {
    return yield* failed("codesign named no hash. Nothing was installed.");
  }
  return code;
});

/** Compiles and signs one reader from this folder. */
const buildReader = Effect.fnUntraced(function* (
  reader: Reader,
  identity: string,
) {
  const name = `mac-readers-${reader}`;
  yield* run(
    "cargo",
    ["build", "--locked", "--release", "-p", name],
    "Rust is missing. Install it from https://rustup.rs and run this again.",
    // It starts this engine and no other.
    reader === "messages"
      ? { MAC_READERS_ENGINE_CODE: yield* buildEngine(identity) }
      : {},
  );
  const fs = yield* FileSystem.FileSystem;
  yield* fs.copyFile(`${ROOT}/target/release/${name}`, `${BUILT}/${name}`);
  yield* sign(name, labelOf(reader), identity, signing(reader));
});

const source = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(`${ROOT}/Cargo.toml`))) {
    return yield* failed(
      'Installing needs the source. In the folder you downloaded, run "bun run mac-readers install".',
    );
  }
});

const git = (...args: Array<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make("git", args, { cwd: ROOT, stderr: "ignore" }),
    );
    const text = yield* Stream.mkString(Stream.decodeText(child.stdout));
    if ((yield* child.exitCode) !== 0) return yield* Effect.fail("Git failed");
    return text;
  }).pipe(
    Effect.scoped,
    Effect.mapError(() =>
      failed(
        "Git could not verify the older-macs branch. Nothing was installed.",
      ),
    ),
  );

const tested = Effect.gen(function* () {
  const ref = "refs/heads/older-macs";
  const repository = "https://github.com/MaxFabian25/mac-readers.git";
  const remote = yield* git("ls-remote", "--exit-code", repository, ref);
  const head = (yield* git("rev-parse", "--verify", "HEAD")).trim();
  const changes = yield* git("status", "--porcelain", "--untracked-files=all");
  if (!head || remote !== `${head}\t${ref}\n` || changes !== "") {
    return yield* failed(
      "Install from a clean checkout of the older-macs branch on GitHub.",
    );
  }
  return head;
});

/** Compiles the programs from this folder and signs them. `identity` is a
 * certificate's name in the keychain, or "-" for a signature without one. */
export const build = Effect.fn("build")(function* (
  readers: ReadonlyArray<Reader>,
  identity: string,
) {
  yield* source;
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(BUILT, { recursive: true });
  for (const reader of readers) {
    // One at a time, because Cargo would otherwise share settings between
    // them. Then adding a reader would change the others, and macOS would
    // forget their permissions.
    yield* buildReader(reader, identity);
  }
  yield* compile(`${BUILT}/mac-readers`);
});

const xml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The LaunchAgent: start at login, start again after a crash. */
export const agentFile = (home: string, reader: Reader) => {
  const paths = pathsIn(home);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key>
	<string>${labelOf(reader)}</string>
	<key>ProgramArguments</key>
	<array>
		<string>${xml(paths.binary(reader))}</string>
	</array>
	<key>LimitLoadToSessionType</key>
	<string>Aqua</string>
	<key>RunAtLoad</key>
	<true/>
	<key>KeepAlive</key>
	<true/>
	<key>ThrottleInterval</key>
	<integer>30</integer>
	<key>ProcessType</key>
	<string>Background</string>
	<key>StandardErrorPath</key>
	<string>${xml(paths.log(reader))}</string>
</dict>
</plist>
`;
};

const sameBytes = Effect.fnUntraced(function* (one: string, other: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(other))) {
    return false;
  }
  return Buffer.from(yield* fs.readFile(one)).equals(yield* fs.readFile(other));
});

/** Replaces `to` in one step, so that nobody meets half a program. */
const put = Effect.fnUntraced(function* (from: string, to: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.copyFile(from, `${to}.new`);
  yield* fs.chmod(`${to}.new`, 0o755);
  yield* fs.rename(`${to}.new`, to);
});

/** Puts the programs that `build` left in `built` in place and starts them. */
export const place = Effect.fn("place")(function* (
  readers: ReadonlyArray<Reader>,
  built: string,
) {
  const home = yield* Home;
  const paths = pathsIn(home);
  const fs = yield* FileSystem.FileSystem;
  const launchd = yield* Launchd;
  for (const folder of [paths.folder, paths.bin, paths.run, paths.logs]) {
    yield* fs.makeDirectory(folder, { recursive: true, mode: 0o700 });
    yield* fs.chmod(folder, 0o700);
  }
  yield* fs.makeDirectory(paths.agents, { recursive: true });
  for (const reader of readers) {
    const label = labelOf(reader);
    const program = `${built}/mac-readers-${reader}`;
    const agent = agentFile(home, reader);
    const loaded = yield* launchd.isLoaded(label);
    const engine = reader === "messages";
    const same =
      (!engine || (yield* sameBytes(`${built}/${ENGINE}`, paths.engine))) &&
      (yield* sameBytes(program, paths.binary(reader))) &&
      (yield* fs
        .readFileString(paths.agent(reader))
        .pipe(Effect.orElseSucceed(() => ""))) === agent;
    if (loaded && same) {
      yield* Console.log(`${label} is unchanged and keeps running.`);
      continue;
    }
    if (loaded) {
      yield* launchd.unload(label);
    }
    if (!same) {
      if (engine) {
        yield* put(`${built}/${ENGINE}`, paths.engine);
      }
      yield* put(program, paths.binary(reader));
      yield* fs.writeFileString(paths.agent(reader), agent);
    }
    yield* launchd.load(paths.agent(reader));
    yield* Console.log(`${label} is installed and runs.`);
  }
  yield* put(`${built}/mac-readers`, paths.command);
});

export const install = Effect.fn("install")(function* (
  readers: ReadonlyArray<Reader>,
  identity: string,
) {
  yield* source;
  const commit = yield* tested;
  yield* build(readers, identity);
  if ((yield* tested) !== commit) {
    return yield* failed(
      "The checkout changed during the build. Run install again.",
    );
  }
  if (readers.includes("messages")) {
    // It is about to hold Full Disk Access, and a newer macOS could have taken a
    // protection away.
    const protection = yield* Protection;
    yield* protection
      .check(`${BUILT}/mac-readers-messages`)
      .pipe(
        Effect.mapError(({ message }) =>
          failed(`The new Messages reader ${message}. Nothing was installed.`),
        ),
      );
  }
  yield* place(readers, BUILT);
});

/** Stops and removes `readers`, and the rest of mac-readers with the last. */
export const uninstall = Effect.fn("uninstall")(function* (
  readers: ReadonlyArray<Reader>,
) {
  const paths = pathsIn(yield* Home);
  const fs = yield* FileSystem.FileSystem;
  const launchd = yield* Launchd;
  for (const reader of readers) {
    if (yield* launchd.isLoaded(labelOf(reader))) {
      yield* launchd.unload(labelOf(reader));
    }
    for (const file of [
      paths.agent(reader),
      paths.binary(reader),
      ...(reader === "messages" ? [paths.engine] : []),
      paths.socket(reader),
      paths.log(reader),
    ]) {
      yield* fs.remove(file, { force: true });
    }
    yield* Console.log(`${labelOf(reader)} is removed.`);
  }
  const left = yield* Effect.filter(READERS, (reader) =>
    fs.exists(paths.agent(reader)),
  );
  if (left.length === 0) {
    yield* fs.remove(paths.folder, { recursive: true, force: true });
    yield* Console.log(
      `${paths.folder} is removed. Three things stay until you remove them: the folder you downloaded, the entries in System Settings > Privacy & Security, and the server in your agent, for example with "claude mcp remove mac-readers" or "codex mcp remove mac-readers".`,
    );
  }
});
