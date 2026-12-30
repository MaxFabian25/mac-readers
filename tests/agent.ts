// An agent that starts the finished server in the temporary home.
// `bun run check build` makes the server.
import { expect } from "bun:test";
import { Effect, Schema } from "effect";
import { McpClient, McpProtocol } from "effect/ai";
import { ChildProcess } from "effect/process";
import { BUILT } from "../src/install.ts";
import { READERS } from "../src/readers.ts";
import { run, test as temporary } from "./fakes.ts";

export const SERVER = `${BUILT}/mac-readers`;

interface Setting {
  /** The readers that the agent may use. None means every installed one. */
  readonly readers?: ReadonlyArray<string>;
  /** The Mac's time zone. */
  readonly zone?: string;
  readonly protocol?: McpProtocol.ProtocolAdapter<McpClient.ProtocolVersion>;
}

const environment = (zone: string) => ({ HOME: temporary.home, TZ: zone });

const readJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Json),
  { onExcessProperty: "error" },
);

const connect = Effect.gen(function* () {
  const client = yield* McpClient.McpClient;
  const tools = yield* client.listTools();
  /** What a tool returns, or the sentence it failed with. */
  const call = Effect.fnUntraced(function* (
    name: string,
    input: Record<string, unknown> = {},
  ) {
    const tool = tools.find((one) => one.name === name);
    if (tool === undefined) {
      return { missing: name };
    }
    const result = yield* client.callTool({ tool, arguments: input });
    const [content] = result.content;
    const text = content?.type === "text" ? content.text : "";
    if (result.isError === true) {
      return { failed: text };
    }
    // An app may show the model either one.
    expect(result.structuredContent).toEqual(yield* readJson(text));
    return result.structuredContent;
  });
  return { client, tools, call };
});

export type Agent = Effect.Success<typeof connect>;

/** What `use` does as an agent's app that is connected to the server. */
export const asAgent = <A, E>(
  use: (agent: Agent) => Effect.Effect<A, E>,
  {
    readers = READERS,
    zone = "Europe/Paris",
    protocol = McpProtocol.v2025_11_25,
  }: Setting = {},
) =>
  run(
    Effect.flatMap(connect, use).pipe(
      Effect.provide(
        McpClient.layerStdio({
          name: "test",
          version: "1",
          protocol,
          command: ChildProcess.make(SERVER, ["mcp", ...readers], {
            env: environment(zone),
            extendEnv: false,
          }),
        }),
      ),
    ),
  );

/** Any text that matches, inside what `toEqual` gets. */
export const matching = (pattern: RegExp): unknown =>
  expect.stringMatching(pattern);

/** One call of one tool. */
export const call = (
  name: string,
  input?: Record<string, unknown>,
  setting?: Setting,
) => asAgent((agent) => agent.call(name, input), setting);

/** Starts the server, or another program that serves, and leaves its input and
 * output to the test. */
export const startServer = (
  command: ReadonlyArray<string> = [SERVER, "mcp", ...READERS],
  env: Readonly<Record<string, string>> = {},
) => {
  const child = Bun.spawn([...command], {
    cwd: temporary.home,
    env: { ...environment("Europe/Paris"), ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let out = "";
  const printing = (async () => {
    for await (const part of child.stdout.pipeThrough(
      new TextDecoderStream(),
    )) {
      out += part;
    }
  })();
  return {
    write: async (text: string) => {
      await child.stdin.write(text);
      await child.stdin.flush();
    },
    /** What it printed since it started, once `text` is in it. */
    until: async (text: string) => {
      while (!out.includes(text)) {
        await Bun.sleep(5);
      }
      return out;
    },
    /** The lines that it printed since it started, once there are `count`. */
    lines: async (count: number) => {
      while (out.split("\n").length <= count) {
        await Bun.sleep(5);
      }
      return out.split("\n").slice(0, -1);
    },
    /** Ends its input and gives all that it printed. */
    end: async () => {
      await child.stdin.end();
      const err = await new Response(child.stderr).text();
      await printing;
      return { out, err, code: await child.exited };
    },
  };
};

/** All that the server prints for `lines` until it ends. */
export const exchange = async (
  lines: string,
  ...how: Parameters<typeof startServer>
) => {
  const server = startServer(...how);
  await server.write(lines);
  const { out, err, code } = await server.end();
  // It has no log, because its lines would end up in the agent's app.
  expect(err).toBe("");
  expect(code).toBe(0);
  return out;
};
