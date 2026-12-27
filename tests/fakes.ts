// A temporary home with stand-in readers. No test touches the real home, a
// real reader, launchd or a permission.
import { afterEach, beforeEach } from "bun:test";
import * as fs from "node:fs";
import { BunServices } from "@effect/platform-bun";
import { Effect, Layer, Sink, Stream } from "effect";
import { FetchHttpClient } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { TestConsole } from "effect/testing";
import { Launchd } from "../src/launchd.ts";
import { Protection } from "../src/protection.ts";
import { Home, pathsIn } from "../src/readers.ts";
import type { Reader } from "../src/readers.ts";

type Answer = (url: URL) => Response | Promise<Response>;

const servers: Array<Bun.Server<undefined>> = [];
/** What the code under test asked of launchd, in order. */
export const launched: Array<string> = [];
/** Each loaded label, with the program as it was when launchd started it. */
export const loaded = new Map<string, string>();

export const test = { home: "" };
export const paths = () => pathsIn(test.home);

/** Gives each test of the calling file a home of its own. */
export const useTemporaryHome = () => {
  beforeEach(() => {
    // Short, because macOS limits a socket's path to 104 bytes.
    test.home = fs.mkdtempSync("/tmp/mac-readers-");
    launched.length = 0;
    loaded.clear();
  });
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await server.stop(true);
    }
    fs.rmSync(test.home, { recursive: true, force: true });
  });
};

/** An example reply that the tests of the readers check too. */
export const example = (name: string) => () =>
  new Response(
    fs.readFileSync(`${import.meta.dir}/replies/${name}.json`, "utf8"),
  );

export const refuse = (status: number, error: string, detail: string) => () =>
  Response.json({ version: 1, error, detail }, { status });

/** Starts a stand-in reader and returns the requests it gets. */
export const fakeReader = (
  reader: Reader,
  answers: Readonly<Record<string, Answer>>,
) => {
  const asked: Array<string> = [];
  fs.mkdirSync(paths().run, { recursive: true });
  fs.mkdirSync(paths().bin, { recursive: true });
  fs.writeFileSync(paths().binary(reader), "made up");
  servers.push(
    Bun.serve({
      unix: paths().socket(reader),
      fetch: (request) => {
        const url = new URL(request.url);
        asked.push(
          `${request.method} ${url.pathname}${decodeURIComponent(url.search)}`,
        );
        return (
          answers[url.pathname]?.(url) ??
          Response.json(
            { version: 1, error: "notFound", detail: "no such route" },
            { status: 404 },
          )
        );
      },
    }),
  );
  return asked;
};

export const fakeHealth = (
  reader: Reader,
  ...access: readonly [string, ...Array<string>]
) => {
  let at = 0;
  return fakeReader(reader, {
    "/v1/health": () =>
      Response.json({
        version: 1,
        reader,
        access: access[Math.min(at++, access.length - 1)],
      }),
  });
};

const fakeLaunchd = Layer.succeed(Launchd, {
  isLoaded: (label) => Effect.sync(() => loaded.has(label)),
  load: (agent) =>
    Effect.sync(() => {
      launched.push(`load ${agent.replace(/.*\//, "")}`);
      const label = agent.replace(/.*\//, "").replace(/\.plist$/, "");
      const program = `${paths().bin}/mac-readers-${label.replace(/.*\./, "")}`;
      loaded.set(label, fs.readFileSync(program, "utf8"));
    }),
  unload: (label) =>
    Effect.sync(() => {
      launched.push(`unload ${label}`);
      loaded.delete(label);
    }),
  restart: (label) =>
    Effect.sync(() => {
      launched.push(`restart ${label}`);
    }),
});

/** Finds every protection in place. A test of the real check is in
 * messages-reader.test.ts. */
const fakeProtection = Layer.succeed(Protection, { check: () => Effect.void });

/** Starts no program. It writes each command down in `ran`, after the settings
 * that it names and `extendEnv=true` when it also gets all of the user's, and
 * lets it end with the exit code that `codeOf` gives. */
export const fakeSpawner = (
  ran: Array<string>,
  codeOf: (words: ReadonlyArray<string>) => number = () => 0,
  outputOf: (words: ReadonlyArray<string>) => string = () => "",
) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const words = ChildProcess.isStandardCommand(command)
          ? [
              ...(command.options.extendEnv === true ? ["extendEnv=true"] : []),
              ...Object.entries(command.options.env ?? {}).flatMap(
                ([name, value]) =>
                  typeof value === "string" ? [`${name}=${value}`] : [],
              ),
              command.command,
              ...command.args.map(String),
            ]
          : [];
        ran.push(words.join(" "));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(codeOf(words))),
          exitStatus: Effect.never,
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.make(Buffer.from(outputOf(words))),
          stderr: Stream.empty,
          all: Stream.make(Buffer.from(outputOf(words))),
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    ),
  );

const services = Layer.mergeAll(
  BunServices.layer,
  FetchHttpClient.layer,
  fakeLaunchd,
  fakeProtection,
  TestConsole.layer,
);

/** What an agent writes to the command: its greeting, and then `calls`. */
export const messages = (
  ...calls: ReadonlyArray<readonly [string, Record<string, unknown>]>
) =>
  [
    {
      id: 0,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    ...calls.map(([method, params], at) => ({ id: at + 1, method, params })),
  ]
    .map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`)
    .join("");

/** Runs `effect` in the temporary home. */
export const run = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof services>>,
) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(Home, test.home),
      Effect.provide(services),
    ),
  );

/** What `effect` printed, also when it failed, and its failure's message. */
export const printed = <E extends { readonly message: string }>(
  effect: Effect.Effect<void, E, Layer.Success<typeof services>>,
) =>
  run(
    effect.pipe(
      Effect.as(""),
      Effect.catch(({ message }) => Effect.succeed(message)),
      Effect.zipWith(TestConsole.logLines, (failure, lines) => ({
        failure,
        text: lines.join("\n"),
      })),
    ),
  );
