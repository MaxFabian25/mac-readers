// Runs as a program of its own for messages-sandbox.test.ts, because a process
// that enters the sandbox never leaves. It tries what the Messages reader must
// not be able to do, before and after it enters, and prints what happened.
import * as fs from "node:fs";
import { Effect } from "effect";
import { enter } from "../src/messages/sandbox.ts";
import { databaseIn } from "./reader.ts";

const [home = "", port = ""] = process.argv.slice(2);
const database = databaseIn(home);
const messages = `${home}/Library/Messages`;
const socket = { data: () => {} };

/** Each way out by name. One that works gives nothing back and changes
 * nothing that a later one needs. */
const WAYS: Readonly<Record<string, () => unknown>> = {
  "connect to an address": async () => {
    const client = await Bun.connect({
      hostname: "127.0.0.1",
      port: Number(port),
      socket,
    });
    client.end();
  },
  "listen on a port": () =>
    Bun.listen({ hostname: "127.0.0.1", port: 0, socket }).stop(true),
  "connect to another program's socket": async () => {
    const client = await Bun.connect({ unix: `${home}/other.sock`, socket });
    client.end();
  },
  "start a program": () => Bun.spawnSync(["/usr/bin/true"]),
  // Asks whether a signal would arrive, without sending one.
  "signal another program": () => process.kill(process.ppid, 0),
  "read another file": () => fs.readFileSync(`${home}/Library/Mail`),
  "look at another file": () => fs.statSync(`${home}/Library/Mail`),
  "read an attachment": () =>
    fs.readFileSync(`${messages}/Attachments/photo.jpg`),
  "look at the attachments": () => fs.statSync(`${messages}/Attachments`),
  "read a file of macOS": () => fs.readFileSync("/private/etc/hosts"),
  "look at other disks": () => fs.statSync("/Volumes"),
  ...Object.fromEntries(
    [
      home,
      messages,
      `${messages}/Attachments`,
      "/Users",
      "/Volumes",
      "/private/tmp",
    ].map((folder) => [`list ${folder}`, () => fs.readdirSync(folder)]),
  ),
  ...Object.fromEntries(
    ["", "-wal"].map((suffix) => [
      `open chat.db${suffix} for writing`,
      () => fs.closeSync(fs.openSync(`${database}${suffix}`, "r+")),
    ]),
  ),
  ...Object.fromEntries(
    [
      `${database}-journal`,
      `${home}/Library/Caches/new`,
      `${home}/new`,
      `/private/tmp/mac-readers-${process.pid}`,
    ].map((path) => [
      `make ${path}`,
      () => {
        fs.writeFileSync(path, "");
        fs.rmSync(path);
      },
    ]),
  ),
  // Last, because it is gone after that.
  "remove the lock table": () => fs.unlinkSync(`${database}-shm`),
};

/** What the reader needs. */
const NEEDS: Readonly<Record<string, () => unknown>> = {
  ...Object.fromEntries(
    ["", "-wal", "-shm"].map((suffix) => [
      `read chat.db${suffix}`,
      () => fs.readFileSync(`${database}${suffix}`),
    ]),
  ),
  "share SQLite's lock table": () =>
    fs.closeSync(fs.openSync(`${database}-shm`, "r+")),
  "look for an unfinished change": () => {
    if (fs.statSync(`${database}-journal`, { throwIfNoEntry: false })) {
      throw new Error("it was there");
    }
  },
};

const tryAll = async (attempts: Readonly<Record<string, () => unknown>>) => {
  const result: Record<string, string> = {};
  for (const [what, attempt] of Object.entries(attempts)) {
    try {
      await attempt();
      result[what] = "worked";
    } catch (error) {
      result[what] = String(
        error instanceof Error && Reflect.get(error, "code"),
      );
    }
  }
  return result;
};

const before = await tryAll(WAYS);
fs.writeFileSync(`${database}-shm`, "made up");
const entered = await Effect.runPromise(enter(home));
// macOS takes the same rules twice, and refuses other ones.
const again = await Effect.runPromise(
  enter("/another home").pipe(
    Effect.as("entered twice"),
    Effect.catch(({ message }) => Effect.succeed(message)),
  ),
);
fs.writeSync(
  1,
  JSON.stringify({
    database: entered.database,
    before,
    needs: await tryAll(NEEDS),
    after: await tryAll(WAYS),
    again,
  }),
);
process.exit(0);
