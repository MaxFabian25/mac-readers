// What a text in the Messages database says, and whether an agent may see it.
// `read` is the one way from a row of the database to a body. Another
// repository imports this file as "mac-readers/message-text", so it imports
// nothing, and a change to an exported name breaks that build at its next
// update.

/** Who wrote a text, which decides how strict the rule for codes is. A text
 * between people is judged less strictly, so naming the wrong writer can show a
 * code. */
export type Writer =
  /** The user, to the other participants of the conversation. `to` holds all of
   * them, because one that is no person makes the rule strict. */
  | { readonly kind: "user"; readonly to: ReadonlyArray<string> }
  /** Someone else, with the address that Messages has for them. */
  | { readonly kind: "other"; readonly from: string | null };

export type Read =
  | { readonly status: "text"; readonly text: string }
  /** It looks like it holds a sign-in or payment code. */
  | { readonly status: "code" }
  /** It could not be decoded. */
  | { readonly status: "unreadable" };

/** Messages marks each attachment's place in the body with this character. */
const ATTACHMENT_MARK = "\u{fffc}";

/** The body of a text without its attachment marks. `text` and
 * `attributedBody` are the columns of those names in `message`, as stored: the
 * second is read when the first is empty or not UTF-8. */
export const read = (
  text: Uint8Array | null,
  attributedBody: Uint8Array | null,
  writer: Writer,
): Read => {
  const body = stored(text, attributedBody)?.replaceAll(ATTACHMENT_MARK, "");
  if (body === undefined) {
    return { status: "unreadable" };
  }
  return holdsCode(body, !isFromPerson(writer))
    ? { status: "code" }
    : { status: "text", text: body };
};

const stored = (text: Uint8Array | null, attributedBody: Uint8Array | null) => {
  const plain = text === null || text.length === 0 ? undefined : utf8(text);
  if (plain !== undefined) {
    return plain;
  }
  if (attributedBody !== null) {
    return archived(attributedBody);
  }
  return text === null || text.length === 0 ? "" : undefined;
};

const strict = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const utf8 = (bytes: Uint8Array) => {
  try {
    return strict.decode(bytes);
  } catch {
    return undefined;
  }
};

// The `attributedBody` column is an `NSAttributedString` that `NSArchiver` wrote
// in Apple's `typedstream` format. The archive starts with 04 0b "streamtyped"
// and the version 81 e8 03. The string's text is the first C string in it: the
// type descriptor 84 01 2b, a length, and that many UTF-8 bytes. A length byte
// below 81 is the length; 81 is followed by a little-endian 16-bit number, and
// 82 by a 32-bit one. Any other shape gives nothing: this never guesses at a
// text.
const HEADER = Uint8Array.from([
  0x04, 0x0b, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d, 0x74, 0x79, 0x70, 0x65, 0x64,
  0x81, 0xe8, 0x03,
]);
const C_STRING = Uint8Array.from([0x84, 0x01, 0x2b]);

const startsAt = (bytes: Uint8Array, part: Uint8Array, at: number) =>
  part.every((byte, offset) => bytes[at + offset] === byte);

const archived = (archive: Uint8Array) => {
  if (!startsAt(archive, HEADER, 0)) {
    return undefined;
  }
  const found = archive.findIndex(
    (byte, at) =>
      byte === C_STRING[0] &&
      at >= HEADER.length &&
      startsAt(archive, C_STRING, at),
  );
  if (found === -1) {
    return undefined;
  }
  const [length, start] = lengthAt(archive, found + C_STRING.length);
  return start + length > archive.length
    ? undefined
    : utf8(archive.subarray(start, start + length));
};

/** The length written at `at` and where the text after it starts. A length that
 * is cut off or of another kind is longer than any archive. */
const lengthAt = (archive: Uint8Array, at: number): [number, number] => {
  const tag = archive[at] ?? 0xff;
  if (tag < 0x81) {
    return [tag, at + 1];
  }
  const start = at + (tag === 0x81 ? 3 : 5);
  return tag > 0x82 || start > archive.length
    ? [Infinity, start]
    : [
        archive
          .subarray(at + 1, start)
          .reduceRight((sum, byte) => sum * 256 + byte, 0),
        start,
      ];
};

// Keeps one-time codes away from the agent. A text that looks like it holds a
// sign-in or payment code is served without its body. The README's known limits
// say which codes can still get through.

/** Words that mark a code in a person's text, in English and Danish. A word
 * counts where it starts a word, so `verif` also matches `verification` and
 * `code` matches `codes`. */
const CODE_WORDS = [
  "2fa",
  "adgangskode",
  "bekræft",
  "code",
  "engangskode",
  "kode",
  "log in",
  "log-in",
  "logge ind",
  "logging in",
  "login",
  "one-time",
  "otp",
  "passcode",
  "password",
  "pin",
  "sign in",
  "sign-in",
  "signin",
  "sikkerhedskode",
  "verif",
];
const CODE_WORD = new RegExp(
  `(?<![\\p{Alphabetic}\\p{N}])(?:${CODE_WORDS.join("|")})`,
  "u",
);

/** An email address, or a phone number of at least 8 digits with an optional
 * leading `+`. Anything else is a short code or a named sender such as a
 * bank's. */
const isPerson = (address: string) =>
  /^\+?[0-9]{8,}$/.test(address) || /^[^@]+@.*\./su.test(address);

/** A text that the user sent is judged as a person's only when everyone it went
 * to is a person. */
const isFromPerson = (writer: Writer) =>
  writer.kind === "user"
    ? writer.to.length > 0 && writer.to.every(isPerson)
    : writer.from !== null && isPerson(writer.from);

/** True when `raw` must not be served. Any digits in the shape of a code are
 * enough from a short number or a named sender, and so is a link beside a code
 * word. A person's text also needs a code word, unless it is nothing but six
 * digits. MitID is Denmark's national sign-in. */
const holdsCode = (raw: string, fromOther: boolean) => {
  // Every kind of dash as "-", and a space that does not break as a plain one.
  const text = raw
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/(?!\p{ASCII})\p{White_Space}/gu, " ");
  const lower = text.toLowerCase();
  if (lower.includes("mitid") || isSixDigits(text)) {
    return true;
  }
  const codeWord = CODE_WORD.test(lower);
  return (
    ((fromOther || codeWord) && hasDigitRun(text, codeWord)) ||
    (codeWord && (hasMixedCode(text) || (fromOther && lower.includes("://"))))
  );
};

/** `482913`, or `482-913` with any one character between the halves. */
const isSixDigits = (text: string) =>
  /^\p{White_Space}*[0-9]{3}(?:(?![0-9])\p{ASCII})?[0-9]{3}\p{White_Space}*$/u.test(
    text,
  );

/** True when `text` holds five to ten capital letters and digits together, with
 * some of each, such as `A7K93Q` or `A7K-93Q`. */
const hasMixedCode = (text: string) =>
  text.split(/[^A-Za-z0-9-]/).some((part) => {
    const group = part.replaceAll("-", "");
    return (
      /^[A-Z0-9]{5,10}$/.test(group) &&
      /[A-Z]/.test(group) &&
      /[0-9]/.test(group)
    );
  });

/** Whole groups only: never take the first eight digits of a longer number. */
const hasDigitRun = (text: string, codeWord: boolean) => {
  let joined = 0;
  let possiblePhone = false;
  const parts = text.match(/[0-9]+|[^0-9]+/g) ?? [];
  for (const [at, part] of parts.entries()) {
    if (part === " " || part === "-") {
      continue;
    }
    // 482.913, and not a price such as 12.50.
    if (
      part === "." &&
      parts[at - 1]?.length === 3 &&
      parts[at + 1]?.length === 3
    ) {
      continue;
    }
    if (/^[0-9]/.test(part)) {
      if (part.length >= 4 && part.length <= 8) {
        return true;
      }
      if (part.length < 4) {
        joined += part.length;
        continue;
      }
    }
    if (hasSplitCode(joined, possiblePhone)) {
      return true;
    }
    joined = 0;
    possiblePhone = !codeWord && part.endsWith("+");
  }
  return hasSplitCode(joined, possiblePhone);
};

/** Joining groups of at most three digits reaches four to six digits first.
 * Further groups, such as an amount, cannot undo that match. Without a code
 * word, allow a longer international number such as `+45 12 34 56 78`. */
const hasSplitCode = (digits: number, possiblePhone: boolean) =>
  digits >= 4 && !(possiblePhone && digits >= 9 && digits <= 15);
