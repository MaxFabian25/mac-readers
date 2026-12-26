// The finished, signed Messages reader, with a temporary folder as its home and
// a made-up database in it: the gate, which macOS gives Full Disk Access, and the
// engine that it starts. These tests ask what the two really do, and not what
// their source says.
import { beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { closed, macosLets, makeHome, Protection } from "../src/protection.ts";
import { PINNED_BUN } from "../src/install.ts";
import { ENGINE, labelOf } from "../src/readers.ts";
import { chatDb, DAY, ns } from "./chat-db.ts";
import type { ChatDb } from "./chat-db.ts";
import { test as temporary, useTemporaryHome } from "./fakes.ts";
import {
  databaseIn,
  ends,
  ENGINE_PROGRAM,
  output,
  PROGRAM,
  request,
  send,
  startReader,
} from "./reader.ts";

useTemporaryHome();

const SECRET = "The made-up dinner is at seven";

let file: ChatDb;
beforeEach(() => {
  file = chatDb(databaseIn(temporary.home));
  file.handle(1, "+12025550101");
  file.chat(1, { name: "Made-up group" });
  file.add({ id: 1, chat: 1, date: ns(DAY), text: SECRET });
});

describe("the program", () => {
  test("holds every protection that the installer asks for", async () => {
    await Effect.runPromise(
      Effect.flatMap(Protection, ({ check }) => check(PROGRAM)).pipe(
        Effect.provide(
          Protection.layer.pipe(
            Layer.provide(
              Layer.merge(BunServices.layer, FetchHttpClient.layer),
            ),
          ),
        ),
      ),
    );
  }, 60_000);

  // macOS also says no when it does not know an operation or a file.
  test("is asked only what a program without a sandbox may do", async () => {
    const refused = await Effect.runPromise(
      makeHome.pipe(
        Effect.map((home) => {
          fs.writeFileSync(`${databaseIn(home)}-journal`, "");
          const lets = macosLets();
          return closed(home).filter(
            (question) => lets(process.pid, question) !== true,
          );
        }),
        Effect.scoped,
        Effect.provide(BunServices.layer),
      ),
    );
    expect(refused).toEqual([]);
  });

  // Whoever starts a program chooses these, and Bun obeys the named settings, and
  // files in its folder, before any code of the engine runs. The engine has the
  // five open files that it needs, and those that it opened itself.
  test("hands its engine no argument, setting, folder or open file of its own", async () => {
    const settings = [
      "BUN_BE_BUN",
      "BUN_OPTIONS",
      "BUN_INSPECT",
      "BUN_INSPECT_CONNECT_TO",
      "BUN_INSPECT_PRELOAD",
      "BUN_JSC_configFile",
      "BUN_JSC_dumpOptions",
      "BUN_JSC_functionOverrides",
      "BUN_JSC_useDollarVM",
      "BUN_JSC_useSamplingProfiler",
      "BUN_JSC_logGC",
      "BUN_AOT_ORDER_OUT",
      "BUN_AOT_VERBOSE",
      "BUN_BYTECODE_ORDER_OUT",
      "BUN_FFI_IMPORT",
      "BUN_TCC_OPTIONS",
      "BUN_TMPDIR",
      "JSC_PROFILER_PATH",
      "MIMALLOC_VERBOSE",
      "NODE_CHANNEL_FD",
      "NODE_COMPILE_CACHE",
      "NODE_DEBUG",
      "NODE_OPTIONS",
      "NODE_PATH",
      "NODE_REDIRECT_WARNINGS",
      "NODE_V8_COVERAGE",
      "SQLITE_AUTO_TRACE",
      "SQLITE_ENABLE_LOGGING",
      "SQLITE_SQLLOG_DIR",
      "MallocStackLogging",
      "OS_ACTIVITY_DT_MODE",
      "MADE_UP",
    ];
    // The shell opens the file under a number that no program expects.
    await using reader = startReader({
      env: Object.fromEntries(settings.map((name) => [name, "made-up"])),
      command: [
        "/bin/sh",
        "-c",
        'exec "$0" made-up 9<"$1"',
        PROGRAM,
        file.path,
      ],
    });
    expect(await reader.starts()).toBe(true);
    await reader.get("/v1/health");
    const engine = String(await reader.engine());
    expect(
      await output("/bin/ps", "-Eww", "-o", "command=", "-p", engine),
    ).toBe(ENGINE);
    const files = (pid: string) =>
      output("/usr/sbin/lsof", "-nP", "-a", "-p", pid, "-d", "cwd,0-99", "-Fn");
    expect(await files(String(reader.child.pid))).toContain(file.path);
    const names = (await files(engine)).match(/(?<=^n)\/.*$/gm);
    const home = fs.realpathSync(temporary.home);
    expect([...new Set(names)]).toEqual([
      "/",
      "/dev/null",
      `${home}/.mac-readers/run/messages.sock`,
      `${home}/log`,
    ]);
    // It leaves nothing else in the home.
    expect(fs.readdirSync(home).sort()).toEqual([
      ".mac-readers",
      "Library",
      "log",
      "output",
    ]);
  }, 20_000);

  test("does not start when macOS refuses its sandbox", async () => {
    // macOS refuses the engine's rules when the process already has others.
    await using reader = startReader({
      command: [
        "/usr/bin/sandbox-exec",
        "-p",
        "(version 1)(allow default)(deny file-write-xattr)",
        PROGRAM,
      ],
    });
    expect(await reader.starts()).toBe(false);
    // macOS writes a line of its own first.
    expect(reader.log()).toMatch(
      /^messages: will not start: macOS refused the sandbox: .*\nmessages: will not start: cannot start the engine: /m,
    );
    expect(reader.child.exitCode).toBe(1);
  }, 20_000);

  // Otherwise an old engine would go on answering, or launchd would take a gate
  // without an engine for a reader that runs.
  test("ends as a whole, whichever of the two ends", async () => {
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      await using reader = startReader();
      expect(await reader.starts()).toBe(true);
      expect((await reader.get("/v1/health")).status).toBe(200);
      const engine = await reader.engine();
      reader.child.kill(signal);
      expect(await ends(engine), signal).toBe(true);
    }
    await using reader = startReader();
    expect(await reader.starts()).toBe(true);
    process.kill(await reader.engine(), "SIGKILL");
    expect(await reader.child.exited).toBe(1);
    expect(reader.log()).toEndWith(
      "messages: the engine ended: signal: 9 (SIGKILL)\n",
    );
  }, 20_000);

  test("listens on its socket and nowhere else, also when Bun is told to open its debugger", async () => {
    await using reader = startReader();
    expect(await reader.starts()).toBe(true);
    const engine = await reader.engine();
    const open = (...kind: ReadonlyArray<string>) =>
      output(
        "/usr/sbin/lsof",
        "-nP",
        "-a",
        "-p",
        `${reader.child.pid},${engine}`,
        ...kind,
      );
    expect(await open("-i"), "an internet socket").toBe("");
    const sockets = (await open("-U")).split("\n");
    expect(sockets).toHaveLength(2);
    expect(sockets[1]).toEndWith("messages.sock");
    // Bun and Node open their debugger at this signal.
    process.kill(engine, "SIGUSR1");
    await Bun.sleep(500);
    expect(await open("-i"), "an internet socket").toBe("");
  }, 20_000);

  // macOS ties Full Disk Access to the bytes of the gate, which hold the hash of
  // the engine. So the same source must give the same engine again, also over an
  // older one and in another folder.
  test("has the same engine again when it is built again", async () => {
    const root = `${import.meta.dir}/..`;
    const copy = `${temporary.home}/copy`;
    fs.cpSync(`${root}/src`, `${copy}/src`, { recursive: true });
    fs.copyFileSync(`${root}/package.json`, `${copy}/package.json`);
    fs.symlinkSync(`${root}/node_modules`, `${copy}/node_modules`);
    const again = `${temporary.home}/again`;
    for (const folder of [root, copy]) {
      const build = Bun.spawn(
        [
          PINNED_BUN,
          "run",
          "--no-env-file",
          `${folder}/src/build-messages.ts`,
          again,
        ],
        { cwd: folder, stderr: "inherit" },
      );
      expect(await build.exited).toBe(0);
      await Bun.spawn(
        [
          "/usr/bin/codesign",
          "--force",
          "--sign",
          "-",
          "--identifier",
          `${labelOf("messages")}.engine`,
          "--options",
          "runtime",
          again,
        ],
        { stderr: "ignore" },
      ).exited;
      expect(
        fs.readFileSync(again).equals(fs.readFileSync(ENGINE_PROGRAM)),
        folder,
      ).toBe(true);
    }
  }, 60_000);
});

describe("its log", () => {
  test("holds known paths and nothing else of a request or a text", async () => {
    await using reader = startReader();
    expect(await reader.starts()).toBe(true);
    const listed = await reader.get("/v1/conversations?limit=1");
    expect(listed.body.conversations?.[0]?.groupName).toBe("Made-up group");
    const texts = await reader.get(
      "/v1/texts?conversation=1&since=2026-12-01T00:00:00Z",
    );
    expect(texts.body.texts?.[0]?.text).toBe(SECRET);
    for (const [line, status] of [
      ["GET /v1/texts?conversation=%2B12025550101", "400"],
      ["GET /v1/texts/Made-up%20Person", "404"],
      ["GET /Made-up-Person?handle=x", "404"],
      ["POST /v1/texts?conversation=1", "405"],
      // Bun knows no such method, and cannot read the last two at all.
      ["MADEUP /v1/texts", "405"],
      ["CONNECT /v1/texts", "405"],
      ["GET /v1/caf\u00e9", "400"],
      ["Hello from Made-up Person", "400"],
    ] as const) {
      const reply = await send(reader.socket, request(line));
      expect(reply, line).toStartWith(`HTTP/1.1 ${status} `);
    }
    const home = fs.realpathSync(temporary.home);
    expect(reader.log().trim().split("\n")).toEqual([
      `messages: listening on ${home}/.mac-readers/run/messages.sock`,
      "messages: GET /v1/conversations 200",
      "messages: GET /v1/texts 200",
      "messages: GET /v1/texts 400",
      "messages: unknown request 404",
      "messages: unknown request 404",
      "messages: unknown request 405",
      "messages: unknown request 405",
      "messages: unknown request 405",
      "messages: unknown request 400",
      "messages: unknown request 400",
    ]);
    expect(reader.output()).toBe("");
  }, 20_000);

  // SQLite is part of macOS there, and writes to the system log by itself.
  test("is its only one, also about a damaged database", async () => {
    file.damage();
    await using reader = startReader();
    expect(await reader.starts()).toBe(true);
    expect((await reader.get("/v1/conversations")).status).toBe(500);
    // Another program that reads the same file does show there.
    const other = `${temporary.home}/other.ts`;
    fs.writeFileSync(
      other,
      `import { Database } from "bun:sqlite";
const database = new Database(process.argv[2], { readonly: true });
try { database.query("SELECT 1 FROM chat").all(); } catch {}`,
    );
    const control = Bun.spawn([process.execPath, other, file.path]);
    await control.exited;
    const linesOf = (pid: number) =>
      output(
        "/usr/bin/log",
        "show",
        "--last",
        "1m",
        "--info",
        "--debug",
        "--style",
        "compact",
        "--predicate",
        `processID == ${pid} AND subsystem CONTAINS "sqlite"`,
      );
    // macOS writes these lines down a moment later.
    let shown = "";
    for (let left = 10; left > 0 && !shown.includes("secretname"); left--) {
      await Bun.sleep(500);
      shown = await linesOf(control.pid);
    }
    expect(shown).toContain("secretname");
    expect(await linesOf(await reader.engine())).not.toMatch(
      /sqlite|secretname/,
    );
  }, 60_000);
});

describe("in its sandbox", () => {
  // A database too large for SQLite's cache makes it want a temporary file. The
  // sandbox allows none, so the sort must stay in memory.
  test("a large database reads", async () => {
    const many = chatDb(`${temporary.home}/large.db`);
    many.writer.run("BEGIN");
    for (let chat = 1; chat <= 40; chat++) {
      many.handle(chat, `+1202555${String(chat).padStart(4, "0")}`);
      many.chat(chat, { handles: [chat] });
    }
    many.writer.run(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400000)
       INSERT INTO message (ROWID, text, handle_id, service, date)
       SELECT i, 'Made-up text ' || i, 1 + i % 40, 'iMessage', ? + (i * 7919 % 400000) FROM n`,
      [ns(DAY)],
    );
    many.writer.run(
      "INSERT INTO chat_message_join (chat_id, message_id) SELECT 1 + ROWID % 40, ROWID FROM message",
    );
    many.writer.run("COMMIT");
    fs.copyFileSync(many.path, file.path);
    await using reader = startReader();
    expect(await reader.starts()).toBe(true);
    const { body } = await reader.get("/v1/conversations");
    expect(body.conversations).toHaveLength(40);
    expect(body.conversations?.[0]?.unreadCount).toBe(10_000);
    const texts = await reader.get("/v1/texts?conversation=1&limit=200");
    expect(texts.body.texts).toHaveLength(200);
  }, 60_000);

  // With Full Disk Access it could open every file, so macOS must refuse it a
  // database that is only a link to another file.
  test("no file but the database opens", async () => {
    await using reader = startReader();
    expect(await reader.starts()).toBe(true);
    const access = async () => (await reader.get("/v1/health")).body.access;
    expect(await access()).toBe("granted");
    const elsewhere = `${temporary.home}/Library/elsewhere.db`;
    fs.renameSync(file.path, elsewhere);
    fs.symlinkSync(elsewhere, file.path);
    expect(await access()).toBe("denied");
    expect((await reader.get("/v1/conversations")).status).toBe(403);
    fs.rmSync(file.path);
    fs.renameSync(elsewhere, file.path);
    expect(await access()).toBe("granted");
  }, 20_000);

  // Messages keeps two files beside its database while it runs. Without them
  // SQLite cannot read it, because the sandbox lets it make none, and that is no
  // missing permission.
  test("a database without its side files is not called denied", async () => {
    file.writer.run("PRAGMA journal_mode = WAL");
    file.add({ id: 2, chat: 1 });
    await using reader = startReader();
    expect(await reader.starts()).toBe(true);
    expect((await reader.get("/v1/health")).body.access).toBe("granted");
    for (const suffix of ["-wal", "-shm"]) {
      fs.rmSync(`${file.path}${suffix}`);
    }
    for (const route of ["/v1/health", "/v1/conversations"]) {
      const { status, body } = await reader.get(route);
      expect(status, route).toBe(500);
      expect(body.detail, route).toContain("unable to open database file");
    }
  }, 20_000);

  test("a client that does not read its reply holds up nobody", async () => {
    for (let id = 2; id <= 201; id++) {
      file.add({ id, chat: 1, text: "🎉".repeat(4_000) });
    }
    await using reader = startReader();
    expect(await reader.starts()).toBe(true);
    const { promise, resolve } = Promise.withResolvers<void>();
    const stalled = await Bun.connect({
      unix: reader.socket,
      socket: {
        data: (socket) => {
          socket.pause();
          resolve();
        },
      },
    });
    stalled.write(request("GET /v1/texts?conversation=1&limit=200"));
    await promise;
    for (let left = 3; left > 0; left--) {
      expect((await reader.get("/v1/health")).status).toBe(200);
    }
    stalled.end();
  }, 20_000);
});
