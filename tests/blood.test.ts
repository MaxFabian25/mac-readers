// The compiler of the readers, and that it gives the same reader again.
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import { ConfigProvider, Effect, FileSystem, Layer } from "effect";
import { blood, buildProgram, unsupported } from "../src/blood.ts";
import {
  fakeSpawner,
  printed,
  test as temporary,
  useTemporaryHome,
} from "./fakes.ts";

useTemporaryHome();

test("a compiler with another checksum does not run", async () => {
  const ran: Array<string> = [];
  const { failure } = await printed(
    blood(["check"]).pipe(
      Effect.provide(
        Layer.merge(
          fakeSpawner(ran),
          FileSystem.layerNoop({
            exists: () => Effect.succeed(false),
            makeDirectory: () => Effect.void,
            makeTempDirectoryScoped: () => Effect.succeed("/made-up"),
            readFile: () => Effect.succeed(new Uint8Array()),
          }),
        ),
      ),
    ),
  );
  expect(failure).toContain("not the pinned");
  // The download, and neither the unpacking nor the compiler.
  expect(ran).toHaveLength(1);
});

// Some networks reach the internet only through a proxy.
test("the downloads use the user's proxy and the build gets no setting", async () => {
  const ran: Array<string> = [];
  const { failure } = await printed(
    buildProgram("calendar", "/made-up/reader").pipe(
      Effect.provide(
        Layer.mergeAll(
          fakeSpawner(ran),
          FileSystem.layerNoop({
            exists: () => Effect.succeed(true),
            remove: () => Effect.void,
            copy: () => Effect.void,
            readFileString: () => Effect.succeed(""),
            writeFileString: () => Effect.void,
          }),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: { https_proxy: "http://made-up:1", BLOOD_THREADS: "1" },
            }),
          ),
        ),
      ),
    ),
  );
  expect(failure).toBe("");
  const [fetched = "", built = ""] = ran;
  expect(fetched).toContain("https_proxy=http://made-up:1 ");
  expect(fetched).toContain("GIT_CONFIG_NOSYSTEM=1 ");
  expect(fetched).toEndWith("pkg fetch");
  expect(built).toContain(" build calendar.main ");
  expect(built).not.toContain("made-up:1");
  expect(built).not.toContain("GIT_CONFIG");
  expect(ran.join()).not.toContain("BLOOD_THREADS");
});

// Another reader would lose the permission that the user gave to this one.
test("the same source gives the same reader, whatever was built before", async () => {
  const hashOf = async (name: string, folder: string) => {
    const to = `${temporary.home}/${folder}/reader`;
    fs.mkdirSync(`${temporary.home}/${folder}`);
    expect((await printed(buildProgram(name, to))).failure).toBe("");
    return Bun.hash(fs.readFileSync(to));
  };
  const first = await hashOf("calendar", "first");
  await hashOf("contacts", "between");
  expect(await hashOf("calendar", "second")).toBe(first);
  // A build takes a second, or most of a minute on a busy Mac.
}, 300_000);

test("only a Mac with Apple silicon and macOS 15 can build the readers", () => {
  // macOS 15 is Darwin 24.
  for (const darwin of ["24.0.0", "27.2.0"]) {
    expect(unsupported("arm64", darwin)).toBeUndefined();
  }
  for (const [arch, darwin] of [
    ["arm64", "23.6.0"],
    ["x64", "24.0.0"],
  ] as const) {
    expect(unsupported(arch, darwin)).toContain("Apple silicon and macOS 15");
  }
});
