import { spawnSync } from "node:child_process";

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
  const text = /^(?:README|SECURITY)\.md$/;
  return paths.length > 0 && paths.every((path) => text.test(path))
    ? ["format", "types", "lint", "audit"]
    : checks;
};
