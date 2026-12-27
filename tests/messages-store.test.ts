// How the Messages reader opens the database: read-only by flag and by address,
// with `query_only` on and an authorizer that lets it only read, seeing the newest
// rows in the -wal file, and failing with a reason that holds no data. Every
// statement it runs is listed here.
import { constants, Database } from "bun:sqlite";
import {
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import * as fs from "node:fs";
import { SCHEMA } from "../src/protection.ts";
import { chatDb } from "./chat-db.ts";
import type { ChatDb } from "./chat-db.ts";
import { test as temporary, useTemporaryHome } from "./fakes.ts";
import { databaseIn, output, startReader, useReader } from "./reader.ts";
import { runRehearsal } from "./rehearsal.ts";

useTemporaryHome();
// Most tests start the reader, which takes seconds on a busy Mac.
setDefaultTimeout(20_000);

let file: ChatDb;
beforeEach(() => {
  file = chatDb(databaseIn(temporary.home));
});

describe("the statements", () => {
  const FOLDER = `${import.meta.dir}/../blood/messages`;
  const sources = fs
    .readdirSync(FOLDER)
    .filter((name) => name.endsWith(".blood"))
    .map(
      (name) => [name, fs.readFileSync(`${FOLDER}/${name}`, "utf8")] as const,
    );
  const sourceOf = (file: string) =>
    sources.find(([name]) => name === file)?.[1] ?? "";
  const statements = new Map(
    [
      ...sourceOf("sql.blood").matchAll(
        /^priv const (\w+): str = (?:"""\n([\s\S]*?)"""|"(.*)")$/gm,
      ),
    ].map(([, name = "", long, short = ""]) => [name, (long ?? short).trim()]),
  );

  test("are the listed ones, and each one only reads", () => {
    // Settings of the connection, which leave no trace in the database.
    const settings = {
      QUERY_ONLY_ON: "PRAGMA query_only = 1",
      TEMPORARY_IN_MEMORY: "PRAGMA temp_store = MEMORY",
      QUERY_ONLY: "PRAGMA query_only",
      ENCODING: "PRAGMA encoding",
    };
    for (const [name, statement] of Object.entries(settings)) {
      expect(statements.get(name)).toBe(statement);
      statements.delete(name);
    }
    expect([...statements.keys()].sort()).toEqual([
      "ARRIVALS",
      "ATTACHMENTS",
      "CONVERSATION",
      "CONVERSATIONS",
      "PARTICIPANTS",
      "PROBE",
      "TEXTS",
      "UNDATED",
    ]);
    // SQLite's own account of what a statement does. A transaction that writes
    // has a 1 in its second place.
    const writes = (statement: string) =>
      file.writer
        .query<{ opcode: string; p2: number }, []>(`EXPLAIN ${statement}`)
        .all()
        .some(
          ({ opcode, p2 }) =>
            opcode === "OpenWrite" || (opcode === "Transaction" && p2 !== 0),
        );
    for (const planted of [
      "DELETE FROM handle",
      "UPDATE handle SET id = 'x'",
      "CREATE TABLE planted (x)",
      "PRAGMA user_version = 2",
    ]) {
      expect(writes(planted), planted).toBe(true);
    }
    for (const statement of statements.values()) {
      expect(statement).toMatch(/^(?:SELECT|WITH) /);
      expect(statement).not.toContain(";");
      expect(writes(statement), statement).toBe(false);
    }
  });

  // The words of a request reach SQLite only as whole numbers.
  test("are all that the reader runs", () => {
    const sql = sourceOf("sql.blood").replace(/^\s*\/\/.*$/gm, "");
    expect(sql.match(/\bconst\b/g)).toHaveLength(12);
    expect(sql).not.toContain("$");
    expect(
      sources
        .filter(([, source]) =>
          /\b(?:SELECT|PRAGMA|INSERT|UPDATE|DELETE|ATTACH) /.test(source),
        )
        .map(([name]) => name),
    ).toEqual(["sql.blood"]);
    const ran = sources.flatMap(([name, source]) =>
      [
        ...source.matchAll(
          /(?:Sqlite\.prepare|(?<!fn Database)\.(?:run|do))\([^),]*(?:, statement\b)?/g,
        ),
      ].map(([call]) => `${name} ${call}`),
    );
    expect(ran.sort()).toEqual([
      "sqlite.blood Sqlite.prepare(database.raw, statement",
      "store.blood .do(PROBE",
      "store.blood .do(QUERY_ONLY_ON",
      "store.blood .do(TEMPORARY_IN_MEMORY",
      "store.blood .run(ARRIVALS",
      "store.blood .run(ATTACHMENTS",
      "store.blood .run(CONVERSATION",
      "store.blood .run(CONVERSATIONS",
      "store.blood .run(ENCODING",
      "store.blood .run(PARTICIPANTS",
      "store.blood .run(QUERY_ONLY",
      "store.blood .run(TEXTS",
      "store.blood .run(UNDATED",
      "store.blood .run(statement",
      "store.blood .run(statement",
    ]);
    expect(sourceOf("store.blood")).toContain(
      "for statement in [PROBE, CONVERSATIONS, PARTICIPANTS, CONVERSATION, TEXTS, ARRIVALS, UNDATED, ATTACHMENTS] {",
    );
  });
});

describe("the connection", () => {
  // Each protection alone keeps every write out, so one that breaks is not enough.
  // `ATTACH` writes nothing, and would open another file.
  test("may only read, by its authorizer and by how it opens the file", async () => {
    const other = chatDb(`${temporary.home}/chat.db`);
    other.handle(1, "+12025550101");
    const writes = [
      "INSERT INTO handle (id) VALUES ('+12025550102')",
      "UPDATE handle SET id = 'x'",
      "DELETE FROM handle",
      "CREATE TABLE planted (x)",
    ];
    const others = ["PRAGMA query_only = 0", `ATTACH '${other.path}' AS other`];
    fs.writeFileSync(
      `${temporary.home}/statements.json`,
      JSON.stringify({ writes, others }),
    );
    expect(JSON.parse(await runRehearsal("writes"))).toEqual({
      by_authorizer: [...writes, ...others].map(
        () => "Error code 23: authorization denied",
      ),
      by_opening: writes.map(
        () => "Error code 8: attempt to write a readonly database",
      ),
    });
    expect(other.writer.query("SELECT id FROM handle").all()).toEqual([
      { id: "+12025550101" },
    ]);
  });

  test("reads nothing when query_only did not come on", async () => {
    chatDb(`${temporary.home}/chat.db`);
    expect(await runRehearsal("settings")).toBe("query_only stayed off");
  });
});

describe("the database", () => {
  const reader = useReader();
  const ROUTES = [
    "/v1/health",
    "/v1/conversations",
    "/v1/texts?conversation=1",
    "/v1/arrivals?since=2026-12-11T00:00:00Z",
  ] as const;

  /** Puts another database in the place of the one that is there. */
  const replace = (schema: string) => {
    file.writer.close();
    fs.rmSync(file.path);
    file = chatDb(file.path, schema);
    return file;
  };

  /** The health check must give the same reason as a request for data, so that
   * nobody is sent to System Settings for a problem that lies elsewhere. */
  const failsForTheSameReason = async (reason: string) => {
    for (const route of ROUTES) {
      const { status, body } = await reader.get(route);
      expect(status, route).toBe(500);
      expect(body.detail, route).toContain(reason);
    }
  };

  test("is closed after each request, also after one that failed", async () => {
    const open = async () =>
      (await output("/usr/sbin/lsof", "-p", String(reader.pid))).match(
        /chat\.db/g,
      );
    for (const status of [200, 500]) {
      for (const route of ROUTES.slice(0, 2)) {
        expect((await reader.get(route)).status).toBe(status);
      }
      expect(await open()).toBeNull();
      file.writer.run("DROP TABLE IF EXISTS handle");
    }
  }, 20_000);

  // Messages keeps its newest rows in chat.db-wal until a checkpoint. The reader
  // must see them, which an `immutable` open would not.
  test("gives a text that is still in the -wal file", async () => {
    file.writer.run("PRAGMA journal_mode = WAL");
    file.writer.run("PRAGMA wal_autocheckpoint = 0");
    file.handle(1, "+12025550101");
    file.chat(1);
    file.add({ id: 1, chat: 1 });
    file.writer.run("PRAGMA wal_checkpoint(TRUNCATE)");
    file.add({ id: 2, chat: 1 });
    expect(fs.statSync(`${file.path}-wal`).size).toBeGreaterThan(0);
    const { status, body } = await reader.get("/v1/texts?conversation=1");
    expect(status).toBe(200);
    expect(body.texts?.map(({ id }) => id)).toEqual([2, 1]);
  });

  // Without Full Disk Access, macOS refuses to open the file. A file that its
  // owner may not read stands in for it.
  test("that may not be opened is denied", async () => {
    fs.chmodSync(file.path, 0o000);
    expect(await reader.get("/v1/health")).toEqual({
      status: 200,
      body: { version: 1, reader: "messages", access: "denied" },
    });
    for (const route of ROUTES.slice(1)) {
      expect(await reader.get(route), route).toEqual({
        status: 403,
        body: {
          version: 1,
          error: "accessNotGranted",
          detail: "macOS does not let this reader read Messages",
          access: "denied",
        },
      });
    }
  });

  test("that is missing is no missing permission", async () => {
    fs.rmSync(file.path);
    await failsForTheSameReason("there is no such file");
    expect(fs.existsSync(file.path), "the open created a file").toBe(false);
  });

  test("that is locked is no missing permission", async () => {
    file.writer.run("BEGIN EXCLUSIVE");
    await failsForTheSameReason("database is locked");
  }, 20_000);

  test("without a column names it and gives no data", async () => {
    replace(SCHEMA.replace(", is_blackholed INTEGER DEFAULT 0", "")).writer.run(
      "INSERT INTO chat (ROWID, display_name) VALUES (1, 'Made-up private name')",
    );
    const { body } = await reader.get("/v1/conversations");
    expect(body.error).toBe("schemaChanged");
    expect(JSON.stringify(body)).not.toContain("Made-up private name");
    await failsForTheSameReason("is_blackholed");
  });

  // The reader takes the bytes of a text as they are stored. Apple stores UTF-8.
  test("with texts in another encoding gives no data", async () => {
    replace(`PRAGMA encoding = 'UTF-16le';${SCHEMA}`);
    await failsForTheSameReason("its texts are not in UTF-8");
  });

  // SQLite's own words can name what is in the file. The reader gives only its
  // name for the kind of error.
  test("that is damaged is described without what it holds", async () => {
    file.damage();
    const damaged = new Database(file.path, constants.SQLITE_OPEN_READONLY);
    expect(() => damaged.query("SELECT 1 FROM chat")).toThrow("secretname");
    damaged.close();
    await failsForTheSameReason("reading chat.db failed");
    for (const route of ROUTES) {
      const { body } = await reader.get(route);
      expect(JSON.stringify(body), route).not.toContain("secretname");
    }
  });

  test("in a folder whose name means something in an address or a sandbox rule still opens", async () => {
    const home = `${fs.realpathSync(temporary.home)}/a?b#c%d "e\\é`;
    chatDb(databaseIn(home));
    await using odd = startReader({ home });
    expect(await odd.starts(), odd.log()).toBe(true);
    expect((await odd.get("/v1/health")).body.access).toBe("granted");
  });
});
