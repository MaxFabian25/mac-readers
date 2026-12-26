// The finished, signed Messages reader in a home of its own. It is the only
// reader that a test may start, because the others ask macOS for a permission.
import { afterEach, beforeEach, expect } from "bun:test";
import * as fs from "node:fs";
import { connect } from "node:net";
import { dirname } from "node:path";
import { BUILT } from "../src/install.ts";
import { pathsIn } from "../src/readers.ts";
import { readBody } from "./chat-db.ts";
import { test as temporary } from "./fakes.ts";

/** `bun run check build` makes it. */
export const PROGRAM = `${BUILT}/mac-readers-messages`;

/** The made-up database of the reader in `home`. */
export const databaseIn = (home: string) => `${home}/Library/Messages/chat.db`;

/** Sends `request` as it is to `socket` and gives all that comes back. */
export const send = (socket: string, request: string) => {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  let reply = "";
  const client = connect(socket, () => client.write(request));
  client.setEncoding("utf8");
  client.on("data", (part: string) => {
    reply += part;
  });
  client.on("end", () => resolve(reply));
  client.on("error", reject);
  return promise;
};

export const request = (line: string) =>
  `${line} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`;

/** What another program prints, such as one of macOS that looks at a reader. */
export const output = async (...command: ReadonlyArray<string>) => {
  const child = Bun.spawn([...command], { stdout: "pipe", stderr: "ignore" });
  return (await new Response(child.stdout).text()).trim();
};

/** Starts `command` in the temporary home with `env` and nothing else in its
 * environment. It prints to the file `out` and logs to the file `logged`. */
export const start = (
  command: Array<string>,
  env: Record<string, string>,
  out: string,
  logged: string,
) => {
  const { home } = temporary;
  const log = () => fs.readFileSync(logged, "utf8");
  // That of an earlier one would say that this one listens.
  fs.rmSync(logged, { force: true });
  const child = Bun.spawn(command, {
    cwd: home,
    env: { HOME: home, ...env },
    stdout: Bun.file(out),
    stderr: Bun.file(logged),
  });
  return {
    child,
    log,
    /** Whether it answers, once it does or has ended. Right after a build, the
     * first start of a program takes seconds. */
    starts: async () => {
      while (child.exitCode === null && child.signalCode === null) {
        if (fs.existsSync(logged) && log().includes("listening on")) {
          return true;
        }
        await Bun.sleep(5);
      }
      return false;
    },
    [Symbol.asyncDispose]: async () => {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
};

/** Starts the finished reader, which reads the made-up database in `home`. */
export const startReader = ({
  env = {},
  command = [PROGRAM],
  home = temporary.home,
}: {
  env?: Record<string, string>;
  command?: Array<string>;
  home?: string;
} = {}) => {
  expect(fs.existsSync(PROGRAM), "run `bun run check build` first").toBe(true);
  const socket = pathsIn(home).socket("messages");
  const started = start(
    command,
    { ...env, HOME: home },
    `${home}/output`,
    `${home}/log`,
  );
  return {
    ...started,
    socket,
    output: () => fs.readFileSync(`${home}/output`, "utf8"),
    /** Sends `GET url` with `Host: localhost`, or what `how` says instead. */
    get: async (
      url: string,
      { method = "GET", host = "localhost" }: How = {},
    ) => {
      const reply = await send(
        socket,
        `${method} ${url} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`,
      );
      const [head = "", body = ""] = reply.split("\r\n\r\n");
      return { status: Number(head.slice(9, 12)), body: readBody(body) };
    },
  };
};
interface How {
  readonly method?: string;
  readonly host?: string;
}

/** Gives each test of the calling file a reader that runs, on the database at
 * `path`. It opens that anew for each request, so a test may put another there. */
export const useReader = () => {
  let reader: ReturnType<typeof startReader>;
  beforeEach(async () => {
    fs.mkdirSync(dirname(databaseIn(temporary.home)), { recursive: true });
    reader = startReader();
    expect(await reader.starts(), reader.log()).toBe(true);
  });
  afterEach(() => reader[Symbol.asyncDispose]());
  return {
    get path() {
      return databaseIn(temporary.home);
    },
    get pid() {
      return reader.child.pid;
    },
    get: (url: string, how?: How) => reader.get(url, how),
  };
};
