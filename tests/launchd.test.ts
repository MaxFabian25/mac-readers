// The exact launchctl commands, given to a stand-in. No test runs launchctl.
import { beforeEach, expect, test } from "bun:test";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { Launchd } from "../src/launchd.ts";
import { fakeSpawner } from "./fakes.ts";

const ran: Array<string> = [];
/** What each launchctl command exits with, the last one again and again. */
let codes: Record<string, Array<number>> = {};

beforeEach(() => {
  ran.length = 0;
  codes = {};
});

const standIn = fakeSpawner(ran, ([, verb = ""]) => {
  const left = codes[verb] ?? [0];
  return left.length > 1 ? (left.shift() ?? 0) : (left[0] ?? 0);
});

const run = <A, E>(use: (launchd: Launchd["Service"]) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.flatMap(Launchd, use).pipe(
      Effect.as("done"),
      Effect.catch((error) => Effect.succeed(String(error))),
      Effect.provide(Launchd.layer.pipe(Layer.provide(standIn))),
    ),
  );

const domain = `gui/${process.getuid?.()}`;

test("asks launchd for this user's own programs only", async () => {
  await run((launchd) =>
    Effect.all(
      [
        launchd.isLoaded("one"),
        launchd.load("/made/up/one.plist"),
        launchd.restart("one"),
      ],
      { concurrency: 1 },
    ),
  );
  expect(ran).toEqual([
    `/bin/launchctl print ${domain}/one`,
    `/bin/launchctl bootstrap ${domain} /made/up/one.plist`,
    `/bin/launchctl kickstart -k ${domain}/one`,
  ]);
});

const unload = (launchd: Launchd["Service"]) =>
  Effect.gen(function* () {
    const stopping = yield* Effect.forkChild(launchd.unload("one"));
    yield* TestClock.adjust("1 minute");
    return yield* Fiber.join(stopping);
  }).pipe(Effect.provide(TestClock.layer()));

test("stops a reader only once launchd has forgotten it", async () => {
  // An error from bootout, and then two looks that still find the program.
  codes = { bootout: [36], print: [0, 0, 113] };
  expect(await run(unload)).toBe("done");
  expect(ran).toEqual([
    `/bin/launchctl bootout ${domain}/one`,
    ...Array.from({ length: 3 }, () => `/bin/launchctl print ${domain}/one`),
  ]);
  codes = { bootout: [0], print: [0] };
  expect(await run(unload)).toContain("one is still running");
});

test("names the command that failed", async () => {
  codes = { bootstrap: [5] };
  expect(await run((launchd) => launchd.load("/a.plist"))).toContain(
    `launchctl bootstrap ${domain} /a.plist failed with exit code 5`,
  );
});
