// Times as a person at this Mac would write and read them.
import { DateTime, Effect, Option, Schema } from "effect";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?$/;
const OFFSET = /(Z|[+-]\d{2}:\d{2})$/;

export class NotATime extends Schema.TaggedError<
  NotATime,
  { readonly brand: unique symbol }
>()("NotATime", { message: Schema.String }) {}

/** The UTC timestamp that `text` means on this Mac. A date stands for its
 * first moment as a start and for its last as an end. */
export const instant = (
  text: string,
  side: "start" | "end",
): Effect.Effect<string, NotATime> => {
  const bare = text.replace(OFFSET, "");
  const isDate = DATE.test(text);
  if (isDate || TIME.test(bare)) {
    // An impossible date such as 2026-02-30 rolls over, so the date that
    // comes back differs from the one that went in.
    const date = bare.slice(0, 10);
    const day = DateTime.make(`${date}T00:00:00Z`);
    if (Option.isSome(day) && DateTime.formatIsoDate(day.value) === date) {
      // A day ends when the next date begins. Where the clocks change at
      // midnight, that is neither 24 hours later nor at the same time of day.
      const first =
        side === "end" ? DateTime.add(day.value, { days: 1 }) : day.value;
      const read = DateTime.makeZoned(
        isDate ? `${DateTime.formatIsoDate(first)}T00:00:00` : text,
        {
          timeZone: DateTime.zoneMakeLocal(),
          adjustForTimeZone: bare === text,
        },
      );
      if (Option.isSome(read)) {
        return Effect.succeed(DateTime.formatIso(read.value));
      }
    }
  }
  return Effect.fail(
    new NotATime({
      message: `"${text}" is not a date such as 2026-12-10 or a time such as 2026-12-10T09:00 or 2026-12-10T09:00:00+01:00.`,
    }),
  );
};

/** A reader's UTC timestamp in this Mac's time zone. A date stays a date. */
export const local = (text: string): string =>
  DATE.test(text)
    ? text
    : Option.match(DateTime.make(text), {
        onNone: () => text,
        onSome: (at) =>
          DateTime.formatIsoOffset(
            DateTime.setZone(at, DateTime.zoneMakeLocal()),
          ).replace(/\.\d{3}/, ""),
      });
