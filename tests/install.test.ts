import { beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { ConfigProvider, Effect, FileSystem, Layer } from "effect";
import {
  agentFile,
  build,
  BUILT,
  install,
  PINNED_BUN,
  place,
  uninstall,
} from "../src/install.ts";
import { VERSION } from "../src/blood.ts";
import { Protection, Unprotected } from "../src/protection.ts";
import { ENGINE, labelOf, READERS } from "../src/readers.ts";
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
const CODE = "0123456789abcdef".repeat(3).slice(0, 40);

/** What `codesign` says of the engine, whose hash the installer puts in the gate. */
const signature = (words: ReadonlyArray<string>) =>
  words.includes("--verbose=3") ? `CDHash=${CODE}\n` : "";

beforeEach(() => {
  built = `${temporary.home}/built`;
  fs.mkdirSync(built);
  for (const name of ["", ...READERS.map((reader) => `-${reader}`)]) {
    fs.writeFileSync(`${built}/mac-readers${name}`, `made up${name}`);
  }
  fs.writeFileSync(`${built}/${ENGINE}`, "made up engine");
});

const mode = (path: string) => (fs.statSync(path).mode & 0o777).toString(8);
const everything = () =>
  fs
    .readdirSync(temporary.home, { recursive: true, encoding: "utf8" })
    .filter((name) => !name.startsWith("built"))
    .sort();

describe("build", () => {
  test("takes the pinned packages and Bun, and signs with the certificate the user names", async () => {
    const ran: Array<string> = [];
    const written: Array<string> = [];
    await Effect.runPromise(
      build(["calendar", "reminders", "contacts", "messages"], "Made-Up").pipe(
        Effect.provide(
          Layer.mergeAll(
            fakeSpawner(ran, undefined, signature),
            // Without the proxy of the Mac that runs this test.
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            FileSystem.layerNoop({
              exists: () => Effect.succeed(true),
              makeDirectory: () => Effect.void,
              copyFile: () => Effect.void,
              remove: () => Effect.void,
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
                  written.push(
                    `${path.replace(/.*\/source\//, "")} ${/CODE: .*/.exec(text)?.[0]}`,
                  );
                }),
            }),
          ),
        ),
      ),
    );
    const root = BUILT.replace("/target/mac-readers", "");
    const engine = `${BUILT}/${ENGINE}`;
    const blood = `${root}/target/blood`;
    // These settings and no others, because Blood and Apple's compiler obey them.
    const fixed = `PATH=/usr/bin:/bin HOME=${blood}/home MACOSX_DEPLOYMENT_TARGET=15.0`;
    const program = `${blood}/${VERSION}/blood`;
    const readerCommands = (reader: Reader, entitlements = "") => [
      `${fixed} GIT_CONFIG_NOSYSTEM=1 ${program} pkg fetch`,
      `${fixed} ${program} --db ${blood}/store build ${reader}.main -o ${BUILT}/mac-readers-${reader}`,
      `/usr/bin/codesign --force --sign Made-Up --identifier ${labelOf(reader)} --options runtime ${entitlements}${BUILT}/mac-readers-${reader}`,
    ];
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
      `${PINNED_BUN} run --no-env-file ${root}/src/build-messages.ts ${engine}`,
      `/usr/bin/codesign --force --sign Made-Up --identifier ${labelOf("messages")}.engine --options runtime ${engine}`,
      `/usr/bin/codesign -d --verbose=3 ${engine}`,
      ...readerCommands("messages"),
      `${process.execPath} build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --outfile ${BUILT}/mac-readers ${root}/src/main.ts`,
    ]);
    expect(written).toEqual([
      `messages/engine_code.blood CODE: str = "${CODE}"`,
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
        if (program !== "git") return signature(words);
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

  // It could start any engine then, or none.
  test("does not build a Messages reader without the hash of its engine", async () => {
    const ran: Array<string> = [];
    const { failure } = await printed(
      build(["messages"], "-").pipe(
        Effect.provide(
          Layer.merge(
            fakeSpawner(ran),
            FileSystem.layerNoop({
              exists: () => Effect.succeed(true),
              makeDirectory: () => Effect.void,
            }),
          ),
        ),
      ),
    );
    expect(failure).toBe("codesign named no hash. Nothing was installed.");
    expect(ran.filter((call) => call.includes("messages.main"))).toEqual([]);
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
      `.mac-readers/bin/${ENGINE}`,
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

  test("again replaces and restarts the Messages reader when only its engine changed", async () => {
    await printed(place(["messages"], built));
    launched.length = 0;
    fs.writeFileSync(`${built}/${ENGINE}`, "newer engine");
    await printed(place(["messages"], built));
    expect(launched).toEqual([
      `unload ${labelOf("messages")}`,
      `load ${labelOf("messages")}.plist`,
    ]);
    expect(fs.readFileSync(paths().engine, "utf8")).toBe("newer engine");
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
      `.mac-readers/bin/${ENGINE}`,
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
