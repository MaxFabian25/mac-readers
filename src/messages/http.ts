// The replies of the Messages reader, in the form that every reader answers in.
// The other readers build theirs in blood/service/reply.blood.

/** Version of every JSON reply; bump it when a field changes meaning. */
export const API_VERSION = 1;

/** An HTTP status code and a JSON body. */
export interface Reply {
  readonly status: number;
  readonly body: string;
}

/** Whether the reader may read its data. */
type Access = "granted" | "denied";

/** `value` as a JSON reply with `status`. A whole number from SQLite can be too
 * long for a JavaScript number, so those are written digit by digit. */
export const json = (status: number, value: object): Reply => ({
  status,
  body: JSON.stringify(value, (_key, part: unknown) =>
    typeof part === "bigint" ? JSON.rawJSON(part.toString()) : part,
  ),
});

/** The reply to `GET /v1/health`. */
export const health = (access: Access) =>
  json(200, { version: API_VERSION, reader: "messages", access });

/** A refusal. */
export const failure = (status: number, error: string, detail: string) =>
  json(status, { version: API_VERSION, error, detail });

/** The reply when macOS does not let the reader read Messages. */
export const noAccess = json(403, {
  version: API_VERSION,
  error: "accessNotGranted",
  detail: "macOS does not let this reader read Messages",
  access: "denied",
});

export const headersOf = ({ status, body }: Reply) => ({
  ...(body !== "" && { "Content-Type": "application/json" }),
  "Content-Length": Buffer.byteLength(body),
  ...(status === 405 && { Allow: "GET" }),
});

/** Refuses a request whose `Host` is not this machine's loopback name, or whose
 * method is not `GET`, in that order. A browser cannot open a Unix socket, so
 * the host matters only if someone bridges the socket to a TCP port: then a web
 * page that rebinds its own name to 127.0.0.1 is refused. */
export const refusalOf = (method: string, host: string | undefined) =>
  !/^(?:127\.0\.0\.1|localhost)(?::\d*)?$/i.test(host ?? "")
    ? failure(
        403,
        "forbiddenHost",
        "the Host header must be 127.0.0.1 or localhost",
      )
    : method === "GET"
      ? undefined
      : failure(
          405,
          "methodNotAllowed",
          `${method} is not allowed; a reader answers GET only`,
        );
