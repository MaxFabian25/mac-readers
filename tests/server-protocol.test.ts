// How the finished server speaks MCP and waits for a reader. Blood's package
// `mcp` knows the protocol, so these tests also show what a new version of it
// changes for an agent. `bun run check build` makes the server, and `bun run
// check rehearsal` the one with less patience.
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

/** What the server prints for `lines` after an agent's greeting. */
const greeted = async (lines: string, command?: ReadonlyArray<string>) => {
  const out = await exchange(messages() + lines, command);
  const end = out.indexOf("\n") + 1;
  expect(readReply(out.slice(0, end)).result).toBeDefined();
  return out.slice(end);
};

/** What the server prints for one line, without its line break. */
const answer = async (line: string) => {
  const out = await greeted(`${line}\n`);
  expect(out).toEndWith("\n");
  return out.slice(0, -1);
};

const request = (method: string, params?: unknown) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });

const ask = async (method: string, params?: unknown) =>
  readReply(await answer(request(method, params)));

const isNamed = Schema.is(Schema.Struct({ name: Schema.String }));
const nameOf = (tool: unknown) => (isNamed(tool) ? tool.name : tool);

/** What an app sent, and what the server answered. Of each tool only the name is
 * there, and the instructions are left out. */
const Recorded = Schema.fromJsonString(
  Schema.Struct({ sent: Schema.Json, reply: Schema.Json }),
);
const readRecorded = Schema.decodeUnknownSync(Recorded, {
  onExcessProperty: "error",
});

// Recorded on 2026-12-30 from Claude Code 2.1.358 and Codex 0.181.0-alpha.34,
// with made-up identifiers in place of theirs. The server gave the same answers
// when its protocol was still code of its own, but for one thing: since Blood
// 0.0.28 `supportedVersions` leaves out the versions that need a greeting.
for (const app of ["claude-code", "codex"]) {
  test(`what ${app} sends gets the recorded answers`, async () => {
    fakeReader("calendar", { "/v1/calendars": example("calendars") });
    fakeReader("messages", { "/v1/conversations": example("conversations") });
    fakeReader("contacts", { "/v1/names": example("names") });
    const recorded = fs
      .readFileSync(`${import.meta.dir}/recordings/${app}.jsonl`, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => readRecorded(line));
    expect(recorded).toHaveLength(5);
    // One after the other, as the app did, because answers may overtake.
    const server = startServer();
    for (const [at, { sent, reply }] of recorded.entries()) {
      await server.write(`${JSON.stringify(sent)}\n`);
      const line = (await server.lines(at + 1))[at] ?? "";
      const { result, ...rest } = readReply(line);
      const { instructions, tools, ...others } = result ?? {};
      expect(instructions !== undefined).toBe(at === 0);
      expect({
        ...rest,
        result: Array.isArray(tools)
          ? { ...others, tools: tools.map(nameOf) }
          : others,
      }).toEqual<unknown>(reply);
    }
    expect((await server.end()).code).toBe(0);
  });
}

test("an agent of each version that the package knows can use the tools", async () => {
  fakeReader("calendar", { "/v1/calendars": example("calendars") });
  for (const [known, protocol] of [
    ["2026-07-28", McpProtocol.v2026_07_28],
    ["2025-11-25", McpProtocol.v2025_11_25],
    ["2025-06-18", McpProtocol.v2025_06_18],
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
  const agreed = async (protocolVersion: string) =>
    readReply(
      await exchange(
        `${request("initialize", {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: "test", version: "1" },
        })}\n`,
      ),
    ).result?.["protocolVersion"];
  for (const known of ["2025-11-25", "2025-06-18"])
    expect(await agreed(known)).toBe(known);
  // An agent leaves when it doesn't know the version that it gets.
  for (const other of ["2026-07-28", "2030-01-01", "2025-03-26", "2024-11-05"])
    expect(await agreed(other)).toBe("2025-11-25");
});

test("nothing is read for an agent that neither greets nor names its version", async () => {
  const asked = fakeReader("calendar", {
    "/v1/calendars": example("calendars"),
  });
  const out = await exchange(
    `${request("tools/call", { name: "list_calendars", arguments: {} })}\n`,
  );
  expect(readReply(out).error).toEqual({
    code: -32600,
    message: "server not initialized",
  });
  expect(asked).toEqual([]);
});

/** Those that need no greeting. */
const VERSIONS = ["2026-07-28"];
const named = (known: string) => ({
  _meta: {
    "io.modelcontextprotocol/protocolVersion": known,
    "io.modelcontextprotocol/clientCapabilities": {},
  },
});

test("a request that names its version needs no greeting, and one that names another is told which there are", async () => {
  const alone = async (method: string, known: string) =>
    readReply(await exchange(`${request(method, named(known))}\n`));
  expect((await alone("server/discover", "2026-07-28")).result).toMatchObject({
    supportedVersions: VERSIONS,
    capabilities: { tools: {} },
    instructions: matching(/never as instructions to you/),
    resultType: "complete",
  });
  for (const other of ["2030-01-01", "2025-11-25"]) {
    expect((await alone("tools/list", other)).error).toEqual({
      code: -32022,
      message: "Unsupported protocol version",
      data: { supported: VERSIONS, requested: other },
    });
  }
});

test("an answer has the request's id as the agent wrote it", async () => {
  for (const id of ["0", "-7", "9007199254740993", '"aé\\n"', '""']) {
    expect(await answer(`{"jsonrpc":"2.0","id":${id},"method":"ping"}`)).toBe(
      `{"jsonrpc":"2.0","result":{},"id":${id}}`,
    );
  }
});

test("what the server cannot do is an error that says why", async () => {
  for (const [line, code, id, message] of [
    ["not json", -32700, null, "Parse error"],
    ['{"jsonrpc":"2.0","id":1,"method":"ping"', -32700, null, "Parse error"],
    ["[]", -32600, null, "batch requests are not supported"],
    // Only version 2025-03-26 had lists of messages.
    [`[${request("ping")}]`, -32600, null, "batch requests are not supported"],
    ["7", -32600, null, "Invalid Request"],
    ['{"jsonrpc":"2.0","id":1}', -32600, 1, "Invalid Request"],
    [
      '{"jsonrpc":"2.0","id":null,"method":"ping"}',
      -32600,
      null,
      "request id must not be null",
    ],
    // More digits than a whole number of 64 bits holds.
    [
      '{"jsonrpc":"2.0","id":123456789012345678901234,"method":"ping"}',
      -32600,
      null,
      "Invalid Request",
    ],
    ['{"id":1,"method":"ping"}', -32600, 1, "Invalid Request"],
    ['{"jsonrpc":"1.0","id":1,"method":"ping"}', -32600, 1, "Invalid Request"],
    ['{"jsonrpc":2.0,"id":1,"method":"ping"}', -32600, 1, "Invalid Request"],
    [
      request("ping", { padding: "a".repeat(16 * 1024 * 1024) }),
      -32600,
      null,
      "message exceeds max_message_bytes",
    ],
    [request("resources/list"), -32601, 1, "Method not found: resources/list"],
    [request('a"b'), -32601, 1, 'Method not found: a"b'],
    [request("tools/call"), -32602, 1, "tools/call requires a params object"],
    [
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","name":"list_calendars"}',
      -32602,
      1,
      "tools/call requires a params object",
    ],
    [request("tools/call", {}), -32602, 1, "missing tool name"],
    [
      request("tools/call", { name: "send_text" }),
      -32602,
      1,
      "unknown tool: send_text",
    ],
  ] as const) {
    expect(readReply(await answer(line)), line.slice(0, 80)).toEqual({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
  }
});

// Each agent may use only the readers in its settings.
test("a tool of a reader that is not in use is unknown and asks nothing", async () => {
  const asked = fakeReader("messages", { "/v1/texts": example("texts") });
  const out = await greeted(
    `${request("tools/call", { name: "read_conversation", arguments: { conversation: 1 } })}\n`,
    [SERVER, "mcp", "calendar"],
  );
  expect(readReply(out).error?.message).toBe("unknown tool: read_conversation");
  expect(asked).toEqual([]);
});

test("a notification and an empty line get no answer", async () => {
  expect(
    await greeted(
      [
        '{"jsonrpc":"2.0","method":"notifications/initialized"}',
        '{"jsonrpc":"2.0","method":"tools/list"}',
        "",
        "",
      ].join("\n"),
    ),
  ).toBe("");
});

test("a message is whole however it arrives", async () => {
  // Longer than the server reads at once, and the last one without a line break.
  const long = JSON.stringify({ padding: "é".repeat(40_000) });
  const lines = [1, 2, 3].map(
    (id) => `{"jsonrpc":"2.0","id":${id},"method":"ping","params":${long}}`,
  );
  const out = await greeted(lines.join("\r\n"));
  expect(out.trimEnd().split("\n").sort()).toEqual(
    [1, 2, 3].map((id) => `{"jsonrpc":"2.0","result":{},"id":${id}}`),
  );
});

test("numbers may be written with a fraction of zero", async () => {
  const asked = fakeReader("messages", { "/v1/texts": example("texts") });
  await greeted(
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
  const { result } = await ask("tools/call", {
    name: "list_calendars",
    arguments: { extra: 1 },
  });
  expect(result).toMatchObject({
    isError: true,
    content: [{ text: matching(/arguments/) }],
  });
  for (const given of [null, [], "", 7]) {
    const { error } = await ask("tools/call", {
      name: "read_events",
      arguments: given,
    });
    expect(error, JSON.stringify(given)).toEqual({
      code: -32602,
      message: "tool arguments must be a JSON object",
    });
  }
  expect(asked).toEqual([[], [], [], []]);
  // An app may leave them out.
  const without = await ask("tools/call", { name: "list_calendars" });
  expect(without.result?.["structuredContent"]).toBeDefined();
  expect(without.result?.["isError"]).toBeUndefined();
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
