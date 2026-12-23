// What the gate in blood/messages hands to this program when it starts it. The
// gate opened the socket and put this process in the sandbox, so nothing here
// asks macOS for anything. It names the same numbers in its engine.blood.
import { fstatSync, writeSync } from "node:fs";
import { Effect } from "effect";

const PIPE = 0;
/** The open socket to answer on. */
export const SOCKET = 3;
const LOG = 4;

/** Adds a line to the reader's log, which nothing else can write to. */
export const log = (line: string) => {
  writeSync(LOG, `messages: ${line}\n`);
};

const isGiven = () => {
  try {
    return fstatSync(PIPE).isFIFO() && fstatSync(SOCKET).isSocket();
  } catch {
    return false;
  }
};

/** Whoever starts this program by hand is told what to start. macOS would give it
 * their own permissions then, and not the gate's. */
export const needsGate = Effect.sync(() => {
  if (!isGiven()) {
    writeSync(2, "Start mac-readers-messages, which starts this program.\n");
    process.exit(1);
  }
});

/** The database's path. The gate holds the pipe open for as long as it runs, so
 * this program ends when the gate does. */
export const database = Effect.callback<string>((resume) => {
  let text = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (part: string) => {
    text += part;
    const [path = "", ...rest] = text.split("\0");
    if (rest.length > 0) {
      resume(Effect.succeed(path));
    }
  });
  process.stdin.on("end", () => process.exit(0));
});
