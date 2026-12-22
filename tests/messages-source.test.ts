// Promises about the Messages reader that hold because of what its source does
// not say. Each list is complete: a new import, use of Bun or log line fails
// here until someone adds it to the list, where a reviewer sees it. The
// statements are in messages-store.test.ts, and messages-reader.test.ts asks the
// finished program. crates/service/tests/read_only.rs does this for the others.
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
    // Without comments, which may name anything.
    const code = source.replace(/^\s*(?:\/\/|\/?\*).*$/gm, "");
    found.set(path, code);
    for (const [, at = ""] of code.matchAll(/ from "(\.[^"]+)"|import "\./g)) {
      visit(new URL(at, `file:///${path}`).pathname.slice(1));
    }
  };
  visit("messages/no-words.ts");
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

test("the reader is made of these files", () => {
  expect([...sources.keys()].sort()).toEqual(
    [
      "message-text.ts",
      "messages/answer.ts",
      "messages/http.ts",
      "messages/instant.ts",
      "messages/listen.ts",
      "messages/main.ts",
      "messages/model.ts",
      "messages/native.ts",
      "messages/no-words.ts",
      "messages/problem.ts",
      "messages/routes.ts",
      "messages/sandbox.ts",
      "messages/store.ts",
      "messages/sql.ts",
      "readers.ts",
    ].sort(),
  );
});

test("each file reaches out of the reader only through the listed modules", () => {
  expect(listed(/(?:from|import) "([^."][^"]*)"/g)).toEqual({
    "messages/answer.ts": ["effect", "node:http"],
    "messages/listen.ts": [
      "effect",
      "node:fs",
      "node:http",
      "node:net",
      "node:path",
    ],
    "messages/main.ts": [
      "@effect/platform-bun",
      "effect",
      "node:fs",
      "node:os",
    ],
    "messages/native.ts": ["bun:ffi"],
    "messages/no-words.ts": ["node:fs"],
    "messages/problem.ts": ["effect"],
    "messages/routes.ts": ["effect"],
    "messages/sandbox.ts": ["effect", "node:path"],
    "messages/store.ts": ["bun:sqlite", "effect", "node:fs"],
    "readers.ts": ["effect", "node:os"],
  });
  // The two files that use one function of node:fs, and the one that makes the
  // private folder.
  expect(listed(/import \{([^}]*)\} from "node:fs"/g)).toEqual({
    "messages/main.ts": [" realpathSync "],
    "messages/no-words.ts": [" writeSync "],
    "messages/store.ts": [" statSync "],
  });
  expect(listed(/\bfs\.(\w+)/g)).toEqual({
    "messages/listen.ts": ["chmodSync", "lstatSync", "mkdirSync", "rmSync"],
  });
  // Calls of macOS. `dlopen` could reach any other library.
  expect(listed(/dlopen\(("[^"]*")/g)).toEqual({
    "messages/native.ts": ['"/usr/lib/libSystem.B.dylib"'],
  });
  expect(listed(/^ {2}(\w+): \{ args: /gm)).toEqual({
    "messages/native.ts": [
      "filesec_free",
      "filesec_init",
      "filesec_query_property",
      "lstatx_np",
      "sandbox_free_error",
      "sandbox_init",
      "setenv",
      "strerror",
    ],
  });
});

// So no read can come before the sandbox, which gives the path to who enters it.
test("only the sandbox says where the database is", () => {
  expect(listed(/Library\/Messages/g)).toEqual({
    "messages/sandbox.ts": ["Library/Messages"],
  });
  expect(listed(/new Entered\b/g)).toEqual({
    "messages/sandbox.ts": ["new Entered"],
  });
});

test("no file uses more of Bun and the process than the listed names", () => {
  expect(
    listed(
      /\b(?:(?:Bun|globalThis|eval|fetch|require|Function|Worker|WebSocket|XMLHttpRequest)\b|import\(|process(?:\??\.\w+|[[;,)]))/g,
    ),
  ).toEqual({
    "messages/main.ts": ["process.geteuid"],
    "messages/no-words.ts": ["process.exit", "process.on"],
  });
});

// A line may hold the reader's name, a path of its own, a status and an error of
// its own, and nothing that was read or asked.
test("the log lines are the listed ones", () => {
  expect(
    listed(/\b(?:console|Console\.\w+|writeSync|stderr|stdout)\b/g),
  ).toEqual({
    "messages/answer.ts": ["Console.error"],
    "messages/main.ts": ["Console.error"],
    "messages/no-words.ts": ["writeSync"],
  });
  expect(listed(/[`"](messages: [^`"]*)[`"]/g)).toEqual({
    "messages/answer.ts": [
      "messages: GET ${path} ${reply.status}",
      "messages: panicked",
      "messages: unknown request ${reply.status}",
    ],
    "messages/main.ts": [
      "messages: listening on ${socket}",
      "messages: will not start: ${message}",
    ],
    "messages/no-words.ts": ["messages: panicked\\n"],
  });
  // Every line starts with the reader's name, so the list above has them all.
  expect(listed(/(?:Console\.error|writeSync)\(\s*(?:2, )?([^\s]+)/g)).toEqual({
    "messages/answer.ts": ['"messages:', "method"],
    "messages/main.ts": ["`messages:"],
    "messages/no-words.ts": ['"messages:'],
  });
});
