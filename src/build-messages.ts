// Builds the engine of the Messages reader: bun src/build-messages.ts OUT
//
// The gate in crates/messages, which holds Full Disk Access, starts this program
// inside the sandbox and passes on no setting and no argument. That protects the
// user whatever is in here. This still leaves out what the engine has no use
// for: it holds machine code only, and not the parts of Bun in `REMOVE`. The
// same source and the same Bun give the same bytes in every folder, so the gate,
// which names their hash, stays the same too and keeps its permission.
import { resolve } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem, Schema, Stdio } from "effect";

/** What the reader has no use for, so nobody can use it either. It keeps
 * `sqlite`, `serve` and `sockets` for its work. */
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
  "ffi",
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
