// The finished programs together: the signed Messages reader with a made-up
// database, and the command that an agent starts. `bun run check build` makes
// them. Only this reader may run in a test, and only with a temporary home.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { BUILT } from "../src/install.ts";
import { paths, test as temporary, useTemporaryHome } from "./fakes.ts";

useTemporaryHome();

/** The tables the reader names, with one conversation in them. */
const makeDatabase = () => {
  const folder = `${temporary.home}/Library/Messages`;
  fs.mkdirSync(folder, { recursive: true });
  const schema = fs.readFileSync(
    `${import.meta.dir}/../crates/messages/tests/common/mod.rs`,
    "utf8",
  );
  const database = new Database(`${folder}/chat.db`);
  for (const [table] of schema.matchAll(/^CREATE TABLE [^;]*;/gm)) {
    database.run(table);
  }
  const at = (Date.UTC(2026, 11, 10, 9, 30) / 1000 - 978_307_200) * 1e9;
  database.run("INSERT INTO handle (id) VALUES ('+12025550101')");
  database.run("INSERT INTO chat (chat_identifier) VALUES ('+12025550101')");
  database.run("INSERT INTO chat_handle_join VALUES (1, 1)");
  for (const text of ["Dinner at seven?", "Your login code is 482913"]) {
    const { lastInsertRowid } = database.run(
      "INSERT INTO message (text, handle_id, service, date) VALUES (?, 1, 'iMessage', ?)",
      [text, at],
    );
    database.run(
      "INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, ?)",
      [lastInsertRowid],
    );
  }
  database.close();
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
  const program = `${BUILT}/mac-readers-messages`;
  expect(fs.existsSync(program), "run `bun run check build` first").toBe(true);
  makeDatabase();
  fs.mkdirSync(paths().bin, { recursive: true });
  fs.copyFileSync(program, paths().binary("messages"));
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
