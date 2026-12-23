# mac-readers

Three read-only readers in Blood, one for Messages that reads in Effect 4 on Bun behind a gate in Blood, and a command in Effect that installs them and serves them over MCP.

## Where things are

- `blood/service`: what the programs in Blood share. `start.blood` opens the private socket and then enters the sandbox, `sandbox.blood` holds every rule, `serve.blood` serves and logs.
- `blood/apple`: texts, dates and waiting for an answer, for the readers of Apple's frameworks.
- `blood/calendar`, `blood/reminders`, `blood/contacts`: one reader each. `routes.blood` turns a request into a reply and asks a service named `Source` for the data. One file reaches the data: `eventkit.blood` or `contacts_kit.blood`.
- `blood/messages`: the gate of the Messages reader, which holds Full Disk Access and reads nothing. `engine.blood` holds the sandbox rules of the engine and starts it.
- `blood/rehearsal`: the routes, server and sandbox of the three readers on made-up data, for the tests. It is never installed.
- `src/blood.ts`: downloads the pinned compiler and builds a program with it.
- `src/messages`: the engine, which reads. `gate.ts` takes what the gate hands over, `serve.ts` answers on the socket and `store.ts` runs the statements in `sql.ts`.
- `src/build-messages.ts`: builds the engine without the parts of Bun that it has no use for. `src/install.ts` signs it, and its hash goes into the gate. `src/protection.ts` tries the two finished programs, for the installer and the tests.
- `src/message-text.ts`: what a text in the Messages database says, and the filter for login codes. Another repository imports it as `mac-readers/message-text` at a pinned commit, so it imports nothing, and a change to an exported name breaks that build at its next update.
- `src/tools.ts`: the MCP tools. `src/client.ts` asks a reader. `src/install.ts` and `src/doctor.ts` are the commands of those names.
- `tests/replies`: example replies that the tests of the readers and of the tools both check. Change one and both sides must follow.

## Rules

- A reader only reads. Each `package.blood`, `tests/blood-source.test.ts`, `tests/messages-source.test.ts`, `tests/messages-store.test.ts` and `scripts/check-binaries.ts` list every call, statement, log line, dependency and permission. Add to a list only what reads.
- Nothing that was read goes into a log, an error message or a test. Test data is made up, with phone numbers from +1 202 555 0100 to 0199.
- A failure never looks like an empty answer. Nil from an Apple framework is a failure.
- Open a sandbox rule only for something that a reader needs, and show what stays closed with a test in `tests/readers-sandbox.test.ts`, or for Messages in `src/protection.ts`.
- Never start the Calendar, Reminders or Contacts reader in a test, because it asks macOS for a permission. Start `rehearse` in `tests/rehearsal.ts` instead. Start the Messages reader only with `HOME` set to a temporary folder. Your terminal may hold Full Disk Access, and the reader would then read real messages.
- Build readers one at a time, as `src/install.ts` does, because the builds share a folder.
- `blood check` accepts a call that `symbols` in `package.blood` lacks. Only a build refuses it.
- Bun obeys the settings of whoever starts it before any code of ours runs. So a program made with Bun never holds a permission, and the gate passes nothing on to the engine.
- A change to a reader costs each user its permission once. Every edit in `blood/service` changes all four, and so does another version of Blood. One in `src/messages` or `src/message-text.ts`, or another version of Effect or of `@oven/bun-darwin-*`, changes the engine and with it the gate, which holds its hash. The same source must give the same reader, byte for byte.

## Checks

```bash
bun install --frozen-lockfile
bun run setup          # once, to set up the typechecker and linter
bun run check          # everything
bun run check types    # only the checks you name
bun run check rehearsal build    # before the tests, which start both
bun --no-env-file src/blood.ts guide    # what the pinned compiler says about the language
bun run check faults   # plant faults and see whether the checks notice, which takes minutes
bun run format
```

Read `node_modules/effect/AGENTS.md` before you edit Effect code.
