// Runs Blood's lints on the packages that are named, and looks for unused code where Blood can.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Stdio } from "effect";
import { findDeadCode, lintPrograms } from "../src/blood.ts";

BunRuntime.runMain(
  Effect.gen(function* () {
    yield* lintPrograms(yield* (yield* Stdio.Stdio).args);
    yield* findDeadCode(["messages", "server"]);
  }).pipe(Effect.provide(BunServices.layer)),
);
