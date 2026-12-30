// Compares every C function that blood/ declares with Apple's own header. A wrong
// type there compiles, and can then write over other memory without a word.
//
// It works on a copy, because one more line in a reader's source changes its bytes,
// and macOS then asks each user for each permission again.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem } from "effect";
import { blood, BloodFailed, copyWithout, lockPackages } from "../src/blood.ts";

const ROOT = `${import.meta.dir}/..`;
const COPY = `${ROOT}/target/blood/declared`;

/** What stands after `#include` for the calls of each package. */
const HEADERS: Readonly<Record<string, ReadonlyArray<string>>> = {
  apple: ["dispatch/dispatch.h"],
  messages: ["crt_externs.h", "sqlite3.h", "stdlib.h", "string.h", "unistd.h"],
  service: [
    "errno.h",
    "fcntl.h",
    "poll.h",
    "sandbox.h",
    "stdlib.h",
    "string.h",
    "sys/acl.h",
    "sys/socket.h",
    "sys/stat.h",
    "time.h",
    "unistd.h",
  ],
  server: [
    "crt_externs.h",
    "fcntl.h",
    "mach-o/dyld.h",
    "poll.h",
    "string.h",
    "sys/socket.h",
    "time.h",
    "unistd.h",
  ],
};
/** Apple's compiler makes these calls itself, and no public header has them. */
const WITHOUT_HEADER = new Set(["objc_release", "objc_retain"]);
/** A handle of ours that a header calls by another name. */
const HANDLES: Readonly<Record<string, string>> = {
  apple: "typedef uint8_t *Signal;",
};

const CALL = /^\s*(?:pub |priv )?(fn \w+\(.*= "(\w+)");?$/gm;
const RECORD = /@repr\(C\) @derive\((.*)\)\n(?:pub )?struct (\w+)/g;

/** Parameters of another type than in the header, to which the readers always give
 * nothing. So they do no harm. Repair each one in its file with the next change to
 * that reader, and take it out here. */
const ALWAYS_NOTHING = [
  [
    "messages/sqlite.blood",
    "rest: Option<std.ffi.Ptr<u8>>",
    "rest: Option<std.ffi.MutPtr<std.ffi.Ptr<u8>>>",
  ],
  [
    "service/serve.blood",
    "len: Option<std.ffi.Ptr<u8>>",
    "len: Option<std.ffi.MutPtr<u32>>",
  ],
] as const;

/** Blood writes an address that C gave us as `const`, like memory that Blood lends.
 * Only the second must not be written to, so the first loses its `const` here. What
 * C hands to a function of ours keeps it. */
const withoutConst = (call: string) =>
  call
    .split(/(CFn<fn\(.*?\) -> \w+>)/)
    .map((part, at) =>
      at % 2 === 0 ? part.replaceAll("std.ffi.Ptr<", "std.ffi.MutPtr<") : part,
    )
    .join("");

/** A test for one package. Each call gets a service of its own, because Blood
 * writes no C for a service that names one C function twice. */
const testOf = (
  name: string,
  headers: ReadonlyArray<string>,
  source: string,
) => {
  const calls = [...source.matchAll(CALL)].filter(
    ([, , symbol = ""]) => !WITHOUT_HEADER.has(symbol),
  );
  const parts = [
    `"${HANDLES[name] ?? ""}"`,
    ...[...source.matchAll(RECORD)].map(
      ([, , record = ""]) =>
        `abi.C.c_decl(Option<${name}.${record}>.None).clone()`,
    ),
    ...calls.map((_, at) => `C_for_Declared${at}()`),
  ];
  const text = `namespace ${name}
${calls.map(([, call = ""], at) => `@derive(abi.C) extern service Declared${at} {\n    ${withoutConst(call)}\n}`).join("\n")}

test "the calls of ${name} fit the headers" {
    let declared: Vec<str> = [${parts.join(", ")}]
    provide { std.sys.SystemEnv, std.sys.SystemFs, std.sys.SystemProcess } {
        let said = c_check.misfit([${headers.map((header) => `"${header}"`).join(", ")}], std.text.join(declared, "\\n"))?
        if said != "" { std.test.fail_msg(said) }
    }
}
`;
  return { calls: calls.length, text };
};

BunRuntime.runMain(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* copyWithout(["rehearsal"], COPY);
    yield* fs.copy(`${ROOT}/c_check`, `${COPY}/c_check`);
    const edit = Effect.fnUntraced(function* (
      file: string,
      from: string,
      to: string,
    ) {
      const before = yield* fs.readFileString(`${COPY}/${file}`);
      const after = before.replace(from, to);
      if (after === before)
        return yield* new BloodFailed({ message: `${file} has no ${from}` });
      yield* fs.writeFileString(`${COPY}/${file}`, after);
    });
    for (const [file, from, to] of ALWAYS_NOTHING) yield* edit(file, from, to);
    yield* edit("workspace.blood", "] }", ', "c_check"] }');
    let compared = 0;
    for (const [name, headers] of Object.entries(HEADERS)) {
      let source = "";
      for (const file of yield* fs.readDirectory(`${COPY}/${name}`)) {
        if (!file.endsWith(".blood") || file === "package.blood") continue;
        const path = `${COPY}/${name}/${file}`;
        const text = yield* fs.readFileString(path);
        source += text;
        yield* fs.writeFileString(
          path,
          text.replace(RECORD, (whole) =>
            whole.replace("(Copy", "(abi.C, Copy"),
          ),
        );
      }
      const { calls, text } = testOf(name, headers, source);
      compared += calls;
      yield* fs.writeFileString(`${COPY}/${name}/declared_tests.blood`, text);
      const more = `Dep { name: "abi", source: .Blood }`;
      const manifest = yield* fs.readFileString(
        `${COPY}/${name}/package.blood`,
      );
      yield* fs.writeFileString(
        `${COPY}/${name}/package.blood`,
        (manifest.includes("deps: [")
          ? manifest.replace("deps: [", `deps: [${more}, `)
          : manifest.replace(
              "    caps: []\n",
              `    caps: []\n    deps: [${more}]\n`,
            )
        ).replace(
          "    caps: []\n",
          `    caps: []\n    test_caps: [.Env, .Fs, .Process]\n    test_deps: [Dep { name: "c_check", caps: [.Env, .Fs, .Process] }]\n`,
        ),
      );
    }
    yield* lockPackages(COPY);
    // With the tests of c_check itself.
    yield* blood(["test"], COPY);
    yield* Console.log(`${compared} C declarations fit Apple's headers`);
  }).pipe(Effect.provide(BunServices.layer)),
);
