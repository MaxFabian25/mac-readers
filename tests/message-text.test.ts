// What a text in the Messages database says, and the filter for login codes, on
// made-up texts and on archives that NSArchiver wrote on a Mac from made-up
// strings (tests/fixtures/attributed-body/make.swift). The Messages reader has the
// same in Blood, and the last tests ask it everything that the others ask here.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { Schema } from "effect";
import { read as readHere } from "../src/message-text.ts";
import type { Writer } from "../src/message-text.ts";
import { test as temporary, useTemporaryHome } from "./fakes.ts";
import { runRehearsal } from "./rehearsal.ts";

useTemporaryHome();

type Asked = Parameters<typeof readHere>;
/** Everything that a test of this file has asked. */
const asked: Array<Asked> = [];
const read = (...question: Asked) => {
  asked.push(question);
  return readHere(...question);
};

const archive = (name: string): Uint8Array =>
  fs.readFileSync(`${import.meta.dir}/fixtures/attributed-body/${name}.bin`);
const bytes = (text: string) => new TextEncoder().encode(text);

const from = (address: string | null): Writer => ({
  kind: "other",
  from: address,
});
const PERSON = from("+12025550101");
const BANK = from("Example Bank");

const says = (text: string) => ({ status: "text", text }) as const;
const CODE = { status: "code" } as const;
const UNREADABLE = { status: "unreadable" } as const;

/** What is read of a text whose body is in the `text` column. */
const plain = (text: string, writer: Writer) => read(bytes(text), null, writer);
/** What is read of a person's text whose body is only in the archive. */
const decode = (blob: Uint8Array) => read(null, blob, PERSON);

const hidden = (writer: Writer, ...texts: ReadonlyArray<string>) => {
  for (const text of texts) {
    expect(plain(text, writer), text).toEqual(CODE);
  }
};
const shown = (writer: Writer, ...texts: ReadonlyArray<string>) => {
  for (const text of texts) {
    expect(plain(text, writer), text).toEqual(says(text));
  }
};

test("the module stands alone, because another repository imports it", () => {
  const source = fs.readFileSync(
    `${import.meta.dir}/../src/message-text.ts`,
    "utf8",
  );
  expect(new Bun.Transpiler({ loader: "ts" }).scanImports(source)).toEqual([]);
  expect(source).not.toMatch(/\b(?:Bun|process|require|fetch|globalThis)\b/);
});

describe("codes", () => {
  test("people are long numbers and email addresses", () => {
    for (const person of [
      "+12025550101",
      "12345678",
      "someone@example.invalid",
    ]) {
      shown(from(person), "See you at 1430");
    }
    for (const other of [
      "1234",
      "+4512",
      "1272",
      "12345",
      "123456",
      "1234567",
      "+12345",
      "+123456",
      "+1234567",
      "Example Bank",
      "MitID",
      "@example",
      "someone@localhost",
      "",
    ]) {
      hidden(from(other), "See you at 1430");
    }
  });

  test("short codes and named senders lose any run of four to eight digits", () => {
    hidden(
      BANK,
      "482913 er din kode",
      "Engangskode: 482 913",
      "Use 48291366 to sign in",
      "G-482913",
      "Ref 4829",
      "Din MitID er klar",
      "MITID",
      "mItId",
      "Kode 123-456",
      "123-456",
      "Kode 482913 123,56 kr",
      "Kode 482913 11-12-2026",
      "Kode 482913 1234,56 kr",
      "Kode 4829 11-12-2026",
      "Kode 48291366 1234,56 kr",
      "Kode 48291366 12,50 kr",
      "+1 123 456 789 012 345",
    );
    shown(
      BANK,
      "Your parcel is on its way",
      "Ref 482",
      "Order 482913661",
      "+45 12 34 56 78",
      "+123 456 789 012 345",
    );
  });

  test("codes in other shapes are found beside a code word", () => {
    for (const writer of [PERSON, BANK]) {
      hidden(
        writer,
        "Use 482913 to sign in to Example.",
        "Signing in? 482913",
        "Log in with 482913",
        "Brug 482913 for at logge ind",
        "Your code is 482.913",
        "Your code is 482\u2013913",
        "Your code is 482\u2011913",
        "Your code is 482\u00a0913",
        "Your code is 482\u202f913",
        "Your code is A7K-93Q",
        "Your code is A7K\u201393Q",
        "Your code is A7K93Q.",
        "Your code is A7K9Q",
        "482913",
        " 482913\n",
        "482-913",
        "482\u00a0913",
      );
    }
    shown(
      PERSON,
      "Gate A12, order code to follow",
      "The code is 4.50 a page",
      "4829131",
      "1430",
      "Meet me at 48-29-13",
      "Room A7K93Q",
      "The code is for B12A",
    );
    const link = "Sign in: https://example.invalid/t/abcdef";
    hidden(BANK, link);
    shown(PERSON, link);
    shown(BANK, "Your parcel: https://example.invalid/t/abcdef");
  });

  // When one of these starts to fail, the filter got better and the README's
  // known limits must change.
  test("the documented gaps are still the gaps", () => {
    shown(PERSON, "Ihre TAN: 482913", "Tu clave es 482913", "48291366");
    shown(BANK, "A7K93Q");
    for (const writer of [PERSON, BANK]) {
      shown(
        writer,
        "Your code is 482913661",
        "Your code is a7k93q",
        "Your code is ABCDEF",
      );
    }
  });

  test("a neighbouring number does not hide a split code", () => {
    for (const writer of [PERSON, BANK]) {
      hidden(
        writer,
        "Kode 482-913 123,56 kr",
        "Kode +482 913 123,56 kr",
        "Kode +123 482-913",
        "Kode 482 913 123,56 kr",
        "Kode 482 913 11-12-26",
        "Koden er 482-913 123,56 kr",
        "Kode 12 34 11-12-26",
        "Kode 11-12-26 48 29 13 66",
        "Kode 482913661 48-29",
      );
    }
    const alone = ["482 913 123,56 kr", "123 482-913", "482-913 123-456"];
    hidden(BANK, ...alone);
    shown(PERSON, ...alone);
    shown(BANK, "Ref 12  34", "Ref 12.34", "Ref 12\n34", "9 482913661 123");
  });

  test("a person loses digits only beside a code word", () => {
    hidden(
      PERSON,
      "Your code is 4829-13",
      "Koden er 4829",
      "Engangskode 482913",
      "bekræftelseskode: 1234 5678",
      "OTP 123456",
      "My PIN is 4321",
      "password 98765",
      "Login with 22334455",
      "verification 556677",
      "Passcode 556677",
      "Verify with 556677",
      "Din sikkerhedskode: 556677",
      "2FA: 556677",
      "One-time number 556677",
      "adgangskode 1111",
      "Brug MitID",
      "MITID",
      "Koden er 482913 11-12-2026",
    );
    shown(
      PERSON,
      "See you at 1430",
      "Shopping 2026",
      "Call me on +45 12 34 56 78",
      "Your code is ABC-DEF",
      "The code is 482913661",
      "Encoded 1234",
    );
  });
});

describe("reading", () => {
  const ASCII = archive("ascii");

  test("the text column comes first and the archive fills in for it", () => {
    expect(read(bytes("Hello"), ASCII, PERSON)).toEqual(says("Hello"));
    for (const unusable of [null, bytes(""), Uint8Array.of(0xff)]) {
      expect(read(unusable, ASCII, PERSON)).toEqual(
        says("Synthetic fixture text."),
      );
    }
  });

  test("a body that cannot be decoded is unreadable and not empty", () => {
    const broken = Uint8Array.of(0xff);
    const other = bytes("not an archive");
    for (const [text, body] of [
      [broken, null],
      [broken, other],
      [null, other],
      [bytes(""), bytes("")],
    ] as const) {
      expect(read(text, body, PERSON)).toEqual(UNREADABLE);
    }
    for (const nothing of [null, bytes("")]) {
      expect(read(nothing, null, PERSON)).toEqual(says(""));
    }
  });

  test("a body comes without its attachment marks and is judged without them", () => {
    expect(plain("\ufffcLook at this\ufffc", PERSON)).toEqual(
      says("Look at this"),
    );
    expect(plain("Your code is 48\ufffc29", PERSON)).toEqual(CODE);
  });

  test("a code in the archive is hidden too", () => {
    const changed = Uint8Array.from(ASCII);
    const at = Buffer.from(ASCII).indexOf("Synthetic");
    expect(at).toBeGreaterThan(0);
    changed.set(bytes("code 4829"), at);
    expect(decode(changed)).toEqual(CODE);
  });

  test("a text from an unknown address is judged like a bank's", () => {
    for (const writer of [BANK, from(null)]) {
      expect(plain("Ref 4829", writer)).toEqual(CODE);
    }
    expect(plain("Ref 4829", PERSON)).toEqual(says("Ref 4829"));
  });

  test("a text the user sent is a person's only when everyone it went to is one", () => {
    const sentTo = (...to: ReadonlyArray<string>) =>
      plain("Ref 4829", { kind: "user", to });
    expect(sentTo("+12025550101", "someone@example.invalid")).toEqual(
      says("Ref 4829"),
    );
    for (const others of [
      ["+12025550101", "Example Bank"],
      ["Example Bank", "+12025550101"],
      ["1234"],
      [],
    ]) {
      expect(sentTo(...others), others.join()).toEqual(CODE);
    }
  });
});

describe("the archive", () => {
  /** Each fixture and the string that make.swift archived into it. */
  const FIXTURES = {
    ascii: "Synthetic fixture text.",
    danish: "Blåbærgrød på Ærø",
    emoji: "Synthetic 👋🏽 fixture 🎉",
    attachment: "Before \ufffc after",
    empty: "",
    "bytes-600": "abcdefghij".repeat(60),
    "bytes-40000": "abcdefghij".repeat(4_000),
  };
  const fixtures = Object.entries(FIXTURES).map(([name, archived]) => ({
    name,
    archived,
    blob: archive(name),
    whole: says(archived.replace("\ufffc", "")),
  }));
  /** Comes right before the length of the string. */
  const MARK = Buffer.from([0x84, 0x01, 0x2b]);
  const lengthAt = (blob: Uint8Array) => Buffer.from(blob).indexOf(MARK) + 3;

  test("every fixture decodes to the string that was archived", () => {
    for (const { name, blob, whole } of fixtures) {
      expect(decode(blob), name).toEqual(whole);
    }
  });

  test("a cut blob is unreadable until its text is whole", () => {
    for (const { name, archived, blob, whole } of fixtures) {
      const end =
        archived === ""
          ? lengthAt(blob) + 1
          : Buffer.from(blob).indexOf(archived) + bytes(archived).length;
      for (let cut = 0; cut <= blob.length; cut++) {
        const read = decode(blob.subarray(0, cut));
        const right = Bun.deepEquals(read, cut < end ? UNREADABLE : whole);
        expect(right, `${name} cut at ${cut}`).toBe(true);
      }
    }
  });

  test("any other shape is unreadable", () => {
    const changed = (name: string, at: number, to: number) => {
      const blob = Uint8Array.from(archive(name));
      blob[at] = to;
      return blob;
    };
    const ascii = archive("ascii");
    const twoBytes = archive("bytes-600");
    for (const [name, blob] of Object.entries({
      "empty input": new Uint8Array(),
      "plain text": bytes("Synthetic fixture text."),
      "no header": changed("ascii", 2, 0x53),
      "another version": changed("ascii", 14, 0xe9),
      "bytes that are not UTF-8": changed(
        "danish",
        archive("danish").indexOf(0xc3),
        0xff,
      ),
      "an unknown length tag": changed("bytes-600", lengthAt(twoBytes), 0x83),
      "no C string": changed("ascii", lengthAt(ascii) - 1, 0x40),
    })) {
      expect(decode(blob), name).toEqual(UNREADABLE);
    }
  });

  test("no flipped byte throws", () => {
    for (const { blob } of fixtures.filter(({ blob }) => blob.length < 4096)) {
      for (let at = 0; at < blob.length; at++) {
        for (const to of [0x00, 0x7f, 0x80, 0x81, 0x82, 0x83, 0x84, 0xff]) {
          const flipped = Uint8Array.from(blob);
          flipped[at] = to;
          decode(flipped);
        }
      }
    }
  });
});

describe("the Messages reader in Blood", () => {
  const readAnswers = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Array(Schema.Unknown)),
    { onExcessProperty: "error" },
  );
  /** What the reader makes of each question. */
  const readInBlood = async (questions: ReadonlyArray<Asked>) => {
    fs.writeFileSync(
      `${temporary.home}/texts.json`,
      JSON.stringify(
        questions.map(([text, body, writer]) => ({
          text: text && [...text],
          body: body && [...body],
          to: writer.kind === "user" ? writer.to : null,
          from: writer.kind === "user" ? null : writer.from,
        })),
      ),
    );
    return readAnswers(await runRehearsal("texts"));
  };
  const readsTheSame = async (questions: ReadonlyArray<Asked>) => {
    const answers = await readInBlood(questions);
    expect(answers).toHaveLength(questions.length);
    questions.forEach((question, at) => {
      const { status, ...said } = readHere(...question);
      const expected = { status, text: "text" in said ? said.text : null };
      if (!Bun.deepEquals(answers[at], expected)) {
        expect(answers[at], JSON.stringify(question)).toEqual(expected);
      }
    });
  };

  test("reads all of the above in the same way", async () => {
    expect(asked.length).toBeGreaterThan(40_000);
    // Of the tens of thousands of cuts of the longest archive, some are enough.
    const long = (blob: Uint8Array | null) => (blob?.length ?? 0) > 1_000;
    let left = 0;
    await readsTheSame(
      asked.filter(([, body]) => !long(body) || left++ % 997 === 0),
    );
  }, 60_000);

  test("reads random texts in the same way", async () => {
    // Always the same, so that a failure comes again.
    let seed = 20_261_226;
    const below = (most: number) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) & 0x7fffffff;
      return (seed >> 8) % most;
    };
    const parts =
      "code|kode|Pin|PIN|MitID|verif|bekræft|BEKRÆFT|log in|https://x.invalid|482913|482-913|1430|12|3|A7K93Q|A7K|+45|.|,|-|\u2013|\u2212| |\n|\u00a0|\u2003|\ufeff|\u0085|\u0000|\ufffc|é|ß|Σ|ſ|K|🎉|x".split(
        "|",
      );
    const writers: ReadonlyArray<Writer> = [
      PERSON,
      BANK,
      from(null),
      from("a@b.c@d"),
      from("+1234567"),
      from("+12345678"),
      from("٣٣٣٣٣٣٣٣"),
      { kind: "user", to: [] },
      { kind: "user", to: ["+12025550101", "1272"] },
      { kind: "user", to: ["+12025550101"] },
    ];
    const questions = Array.from({ length: 20_000 }, (): Asked => {
      const text = Array.from(
        { length: below(9) },
        () => parts[below(parts.length)],
      ).join(below(3) === 0 ? " " : "");
      const writer = writers[below(writers.length)] ?? PERSON;
      return [bytes(text), null, writer];
    });
    const found = Map.groupBy(questions, (one) => readHere(...one).status);
    expect(found.get("code")?.length).toBeGreaterThan(2_000);
    expect(found.get("text")?.length).toBeGreaterThan(2_000);
    await readsTheSame(questions);
  }, 60_000);

  // JavaScript makes two characters of a small İ, so that the word `pin` is not
  // in it, and Blood makes one. Blood hides more there.
  test("differs in one letter, which has a small form of its own in Turkish", async () => {
    const question: Asked = [bytes("PİN 482913 7"), null, PERSON];
    expect(readHere(...question).status).toBe("text");
    expect(await readInBlood([question])).toEqual([
      { status: "code", text: null },
    ]);
  });
});
