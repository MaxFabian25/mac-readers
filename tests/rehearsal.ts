// The readers of Calendar, Reminders and Contacts without their data: the
// program in blood/rehearsal runs their server, sandbox and routes on made-up
// data. It asks macOS for no permission. `bun run check rehearsal` builds it.
import { expect } from "bun:test";
import * as fs from "node:fs";
import { pathsIn } from "../src/readers.ts";
import { test as temporary } from "./fakes.ts";
import { request, send } from "./reader.ts";

export const REHEARSAL = `${import.meta.dir}/../target/rehearsal`;

const EVENT = {
  id: "event-1",
  calendarId: "calendar-1" as string | null,
  calendar: "Work",
  title: "Planning",
  /** Seconds since 1970. */
  start: Date.UTC(2026, 11, 10, 9, 30) / 1000,
  end: Date.UTC(2026, 11, 10, 10) / 1000,
  allDay: false,
  timeZone: "Europe/Paris" as string | null,
  status: "confirmed",
  free: false,
  location: "Room 1" as string | null,
};
const REMINDER = {
  id: "reminder-1",
  list: "Home",
  title: "Milk",
  notes: null as string | null,
  /** Seconds since 1970. */
  due: null as number | null,
  /** The day, for a due date without a time. */
  day: null as string | null,
  priority: 0,
  completed: false,
};
export const event = (values: Partial<typeof EVENT>) => ({
  ...EVENT,
  ...values,
});
export const reminder = (values: Partial<typeof REMINDER>) => ({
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
  readonly events?: ReadonlyArray<typeof EVENT>;
  readonly reminders?: ReadonlyArray<typeof REMINDER>;
  readonly contacts?: ReadonlyArray<{
    readonly handle: string;
    readonly names: ReadonlyArray<{
      readonly given: string;
      readonly family: string;
      readonly organization: string;
    }>;
  }>;
}

/** Starts `reader` in the temporary home. Its socket and log are as a real
 * reader's. */
export const rehearse = (reader: string) => {
  expect(fs.existsSync(REHEARSAL), "run `bun run check rehearsal` first").toBe(
    true,
  );
  temporary.home = fs.realpathSync(temporary.home);
  const { home } = temporary;
  const socket = `${pathsIn(home).run}/${reader}.sock`;
  const [logged, asked] = [`${home}/${reader}.log`, `${home}/${reader}.asked`];
  fs.rmSync(logged, { force: true });
  const child = Bun.spawn([REHEARSAL], {
    cwd: home,
    env: { HOME: home, REHEARSE: reader },
    stdout: Bun.file(asked),
    stderr: Bun.file(logged),
  });
  const log = () => fs.readFileSync(logged, "utf8");
  const take = () => {
    const lines = fs.readFileSync(asked, "utf8").split("\n").slice(taken, -1);
    taken += lines.length;
    return lines;
  };
  let taken = 0;
  return {
    child,
    socket,
    log,
    /** What the route asked its made-up app for since the last time. */
    asked: take,
    starts: async () => {
      while (child.exitCode === null && child.signalCode === null) {
        if (fs.existsSync(logged) && log().includes("listening on")) {
          return true;
        }
        await Bun.sleep(5);
      }
      return false;
    },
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
      return { status: Number(head.slice(9, 12)), body: JSON.parse(body) };
    },
    /** The status of a request with another method or `Host`. */
    status: async (method: string, url: string, host: string | null) => {
      const reply = await send(
        socket,
        `${method} ${url} HTTP/1.1\r\n${host === null ? "" : `Host: ${host}\r\n`}Connection: close\r\n\r\n`,
      );
      return Number(reply.slice(9, 12));
    },
    [Symbol.asyncDispose]: async () => {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
};
