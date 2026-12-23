// Trial for issue 14, on GitHub's Mac only: gives permissions to test programs,
// reads made-up data with the Rust and the Blood readers and builds twice.
import { $ } from "bun";
import { Effect } from "effect";

if (process.env.GITHUB_ACTIONS !== "true") throw new Error("only on GitHub's Mac");
const HOME = process.env.HOME ?? "";
const AT = `${HOME}/trial`;
const TCC = `${HOME}/Library/Application Support/com.apple.TCC/TCC.db`;
const NAMES = ["calendar", "reminders", "contacts"] as const;
const SERVICE = { calendar: "kTCCServiceCalendar", reminders: "kTCCServiceReminders", contacts: "kTCCServiceAddressBook" };

const title = (text: string) => console.log(`\n=== ${text}`);
const sql = (text: string) => $`sqlite3 ${TCC} ${text}`.nothrow().text();
const hashOf = async (file: string) => /CDHash=(\w+)/.exec(await $`codesign -dvvv ${file} 2>&1`.text())?.[1] ?? "none";

const sign = async (file: string, name: string, entitled = true) => {
  const plist = `blood/${name}/Entitlements.plist`;
  const rights = entitled && name !== "reminders" ? ["--entitlements", plist] : [];
  await $`codesign --force --sign - --identifier dev.maximilianfabian.mac-readers.${name} --options runtime ${rights} ${file}`.quiet();
};

const grant = async (file: string, services: ReadonlyArray<string>) => {
  const hash = await hashOf(file);
  await $`csreq -r=${`cdhash H"${hash}"`} -b ${AT}/requirement`;
  const blob = Buffer.from(await Bun.file(`${AT}/requirement`).arrayBuffer()).toString("hex");
  for (const service of services) {
    await sql(`INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,auth_version,csreq,indirect_object_identifier_type,indirect_object_identifier,flags) VALUES ('${service}','${file}',1,2,2,1,X'${blob}',NULL,'UNUSED',0);`);
  }
  await $`killall tccd`.nothrow().quiet();
};

/** Runs `file` through launchd, as the installer does, until its log says that it ended. */
const start = async (label: string, file: string, ended: RegExp) => {
  const log = `${AT}/${label}.log`;
  const plist = `${AT}/${label}.plist`;
  await $`rm -f ${log}`;
  await Bun.write(plist, `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>trial.${label}</string><key>ProgramArguments</key><array><string>${file}</string></array><key>RunAtLoad</key><true/><key>StandardErrorPath</key><string>${log}</string></dict></plist>`);
  await $`launchctl bootstrap gui/${process.getuid?.() ?? 501} ${plist}`.nothrow();
  let text = "";
  for (let i = 0; i < 120 && !ended.test(text); i++) {
    await Bun.sleep(500);
    text = await Bun.file(log).text().catch(() => "");
  }
  return text;
};
const stop = (label: string) => $`launchctl bootout gui/${process.getuid?.() ?? 501}/trial.${label}`.nothrow().quiet();
const once = async (label: string, file: string) => {
  const text = await start(label, file, /: (done|failed|timed out|will not start.*)\n/);
  await stop(label);
  console.log(text === "" ? "(nothing)" : text);
  return text;
};

/** The replies of the reader `name` to every question, and what it logged at its start. */
const replies = async (label: string, name: (typeof NAMES)[number], file: string) => {
  const log = await start(label, file, /(access|permission) granted|will not start/);
  const said: Array<string> = [];
  for (const path of ["/v1/health", ...ASK[name], "/v1/none", "/v1/health"]) {
    said.push(await $`curl -sS --max-time 20 -w ${SHOWN} --unix-socket ${HOME}/.mac-readers/run/${name}.sock ${`http://localhost${path}`} 2>&1`.nothrow().text());
  }
  await stop(label);
  console.log(`${log}\nbytes of each reply: ${said.map((one) => Buffer.byteLength(one)).join(" ")}\n${said.map((one) => one.slice(0, 1500) + "\n" + one.slice(-60)).join("\n")}`);
  return { log, said: said.join("\n") };
};
const ASK = {
  calendar: ["/v1/calendars", "/v1/events?from=2030-03-01T00:00:00Z&to=2030-03-20T00:00:00Z", "/v1/events?from=2030-01-01T00:00:00Z&to=2030-02-01T00:00:00Z", "/v1/events?from=2030-01-01T00:00:00%2B01:00&to=2030-01-11T00:00:00%2B01:00"],
  reminders: ["/v1/reminders", "/v1/reminders?from=2030-03-01T00:00:00Z&to=2030-04-01T00:00:00Z", "/v1/reminders?from=2030-01-01T00:00:00Z&to=2030-02-01T00:00:00Z", "/v1/reminders?to=2030-01-10T00:00:00Z"],
  contacts: ["/v1/names?handle=%2B12025550123&handle=ada@example.com&handle=%2B12025550199", "/v1/names?handle=+12025550123"],
};
const build = () => $`bun --no-env-file src/main.ts build calendar reminders contacts`;
const BUILT = "target/mac-readers";
const SHOWN = "\n%{http_code} %{content_type}";

const checks: Array<[string, boolean]> = [];
const check = (name: string, passed: boolean) => { checks.push([name, passed]); console.log(`${passed ? "PASS" : "FAIL"} ${name}`); };

const trial = async () => {
  await $`mkdir -p ${AT}/installed`;

  title("machine");
  await $`sw_vers; csrutil status; clang --version`.nothrow();
  console.log(await sql(".schema access"));
  console.log(await sql("SELECT service,client,client_type,auth_value,auth_reason,auth_version,length(csreq),flags FROM access;"));

  title("seed");
  await $`swiftc -O trial/seed.swift -o ${AT}/seed -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker trial/seed.plist`;
  await $`codesign --force --sign - ${AT}/seed`.quiet();
  await grant(`${AT}/seed`, Object.values(SERVICE));
  const seeded = await once("seed", `${AT}/seed`);
  for (const what of ["events", "reminders", "contacts"]) check(`${what} seeded`, seeded.includes(`${what} saved`));

  title("Rust readers");
  await $`cargo build --release --locked -p mac-readers-calendar -p mac-readers-reminders -p mac-readers-contacts`.quiet();
  const rust: Record<string, string> = {};
  for (const name of NAMES) {
    const file = `${AT}/installed/rust-${name}`;
    await $`cp target/release/mac-readers-${name} ${file}`;
    await sign(file, name);
    await grant(file, [SERVICE[name]]);
    rust[name] = (await replies(`rust-${name}`, name, file)).said;
    check(`${name} in Rust reads`, rust[name].includes('"access":"granted"'));
  }

  title("Blood readers");
  await build();
  for (const name of NAMES) {
    const file = `${AT}/installed/mac-readers-${name}`;
    await $`cp ${BUILT}/mac-readers-${name} ${file}`;
    await grant(file, [SERVICE[name]]);
    const { log, said } = await replies(name, name, file);
    check(`${name} gives the same replies as in Rust`, said === rust[name] && log.includes("access granted: true"));
  }

  title("Blood readers, second build in the same place, permission untouched");
  const hashes = await Promise.all(NAMES.map((name) => hashOf(`${BUILT}/mac-readers-${name}`)));
  await $`rm -r target/mac-readers target/blood`;
  await build();
  for (const [at, name] of NAMES.entries()) {
    const file = `${AT}/installed/mac-readers-${name}`;
    check(`${name} same hash`, (await hashOf(`${BUILT}/mac-readers-${name}`)) === hashes[at]);
    await $`rm ${file}`;
    await $`cp ${BUILT}/mac-readers-${name} ${file}`;
    await $`killall tccd`.nothrow().quiet();
    check(`${name} keeps its permission`, (await replies(name, name, file)).said === rust[name]);
  }

  title("Blood readers, changed build in the same place: must lose it");
  await $`sed -i "" ${"s/access granted: /permission granted: /"} blood/calendar/eventkit.blood blood/reminders/eventkit.blood blood/contacts/contacts_kit.blood`;
  await build();
  for (const name of NAMES) {
    const file = `${AT}/installed/mac-readers-${name}`;
    await $`rm ${file}`;
    await $`cp ${BUILT}/mac-readers-${name} ${file}`;
    await $`killall tccd`.nothrow().quiet();
    const { said } = await replies(name, name, file);
    check(`${name} loses it when changed`, said.includes('"accessNotGranted"') && !said.includes('"access":"granted"'));
  }

  title("permissions afterwards");
  console.log(await sql("SELECT service,client,client_type,auth_value,auth_reason,auth_version,length(csreq),flags FROM access WHERE client LIKE '%trial%' OR client LIKE '%mac-readers%';"));
  title("what macOS logged about permissions");
  console.log((await $`log show --last 15m --style compact --predicate ${'process == "tccd" AND (eventMessage CONTAINS "trial" OR eventMessage CONTAINS "mac-readers")'}`.nothrow().text()).split("\n").slice(-60).join("\n"));
};

await Effect.runPromise(Effect.promise(trial));
console.log(`\n${checks.filter(([, passed]) => passed).length} of ${checks.length} checks passed`);
process.exit(checks.every(([, passed]) => passed) ? 0 : 1);
