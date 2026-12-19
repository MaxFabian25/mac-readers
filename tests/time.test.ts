import { expect, test } from "bun:test";
import { Effect } from "effect";
import { instant, local } from "../src/time.ts";

const read = (text: string, side: "start" | "end" = "start") =>
  Effect.runSync(
    instant(text, side).pipe(
      Effect.catch(({ message }) => Effect.succeed(message)),
    ),
  );

test("a date means that whole day on this Mac, east and west of Greenwich", () => {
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
    process.env["TZ"] = zone;
    expect(read("2026-12-10")).toBe(start);
    expect(read("2026-12-10", "end")).toBe(end);
  }
});

test("a day that summer time shortens ends at its own midnight", () => {
  process.env["TZ"] = "Europe/Paris";
  expect(read("2026-03-29")).toBe("2026-03-28T23:00:00.000Z");
  expect(read("2026-03-29", "end")).toBe("2026-03-29T22:00:00.000Z");
});

test("a day ends when the next date begins, also where that is not midnight", () => {
  // The clocks change at midnight: the first day starts at 01:00, or the next
  // one does.
  for (const [zone, date, start, end] of [
    ["Africa/Cairo", "2026-04-24", "2026-04-23T22:00", "2026-04-24T21:00"],
    ["Africa/Cairo", "2026-04-23", "2026-04-22T22:00", "2026-04-23T22:00"],
    ["America/Santiago", "2026-09-06", "2026-09-06T04:00", "2026-09-07T03:00"],
    ["America/Santiago", "2026-09-05", "2026-09-05T04:00", "2026-09-06T04:00"],
  ] as const) {
    process.env["TZ"] = zone;
    expect(read(date), `${zone} ${date}`).toBe(`${start}:00.000Z`);
    expect(read(date, "end"), `${zone} ${date}`).toBe(`${end}:00.000Z`);
  }
});

test("a time is this Mac's unless it has an offset", () => {
  process.env["TZ"] = "America/New_York";
  for (const [text, expected] of [
    ["2026-12-10T09:00", "2026-12-10T14:00:00.000Z"],
    ["2026-12-10T09:00:30", "2026-12-10T14:00:30.000Z"],
    ["2026-12-10T09:00:00Z", "2026-12-10T09:00:00.000Z"],
    ["2026-12-10T09:00+01:00", "2026-12-10T08:00:00.000Z"],
  ] as const) {
    expect(read(text)).toBe(expected);
    expect(read(text, "end")).toBe(expected);
  }
});

test("anything else is refused by name and not guessed", () => {
  for (const text of [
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
  ]) {
    expect(read(text)).toStartWith(`"${text}" is not a date`);
  }
});

test("a reader's time comes back in this Mac's zone and a date unchanged", () => {
  process.env["TZ"] = "Europe/Paris";
  expect(local("2026-12-10T09:30:00.000Z")).toBe("2026-12-10T10:30:00+01:00");
  expect(local("2026-07-01T10:00:00.000Z")).toBe("2026-07-01T12:00:00+02:00");
  expect(local("2026-12-10")).toBe("2026-12-10");
});
