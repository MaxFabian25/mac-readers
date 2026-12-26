// Asks a reader over its Unix socket, for doctor and for the trial of a new
// Messages reader. blood/server/ask.blood asks for an agent.
import { Context, Effect, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import { Home, pathsIn } from "./readers.ts";
import type { Reader } from "./readers.ts";

/** Longer than any reader waits for macOS. Tests wait less. */
export class Patience extends Context.Reference<number>(
  "mac-readers/Patience",
  {
    defaultValue: () => 60,
  },
) {}

const Access = Schema.Literals([
  "granted",
  "limited",
  "denied",
  "notDetermined",
]);

/** Every reply says this. A reader raises it when a field changes meaning. */
const Versioned = Schema.Struct({ version: Schema.Literal(1) });
const Refusal = Schema.Struct({ error: Schema.String, detail: Schema.String });

export class ReaderProblem extends Schema.TaggedError<
  ReaderProblem,
  { readonly brand: unique symbol }
>()("ReaderProblem", {
  kind: Schema.Literals(["stopped", "silent", "refused", "odd"]),
  message: Schema.String,
}) {}

const problem = (kind: ReaderProblem["kind"], message: string) =>
  new ReaderProblem({ kind, message });

/** The reply to `GET path` from `reader`, checked against `schema`. */
export const ask = Effect.fn("ask")(function* <A, I>(
  reader: Reader,
  path: string,
  schema: Schema.Codec<A, I>,
) {
  const options: BunFetchRequestInit = {
    unix: pathsIn(yield* Home).socket(reader),
    redirect: "error",
  };
  const response = yield* HttpClient.get(`http://localhost${path}`).pipe(
    // With the body, because a reader can stop halfway through its reply.
    Effect.tap(({ text }) => text),
    Effect.provideService(FetchHttpClient.RequestInit, options),
    Effect.timeoutOrElse({
      duration: `${yield* Patience} seconds`,
      orElse: () =>
        Effect.fail(
          problem(
            "silent",
            "it runs, but it does not answer. macOS or your Mac may be busy",
          ),
        ),
    }),
    Effect.catchTag("HttpClientError", () =>
      Effect.fail(problem("stopped", "it does not run")),
    ),
  );
  const read = <B, J>(shape: Schema.Codec<B, J>) =>
    HttpClientResponse.schemaBodyJson(shape)(response).pipe(
      Effect.mapError(() =>
        problem(
          "odd",
          "it answers in a form that this version of mac-readers does not know",
        ),
      ),
    );
  yield* read(Versioned);
  if (response.status === 200) {
    return yield* read(schema);
  }
  const { detail } = yield* read(Refusal);
  return yield* problem("refused", detail);
});

export const health = (reader: Reader) =>
  ask(
    reader,
    "/v1/health",
    Schema.Struct({ reader: Schema.Literal(reader), access: Access }),
  ).pipe(Effect.map(({ access }) => access));
