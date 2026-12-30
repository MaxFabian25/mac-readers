# mac-readers

Let an AI agent read Calendar, Reminders, Contacts and Messages on your Mac, without letting it change anything.

Each app gets a small program of its own, called a reader. You choose which ones to install. macOS gives the permission to that reader, and not to your terminal or your agent. The agent asks the readers through [MCP](https://modelcontextprotocol.io), the protocol that Claude Code, Codex and other agents use for tools.

## Example

You ask your agent: "Is anything in the way of dinner on Thursday?" It calls `read_events` with `{"from": "2026-12-10", "to": "2026-12-10"}` and gets this made-up answer:

```json
{
  "from": "2026-12-10T00:00:00+01:00",
  "to": "2026-12-11T00:00:00+01:00",
  "events": [
    {
      "id": "8F2C",
      "calendarId": "1B07",
      "calendar": "Home",
      "title": "Choir",
      "start": "2026-12-10T19:00:00+01:00",
      "end": "2026-12-10T21:00:00+01:00",
      "allDay": false,
      "timeZone": "Europe/Paris",
      "status": "confirmed",
      "busy": true,
      "location": "Town hall"
    }
  ]
}
```

## Install

You need a Mac with Apple silicon and macOS 15 or later, [Bun](https://bun.sh) 1.5.0 or later, and Apple's command line tools of version 16.3 or later (`xcode-select --install`). For an older Mac, see [Older Macs](#older-macs).

Everything is built on your own Mac from code that you can read. The readers and the program that your agent starts are written in [Blood](https://github.com/anomalyco/blood). The installer, `doctor` and `uninstall` are written in TypeScript with [Effect](https://effect.website), because the first build needs Bun before any Blood exists on your Mac, and keeping them separate leaves the program that your agent starts with no code of its own that opens or deletes a file. The first build downloads the Blood compiler ready-made, and its checksum is pinned in this repository.

1. Download, build and start the readers. The installer checks with GitHub that your copy matches the `tested` branch, which advances after all the checks pass. Leave out the readers you don't want:

   ```bash
   git clone --branch tested https://github.com/MaxFabian25/mac-readers.git
   cd mac-readers
   bun install --production --frozen-lockfile
   bun run mac-readers install calendar reminders contacts messages
   ```

2. Allow each reader to read its app. For Calendar, Reminders and Contacts, macOS asks you. For Messages it never asks, so the command prints what to do: you add `mac-readers-messages` to the Full Disk Access list in System Settings.

3. Connect your agent:

   ```bash
   claude mcp add --scope user mac-readers -- ~/.mac-readers/bin/mac-readers mcp   # Claude Code
   codex mcp add mac-readers -- ~/.mac-readers/bin/mac-readers mcp                 # Codex
   ```

   For another agent, add an MCP server with the command `~/.mac-readers/bin/mac-readers` and the argument `mcp`. Write the path out in full if the agent doesn't understand `~`.

If something doesn't work, run `~/.mac-readers/bin/mac-readers doctor`. It lets each reader try a read, and says whether that worked and what to do if it didn't. It shows none of your data.

To update, run `git pull --ff-only` in the same folder and then repeat the last two commands of step 1. If you cloned `main`, run `git fetch origin` and `git switch tested` first. A reader that hasn't changed keeps running and keeps its permission as long as you install from the same folder. A new version of Bun on your Mac changes no reader.

To remove everything, run `~/.mac-readers/bin/mac-readers uninstall`, or add the name of one reader to remove only that one. The folder you downloaded, the entries in System Settings and the server in your agent stay until you remove them yourself.

### Older Macs

The compiler of the readers doesn't support Intel Macs or macOS 14. The last version for them is on the branch `older-macs`. It needs macOS 14.4 or later and [Rust](https://rustup.rs), and it gets no more fixes. Install it as above, with `--branch older-macs` in place of `--branch tested`.

## What each tool returns

| Tool                 | Reader    | What the agent gets                                                                                              |
| -------------------- | --------- | ---------------------------------------------------------------------------------------------------------------- |
| `list_calendars`     | Calendar  | The name and account of each calendar                                                                            |
| `read_events`        | Calendar  | The title, time, calendar, status and location of each event in up to 64 days                                    |
| `list_reminders`     | Reminders | The title, list, due date, priority and notes of each open reminder                                              |
| `find_contact_names` | Contacts  | The name for up to 50 phone numbers or email addresses that the agent already has                                |
| `list_conversations` | Messages  | Who is in each conversation, when the last text came and how many are unread                                     |
| `read_conversation`  | Messages  | The texts of one conversation, newest first, with their senders and times and the names and types of attachments |

Times are in your Mac's time zone. If the Contacts reader is installed, the Messages tools add names to phone numbers.

To offer an agent fewer readers than you installed, name them after `mcp`, for example `mac-readers mcp calendar reminders`. This doesn't hold back an agent that can run commands, because it can ask the other readers directly. If such an agent must not read your messages, don't install the Messages reader.

## What the agent can and cannot do

- It can read what the table lists. What it reads goes to the company that runs its model.
- It cannot add, change, send or delete anything through these tools, and they make no internet connection.
- It cannot see event notes, guests or links, completed reminders, contact details, or the contents of attachments.
- It sees no texts that Messages sorted out as unknown senders or junk, and none from blocked people, unless it asks for them. From macOS 26, Messages sorts out unknown senders while you have "Screen unknown senders" switched on. On an older version, or with the setting off, expect a stranger's text to come back like any other.
- It doesn't see texts that look like they hold a login code. The filter misses some, as the known limits below say.

Any program that runs under your own account on the Mac can ask the readers the same questions, and some that no tool asks. The Messages reader then also gives the texts in Recently Deleted, up to 20,000 characters of a long text, and which texts reached the Mac since a given time. The start of [its routes](blood/messages/routes.blood) lists what a program can ask. Read [SECURITY.md](SECURITY.md) before you install the Messages reader.

## Known limits

- The agent can't search Messages. It reads one conversation at a time.
- A text that Messages stored without a date is left out, because it has no place in the order. Each answer says how many there are.
- The agent can't search Contacts by name.
- Someone you saved several times under different names comes back without a name, because the reader doesn't guess which one is right. A contact with only a nickname counts as one without a name.
- Looking up the names for 50 conversations can take a few seconds.
- Invitations you declined are still in the list of events.
- The filter for login codes guesses from the words around a number, and it hides some harmless texts. Among the codes that it misses are these:
  - from an ordinary phone number: a code with words in another language than English or Danish around it, a code that comes alone and doesn't have six digits, and a sign-in link
  - from a short number or a named sender: a code with letters in it that comes without a word such as "code", and a sign-in link without one
  - from anyone: a code of more than eight digits, one with small letters or without any digit, one of letters and digits that is shorter than five characters or split by a space, and short groups of digits joined by something else than one space or dash, such as `482/913` (it does catch `482.913`)
- Apple doesn't document the Messages database. If a macOS update renames or removes something that the reader needs, the reader says so and returns nothing. If an update changes only what a value means, an answer can be wrong or empty.
- When an update changes a reader, or when you install from another folder, the reader loses its permission, because it is signed without a paid Apple certificate. macOS then asks you again, and you add the Messages reader to the Full Disk Access list again. An update of Apple's command line tools can change a reader too, the next time you install. If you have a certificate, add `--sign "NAME"` to `install` each time, and the permission stays.
- The tests ran on macOS 15, 26 and 27 with made-up data. Nobody has tried these readers on real data yet. They replace readers in Rust that were tried on the real data of one Mac with macOS 27, and both gave the same answers on the same made-up data.
- Your agent's app must speak MCP in version 2025-06-18 or newer. An app that knows only an older version stops when the server names a newer one.
- Blood is a new language, and its compiler is an early version. A mistake in the compiler could end up in a reader or in the program that your agent starts. The tests therefore also try the finished programs.

## Contributing

[AGENTS.md](AGENTS.md) says where things are and how to run the checks.

## Licence

[MIT](LICENSE)
