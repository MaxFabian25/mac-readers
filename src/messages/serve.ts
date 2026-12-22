// The reader's HTTP server. Bun answers a request that it cannot read by itself,
// so this gives those the reader's own reply and a line in the log too.
import { createServer, STATUS_CODES } from "node:http";
import type { Server } from "node:http";
import type { Duplex } from "node:stream";
import { Effect, Schema } from "effect";
import { answer, logged } from "./answer.ts";
import { headersOf, refusalOf } from "./http.ts";
import type { Reply } from "./http.ts";
import type { Messages } from "./store.ts";

/** Bun's error for a request that it cannot read, with what came in. */
const Unreadable = Schema.Struct({
  rawPacket: Schema.Uint8Array,
});
const isUnreadable = Schema.is(Unreadable);

const NOT_HTTP: Reply = { status: 400, body: "" };

/** The reply to a request with a method that Bun does not know, or whose first
 * line is no request at all. */
const replyTo = (bytes: Uint8Array): Reply => {
  const [head = ""] = Buffer.from(bytes).toString("latin1").split("\r\n\r\n");
  const [first = "", ...fields] = head.split("\r\n");
  const [, method] =
    /^([!#$%&'*+.^_`|~\w-]+) [!-~]+ HTTP\/1\.[01]$/.exec(first) ?? [];
  const host = fields
    .find((field) => /^host:/i.test(field))
    ?.slice("host:".length)
    .trim();
  return (method && refusalOf(method, host)) || NOT_HTTP;
};

/** Sends `reply` on a connection that Bun handed over, and closes it. */
const send = (connection: Duplex, reply: Reply) => {
  logged("", "", reply);
  const headers = Object.entries({ ...headersOf(reply), Connection: "close" })
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join("");
  connection.end(
    `HTTP/1.1 ${reply.status} ${STATUS_CODES[reply.status]}\r\n${headers}\r\n${reply.body}`,
  );
};

/** Answers on `socket` from `messages` until the scope ends. */
export const serve = Effect.fnUntraced(function* (
  socket: { readonly fd: number } | { readonly path: string },
) {
  const run = Effect.runForkWith(yield* Effect.context<Messages>());
  // The reader refuses a missing Host itself, with a reason.
  const server = createServer(
    { requireHostHeader: false },
    (request, response) => {
      run(answer(request, response));
    },
  );
  server.keepAliveTimeout = 0;
  server.on("clientError", (error, connection) => {
    if (isUnreadable(error)) {
      send(connection, replyTo(error.rawPacket));
    } else {
      // The client went away.
      connection.destroy();
    }
  });
  server.on("connect", ({ headers }, connection) => {
    send(connection, refusalOf("CONNECT", headers.host) ?? NOT_HTTP);
  });
  yield* Effect.acquireRelease(
    Effect.callback<Server, Error>((resume) => {
      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen(socket, () => resume(Effect.succeed(server)));
    }),
    () =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      }),
  );
});
