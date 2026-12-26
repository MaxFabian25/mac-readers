// Promises about the Messages reader that hold because of what its source does
// not say. Each list is complete: a new import, use of Bun or log line fails
// here until someone adds it to the list, where a reviewer sees it. The
// statements are in messages-store.test.ts, and messages-reader.test.ts asks the
// finished program. blood-source.test.ts does this for the others.
import { expect, test } from "bun:test";
import * as fs from "node:fs";

const SRC = `${import.meta.dir}/../src`;

/** The file that the program is built from and all that it leads to. */
const sources = (() => {
  const found = new Map<string, string>();
  const visit = (path: string) => {
    if (found.has(path)) {
      return;
    }
    const source = fs.readFileSync(`${SRC}/${path}`, "utf8");
    // Without the comments that have their lines to themselves, which may name
    // anything. A comment beside code stays, and the first test refuses it.
    const code = source.replace(
      /^\s*\/\/.*$|^[ \t]*\/\*(?:(?!\*\/)[\s\S])*\*\/$/gm,
      "",
    );
    found.set(path, code);
    for (const [, at = ""] of code.matchAll(/(?:from|import) "(\.[^"]+)"/g)) {
      visit(new URL(at, `file:///${path}`).pathname.slice(1));
    }
  };
  visit("messages/main.ts");
  return found;
})();

/** Each file with what `pattern` finds in it, if anything. */
const listed = (pattern: RegExp) =>
  Object.fromEntries(
    [...sources]
      .map(
        ([path, code]) =>
          [
            path,
            [
              ...new Set(
                [...code.matchAll(pattern)].map(([whole, part]) =>
                  (part ?? whole).replace(/\s+/g, " "),
                ),
              ),
            ].sort(),
          ] as const,
      )
      .filter(([, names]) => names.length > 0)
      .sort(([one], [other]) => (one < other ? -1 : 1)),
  );

// It could hide code from the lists below. Quoted text and patterns with these
// signs are refused too, because nothing here tells them apart.
test("no comment stands beside code", () => {
  expect(listed(/\/\*|(?<!:)\/\//g)).toEqual({});
});

test("the reader is made of these files", () => {
  expect([...sources.keys()].sort()).toEqual(
    [
      "message-text.ts",
      "messages/answer.ts",
      "messages/gate.ts",
      "messages/http.ts",
      "messages/instant.ts",
      "messages/main.ts",
      "messages/model.ts",
      "messages/no-words.ts",
      "messages/routes.ts",
      "messages/serve.ts",
      "messages/sql.ts",
      "messages/store.ts",
    ].sort(),
  );
});

test("each file reaches out of the reader only through the listed modules", () => {
  expect(listed(/(?:from|import) "([^."][^"]*)"/g)).toEqual({
    "messages/answer.ts": ["effect", "node:http"],
    "messages/gate.ts": ["effect", "node:fs"],
    "messages/main.ts": ["@effect/platform-bun", "effect"],
    "messages/routes.ts": ["effect"],
    "messages/serve.ts": ["effect", "node:http", "node:stream"],
    "messages/store.ts": ["effect", "node:fs", "node:sqlite"],
  });
  expect(listed(/import \{([^}]*)\} from "node:fs"/g)).toEqual({
    "messages/gate.ts": [" fstatSync, writeSync "],
    "messages/store.ts": [" statSync "],
  });
});

// The gate says where it is.
test("no file knows where the database is", () => {
  expect(listed(/Library|homedir|HOME/g)).toEqual({});
});

test("no file uses more of Bun and the process than the listed names", () => {
  expect(
    listed(
      /\b(?:(?:Bun|globalThis|eval|fetch|require|Function|Worker|WebSocket|XMLHttpRequest)\b|import\(|process(?:\??\.\w+|[[;,)]))/g,
    ),
  ).toEqual({
    "messages/gate.ts": ["process.exit", "process.stdin"],
    "messages/no-words.ts": ["process.exit", "process.on"],
  });
});

// A line may hold the reader's name, a path of its own, a status and an error of
// its own, and nothing that was read or asked.
test("the log lines are the listed ones", () => {
  expect(
    listed(/\b(?:console|Console\.\w+|writeSync|stderr|stdout)\b/g),
  ).toEqual({
    "messages/gate.ts": ["writeSync"],
  });
  // The first comes from `log`, and the other shows whoever starts the engine
  // by hand what to start.
  expect(listed(/writeSync\(([^;]*)\);/g)).toEqual({
    "messages/gate.ts": [
      '2, "Start mac-readers-messages, which starts this program.\\n"',
      "LOG, `messages: ${line}\\n`",
    ],
  });
  expect(listed(/\blog\(([^;]*?),?\s*\);/g)).toEqual({
    "messages/answer.ts": [
      ' method === "GET" && ROUTES.includes(path) ? `GET ${path} ${status}` : `unknown request ${status}`',
      '"panicked"',
    ],
    "messages/no-words.ts": ['"panicked"'],
  });
});
