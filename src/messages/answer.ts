// Sends the reply to one request and logs it.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Console, Effect } from "effect";
import { failure } from "./http.ts";
import { route, ROUTES } from "./routes.ts";

/** Answers one request. Logs its path, if it is one of `ROUTES`, and its
 * status, never a query or a body. */
export const answer = Effect.fnUntraced(function* (
  request: IncomingMessage,
  response: ServerResponse,
) {
  const { method = "", url = "" } = request;
  const reply = yield* route(method, request.headers.host, url).pipe(
    // What went wrong can hold what was read, so nobody prints it.
    Effect.catchCause(() =>
      Effect.as(
        Console.error("messages: panicked"),
        failure(
          500,
          "internal",
          "reading failed inside the reader; nothing was read",
        ),
      ),
    ),
  );
  const [path = ""] = url.split("?");
  yield* Console.error(
    method === "GET" && ROUTES.includes(path)
      ? `messages: GET ${path} ${reply.status}`
      : // Another method or path can hold anything, also a name.
        `messages: unknown request ${reply.status}`,
  );
  response.writeHead(reply.status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(reply.body),
    ...(reply.status === 405 && { Allow: "GET" }),
  });
  response.end(reply.body);
});
