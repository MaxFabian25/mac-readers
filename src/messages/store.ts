// Reads the Messages database. `open` is the only place that opens it:
// read-only by the open flag and by the URI, with `query_only` on and an
// authorizer in SQLite that allows only reading. Each request opens and closes
// its own connection, so no long read holds up Messages.
import { statSync } from "node:fs";
import { constants, DatabaseSync } from "node:sqlite";
import { Context, Effect, Schema } from "effect";
import {
  ATTACHMENTS,
  CONVERSATION,
  CONVERSATIONS,
  ENCODING,
  PARTICIPANTS,
  PROBE,
  QUERY_ONLY,
  READS,
  SETTINGS,
  TEXTS,
} from "./sql.ts";

/** macOS refused to open the file, which needs Full Disk Access. */
export class AccessDenied extends Schema.TaggedError<
  AccessDenied,
  { readonly brand: unique symbol }
>()("AccessDenied", {}) {}

/** A statement names a table or column that the database lacks. `detail` holds
 * SQLite's message, which names it. */
export class SchemaChanged extends Schema.TaggedError<
  SchemaChanged,
  { readonly brand: unique symbol }
>()("SchemaChanged", { detail: Schema.String }) {}

/** Any other reason, in fixed words that hold nothing from the database. */
export class ReadFailed extends Schema.TaggedError<
  ReadFailed,
  { readonly brand: unique symbol }
>()("ReadFailed", { detail: Schema.String }) {}

export type StoreError = AccessDenied | SchemaChanged | ReadFailed;

/** Where a page ends: the sort key of its last row, its time in nanoseconds
 * since 2001 and its row id. */
export interface Cursor {
  readonly at: bigint;
  readonly id: bigint;
}

/** Which rows to read: at or after `since` and after `after`, at most `take`.
 * Times are nanoseconds since 2001. */
export interface Page {
  readonly since: bigint | null;
  readonly after: Cursor | null;
  readonly take: number;
}

const Integer = Schema.BigInt;
const Bytes = Schema.NullOr(Schema.Uint8Array);

const ConversationRow = Schema.Struct({
  id: Integer,
  groupName: Bytes,
  list: Schema.NullOr(Integer),
  blocked: Schema.NullOr(Integer),
  people: Integer,
  at: Integer,
  service: Bytes,
  unread: Integer,
});
const TextRow = Schema.Struct({
  id: Integer,
  at: Integer,
  fromMe: Schema.NullOr(Integer),
  sender: Bytes,
  service: Bytes,
  isRead: Schema.NullOr(Integer),
  text: Bytes,
  body: Bytes,
});

/** An attachment's file name and type, never its contents or place on disk. */
export interface Attachment {
  readonly name: string | null;
  /** The MIME type, or Apple's type name when that is missing. */
  readonly type: string | null;
}

/** A `chat` row with the counts the reader joined to it. */
export interface RawConversation extends Omit<
  typeof ConversationRow.Type,
  "groupName" | "service"
> {
  readonly groupName: string | null;
  readonly service: string | null;
  readonly participants: ReadonlyArray<string>;
}

/** A `message` row that is a text. */
export interface RawText extends Omit<
  typeof TextRow.Type,
  "fromMe" | "sender" | "service" | "isRead"
> {
  readonly fromMe: boolean;
  readonly sender: string | null;
  readonly service: string | null;
  readonly isRead: boolean;
  readonly attachments: ReadonlyArray<Attachment>;
}

/** One conversation's participants and a page of its texts. */
export interface RawThread {
  /** Whether Messages keeps the conversation out of its main list, or its
   * sender is blocked. */
  readonly filtered: boolean;
  readonly participants: ReadonlyArray<string>;
  readonly texts: ReadonlyArray<RawText>;
}

/** Where texts come from: the Messages database, or a stand-in in tests. */
export class Messages extends Context.Service<
  Messages,
  {
    /** Whether the texts can be read, without giving any of them. */
    readonly check: Effect.Effect<void, StoreError>;
    /** Conversations, newest text first. `filtered` adds the ones Messages
     * keeps out of its main list, and blocked ones. */
    readonly conversations: (
      page: Page,
      filtered: boolean,
    ) => Effect.Effect<ReadonlyArray<RawConversation>, StoreError>;
    /** One conversation's participants and texts, newest first, or null when no
     * conversation has this id. */
    readonly thread: (
      conversation: number,
      page: Page,
    ) => Effect.Effect<RawThread | null, StoreError>;
  }
>()("mac-readers/messages/store/Messages") {}

/** What an error from SQLite holds. `errstr` is SQLite's fixed text for the code.
 * `message` can name what is in the file. */
const SqliteProblem = Schema.Struct({
  errcode: Schema.Finite,
  errstr: Schema.String,
  message: Schema.String,
});
const isSqliteProblem = Schema.is(SqliteProblem);

const otherKind = () =>
  new ReadFailed({ detail: "a value of another kind than expected" });

const problem = (error: unknown) => {
  if (!isSqliteProblem(error)) {
    return otherKind();
  }
  const { errcode, errstr, message } = error;
  return message.startsWith("no such ")
    ? new SchemaChanged({ detail: message })
    : new ReadFailed({ detail: `Error code ${errcode}: ${errstr}` });
};

type Value = bigint | number | null;

/** Runs one of the statements in `sql.ts` and checks each row. */
const rowsOf = <A>(Row: Schema.Codec<A, unknown>) => {
  const decode = Schema.decodeUnknownEffect(Schema.Array(Row), {
    onExcessProperty: "error",
  });
  return (database: DatabaseSync, statement: string, ...values: Array<Value>) =>
    Effect.try({
      try: () => database.prepare(statement).all(...values),
      catch: problem,
    }).pipe(Effect.flatMap((rows) => Effect.mapError(decode(rows), otherKind)));
};

const probe = rowsOf(Schema.Unknown);
const queryOnly = rowsOf(Schema.Struct({ query_only: Integer }));
const encodings = rowsOf(Schema.Struct({ encoding: Schema.String }));
const conversationRows = rowsOf(ConversationRow);
const filteredRows = rowsOf(Schema.Struct({ filtered: Integer }));
const participantRows = rowsOf(Schema.Struct({ address: Bytes }));
const textRows = rowsOf(TextRow);
const attachmentRows = rowsOf(
  Schema.Struct({ name: Bytes, mime: Bytes, uti: Bytes }),
);

const isMissing = (path: string) => {
  try {
    return statSync(path, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
};

/** All that a statement may do. SQLite asks about each step when it prepares one,
 * and this refuses the rest, such as a write, `ATTACH` or a setting. */
const READING = new Set([
  constants.SQLITE_SELECT,
  constants.SQLITE_READ,
  constants.SQLITE_FUNCTION,
  constants.SQLITE_RECURSIVE,
]);

/** Opens the database at `path` until the scope ends, and prepares every
 * statement to check the schema. */
export const open = Effect.fnUntraced(function* (path: string) {
  const database = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        new DatabaseSync(
          // `?`, `#` and `%` in a folder name stay part of the path.
          `file:${path.split("/").map(encodeURIComponent).join("/")}?mode=ro`,
          {
            readOnly: true,
            // A time in nanoseconds is too long for a JavaScript number.
            readBigInts: true,
            // Milliseconds to wait while Messages holds a lock.
            timeout: 2000,
          },
        ),
      // Only the file itself is opened so far, so this is macOS's answer. What
      // fails from here on is the database's doing and no missing permission.
      catch: () =>
        isMissing(path)
          ? new ReadFailed({ detail: "there is no such file" })
          : new AccessDenied(),
    }),
    (opened) => Effect.sync(() => opened.close()),
  );
  yield* Effect.try({
    try: () => SETTINGS.forEach((setting) => database.exec(setting)),
    catch: problem,
  });
  const [setting] = yield* queryOnly(database, QUERY_ONLY);
  if (setting?.query_only !== 1n) {
    return yield* new ReadFailed({ detail: "query_only stayed off" });
  }
  const [stored] = yield* encodings(database, ENCODING);
  if (stored?.encoding !== "UTF-8") {
    return yield* new ReadFailed({ detail: "its texts are not in UTF-8" });
  }
  yield* Effect.try({
    try: () => {
      database.setAuthorizer((step) =>
        READING.has(step) ? constants.SQLITE_OK : constants.SQLITE_DENY,
      );
      READS.forEach((statement) => database.prepare(statement));
    },
    catch: problem,
  });
  return database;
});

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A text column, or null when it is null or not UTF-8. */
const textOf = (bytes: Uint8Array | null) => {
  try {
    return bytes === null ? null : utf8.decode(bytes);
  } catch {
    return null;
  }
};

const participants = (database: DatabaseSync, conversation: bigint | number) =>
  Effect.map(participantRows(database, PARTICIPANTS, conversation), (rows) =>
    rows.flatMap(({ address }) => textOf(address) ?? []),
  );

const attachments = (database: DatabaseSync, text: bigint) =>
  Effect.map(attachmentRows(database, ATTACHMENTS, text), (rows) =>
    rows.map(({ name, mime, uti }) => ({
      name: textOf(name),
      type: textOf(mime) || textOf(uti),
    })),
  );

/** The Messages database at `path`, opened afresh for each request. */
export const messagesAt = (path: string) =>
  Messages.of({
    check: open(path).pipe(
      Effect.flatMap((database) => probe(database, PROBE)),
      Effect.asVoid,
      Effect.scoped,
    ),
    conversations: Effect.fnUntraced(function* (page, filtered) {
      const database = yield* open(path);
      const rows = yield* conversationRows(
        database,
        CONVERSATIONS,
        page.since,
        page.after?.at ?? null,
        page.after?.id ?? null,
        page.take,
        filtered ? 1 : 0,
      );
      return yield* Effect.forEach(
        rows,
        (row) =>
          Effect.map(participants(database, row.id), (addresses) => ({
            ...row,
            groupName: textOf(row.groupName),
            service: textOf(row.service),
            participants: addresses,
          })),
        { concurrency: 1 },
      );
    }, Effect.scoped),
    thread: Effect.fnUntraced(function* (conversation, page) {
      const database = yield* open(path);
      const [found] = yield* filteredRows(database, CONVERSATION, conversation);
      if (found === undefined) {
        return null;
      }
      const rows = yield* textRows(
        database,
        TEXTS,
        conversation,
        page.since,
        page.after?.at ?? null,
        page.after?.id ?? null,
        page.take,
      );
      return {
        filtered: found.filtered !== 0n,
        participants: yield* participants(database, conversation),
        texts: yield* Effect.forEach(
          rows,
          (row) =>
            Effect.map(attachments(database, row.id), (files) => ({
              ...row,
              fromMe: (row.fromMe ?? 0n) !== 0n,
              sender: textOf(row.sender),
              service: textOf(row.service),
              isRead: (row.isRead ?? 0n) !== 0n,
              attachments: files,
            })),
          { concurrency: 1 },
        ),
      };
    }, Effect.scoped),
  });
