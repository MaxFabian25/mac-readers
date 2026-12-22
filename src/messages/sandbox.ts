// The macOS sandbox that the Messages reader puts itself in before it reads
// anything. macOS enforces it, so it holds even if a later change to the code,
// or a library it uses, tries to go further. A process cannot leave it again.
// The other readers' rules are in crates/service/src/sandbox.rs.
import { dirname } from "node:path";
import { Effect } from "effect";
import { enterSandbox } from "./native.ts";
import { WillNotStart } from "./problem.ts";

/** Under the user's home folder. Opening it needs Full Disk Access, which would
 * let the process read Mail, Safari and every other file too, so the sandbox
 * allows this one file. */
const DATABASE_IN_HOME = "Library/Messages/chat.db";

class Entered {
  readonly #database: string;
  constructor(database: string) {
    this.#database = database;
  }
  /** The one file that the rules let this process read. */
  get database() {
    return this.#database;
  }
}

/** Shows that this process is in the sandbox. Only `enter` makes one, and
 * nothing else in the reader says where the database is, so no read can come
 * first. */
export type Inside = Entered;

/** `path` as a filter in the sandbox's rule language. */
const literal = (path: string) =>
  ` (literal "${path.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}")`;

const foldersAbove = (path: string): ReadonlyArray<string> => {
  const folder = dirname(path);
  return folder === path ? [] : [folder, ...foldersAbove(folder)];
};

/** These rules name what is open, and the rest is closed. SQLite looks at each
 * folder on the way to the database, and whether an unfinished change lies
 * beside it. It shares its lock table, the -shm file, with Messages. */
const rulesFor = (database: string) => {
  const above = foldersAbove(database).map(literal).join("");
  const [journal, wal, shm] = ["-journal", "-wal", "-shm"].map((suffix) =>
    literal(`${database}${suffix}`),
  );
  return `(version 1)
(deny default)
(allow file-read-metadata${above}${journal})
(allow file-read*${literal(database)}${wal}${shm})
(allow file-write-data${shm})
`;
};

/** Puts this process in the sandbox for the rest of its life. `home` must be
 * the home folder's real path, because macOS compares real paths. */
export const enter = Effect.fnUntraced(function* (home: string) {
  const database = `${home}/${DATABASE_IN_HOME}`;
  const reason = yield* Effect.sync(() => enterSandbox(rulesFor(database)));
  if (reason !== null) {
    return yield* new WillNotStart({
      message: `macOS refused the sandbox: ${reason}`,
    });
  }
  return new Entered(database);
});
