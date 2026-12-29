// The four readers and where their files are. blood/service/start.blood names
// the same folder and sockets.
import { homedir } from "node:os";
import { Context } from "effect";

export const READERS = [
  "calendar",
  "reminders",
  "contacts",
  "messages",
] as const;

export type Reader = (typeof READERS)[number];

/** The app's name, and the list in System Settings that holds its permission. */
export const APPS: Readonly<
  Record<Reader, { readonly app: string; readonly list: string }>
> = {
  calendar: { app: "Calendar", list: "Calendars" },
  reminders: { app: "Reminders", list: "Reminders" },
  contacts: { app: "Contacts", list: "Contacts" },
  messages: { app: "Messages", list: "Full Disk Access" },
};

export const labelOf = (reader: Reader) =>
  `dev.maximilianfabian.mac-readers.${reader}`;

/** launchd starts a reader that stopped again only this many seconds after its
 * last start, also when `doctor` asks for it. */
export const RESTART_SECONDS = 30;

/** Everything is under the home folder. Tests use a temporary one. */
export class Home extends Context.Reference<string>("mac-readers/Home", {
  defaultValue: homedir,
}) {}

export const pathsIn = (home: string) => {
  const folder = `${home}/.mac-readers`;
  return {
    folder,
    bin: `${folder}/bin`,
    run: `${folder}/run`,
    logs: `${folder}/logs`,
    agents: `${home}/Library/LaunchAgents`,
    /** The program in blood/server. Agents have this path in their settings. */
    command: `${folder}/bin/mac-readers`,
    /** src/main.ts, which it starts for everything but `mcp`. */
    setup: `${folder}/bin/mac-readers-setup`,
    binary: (reader: Reader) => `${folder}/bin/mac-readers-${reader}`,
    /** A second program that the Messages reader had until December 2026. */
    oldEngine: `${folder}/bin/mac-readers-messages-engine`,
    socket: (reader: Reader) => `${folder}/run/${reader}.sock`,
    log: (reader: Reader) => `${folder}/logs/${reader}.log`,
    agent: (reader: Reader) =>
      `${home}/Library/LaunchAgents/${labelOf(reader)}.plist`,
  };
};
