// The readers of Calendar, Reminders and Contacts without their data: the
// program in blood/rehearsal runs their server, sandbox and routes on made-up
// data. It asks macOS for no permission. `bun run check rehearsal` builds it.
import { expect } from "bun:test";
import * as fs from "node:fs";
import { Schema } from "effect";
import { pathsIn } from "../src/readers.ts";
import { test as temporary } from "./fakes.ts";
import { request, send, start } from "./reader.ts";

export const REHEARSAL = `${import.meta.dir}/../target/rehearsal`;

interface Event {
  readonly id: string;
  readonly calendarId: string | null;
  readonly calendar: string;
  readonly title: string;
  /** Seconds since 1970. */
  readonly start: number;
  readonly end: number;
  readonly allDay: boolean;
  readonly timeZone: string | null;
  readonly status: string;
  /** As EventKit counts it: 0 is busy, 1 is free and 2 is tentative. */
  readonly availability: number;
  readonly location: string | null;
}
const EVENT: Event = {
  id: "event-1",
  calendarId: "calendar-1",
  calendar: "Work",
  title: "Planning",
  start: Date.UTC(2026, 11, 10, 9, 30) / 1000,
  end: Date.UTC(2026, 11, 10, 10) / 1000,
  allDay: false,
  timeZone: "Europe/Paris",
  status: "confirmed",
  availability: 0,
  location: "Room 1",
};
interface Reminder {
  readonly id: string;
  readonly list: string;
  readonly title: string;
  readonly notes: string | null;
  /** Seconds since 1970. */
  readonly due: number | null;
  /** The day, for a due date without a time. */
  readonly day: string | null;
  readonly priority: number;
  readonly completed: boolean;
}
const REMINDER: Reminder = {
  id: "reminder-1",
  list: "Home",
  title: "Milk",
  notes: null,
  due: null,
  day: null,
  priority: 0,
  completed: false,
};
export const event = (values: Partial<Event>): Event => ({
  ...EVENT,
  ...values,
});
export const reminder = (values: Partial<Reminder>): Reminder => ({
  ...REMINDER,
  title: values.id ?? REMINDER.title,
  ...values,
});

/** What the made-up apps hold, and what macOS lets the reader do. */
export interface Data {
  readonly access?: "granted" | "limited" | "denied" | "notDetermined";
  readonly outcome?: "done" | "failed" | "timedOut";
  /** The Mac's time zone. */
  readonly zone?: string;
  readonly calendars?: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly account: string;
  }>;
  readonly events?: ReadonlyArray<Event>;
  readonly reminders?: ReadonlyArray<Reminder>;
  readonly contacts?: ReadonlyArray<{
    readonly handle: string;
    readonly names: ReadonlyArray<{
      readonly given: string;
      readonly family: string;
      readonly organization: string;
    }>;
  }>;
}

const Text = Schema.NullOr(Schema.String);
/** Every field that a reply of these readers can have. */
export const readReply = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      reader: Schema.optionalKey(Schema.String),
      access: Schema.optionalKey(Schema.String),
      error: Schema.optionalKey(Schema.String),
      detail: Schema.optionalKey(Schema.String),
      from: Schema.optionalKey(Text),
      to: Schema.optionalKey(Text),
      calendars: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            account: Schema.String,
          }),
        ),
      ),
      events: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            calendarId: Text,
            calendar: Schema.String,
            title: Schema.String,
            start: Schema.String,
            end: Schema.String,
            allDay: Schema.Boolean,
            timeZone: Text,
            status: Schema.String,
            busy: Schema.Boolean,
            availability: Schema.String,
            location: Text,
          }),
        ),
      ),
      eventsWithoutDate: Schema.optionalKey(Schema.Finite),
      reminders: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            list: Schema.String,
            title: Schema.String,
            due: Text,
            allDay: Schema.Boolean,
            priority: Schema.String,
            notes: Text,
          }),
        ),
      ),
      names: Schema.optionalKey(
        Schema.Array(Schema.Struct({ handle: Schema.String, name: Text })),
      ),
    }),
  ),
  { onExcessProperty: "error" },
);

const isBuilt = () =>
  expect(fs.existsSync(REHEARSAL), "run `bun run check rehearsal` first").toBe(
    true,
  );

/** What the rehearsal prints when it does only `part` and ends. */
export const runRehearsal = async (part: string) => {
  isBuilt();
  const child = Bun.spawn([REHEARSAL], {
    env: { HOME: temporary.home, REHEARSE: part },
    stdout: "pipe",
    stderr: "pipe",
  });
  const said = await new Response(child.stdout).text();
  expect(await new Response(child.stderr).text()).toBe("");
  return said;
};

/** Starts `reader` in the temporary home. Its socket and log are as a real
 * reader's. */
export const rehearse = (reader: string) => {
  isBuilt();
  temporary.home = fs.realpathSync(temporary.home);
  const { home } = temporary;
  const socket = `${pathsIn(home).run}/${reader}.sock`;
  const asked = `${home}/${reader}.asked`;
  const take = () => {
    const lines = fs.readFileSync(asked, "utf8").split("\n").slice(taken, -1);
    taken += lines.length;
    return lines;
  };
  let taken = 0;
  return {
    ...start([REHEARSAL], { REHEARSE: reader }, asked, `${home}/${reader}.log`),
    socket,
    /** What the route asked its made-up app for since the last time. */
    asked: take,
    /** Puts these data in the made-up apps, from the next request on. */
    hold: (data: Data) => {
      fs.writeFileSync(
        `${home}/data.json`,
        JSON.stringify({
          access: "granted",
          calendars: [{ id: "calendar-1", name: "Work", account: "iCloud" }],
          ...data,
        }),
      );
    },
    get: async (url: string) => {
      const reply = await send(socket, request(`GET ${url}`));
      const [head = "", body = ""] = reply.split("\r\n\r\n");
      return { status: Number(head.slice(9, 12)), body: readReply(body) };
    },
    /** The status of a request with another method or `Host`. */
    status: async (method: string, url: string, host: string | null) => {
      const reply = await send(
        socket,
        `${method} ${url} HTTP/1.1\r\n${host === null ? "" : `Host: ${host}\r\n`}Connection: close\r\n\r\n`,
      );
      return Number(reply.slice(9, 12));
    },
  };
};
