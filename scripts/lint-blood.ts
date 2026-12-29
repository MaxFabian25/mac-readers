// Runs Blood's lints on the packages that are named.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Stdio } from "effect";
import { lintPrograms } from "../src/blood.ts";

BunRuntime.runMain(
  Effect.gen(function* () {
    yield* lintPrograms(yield* (yield* Stdio.Stdio).args);
  }).pipe(Effect.provide(BunServices.layer)),
);
