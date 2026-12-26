// The private socket that the finished Messages reader opens, in a temporary
// home. The tests of the other readers' socket are in readers-service.test.ts.
import {
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import * as fs from "node:fs";
import { createServer } from "node:net";
import { chatDb } from "./chat-db.ts";
import { paths, test as temporary, useTemporaryHome } from "./fakes.ts";
import { databaseIn, request, send, startReader } from "./reader.ts";

useTemporaryHome();
// Each test starts programs, which takes seconds on a busy Mac.
setDefaultTimeout(20_000);

const HEALTH = '{"version":1,"reader":"messages","access":"granted"}';

/** The folder of the socket, and the socket. */
let folder = "";
let socket = "";
beforeEach(() => {
  chatDb(databaseIn(temporary.home));
  temporary.home = fs.realpathSync(temporary.home);
  folder = paths().run;
  socket = paths().socket("messages");
});
const makeFolder = () => fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
const mode = (path: string) => (fs.lstatSync(path).mode & 0o777).toString(8);
const health = () => send(socket, request("GET /v1/health"));

/** Starts the reader and gives why it would not listen. */
const refusal = async () => {
  await using reader = startReader();
  expect(await reader.starts()).toBe(false);
  expect(reader.child.exitCode).toBe(1);
  return reader.log().replace("messages: will not start: ", "").trim();
};

describe("the socket", () => {
  test("opens in a new private folder, and only there", async () => {
    await using reader = startReader();
    expect(await reader.starts()).toBe(true);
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
  });

  test("stays closed when other users may open the folder", async () => {
    makeFolder();
    for (const loose of [0o750, 0o710, 0o705, 0o777]) {
      fs.chmodSync(folder, loose);
      const as = loose.toString(8);
      expect(await refusal(), as).toBe(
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
    expect(await refusal()).toBe(
      `${folder} has an access control list, which may let other users open it; remove it with chmod -N`,
    );
    expect(fs.existsSync(socket)).toBe(false);
    Bun.spawnSync(["/bin/chmod", "-N", folder]);
    await using reader = startReader();
    expect(await reader.starts()).toBe(true);
  });

  test("stays closed when the folder is a link", async () => {
    makeFolder();
    const elsewhere = `${temporary.home}/private`;
    fs.renameSync(folder, elsewhere);
    fs.symlinkSync(elsewhere, folder);
    expect(await refusal()).toBe(`${folder} is not a folder`);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
  });

  test("replaces one that nobody listens on and leaves a live one alone", async () => {
    await using first = startReader();
    expect(await first.starts()).toBe(true);
    expect(await refusal()).toBe(
      `another process already listens on ${socket}`,
    );
    expect(await health()).toEndWith(HEALTH);
    // A reader that is killed leaves its socket behind.
    first.child.kill("SIGKILL");
    await first.child.exited;
    expect(fs.lstatSync(socket).isSocket(), "nothing was left").toBe(true);
    await using second = startReader();
    expect(await second.starts(), second.log()).toBe(true);
    expect(await health()).toEndWith(HEALTH);
  });

  test("leaves a file in its place alone", async () => {
    makeFolder();
    fs.writeFileSync(socket, "keep");
    expect(await refusal()).toBe(`${socket} exists and is not a socket`);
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
    expect(await refusal()).toBe(
      `cannot check the old socket ${socket}: Permission denied (os error 13)`,
    );
    expect(fs.lstatSync(socket).isSocket()).toBe(true);
    server.close();
  });
});
