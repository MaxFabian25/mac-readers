// The only listener that the Messages reader opens, in a temporary folder, and
// what it does with a request that fails inside. The tests of the other readers'
// listener are in crates/service/tests/socket.rs.
import { beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { createServer } from "node:net";
import { Effect } from "effect";
import { answer } from "../src/messages/answer.ts";
import { listen } from "../src/messages/listen.ts";
import { Messages } from "../src/messages/store.ts";
import { test as temporary, useTemporaryHome } from "./fakes.ts";
import { request, send } from "./reader.ts";

useTemporaryHome();

const ME = process.geteuid?.() ?? -1;
const MARKER = "made-up-text-7f3a";
const HEALTH = '{"version":1,"reader":"messages","access":"granted"}';

/** The folder of the socket, and the socket. */
let folder = "";
let socket = "";
beforeEach(() => {
  folder = `${temporary.home}/run`;
  socket = `${folder}/test.sock`;
});
const makeFolder = () => fs.mkdirSync(folder, { mode: 0o700 });
const mode = (path: string) => (fs.lstatSync(path).mode & 0o777).toString(8);

/** Healthy, and fails in a way that nobody planned for when it is asked for
 * conversations. */
const messages = Messages.of({
  check: Effect.void,
  conversations: () => Effect.die(new Error(MARKER)),
  thread: () => Effect.succeed(null),
});

/** Listens, does what `meanwhile` says and gives why it would not listen. */
const listening = (
  meanwhile: () => Promise<void> = async () => {},
  user = ME,
) =>
  Effect.runPromise(
    listen(socket, user, (incoming, response) => {
      Effect.runFork(
        answer(incoming, response).pipe(
          Effect.provideService(Messages, messages),
        ),
      );
    }).pipe(
      Effect.andThen(Effect.promise(meanwhile)),
      Effect.as("listened"),
      Effect.catch(({ message }) => Effect.succeed(message)),
      Effect.scoped,
    ),
  );

const health = () => send(socket, request("GET /v1/health"));

describe("the socket", () => {
  test("opens in a new private folder, and only there", async () => {
    folder = `${temporary.home}/.made-up/run`;
    socket = `${folder}/test.sock`;
    expect(
      await listening(async () => {
        expect(mode(folder)).toBe("700");
        expect(fs.lstatSync(socket).isSocket()).toBe(true);
        expect(mode(socket)).toBe("600");
        const reply = await health();
        expect(reply).toStartWith("HTTP/1.1 200");
        expect(reply).toContain("Content-Type: application/json");
        expect(reply).toEndWith(HEALTH);
        const refused = await send(socket, request("DELETE /v1/health"));
        expect(refused).toStartWith("HTTP/1.1 405");
        expect(refused).toContain("Allow: GET");
      }),
    ).toBe("listened");
  });

  test("stays closed when other users may open the folder", async () => {
    makeFolder();
    for (const loose of [0o750, 0o710, 0o705, 0o777]) {
      fs.chmodSync(folder, loose);
      const as = loose.toString(8);
      expect(await listening(), as).toBe(
        `${folder} has mode 0${as}, so other users could open it; it must be 0700`,
      );
      expect(fs.existsSync(socket), as).toBe(false);
      expect(mode(folder), as).toBe(as);
    }
  });

  test("stays closed when the folder has an access control list", async () => {
    makeFolder();
    const added = Bun.spawnSync([
      "/bin/chmod",
      "+a",
      "everyone allow list,search",
      folder,
    ]);
    expect(added.exitCode).toBe(0);
    expect(mode(folder), "the list changed the mode bits").toBe("700");
    expect(await listening()).toBe(
      `${folder} has an access control list, which may let other users open it; remove it with chmod -N`,
    );
    expect(fs.existsSync(socket)).toBe(false);
    Bun.spawnSync(["/bin/chmod", "-N", folder]);
    expect(await listening()).toBe("listened");
  });

  test("stays closed when another user owns the folder", async () => {
    makeFolder();
    expect(await listening(undefined, ME + 1)).toBe(
      `${folder} belongs to user ${ME}, not to this user (${ME + 1})`,
    );
    expect(fs.existsSync(socket)).toBe(false);
  });

  test("stays closed when the folder is a link", async () => {
    const elsewhere = `${temporary.home}/private`;
    fs.mkdirSync(elsewhere, { mode: 0o700 });
    fs.symlinkSync(elsewhere, folder);
    expect(await listening()).toBe(`${folder} is not a folder`);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  test("replaces one that nobody listens on and leaves a live one alone", async () => {
    makeFolder();
    // A reader that is killed leaves its socket behind.
    const killed = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `require("node:net").createServer().listen(${JSON.stringify(socket)}, () => console.log("up"))`,
      ],
      { stdout: "pipe" },
    );
    await killed.stdout.getReader().read();
    expect(await listening()).toBe(
      `another process already listens on ${socket}`,
    );
    killed.kill("SIGKILL");
    await killed.exited;
    expect(fs.lstatSync(socket).isSocket(), "nothing was left").toBe(true);
    expect(
      await listening(async () => {
        expect(await health()).toEndWith(HEALTH);
      }),
    ).toBe("listened");
  });

  test("leaves a file in its place alone", async () => {
    makeFolder();
    fs.writeFileSync(socket, "keep");
    expect(await listening()).toBe(`${socket} exists and is not a socket`);
    expect(fs.readFileSync(socket, "utf8")).toBe("keep");
  });

  test("leaves one alone that fails its check for another reason", async () => {
    makeFolder();
    const server = createServer();
    const { promise, resolve } = Promise.withResolvers<void>();
    server.listen(socket, resolve);
    await promise;
    // Connecting needs write permission on the socket.
    fs.chmodSync(socket, 0o000);
    expect(await listening()).toBe(
      `cannot check the old socket ${socket}: Permission denied (os error 13)`,
    );
    expect(fs.lstatSync(socket).isSocket()).toBe(true);
    server.close();
  });
});

describe("a failure that nobody planned for", () => {
  test("is a 500 without its words, and the reader keeps serving", async () => {
    await listening(async () => {
      const reply = await send(socket, request("GET /v1/conversations"));
      expect(reply).toStartWith("HTTP/1.1 500");
      expect(reply).toContain('"error":"internal"');
      expect(reply).not.toContain(MARKER);
      expect(await health()).toEndWith(HEALTH);
    });
  });

  test("never puts its words in the log", async () => {
    const program = `${temporary.home}/fails.ts`;
    for (const how of [
      `throw new Error("${MARKER}")`,
      `setTimeout(() => { throw new Error("${MARKER}"); }, 1)`,
      `Promise.reject(new Error("${MARKER}"))`,
    ]) {
      fs.writeFileSync(
        program,
        `import "${import.meta.dir}/../src/messages/no-words.ts";\n${how};\n`,
      );
      const child = Bun.spawn([process.execPath, program], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const said = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(said, how).toEqual(["", "messages: panicked\n"]);
      expect(await child.exited, how).toBe(1);
    }
  });
});
