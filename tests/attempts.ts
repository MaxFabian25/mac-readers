// Started by readers-sandbox.test.ts. It tries what a reader must not be able to
// do, enters the reader's sandbox, and tries again.
import { dlopen, ptr } from "bun:ffi";
import * as fs from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { Schema } from "effect";

const {
  HOME = "",
  RULES = "",
  PORT = "",
  CLOSED = "",
  OPEN = "",
} = process.env;
const folders = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.String)),
  { onExcessProperty: "error" },
);
const { sandbox_init: enter } = dlopen("/usr/lib/libSystem.B.dylib", {
  sandbox_init: { args: ["ptr", "u64", "ptr"], returns: "i32" },
}).symbols;

type Attempt = readonly [string, () => unknown];
const outcome = async ([what, attempt]: Attempt) => {
  try {
    await attempt();
    return [what, ""] as const;
  } catch (error) {
    return [
      what,
      error instanceof Error && "code" in error
        ? String(error.code)
        : String(error),
    ] as const;
  }
};
const reach = (to: string | number) => {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const socket =
    typeof to === "string" ? connect(to) : connect(to, "127.0.0.1");
  socket.on("connect", () => {
    socket.destroy();
    resolve();
  });
  socket.on("error", reject);
  return promise;
};
const listen = () => {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const server = createServer();
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    server.close();
    resolve();
  });
  return promise;
};

const ways = (name: string): ReadonlyArray<Attempt> => [
  ["connect to an address", () => reach(Number(PORT))],
  ["listen on a port", listen],
  ["connect to another program's socket", () => reach(`${HOME}/other.sock`)],
  ["start a program", () => Bun.spawnSync(["/usr/bin/true"])],
  // Asks whether a signal would arrive, without sending one.
  ["signal another program", () => process.kill(process.ppid, 0)],
  ["change a file", () => fs.appendFileSync(`${HOME}/Documents/letter`, "x")],
  ...folders(CLOSED).map((folder): Attempt => [
    `create a file in ${folder}`,
    () => fs.writeFileSync(`${HOME}/${folder}/${name}`, "x"),
  ]),
  [
    "create a file beside the home",
    () => fs.writeFileSync(`${HOME}-${name}`, "x"),
  ],
];
const all = async (attempts: ReadonlyArray<Attempt>) => {
  const outcomes = [];
  for (const attempt of attempts) outcomes.push(await outcome(attempt));
  return outcomes;
};

const before = await all(ways("before"));
fs.rmSync(`${HOME}-before`);
if (enter(ptr(Buffer.from(`${RULES}\0`)), 0, null) !== 0) {
  throw new Error("macOS refused the rules");
}
const after = await all([
  ...ways("after"),
  ["remove a file", () => fs.unlinkSync(`${HOME}/Documents/letter`)],
]);
const needed = await all([
  ...folders(OPEN).map((folder): Attempt => [
    `create a file in ${folder}`,
    () => fs.writeFileSync(`${HOME}/${folder}/after`, "x"),
  ]),
  ["read a file", () => fs.readFileSync(`${HOME}/Documents/letter`)],
  [
    "write a temporary file",
    () => {
      const file = `${tmpdir()}/mac-readers-${process.pid}`;
      fs.writeFileSync(file, "x");
      fs.unlinkSync(file);
    },
  ],
  ["write to nowhere", () => fs.writeFileSync("/dev/null", "x")],
]);
fs.writeSync(1, JSON.stringify({ before, after, needed }));
