// Runs every check, or only the ones named: bun run check rust-test types
// `bun run check faults` plants faults to see whether the checks notice them.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Schema, Stdio } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { affected, RUST_READERS } from "./affected.ts";

const CHECKS: Readonly<Record<string, string>> = {
  "rust-format": "cargo fmt --all --check",
  "rust-lint": "cargo clippy --locked --workspace --all-targets -- -D warnings",
  "rust-test": "cargo test --locked --workspace",
  build: "bun --no-env-file src/main.ts build",
  binaries: "bun --no-env-file scripts/check-binaries.ts",
  format: "bun fmt --check",
  types: "effect-tsgo tsc --noEmit",
  lint: "effect-tsgo oxlint --type-aware",
  test: "bun --no-env-file test tests",
  audit: "bun audit --audit-level=high",
};
/** Takes minutes, so it runs only when named. */
const FAULTS = "bun --no-env-file scripts/plant-faults.ts";
const commands: Readonly<Record<string, string>> = {
  ...CHECKS,
  faults: FAULTS,
  ...Object.fromEntries(
    RUST_READERS.map((name) => [
      name,
      `cargo test --locked -p mac-readers-service -p mac-readers-${name}`,
    ]),
  ),
  messages: "bun --no-env-file test tests/message",
};

class ChecksFailed extends Schema.TaggedError<
  ChecksFailed,
  { readonly brand: unique symbol }
>()("ChecksFailed", { message: Schema.String }) {}

const program = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const asked = yield* (yield* Stdio.Stdio).args;
  const all = Object.keys(CHECKS);
  const names =
    asked.length === 0
      ? all
      : asked.length === 1 && asked[0] === "pr"
        ? affected(all)
        : asked;
  const failed: Array<string> = [];
  for (const name of names) {
    const command = commands[name];
    if (command === undefined) {
      return yield* new ChecksFailed({
        message: `Choose from ${Object.keys(commands).join(", ")}, or use pr on its own.`,
      });
    }
    yield* Console.log(`\n== ${name}: ${command}`);
    const [program = "", ...args] = command.split(" ");
    const code = yield* spawner.exitCode(
      ChildProcess.make(program, args, {
        stdout: "inherit",
        stderr: "inherit",
      }),
    );
    if (code !== 0) {
      failed.push(name);
    }
  }
  if (failed.length > 0) {
    return yield* new ChecksFailed({ message: `Failed: ${failed.join(", ")}` });
  }
  yield* Console.log(`\nAll passed: ${names.join(", ")}`);
});

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)));
