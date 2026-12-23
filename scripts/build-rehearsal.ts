// Builds the program in blood/rehearsal, which the tests of the readers start.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import { buildProgram } from "../src/blood.ts";
import { REHEARSAL } from "../tests/rehearsal.ts";

BunRuntime.runMain(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    // An older one would hide that this build failed.
    yield* fs.remove(REHEARSAL, { force: true });
    yield* buildProgram("rehearsal", REHEARSAL);
  }).pipe(Effect.provide(BunServices.layer)),
);
