// Builds the Messages reader as a program of its own: bun src/build-messages.ts OUT
//
// macOS gives this program Full Disk Access, so it must run its own code and
// nobody else's. A normal program from `bun build --compile` holds all of Bun and
// obeys whoever starts it: with BUN_BE_BUN it is Bun itself, and BUN_OPTIONS can
// load any file into it. So this one holds machine code only, and the parts of
// Bun in `REMOVE` are not in it. The same source and the same Bun give the same
// bytes in every folder, which is how a reader keeps its permission.
import { resolve } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Schema, Stdio } from "effect";

/** The first version with every option below. An older one ignores them. */
const BUN = ">=1.5.0";

/** What the reader has no use for, so nobody can use it either. `spawn` starts
 * other programs and sends Bun's crash reports. It keeps `sqlite`, `serve` and
 * `sockets` for its work, and `ffi` to call macOS. */
const REMOVE: Array<Bun.Build.TrimFeature> = [
  // Other code, and ways to look inside.
  "interpreter",
  "jit",
  "native-addons",
  "webassembly",
  "node-vm",
  "shadow-realm",
  "module-graph",
  "plugin",
  "macros",
  "worker",
  "inspector",
  "profiler",
  "process-report",
  "source-maps",
  "bun-jsc",
  "mmap",
  // Other programs.
  "spawn",
  "execve",
  "shell",
  "terminal",
  "cron",
  "ipc",
  "reload",
  "open-in-editor",
  "process-kill",
  "webview",
  "dialogs",
  "secrets",
  // The network.
  "fetch",
  "dns",
  "udp",
  "http2",
  "http3",
  "websocket",
  "s3",
  "sql",
  "redis",
  "bundled-root-certs",
  // The rest of Bun.
  "cli",
  "lint",
  "fmt",
  "check",
  "install",
  "aot",
  "repl",
  "create",
  "upgrade",
  "run",
  "bundler",
  "test",
  "bun-info",
  "image",
  "archive",
  "html-rewriter",
  "node-crypto",
  "web-crypto",
  "password",
  "brotli",
  "intl",
  "intl-segmenter",
  "temporal",
  "serialize",
  "alloc-unsafe",
  "fs-router",
  "markdown",
  "yaml",
  "toml",
  "json5",
  "jsonc",
  "jsonl",
  "xml",
  "glob",
  "semver",
  "diff",
  "color",
  "cookie",
  "csrf",
  "hash",
  "crypto-hasher",
  "url-pattern",
];

class BuildFailed extends Schema.TaggedError<
  BuildFailed,
  { readonly brand: unique symbol }
>()("BuildFailed", { message: Schema.String }) {}

const bundle = (config: Bun.BuildConfig) =>
  Effect.tryPromise({
    try: () => Bun.build(config),
    catch: (error) => new BuildFailed({ message: Bun.inspect(error) }),
    // Bun cannot stop a build halfway.
  }).pipe(Effect.uninterruptible);

const build = Effect.gen(function* () {
  const [to] = yield* (yield* Stdio.Stdio).args;
  if (to === undefined) {
    return yield* new BuildFailed({ message: "Name the file to write." });
  }
  if (!Bun.semver.satisfies(Bun.version, BUN)) {
    return yield* new BuildFailed({
      message: `The Messages reader needs Bun ${BUN}, and this is ${Bun.version}. Run "bun upgrade".`,
    });
  }
  const program = resolve(to);
  // In a new folder and under names that never change. The program holds its own
  // name, and Bun adds a path when it finds an older program in the way. Without
  // these two files, Bun would look for others in the folders above.
  const fs = yield* FileSystem.FileSystem;
  const folder = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  yield* fs.writeFileString(`${folder}/tsconfig.json`, "{}");
  yield* fs.writeFileString(`${folder}/package.json`, "{}");
  process.chdir(folder);
  // As one JavaScript file first. The compiler would check types otherwise, and
  // the packages for that are not part of an installation.
  yield* bundle({
    entrypoints: [`${import.meta.dir}/messages/main.ts`],
    target: "bun",
    outdir: folder,
    naming: "reader.js",
  });
  yield* bundle({
    entrypoints: ["./reader.js"],
    compile: {
      outfile: "./reader",
      aot: true,
      trim: { remove: REMOVE },
      disallowCodeGenerationFromStrings: "strict",
      functionSource: false,
      // It decodes what strangers sent. These checks stop it if a mistake in the
      // compiler would let such bytes reach the wrong memory.
      aotHarden: ["proof-checks", "bounds-checks"],
    },
  });
  yield* fs.copyFile("./reader", program);
}).pipe(
  Effect.scoped,
  Effect.tapError(({ message }) => Console.error(message)),
);

BunRuntime.runMain(build.pipe(Effect.provide(BunServices.layer)), {
  disableErrorReporting: true,
});
