# mac-readers

Three read-only readers in Rust, one for Messages in Effect 4 on Bun, and a command in Effect that installs them and serves them over MCP.

## Where things are

- `crates/service`: what the readers in Rust share. `socket.rs` opens the private socket, `sandbox.rs` holds every rule of the macOS sandbox and enters it, `http.rs` serves and logs.
- `crates/calendar`, `crates/reminders`, `crates/contacts`: one reader each. `routes.rs` is a pure function from a request to a reply. One other file reaches the data: `eventkit.rs` or `contacts_kit.rs`.
- `src/messages`: the Messages reader. `main.ts` starts it, `sandbox.ts` holds its rules, `store.ts` runs the statements in `sql.ts`, and `native.ts` holds every call to macOS.
- `src/build-messages.ts`: builds that reader without the parts of Bun that run other code. `src/protection.ts` tries the finished program, for the installer and the tests.
- `src/message-text.ts`: what a text in the Messages database says, and the filter for login codes. Another repository imports it as `mac-readers/message-text` at a pinned commit, so it imports nothing, and a change to an exported name breaks that build at its next update.
- `src/tools.ts`: the MCP tools. `src/client.ts` asks a reader. `src/install.ts` and `src/doctor.ts` are the commands of those names.
- `tests/replies`: example replies that the Rust tests and the TypeScript tests both check. Change one and both sides must follow.

## Rules

- A reader only reads. `crates/service/tests/read_only.rs`, `tests/messages-source.test.ts`, `tests/messages-store.test.ts` and `scripts/check-binaries.ts` list every call, statement, log line, dependency and permission. Add to a list only what reads.
- Nothing that was read goes into a log, an error message or a test. Test data is made up, with phone numbers from +1 202 555 0100 to 0199.
- A failure never looks like an empty answer. Nil from an Apple framework is a failure.
- Open a sandbox rule only for something that a reader needs, and show what stays closed with a test in `crates/service/tests/sandbox.rs`, or for Messages in `tests/inside.ts` and `src/protection.ts`.
- Never start the Calendar, Reminders or Contacts reader in a test, because it asks macOS for a permission. Start the Messages reader only with `HOME` set to a temporary folder. Your terminal may hold Full Disk Access, and the reader would then read real messages.
- Build readers one at a time, as `src/install.ts` does.
- The same source must give the same Messages reader, byte for byte, because macOS ties Full Disk Access to it. A change to `src/messages`, `src/message-text.ts`, `src/readers.ts`, Effect or Bun costs the user that permission once.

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
