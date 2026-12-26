// What the Messages reader does with a failure that nobody planned for. These run
// its parts with Bun, so they need no finished program.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { test as temporary, useTemporaryHome } from "./fakes.ts";
import { request, send } from "./reader.ts";

useTemporaryHome();

const MARKER = "made-up-text-7f3a";

/** Starts `program` with Bun and the reader's log in the place where the gate
 * puts it. */
const withLog = (...program: ReadonlyArray<string>) => {
  fs.writeFileSync(`${temporary.home}/log`, "");
  return Bun.spawn([process.execPath, ...program], {
    stdio: [
      "ignore",
      "pipe",
      "pipe",
      "ignore",
      Bun.file(`${temporary.home}/log`),
    ],
  });
};
const log = () => fs.readFileSync(`${temporary.home}/log`, "utf8");

describe("a failure that nobody planned for", () => {
  test("is a 500 without its words, and the reader keeps serving", async () => {
    const socket = `${temporary.home}/test.sock`;
    // Ends with the test, also when a check fails.
    await using child = withLog(
      `${import.meta.dir}/failing.ts`,
      socket,
      MARKER,
    );
    await child.stdout.getReader().read();
    const reply = await send(socket, request("GET /v1/conversations"));
    expect(reply).toStartWith("HTTP/1.1 500");
    expect(reply).toContain('"error":"internal"');
    expect(reply).not.toContain(MARKER);
    expect(await send(socket, request("GET /v1/health"))).toEndWith(
      '{"version":1,"reader":"messages","access":"granted"}',
    );
    child.kill();
    expect(await new Response(child.stderr).text()).toBe("");
    expect(log()).toBe(
      "messages: panicked\nmessages: GET /v1/conversations 500\nmessages: GET /v1/health 200\n",
    );
  });

  test("never puts its words in the log", async () => {
    const program = `${temporary.home}/fails.ts`;
    for (const how of [
      `throw new Error("${MARKER}")`,
      `setTimeout(() => { throw new Error("${MARKER}"); }, 1)`,
      `Promise.reject(new Error("${MARKER}"))`,
    ]) {
      fs.writeFileSync(
        program,
        `import "${import.meta.dir}/../src/messages/no-words.ts";\n${how};\n`,
      );
      const child = withLog(program);
      const said = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(said, how).toEqual(["", ""]);
      expect(log(), how).toBe("messages: panicked\n");
      expect(await child.exited, how).toBe(1);
    }
  });
});
