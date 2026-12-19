import { beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { Effect, FileSystem, Layer } from "effect";
import { agentFile, build, BUILT, place, uninstall } from "../src/install.ts";
import { labelOf, READERS } from "../src/readers.ts";
import type { Reader } from "../src/readers.ts";
import {
  fakeSpawner,
  launched,
  loaded,
  paths,
  printed,
  test as temporary,
  useTemporaryHome,
} from "./fakes.ts";

useTemporaryHome();

let built = "";

beforeEach(() => {
  built = `${temporary.home}/built`;
  fs.mkdirSync(built);
  for (const name of ["", ...READERS.map((reader) => `-${reader}`)]) {
    fs.writeFileSync(`${built}/mac-readers${name}`, `made up${name}`);
  }
});

const mode = (path: string) => (fs.statSync(path).mode & 0o777).toString(8);
const everything = () =>
  fs
    .readdirSync(temporary.home, { recursive: true, encoding: "utf8" })
    .filter((name) => !name.startsWith("built"))
    .sort();

describe("build", () => {
  test("takes the pinned packages and signs with the certificate the user names", async () => {
    const ran: Array<string> = [];
    await Effect.runPromise(
      build(["calendar", "reminders", "contacts", "messages"], "Made-Up").pipe(
        Effect.provide(
          Layer.merge(
            fakeSpawner(ran),
            FileSystem.layerNoop({
              exists: () => Effect.succeed(true),
              makeDirectory: () => Effect.void,
              copyFile: () => Effect.void,
            }),
          ),
        ),
      ),
    );
    const root = BUILT.replace("/target/mac-readers", "");
    const readerCommands = (reader: Reader, entitlements = "") => [
      `cargo build --locked --release -p mac-readers-${reader}`,
      `/usr/bin/codesign --force --sign Made-Up --identifier ${labelOf(reader)} --options runtime ${entitlements}${BUILT}/mac-readers-${reader}`,
    ];
    expect(ran).toEqual([
      ...readerCommands(
        "calendar",
        `--entitlements ${root}/crates/calendar/Entitlements.plist `,
      ),
      ...readerCommands("reminders"),
      ...readerCommands(
        "contacts",
        `--entitlements ${root}/crates/contacts/Entitlements.plist `,
      ),
      ...readerCommands("messages"),
      `${process.execPath} build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --outfile ${BUILT}/mac-readers ${root}/src/main.ts`,
    ]);
  });
});

describe("install", () => {
  test("puts only the chosen readers in a folder closed to others", async () => {
    await printed(place(["calendar", "messages"], built));
    expect(everything()).toEqual([
      ".mac-readers",
      ".mac-readers/bin",
      ".mac-readers/bin/mac-readers",
      ".mac-readers/bin/mac-readers-calendar",
      ".mac-readers/bin/mac-readers-messages",
      ".mac-readers/logs",
      ".mac-readers/run",
      "Library",
      "Library/LaunchAgents",
      `Library/LaunchAgents/${labelOf("calendar")}.plist`,
      `Library/LaunchAgents/${labelOf("messages")}.plist`,
    ]);
    for (const folder of [paths().folder, paths().run, paths().logs]) {
      expect(mode(folder), folder).toBe("700");
    }
    expect(mode(paths().command)).toBe("755");
    expect(launched).toEqual([
      `load ${labelOf("calendar")}.plist`,
      `load ${labelOf("messages")}.plist`,
    ]);
  });

  test("again leaves a reader that is the same alone", async () => {
    await printed(place(READERS, built));
    launched.length = 0;
    const before = everything();
    const { text } = await printed(place(READERS, built));
    expect(launched).toEqual([]);
    expect(everything()).toEqual(before);
    expect(text).toContain(`${labelOf("calendar")} is unchanged`);
  });

  test("again replaces and restarts only a reader that changed", async () => {
    await printed(place(READERS, built));
    launched.length = 0;
    fs.writeFileSync(`${built}/mac-readers-contacts`, "newer");
    // A second name for the old file. macOS stops a program whose file changes
    // under it, so a new file must take its place.
    const old = `${built}/old`;
    fs.linkSync(paths().binary("contacts"), old);
    await printed(place(READERS, built));
    expect(launched).toEqual([
      `unload ${labelOf("contacts")}`,
      `load ${labelOf("contacts")}.plist`,
    ]);
    expect(fs.readFileSync(paths().binary("contacts"), "utf8")).toBe("newer");
    expect(fs.readFileSync(old, "utf8")).toBe("made up-contacts");
    expect(loaded.get(labelOf("contacts")), "what launchd started").toBe(
      "newer",
    );
  });

  test("again starts a reader that was stopped and closes an open folder", async () => {
    await printed(place(READERS, built));
    launched.length = 0;
    loaded.delete(labelOf("reminders"));
    fs.chmodSync(paths().run, 0o755);
    await printed(place(READERS, built));
    expect(launched).toEqual([`load ${labelOf("reminders")}.plist`]);
    expect(mode(paths().run)).toBe("700");
  });

  test("writes a LaunchAgent that macOS can read, whatever the home is called", () => {
    const home = "/Users/a & <b>";
    const file = `${temporary.home}/test.plist`;
    fs.writeFileSync(file, agentFile(home, "calendar"));
    const read = Bun.spawnSync([
      "/usr/bin/plutil",
      "-convert",
      "json",
      "-o",
      "-",
      file,
    ]);
    expect(JSON.parse(read.stdout.toString())).toEqual({
      Label: "dev.maximilianfabian.mac-readers.calendar",
      ProgramArguments: [`${home}/.mac-readers/bin/mac-readers-calendar`],
      LimitLoadToSessionType: "Aqua",
      RunAtLoad: true,
      KeepAlive: true,
      ThrottleInterval: 30,
      ProcessType: "Background",
      StandardErrorPath: `${home}/.mac-readers/logs/calendar.log`,
    });
  });
});

describe("uninstall", () => {
  test("removes all of it and nothing else", async () => {
    const other = `${paths().agents}/com.example.other.plist`;
    fs.mkdirSync(paths().agents, { recursive: true });
    fs.writeFileSync(other, "keep");
    await printed(place(READERS, built));
    fs.writeFileSync(paths().log("calendar"), "a line");
    launched.length = 0;
    const { text } = await printed(uninstall(READERS));
    expect(everything()).toEqual([
      "Library",
      "Library/LaunchAgents",
      "Library/LaunchAgents/com.example.other.plist",
    ]);
    expect(launched).toEqual(
      READERS.map((reader) => `unload ${labelOf(reader)}`),
    );
    expect(text).toContain("System Settings > Privacy & Security");
  });

  test("of one reader keeps the others and the command", async () => {
    await printed(place(READERS, built));
    for (const reader of READERS) {
      fs.writeFileSync(paths().log(reader), "a line");
      fs.writeFileSync(paths().socket(reader), "");
    }
    const before = everything();
    launched.length = 0;
    await printed(uninstall(["messages"]));
    expect(launched).toEqual([`unload ${labelOf("messages")}`]);
    expect(before.filter((name) => !everything().includes(name))).toEqual([
      ".mac-readers/bin/mac-readers-messages",
      ".mac-readers/logs/messages.log",
      ".mac-readers/run/messages.sock",
      `Library/LaunchAgents/${labelOf("messages")}.plist`,
    ]);
  });

  test("again, or with nothing installed, is no error", async () => {
    expect((await printed(uninstall(READERS))).failure).toBe("");
    expect(launched).toEqual([]);
  });
});
