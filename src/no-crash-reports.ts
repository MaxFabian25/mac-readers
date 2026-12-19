// When Bun itself crashes, it starts curl to tell bun.report about it. Bun reads
// this setting from the process's real environment, which `process.env` does not
// change, so this calls macOS's own function. main.ts imports it first.
import { dlopen, ptr } from "bun:ffi";

const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
  setenv: { args: ["ptr", "ptr", "int"], returns: "int" },
});
const text = (value: string) => ptr(Buffer.from(`${value}\0`));
symbols.setenv(text("BUN_ENABLE_CRASH_REPORTING"), text("0"), 1);
