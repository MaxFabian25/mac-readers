// What the Calendar, Reminders and Contacts readers share: the private socket,
// the server and the log, in the program of blood/rehearsal. The gate of the
// Messages reader opens its socket with the same code, and
// messages-socket.test.ts tries the ways in which that must refuse.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { connect } from "node:net";
import { paths, test as temporary, useTemporaryHome } from "./fakes.ts";
import { request, send } from "./reader.ts";
import { rehearse } from "./rehearsal.ts";

useTemporaryHome();

const OK = '{"ok":true}';
const mode = (path: string) => (fs.lstatSync(path).mode & 0o777).toString(8);
const names = (socket: string) => send(socket, request("GET /v1/names"));

/** The numbers of a process's open files that are sockets of the network. */
const networkSockets = (pid: number) =>
  Bun.spawnSync(["/usr/sbin/lsof", "-a", "-nP", "-i", "-p", String(pid)])
    .stdout.toString()
    .trim();

describe("the socket", () => {
  test("opens in a new private folder and is the only one", async () => {
    await using reader = rehearse("odd");
    expect(await reader.starts()).toBe(true);
    expect(mode(paths().run)).toBe("700");
    expect(fs.lstatSync(reader.socket).isSocket()).toBe(true);
    expect(mode(reader.socket)).toBe("600");
    expect(networkSockets(reader.child.pid)).toBe("");
    expect(await names(reader.socket)).toBe(
      `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${OK.length}\r\nConnection: close\r\n\r\n${OK}`,
    );
  });

  test("stays closed in a folder of another user", async () => {
    await using reader = rehearse("stranger");
    expect(await reader.starts()).toBe(false);
    const user = process.getuid?.() ?? 0;
    expect(reader.log()).toBe(
      `stranger: will not start: ${paths().run} belongs to user ${user}, not to this user (${user + 1})\n`,
    );
    expect(fs.existsSync(reader.socket)).toBe(false);
  });

  test("stays closed when the home folder's path is too long for one", async () => {
    temporary.home = `${temporary.home}/${"x".repeat(90)}`;
    fs.mkdirSync(temporary.home);
    await using reader = rehearse("odd");
    expect(await reader.starts()).toBe(false);
    expect(reader.log()).toContain("longer than the 103 bytes");
    fs.rmSync(temporary.home, { recursive: true });
  });
});

describe("the server", () => {
  test("logs known paths and nothing else of a request", async () => {
    await using reader = rehearse("odd");
    expect(await reader.starts()).toBe(true);
    for (const line of [
      "GET /v1/names?handle=%2B12025550105",
      "GET /v1/names/Made-up%20Person",
      "GET /Made-up-Person?handle=x",
      "MADEUP /v1/names",
      "GET /v1/names Made-up",
    ]) {
      await send(reader.socket, request(line));
    }
    // One that leaves before its reply is there.
    const gone = connect(reader.socket, () =>
      gone.write(request("GET /v1/slow?handle=%2B12025550199")),
    );
    await Bun.sleep(100);
    gone.destroy();
    expect(await names(reader.socket)).toEndWith(OK);
    expect(reader.log().split("\n").slice(1, -1)).toEqual([
      "odd: GET /v1/names 200",
      "odd: unknown request 404",
      "odd: unknown request 404",
      "odd: unknown request 200",
      "odd: unknown request 400",
      "odd: GET /v1/slow 200",
      "odd: GET /v1/names 200",
    ]);
  });

  test("lets nobody wait for a client that does not read or finish", async () => {
    await using reader = rehearse("odd");
    expect(await reader.starts()).toBe(true);
    const stalled = connect(reader.socket, () => {
      stalled.pause();
      stalled.write(request("GET /v1/big"));
    });
    const half = connect(reader.socket, () => half.write("GET /v1/na"));
    while (!reader.log().includes("/v1/big")) await Bun.sleep(5);
    for (let i = 0; i < 3; i++) {
      expect(await names(reader.socket)).toEndWith(OK);
    }
    // Both get their replies once they go on.
    let taken = 0;
    stalled.on("data", (part) => {
      taken += part.length;
    });
    const finished = Promise.withResolvers<void>();
    stalled.on("end", finished.resolve);
    stalled.resume();
    await finished.promise;
    expect(taken).toBeGreaterThan(4 * 1024 * 1024);
    const reply = Promise.withResolvers<string>();
    half.on("data", (part) => reply.resolve(String(part)));
    half.write("mes HTTP/1.1\r\nHost: localhost\r\n\r\n");
    expect(await reply.promise).toEndWith(OK);
  });

  // macOS takes a few kilobytes at a time, and the three names move where that
  // cuts the three bytes of a letter.
  test("sends a long reply whole when a cut falls inside a letter", async () => {
    await using reader = rehearse("calendar");
    expect(await reader.starts()).toBe(true);
    for (const start of ["", "x", "xx"]) {
      const name = start + "あ".repeat(100_000);
      reader.hold({ calendars: [{ id: "calendar-1", name, account: "æ" }] });
      const { status, body } = await reader.get("/v1/calendars");
      expect(status).toBe(200);
      expect(body.calendars?.[0]?.name === name).toBe(true);
    }
  });

  test("answers many at once and refuses what is no request", async () => {
    await using reader = rehearse("odd");
    expect(await reader.starts()).toBe(true);
    const replies = await Promise.all(
      Array.from({ length: 100 }, () => names(reader.socket)),
    );
    expect(new Set(replies.map((reply) => reply.slice(-OK.length)))).toEqual(
      new Set([OK]),
    );
    for (const bytes of [
      "\r\n\r\n",
      "GET\r\n\r\n",
      "GET / FTP/1\r\n\r\n",
      "x".repeat(70_000),
    ]) {
      expect((await send(reader.socket, bytes)).slice(9, 12)).toBe("400");
    }
  });

  // A mistake in a reader ends it, and launchd starts it again. What it was
  // reading must not end up in the log.
  test("says where it stopped after a mistake and not over what", async () => {
    await using reader = rehearse("odd");
    expect(await reader.starts()).toBe(true);
    const reply = send(
      reader.socket,
      request("GET /v1/trap?name=Made-up-Person"),
    ).catch(() => "");
    expect(await reply).toBe("");
    expect(await reader.child.exited).toBe(101);
    expect(reader.log()).toContain("main.blood");
    expect(reader.log()).not.toContain("Made-up");
    expect(reader.log()).not.toContain("/v1/trap");
  });
});
