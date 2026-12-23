// The sandbox of the Calendar, Reminders and Contacts readers. One test asks
// macOS what a running reader may do. The other enters the same rules and tries.
// The gate of the Messages reader and its engine have rules of their own, which
// src/protection.ts tries on the finished programs.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { Schema } from "effect";
import { macosLets } from "../src/protection.ts";
import { test as temporary, useTemporaryHome } from "./fakes.ts";
import { rehearse, REHEARSAL } from "./rehearsal.ts";

useTemporaryHome();

const A_PATH = 1;
const A_SERVICE = 2;
const A_HELPER = 12;

/** Folders that macOS starts programs from, uploads, or keeps the user's own
 * files and settings in. */
const CLOSED_FOLDERS = [
  ".",
  ".mac-readers/bin",
  "Desktop",
  "Documents",
  "Library",
  "Library/Application Scripts",
  "Library/Application Support",
  "Library/Caches",
  "Library/CloudStorage",
  "Library/Containers",
  "Library/Keychains",
  "Library/LaunchAgents",
  "Library/Mobile Documents",
  "Library/Preferences",
];
/** Where Apple's frameworks keep their files. */
const OPEN_FOLDERS = [
  "Library/Application Support/AddressBook",
  "Library/Calendars",
  "Library/Group Containers",
];
const CLOSED_SERVICES = [
  "com.apple.cfnetwork.AuthBrokerAgent",
  "com.apple.cfnetwork.cfnetworkagent",
  "com.apple.dnssd.service",
  "com.apple.nsurlsessiond",
  "com.apple.nsurlsessiond-launchondemand",
  "com.apple.pasteboard.1",
];
/** Apple's frameworks ask these for the permission and the data. */
const OPEN_SERVICES = [
  "com.apple.CalendarAgent",
  "com.apple.calaccessd.xpc",
  "com.apple.contactsd.persistence",
  "com.apple.contactsd.support",
  "com.apple.remindd",
  "com.apple.tccd",
];

test("a running reader reaches Apple's services for its data and nothing else", async () => {
  // Quotes and backslashes mean something in the rules, and a home folder may
  // hold them. The temporary folder of macOS is open, so this one is not there.
  temporary.home = `${temporary.home}/a "quoted" \\ home`;
  for (const folder of [...CLOSED_FOLDERS, ...OPEN_FOLDERS]) {
    fs.mkdirSync(`${temporary.home}/${folder}`, { recursive: true });
  }
  await using reader = rehearse("calendar");
  expect(await reader.starts(), reader.log()).toBe(true);
  const lets = macosLets();
  const { home } = temporary;
  const closed = [
    ["appleevent-send"],
    ["job-creation"],
    ["lsopen"],
    ["network-outbound"],
    ["network-inbound"],
    ["network-bind"],
    ["process-fork"],
    ["user-preference-write"],
    ["process-exec*", A_PATH, "/usr/bin/true"],
    ["process-exec*", A_PATH, REHEARSAL],
    ...CLOSED_FOLDERS.flatMap((folder) =>
      ["file-write-create", "file-write-data", "file-write-unlink"].map(
        (operation) => [operation, A_PATH, `${home}/${folder}`] as const,
      ),
    ),
    ["file-write-create", A_PATH, "/private/tmp"],
    ...CLOSED_SERVICES.map((name) => ["mach-lookup", A_SERVICE, name] as const),
    ["mach-lookup", A_HELPER, "com.apple.WebKit.Networking"],
  ] as const;
  for (const question of closed) {
    // This process has no sandbox, so the answer comes from the rules.
    expect(lets(process.pid, question), `${question.join(" ")} outside`).toBe(
      true,
    );
    expect(lets(reader.child.pid, question), question.join(" ")).toBe(false);
  }
  for (const question of [
    ...OPEN_FOLDERS.map(
      (folder) => ["file-write-create", A_PATH, `${home}/${folder}`] as const,
    ),
    ...OPEN_FOLDERS.map(
      (folder) => ["file-read-data", A_PATH, `${home}/${folder}`] as const,
    ),
    ["file-write-data", A_PATH, "/dev/null"],
    ["file-write-data", A_PATH, fs.realpathSync(tmpdir())],
    ["file-read-data", A_PATH, home],
    ...OPEN_SERVICES.map((name) => ["mach-lookup", A_SERVICE, name] as const),
  ] as const) {
    expect(lets(reader.child.pid, question), question.join(" ")).toBe(true);
  }
  temporary.home = fs.realpathSync(`${home}/..`);
});

/** Each attempt with the error that stopped it, or nothing. */
const Outcomes = Schema.Array(Schema.Tuple([Schema.String, Schema.String]));
const readOutcomes = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ before: Outcomes, after: Outcomes, needed: Outcomes }),
  ),
  { onExcessProperty: "error" },
);

test("the rules refuse real attempts too", async () => {
  temporary.home = fs.realpathSync(temporary.home);
  const { home } = temporary;
  for (const folder of [...CLOSED_FOLDERS, ...OPEN_FOLDERS]) {
    fs.mkdirSync(`${home}/${folder}`, { recursive: true });
  }
  fs.writeFileSync(`${home}/Documents/letter`, "made up");
  const other = createServer((client) => client.end());
  const ready = Promise.withResolvers<void>();
  other.listen(`${home}/other.sock`, ready.resolve);
  await ready.promise;
  const web = Bun.serve({ port: 0, fetch: () => new Response("made up") });
  const rules = Bun.spawnSync([REHEARSAL], {
    env: { HOME: home, REHEARSE: "rules" },
  }).stdout.toString();
  expect(rules).toContain("(deny network*");
  // In a program of its own, because nobody leaves a sandbox again.
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", `${import.meta.dir}/attempts.ts`],
    {
      env: {
        HOME: home,
        TMPDIR: tmpdir(),
        RULES: rules,
        PORT: String(web.port),
        CLOSED: JSON.stringify(CLOSED_FOLDERS),
        OPEN: JSON.stringify(OPEN_FOLDERS),
      },
      stderr: "inherit",
    },
  );
  const said = readOutcomes(await new Response(child.stdout).text());
  await web.stop(true);
  other.close();
  // Each worked before, so what stopped it afterwards is the sandbox.
  expect(said.before.filter(([, error]) => error)).toEqual([]);
  expect(said.before.length).toBeGreaterThan(20);
  expect(
    said.after.filter(([, error]) => error !== "EPERM" && error !== "EACCES"),
  ).toEqual([]);
  expect(said.needed.filter(([, error]) => error)).toEqual([]);
  expect(said.needed.length).toBe(OPEN_FOLDERS.length + 3);
}, 20_000);

test("rules that macOS refuses are an error and not an open door", async () => {
  await using reader = rehearse("twice");
  await reader.child.exited;
  expect(reader.log()).toMatch(
    /\ntwice: will not start: macOS refused the sandbox: \S/,
  );
});
