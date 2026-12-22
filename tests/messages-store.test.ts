// How the Messages reader opens the database: read-only by flag and by URI, with
// `query_only` on and an authorizer that lets it only read, seeing the newest rows
// in the -wal file, and failing with a reason that holds no data. Every statement
// it runs is listed here.
import { constants, Database } from "bun:sqlite";
import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import * as statements from "../src/messages/sql.ts";
import { open } from "../src/messages/store.ts";
import { SCHEMA } from "../src/protection.ts";
import { chatDb, get } from "./chat-db.ts";
import type { ChatDb } from "./chat-db.ts";
import { test as temporary, useTemporaryHome } from "./fakes.ts";

useTemporaryHome();

let file: ChatDb;
beforeEach(() => {
  file = chatDb(`${temporary.home}/chat.db`);
});

const ROUTES = [
  "/v1/health",
  "/v1/conversations",
  "/v1/texts?conversation=1",
] as const;

/** The health check must give the same reason as a request for data, so that
 * nobody is sent to System Settings for a problem that lies elsewhere. */
const failsForTheSameReason = async (path: string, reason: string) => {
  for (const route of ROUTES) {
    const { status, body } = await get(path, route);
    expect(status, route).toBe(500);
    expect(body.detail, route).toContain(reason);
  }
};

describe("the statements", () => {
  const { SETTINGS, QUERY_ONLY, ENCODING, READS } = statements;

  test("are the listed ones, and each one only reads", () => {
    expect(Object.keys(statements).sort()).toEqual([
      "ATTACHMENTS",
      "CONVERSATION",
      "CONVERSATIONS",
      "ENCODING",
      "PARTICIPANTS",
      "PROBE",
      "QUERY_ONLY",
      "READS",
      "SETTINGS",
      "TEXTS",
    ]);
    // Settings of the connection, which leave no trace in the database.
    expect([...SETTINGS, QUERY_ONLY, ENCODING]).toEqual([
      "PRAGMA query_only = 1",
      "PRAGMA temp_store = MEMORY",
      "PRAGMA query_only",
      "PRAGMA encoding",
    ]);
    expect([...READS]).toEqual([
      statements.PROBE,
      statements.CONVERSATIONS,
      statements.PARTICIPANTS,
      statements.CONVERSATION,
      statements.TEXTS,
      statements.ATTACHMENTS,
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
    for (const statement of READS) {
      expect(statement).toMatch(/^(?:SELECT|WITH) /);
      expect(statement).not.toContain(";");
      expect(writes(statement), statement).toBe(false);
    }
  });

  test("are all that the reader runs", () => {
    const folder = `${import.meta.dir}/../src/messages`;
    const sources = fs
      .readdirSync(folder)
      .map(
        (name) => [name, fs.readFileSync(`${folder}/${name}`, "utf8")] as const,
      );
    const using = (pattern: RegExp) =>
      sources
        .filter(([, source]) => pattern.test(source))
        .map(([name]) => name);
    expect(using(/bun:sqlite|node:sqlite/)).toEqual(["store.ts"]);
    expect(using(/\b(?:SELECT|PRAGMA|INSERT|UPDATE|DELETE|ATTACH) /)).toEqual([
      "sql.ts",
    ]);
    const store = sources.find(([name]) => name === "store.ts")?.[1] ?? "";
    // Every way that a DatabaseSync has to run a statement or load code.
    expect(
      store.match(
        /\.(?:exec|prepare|createTagStore|function|aggregate|createSession|applyChangeset|enableLoadExtension|loadExtension|deserialize|backup)\([^)]*\)/g,
      ),
    ).toEqual([".prepare(statement)", ".exec(setting)", ".prepare(statement)"]);
    expect(store.match(/new DatabaseSync\(/g)).toHaveLength(1);
    // The words of a request reach SQLite only as values.
    expect(store).toContain("SETTINGS.forEach((setting)");
    expect(store).toContain("READS.forEach((statement)");
    const passed = store.match(
      /\b(?:database|yield\* open\(path\)),\s*[A-Z_]+/g,
    );
    expect(passed?.map((call) => call.replace(/.*\s/s, "")).sort()).toEqual([
      "ATTACHMENTS",
      "CONVERSATION",
      "CONVERSATIONS",
      "ENCODING",
      "PARTICIPANTS",
      "PROBE",
      "QUERY_ONLY",
      "TEXTS",
    ]);
  });
});

describe("the connection", () => {
  // Each of the three alone keeps every write out, so one that breaks is not
  // enough. `ATTACH` writes nothing, and would open another file.
  test("may only read, by its authorizer, by query_only and by how it opens the file", async () => {
    file.handle(1, "+12025550101");
    const writes = [
      "INSERT INTO handle (id) VALUES ('+12025550102')",
      "UPDATE handle SET id = 'x'",
      "DELETE FROM handle",
      "CREATE TABLE planted (x)",
    ];
    const others = ["PRAGMA query_only = 0", `ATTACH '${file.path}' AS other`];
    /** What SQLite says when the reader's connection runs each statement. */
    const refusals = (
      connection: DatabaseSync,
      statements: ReadonlyArray<string>,
    ) =>
      statements.map((statement) => {
        try {
          connection.exec(statement);
          return `${statement} went through`;
        } catch (error) {
          return error instanceof Error ? error.message : error;
        }
      });
    const said = await Effect.runPromise(
      open(file.path).pipe(
        Effect.map((connection) => {
          const byAuthorizer = refusals(connection, [...writes, ...others]);
          connection.setAuthorizer(null);
          const setting = connection.prepare("PRAGMA query_only").all();
          const byQueryOnly = refusals(connection, writes);
          connection.exec("PRAGMA query_only = 0");
          const byOpening = refusals(connection, writes);
          return { byAuthorizer, setting, byQueryOnly, byOpening };
        }),
        Effect.scoped,
      ),
    );
    const readonly = writes.map(() => "attempt to write a readonly database");
    expect(said).toEqual({
      byAuthorizer: [...writes, ...others].map(() => "not authorized"),
      setting: [{ query_only: 1n }],
      byQueryOnly: readonly,
      byOpening: readonly,
    });
    expect(file.writer.query("SELECT id FROM handle").all()).toEqual([
      { id: "+12025550101" },
    ]);
  });

  test("reads nothing when query_only did not come on", async () => {
    using exec = spyOn(DatabaseSync.prototype, "exec");
    exec.mockReturnValue(undefined);
    await failsForTheSameReason(file.path, "query_only stayed off");
  });

  test("is closed after each request, also after one that failed", async () => {
    using close = spyOn(DatabaseSync.prototype, "close");
    expect((await get(file.path, "/v1/health")).status).toBe(200);
    expect(close).toHaveBeenCalledTimes(1);
    file.writer.run("DROP TABLE handle");
    expect((await get(file.path, "/v1/health")).status).toBe(500);
    expect(close).toHaveBeenCalledTimes(2);
  });
});

describe("the database", () => {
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
    const { status, body } = await get(file.path, "/v1/texts?conversation=1");
    expect(status).toBe(200);
    expect(body.texts?.map(({ id }) => id)).toEqual([2, 1]);
  });

  // Without Full Disk Access, macOS refuses to open the file. A file that its
  // owner may not read stands in for it.
  test("that may not be opened is denied", async () => {
    fs.chmodSync(file.path, 0o000);
    expect(await get(file.path, "/v1/health")).toEqual({
      status: 200,
      body: { version: 1, reader: "messages", access: "denied" },
    });
    for (const route of ROUTES.slice(1)) {
      expect(await get(file.path, route), route).toEqual({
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
    const path = `${temporary.home}/missing.db`;
    await failsForTheSameReason(path, "there is no such file");
    expect(fs.existsSync(path), "the open created a file").toBe(false);
  });

  test("that is locked is no missing permission", async () => {
    file.writer.run("BEGIN EXCLUSIVE");
    await failsForTheSameReason(file.path, "database is locked");
  }, 20_000);

  test("without a column names it and gives no data", async () => {
    const path = `${temporary.home}/older.db`;
    const older = chatDb(
      path,
      SCHEMA.replace(", is_blackholed INTEGER DEFAULT 0", ""),
    );
    older.writer.run(
      "INSERT INTO chat (ROWID, display_name) VALUES (1, 'Made-up private name')",
    );
    const { body } = await get(path, "/v1/conversations");
    expect(body.error).toBe("schemaChanged");
    expect(JSON.stringify(body)).not.toContain("Made-up private name");
    await failsForTheSameReason(path, "is_blackholed");
  });

  // The reader takes the bytes of a text as they are stored. Apple stores UTF-8.
  test("with texts in another encoding gives no data", async () => {
    const path = `${temporary.home}/utf-16.db`;
    chatDb(path, `PRAGMA encoding = 'UTF-16le';${SCHEMA}`);
    await failsForTheSameReason(path, "its texts are not in UTF-8");
  });

  // SQLite's own words can name what is in the file. The reader gives only its
  // name for the kind of error.
  test("that is damaged is described without what it holds", async () => {
    file.writer.run("CREATE TABLE secretname (x)");
    file.writer.close();
    const bytes = fs.readFileSync(file.path);
    const at = bytes.indexOf("CREATE TABLE secretname (x)");
    expect(at).toBeGreaterThan(0);
    bytes.write("CREATE TABLE secretname ((", at, "latin1");
    fs.writeFileSync(file.path, bytes);
    const damaged = new Database(file.path, constants.SQLITE_OPEN_READONLY);
    expect(() => damaged.query("SELECT 1 FROM chat")).toThrow("secretname");
    damaged.close();
    await failsForTheSameReason(file.path, "reading chat.db failed");
    for (const route of ROUTES) {
      const { body } = await get(file.path, route);
      expect(JSON.stringify(body), route).not.toContain("secretname");
    }
  });

  test("in a folder whose name means something in a URI still opens", async () => {
    const path = `${temporary.home}/a?b#c%d e/chat.db`;
    chatDb(path);
    expect((await get(path, "/v1/health")).body.access).toBe("granted");
  });
});
