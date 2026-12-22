// The Messages reader. It starts in a fixed order: the socket, then the
// sandbox, then the first read, so that nothing reads user data outside it.
import "./no-words.ts";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { BunRuntime } from "@effect/platform-bun";
import { Console, Deferred, Effect, Logger } from "effect";
import { pathsIn } from "../readers.ts";
import { answer } from "./answer.ts";
import { listen } from "./listen.ts";
import { WillNotStart } from "./problem.ts";
import { enter } from "./sandbox.ts";
import type { Inside } from "./sandbox.ts";
import { Messages, messagesAt } from "./store.ts";

const program = Effect.gen(function* () {
  const home = yield* Effect.try({
    try: () => realpathSync(homedir()),
    catch: () => new WillNotStart({ message: "cannot find the home folder" }),
  });
  const socket = pathsIn(home).socket("messages");
  const entered = yield* Deferred.make<Inside>();
  const run = Effect.runForkWith(yield* Effect.context<never>());
  yield* listen(socket, process.geteuid?.() ?? -1, (request, response) => {
    // A request that comes early waits here until the sandbox holds.
    run(
      Effect.flatMap(Deferred.await(entered), ({ database }) =>
        Effect.provideService(
          answer(request, response),
          Messages,
          messagesAt(database),
        ),
      ),
    );
  });
  const inside = yield* enter(home);
  yield* Console.error(`messages: listening on ${socket}`);
  yield* Deferred.succeed(entered, inside);
  return yield* Effect.never;
}).pipe(
  Effect.scoped,
  Effect.tapError(({ message }) =>
    Console.error(`messages: will not start: ${message}`),
  ),
);

// Effect's own logger would print the cause of a failure, words and all.
BunRuntime.runMain(program.pipe(Effect.provide(Logger.layer([]))), {
  disableErrorReporting: true,
});
