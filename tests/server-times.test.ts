// What a date or a time of an agent means on this Mac, and how the finished server
// writes the times of a reader. `bun run check build` makes the server.
import { expect, setDefaultTimeout, test } from "bun:test";
import { Effect } from "effect";
import { asAgent } from "./agent.ts";
import { example, fakeReader, useTemporaryHome } from "./fakes.ts";

useTemporaryHome();

// Right after a build, the first start of a program takes seconds.
setDefaultTimeout(30_000);

/** Starts a calendar. What it gives says what each text means in `zone`, as the
 * start and as the end of a time, or gives the sentence that refuses the text. */
const calendar = () => {
  const asked: Array<ReadonlyArray<string>> = [];
  fakeReader("calendar", {
    "/v1/events": (url) => {
      asked.push([...url.searchParams.values()]);
      return example("events")();
    },
  });
  return (zone: string, texts: ReadonlyArray<string>) =>
    asAgent(
      (agent) =>
        Effect.forEach(
          texts,
          (text) =>
            Effect.map(
              agent.call("read_events", { from: text, to: text }),
              (result) => asked.pop() ?? result,
            ),
          { concurrency: 1 },
        ),
      { zone },
    );
};

test("a date means that whole day on this Mac, east and west of Greenwich", async () => {
  const read = calendar();
  for (const [zone, start, end] of [
    ["Europe/Paris", "2026-12-09T23:00:00.000Z", "2026-12-10T23:00:00.000Z"],
    [
      "America/Los_Angeles",
      "2026-12-10T08:00:00.000Z",
      "2026-12-11T08:00:00.000Z",
    ],
    [
      "Pacific/Kiritimati",
      "2026-12-09T10:00:00.000Z",
      "2026-12-10T10:00:00.000Z",
    ],
  ] as const) {
    expect(await read(zone, ["2026-12-10"]), zone).toEqual([[start, end]]);
  }
});

test("a day that summer time shortens or lengthens ends at its own midnight", async () => {
  const read = calendar();
  expect(await read("Europe/Paris", ["2026-03-29", "2026-10-25"])).toEqual([
    ["2026-03-28T23:00:00.000Z", "2026-03-29T22:00:00.000Z"],
    ["2026-10-24T22:00:00.000Z", "2026-10-25T23:00:00.000Z"],
  ]);
});

test("a day ends when the next date begins, also where that is not midnight", async () => {
  const read = calendar();
  // The clocks change at midnight: the first day starts at 01:00, or the next
  // one does.
  for (const [zone, date, start, end] of [
    ["Africa/Cairo", "2026-04-24", "2026-04-23T22:00", "2026-04-24T21:00"],
    ["Africa/Cairo", "2026-04-23", "2026-04-22T22:00", "2026-04-23T22:00"],
    ["America/Santiago", "2026-09-06", "2026-09-06T04:00", "2026-09-07T03:00"],
    ["America/Santiago", "2026-09-05", "2026-09-05T04:00", "2026-09-06T04:00"],
  ] as const) {
    expect(await read(zone, [date]), `${zone} ${date}`).toEqual([
      [`${start}:00.000Z`, `${end}:00.000Z`],
    ]);
  }
});

test("a time is this Mac's unless it has an offset", async () => {
  const read = calendar();
  const times = {
    "2026-12-10T09:00": "2026-12-10T14:00:00.000Z",
    "2026-12-10T09:00:30": "2026-12-10T14:00:30.000Z",
    "2026-12-10T09:00:00Z": "2026-12-10T09:00:00.000Z",
    "2026-12-10T09:00+01:00": "2026-12-10T08:00:00.000Z",
    // The clocks skip the first and show the second one twice.
    "2026-03-08T02:30": "2026-03-08T07:30:00.000Z",
    "2026-11-01T01:30": "2026-11-01T05:30:00.000Z",
  };
  expect(await read("America/New_York", Object.keys(times))).toEqual(
    Object.values(times).map((time) => [time, time]),
  );
});

test("anything else is refused by name and not guessed", async () => {
  const read = calendar();
  const texts = [
    "",
    "tomorrow",
    "2026-02-30",
    "2026-13-01",
    "2026-02-30T09:00",
    "2026-12-10T25:00",
    "2026-12-10Z",
    "10/12/2026",
    "2026-12-10T09:00:00+0100",
    " 2026-12-10",
    "2026-12-10T09:00é",
  ];
  expect(await read("Europe/Paris", texts)).toEqual(
    texts.map((text) => ({
      failed: `"${text}" is not a date such as 2026-12-10 or a time such as 2026-12-10T09:00 or 2026-12-10T09:00:00+01:00.`,
    })),
  );
});

test("a reader's time comes back in this Mac's zone and a date unchanged", async () => {
  let reminders: ReadonlyArray<object> = [];
  fakeReader("reminders", {
    "/v1/reminders": () => Response.json({ version: 1, reminders }),
  });
  for (const [zone, times] of [
    [
      "Europe/Paris",
      {
        "2026-12-10T09:30:00.000Z": "2026-12-10T10:30:00+01:00",
        "2026-07-01T10:00:00.000Z": "2026-07-01T12:00:00+02:00",
        "2026-12-10": "2026-12-10",
      },
    ],
    [
      "America/St_Johns",
      { "2026-12-10T02:00:00.000Z": "2026-12-09T22:30:00-03:30" },
    ],
  ] as const) {
    reminders = Object.keys(times).map((due) => ({
      id: due,
      list: "Home",
      title: "Milk",
      due,
      allDay: false,
      priority: "none",
      notes: null,
    }));
    expect(
      await asAgent((agent) => agent.call("list_reminders"), { zone }),
    ).toEqual({
      reminders: Object.values(times).map((due, at) => ({
        ...reminders[at],
        due,
      })),
    });
  }
});
