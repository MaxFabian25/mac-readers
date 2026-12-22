// The Messages reader's sandbox from the inside: every way out that the tests
// know is tried for real, before and after it, so one that could not have worked
// anyway fails too. messages-reader.test.ts asks macOS about the finished
// program. The other readers' rules are in crates/service/tests/sandbox.rs.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { Schema } from "effect";
import { test as temporary, useTemporaryHome } from "./fakes.ts";
import { databaseIn } from "./reader.ts";

useTemporaryHome();

const Results = Schema.Record(Schema.String, Schema.String);
const readReport = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      database: Schema.String,
      before: Results,
      needs: Results,
      after: Results,
      again: Schema.String,
    }),
  ),
  { onExcessProperty: "error" },
);

test("the sandbox opens the database and closes every way out", async () => {
  // Quotes and backslashes mean something in the rules, and a home folder may
  // hold them.
  const home = `${fs.realpathSync(temporary.home)}/a "quoted" \\ home`;
  for (const folder of ["Caches", "Messages/Attachments"]) {
    fs.mkdirSync(`${home}/Library/${folder}`, { recursive: true });
  }
  for (const file of [
    "Mail",
    "Messages/Attachments/photo.jpg",
    "Messages/chat.db",
    "Messages/chat.db-wal",
    "Messages/chat.db-shm",
  ]) {
    fs.writeFileSync(`${home}/Library/${file}`, "made up");
  }
  const socket = { data: () => {} };
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket });
  const other = Bun.listen({ unix: `${home}/other.sock`, socket });
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `${import.meta.dir}/inside.ts`,
      home,
      String(server.port),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [said, problem] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  server.stop(true);
  other.stop(true);
  expect(await child.exited, problem).toBe(0);
  const { database, before, needs, after, again } = readReport(said);
  expect(database).toBe(databaseIn(home));
  const ways = Object.keys(before);
  expect(ways.length).toBeGreaterThan(20);
  const all = (names: ReadonlyArray<string>, result: string) =>
    Object.fromEntries(names.map((name) => [name, result]));
  expect(before).toEqual(all(ways, "worked"));
  expect(needs).toEqual(all(Object.keys(needs), "worked"));
  expect(after).toEqual(all(ways, "EPERM"));
  expect(again).toStartWith("macOS refused the sandbox: ");
}, 20_000);
