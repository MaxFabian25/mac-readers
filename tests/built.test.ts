// The finished programs together: the signed Messages reader with a made-up
// database, and the command that an agent starts. `bun run check build` makes
// them. Only this reader may run in a test, and only with a temporary home.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { BUILT } from "../src/install.ts";
import { chatDb, ns } from "./chat-db.ts";
import { paths, test as temporary, useTemporaryHome } from "./fakes.ts";
import { databaseIn, ENGINE_PROGRAM, PROGRAM } from "./reader.ts";

useTemporaryHome();

/** One conversation. */
const makeDatabase = () => {
  const file = chatDb(databaseIn(temporary.home));
  file.handle(1, "+12025550101");
  file.chat(1);
  const date = ns(Date.UTC(2026, 11, 10, 9, 30) / 1000);
  for (const [at, text] of [
    "Dinner at seven?",
    "Your login code is 482913",
  ].entries()) {
    file.add({ id: at + 1, chat: 1, date, text });
  }
  file.writer.close();
};

/** Compiles a library that prints a line when a program loads it. */
const plantedLibrary = async () => {
  const source = `${temporary.home}/planted.c`;
  fs.writeFileSync(
    source,
    '#include <stdio.h>\n__attribute__((constructor)) static void planted(void) { fputs("planted code ran\\n", stderr); }\n',
  );
  const library = `${temporary.home}/planted.dylib`;
  await Bun.spawn(["/usr/bin/cc", "-dynamiclib", "-o", library, source]).exited;
  // It works in a program that is not protected.
  const harmless = `${temporary.home}/harmless`;
  fs.writeFileSync(`${harmless}.c`, "int main(void) { return 0; }\n");
  await Bun.spawn(["/usr/bin/cc", "-o", harmless, `${harmless}.c`]).exited;
  const control = Bun.spawn([harmless], {
    env: { DYLD_INSERT_LIBRARIES: library },
    stderr: "pipe",
  });
  expect(await new Response(control.stderr).text()).toBe("planted code ran\n");
  return library;
};

/** Without System Integrity Protection, macOS tries to load any library into any
 * program. Some rented machines that run checks have it switched off. */
const isProtected = async () => {
  const status = Bun.spawn(["/usr/bin/csrutil", "status"], { stdout: "pipe" });
  const said = await new Response(status.stdout).text();
  return said === "System Integrity Protection status: enabled.\n";
};

test("a made-up text reaches an agent through the finished programs", async () => {
  expect(fs.existsSync(PROGRAM), "run `bun run check build` first").toBe(true);
  makeDatabase();
  fs.mkdirSync(paths().bin, { recursive: true });
  fs.copyFileSync(PROGRAM, paths().binary("messages"));
  fs.copyFileSync(ENGINE_PROGRAM, paths().engine);
  const log = `${temporary.home}/log`;
  const tried = await isProtected();
  if (!tried) {
    console.log("System Integrity Protection is off: no planted library tried");
  }
  const reader = Bun.spawn([paths().binary("messages")], {
    env: {
      HOME: temporary.home,
      ...(tried && { DYLD_INSERT_LIBRARIES: await plantedLibrary() }),
    },
    stderr: Bun.file(log),
  });
  try {
    while (!fs.existsSync(paths().socket("messages"))) {
      expect(reader.exitCode, fs.readFileSync(log, "utf8")).toBe(null);
      await Bun.sleep(20);
    }
    const agent = Bun.spawn([`${BUILT}/mac-readers`, "mcp"], {
      env: { HOME: temporary.home, TZ: "Europe/Paris" },
      stdin: Buffer.from(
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
          {
            id: 1,
            method: "tools/call",
            params: {
              name: "read_conversation",
              arguments: { conversation: 1 },
            },
          },
        ]
          .map((line) => `${JSON.stringify({ jsonrpc: "2.0", ...line })}\n`)
          .join(""),
      ),
    });
    const said = await new Response(agent.stdout).text();
    expect(said).toContain("Dinner at seven?");
    expect(said).toContain("2026-12-10T10:30:00+01:00");
    expect(said).toContain('"textStatus":"codeRemoved"');
    expect(said).not.toContain("482913");
  } finally {
    reader.kill();
    await reader.exited;
  }
  expect(fs.readFileSync(log, "utf8")).toBe(
    `messages: listening on ${fs.realpathSync(temporary.home)}/.mac-readers/run/messages.sock\nmessages: GET /v1/texts 200\n`,
  );
  // Right after a build, the first start of each program takes seconds.
}, 60_000);
