import { expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import { Effect } from "effect";
import { Patience } from "../src/client.ts";
import { doctor, StartTime } from "../src/doctor.ts";
import { labelOf } from "../src/readers.ts";
import {
  fakeHealth,
  fakeReader,
  launched,
  paths,
  printed,
  refuse,
  useTemporaryHome,
} from "./fakes.ts";

useTemporaryHome();

setDefaultTimeout(30_000);

const withCommand = () => {
  fs.mkdirSync(paths().bin, { recursive: true });
  fs.writeFileSync(paths().command, "made up");
};

test("says that every reader works and how to connect an agent", async () => {
  const asked = [
    fakeHealth("calendar", "granted"),
    fakeHealth("reminders", "granted"),
    fakeHealth("contacts", "limited"),
    fakeHealth("messages", "granted"),
  ];
  withCommand();
  const { failure, text } = await printed(doctor());
  expect(failure).toBe("");
  expect(text).toStartWith(
    "Calendar: works\nReminders: works\nContacts: works for the contacts you shared\nMessages: works\n",
  );
  expect(text).toContain(
    `claude mcp add --scope user mac-readers -- "${paths().command}" mcp`,
  );
  expect(launched).toEqual([]);
  // It asks for nothing that a reader read.
  expect(asked.flat()).toEqual(
    Array.from({ length: 4 }, () => "GET /v1/health"),
  );
});

test("says what to do for each reader that cannot read yet", async () => {
  fakeHealth("calendar", "notDetermined");
  fakeHealth("contacts", "denied");
  fakeHealth("messages", "denied");
  withCommand();
  const { failure, text } = await printed(doctor());
  expect(failure).toContain("Not ready yet: Calendar, Contacts, Messages.");
  expect(text).toContain("Calendar: waiting for you.");
  expect(text).toContain("Reminders: not installed");
  expect(text).toContain(
    "Contacts: not allowed. Open System Settings > Privacy & Security > Contacts",
  );
  expect(text).toContain(
    "System Settings > Privacy & Security > Full Disk Access",
  );
  expect(text).toContain(`open -R "${paths().binary("messages")}"`);
  expect(launched.toSorted()).toEqual([
    `restart ${labelOf("contacts")}`,
    `restart ${labelOf("messages")}`,
  ]);
});

test("gives a reader the fresh start that Full Disk Access needs", async () => {
  fakeHealth("messages", "denied", "granted");
  withCommand();
  const { failure, text } = await printed(doctor());
  expect(failure).toBe("");
  expect(text).toContain("Messages: works");
  expect(launched).toEqual([`restart ${labelOf("messages")}`]);
});

test("waits for a reader that launchd starts again only after a while", async () => {
  withCommand();
  fs.writeFileSync(paths().binary("messages"), "made up");
  const [{ failure, text }] = await Promise.all([
    printed(doctor()),
    // Longer than a reader needs to start, and shorter than launchd can wait.
    Bun.sleep(12_000).then(() => fakeHealth("messages", "denied")),
  ]);
  expect(failure).toContain("Not ready yet: Messages.");
  expect(text).toContain("Messages: not allowed yet.");
  expect(text).not.toContain("does not run");
});

test("does not blame the permission when the database is the reason", async () => {
  fakeReader("messages", {
    "/v1/health": refuse(
      500,
      "schemaChanged",
      "chat.db lacks a table or column the reader needs: no such column: x",
    ),
  });
  withCommand();
  const { failure, text } = await printed(doctor());
  expect(failure).toContain("Not ready yet: Messages.");
  expect(text).toContain("no such column: x");
  expect(text).toContain("The permission is not the reason");
  expect(text).not.toContain("Full Disk Access");
  expect(launched).toEqual([]);
});

test("shows the log's last lines of a reader that does not run", async () => {
  withCommand();
  fs.writeFileSync(paths().binary("calendar"), "made up");
  fs.mkdirSync(paths().logs);
  fs.writeFileSync(
    paths().log("calendar"),
    "one\ntwo\nthree\ncalendar: will not start: because\n",
  );
  const { failure, text } = await printed(
    doctor().pipe(Effect.provideService(StartTime, 1)),
  );
  expect(failure).toContain("Not ready yet: Calendar.");
  expect(text).toContain(
    "Calendar: installed, but it does not run\n  two\n  three\n  calendar: will not start: because\n",
  );
  expect(text).toContain("Installing the reader again may help.");
  expect(text).not.toContain("Logging out");
});

test("says so when a reader runs and never answers, and asks it only once", async () => {
  const asked = fakeReader("calendar", {
    "/v1/health": () => Bun.sleep(5_000).then(() => new Response("")),
  });
  withCommand();
  const { failure, text } = await printed(
    doctor().pipe(Effect.provideService(Patience, 1)),
  );
  expect(failure).toContain("Not ready yet: Calendar.");
  expect(text).toContain("Calendar: it runs, but it does not answer.");
  expect(text).toContain(
    "Logging out of your Mac and in again starts the reader afresh.",
  );
  expect(text).not.toContain("Installing the reader again");
  expect(asked).toEqual(["GET /v1/health"]);
});

test("says when nothing is installed", async () => {
  const { failure } = await printed(doctor());
  expect(failure).toStartWith("Nothing is installed.");
});
