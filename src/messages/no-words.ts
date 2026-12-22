// Keeps what the reader read out of every log. An error's message can carry a
// text, a name or an address, and Bun prints the message of an error that nobody
// caught. So this writes that something went wrong and nothing else. main.ts
// imports it first.
import { writeSync } from "node:fs";
import { quietSystemLog } from "./native.ts";

quietSystemLog();

const stop = () => {
  writeSync(2, "messages: panicked\n");
  process.exit(1);
};
process.on("uncaughtException", stop);
process.on("unhandledRejection", stop);
