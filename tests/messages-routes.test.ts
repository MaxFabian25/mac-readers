// The finished Messages reader's routes on a made-up database: what each reply
// holds, what it leaves out, how pages follow each other, and which requests are
// refused before anything is read.
import {
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import * as fs from "node:fs";
import { archive, chatDb, DAY, ns, readBody } from "./chat-db.ts";
import type { ChatDb } from "./chat-db.ts";
import { useTemporaryHome } from "./fakes.ts";
import { useReader } from "./reader.ts";

useTemporaryHome();
// Each test starts the reader, which takes seconds on a busy Mac.
setDefaultTimeout(20_000);
const reader = useReader();
const reply = reader.get;

let file: ChatDb;
/** Puts an empty database in the place of the one that is there. */
const empty = () => {
  file.writer.close();
  fs.rmSync(file.path);
  file = chatDb(file.path);
  return file;
};
const idsOf = (rows: ReadonlyArray<{ readonly id: number }> = []) =>
  rows.map(({ id }) => id);

/** A person, a short code and a bank's named sender, each in a direct
 * conversation, and a named group with the person and the short code. */
beforeEach(() => {
  file = chatDb(reader.path);
  file.handle(1, "+12025550101");
  file.handle(2, "1272");
  file.handle(3, "Example Bank");
  file.handle(4, "someone@example.invalid");
  file.chat(1, { handles: [1] });
  file.chat(2, { list: 1, handles: [2] });
  file.chat(3, { list: 2, handles: [3] });
  file.chat(4, { name: "Made-up group", handles: [1, 2] });
  file.chat(5, { handles: [4] });
});

/** An example reply that the tools' tests serve too, so that both sides agree
 * on every field. */
const example = (name: string) =>
  readBody(fs.readFileSync(`${import.meta.dir}/replies/${name}.json`, "utf8"));

const textOf = async (conversation: number, id: number) => {
  const { body } = await reply(
    `/v1/texts?conversation=${conversation}&filtered=true`,
  );
  const found = body.texts?.find((text) => text.id === id);
  if (found === undefined) {
    throw new Error(`text ${id} is not served`);
  }
  return found;
};

describe("what is served", () => {
  test("filtered and blocked conversations are served only on request", async () => {
    const lists = empty();
    lists.handle(1, "+12025550101");
    for (const [id, list, blocked] of [
      [1, 0, false],
      [2, 1, false],
      [3, 2, false],
      [4, 2, true],
      [5, 7, false],
      [6, 0, true],
    ] as const) {
      lists.chat(id, { list, blocked });
      lists.add({ id, chat: id });
    }
    for (const asked of ["", "?filtered=false"]) {
      const { body } = await reply(`/v1/conversations${asked}`);
      expect(idsOf(body.conversations)).toEqual([1]);
    }
    const { body } = await reply("/v1/conversations?filtered=true");
    expect(
      body.conversations?.map(({ id, list, blocked }) => [id, list, blocked]),
    ).toEqual([
      [6, "main", true],
      [5, "other", false],
      [4, "junk", true],
      [3, "junk", false],
      [2, "unknownSenders", false],
      [1, "main", false],
    ]);
    const arrivals = "/v1/arrivals?since=2026-12-11T00:00:00Z";
    for (const asked of ["", "&filtered=false"]) {
      const some = await reply(arrivals + asked);
      expect(idsOf(some.body.arrivals)).toEqual([1]);
    }
    const every = await reply(`${arrivals}&filtered=true`);
    expect(
      every.body.arrivals?.map(({ id, list, blocked }) => [id, list, blocked]),
    ).toEqual([
      [1, "main", false],
      [2, "unknownSenders", false],
      [3, "junk", false],
      [4, "junk", true],
      [5, "other", false],
      [6, "main", true],
    ]);
    // Ids count up, so anyone can guess one that the list left out.
    expect((await reply("/v1/texts?conversation=1")).status).toBe(200);
    for (const id of [2, 3, 4, 5, 6]) {
      const url = `/v1/texts?conversation=${id}`;
      for (const asked of ["", "&filtered=false"]) {
        const refused = await reply(url + asked);
        expect([refused.status, refused.body.error]).toEqual([403, "filtered"]);
        expect(JSON.stringify(refused.body)).not.toContain("Made-up");
      }
      const served = await reply(`${url}&filtered=true`);
      expect(idsOf(served.body.texts)).toEqual([id]);
    }
  });

  test("a conversation has exactly the planned fields", async () => {
    file.add({ id: 1, chat: 4, date: ns(DAY), from: 2, service: "SMS" });
    file.add({ id: 2, chat: 4, date: ns(DAY + 60), service: "rcs" });
    file.add({ id: 3, chat: 4, date: ns(DAY + 120), from: null });
    file.add({ id: 4, chat: 1, date: ns(DAY - 60), read: true });
    const { body } = await reply("/v1/conversations");
    // Conversation 5 has no texts.
    expect(idsOf(body.conversations)).toEqual([4, 1]);
    expect(body).toEqual(example("conversations"));
  });

  test("a text has exactly the planned fields, and no attachment's place", async () => {
    file.add({ id: 1, chat: 1, date: ns(DAY), text: "Made-up hello" });
    file.add({ id: 2, chat: 1, date: ns(DAY + 1), from: null, read: true });
    for (const id of [3, 4, 5]) {
      file.add({ id, chat: 1, date: null });
    }
    for (const [id, name, mime, uti] of [
      [1, "photo.jpg", "image/jpeg", "public.jpeg"],
      [2, "other.heic", null, "public.heic"],
    ] as const) {
      file.writer.run(
        "INSERT INTO attachment (ROWID, filename, transfer_name, mime_type, uti) VALUES (?, ?, ?, ?, ?)",
        [id, `/private/var/made-up/attachment-store/${name}`, name, mime, uti],
      );
      file.writer.run("INSERT INTO message_attachment_join VALUES (1, ?)", [
        id,
      ]);
    }
    const { status, body } = await reply("/v1/texts?conversation=1");
    expect(status).toBe(200);
    expect(body).toEqual(example("texts"));
    expect(JSON.stringify(body)).not.toContain("attachment-store");
  });

  test("services are named as Messages shows them", async () => {
    const services = {
      iMessage: "iMessage",
      SMS: "SMS",
      rcs: "RCS",
      iMessageLite: "satellite",
      Madrid: "other",
      " SMS": "other",
    };
    Object.keys(services).forEach((service, at) =>
      file.add({ id: at + 1, chat: 1, service }),
    );
    file.add({ id: 9, chat: 1, service: null });
    const { body } = await reply("/v1/texts?conversation=1");
    expect(body.texts?.map(({ service }) => service).reverse()).toEqual([
      ...Object.values(services),
      "other",
    ]);
  });

  test("recently deleted texts are left out and not counted", async () => {
    for (const id of [1, 2, 3]) {
      file.add({ id, chat: 1 });
    }
    // Messages unlinks a deleted text. Whether it always does is not documented,
    // so a text that is still linked must stay out as well.
    file.writer.run("DELETE FROM chat_message_join WHERE message_id = 2");
    file.writer.run(
      "INSERT INTO chat_recoverable_message_join VALUES (1, 2, 1), (1, 3, NULL)",
    );
    const { body } = await reply("/v1/texts?conversation=1");
    expect(idsOf(body.texts)).toEqual([1]);
    const listed = await reply("/v1/conversations");
    expect(listed.body.conversations).toMatchObject([
      { unreadCount: 1, lastTextAt: "2026-12-11T00:00:01.000Z" },
    ]);
    const arrived = await reply("/v1/arrivals?since=2026-12-11T00:00:00Z");
    expect(idsOf(arrived.body.arrivals)).toEqual([1]);
  });

  test("recently deleted texts are served on request, and marked", async () => {
    for (const id of [1, 2, 3]) {
      file.add({ id, chat: 1 });
    }
    file.add({ id: 4, chat: 5, from: 4 });
    // One that Messages unlinked, one that is still linked, and one of another
    // conversation.
    file.writer.run("DELETE FROM chat_message_join WHERE message_id IN (2, 4)");
    file.writer.run(
      "INSERT INTO chat_recoverable_message_join VALUES (1, 2, 1), (1, 3, NULL), (5, 4, 1)",
    );
    const { body } = await reply("/v1/texts?conversation=1&deleted=true");
    expect(
      body.texts?.map(({ id, guid, deleted }) => [id, guid, deleted]),
    ).toEqual([
      [3, "made-up-3", true],
      [2, "made-up-2", true],
      [1, "made-up-1", false],
    ]);
    const without = await reply("/v1/texts?conversation=1&deleted=false");
    expect(idsOf(without.body.texts)).toEqual([1]);
  });

  test("arrivals come in the order in which they reached the Mac", async () => {
    file.add({ id: 1, chat: 1, date: ns(DAY - 1) });
    file.add({ id: 2, chat: 1, date: ns(DAY + 100) });
    file.add({ id: 3, chat: 1, date: ns(DAY + 200), from: null });
    file.add({ id: 4, chat: 1, date: ns(DAY + 300) });
    // iCloud brings an older text after a newer one.
    file.add({ id: 5, chat: 1, date: ns(DAY) });
    // An answer in the same moment has the higher id.
    file.add({ id: 6, chat: 5, date: ns(DAY + 50), from: 4 });
    file.add({ id: 7, chat: 5, date: ns(DAY + 50), from: null });
    file.add({ id: 8, chat: 4, text: "482913 er din kode", from: 2 });
    file.add({
      id: 9,
      chat: 4,
      text: null,
      body: archive("ascii").subarray(0, 40),
    });
    // None of these is a text with a place in the order.
    file.add({ id: 10, chat: 1, associated: 2000 });
    file.add({ id: 11, chat: 1, itemType: 1 });
    file.add({ id: 12, chat: 1, date: null });
    file.writer.run("UPDATE message SET guid = NULL WHERE ROWID = 9");

    const since = "/v1/arrivals?since=2026-12-11T00:00:00Z";
    const { status, body } = await reply(since);
    expect(status).toBe(200);
    expect(body.arrivals?.[0]).toEqual({
      id: 2,
      guid: "made-up-2",
      conversation: 1,
      isGroup: false,
      list: "main",
      blocked: false,
      sentAt: "2026-12-11T00:01:40.000Z",
      fromMe: false,
      answered: true,
      textStatus: "text",
    });
    expect(
      body.arrivals?.map((text) => [
        text.id,
        text.conversation,
        text.fromMe,
        text.answered,
        text.textStatus,
      ]),
    ).toEqual([
      [2, 1, false, true, "text"],
      [3, 1, true, false, null],
      [4, 1, false, false, "text"],
      [5, 1, false, true, "text"],
      [6, 5, false, true, "text"],
      [7, 5, true, false, null],
      [8, 4, false, false, "codeRemoved"],
      [9, 4, false, false, "unreadable"],
    ]);
    expect(body.arrivals?.at(-1)).toMatchObject({ guid: null, isGroup: true });
    expect(body.textsWithoutDate).toBe(1);
    expect(JSON.stringify(body)).not.toMatch(/482913|Made-up|\+1202/);

    // The user's answer counts, also when it came after the asked time.
    const early = await reply(`${since}&until=2026-12-11T00:03:20Z`);
    expect(
      early.body.arrivals?.map(({ id, answered }) => [id, answered]),
    ).toEqual([
      [2, true],
      [5, true],
      [6, true],
      [7, false],
      [8, false],
      [9, false],
    ]);
  });

  test("texts without a date are left out and counted", async () => {
    file.add({ id: 1, chat: 1 });
    // The table has 0 where nothing gave a date.
    file.add({ id: 2, chat: 1, date: 0n });
    file.add({ id: 3, chat: 1, date: null, read: true });
    // The only text of its conversation, and two that the list leaves out: one
    // from an unknown sender and one from a blocked one.
    file.add({ id: 4, chat: 5, date: 0n, from: 4 });
    file.add({ id: 5, chat: 2, date: null, from: 2 });
    file.chat(6, { blocked: true });
    file.add({ id: 9, chat: 6, date: null });
    // None of these is a text, whatever its date.
    file.add({ id: 6, chat: 1, date: 0n, associated: 2000 });
    file.add({ id: 7, chat: 1, date: null, itemType: 1 });
    file.add({ id: 8, chat: 1, date: null });
    file.writer.run(
      "INSERT INTO chat_recoverable_message_join VALUES (1, 8, 1)",
    );
    for (const [conversation, ids, count] of [
      [1, [1], 2],
      [5, [], 1],
      [4, [], 0],
    ] as const) {
      const { status, body } = await reply(
        `/v1/texts?conversation=${conversation}`,
      );
      expect(status).toBe(200);
      expect(idsOf(body.texts)).toEqual([...ids]);
      expect(body.textsWithoutDate).toBe(count);
    }
    const listed = await reply("/v1/conversations");
    expect(listed.body).toMatchObject({
      conversations: [{ id: 1, unreadCount: 1 }],
      textsWithoutDate: 3,
    });
    const all = await reply("/v1/conversations?filtered=true");
    expect(all.body.textsWithoutDate).toBe(5);
    const arrived = await reply("/v1/arrivals?since=2000-01-01T00:00:00Z");
    expect(idsOf(arrived.body.arrivals)).toEqual([1]);
  });

  // What SQLite keeps as text there is no time that the reader knows, so it says
  // so and gives nothing.
  test("a date of another kind is an error and not a gap", async () => {
    file.add({ id: 1, chat: 1 });
    file.writer.run("UPDATE message SET date = 'Made-up day'");
    for (const url of ["/v1/conversations", "/v1/texts?conversation=1"]) {
      const { status, body } = await reply(url);
      expect([status, body.error], url).toEqual([500, "internal"]);
      expect(JSON.stringify(body), url).not.toContain("Made-up day");
    }
  });

  test("reactions and group events are not texts", async () => {
    file.add({ id: 1, chat: 1, date: ns(DAY), service: "SMS" });
    file.add({ id: 2, chat: 1, date: ns(DAY + 60), associated: 2000 });
    file.add({ id: 3, chat: 1, date: ns(DAY + 120), itemType: 1, text: null });
    file.add({
      id: 4,
      chat: 1,
      date: ns(DAY - 60),
      read: true,
      associated: null,
    });
    const { body } = await reply("/v1/texts?conversation=1");
    expect(idsOf(body.texts)).toEqual([1, 4]);
    const listed = await reply("/v1/conversations");
    expect(listed.body.conversations).toMatchObject([
      {
        unreadCount: 1,
        lastTextAt: "2026-12-11T00:00:00.000Z",
        service: "SMS",
      },
    ]);
  });

  test("times are UTC from 2001 in seconds or nanoseconds", async () => {
    file.add({ id: 1, chat: 1, date: 600_000_000n });
    file.add({ id: 2, chat: 1, date: 600_000_000_000_000_000n });
    file.add({ id: 3, chat: 1, date: ns(DAY) + 123_456_789n });
    file.add({ id: 4, chat: 1, date: 1n });
    // Later than any time that JavaScript's Date can hold to the nanosecond.
    file.add({ id: 5, chat: 1, date: 2n ** 63n - 1n });
    const { body } = await reply("/v1/texts?conversation=1");
    expect(body.texts?.map(({ id, sentAt }) => [id, sentAt])).toEqual([
      [5, "2293-04-11T23:47:16.854Z"],
      [3, "2026-12-11T00:00:00.123Z"],
      [2, "2020-01-06T10:40:00.000Z"],
      [1, "2020-01-06T10:40:00.000Z"],
      [4, "2001-01-01T00:00:01.000Z"],
    ]);
  });

  test("conversations sort seconds and nanoseconds together", async () => {
    file.add({ id: 1, chat: 1, date: 600_000_000n });
    file.add({ id: 2, chat: 2, date: 500_000_000_000_000_000n, from: 2 });
    const { body } = await reply("/v1/conversations?filtered=true");
    expect(
      body.conversations?.map(({ id, lastTextAt }) => [id, lastTextAt]),
    ).toEqual([
      [1, "2020-01-06T10:40:00.000Z"],
      [2, "2016-11-05T00:53:20.000Z"],
    ]);
  });

  test("bodies come from the text or the archived attributed body", async () => {
    file.add({ id: 1, chat: 1, text: null, body: archive("ascii") });
    file.add({ id: 2, chat: 1, text: null, body: archive("attachment") });
    file.add({
      id: 3,
      chat: 1,
      text: null,
      body: archive("ascii").subarray(0, 40),
    });
    file.add({ id: 4, chat: 1, text: null });
    file.add({ id: 5, chat: 1, text: "Look \ufffc here" });
    const { body } = await reply("/v1/texts?conversation=1");
    expect(
      body.texts?.map(({ id, text, textStatus }) => [id, text, textStatus]),
    ).toEqual([
      [5, "Look  here", "text"],
      [4, "", "text"],
      [3, null, "unreadable"],
      [2, "Before  after", "text"],
      [1, "Synthetic fixture text.", "text"],
    ]);
  });

  test("a long text is cut at 4000 characters, or where the request says", async () => {
    file.add({ id: 1, chat: 1, text: "é".repeat(4_001) });
    file.add({ id: 2, chat: 1, text: "é".repeat(4_000) });
    // Each is two of JavaScript's characters, and none may be cut in half.
    file.add({ id: 3, chat: 1, text: "🎉".repeat(4_001) });
    expect(await textOf(1, 1)).toMatchObject({
      text: "é".repeat(4_000),
      truncated: true,
    });
    expect(await textOf(1, 2)).toMatchObject({
      text: "é".repeat(4_000),
      truncated: false,
    });
    expect(await textOf(1, 3)).toMatchObject({
      text: "🎉".repeat(4_000),
      truncated: true,
    });
    file.add({ id: 4, chat: 5, text: "é".repeat(20_001), from: 4 });
    for (const [characters, truncated] of [
      [1, true],
      [20_000, true],
    ] as const) {
      const { body } = await reply(
        `/v1/texts?conversation=5&characters=${characters}`,
      );
      expect(body.texts).toMatchObject([
        { text: "é".repeat(characters), truncated },
      ]);
    }
  });

  test("codes are removed by the sender's rule", async () => {
    const texts: ReadonlyArray<
      readonly [chat: number, from: number | null, text: string, kept: boolean]
    > = [
      [2, 2, "482913 er din kode", false],
      [3, 3, "Engangskode: 482 913", false],
      [1, 1, "Your code is 4829-13", false],
      [1, 1, "See you at 1430", true],
      [1, null, "My PIN is 4321", false],
      // To a group with a short number in it.
      [4, null, "See you at 1430", false],
      [5, 4, "verification 556677", false],
      [5, 4, "Room 556677 is free", true],
      [3, 3, "+1 123 456 789 012 345", false],
      // To a person, and from a person in that group.
      [1, null, "See you at 1430", true],
      [4, 1, "See you at 1430", true],
    ];
    for (const [at, [chat, from, text]] of texts.entries()) {
      file.add({ id: at + 1, chat, from, text });
    }
    for (const [at, [chat, , text, kept]] of texts.entries()) {
      expect(await textOf(chat, at + 1), text).toMatchObject(
        kept
          ? { text, textStatus: "text" }
          : { text: null, textStatus: "codeRemoved", truncated: false },
      );
    }
  });
});

describe("pages", () => {
  test("since keeps texts and conversations at or after it", async () => {
    file.add({ id: 1, chat: 1, date: ns(DAY - 3_600) });
    file.add({ id: 2, chat: 1, date: ns(DAY) });
    file.add({ id: 3, chat: 5, date: ns(DAY - 3_600), from: 4 });
    const { body } = await reply(
      "/v1/texts?conversation=1&since=2026-12-11T01:00:00%2B01:00",
    );
    expect(idsOf(body.texts)).toEqual([2]);
    const listed = await reply("/v1/conversations?since=2026-12-11T00:00:00Z");
    expect(idsOf(listed.body.conversations)).toEqual([1]);
  });

  test("since and until bound the texts", async () => {
    for (const [id, offset] of [
      [1, -1],
      [2, 0],
      [3, 59],
      [4, 60],
    ] as const) {
      file.add({ id, chat: 1, date: ns(DAY + offset) });
    }
    const until = "until=2026-12-11T00:01:00Z";
    for (const [query, ids] of [
      [until, [3, 2, 1]],
      [`since=2026-12-11T00:00:00Z&${until}`, [3, 2]],
    ] as const) {
      const texts = await reply(`/v1/texts?conversation=1&${query}`);
      expect(idsOf(texts.body.texts), query).toEqual([...ids]);
    }
    const { body } = await reply(
      `/v1/arrivals?since=2026-12-11T00:00:00Z&${until}`,
    );
    expect(idsOf(body.arrivals)).toEqual([2, 3]);
  });

  /** Reads every page by following `next`. */
  const paged = async (first: string, limit: number) => {
    const ids: Array<number> = [];
    let next: string | null | undefined;
    do {
      const { body } = await reply(
        `${first}&limit=${limit}${next ? `&cursor=${next}` : ""}`,
      );
      const rows = body.texts ?? body.conversations ?? [];
      expect(rows.length).toBeLessThanOrEqual(limit);
      ids.push(...idsOf(rows));
      ({ next } = body);
    } while (next);
    return ids;
  };

  test("follow each other without skipping or repeating", async () => {
    for (let id = 1; id <= 23; id++) {
      file.add({ id, chat: 1, date: ns(DAY + Math.floor(id / 5)) });
    }
    for (let id = 6; id <= 17; id++) {
      file.chat(id);
      file.add({
        id: 100 + id,
        chat: id,
        date: ns(DAY + 1_000 + Math.floor(id / 4)),
      });
    }
    for (const [first, limit, count] of [
      ["/v1/texts?conversation=1", 4, 23],
      ["/v1/conversations?filtered=true", 5, 13],
    ] as const) {
      const whole = await paged(first, 50);
      expect(whole).toHaveLength(count);
      expect(await paged(first, limit), first).toEqual(whole);
    }
  });

  // iCloud can give an older text a higher row id.
  test("follow the time, also when the row ids do not", async () => {
    for (const [id, offset] of [
      [1, 300],
      [2, 100],
      [3, 400],
      [4, 200],
      [5, 200],
      [6, 50],
      [7, 500],
    ] as const) {
      file.add({ id, chat: 1, date: ns(DAY + offset) });
    }
    const whole = [7, 3, 1, 5, 4, 2, 6];
    expect(await paged("/v1/texts?conversation=1", 50)).toEqual(whole);
    expect(await paged("/v1/texts?conversation=1", 2)).toEqual(whole);
  });

  test("hold no more than 50 conversations or 200 texts", async () => {
    const many = empty();
    // At once, because hundreds of single writes take seconds on a busy Mac.
    many.writer.run("BEGIN");
    many.handle(1, "+12025550101");
    for (let id = 1; id <= 60; id++) {
      many.chat(id);
      many.add({ id, chat: id });
    }
    many.chat(2_000);
    for (let id = 1_001; id <= 1_250; id++) {
      many.add({ id, chat: 2_000 });
    }
    many.writer.run("COMMIT");
    for (const [limit, served] of [
      ["", 50],
      ["?limit=1", 1],
      ["?limit=50", 50],
      ["?limit=51", undefined],
      ["?limit=2000", undefined],
    ] as const) {
      const { body } = await reply(`/v1/conversations${limit}`);
      expect(body.conversations?.length, limit).toBe(served);
    }
    for (const [limit, served] of [
      ["", 100],
      ["&limit=200", 200],
      ["&limit=201", undefined],
      ["&limit=2000", undefined],
    ] as const) {
      const { body } = await reply(`/v1/texts?conversation=2000${limit}`);
      expect(body.texts?.length, limit).toBe(served);
    }
  });
});

describe("what is refused", () => {
  test("bad queries, before anything is read", async () => {
    // Whatever tries to read says so.
    fs.chmodSync(file.path, 0o000);
    for (const url of ["/v1/conversations", "/v1/texts?conversation=1"]) {
      expect((await reply(url)).body.error, url).toBe("accessNotGranted");
    }
    for (const url of [
      ...[
        "limit=51",
        "limit=0",
        "limit=-1",
        "limit=%2B5",
        "limit=1.5",
        "limit=abc",
        "limit=4294967296",
        "since=2026-12-10T00:00:00",
        "since=tomorrow",
        // Clocks sometimes get this second, and no reader takes it.
        "since=2016-12-31T23:59:60Z",
        "cursor=abc",
        "cursor=1-",
        "cursor=-1-2",
        "cursor=123456789012345678901-1",
        "cursor=1-12345678901",
        "conversation=1",
        "limit=5&limit=6",
        "query=x",
        "filtered=yes",
        "until=2026-12-10T00:00:00Z",
      ].map((query) => `/v1/conversations?${query}`),
      "/v1/texts",
      ...[
        "conversation=",
        "conversation=abc",
        "conversation=-1",
        "conversation=12345678901",
        "conversation=1&limit=201",
        "conversation=1&limit=0",
        "conversation=1&since=2026-12-10",
        "conversation=1&cursor=x-y",
        "conversation=1&conversation=2",
        "conversation=1&filename=x",
        "conversation=1&filtered=yes",
        "conversation=1&deleted=yes",
        "conversation=1&characters=0",
        "conversation=1&characters=20001",
        "conversation=1&characters=many",
        "conversation=1&until=tomorrow",
        "conversation=1&since=2026-12-10T00:00:00Z&until=2026-12-10T00:00:00Z",
        "conversation=1&since=2026-12-10T00:00:00Z&until=2026-12-09T00:00:00Z",
      ].map((query) => `/v1/texts?${query}`),
      "/v1/arrivals",
      ...[
        "since=2026-12-10",
        "until=2026-12-10T00:00:00Z",
        "since=2026-12-10T00:00:00Z&until=2026-12-10T00:00:00Z",
        "since=2026-12-10T00:00:00Z&filtered=yes",
        "since=2026-12-10T00:00:00Z&limit=5",
        "since=2026-12-10T00:00:00Z&deleted=true",
      ].map((query) => `/v1/arrivals?${query}`),
    ]) {
      const { status, body } = await reply(url);
      expect([status, body.error], url).toEqual([400, "badRequest"]);
    }
  });

  test("unknown conversations, routes, methods and hosts", async () => {
    for (const [status, error, url, how] of [
      [404, "notFound", "/v1/texts?conversation=999", {}],
      [404, "notFound", "/v1/contacts", {}],
      [405, "methodNotAllowed", "/v1/texts?conversation=1", { method: "POST" }],
      [403, "forbiddenHost", "/v1/health", { host: "evil.example" }],
      [403, "forbiddenHost", "/v1/health", { host: "" }],
      [403, "forbiddenHost", "/v1/health", { host: "localhost.evil.example" }],
      [403, "forbiddenHost", "/v1/health", { host: "x", method: "POST" }],
    ] as const) {
      const { body, ...refused } = await reply(url, how);
      expect([refused.status, body.error], url).toEqual([status, error]);
    }
    for (const host of ["127.0.0.1", "LOCALHOST", "localhost:8080"]) {
      const { status } = await reply("/v1/health", { host });
      expect(status, host).toBe(200);
    }
  });
});
