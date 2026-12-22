import { spawnSync } from "node:child_process";

export const RUST_READERS = ["calendar", "reminders", "contacts"] as const;

const changes = (base: string) => {
  if (!/^[a-f0-9]{40}$/.test(base)) return [];
  const diff = spawnSync(
    "git",
    [
      "diff",
      "--name-status",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      base,
      "HEAD",
      "--",
    ],
    { encoding: "utf8" },
  );
  if (diff.status !== 0) return [];
  const fields = diff.stdout.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) return [];
  const paths: Array<string> = [];
  for (let i = 0; i < fields.length; i += 2) {
    if (fields[i] !== "M" && fields[i] !== "A") return [];
    paths.push(fields[i + 1] ?? "");
  }
  return paths;
};

export const affected = (checks: ReadonlyArray<string>) => {
  const paths = changes(process.env["BASE_SHA"] ?? "");
  const full = [...checks, "faults"];
  if (paths.length === 0) return full;
  const code = paths.filter((path) => !/^(?:README|SECURITY)\.md$/.test(path));
  if (code.length === 0) {
    return ["rust-format", "rust-lint", "format", "types", "lint", "audit"];
  }
  if (
    code.every((path) =>
      /^(?:src\/(?:messages\/)?[\w-]+|tests\/[\w-]+\.test)\.ts$/.test(path),
    )
  ) {
    return checks.filter((check) => check !== "rust-test");
  }
  const reader = RUST_READERS.find((name) =>
    code.every(
      (path) =>
        path.startsWith("crates/" + name + "/") &&
        /^crates\/\w+\/(?:src|tests)\/\w+\.rs$/.test(path),
    ),
  );
  if (!reader) return full;
  return checks.map((name) => (name === "rust-test" ? reader : name));
};
