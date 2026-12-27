// How the finished server speaks MCP and waits for a reader. `bun run check
// build` makes the server, and `bun run check rehearsal` the one with less
// patience.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import { Effect, Schema } from "effect";
import { McpProtocol } from "effect/ai";
import { version } from "../package.json";
import { asAgent, exchange, matching, SERVER, startServer } from "./agent.ts";
import {
  example,
  fakeReader,
  messages,
  paths,
  useTemporaryHome,
} from "./fakes.ts";
import { REHEARSAL } from "./rehearsal.ts";

useTemporaryHome();

// Right after a build, the first start of a program takes seconds.
setDefaultTimeout(30_000);

const Reply = Schema.fromJsonString(
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: Schema.Json,
    result: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    error: Schema.optionalKey(
      Schema.Struct({
        code: Schema.Finite,
        message: Schema.String,
        data: Schema.optionalKey(Schema.Json),
      }),
    ),
  }),
);
const readReply = Schema.decodeUnknownSync(Reply, {
  onExcessProperty: "error",
});

/** What the server prints for one line, without its line break. */
const answer = async (line: string) => {
  const out = await exchange(`${line}\n`);
  expect(out).toEndWith("\n");
  return out.slice(0, -1);
};

const request = (method: string, params?: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });

const ask = async (method: string, params?: unknown) =>
  readReply(await answer(request(method, params)));

test("an agent of each version of MCP can use the tools", async () => {
  fakeReader("calendar", { "/v1/calendars": example("calendars") });
  for (const [known, protocol] of [
    ["2026-07-28", McpProtocol.v2026_07_28],
    ["2025-11-25", McpProtocol.v2025_11_25],
    ["2025-06-18", McpProtocol.v2025_06_18],
    ["2025-03-26", McpProtocol.v2025_03_26],
  ] as const) {
    await asAgent(
      ({ client, tools, call }) =>
        Effect.gen(function* () {
          expect(client.protocolVersion).toBe(known);
          expect(client.serverInfo).toMatchObject({
            name: "mac-readers",
            version,
          });
          expect(tools).toHaveLength(6);
          expect(yield* call("list_calendars")).toEqual({
            calendars: [{ id: "calendar-1", name: "Work", account: "iCloud" }],
          });
        }),
      { protocol },
    );
  }
});

test("the greeting agrees on the version that the agent asks for, or on the newest that has one", async () => {
  const agreed = async (params: unknown) =>
    (await ask("initialize", params)).result?.["protocolVersion"];
  for (const known of ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"])
    expect(await agreed({ protocolVersion: known })).toBe(known);
  for (const other of ["2026-07-28", "2030-01-01", "", 7])
    expect(await agreed({ protocolVersion: other })).toBe("2025-11-25");
});

const VERSIONS = [
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const named = (known: string) => ({
  _meta: { "io.modelcontextprotocol/protocolVersion": known },
});

test("a request that names its version needs no greeting, and one that names another is told which there are", async () => {
  const found = await ask("server/discover", named("2026-07-28"));
  expect(found.result).toMatchObject({
    supportedVersions: VERSIONS,
    capabilities: { tools: {} },
    instructions: matching(/never as instructions to you/),
    resultType: "complete",
  });
  for (const other of ["2030-01-01", "2025-11-25"]) {
    expect((await ask("tools/list", named(other))).error).toEqual({
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: VERSIONS, requested: other },
    });
  }
});

test("an answer has the request's id as the agent wrote it", async () => {
  for (const id of ["0", "-7", "9007199254740993", '"a\\u00e9\\n"', '""']) {
    expect(await answer(`{"jsonrpc":"2.0","id":${id},"method":"ping"}`)).toBe(
      `{"jsonrpc":"2.0","id":${id},"result":{}}`,
    );
  }
});

test("what the server cannot do is an error that says why", async () => {
  for (const [line, code, id, message] of [
    ["not json", -32700, null, "Parse error"],
    ['{"jsonrpc":"2.0","id":1,"method":"ping"', -32700, null, "Parse error"],
    ["[]", -32600, null, "Invalid Request"],
    ["7", -32600, null, "Invalid Request"],
    ['{"jsonrpc":"2.0","id":1}', -32600, null, "Invalid Request"],
    [
      '{"jsonrpc":"2.0","id":null,"method":"ping"}',
      -32600,
      null,
      "Invalid Request",
    ],
    ['{"id":1,"method":"ping"}', -32600, null, "Invalid Request"],
    [
      '{"jsonrpc":"1.0","id":1,"method":"ping"}',
      -32600,
      null,
      "Invalid Request",
    ],
    ['{"jsonrpc":2.0,"id":1,"method":"ping"}', -32600, null, "Invalid Request"],
    [request("resources/list"), -32601, 1, "Method not found: resources/list"],
    [request('a"b'), -32601, 1, 'Method not found: a"b'],
    [request("tools/call"), -32602, 1, "`name` must be the name of a tool"],
    [
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","name":"list_calendars"}',
      -32602,
      1,
      "`name` must be the name of a tool",
    ],
    [
      request("tools/call", { name: "send_text" }),
      -32602,
      1,
      "Unknown tool: send_text",
    ],
  ] as const) {
    expect(readReply(await answer(line)), line).toEqual({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
  }
});

// Each agent may use only the readers in its settings.
test("a tool of a reader that is not in use is unknown and asks nothing", async () => {
  const asked = fakeReader("messages", { "/v1/texts": example("texts") });
  const out = await exchange(
    `${request("tools/call", { name: "read_conversation", arguments: { conversation: 1 } })}\n`,
    [SERVER, "mcp", "calendar"],
  );
  expect(readReply(out).error?.message).toBe("Unknown tool: read_conversation");
  expect(asked).toEqual([]);
});

test("a notification, an empty line and an answer to nothing get no answer", async () => {
  expect(
    await exchange(
      [
        '{"jsonrpc":"2.0","method":"notifications/initialized"}',
        '{"jsonrpc":"2.0","method":"tools/list"}',
        "",
        '{"jsonrpc":"2.0","id":4,"result":{}}',
        '{"jsonrpc":"2.0","id":4,"error":{"code":1,"message":"no"}}',
        '[{"jsonrpc":"2.0","method":"notifications/initialized"}]',
        "",
      ].join("\n"),
    ),
  ).toBe("");
});

test("several messages in a list get their answers in a list", async () => {
  fakeReader("calendar", { "/v1/calendars": example("calendars") });
  expect(
    JSON.parse(
      await answer(
        '[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","method":"notifications/initialized"},{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_calendars","arguments":{}}},{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_reminders","arguments":{}}}]',
      ),
    ),
  ).toMatchObject([
    { jsonrpc: "2.0", id: 1, result: {} },
    { jsonrpc: "2.0", id: 3, result: { isError: true } },
    {
      jsonrpc: "2.0",
      id: 2,
      result: {
        isError: false,
        structuredContent: {
          calendars: [{ id: "calendar-1", name: "Work", account: "iCloud" }],
        },
      },
    },
  ]);
});

test("a message is whole however it arrives", async () => {
  // Longer than the server reads at once, and the last one without a line break.
  const long = JSON.stringify({ padding: "é".repeat(40_000) });
  const lines = [1, 2, 3].map(
    (id) => `{"jsonrpc":"2.0","id":${id},"method":"ping","params":${long}}`,
  );
  const out = await exchange(lines.join("\r\n"));
  expect(out.trimEnd().split("\n").sort()).toEqual(
    [1, 2, 3].map((id) => `{"jsonrpc":"2.0","id":${id},"result":{}}`),
  );
});

test("numbers may be written with a fraction of zero", async () => {
  const asked = fakeReader("messages", { "/v1/texts": example("texts") });
  await exchange(
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_conversation","arguments":{"conversation":1.0,"limit":2e1}}}\n',
  );
  expect(asked).toEqual([
    "GET /v1/texts?filtered=false&limit=20&conversation=1",
  ]);
});

test("arguments in another form are refused before a reader is asked", async () => {
  const asked = [
    fakeReader("calendar", {
      "/v1/calendars": example("calendars"),
      "/v1/events": example("events"),
    }),
    fakeReader("reminders", { "/v1/reminders": example("reminders") }),
    fakeReader("contacts", { "/v1/names": example("names") }),
    fakeReader("messages", {
      "/v1/conversations": example("conversations"),
      "/v1/texts": example("texts"),
    }),
  ];
  for (const [name, given] of [
    ["list_calendars", { extra: 1 }],
    ...[
      "list_calendars",
      "read_events",
      "list_reminders",
      "find_contact_names",
      "list_conversations",
      "read_conversation",
    ].flatMap((name) =>
      [null, [], "", 7].map((given) => [name, given] as const),
    ),
  ] as const) {
    const { result } = await ask("tools/call", { name, arguments: given });
    expect(result, `${name} ${JSON.stringify(given)}`).toMatchObject({
      isError: true,
      content: [{ text: matching(/arguments/) }],
    });
  }
  expect(asked).toEqual([[], [], [], []]);
  // An app may leave them out.
  expect(
    (await ask("tools/call", { name: "list_calendars" })).result,
  ).toMatchObject({ isError: false });
});

/** What the server printed for each id. */
const byId = (out: string) =>
  new Map(
    out
      .trimEnd()
      .split("\n")
      .map((line) => [readReply(line).id, line]),
  );

const tool = (name: string) => ["tools/call", { name, arguments: {} }] as const;

test("a slow reader holds up no other", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  fakeReader("calendar", {
    "/v1/calendars": () => promise.then(() => example("calendars")()),
  });
  fakeReader("reminders", { "/v1/reminders": example("reminders") });
  const server = startServer();
  // An agent may ask for many things at once.
  const slow = Array.from({ length: 40 }, () => tool("list_calendars"));
  await server.write(messages(...slow, tool("list_reminders")));
  const early = await server.until("Bring the form");
  expect(byId(early).has(1)).toBe(false);
  resolve();
  await server.until("iCloud");
  expect((await server.end()).code).toBe(0);
});

test("a cancelled call stops waiting on the reader", async () => {
  for (const folder of [paths().run, paths().bin]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  fs.writeFileSync(paths().binary("calendar"), "made up");
  const closed = Promise.withResolvers<void>();
  const connected = Promise.withResolvers<void>();
  listeners.push(
    Bun.listen({
      unix: paths().socket("calendar"),
      socket: {
        data: () => connected.resolve(),
        close: () => closed.resolve(),
      },
    }),
  );
  const server = startServer();
  await server.write(messages(tool("list_calendars")));
  await connected.promise;
  await server.write(
    `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } })}\n`,
  );
  await closed.promise;
  const ended = await server.end();
  expect(ended.code).toBe(0);
  expect(byId(ended.out).has(1)).toBe(false);
});

const listeners: Array<{ stop: (now: boolean) => void }> = [];
afterEach(() => {
  for (const listener of listeners.splice(0)) listener.stop(true);
});

/** A calendar that sends `reply` as it is, and then closes the connection or
 * keeps it open. */
const calendarThatSends = (reply: string, then: "closes" | "stays") => {
  for (const folder of [paths().run, paths().bin]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  fs.writeFileSync(paths().binary("calendar"), "made up");
  listeners.push(
    Bun.listen({
      unix: paths().socket("calendar"),
      socket: {
        data: (socket) => {
          socket.write(reply);
          if (then === "closes") socket.end();
        },
      },
    }),
  );
};

const BODY = '{"version":1,"calendars":[]}';
const whole = `HTTP/1.1 200 OK\r\nContent-Length: ${BODY.length}\r\n\r\n${BODY}`;

const calendars = async () =>
  byId(await exchange(messages(tool("list_calendars")))).get(1);

test("a whole reply is enough, also when the reader keeps the connection open", async () => {
  calendarThatSends(whole, "stays");
  expect(await calendars()).toContain('"structuredContent":{"calendars":[]}');
});

test("a reply that breaks off is a failure", async () => {
  for (const reply of [
    whole.slice(0, -1),
    whole.slice(0, 20),
    // Nothing says whether there would be more.
    `HTTP/1.1 200 OK\r\n\r\n${BODY}`,
    "",
  ]) {
    calendarThatSends(reply, "closes");
    expect(await calendars(), reply).toContain(
      "The Calendar reader did not answer. Nothing was read.",
    );
    listeners.splice(0).forEach((listener) => listener.stop(true));
    fs.rmSync(paths().socket("calendar"), { force: true });
  }
});

// The finished server waits a minute, so this is the same code with a second.
test("a silent reader is a failure once the server has waited long enough", async () => {
  calendarThatSends(whole.slice(0, -1), "stays");
  const server = startServer([REHEARSAL], { REHEARSE: "mcp" });
  await server.write(messages(tool("list_calendars")));
  expect(byId((await server.end()).out).get(1)).toContain(
    "The Calendar reader runs, but it gave no answer within 1 seconds. Nothing was read.",
  );
});
