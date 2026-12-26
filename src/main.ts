// The commands that install, check and remove the readers. blood/server is what
// an agent starts.
import "./no-crash-reports.ts";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, Layer } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import { version } from "../package.json";
import { doctor } from "./doctor.ts";
import { build, install, uninstall } from "./install.ts";
import { Launchd } from "./launchd.ts";
import { Protection } from "./protection.ts";
import { READERS } from "./readers.ts";

const readers = (min: number, description: string) =>
  Argument.Literals("reader", READERS).pipe(
    Argument.withDescription(description),
    Argument.variadic({ min }),
  );

/** Prints why something failed as a sentence. */
const plainly = <A, E extends { readonly message: string }, R>(
  effect: Effect.Effect<A, E, R>,
) =>
  effect.pipe(
    Effect.tapError(({ message }) => Console.error(message)),
    Effect.tapDefect((defect) =>
      Console.error(`mac-readers stopped because of a bug: ${String(defect)}`),
    ),
  );

const command = Command.make("mac-readers").pipe(
  Command.withDescription(
    'Let an AI agent read Calendar, Reminders, Contacts and Messages on this Mac, without letting it change anything. The agent runs "mac-readers mcp" itself, with the names of the readers it may use, or without any for every installed one.',
  ),
  Command.withSubcommands([
    Command.make(
      "install",
      {
        readers: readers(1, "The readers to install."),
        sign: Flag.String("sign").pipe(
          Flag.withDescription(
            "A code-signing certificate in your keychain. With it, macOS keeps your permissions when you install a new version.",
          ),
          Flag.withDefault("-"),
        ),
      },
      ({ readers, sign }) =>
        install(readers, sign).pipe(
          Effect.andThen(Console.log("")),
          Effect.andThen(
            doctor().pipe(
              Effect.catchTag("NotReady", ({ message }) =>
                Console.log(message),
              ),
            ),
          ),
          plainly,
        ),
    ).pipe(
      Command.withDescription(
        "Build and install the readers you name, or bring them up to date.",
      ),
    ),
    Command.make("doctor", {}, () => plainly(doctor())).pipe(
      Command.withDescription(
        "Say whether each reader works and, if not, what to do. Shows none of your data.",
      ),
    ),
    Command.make(
      "uninstall",
      { readers: readers(0, "The readers to remove. Without any, all.") },
      ({ readers }) =>
        plainly(uninstall(readers.length === 0 ? READERS : readers)),
    ).pipe(Command.withDescription("Stop and remove the readers.")),
    Command.make(
      "build",
      { readers: readers(0, "The readers to build. Without any, all.") },
      ({ readers }) =>
        plainly(build(readers.length === 0 ? READERS : readers, "-")),
    ).pipe(
      Command.withDescription(
        "Build the programs without installing them, for the checks.",
      ),
    ),
  ]),
);

BunRuntime.runMain(
  Command.run(command, { version }).pipe(
    Effect.provide(
      Layer.mergeAll(Launchd.layer, Protection.layer).pipe(
        Layer.provideMerge(FetchHttpClient.layer),
        Layer.provideMerge(BunServices.layer),
      ),
    ),
  ),
  { disableErrorReporting: true },
);
