// The four readers and where their files are. crates/service/src/lib.rs and
// crates/messages/src/main.rs name the same folder and sockets.
import { homedir } from "node:os";
import { Context, Schema } from "effect";

export const READERS = [
  "calendar",
  "reminders",
  "contacts",
  "messages",
] as const;

export const Reader = Schema.Literals(READERS);
export type Reader = typeof Reader.Type;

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

/** The Effect program that the Messages reader starts, in the same folder. */
export const ENGINE = "mac-readers-messages-engine";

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
    command: `${folder}/bin/mac-readers`,
    binary: (reader: Reader) => `${folder}/bin/mac-readers-${reader}`,
    engine: `${folder}/bin/${ENGINE}`,
    socket: (reader: Reader) => `${folder}/run/${reader}.sock`,
    log: (reader: Reader) => `${folder}/logs/${reader}.log`,
    agent: (reader: Reader) =>
      `${home}/Library/LaunchAgents/${labelOf(reader)}.plist`,
  };
};
