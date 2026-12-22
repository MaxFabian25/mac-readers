// Keeps what the reader read out of its log. An error's message can carry a
// text, a name or an address, so this writes that something went wrong and
// nothing else. main.ts imports it first.
import { log } from "./gate.ts";

const stop = () => {
  log("panicked");
  process.exit(1);
};
process.on("uncaughtException", stop);
process.on("unhandledRejection", stop);
