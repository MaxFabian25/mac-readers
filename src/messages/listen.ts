// The Messages reader's only listener: a Unix socket in a folder that only the
// Mac user can open. Other accounts on the Mac cannot connect. Any process that
// runs as the same user can. crates/service/src/socket.rs holds the same rules
// for the other readers.
import * as fs from "node:fs";
import { createServer } from "node:http";
import type { RequestListener, Server } from "node:http";
import { connect } from "node:net";
import { dirname } from "node:path";
import { Effect, Schema } from "effect";
import { hasAccessList, nameOfError } from "./native.ts";
import { WillNotStart } from "./problem.ts";

const stop = (message: string) => new WillNotStart({ message });

const SystemError = Schema.Struct({
  code: Schema.String,
  errno: Schema.Finite,
});
const isSystemError = Schema.is(SystemError);

const cannot = (action: string, path: string) => (error: unknown) =>
  stop(
    `cannot ${action} ${path}: ${
      isSystemError(error)
        ? `${nameOfError(Math.abs(error.errno))} (os error ${Math.abs(error.errno)})`
        : "no reason given"
    }`,
  );

const attempt = <A>(action: string, path: string, run: () => A) =>
  Effect.try({ try: run, catch: cannot(action, path) });

const makePrivateFolder = Effect.fnUntraced(function* (
  folder: string,
  user: number,
) {
  const parent = dirname(folder);
  yield* attempt("create", parent, () =>
    fs.mkdirSync(parent, { recursive: true }),
  );
  yield* attempt("create", folder, () => {
    if (fs.lstatSync(folder, { throwIfNoEntry: false }) === undefined) {
      fs.mkdirSync(folder, { mode: 0o700 });
    }
  });
  const found = yield* attempt("inspect", folder, () => fs.lstatSync(folder));
  if (!found.isDirectory()) {
    return yield* stop(`${folder} is not a folder`);
  }
  if (found.uid !== user) {
    return yield* stop(
      `${folder} belongs to user ${found.uid}, not to this user (${user})`,
    );
  }
  const mode = found.mode & 0o7777;
  if ((mode & 0o077) !== 0) {
    return yield* stop(
      `${folder} has mode ${mode.toString(8).padStart(4, "0")}, so other users could open it; it must be 0700`,
    );
  }
  // Mode bits cannot show an entry that lets another user in.
  const hasList = hasAccessList(folder);
  if (hasList === null) {
    return yield* cannot("list the access control list of", folder)(null);
  }
  if (hasList) {
    return yield* stop(
      `${folder} has an access control list, which may let other users open it; remove it with chmod -N`,
    );
  }
});

/** Removes a socket left by a reader that exited without cleaning up. A socket
 * that still accepts connections belongs to a running reader and stays. */
const removeStaleSocket = Effect.fnUntraced(function* (socket: string) {
  const found = yield* attempt("inspect", socket, () =>
    fs.lstatSync(socket, { throwIfNoEntry: false }),
  );
  if (found === undefined) {
    return;
  }
  if (!found.isSocket()) {
    return yield* stop(`${socket} exists and is not a socket`);
  }
  const error = yield* Effect.callback<unknown>((resume) => {
    const client = connect(socket);
    client.once("connect", () => resume(Effect.succeed(null)));
    client.once("error", (refused) => resume(Effect.succeed(refused)));
    return Effect.sync(() => client.destroy());
  });
  if (error === null) {
    return yield* stop(`another process already listens on ${socket}`);
  }
  if (!isSystemError(error) || error.code !== "ECONNREFUSED") {
    return yield* cannot("check the old socket", socket)(error);
  }
  yield* attempt("remove the stale socket", socket, () => fs.rmSync(socket));
});

/** Listens on `socket` until the scope ends and hands each request to `answer`.
 * Creates the socket's folder with mode 0700 when it is missing, replaces a
 * stale socket that nothing listens on, and sets the socket to 0600. `user` is
 * the user id that must own the folder: the reader's own.
 *
 * Refuses, without touching the socket path, when the folder is a symlink,
 * belongs to another user, or lets other users in through its mode bits or an
 * access control list; when the path holds something other than a socket; or
 * when another process listens on it. */
export const listen = Effect.fnUntraced(function* (
  socket: string,
  user: number,
  answer: RequestListener,
) {
  yield* makePrivateFolder(dirname(socket), user);
  yield* removeStaleSocket(socket);
  yield* Effect.acquireRelease(
    Effect.callback<Server, WillNotStart>((resume) => {
      // `answer` refuses a missing Host itself, with a reason.
      const server = createServer({ requireHostHeader: false }, answer);
      server.keepAliveTimeout = 0;
      server.once("error", (error) =>
        resume(Effect.fail(cannot("listen on", socket)(error))),
      );
      server.listen(socket, () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.sync(() => {
        server.close();
        server.closeAllConnections();
      }),
  );
  yield* attempt("restrict", socket, () => fs.chmodSync(socket, 0o600));
});
