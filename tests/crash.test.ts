// What the compiled command and the Messages reader do when they crash. macOS
// writes a report of its own about each crash to
// ~/Library/Logs/DiagnosticReports, so this is the only file that crashes
// anything, and it does so four times.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { compile } from "../src/install.ts";
import { chatDb } from "./chat-db.ts";
import {
  fakeReader,
  run,
  test as temporary,
  useTemporaryHome,
} from "./fakes.ts";
import { databaseIn, startReader } from "./reader.ts";

useTemporaryHome();

const HELLO = {
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
};

/** Makes a stand-in for curl, the program that Bun sends its reports with. */
const standIn = () => {
  const folder = `${temporary.home}/path`;
  const called = `${temporary.home}/curl-ran`;
  fs.rmSync(called, { force: true });
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(`${folder}/curl`, `#!/bin/sh\n: > "${called}"\n`, {
    mode: 0o755,
  });
  /** Bun starts curl as it ends and does not wait for it. */
  const ranWithin = async (seconds: number) => {
    for (let left = seconds * 20; left > 0 && !fs.existsSync(called); left--) {
      await Bun.sleep(50);
    }
    return fs.existsSync(called);
  };
  return { folder, ranWithin };
};

/** Compiles and starts a program, crashes it once it has printed something,
 * and says whether it then started curl within `seconds`. The stand-in for curl
 * is the only program it can find. */
const reportsCrash = async (
  seconds: number,
  source?: string,
  ...args: ReadonlyArray<string>
) => {
  const program = `${temporary.home}/program`;
  await run(compile(program, source));
  const { folder, ranWithin } = standIn();
  const ran = Bun.spawn([program, ...args], {
    env: { HOME: temporary.home, PATH: folder },
    stdin: "pipe",
    stderr: "ignore",
  });
  await ran.stdin.write(`${JSON.stringify(HELLO)}\n`);
  await ran.stdin.flush();
  await ran.stdout.getReader().read();
  ran.kill("SIGSEGV");
  await ran.exited;
  return ranWithin(seconds);
};

test("the command reports no crash to anyone", async () => {
  fakeReader("calendar", {});
  // Without the setting, Bun does report one, so the stand-in is in its way.
  const other = `${temporary.home}/other.ts`;
  fs.writeFileSync(other, 'console.log("up"); setInterval(() => {}, 1000);');
  expect(await reportsCrash(20, other)).toBe(true);
  expect(await reportsCrash(3, undefined, "mcp")).toBe(false);
}, 60_000);

// The setting that makes Bun report is on here, because the reader must not
// depend on a setting: the part of Bun that starts programs is not in it.
test("the Messages reader reports no crash, before its sandbox or after it read a text", async () => {
  const file = chatDb(databaseIn(temporary.home));
  file.handle(1, "+12025550101");
  file.chat(1);
  file.add({ id: 1, chat: 1, text: "A made-up dinner" });
  const { folder, ranWithin } = standIn();
  const env = { PATH: folder, BUN_ENABLE_CRASH_REPORTING: "1" };
  {
    // Bun stops itself when it does not understand this one, before it runs any
    // of the reader.
    await using reader = startReader({
      env: { ...env, BUN_INTERNAL_WEBVIEW_HOST: "made up" },
    });
    expect(await reader.starts()).toBe(false);
    expect(reader.child.signalCode).toBe("SIGABRT");
    expect(await ranWithin(3)).toBe(false);
  }
  await using reader = startReader({ env });
  expect(await reader.starts()).toBe(true);
  const { body } = await reader.get("/v1/texts?conversation=1");
  expect(body.texts?.[0]?.text).toBe("A made-up dinner");
  reader.child.kill("SIGSEGV");
  await reader.child.exited;
  expect(await ranWithin(3)).toBe(false);
  expect(reader.log()).not.toContain("made-up");
}, 60_000);
