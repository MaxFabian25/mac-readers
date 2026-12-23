// Builds the readers in blood/ with a pinned Blood compiler. The first build
// downloads it to target/, checks its checksum and leaves it there.
// `bun --no-env-file src/blood.ts check calendar` runs it by hand.
import { release } from "node:os";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, FileSystem, Schema, Stdio } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const ROOT = `${import.meta.dir}/..`;
const FOLDER = `${ROOT}/target/blood`;

/** Another version changes every reader, and macOS then asks each user for each
 * permission again. blood/package.lock names the same version. */
export const VERSION = "0.0.19";
const ARCHIVE = `https://github.com/anomalyco/blood/releases/download/v${VERSION}/blood-${VERSION}-macos-arm64.tar.gz`;
/** As the project publishes it beside the archive. */
const SHA_256 =
  "7cbb55dae59d7224e2d1fb1c6a204a4d360105c258f7a8a0e463637ced922128";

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

/** Runs a program with these settings and no others. Blood and Apple's compiler
 * obey settings, and another one could change the bytes of a reader. */
const run = Effect.fnUntraced(function* (
  program: string,
  args: ReadonlyArray<string>,
  cwd: string,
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
          BLOOD_CACHE_DIR: `${FOLDER}/packages`,
          MACOSX_DEPLOYMENT_TARGET: "15.0",
        },
        extendEnv: false,
        stdout: "inherit",
        stderr: "inherit",
      }),
    )
    .pipe(Effect.mapError(() => failed(`${program} did not start`)));
  if (code !== 0) return yield* failed(`${program} ${args[0]} failed`);
});

/** The compiler's path, after a download when it is not there yet. */
const compiler = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const folder = `${FOLDER}/${VERSION}`;
  if (yield* fs.exists(folder)) return `${folder}/blood`;
  yield* fs.makeDirectory(FOLDER, { recursive: true });
  const work = yield* fs.makeTempDirectoryScoped({ directory: FOLDER });
  const archive = `${work}/blood.tar.gz`;
  yield* run(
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

/** Runs the compiler in `cwd`. */
export const blood = Effect.fnUntraced(function* (
  args: ReadonlyArray<string>,
  cwd = `${ROOT}/blood`,
) {
  yield* run(yield* compiler, args, cwd);
});

/** Builds `<name>.main` to `to`. `code` is the hash of the one engine that the
 * gate of the Messages reader starts. */
export const buildProgram = Effect.fn("buildProgram")(function* (
  name: string,
  to: string,
  code?: string,
) {
  const reason = unsupported(process.arch, release());
  if (reason !== undefined) return yield* failed(reason);
  const fs = yield* FileSystem.FileSystem;
  // In a copy, and from an empty store: Blood orders what it builds by what its
  // store holds, so only an empty one gives the same bytes every time.
  const copy = `${FOLDER}/source`;
  const store = `${FOLDER}/store`;
  for (const folder of [copy, store]) {
    yield* fs.remove(folder, { recursive: true, force: true });
  }
  yield* fs.copy(`${ROOT}/blood`, copy);
  yield* fs.remove(`${copy}/.blood`, { recursive: true, force: true });
  if (code !== undefined) {
    const file = `${copy}/messages/engine_code.blood`;
    const source = yield* fs.readFileString(file);
    yield* fs.writeFileString(
      file,
      source.replace('CODE: str = ""', `CODE: str = "${code}"`),
    );
  }
  yield* blood(["pkg", "fetch"], copy);
  yield* blood(["--db", store, "build", `${name}.main`, "-o", to], copy);
});

if (import.meta.main) {
  BunRuntime.runMain(
    Effect.gen(function* () {
      yield* blood(yield* (yield* Stdio.Stdio).args);
    }).pipe(Effect.provide(BunServices.layer)),
  );
}
