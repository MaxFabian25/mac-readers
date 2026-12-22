// Runs as a program of its own for messages-failure.test.ts, because the log of
// the Messages reader is an open file with a number of its own. It answers as the
// reader does, on the socket that its argument names, and fails in a way that
// nobody planned for when it is asked for conversations.
import { Console, Effect } from "effect";
import { serve } from "../src/messages/serve.ts";
import { Messages } from "../src/messages/store.ts";

const [path = "", words = ""] = process.argv.slice(2);
const messages = Messages.of({
  check: Effect.void,
  conversations: () => Effect.die(new Error(words)),
  thread: () => Effect.succeed(null),
});

await Effect.runPromise(
  serve({ path }).pipe(
    Effect.andThen(Console.log("up")),
    Effect.andThen(Effect.never),
    Effect.provideService(Messages, messages),
    Effect.scoped,
  ),
);
