// The three things mac-readers asks of launchd, which starts the readers.
import { Context, Effect, Layer, Schedule, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class LaunchdFailed extends Schema.TaggedError<
  LaunchdFailed,
  { readonly brand: unique symbol }
>()("LaunchdFailed", { message: Schema.String }) {}

export class Launchd extends Context.Service<
  Launchd,
  {
    readonly isLoaded: (label: string) => Effect.Effect<boolean, LaunchdFailed>;
    /** Loads the LaunchAgent file, which starts its program. */
    readonly load: (agent: string) => Effect.Effect<void, LaunchdFailed>;
    /** Stops the program and waits until launchd has forgotten it. */
    readonly unload: (label: string) => Effect.Effect<void, LaunchdFailed>;
    readonly restart: (label: string) => Effect.Effect<void, LaunchdFailed>;
  }
>()("mac-readers/launchd") {
  static readonly layer = Layer.effect(
    Launchd,
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const domain = `gui/${process.getuid?.() ?? ""}`;
      const launchctl = (...args: ReadonlyArray<string>) =>
        spawner
          .exitCode(
            ChildProcess.make("/bin/launchctl", args, {
              stdout: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(
            Effect.mapError(
              () => new LaunchdFailed({ message: "launchctl did not start" }),
            ),
          );
      const must = (...args: ReadonlyArray<string>) =>
        launchctl(...args).pipe(
          Effect.filterOrFail(
            (code) => code === 0,
            (code) =>
              new LaunchdFailed({
                message: `launchctl ${args.join(" ")} failed with exit code ${code}`,
              }),
          ),
          Effect.asVoid,
        );
      const isLoaded = (label: string) =>
        launchctl("print", `${domain}/${label}`).pipe(
          Effect.map((code) => code === 0),
        );
      return {
        isLoaded,
        load: (agent) => must("bootstrap", domain, agent),
        // `bootout` can report an error while it still stops the program, so
        // what counts is whether launchd still knows the label afterwards.
        unload: (label) =>
          launchctl("bootout", `${domain}/${label}`).pipe(
            Effect.andThen(
              isLoaded(label).pipe(
                Effect.filterOrFail(
                  (loaded) => !loaded,
                  () =>
                    new LaunchdFailed({ message: `${label} is still running` }),
                ),
                Effect.retry({
                  schedule: Schedule.spaced("500 millis"),
                  times: 20,
                }),
              ),
            ),
            Effect.asVoid,
          ),
        restart: (label) => must("kickstart", "-k", `${domain}/${label}`),
      };
    }),
  );
}
