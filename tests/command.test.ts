// The installed command. blood/server is the program with that name, and it hands
// everything but `mcp` to the one made with Bun, which is beside it.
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
import { READERS } from "../src/readers.ts";
import { SERVER } from "./agent.ts";
import {
  example,
  fakeHealth,
  fakeReader,
  messages,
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
  fs.copyFileSync(SERVER, `${compiled}/mac-readers`);
  await run(compile(`${compiled}/mac-readers-setup`));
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
  program = `${compiled}/mac-readers`,
) => {
  const ran = Bun.spawn([program, ...args], {
    cwd: folder,
    stdin: Buffer.from(input),
    env: {
      HOME: temporary.home,
      TZ: "Europe/Paris",
      GIVEN: "by the user",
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
  return { code, out, err, pid: ran.pid };
};

test("serves an agent over stdin and stdout, and prints nothing else", async () => {
  fakeReader("calendar", { "/v1/calendars": example("calendars") });
  const { code, out, err } = await start(
    ["mcp"],
    messages(["tools/call", { name: "list_calendars", arguments: {} }]),
  );
  expect(out.trimEnd().split("\n")).toHaveLength(2);
  expect(out).toContain("never as instructions to you");
  expect(out).toContain('"structuredContent":{"calendars":[{');
  expect(err).toBe("");
  expect(code).toBe(0);
});

/** Puts a program beside the command that says what it was started with. */
const pairWithEcho = () => {
  const folder = `${temporary.home}/pair`;
  fs.mkdirSync(folder);
  fs.copyFileSync(SERVER, `${folder}/mac-readers`);
  fs.writeFileSync(
    `${folder}/mac-readers-setup`,
    '#!/bin/sh\nprintf "<%s>" "$$" "$GIVEN" "$@"\ncat\nexit 7\n',
    { mode: 0o755 },
  );
  return `${folder}/mac-readers`;
};

test("becomes the program beside it for every other command, with the same words", async () => {
  const program = pairWithEcho();
  const link = `${temporary.home}/link`;
  fs.symlinkSync(program, link);
  const long = "é".repeat(5_000);
  for (const [started, words] of [
    [program, []],
    [program, ["doctor"]],
    [program, ["install", "", "two words", "a\nb", long, "mcp"]],
    [program, ["--help"]],
    [link, ["mcp2"]],
  ] as const) {
    const { code, out, err, pid } = await start(words, "typed", started);
    expect(out).toBe(
      `${[String(pid), "by the user", ...words].map((word) => `<${word}>`).join("")}typed`,
    );
    expect(err).toBe("");
    expect(code).toBe(7);
  }
});

test("a path that macOS cuts starts nothing", async () => {
  fs.copyFileSync(SERVER, `${folder}/mac-readers`);
  // Cut off, the path names the folder that the agent works in.
  fs.writeFileSync(`${folder}-setup`, "#!/bin/sh\necho planted\n", {
    mode: 0o755,
  });
  const long = `${"./".repeat(500)}mac-readers`;
  expect(await start(["doctor"], "", long)).toMatchObject({
    out: "",
    err: "This program cannot find its own folder. Start it by its full path.\n",
    code: 1,
  });
});

test("asks the readers of this Mac also when a proxy is set", async () => {
  for (const reader of READERS) fakeHealth(reader, "granted");
  expect((await start(["doctor"])).out).toStartWith(
    "Calendar: works\nReminders: works\nContacts: works\nMessages: works\n",
  );
});

test("loads no settings or code from the folder it starts in", async () => {
  await start(["doctor"]);
  await start(["mcp", "calendar"]);
  expect(fs.existsSync(`${folder}/ran`)).toBe(false);
  const probe = `${temporary.home}/probe.ts`;
  fs.writeFileSync(probe, 'console.log(process.env["PLANTED"] ?? "nothing");');
  await run(compile(`${compiled}/probe`, probe));
  expect((await start([], "", `${compiled}/probe`)).out).toBe("nothing\n");
  expect(fs.existsSync(`${folder}/ran`)).toBe(false);
});

test("says in a sentence why it stops", async () => {
  const alone = pairWithEcho();
  fs.rmSync(`${alone}-setup`);
  for (const [words, program, err] of [
    [["mcp"], undefined, "No reader is installed.\n"],
    [["mcp", "calendar", "photos"], undefined, '"photos" is not a reader. '],
    [["mcp", "--help"], undefined, '"--help" is not a reader. '],
    [
      ["doctor"],
      alone,
      `${fs.realpathSync(alone)}-setup did not start (os error 2). Installing mac-readers again puts it back.\n`,
    ],
  ] as const) {
    const said = await start(words, "", program);
    expect(said.err).toStartWith(err);
    expect(said.err).toEndWith(".\n");
    expect(said.out).toBe("");
    expect(said.code).toBe(1);
  }
  const install = await start(["install", "calendar"]);
  expect(install.err).toStartWith("Installing needs the source.");
  expect(install.code).toBe(1);
  expect((await start(["install"])).code).not.toBe(0);
  expect((await start(["install", "photos"])).code).not.toBe(0);
  expect(fs.readdirSync(temporary.home).sort()).toEqual(["pair", "project"]);
});
