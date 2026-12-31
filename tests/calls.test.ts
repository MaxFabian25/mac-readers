// How `scripts/check-binaries.ts` counts the places that open a file.
import { expect, test } from "bun:test";
import { callsTo } from "../scripts/calls.ts";

/** Machine code as `otool -tV` prints it, one instruction on each line. */
const code = (...lines: ReadonlyArray<string>) =>
  [
    "program:",
    "(__TEXT,__text) section",
    ...lines.map(
      (line, at) =>
        `${(0x100000b00 + at * 4).toString(16).padStart(16, "0")}\t${line}`,
    ),
  ].join("\n");

const OPEN = "0x1000459c0 ; symbol stub for: _open";
/** What stands in several places: from 0x100000b04 to 0x100000b0c. */
const SHARED = ["ret", "mov\tx0, x21", "mov\tw1, #0x1", `b\t${OPEN}`];

test("a call counts, and one of another function doesn't", () => {
  expect(callsTo("open", code(`bl\t${OPEN}`, `bl\t${OPEN}`, "ret"))).toBe(2);
  expect(callsTo("open", code(`bl\t${OPEN}at`, "ret"))).toBe(0);
});

test("each place that goes to a shared piece counts", () => {
  const one = [...SHARED, "bl\t0x100000b04", "ret"];
  expect(callsTo("open", code(...one))).toBe(1);
  expect(callsTo("open", code(...one, "bl\t0x100000b04"))).toBe(2);
  // One that joins in the middle, one that jumps, and one that calls directly.
  expect(
    callsTo(
      "open",
      code(...one, "bl\t0x100000b08", "b.eq\t0x100000b04", `bl\t${OPEN}`),
    ),
  ).toBe(4);
});

test("a call elsewhere and an instruction without a target don't count", () => {
  expect(
    callsTo(
      "open",
      code(...SHARED, "bl\t0x100000b00", "mov\tx0, #0x100000b04"),
    ),
  ).toBe(1);
});

test("a function that ends with the call counts, also when nothing here calls it", () => {
  expect(callsTo("open", code(...SHARED))).toBe(1);
});
