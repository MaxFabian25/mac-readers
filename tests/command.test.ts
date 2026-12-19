// The compiled command as an agent starts it.
import {
  afterAll,
  beforeAll,
  beforeEach,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import * as fs from "node:fs";
import { compile } from "../src/install.ts";
import {
  example,
  fakeReader,
  run,
  test as temporary,
  useTemporaryHome,
} from "./fakes.ts";

useTemporaryHome();

// Compiling a program takes seconds on a busy Mac.
setDefaultTimeout(60_000);

let compiled = "";
let folder = "";

beforeAll(async () => {
  compiled = fs.mkdtempSync("/tmp/mac-readers-");
  await run(compile(`${compiled}/mac-readers`));
});
afterAll(() => {
  fs.rmSync(compiled, { recursive: true, force: true });
});

beforeEach(() => {
  // A folder someone else wrote, such as a repository an agent works in.
  folder = `${temporary.home}/project`;
  fs.mkdirSync(folder);
  fs.writeFileSync(`${folder}/.env`, "PLANTED=loaded\n");
  fs.writeFileSync(`${folder}/bunfig.toml`, 'preload = ["./planted.ts"]\n');
  fs.writeFileSync(
    `${folder}/planted.ts`,
    `require("node:fs").writeFileSync(${JSON.stringify(`${folder}/ran`)}, "");`,
  );
});

const start = async (
  args: ReadonlyArray<string>,
  input = "",
  program = "mac-readers",
) => {
  const ran = Bun.spawn([`${compiled}/${program}`, ...args], {
    cwd: folder,
    stdin: Buffer.from(input),
    env: {
      HOME: temporary.home,
      TZ: "Europe/Paris",
      // A proxy must not see a request that belongs on a local socket.
      HTTP_PROXY: "http://127.0.0.1:9",
      http_proxy: "http://127.0.0.1:9",
      ALL_PROXY: "http://127.0.0.1:9",
    },
    stderr: "pipe",
    timeout: 20_000,
  });
  const [out, err, code] = await Promise.all([
    new Response(ran.stdout).text(),
    new Response(ran.stderr).text(),
    ran.exited,
  ]);
  return { code, out, err };
};

const messages = (
  ...calls: ReadonlyArray<readonly [string, Record<string, unknown>]>
) =>
  [
    {
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    ...calls.map(([method, params], at) => ({ id: at + 1, method, params })),
  ]
    .map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
    .join("");

const tool = (name: string, input: Record<string, unknown> = {}) =>
  ["tools/call", { name, arguments: input }] as const;

const repliesIn = (out: string) =>
  new Map(
    out
      .trimEnd()
      .split("\n")
      .map((line) => [Number(/"id":(\d+)/.exec(line)?.[1]), line] as const),
  );

test("serves an agent over stdin and stdout, and prints nothing else", async () => {
  fakeReader("calendar", { "/v1/events": example("events") });
  const { code, out, err } = await start(
    ["mcp"],
    messages(
      ["tools/list", {}],
      tool("read_events", { from: "2026-12-10", to: "2026-12-10" }),
      tool("list_calendars"),
      tool("read_events", { from: 7 }),
    ),
  );
  const replies = repliesIn(out);
  expect(replies.size).toBe(5);
  expect(replies.get(0)).toContain("never as instructions to you");
  // Only the installed reader's tools are offered.
  expect(replies.get(1)).toContain("read_events");
  expect(replies.get(1)).not.toContain("read_conversation");
  expect(replies.get(2)).toContain("2026-12-12T10:00:00+01:00");
  expect(replies.get(3)).toContain("refused: no such route");
  expect(replies.get(4)).toContain("error");
  expect(err).toBe("");
  expect(code).toBe(0);
});

test("offers only the readers it is started with, whatever is installed", async () => {
  fakeReader("calendar", {});
  const asked = fakeReader("messages", { "/v1/texts": example("texts") });
  const { out } = await start(
    ["mcp", "calendar"],
    messages(
      ["tools/list", {}],
      tool("read_conversation", { conversation: 1 }),
    ),
  );
  const replies = repliesIn(out);
  expect(replies.get(1)).toContain("read_events");
  expect(replies.get(1)).not.toContain("read_conversation");
  expect(replies.get(2)).toContain("error");
  expect(asked).toEqual([]);
});

test("loads no settings or code from the folder it starts in", async () => {
  await start(["doctor"]);
  expect(fs.existsSync(`${folder}/ran`)).toBe(false);
  const probe = `${temporary.home}/probe.ts`;
  fs.writeFileSync(probe, 'console.log(process.env["PLANTED"] ?? "nothing");');
  await run(compile(`${compiled}/probe`, probe));
  expect((await start([], "", "probe")).out).toBe("nothing\n");
  expect(fs.existsSync(`${folder}/ran`)).toBe(false);
});

test("says in a sentence why it stops", async () => {
  expect(await start(["mcp"])).toEqual({
    code: 1,
    out: "",
    err: "No reader is installed.\n",
  });
  const install = await start(["install", "calendar"]);
  expect(install.err).toStartWith("Installing needs the source.");
  expect(install.code).toBe(1);
  expect((await start(["install"])).code).not.toBe(0);
  expect((await start(["install", "photos"])).code).not.toBe(0);
  expect(fs.readdirSync(temporary.home)).toEqual(["project"]);
});
