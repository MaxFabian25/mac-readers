// Builds one program from blood/ as the installer does, without signing it:
// bun scripts/build-program.ts calendar target/refused
import { resolve } from "node:path";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Effect, Stdio } from "effect";
import { buildProgram } from "../src/blood.ts";

BunRuntime.runMain(
  Effect.gen(function* () {
    const [name = "", to = ""] = yield* (yield* Stdio.Stdio).args;
    yield* buildProgram(name, resolve(to));
  }).pipe(Effect.provide(BunServices.layer)),
);
