// Times in query strings and replies: RFC 3339 with an offset in, UTC with
// milliseconds out, and nanoseconds since 2001 in between, as Messages counts
// them.

/** 2001-01-01T00:00:00Z, in milliseconds since 1970. */
const MESSAGES_EPOCH = 978_307_200_000;
const LAST = 2n ** 63n - 1n;

const INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})\p{ASCII}(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|z|([+-])(\d{2}):(\d{2}))$/su;

const daysIn = (year: number, month: number) =>
  month === 2
    ? (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
      ? 29
      : 28
    : [4, 6, 9, 11].includes(month)
      ? 30
      : 31;

/** The still percent-encoded query value `raw` in nanoseconds since 2001, or 0
 * for an earlier time. A bare `+` stays a plus sign, because offsets use it.
 * Null when it is no RFC 3339 timestamp with an offset. */
export const parseInstant = (raw: string): bigint | null => {
  let text: string;
  try {
    text = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const parts = INSTANT.exec(text);
  if (parts === null) {
    return null;
  }
  const number = (at: number) => Number(parts[at] ?? 0);
  const [year, month, day] = [number(1), number(2), number(3)];
  const [hour, minute, second] = [number(4), number(5), number(6)];
  const [offsetHour, offsetMinute] = [number(9), number(10)];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysIn(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 60 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    return null;
  }
  const offset =
    (offsetHour * 60 + offsetMinute) * (parts[8] === "-" ? -60_000 : 60_000);
  // A leap second counts as the last nanosecond before it. JavaScript takes the
  // years 0 to 99 for 1900 to 1999. Dates repeat every 400 years, and a year
  // before 2001 gives 0 whichever it is.
  const leap = second === 60;
  const milliseconds =
    Date.UTC(
      year < 100 ? year + 400 : year,
      month - 1,
      day,
      hour,
      minute,
      leap ? 59 : second,
    ) - offset;
  if (
    leap &&
    !new Date(milliseconds + 1000).toISOString().endsWith("-01T00:00:00.000Z")
  ) {
    return null;
  }
  const fraction = leap
    ? 999_999_999n
    : BigInt((parts[7] ?? "").slice(0, 9).padEnd(9, "0"));
  const at = BigInt(milliseconds - MESSAGES_EPOCH) * 1_000_000n + fraction;
  return at < 0n ? 0n : at > LAST ? LAST : at;
};

/** `at`, nanoseconds since 2001, in UTC, such as `2026-12-10T09:30:00.000Z`. */
export const isoAt = (at: bigint) =>
  new Date(Number(at / 1_000_000n) + MESSAGES_EPOCH).toISOString();
