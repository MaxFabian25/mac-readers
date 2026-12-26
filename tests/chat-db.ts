// A made-up Messages database: only the tables and columns that the reader
// uses, with made-up rows. No test reads a real one.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import * as fs from "node:fs";
import { dirname } from "node:path";
import { Effect, Schema } from "effect";
import { route } from "../src/messages/routes.ts";
import { Messages, messagesAt } from "../src/messages/store.ts";
import { SCHEMA } from "../src/protection.ts";

/** An archived body that NSArchiver wrote from a made-up string. */
export const archive = (name: string): Uint8Array =>
  fs.readFileSync(`${import.meta.dir}/fixtures/attributed-body/${name}.bin`);

/** A Unix time in the nanoseconds since 2001 that `message.date` holds. */
export const ns = (unixSeconds: number) =>
  BigInt(unixSeconds - 978_307_200) * 1_000_000_000n;

/** 2026-12-11T00:00:00Z. */
export const DAY = 1_796_947_200;

interface Text {
  readonly id: number;
  readonly chat: number;
  readonly date?: bigint;
  /** The sender's row, or null for a text that the user sent. */
  readonly from?: number | null;
  readonly service?: string | null;
  readonly read?: boolean;
  readonly text?: string | null;
  readonly body?: Uint8Array;
  readonly itemType?: number;
  readonly associated?: number | null;
}

/** Makes a database at `path` and gives what fills it. */
export const chatDb = (path: string, schema = SCHEMA) => {
  fs.mkdirSync(dirname(path), { recursive: true });
  const writer = new Database(path);
  // Nobody needs these rows after a power cut.
  writer.run("PRAGMA synchronous = OFF");
  writer.run(schema);
  const handle = (id: number, address: string) =>
    writer.run(
      "INSERT INTO handle (ROWID, id, service) VALUES (?, ?, 'iMessage')",
      [id, address],
    );
  /** A conversation with `handles` as its other participants. */
  const chat = (
    id: number,
    {
      name = "",
      list = 0,
      blocked = false,
      handles = [1],
    }: {
      name?: string;
      list?: number;
      blocked?: boolean;
      handles?: ReadonlyArray<number>;
    } = {},
  ) => {
    writer.run(
      "INSERT INTO chat (ROWID, chat_identifier, display_name, is_filtered, is_blackholed) VALUES (?, ?, ?, ?, ?)",
      [id, `chat${id}`, name, list, blocked],
    );
    for (const one of handles) {
      writer.run("INSERT INTO chat_handle_join VALUES (?, ?)", [id, one]);
    }
  };
  const add = ({
    id,
    chat: conversation,
    date = ns(DAY + id),
    from = 1,
    service = "iMessage",
    read = false,
    text = `Made-up text ${id}`,
    body,
    itemType = 0,
    associated = 0,
  }: Text) => {
    writer.run(
      "INSERT INTO message (ROWID, text, attributedBody, handle_id, service, date, is_from_me, is_read, item_type, associated_message_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        id,
        text,
        body ?? null,
        from ?? 0,
        service,
        date,
        from === null,
        read,
        itemType,
        associated,
      ],
    );
    writer.run("INSERT INTO chat_message_join VALUES (?, ?, ?)", [
      conversation,
      id,
      date,
    ]);
  };
  /** Ends the writing and breaks the definition of a table named secretname,
   * which SQLite then quotes in its error. */
  const damage = () => {
    writer.run("CREATE TABLE secretname (x)");
    writer.close();
    const bytes = fs.readFileSync(path);
    const at = bytes.indexOf("CREATE TABLE secretname (x)");
    expect(at).toBeGreaterThan(0);
    bytes.write("CREATE TABLE secretname ((", at, "latin1");
    fs.writeFileSync(path, bytes);
  };
  return { path, writer, handle, chat, add, damage };
};
export type ChatDb = ReturnType<typeof chatDb>;

const Sent = Schema.Struct({
  id: Schema.Finite,
  sentAt: Schema.String,
  fromMe: Schema.Boolean,
  sender: Schema.NullOr(Schema.String),
  service: Schema.String,
  isRead: Schema.NullOr(Schema.Boolean),
  text: Schema.NullOr(Schema.String),
  textStatus: Schema.String,
  truncated: Schema.Boolean,
  attachments: Schema.Array(Schema.Unknown),
});
const Conversation = Schema.Struct({
  id: Schema.Finite,
  isGroup: Schema.Boolean,
  groupName: Schema.NullOr(Schema.String),
  participants: Schema.Array(Schema.String),
  service: Schema.String,
  lastTextAt: Schema.String,
  unreadCount: Schema.Finite,
  list: Schema.String,
  blocked: Schema.Boolean,
});
/** Every field that some reply has. A field without a place here is an error, so
 * a new one shows. */
const Body = Schema.Struct({
  version: Schema.Literal(1),
  reader: Schema.optionalKey(Schema.String),
  access: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  conversation: Schema.optionalKey(Schema.Finite),
  conversations: Schema.optionalKey(Schema.Array(Conversation)),
  texts: Schema.optionalKey(Schema.Array(Sent)),
  next: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export const readBody = Schema.decodeUnknownSync(Schema.fromJsonString(Body), {
  onExcessProperty: "error",
});

/** Sends `GET url` to the routes with `Host: localhost`, or what `other` says,
 * and gives the status and the body. */
export const ask = async (
  messages: Messages["Service"],
  url: string,
  {
    method = "GET",
    host = "localhost",
  }: { method?: string; host?: string } = {},
) => {
  const { status, body } = await Effect.runPromise(
    route(method, host, url).pipe(Effect.provideService(Messages, messages)),
  );
  return { status, body: readBody(body) };
};

/** `ask` on the database at `path`, opened as the reader opens it. */
export const get = (path: string, url: string) => ask(messagesAt(path), url);
