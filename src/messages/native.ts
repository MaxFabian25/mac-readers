// Every function of macOS that the Messages reader calls itself. It loads no
// other library, and nothing else in `src/messages` may import `bun:ffi`.
import { CString, dlopen, ptr, read } from "bun:ffi";
import type { Pointer } from "bun:ffi";

const { symbols } = dlopen("/usr/lib/libSystem.B.dylib", {
  filesec_free: { args: ["ptr"], returns: "void" },
  filesec_init: { args: [], returns: "ptr" },
  filesec_query_property: { args: ["ptr", "i32", "ptr"], returns: "i32" },
  lstatx_np: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
  sandbox_free_error: { args: ["ptr"], returns: "void" },
  sandbox_init: { args: ["ptr", "u64", "ptr"], returns: "i32" },
  setenv: { args: ["ptr", "ptr", "i32"], returns: "i32" },
  strerror: { args: ["i32"], returns: "cstring" },
});

const text = (value: string) => ptr(Buffer.from(`${value}\0`));

/** Zero stands for no address. */
const isPointer = (address: number): address is Pointer => address !== 0;

/** What macOS calls the error `code`, such as "Permission denied". */
export const nameOfError = (code: number) =>
  symbols.strerror(code)?.toString() ?? "";

/** Stops macOS's libraries from writing to the Mac's system log for this
 * process. SQLite would name the database's path there and quote a damaged one.
 * macOS reads this setting when a library first has something to log. */
export const quietSystemLog = () => {
  symbols.setenv(text("OS_ACTIVITY_MODE"), text("disable"), 1);
};

/** Puts this process in a sandbox with `rules` for the rest of its life. Gives
 * null, or why macOS refused. */
export const enterSandbox = (rules: string) => {
  const error = new BigUint64Array(1);
  if (symbols.sandbox_init(text(rules), 0n, ptr(error)) === 0) {
    return null;
  }
  const at = read.ptr(ptr(error));
  if (!isPointer(at)) {
    return "no reason given";
  }
  const reason = new CString(at).toString();
  symbols.sandbox_free_error(at);
  return reason;
};

/** <sys/fcntl.h>'s FILESEC_ACL. */
const FILESEC_ACL = 5;

/** Whether the file or folder at `path` itself has an access control list, or
 * null when macOS does not say. */
export const hasAccessList = (path: string) => {
  const security = symbols.filesec_init();
  if (security === null) {
    return null;
  }
  try {
    // Longer than a `struct stat`, which nobody reads here.
    const status = new Uint8Array(512);
    const present = new Int32Array(1);
    return symbols.lstatx_np(text(path), ptr(status), security) === 0 &&
      symbols.filesec_query_property(security, FILESEC_ACL, ptr(present)) === 0
      ? present[0] !== 0
      : null;
  } finally {
    symbols.filesec_free(security);
  }
};
