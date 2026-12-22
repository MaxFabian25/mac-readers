// The engine of the Messages reader. The gate in crates/messages starts it in
// the sandbox, which macOS enforces from before its first instruction, and hands
// it the socket and the database's path.
import "./no-words.ts";
import { BunRuntime } from "@effect/platform-bun";
import { Effect, Logger } from "effect";
import { database, needsGate, SOCKET } from "./gate.ts";
import { serve } from "./serve.ts";
import { Messages, messagesAt } from "./store.ts";

const program = Effect.gen(function* () {
  yield* needsGate;
  const messages = messagesAt(yield* database);
  yield* serve({ fd: SOCKET }).pipe(Effect.provideService(Messages, messages));
  return yield* Effect.never;
}).pipe(Effect.scoped);

// Effect's own logger would print the cause of a failure, words and all.
BunRuntime.runMain(program.pipe(Effect.provide(Logger.layer([]))), {
  disableErrorReporting: true,
});
