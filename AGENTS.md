# mac-readers

Four read-only readers and the server that offers them to agents over MCP, all in Blood, and an installer in Effect.

## Where things are

- `blood/service`: what the programs in Blood share. `start.blood` opens the private socket and then enters the sandbox, `sandbox.blood` holds every rule, `serve.blood` serves and logs.
- `blood/apple`: texts, dates and waiting for an answer, for the readers of Apple's frameworks.
- `blood/calendar`, `blood/reminders`, `blood/contacts`: one reader each. `routes.blood` turns a request into a reply and asks a service named `Source` for the data. One file reaches the data: `eventkit.blood` or `contacts_kit.blood`.
- `blood/messages`: the Messages reader, which holds Full Disk Access. `routes.blood` works as above, `store.blood` runs the statements in `sql.blood` through the SQLite of macOS in `sqlite.blood`, and `text.blood` says what a text holds and hides login codes.
- `blood/server`: the installed command `mac-readers`, whose path agents have in their settings. It serves `mac-readers mcp` itself: `serve.blood` waits for the agent and the readers, and leaves the protocol to Blood's own package `mcp`, `definitions.blood` holds what an agent is told about each tool, `tools.blood` does what each tool does, `ask.blood` asks a reader, and `replies.blood` lists every field of a reply. For every other command it starts `mac-readers-setup` beside it, which is `src/main.ts` built with Bun.
- `blood/rehearsal`: the routes, HTTP server and sandbox of the other three readers on made-up data, and the parts of the Messages reader that a test can't ask the finished one about. It is never installed.
- `c_check`: compares the C functions that a Blood program declares with the library's own header. The owner's other projects fetch it from here at a pinned commit, so it stays general. No reader holds it.
- `src/blood.ts`: downloads the pinned compiler and builds a program with it.
- `src/protection.ts`: tries the finished Messages reader, for the installer and the tests.
- `src/message-text.ts`: the same as `text.blood` for another repository, which imports it as `mac-readers/message-text` at a pinned commit. So it imports nothing, and a change to an exported name breaks that build at its next update. Change it and `text.blood` together, because `tests/message-text.test.ts` asks both the same.
- `src/install.ts` and `src/doctor.ts`: the commands of those names. `src/client.ts` asks a reader for `doctor.ts` and `protection.ts`.
- `tests/replies`: example replies that the tests of the readers and of the server both check. Change one and both sides must follow.
- `tests/recordings`: what Claude Code and Codex sent to the server, and its answers. A new version of `mcp` comes with each new version of Blood, and these tests show whether an app would notice.
- `tests/agent.ts`: starts the finished server the way an agent does.

## Rules

- A reader only reads. Each `package.blood`, `tests/blood-source.test.ts`, `tests/messages-store.test.ts` and `scripts/check-binaries.ts` list every call, statement, log line, dependency and permission. Add to a list only what reads.
- The server gets everything from the readers. It opens no file of its own, connects only to their sockets and writes only its answers.
- Nothing that was read goes into a log, an error message or a test. Test data is made up, with phone numbers from +1 202 555 0100 to 0199.
- A failure never looks like an empty answer. Nil from an Apple framework is a failure.
- Open a sandbox rule only for something that a reader needs, and show what stays closed with a test in `tests/readers-sandbox.test.ts`, or for Messages in `src/protection.ts`.
- Never start the Calendar, Reminders or Contacts reader in a test, because it asks macOS for a permission. Start `rehearse` in `tests/rehearsal.ts` instead. Start the Messages reader and the server only with `HOME` set to a temporary folder. Your terminal may hold Full Disk Access, and the reader would then read real messages. The server would ask the readers that are installed on your Mac.
- Build readers one at a time, as `src/install.ts` does, because the builds share a folder.
- A C function that Blood declares with a wrong type compiles, and can then write over other memory. `scripts/check-declarations.ts` compares each one in `apple`, `messages`, `service` and `server` with Apple's header, on a copy, so that no reader changes. Add the header there when you add a call from another one. It names two known faults each time, which do no harm. Repair each with the next change to its reader. It can't see a wrong Objective-C selector, the order of fields in a record, or what a number means.
- `blood check` accepts a call that `symbols` in `package.blood` lacks. Only a build refuses it.
- Bun obeys the settings of whoever starts it before any code of ours runs. So a program made with Bun never holds a permission.
- A change to a reader costs each user its permission once. Every edit in `blood/service` changes all four, and so does another version of Blood. An edit in `blood/server` costs nothing, because the server holds no permission. The same source must give the same reader, byte for byte. The compiler makes other machine code of a program when a package beside it changes, also one that the program doesn't use, so `src/blood.ts` leaves `messages`, `server` and `rehearsal` out when it builds another program. Only `rehearsal` needs the others.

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

## Goal

[GOALS.md](GOALS.md) says what success is for this project. Read it before you choose between two ways or propose new work.
