// What the compiled command does when it crashes. macOS writes a report of its
// own about each crash to ~/Library/Logs/DiagnosticReports, so only this file
// crashes anything, twice.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { compile } from "../src/install.ts";
import {
  fakeReader,
  messages,
  run,
  test as temporary,
  useTemporaryHome,
} from "./fakes.ts";

useTemporaryHome();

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
  await ran.stdin.write(messages());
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
