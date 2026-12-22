// Answers one request and logs it.
import type { IncomingMessage, ServerResponse } from "node:http";
import { Effect } from "effect";
import { log } from "./gate.ts";
import { failure, headersOf } from "./http.ts";
import type { Reply } from "./http.ts";
import { route, ROUTES } from "./routes.ts";

/** Logs a request: its path, if it is one of `ROUTES`, and the reply's status,
 * never a query or a body. Another method or path can hold anything, also a
 * name. */
export const logged = (method: string, url: string, { status }: Reply) => {
  const [path = ""] = url.split("?");
  log(
    method === "GET" && ROUTES.includes(path)
      ? `GET ${path} ${status}`
      : `unknown request ${status}`,
  );
};

/** Answers `request`. */
export const answer = Effect.fnUntraced(function* (
  request: IncomingMessage,
  response: ServerResponse,
) {
  const { method = "", url = "" } = request;
  const reply = yield* route(method, request.headers.host, url).pipe(
    // What went wrong can hold what was read, so nobody prints it.
    Effect.catchCause(() =>
      Effect.sync(() => {
        log("panicked");
        return failure(
          500,
          "internal",
          "reading failed inside the reader; nothing was read",
        );
      }),
    ),
  );
  logged(method, url, reply);
  response.writeHead(reply.status, headersOf(reply));
  response.end(reply.body);
});
