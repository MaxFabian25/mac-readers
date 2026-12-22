// The Messages reader's routes: `GET /v1/health`,
// `/v1/conversations?[since=ISO][&cursor=C][&limit=N][&filtered=true]` and
// `/v1/texts?conversation=ID[&since=ISO][&cursor=C][&limit=N][&filtered=true]`.
// Every query value is checked before anything is read.
import { Effect, Match, Schema } from "effect";
import {
  API_VERSION,
  failure,
  health,
  json,
  noAccess,
  refusalOf,
} from "./http.ts";
import { parseInstant } from "./instant.ts";
import { conversationOf, textOf } from "./model.ts";
import { Messages } from "./store.ts";
import type { Cursor, Page, StoreError } from "./store.ts";

export const ROUTES: ReadonlyArray<string> = [
  "/v1/health",
  "/v1/conversations",
  "/v1/texts",
];

/** The most conversations one reply holds, and the default `limit`. */
export const MAX_CONVERSATIONS = 50;
/** The most texts one reply holds. */
export const MAX_TEXTS = 200;
/** The texts one reply holds when the request names no `limit`. */
const DEFAULT_TEXTS = 100;

/** Why a query string was refused. */
class BadQuery extends Schema.TaggedError<
  BadQuery,
  { readonly brand: unique symbol }
>()("BadQuery", { message: Schema.String }) {}

const bad = (message: string) => Effect.fail(new BadQuery({ message }));

/** The still-encoded values of the query string for the parameters `names`. */
const valuesOf = Effect.fnUntraced(function* <const Name extends string>(
  query: string,
  names: ReadonlyArray<Name>,
) {
  const found: { [name in Name]?: string } = {};
  for (const pair of query.split("&").filter((part) => part !== "")) {
    const [key = "", ...rest] = pair.split("=");
    const name = names.find((known) => known === key);
    if (name === undefined) {
      return yield* bad(`query parameter \`${key}\` is not accepted here`);
    }
    if (found[name] !== undefined) {
      return yield* bad(`query parameter \`${key}\` appears more than once`);
    }
    found[name] = rest.join("=");
  }
  return found;
});

/** Reads `AT-ID`, the `next` of an earlier reply. */
const cursorOf = (raw: string): Cursor | null => {
  const [, at = "", id = ""] = /^(\d{1,20})-(\d{1,10})$/.exec(raw) ?? [];
  return at === "" || BigInt(at) >= 2n ** 63n
    ? null
    : { at: BigInt(at), id: BigInt(id) };
};

/** The page to read, which asks for one row more than the limit to see whether
 * another page follows. */
const pageOf = Effect.fnUntraced(function* (
  raw: { readonly since?: string; cursor?: string; limit?: string },
  max: number,
  byDefault: number,
) {
  const since = raw.since === undefined ? null : parseInstant(raw.since);
  if (raw.since !== undefined && since === null) {
    return yield* bad(
      "`since` must be an RFC 3339 timestamp with an offset, such as 2026-12-10T00:00:00Z",
    );
  }
  const after = raw.cursor === undefined ? null : cursorOf(raw.cursor);
  if (raw.cursor !== undefined && after === null) {
    return yield* bad("`cursor` must be the `next` value of an earlier reply");
  }
  const limit =
    raw.limit === undefined
      ? byDefault
      : /^\d+$/.test(raw.limit)
        ? Number(raw.limit)
        : 0;
  if (limit < 1 || limit > max) {
    return yield* bad(`\`limit\` must be a whole number from 1 to ${max}`);
  }
  return { since, after, take: limit + 1 };
});

const filteredOf = (raw: string | undefined) =>
  raw === undefined || raw === "false"
    ? Effect.succeed(false)
    : raw === "true"
      ? Effect.succeed(true)
      : bad("`filtered` must be true or false");

/** The rows to serve, and the cursor after them when another page follows. */
const split = <Row extends Cursor>(rows: ReadonlyArray<Row>, page: Page) => {
  const served = rows.slice(0, page.take - 1);
  const last = served.at(-1);
  return {
    served,
    next:
      rows.length < page.take || last === undefined
        ? null
        : `${last.at}-${last.id}`,
  };
};

const conversations = Effect.fnUntraced(function* (query: string) {
  const raw = yield* valuesOf(query, ["since", "cursor", "limit", "filtered"]);
  const page = yield* pageOf(raw, MAX_CONVERSATIONS, MAX_CONVERSATIONS);
  const filtered = yield* filteredOf(raw.filtered);
  const rows = yield* (yield* Messages).conversations(page, filtered);
  const { served, next } = split(rows, page);
  return json(200, {
    version: API_VERSION,
    conversations: served.map(conversationOf),
    next,
  });
});

const texts = Effect.fnUntraced(function* (query: string) {
  const raw = yield* valuesOf(query, [
    "conversation",
    "since",
    "cursor",
    "limit",
    "filtered",
  ]);
  const page = yield* pageOf(raw, MAX_TEXTS, DEFAULT_TEXTS);
  if (!/^\d{1,10}$/.test(raw.conversation ?? "")) {
    return yield* bad(
      "`conversation` must be a conversation id of 1 to 10 digits",
    );
  }
  const conversation = Number(raw.conversation);
  const filtered = yield* filteredOf(raw.filtered);
  const thread = yield* (yield* Messages).thread(conversation, page);
  if (thread === null) {
    return failure(404, "notFound", "no conversation has this id");
  }
  // Ids are small numbers, so an agent could guess one that the list of
  // conversations left out.
  if (thread.filtered && !filtered) {
    return failure(
      403,
      "filtered",
      "this conversation is with an unknown sender, junk or blocked, and is read only if you ask for filtered conversations",
    );
  }
  const { served, next } = split(thread.texts, page);
  return json(200, {
    version: API_VERSION,
    conversation,
    texts: served.map((row) => textOf(row, thread.participants)),
    next,
  });
});

const refusal = Match.type<StoreError>().pipe(
  Match.tag("AccessDenied", () => noAccess),
  Match.tag("SchemaChanged", ({ detail }) =>
    failure(
      500,
      "schemaChanged",
      `this macOS version's chat.db lacks a table or column the reader needs: ${detail}`,
    ),
  ),
  Match.tag("ReadFailed", ({ detail }) =>
    failure(
      500,
      "internal",
      `reading chat.db failed, so nothing was read: ${detail}`,
    ),
  ),
  Match.exhaustive,
);

/** Answers one request. */
export const route = Effect.fnUntraced(
  function* (method: string, host: string | undefined, url: string) {
    const refused = refusalOf(method, host);
    if (refused !== undefined) {
      return refused;
    }
    const [path = "", ...rest] = url.split("?");
    const query = rest.join("?");
    switch (path) {
      case "/v1/health":
        return yield* (yield* Messages).check.pipe(
          Effect.as(health("granted")),
          Effect.catchTag("AccessDenied", () =>
            Effect.succeed(health("denied")),
          ),
        );
      case "/v1/conversations":
        return yield* conversations(query);
      case "/v1/texts":
        return yield* texts(query);
      default:
        return failure(404, "notFound", `the routes are ${ROUTES.join(", ")}`);
    }
  },
  Effect.catchTags({
    BadQuery: ({ message }) =>
      Effect.succeed(failure(400, "badRequest", message)),
    AccessDenied: (error) => Effect.succeed(refusal(error)),
    SchemaChanged: (error) => Effect.succeed(refusal(error)),
    ReadFailed: (error) => Effect.succeed(refusal(error)),
  }),
);
