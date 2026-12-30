// Compares every C function that blood/ declares with Apple's own header. A wrong
// type there compiles, and can then write over other memory without a word.
//
// It works on a copy, because one more line in a reader's source changes its bytes,
// and macOS then asks each user for each permission again.
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Console, Effect, FileSystem } from "effect";
import { blood, BloodFailed, copyWithout, lockPackages } from "../src/blood.ts";

const ROOT = `${import.meta.dir}/..`;
const TARGET = `${ROOT}/target/blood`;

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

const SERVICE =
  /^(?:pub )?(?:shareable )?extern service \w+ \{(.*\}$|[^]*?^\})/gm;
const RECORD = /@repr\(C\) @derive\((.*)\)\n(?:pub )?struct (\w+)/g;

/** Parameters of another type than in the header, to which the readers always give
 * nothing. So they do no harm. The check names them each time, and fails when one
 * fits or another mistake joins it. Repair each with the next change to that
 * reader, and take it out here. */
const KNOWN: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  messages: { sqlite3_prepare_v2: "parameter 5 doesn't fit the header" },
  service: { accept: "parameter 3 doesn't fit the header" },
};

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

/** Every C function that a package declares. What this can't read is a fault, so that
 * no declaration is left out without a word. */
const callsOf = Effect.fnUntraced(function* (name: string, source: string) {
  const calls: Array<{ readonly text: string; readonly symbol: string }> = [];
  const code = source.replace(/^\s*\/\/.*$/gm, "");
  const services = [...code.matchAll(SERVICE)].map(([, body = ""]) => body);
  if (services.length !== code.split(/\bextern service\b/).length - 1)
    return yield* new BloodFailed({
      message: `${name} has an extern service that this check can't read`,
    });
  // Messages to Objective-C and addresses of our own functions have no C declaration.
  const inC = services
    .join("\n")
    .replace(/@(?:objc\w*|c_symbol)\("[^"]*"\) fn /g, "");
  for (const part of inC.split(/(?=\bfn \w+\()/)) {
    if (!part.startsWith("fn ")) continue;
    const [, text = "", symbol = ""] = /^(fn [^]*? = "(\w+)")/.exec(part) ?? [];
    if (symbol === "")
      return yield* new BloodFailed({
        message: `${name}: this check can't read ${part.trim()}`,
      });
    if (!WITHOUT_HEADER.has(symbol)) calls.push({ text, symbol });
  }
  return calls;
});

/** The tests for one package. Each call gets a service of its own, because Blood
 * writes no C for a service that names one C function twice. */
const testsOf = (
  name: string,
  headers: ReadonlyArray<string>,
  source: string,
  calls: ReadonlyArray<{ readonly text: string; readonly symbol: string }>,
) => {
  const known = KNOWN[name] ?? {};
  const before = [
    `"${HANDLES[name] ?? ""}"`,
    ...[...source.matchAll(RECORD)].map(
      ([, , record = ""]) =>
        `abi.C.c_decl(Option<${name}.${record}>.None).clone()`,
    ),
  ];
  const test = (
    title: string,
    include: (symbol: string) => boolean,
    judge: string,
  ) => `test "${title}" {
    let declared: Vec<str> = [${[...before, ...calls.flatMap(({ symbol }, at) => (include(symbol) ? [`C_for_Declared${at}()`] : []))].join(", ")}]
    provide { std.sys.SystemEnv, std.sys.SystemFs, std.sys.SystemProcess } {
        let said = c_check.misfit([${headers.map((header) => `"${header}"`).join(", ")}], std.text.join(declared, "\\n"))?
        ${judge}
    }
}
`;
  return `namespace ${name}
${calls.map(({ text }, at) => `@derive(abi.C) extern service Declared${at} {\n    ${withoutConst(text)}\n}`).join("\n")}

${test(`the calls of ${name} fit the headers`, (symbol) => !(symbol in known), `if said != "" { std.test.fail_msg(said) }`)}
${Object.entries(known)
  .map(([symbol, fault]) =>
    test(
      `${symbol} has only its known fault`,
      (other) => other === symbol,
      `if said.split("error:").len() != 2 || !said.contains("${fault}") { std.test.fail_msg("expected only: ${fault}\\n$said") }`,
    ),
  )
  .join("\n")}`;
};

BunRuntime.runMain(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    // A folder of its own, because two checks can run at the same time.
    yield* fs.makeDirectory(TARGET, { recursive: true });
    const copy = yield* fs.makeTempDirectoryScoped({
      directory: TARGET,
      prefix: "declared-",
    });
    yield* copyWithout(["rehearsal"], copy);
    yield* fs.copy(`${ROOT}/c_check`, `${copy}/c_check`);
    const workspace = `${copy}/workspace.blood`;
    const members = yield* fs.readFileString(workspace);
    yield* fs.writeFileString(
      workspace,
      members.replace("] }", ', "c_check"] }'),
    );
    let compared = 0;
    for (const [, name = ""] of members.matchAll(/"(\w+)"/g)) {
      let source = "";
      for (const file of yield* fs.readDirectory(`${copy}/${name}`)) {
        if (!file.endsWith(".blood") || file === "package.blood") continue;
        const path = `${copy}/${name}/${file}`;
        const text = yield* fs.readFileString(path);
        source += `${text}\n`;
        yield* fs.writeFileString(
          path,
          text.replace(RECORD, (whole) =>
            whole.replace("(Copy", "(abi.C, Copy"),
          ),
        );
      }
      const calls = yield* callsOf(name, source);
      if (calls.length === 0) continue;
      const headers = HEADERS[name];
      if (headers === undefined)
        return yield* new BloodFailed({
          message: `${name} calls C, and HEADERS names no header for it`,
        });
      compared += calls.length;
      yield* fs.writeFileString(
        `${copy}/${name}/declared_tests.blood`,
        testsOf(name, headers, source, calls),
      );
      const more = `Dep { name: "abi", source: .Blood }`;
      const manifest = yield* fs.readFileString(
        `${copy}/${name}/package.blood`,
      );
      yield* fs.writeFileString(
        `${copy}/${name}/package.blood`,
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
    yield* lockPackages(copy);
    // With the tests of c_check itself.
    yield* blood(["test"], copy);
    const known = Object.values(KNOWN).flatMap((faults) =>
      Object.entries(faults).map(([symbol, fault]) => `${symbol}: ${fault}`),
    );
    yield* Console.log(
      [
        `${compared - known.length} of ${compared} C declarations fit Apple's headers. Known faults, which do no harm:`,
        ...known,
      ].join("\n"),
    );
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
);
