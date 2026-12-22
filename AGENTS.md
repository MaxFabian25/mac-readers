# mac-readers

Three read-only readers in Rust, one for Messages that reads in Effect 4 on Bun behind a gate in Rust, and a command in Effect that installs them and serves them over MCP.

## Where things are

- `crates/service`: what the readers in Rust share. `socket.rs` opens the private socket, `sandbox.rs` holds every rule of the macOS sandbox and enters it, `http.rs` serves and logs.
- `crates/calendar`, `crates/reminders`, `crates/contacts`: one reader each. `routes.rs` is a pure function from a request to a reply. One other file reaches the data: `eventkit.rs` or `contacts_kit.rs`.
- `crates/messages`: the gate of the Messages reader, which holds Full Disk Access and reads nothing. `socket.rs` opens the private socket, and `engine.rs` holds the sandbox rules of the engine and starts it.
- `src/messages`: the engine, which reads. `gate.ts` takes what the gate hands over, `serve.ts` answers on the socket and `store.ts` runs the statements in `sql.ts`.
- `src/build-messages.ts`: builds the engine without the parts of Bun that it has no use for. `src/install.ts` signs it and gives its hash to the gate. `src/protection.ts` tries the two finished programs, for the installer and the tests.
- `src/message-text.ts`: what a text in the Messages database says, and the filter for login codes. Another repository imports it as `mac-readers/message-text` at a pinned commit, so it imports nothing, and a change to an exported name breaks that build at its next update.
- `src/tools.ts`: the MCP tools. `src/client.ts` asks a reader. `src/install.ts` and `src/doctor.ts` are the commands of those names.
- `tests/replies`: example replies that the Rust tests and the TypeScript tests both check. Change one and both sides must follow.

## Rules

- A reader only reads. `crates/service/tests/read_only.rs`, `tests/messages-source.test.ts`, `tests/messages-store.test.ts` and `scripts/check-binaries.ts` list every call, statement, log line, dependency and permission. Add to a list only what reads.
- Nothing that was read goes into a log, an error message or a test. Test data is made up, with phone numbers from +1 202 555 0100 to 0199.
- A failure never looks like an empty answer. Nil from an Apple framework is a failure.
- Open a sandbox rule only for something that a reader needs, and show what stays closed with a test in `crates/service/tests/sandbox.rs`, and for Messages in `src/protection.ts` too.
- Never start the Calendar, Reminders or Contacts reader in a test, because it asks macOS for a permission. Start the Messages reader only with `HOME` set to a temporary folder. Your terminal may hold Full Disk Access, and the reader would then read real messages.
- Build readers one at a time, as `src/install.ts` does.
- Bun obeys the settings of whoever starts it before any code of ours runs. So a program made with Bun never holds a permission, and the gate passes nothing on to the engine.
- A change to a reader costs each user its permission once. Every edit in `crates/service` changes all four. One in `src/messages` or `src/message-text.ts`, or another version of Effect or of `@oven/bun-darwin-*`, changes the engine and with it the gate, which holds its hash. The same source must give the same engine, byte for byte.

## Checks

```bash
bun install --frozen-lockfile
bun run setup          # once, to set up the typechecker and linter
bun run check          # everything
bun run check types    # only the checks you name
bun run check build    # before the tests, because some start the finished Messages reader
bun run check faults   # plant faults and see whether the checks notice, which takes minutes
bun run format
```

Read `node_modules/effect/AGENTS.md` before you edit Effect code.
