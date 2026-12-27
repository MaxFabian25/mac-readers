// The routes of the Calendar, Reminders and Contacts readers, on made-up data and
// through the real server. The replies in tests/replies are the ones that the
// tests of the tools serve too, so both sides agree on every field.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { test as temporary } from "./fakes.ts";
import { event, readReply, rehearse, reminder } from "./rehearsal.ts";
import type { Data } from "./rehearsal.ts";

const example = (name: string) =>
  readReply(fs.readFileSync(`${import.meta.dir}/replies/${name}.json`, "utf8"));
const seconds = (text: string) => Date.parse(text) / 1000;

type Reader = ReturnType<typeof rehearse>;
let calendar: Reader;
let reminders: Reader;
let contacts: Reader;
beforeAll(async () => {
  temporary.home = fs.mkdtempSync("/tmp/mac-readers-");
  [calendar, reminders, contacts] = [
    rehearse("calendar"),
    rehearse("reminders"),
    rehearse("contacts"),
  ];
  for (const reader of [calendar, reminders, contacts]) {
    expect(await reader.starts(), reader.log()).toBe(true);
  }
});
afterAll(async () => {
  for (const reader of [calendar, reminders, contacts]) {
    await reader[Symbol.asyncDispose]();
  }
  fs.rmSync(temporary.home, { recursive: true, force: true });
});

const WEEK =
  "/v1/events?from=2026-12-10T00:00:00Z&to=2026-12-17T00:00:00%2B01:00";

/** The one event that a Mac with `data` serves. */
const served = async (one: ReturnType<typeof event>, data: Data = {}) => {
  calendar.hold({ ...data, events: [one] });
  const { body } = await calendar.get(WEEK);
  return body.events?.[0];
};

describe("every reader", () => {
  test("says in its health what macOS lets it do", async () => {
    for (const [name, reader] of Object.entries({
      calendar,
      reminders,
      contacts,
    })) {
      for (const access of [
        "granted",
        "limited",
        "denied",
        "notDetermined",
      ] as const) {
        reader.hold({ access });
        expect(await reader.get("/v1/health")).toEqual({
          status: 200,
          body: { version: 1, reader: name, access },
        });
      }
    }
  });

  test("reads nothing until macOS lets it", async () => {
    for (const [reader, urls] of [
      [calendar, ["/v1/calendars", WEEK]],
      [reminders, ["/v1/reminders"]],
      [contacts, ["/v1/names?handle=%2B12025550101"]],
    ] as const) {
      reader.asked();
      for (const access of ["denied", "notDetermined"] as const) {
        reader.hold({ access });
        for (const url of urls) {
          const { status, body } = await reader.get(url);
          expect([status, body.error, body.access]).toEqual([
            403,
            "accessNotGranted",
            access,
          ]);
        }
      }
      expect(reader.asked()).toEqual([]);
    }
  });

  test("refuses another method, host or path unread", async () => {
    for (const [reader, url, ...paths] of [
      [calendar, WEEK, "/v1/attendees"],
      [reminders, "/v1/reminders", "/v1/completed"],
      // No route lists contacts.
      [
        contacts,
        "/v1/names?handle=%2B12025550101",
        "/v1/contacts",
        "/v1/names/all",
        "/v1/me",
        "/v1/groups",
      ],
    ] as const) {
      reader.hold({});
      reader.asked();
      for (const method of [
        "POST",
        "PUT",
        "PATCH",
        "DELETE",
        "HEAD",
        "OPTIONS",
      ]) {
        expect(await reader.status(method, url, "localhost"), method).toBe(405);
      }
      for (const host of [
        null,
        "evil.example",
        "localhost.evil.example",
        "evil.example:80",
      ]) {
        expect(await reader.status("GET", url, host), `${host}`).toBe(403);
      }
      for (const path of paths) {
        expect((await reader.get(path)).status, path).toBe(404);
      }
      expect(reader.asked()).toEqual([]);
      for (const host of ["127.0.0.1", "LocalHost", "localhost:80"]) {
        expect(await reader.status("GET", url, host), host).toBe(200);
      }
    }
  });
});

describe("Calendar", () => {
  test("serves the calendars, and the events in order", async () => {
    calendar.hold({
      events: [
        event({
          id: "second",
          calendarId: null,
          start: seconds("2026-12-12T09:00:00Z"),
          end: seconds("2026-12-12T10:30:00Z"),
          location: "Room 1",
        }),
        event({
          id: "first",
          start: seconds("2026-12-11T00:00:00+01:00"),
          end: seconds("2026-12-13T00:00:00+01:00"),
          allDay: true,
          status: "tentative",
          availability: 1,
          location: null,
        }),
      ],
    });
    calendar.asked();
    expect(await calendar.get("/v1/calendars")).toEqual({
      status: 200,
      body: example("calendars"),
    });
    expect(await calendar.get(WEEK)).toEqual({
      status: 200,
      body: example("events"),
    });
    expect(calendar.asked()).toEqual([
      "asked calendars",
      `asked events ${seconds("2026-12-10T00:00:00Z")}.0 ${seconds("2026-12-16T23:00:00Z")}.0`,
    ]);
  });

  // A reader that may read and gets nothing must not say that all is well, nor
  // that the week is free.
  test("that does not answer is an error and not a free week", async () => {
    calendar.hold({ events: [] });
    const free = await calendar.get(WEEK);
    expect([free.status, free.body.events]).toEqual([200, []]);
    for (const [data, error] of [
      [{ calendars: [] }, "noCalendars"],
      [{ outcome: "failed" }, "internal"],
    ] as const) {
      calendar.hold(data);
      for (const url of ["/v1/health", "/v1/calendars", WEEK]) {
        const { status, body } = await calendar.get(url);
        expect([status, body.error], url).toEqual([500, error]);
      }
    }
  });

  // The days depend on the Mac's zone, also far from UTC, on a day when the
  // clocks change and when they change at midnight, so that the next day starts
  // at one o'clock.
  test("names the first and last day of an all-day event in every zone", async () => {
    for (const [zone, start, next, first, last] of [
      [
        "Europe/Paris",
        "2026-12-10T00:00+01:00",
        "2026-12-11T00:00+01:00",
        "2026-12-10",
        "2026-12-10",
      ],
      [
        "Europe/Paris",
        "2026-12-10T00:00+01:00",
        "2026-12-13T00:00+01:00",
        "2026-12-10",
        "2026-12-12",
      ],
      [
        "Europe/Paris",
        "2026-03-29T00:00+01:00",
        "2026-03-30T00:00+02:00",
        "2026-03-29",
        "2026-03-29",
      ],
      [
        "Europe/Paris",
        "2026-10-25T00:00+02:00",
        "2026-10-26T00:00+01:00",
        "2026-10-25",
        "2026-10-25",
      ],
      [
        "Pacific/Pago_Pago",
        "2026-12-10T00:00-11:00",
        "2026-12-11T00:00-11:00",
        "2026-12-10",
        "2026-12-10",
      ],
      [
        "Pacific/Kiritimati",
        "2026-12-10T00:00+14:00",
        "2026-12-11T00:00+14:00",
        "2026-12-10",
        "2026-12-10",
      ],
      [
        "Africa/Cairo",
        "2026-04-23T00:00+02:00",
        "2026-04-24T01:00+03:00",
        "2026-04-23",
        "2026-04-23",
      ],
      [
        "Africa/Cairo",
        "2026-04-24T01:00+03:00",
        "2026-04-25T00:00+03:00",
        "2026-04-24",
        "2026-04-24",
      ],
    ] as const) {
      // EventKit ends the event at the next midnight or a second before it.
      for (const early of [0, 1]) {
        const one = await served(
          event({
            allDay: true,
            start: seconds(start),
            end: seconds(next) - early,
          }),
          { zone },
        );
        expect(
          [one?.start, one?.end, one?.allDay, one?.timeZone],
          `${zone} ${next}`,
        ).toEqual([first, last, true, null]);
      }
    }
    const midnight = seconds("2026-12-10T00:00:00+01:00");
    const short = await served(
      event({ allDay: true, start: midnight, end: midnight }),
    );
    expect([short?.start, short?.end]).toEqual(["2026-12-10", "2026-12-10"]);
  });

  // The reply has a day for these and a time in UTC for the others, so their
  // texts are in another order.
  test("lists events by when they start, also all-day ones", async () => {
    for (const [zone, offset] of [
      ["Europe/Paris", "+01:00"],
      ["America/Los_Angeles", "-08:00"],
    ] as const) {
      const at = (time: string) => seconds(`2026-12-${time}:00${offset}`);
      calendar.hold({
        zone,
        events: [
          event({
            id: "whole 11th",
            allDay: true,
            start: at("11T00:00"),
            end: at("12T00:00"),
          }),
          event({ id: "evening", start: at("10T20:00"), end: at("10T21:00") }),
          event({ id: "night", start: at("10T00:30"), end: at("10T01:00") }),
          event({
            id: "whole 10th",
            allDay: true,
            start: at("10T00:00"),
            end: at("11T00:00"),
          }),
        ],
      });
      const { body } = await calendar.get(WEEK);
      expect(
        body.events?.map(({ id }) => id),
        zone,
      ).toEqual(["whole 10th", "night", "evening", "whole 11th"]);
    }
  });

  test("leaves out a cancelled event, and counts one without a real date", async () => {
    for (const [events, ids, count] of [
      [[event({ status: "cancelled" })], [], 0],
      [[event({ status: "cancelled", start: 1e18 })], [], 0],
      [[event({ start: 1e18 }), event({ id: "real" })], ["real"], 1],
      [[event({ start: -1e18 }), event({ end: 1e18 })], [], 2],
    ] as const) {
      calendar.hold({ events });
      const { status, body } = await calendar.get(WEEK);
      expect([
        status,
        body.events?.map(({ id }) => id),
        body.eventsWithoutDate,
      ]).toEqual([200, [...ids], count]);
    }
  });

  // EventKit has -1 for a calendar that can't say it, and 3 for out of office.
  test("says how each event takes its time", async () => {
    for (const [code, availability, busy] of [
      [-1, "busy", true],
      [0, "busy", true],
      [1, "free", false],
      [2, "tentative", true],
      [3, "busy", true],
    ] as const) {
      expect(
        await served(event({ availability: code })),
        String(code),
      ).toMatchObject({ status: "confirmed", availability, busy });
    }
  });

  test("tells status, free time and a blank place apart", async () => {
    expect(
      await served(
        event({ status: "tentative", availability: 1, location: " \u00a0" }),
      ),
    ).toMatchObject({ status: "tentative", busy: false, location: null });
    expect(await served(event({ status: "confirmed" }))).toMatchObject({
      status: "confirmed",
      busy: true,
      location: "Room 1",
      start: "2026-12-10T09:30:00.000Z",
      end: "2026-12-10T10:00:00.000Z",
    });
    // Milliseconds are cut and not rounded, and the clock may stand before 1970.
    expect(
      await served(event({ start: -0.0004, end: 1796895000.9996 })),
    ).toMatchObject({
      start: "1969-12-31T23:59:59.999Z",
      end: "2026-12-10T09:30:00.999Z",
    });
  });

  test("refuses a window that is missing, broken or too long, unread", async () => {
    calendar.hold({});
    calendar.asked();
    const day = "2026-12-10T00:00:00Z";
    for (const [query, detail] of [
      ["", "query parameter `from` is required"],
      [`from=${day}`, "query parameter `to` is required"],
      [`to=${day}`, "query parameter `from` is required"],
      [`from=${day}&to=${day}`, "`from` must be before `to`"],
      [`from=2026-12-11T00:00:00Z&to=${day}`, "`from` must be before `to`"],
      [
        "from=2026-12-01T00:00:00Z&to=2027-02-03T00:00:01Z",
        "the window is longer than 64 days",
      ],
      [
        `from=${day}&from=${day}`,
        "query parameter `from` appears more than once",
      ],
      [
        `from=${day}&to=2026-12-11T00:00:00Z&calendar=x`,
        "unknown query parameter `calendar`; only `from` and `to` are accepted",
      ],
    ] as const) {
      const { status, body } = await calendar.get(`/v1/events?${query}`);
      expect([status, body.error, body.detail], query).toEqual([
        400,
        "badRequest",
        detail,
      ]);
    }
    for (const broken of [
      "2026-12-10",
      "2026-12-10T00:00:00",
      "2026-12-10T00:00:00%2",
      "2026-12-10T00:00:00%2B1:00",
      "%FF",
      "2026-02-30T00:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-12-10T24:00:00Z",
      "2026-12-10T00:00:00.Z",
      "2026-12-10T00:00:00%2B24:00",
      "2026-12-10T00:00:00Zx",
    ]) {
      const { status, body } = await calendar.get(
        `/v1/events?from=${broken}&to=2026-12-11T00:00:00Z`,
      );
      expect([status, body.detail], broken).toEqual([
        400,
        "`from` is not an RFC 3339 timestamp with an offset, such as 2026-12-10T00:00:00Z",
      ]);
    }
    expect(calendar.asked()).toEqual([]);
    const longest = await calendar.get(
      "/v1/events?from=2026-12-01t00:00:00.5z&to=2027-02-03T01:30:00.5%2B01:30",
    );
    expect([longest.status, longest.body.from, longest.body.to]).toEqual([
      200,
      "2026-12-01T00:00:00.500Z",
      "2027-02-03T00:00:00.500Z",
    ]);
  });
});

describe("Reminders", () => {
  const list = async (url: string, data: Data) => {
    reminders.hold(data);
    const { status, body } = await reminders.get(url);
    expect(status, JSON.stringify(body)).toBe(200);
    return body.reminders?.map(({ id }) => id);
  };
  const due = (id: string, at: string) => reminder({ id, due: seconds(at) });

  test("have exactly these fields, with the undated ones last", async () => {
    reminders.hold({
      reminders: [
        reminder({ id: "undated", notes: " \n" }),
        {
          ...due("timed", "2026-12-10T09:30:00Z"),
          priority: 5,
          notes: "Bring the form",
        },
        {
          ...due("day", "2026-12-10T00:00:00+01:00"),
          day: "2026-12-10",
        },
      ],
    });
    expect(await reminders.get("/v1/reminders")).toEqual({
      status: 200,
      body: example("reminders"),
    });
  });

  test("are the open ones due in the window, by date and then title", async () => {
    const found = [
      due("later", "2026-12-12T08:00:00Z"),
      reminder({ id: "undated" }),
      { ...due("done", "2026-12-11T08:00:00Z"), completed: true },
      due("b", "2026-12-11T08:00:00Z"),
      due("a", "2026-12-11T08:00:00Z"),
      due("at-from", "2026-12-10T00:00:00Z"),
      due("before", "2026-12-09T23:59:59Z"),
      due("at-to", "2026-12-17T00:00:00Z"),
    ];
    reminders.asked();
    expect(
      await list(
        "/v1/reminders?from=2026-12-10T00:00:00Z&to=2026-12-17T00:00:00Z",
        { reminders: found },
      ),
    ).toEqual(["at-from", "a", "b", "later"]);
    // A day more on each side, because EventKit places a date without a time in
    // a zone of its own choosing.
    expect(reminders.asked()).toEqual([
      `asked reminders ${seconds("2026-12-09T00:00:00Z")}.0 ${seconds("2026-12-18T00:00:00Z")}.0`,
    ]);
    expect(
      await list("/v1/reminders?to=2026-12-10T00:00:00Z", { reminders: found }),
    ).toEqual(["before"]);
  });

  // "Due today" must mean today on this Mac, east and west of Greenwich.
  test("without a time belong to their day on this Mac", async () => {
    for (const offset of ["-11:00", "-08:00", "+01:00", "+14:00"]) {
      const day = (id: string, date: string) => ({
        ...due(id, `${date}T00:00:00${offset}`),
        day: date,
      });
      const url = `/v1/reminders?from=2026-12-10T00:00:00${offset}&to=2026-12-11T00:00:00${offset}`;
      expect(
        await list(url.replaceAll("+", "%2B"), {
          reminders: [
            day("yesterday", "2026-12-09"),
            day("today", "2026-12-10"),
            day("tomorrow", "2026-12-11"),
          ],
        }),
        offset,
      ).toEqual(["today"]);
    }
  });

  test("have the priorities of RFC 5545", async () => {
    const values = [0, 1, 4, 5, 6, 9, 10];
    reminders.hold({
      reminders: values.map((priority) =>
        reminder({ id: `${100 + priority}`, priority }),
      ),
    });
    const { body } = await reminders.get("/v1/reminders");
    expect(body.reminders?.map(({ priority }) => priority)).toEqual([
      "none",
      "high",
      "high",
      "medium",
      "low",
      "low",
      "none",
    ]);
  });

  test("that fail or never come do not look like an empty list", async () => {
    // Health reads too, so that it says the same.
    for (const url of ["/v1/reminders", "/v1/health"]) {
      for (const [outcome, status, error] of [
        ["failed", 500, "internal"],
        ["timedOut", 504, "timedOut"],
      ] as const) {
        reminders.hold({ outcome });
        const reply = await reminders.get(url);
        expect([reply.status, reply.body.error], url).toEqual([status, error]);
      }
    }
  });

  test("are not fetched for a bad request", async () => {
    reminders.hold({});
    reminders.asked();
    for (const query of [
      "from=2026-12-17T00:00:00Z&to=2026-12-10T00:00:00Z",
      "to=2026-12-17T00:00:00",
      "to=tomorrow",
      "to=2026-12-17T00:00:00Z&list=x",
      "to=2026-12-17T00:00:00Z&to=2026-12-18T00:00:00Z",
    ]) {
      expect(
        (await reminders.get(`/v1/reminders?${query}`)).status,
        query,
      ).toBe(400);
    }
    expect(reminders.asked()).toEqual([]);
  });
});

describe("Contacts", () => {
  const person = (given: string, family: string, organization = "") => ({
    given,
    family,
    organization,
  });
  const nameOf = async (...names: ReadonlyArray<ReturnType<typeof person>>) => {
    contacts.hold({ contacts: [{ handle: "+12025550101", names }] });
    const { body } = await contacts.get("/v1/names?handle=%2B12025550101");
    return body.names?.[0]?.name;
  };

  test("give one name for each address that is asked", async () => {
    contacts.hold({
      contacts: [
        { handle: "+12025550101", names: [person("Made-up", "Person")] },
        {
          handle: "someone@example.invalid",
          names: [person(" Only ", "", "Ignored Org")],
        },
        { handle: "+12025550102", names: [person("", "", "Made-up Org")] },
        {
          handle: "+12025550103",
          names: [person("First", "Match"), person("Second", "Match")],
        },
        { handle: "+12025550104", names: [person("", "")] },
      ],
    });
    contacts.asked();
    expect(
      await contacts.get(
        "/v1/names?handle=%2B12025550101&handle=someone%40example.invalid&handle=+12025550102&handle=%2B12025550103&handle=%2B12025550105&handle=%2B12025550104",
      ),
    ).toEqual({ status: 200, body: example("names") });
    expect(contacts.asked().length).toBe(6);
  });

  test("give a name only when all that have one agree on it", async () => {
    expect(await nameOf()).toBe(null);
    expect(await nameOf(person("A", "B"))).toBe("A B");
    expect(await nameOf(person("", "B", "Org"))).toBe("B");
    expect(await nameOf(person("", "", "Org"))).toBe("Org");
    expect(await nameOf(person("A", "B"), person("C", "D"))).toBe(null);
    expect(
      await nameOf(
        person("A", "B"),
        person(" A", "B\u00a0", "Org"),
        person("", ""),
      ),
    ).toBe("A B");
  });

  test("still answer when the user shared only some of them", async () => {
    contacts.hold({ access: "limited" });
    expect((await contacts.get("/v1/names?handle=%2B12025550101")).status).toBe(
      200,
    );
  });

  test("that fail are an error and not an unknown name", async () => {
    contacts.hold({ outcome: "failed" });
    const { status, body } = await contacts.get(
      "/v1/names?handle=%2B12025550101",
    );
    expect([status, body.error, body.names]).toEqual([
      500,
      "internal",
      undefined,
    ]);
  });

  test("are asked for nobody's number to see whether they answer", async () => {
    for (const access of ["granted", "limited"] as const) {
      contacts.hold({ access });
      contacts.asked();
      expect((await contacts.get("/v1/health")).status).toBe(200);
      expect(contacts.asked()).toEqual(["asked names +12025550100"]);
      contacts.hold({ access, outcome: "failed" });
      expect((await contacts.get("/v1/health")).status).toBe(500);
    }
    contacts.hold({ access: "denied" });
    contacts.asked();
    expect((await contacts.get("/v1/health")).status).toBe(200);
    expect(contacts.asked()).toEqual([]);
  });

  test("are not read for a bad request", async () => {
    contacts.hold({});
    contacts.asked();
    const many = (count: number) =>
      Array.from(
        { length: count },
        (_, n) => `handle=%2B45${String(n).padStart(8, "0")}`,
      ).join("&");
    for (const query of [
      "",
      "handle=",
      "handle=4512345678",
      "handle=%2B45",
      "handle=%2B1234567890123456",
      "handle=%2B1202555010a",
      "handle=Example%20Bank",
      "handle=1272",
      "handle=someone%40localhost",
      "handle=someone%40.example.invalid",
      "handle=someone%40example.",
      "handle=o'brien%40example.invalid",
      `handle=${"a".repeat(250)}%40b.c`.replace("a", "aa"),
      "handle=%ZZ",
      "name=Made-up",
      "handle=%2B12025550101&all=1",
      many(51),
    ]) {
      const { status, body } = await contacts.get(`/v1/names?${query}`);
      expect([status, body.error], query).toEqual([400, "badRequest"]);
    }
    expect(contacts.asked()).toEqual([]);
    const { status, body } = await contacts.get(`/v1/names?${many(50)}`);
    expect([status, body.names?.length]).toEqual([200, 50]);
  });
});
