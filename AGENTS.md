# mac-readers

Four read-only readers in Rust, and a command in Effect 4 on Bun that installs them and serves them over MCP.

## Where things are

- `crates/service`: what the readers share. `socket.rs` opens the private socket, `sandbox.rs` holds every rule of the macOS sandbox and enters it, `http.rs` serves and logs.
- `crates/calendar`, `crates/reminders`, `crates/contacts`, `crates/messages`: one reader each. `routes.rs` is a pure function from a request to a reply. One other file reaches the data: `eventkit.rs`, `contacts_kit.rs` or `store.rs`.
- `crates/message-text`: what a text in the Messages database says, and the filter for login codes. Another repository pins this crate by commit, so it has no dependencies, and a change to a public name breaks that build at its next update.
- `src/tools.ts`: the MCP tools. `src/client.ts` asks a reader. `src/install.ts` and `src/doctor.ts` are the commands of those names.
- `tests/replies`: example replies that the Rust tests and the TypeScript tests both check. Change one and both sides must follow.

## Rules

- A reader only reads. `crates/service/tests/read_only.rs` and `scripts/check-binaries.ts` list every call, log line, dependency and permission. Add to a list only what reads.
- Nothing that was read goes into a log, an error message or a test. Test data is made up, with phone numbers from +1 202 555 0100 to 0199.
- A failure never looks like an empty answer. Nil from an Apple framework is a failure.
- Open a sandbox rule only for something that a reader needs, and show with a test in `crates/service/tests/sandbox.rs` what stays closed.
- Never start the Calendar, Reminders or Contacts reader in a test, because it asks macOS for a permission. Start the Messages reader only with `HOME` set to a temporary folder. Your terminal may hold Full Disk Access, and the reader would then read real messages.
- Build readers one at a time, as `src/install.ts` does.

## Checks

```bash
bun install --frozen-lockfile
bun run setup          # once, to set up the typechecker and linter
bun run check          # everything
bun run check types    # only the checks you name
bun run check faults   # plant faults and see whether the checks notice, which takes minutes
bun run format
```

Read `node_modules/effect/AGENTS.md` before you edit Effect code.
