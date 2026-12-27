import { beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { dirname } from "node:path";
import { ConfigProvider, Effect, FileSystem, Layer } from "effect";
import {
  agentFile,
  build,
  BUILT,
  install,
  place,
  uninstall,
} from "../src/install.ts";
import { VERSION } from "../src/blood.ts";
import { Protection, Unprotected } from "../src/protection.ts";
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
  for (const name of ["", "-setup", ...READERS.map((reader) => `-${reader}`)]) {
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
  // A change in one of the programs that are left out changes the machine code of
  // a reader that is built beside it, and each user's permission for that one
  // would be gone.
  test("takes the pinned compiler, leaves out what a program doesn't need, and signs with the certificate the user names", async () => {
    const ran: Array<string> = [];
    const left: Array<string> = [];
    await Effect.runPromise(
      build(["calendar", "reminders", "contacts", "messages"], "Made-Up").pipe(
        Effect.provide(
          Layer.mergeAll(
            fakeSpawner(ran),
            // Without the proxy of the Mac that runs this test.
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            FileSystem.layerNoop({
              exists: () => Effect.succeed(true),
              makeDirectory: () => Effect.void,
              copyFile: () => Effect.void,
              copy: () => Effect.void,
              readFileString: (path) =>
                Effect.succeed(
                  fs.readFileSync(
                    path.replace("target/blood/source", "blood"),
                    "utf8",
                  ),
                ),
              writeFileString: (path, text) =>
                Effect.sync(() => {
                  left.push(`${path.replace(/.*\/source\//, "")}: ${text}`);
                }),
              remove: (path) =>
                Effect.sync(() => {
                  const [, folder] = path.split("/source/");
                  if (folder !== undefined && folder !== ".blood") {
                    left.push(`without ${folder}`);
                  }
                }),
            }),
          ),
        ),
      ),
    );
    const root = BUILT.replace("/target/mac-readers", "");
    const blood = `${dirname(import.meta.dir)}/target/blood`;
    // These settings and no others, because Blood and Apple's compiler obey them.
    const fixed = `PATH=/usr/bin:/bin HOME=${blood}/home MACOSX_DEPLOYMENT_TARGET=15.0`;
    const program = `${blood}/${VERSION}/blood`;
    const commandsFor = (name: string, to: string, signed: string) => [
      `${fixed} GIT_CONFIG_NOSYSTEM=1 ${program} pkg fetch`,
      `${fixed} ${program} --db ${blood}/store build ${name}.main -o ${BUILT}/${to}`,
      `/usr/bin/codesign --force --sign Made-Up --identifier ${signed}${BUILT}/${to}`,
    ];
    const readerCommands = (reader: Reader, entitlements = "") =>
      commandsFor(
        reader,
        `mac-readers-${reader}`,
        `${labelOf(reader)} --options runtime ${entitlements}`,
      );
    expect(ran).toEqual([
      ...readerCommands(
        "calendar",
        `--entitlements ${root}/blood/calendar/Entitlements.plist `,
      ),
      ...readerCommands("reminders"),
      ...readerCommands(
        "contacts",
        `--entitlements ${root}/blood/contacts/Entitlements.plist `,
      ),
      ...readerCommands("messages"),
      ...commandsFor(
        "server",
        "mac-readers",
        "dev.maximilianfabian.mac-readers --options runtime ",
      ),
      `${process.execPath} build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --outfile ${BUILT}/mac-readers-setup ${root}/src/main.ts`,
    ]);
    /** What the build takes out of the workspace, one after the other. */
    const without = (...names: ReadonlyArray<string>) => {
      const members = [
        "apple",
        "service",
        "calendar",
        "reminders",
        "contacts",
        "messages",
        "server",
        "rehearsal",
      ].filter((member) => !names.includes(member));
      return [
        `workspace.blood: Workspace { members: [${members.map((member) => `"${member}"`).join(", ")}] }\n`,
        ...names.map((name) => `without ${name}`),
      ];
    };
    const others = without("messages", "rehearsal", "server");
    expect(left).toEqual([
      ...others,
      ...others,
      ...others,
      ...without("rehearsal", "server"),
      ...without("messages", "rehearsal"),
    ]);
  });
});

describe("install from tested", () => {
  const head = "a".repeat(40);
  const other = "b".repeat(40);
  const attempt = async (
    first: string,
    last: string,
    dirty = "",
    failed = "",
    reader: Reader = "calendar",
  ) => {
    const ran: Array<string> = [];
    let remote = first;
    const git = fakeSpawner(
      ran,
      ([, verb]) => (verb === failed ? 1 : 0),
      (words) => {
        const [program, verb] = words;
        if (program !== "git") return "";
        if (verb === "rev-parse") return head + "\n";
        if (verb === "status") return dirty;
        if (verb === "ls-remote") {
          const current = remote;
          remote = last;
          return current + "\trefs/heads/tested\n";
        }
        return "";
      },
    );
    const { failure } = await printed(
      install([reader], "-").pipe(
        Effect.provideService(Protection, {
          check: (program) =>
            Effect.fail(new Unprotected({ message: `at ${program} is open` })),
        }),
        Effect.provide(
          Layer.merge(
            git,
            FileSystem.layerNoop({
              exists: () => Effect.succeed(true),
              makeDirectory: () => Effect.void,
              copyFile: () => Effect.void,
              remove: () => Effect.void,
              copy: () => Effect.void,
              readFileString: () => Effect.succeed(""),
              writeFileString: () => Effect.void,
            }),
          ),
        ),
      ),
    );
    expect(launched).toEqual([]);
    return {
      failure,
      built: ran.some((call) => call.startsWith("/usr/bin/codesign ")),
    };
  };

  test("stops before the build on a different commit, a local change or a failed Git command", async () => {
    for (const result of [
      await attempt(other, other),
      await attempt(head, head, "?? new.ts\n"),
      await attempt(head, head, "", "status"),
    ]) {
      expect(result.failure).toContain("tested");
      expect(result.built).toBe(false);
    }
  });

  test("builds a matching commit but does not install it if tested moves during the build", async () => {
    const result = await attempt(head, other);
    expect(result.built).toBe(true);
    expect(result.failure).toContain("tested");
  });

  test("does not install a Messages reader that lacks a protection", async () => {
    const result = await attempt(head, head, "", "", "messages");
    expect(result.built).toBe(true);
    expect(result.failure).toBe(
      `The new Messages reader at ${BUILT}/mac-readers-messages is open. Nothing was installed.`,
    );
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
      ".mac-readers/bin/mac-readers-setup",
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
    expect(mode(paths().setup)).toBe("755");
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

  // Until December 2026 the Messages reader was two programs.
  test("removes the second program of an older Messages reader", async () => {
    await printed(place(["messages"], built));
    const before = everything();
    fs.writeFileSync(paths().binary("messages"), "older");
    fs.writeFileSync(paths().oldEngine, "older");
    await printed(place(["messages"], built));
    expect(everything()).toEqual(before);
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
    fs.writeFileSync(paths().oldEngine, "older");
    const before = everything();
    launched.length = 0;
    await printed(uninstall(["messages"]));
    expect(launched).toEqual([`unload ${labelOf("messages")}`]);
    expect(before.filter((name) => !everything().includes(name))).toEqual([
      ".mac-readers/bin/mac-readers-messages",
      ".mac-readers/bin/mac-readers-messages-engine",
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
