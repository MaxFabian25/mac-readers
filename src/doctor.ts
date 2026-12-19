// Says in plain words whether each reader works and, if not, what to do.
import { Console, Effect, FileSystem, Schedule, Schema } from "effect";
import { health } from "./client.ts";
import type { ReaderProblem } from "./client.ts";
import { Launchd } from "./launchd.ts";
import { APPS, Home, labelOf, pathsIn, READERS } from "./readers.ts";
import type { Reader } from "./readers.ts";

export class NotReady extends Schema.TaggedError<
  NotReady,
  { readonly brand: unique symbol }
>()("NotReady", { message: Schema.String }) {}

/** What doctor says in place of the sentence meant for an agent. */
const IN_SHORT: { readonly [Kind in ReaderProblem["kind"]]?: string } = {
  stopped: "installed, but it does not run",
  silent: "it runs, but it does not answer. macOS or your Mac may be busy",
};

/** A reader that has just started needs a moment before it answers. */
const whenStarted = (reader: Reader) =>
  health(reader).pipe(
    Effect.retry({
      while: ({ kind }: ReaderProblem) => kind === "stopped",
      schedule: Schedule.spaced("250 millis"),
      times: 40,
    }),
  );

const allowSteps = (reader: Reader, binary: string, doctor: string) => {
  const { app, list } = APPS[reader];
  const place = `System Settings > Privacy & Security > ${list}`;
  return reader === "messages"
    ? [
        `not allowed yet. macOS never asks about this one, so you add it yourself:`,
        `  1. Open ${place}.`,
        `  2. If mac-readers-messages is in the list from an earlier install, select it and press the minus button.`,
        `  3. Run this in Terminal to see the file in Finder: open -R "${binary}"`,
        `  4. Drag the file into the list and switch it on.`,
        `  5. Run this again: "${doctor}" doctor`,
      ]
    : [
        `not allowed. Open ${place} and give mac-readers-${reader} full access to ${app}.`,
        `  Then run this again: "${doctor}" doctor`,
      ];
};

/** What to print for one reader, and whether the user still has to act. */
const examine = Effect.fnUntraced(function* (reader: Reader) {
  const paths = pathsIn(yield* Home);
  const fs = yield* FileSystem.FileSystem;
  const launchd = yield* Launchd;
  return yield* whenStarted(reader).pipe(
    // macOS gives Full Disk Access only to a program that starts after the
    // user allowed it, so a reader without access gets one fresh start.
    Effect.filterOrElse(
      (access) => access !== "denied",
      () =>
        launchd
          .restart(labelOf(reader))
          .pipe(Effect.andThen(whenStarted(reader))),
    ),
    Effect.map((access) => {
      switch (access) {
        case "granted":
          return { ready: true, lines: ["works"] };
        case "limited":
          return { ready: true, lines: ["works for the contacts you shared"] };
        case "notDetermined":
          return {
            ready: false,
            lines: [
              `waiting for you. macOS asks whether mac-readers-${reader} may read ${APPS[reader].app}. Choose to allow full access.`,
              `  No question on the screen? Open System Settings > Privacy & Security > ${APPS[reader].list}.`,
            ],
          };
        case "denied":
          return {
            ready: false,
            lines: allowSteps(reader, paths.binary(reader), paths.command),
          };
      }
    }),
    Effect.catchTag(
      "ReaderProblem",
      Effect.fnUntraced(function* ({ kind, message }) {
        if (kind === "missing") {
          return { ready: true, lines: ["not installed"] };
        }
        if (kind === "refused") {
          const { app } = APPS[reader];
          return {
            ready: false,
            lines: [
              message,
              `  The permission is not the reason, so leave System Settings as it is. Open ${app}, and then run this again: "${paths.command}" doctor`,
              `  If it says the same again when your Mac is not busy, macOS may keep the data of ${app} in a new way. Then you need a newer version of mac-readers.`,
            ],
          };
        }
        const log = yield* fs
          .readFileString(paths.log(reader))
          .pipe(Effect.orElseSucceed(() => ""));
        return {
          ready: false,
          lines: [
            IN_SHORT[kind] ?? message,
            ...log
              .trimEnd()
              .split("\n")
              .slice(-3)
              .map((line) => `  ${line}`),
            `  The log is ${paths.log(reader)}. ${
              kind === "silent"
                ? "Logging out of your Mac and in again starts the reader afresh."
                : "Installing the reader again may help."
            }`,
          ],
        };
      }),
    ),
  );
});

export const doctor = Effect.fn("doctor")(function* () {
  const paths = pathsIn(yield* Home);
  const fs = yield* FileSystem.FileSystem;
  const found = yield* Effect.forEach(READERS, examine, { concurrency: 4 });
  for (const [at, { lines }] of found.entries()) {
    const [first = "", ...rest] = lines;
    yield* Console.log(
      [`${APPS[READERS[at] ?? "calendar"].app}: ${first}`, ...rest].join("\n"),
    );
  }
  if (!(yield* fs.exists(paths.command))) {
    return yield* new NotReady({
      message:
        'Nothing is installed. In the folder you downloaded, run "bun run mac-readers install" with the readers you want.',
    });
  }
  yield* Console.log(`
To connect an agent, run the line for yours once:
  Claude Code:  claude mcp add --scope user mac-readers -- "${paths.command}" mcp
  Codex:        codex mcp add mac-readers -- "${paths.command}" mcp
  Another one:  add an MCP server with the command ${paths.command} and the argument mcp`);
  const waiting = READERS.filter((_, at) => found[at]?.ready === false);
  if (waiting.length > 0) {
    return yield* new NotReady({
      message: `\nNot ready yet: ${waiting.map((reader) => APPS[reader].app).join(", ")}. See above.`,
    });
  }
});
