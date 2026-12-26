// Asks a reader over its Unix socket. Every way this can fail becomes a
// sentence, so that a reader that cannot read never looks like an empty list.
import { Context, Effect, FileSystem, Match, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";
import type { UrlParams } from "effect/http";
import { APPS, Home, pathsIn } from "./readers.ts";
import type { Reader } from "./readers.ts";

/** Longer than any reader waits for macOS. Tests wait less. */
export class Patience extends Context.Reference<number>(
  "mac-readers/Patience",
  {
    defaultValue: () => 60,
  },
) {}

export const Access = Schema.Literals([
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
  kind: Schema.Literals([
    "missing",
    "stopped",
    "silent",
    "noAccess",
    "refused",
    "odd",
  ]),
  message: Schema.String,
}) {}

const problem = (kind: ReaderProblem["kind"], message: string) =>
  new ReaderProblem({ kind, message });

/** The reply to `GET path` from `reader`, checked against `schema`. */
export const ask = Effect.fn("ask")(function* <A, I>(
  reader: Reader,
  path: string,
  params: UrlParams.Input,
  schema: Schema.Codec<A, I>,
) {
  const { app } = APPS[reader];
  const paths = pathsIn(yield* Home);
  const fs = yield* FileSystem.FileSystem;
  const seconds = yield* Patience;
  const doctor = `The user can run "${paths.command} doctor" in Terminal to see what to do.`;
  const odd = problem(
    "odd",
    `The ${app} reader answered in a form this version of mac-readers does not know. Nothing was read. Installing mac-readers again brings both parts to the same version.`,
  );
  const options: BunFetchRequestInit = {
    unix: paths.socket(reader),
    redirect: "error",
  };
  const response = yield* HttpClient.get(`http://localhost${path}`, {
    urlParams: params,
  }).pipe(
    // With the body, because a reader can stop halfway through its reply.
    Effect.tap(({ text }) => text),
    Effect.provideService(FetchHttpClient.RequestInit, options),
    Effect.timeoutOrElse({
      duration: `${seconds} seconds`,
      orElse: () =>
        Effect.fail(
          problem(
            "silent",
            `The ${app} reader runs, but it gave no answer within ${seconds} seconds. Nothing was read. ${doctor}`,
          ),
        ),
    }),
    Effect.catchTag(
      "HttpClientError",
      Effect.fnUntraced(function* () {
        const installed = yield* fs
          .exists(paths.binary(reader))
          .pipe(Effect.orElseSucceed(() => false));
        return yield* installed
          ? problem(
              "stopped",
              `The ${app} reader did not answer. Nothing was read. ${doctor}`,
            )
          : problem(
              "missing",
              `The ${app} reader is not installed, so ${app} cannot be read.`,
            );
      }),
    ),
  );
  const read = <B, J>(shape: Schema.Codec<B, J>) =>
    HttpClientResponse.schemaBodyJson(shape)(response).pipe(
      Effect.mapError(() => odd),
    );
  yield* read(Versioned);
  if (response.status === 200) {
    return yield* read(schema);
  }
  const refusal = yield* read(Refusal);
  return yield* Match.value(refusal.error).pipe(
    Match.when("accessNotGranted", () =>
      problem(
        "noAccess",
        `macOS does not let the ${app} reader read ${app}. Nothing was read. ${doctor}`,
      ),
    ),
    Match.orElse(() =>
      problem("refused", `The ${app} reader refused: ${refusal.detail}`),
    ),
  );
});

/** `ask` with the services it needs, for handlers that may need none. */
export const asker = Effect.map(
  Effect.context<FileSystem.FileSystem | HttpClient.HttpClient>(),
  (services) =>
    <A, I>(
      reader: Reader,
      path: string,
      params: UrlParams.Input,
      schema: Schema.Codec<A, I>,
    ) =>
      ask(reader, path, params, schema).pipe(Effect.provideContext(services)),
);
export type Ask = Effect.Success<typeof asker>;

export const health = (reader: Reader) =>
  ask(
    reader,
    "/v1/health",
    {},
    Schema.Struct({ reader: Schema.Literal(reader), access: Access }),
  ).pipe(Effect.map(({ access }) => access));
