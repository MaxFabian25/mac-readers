// Builds the programs in blood/ with a pinned Blood compiler. The first build
// downloads it to target/, checks its checksum and leaves it there.
// `bun --no-env-file src/blood.ts check rehearsal` runs it by hand.
import { dirname } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Config, Effect, FileSystem, Option, Schema, Stdio } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** Without "..", because Blood refuses such a HOME and then keeps its files in
 * /tmp, where every build on this Mac shares them. */
const ROOT = dirname(import.meta.dir);
const FOLDER = `${ROOT}/target/blood`;

/** Another version changes every reader, and macOS then asks each user for each
 * permission again. blood/package.lock names the same version. */
export const VERSION = "0.0.26";
const ARCHIVE = `https://github.com/anomalyco/blood/releases/download/v${VERSION}/blood-${VERSION}-macos-arm64.tar.gz`;
/** As the project publishes it beside the archive. */
const SHA_256 =
  "d057a989731a975d68da322a5cee546b72dff5a0553ae9a7df0bf3cdbe2bf028";

export class BloodFailed extends Schema.TaggedError<
  BloodFailed,
  { readonly brand: unique symbol }
>()("BloodFailed", { message: Schema.String }) {}

const failed = (message: string) => new BloodFailed({ message });

/** Why this Mac cannot build the readers, or nothing when it can. macOS 15 is
 * Darwin 24. */
export const unsupported = (arch: string, darwin: string) =>
  arch === "arm64" && Number.parseInt(darwin, 10) >= 24
    ? undefined
    : "The readers need a Mac with Apple silicon and macOS 15 or later. The README names the version for older Macs.";

/** Runs a program with these settings, `more` and no others. Blood and Apple's
 * compiler obey settings, and another one could change the bytes of a reader. */
const run = Effect.fnUntraced(function* (
  program: string,
  args: ReadonlyArray<string>,
  cwd: string,
  more: Readonly<Record<string, string>> = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner
    .exitCode(
      ChildProcess.make(program, args, {
        cwd,
        env: {
          // Apple's compiler, also when Homebrew has another one.
          PATH: "/usr/bin:/bin",
          HOME: `${FOLDER}/home`,
          MACOSX_DEPLOYMENT_TARGET: "15.0",
          ...more,
        },
        extendEnv: false,
        stdout: "inherit",
        stderr: "inherit",
      }),
    )
    .pipe(Effect.mapError(() => failed(`${program} did not start`)));
  if (code !== 0) return yield* failed(`${program} ${args[0]} failed`);
});

const PROXY = [
  "https_proxy",
  "HTTPS_PROXY",
  "all_proxy",
  "ALL_PROXY",
  "no_proxy",
  "NO_PROXY",
];
/** The same for a program that downloads. Some networks reach the internet only
 * through the proxy that the user has set. No build gets that setting. */
const download = Effect.fnUntraced(function* (
  program: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  // Apple's git would store the proxy's password in the keychain. There is none
  // in this HOME, so macOS would ask for one and git would wait.
  const more: Record<string, string> = { GIT_CONFIG_NOSYSTEM: "1" };
  for (const name of PROXY) {
    const value = yield* Config.option(Config.String(name)).pipe(
      Effect.mapError(() => failed(`cannot read ${name}`)),
    );
    if (Option.isSome(value)) more[name] = value.value;
  }
  yield* run(program, args, cwd, more);
});

/** The compiler's path, after a download when it is not there yet. */
const compiler = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const folder = `${FOLDER}/${VERSION}`;
  if (yield* fs.exists(folder)) return `${folder}/blood`;
  yield* fs.makeDirectory(FOLDER, { recursive: true });
  const work = yield* fs.makeTempDirectoryScoped({ directory: FOLDER });
  const archive = `${work}/blood.tar.gz`;
  yield* download(
    "/usr/bin/curl",
    ["--proto", "=https", "-fsSL", "--retry", "2", "-o", archive, ARCHIVE],
    work,
  );
  const found = new Bun.CryptoHasher("sha256")
    .update(yield* fs.readFile(archive))
    .digest("hex");
  if (found !== SHA_256) {
    return yield* failed(
      `${ARCHIVE} has the SHA-256 ${found}, not the pinned ${SHA_256}`,
    );
  }
  yield* fs.makeDirectory(`${work}/blood`);
  yield* run("/usr/bin/tar", ["-xzf", archive, "-C", `${work}/blood`], work);
  yield* fs.rename(`${work}/blood`, folder);
  return `${folder}/blood`;
}).pipe(Effect.scoped);

export const blood = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  cwd: string = `${ROOT}/blood`,
) {
  yield* run(yield* compiler, args, cwd);
});

/** Downloads Blood's own packages, unless they are there already. */
const fetchPackages = Effect.fnUntraced(function* (cwd: string) {
  yield* download(yield* compiler, ["pkg", "fetch"], cwd);
});

/** Writes down which packages a copy uses, after a change to its manifests. */
export const lockPackages = Effect.fnUntraced(function* (cwd: string) {
  yield* download(yield* compiler, ["pkg", "lock"], cwd);
});

const copyMembers = Effect.fnUntraced(function* (
  others: ReadonlyArray<string>,
  folder: string,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(folder, { recursive: true, force: true });
  yield* fs.copy(`${ROOT}/blood`, folder);
  yield* fs.remove(`${folder}/.blood`, { recursive: true, force: true });
  const workspace = `${folder}/workspace.blood`;
  const members = yield* fs.readFileString(workspace);
  yield* fs.writeFileString(
    workspace,
    others.reduce(
      (left, other) =>
        left.replace(`, "${other}"`, "").replace(`"${other}", `, ""),
      members,
    ),
  );
  for (const other of others) {
    yield* fs.remove(`${folder}/${other}`, { recursive: true });
  }
});

/** Copies the workspace to `folder` without the packages `others`. */
export const copyWithout = Effect.fnUntraced(function* (
  others: ReadonlyArray<string>,
  folder: string,
) {
  yield* copyMembers(others, folder);
  yield* fetchPackages(folder);
});

/** Runs Blood's lints on these packages. Without the tests' own program, because
 * Blood takes a package that another one uses for a part and not for a program,
 * and refuses its `main`. */
export const lintPrograms = Effect.fn("lintPrograms")(function* (
  names: ReadonlyArray<string>,
) {
  const copy = `${FOLDER}/lint`;
  yield* copyWithout(["rehearsal"], copy);
  yield* blood(["lint", ...names], copy);
});

/** Fails when code in these programs is used by nothing. In a copy without the packages that use Blood's package
 * `objc`, because the search reads all of a package, and Blood 0.0.26 and 0.0.28 refuse seven functions of `objc`. */
export const findDeadCode = Effect.fn("findDeadCode")(function* (
  names: ReadonlyArray<string>,
) {
  const copy = `${FOLDER}/dead`;
  yield* copyMembers(
    ["rehearsal", "calendar", "reminders", "contacts", "apple"],
    copy,
  );
  // The lock file still names `objc`, and Blood refuses it then.
  yield* lockPackages(copy);
  yield* blood(["lint", "--dead", ...names], copy);
});

/** Builds `<name>.main` to `to`. */
export const buildProgram = Effect.fn("buildProgram")(function* (
  name: string,
  to: string,
) {
  const fs = yield* FileSystem.FileSystem;
  // In a copy, and from an empty store, so that nothing of an earlier build can
  // end up in a reader.
  const copy = `${FOLDER}/source`;
  const store = `${FOLDER}/store`;
  yield* fs.remove(store, { recursive: true, force: true });
  // Without the Messages reader, the program that serves agents and the tests' own,
  // which uses all. The compiler reads every package there, also one that a program
  // does not use, and a change in it can change the machine code of that program.
  const others = ["messages", "rehearsal", "server"];
  yield* copyWithout(
    name === "rehearsal" ? [] : others.filter((other) => other !== name),
    copy,
  );
  yield* blood(["--db", store, "build", `${name}.main`, "-o", to], copy);
});

if (import.meta.main) {
  BunRuntime.runMain(
    Effect.gen(function* () {
      // A new checkout holds only the checksums of Blood's own packages.
      yield* fetchPackages(`${ROOT}/blood`);
      yield* blood(yield* (yield* Stdio.Stdio).args);
    }).pipe(Effect.provide(BunServices.layer)),
  );
}
