// Trial for issue 14, on GitHub's Mac only: gives permissions to test programs,
// reads made-up data with the Rust and the Blood readers and builds twice.
import { $ } from "bun";
import { Effect } from "effect";

if (process.env.GITHUB_ACTIONS !== "true") throw new Error("only on GitHub's Mac");
const HOME = process.env.HOME ?? "";
const AT = `${HOME}/trial`;
const BLOOD = `${AT}/compiler/blood`;
const TCC = `${HOME}/Library/Application Support/com.apple.TCC/TCC.db`;
const NAMES = ["calendar", "reminders", "contacts"] as const;
const SERVICE = { calendar: "kTCCServiceCalendar", reminders: "kTCCServiceReminders", contacts: "kTCCServiceAddressBook" };
const URL = "https://github.com/anomalyco/blood/releases/download/v0.0.19/blood-0.0.19-macos-arm64.tar.gz";
const SHA = "7cbb55dae59d7224e2d1fb1c6a204a4d360105c258f7a8a0e463637ced922128";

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

const build = async (name: string, to: string, cache: string) => {
  await $`${BLOOD} build ${name}.main -o ${to}/mac-readers-${name}`.cwd("blood").env({ ...process.env, BLOOD_CACHE_DIR: cache });
  await sign(`${to}/mac-readers-${name}`, name);
};

const checks: Array<[string, boolean]> = [];
const check = (name: string, passed: boolean) => { checks.push([name, passed]); console.log(`${passed ? "PASS" : "FAIL"} ${name}`); };

const trial = async () => {
  await $`mkdir -p ${AT}/compiler ${AT}/first ${AT}/second ${AT}/changed ${AT}/installed`;
  await $`curl -fsSL -o ${AT}/blood.tar.gz ${URL}`;
  if (new Bun.CryptoHasher("sha256").update(await Bun.file(`${AT}/blood.tar.gz`).arrayBuffer()).digest("hex") !== SHA) throw new Error("another compiler");
  await $`tar -xzf ${AT}/blood.tar.gz -C ${AT}/compiler`;
  if (!(await Bun.file(BLOOD).exists())) await $`sh -c ${`mv ${AT}/compiler/*/* ${AT}/compiler/`}`;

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
  const ask = { calendar: ["/v1/calendars", "/v1/events?from=2030-01-01T00:00:00Z&to=2030-02-01T00:00:00Z"], reminders: ["/v1/reminders"], contacts: ["/v1/names?handle=%2B12025550123&handle=ada@example.com&handle=%2B12025550199"] };
  for (const name of NAMES) {
    const file = `${AT}/installed/rust-${name}`;
    await $`cp target/release/mac-readers-${name} ${file}`;
    await sign(file, name);
    await grant(file, [SERVICE[name]]);
    console.log(await start(`rust-${name}`, file, /access granted|will not start/));
    for (const path of ["/v1/health", ...ask[name]]) {
      console.log(await $`curl -sS --max-time 20 --unix-socket ${HOME}/.mac-readers/run/${name}.sock ${`http://localhost${path}`} 2>&1`.nothrow().text());
    }
    await stop(`rust-${name}`);
  }

  title("Blood readers, first build");
  for (const cache of ["cache-first", "cache-second"]) await // Trial for issue 14, on GitHub's Mac only: gives permissions to test programs,
// reads made-up data with the Rust and the Blood readers and builds twice.
import { $ } from "bun";
import { Effect } from "effect";

if (process.env.GITHUB_ACTIONS !== "true") throw new Error("only on GitHub's Mac");
const HOME = process.env.HOME ?? "";
const AT = `${HOME}/trial`;
const BLOOD = `${AT}/compiler/blood`;
const TCC = `${HOME}/Library/Application Support/com.apple.TCC/TCC.db`;
const NAMES = ["calendar", "reminders", "contacts"] as const;
const SERVICE = { calendar: "kTCCServiceCalendar", reminders: "kTCCServiceReminders", contacts: "kTCCServiceAddressBook" };
const URL = "https://github.com/anomalyco/blood/releases/download/v0.0.19/blood-0.0.19-macos-arm64.tar.gz";
const SHA = "7cbb55dae59d7224e2d1fb1c6a204a4d360105c258f7a8a0e463637ced922128";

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

const build = async (name: string, to: string, cache: string) => {
  await $`${BLOOD} build ${name}.main -o ${to}/mac-readers-${name}`.cwd("blood").env({ ...process.env, BLOOD_CACHE_DIR: cache });
  await sign(`${to}/mac-readers-${name}`, name);
};

const checks: Array<[string, boolean]> = [];
const check = (name: string, passed: boolean) => { checks.push([name, passed]); console.log(`${passed ? "PASS" : "FAIL"} ${name}`); };

const trial = async () => {
  await $`mkdir -p ${AT}/compiler ${AT}/first ${AT}/second ${AT}/changed ${AT}/installed`;
  await $`curl -fsSL -o ${AT}/blood.tar.gz ${URL}`;
  if (new Bun.CryptoHasher("sha256").update(await Bun.file(`${AT}/blood.tar.gz`).arrayBuffer()).digest("hex") !== SHA) throw new Error("another compiler");
  await $`tar -xzf ${AT}/blood.tar.gz -C ${AT}/compiler`;
  if (!(await Bun.file(BLOOD).exists())) await $`sh -c ${`mv ${AT}/compiler/*/* ${AT}/compiler/`}`;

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
  const ask = { calendar: ["/v1/calendars", "/v1/events?from=2030-01-01T00:00:00Z&to=2030-02-01T00:00:00Z"], reminders: ["/v1/reminders"], contacts: ["/v1/names?handle=%2B12025550123&handle=ada@example.com&handle=%2B12025550199"] };
  for (const name of NAMES) {
    const file = `${AT}/installed/rust-${name}`;
    await $`cp target/release/mac-readers-${name} ${file}`;
    await sign(file, name);
    await grant(file, [SERVICE[name]]);
    console.log(await start(`rust-${name}`, file, /access granted|will not start/));
    for (const path of ["/v1/health", ...ask[name]]) {
      console.log(await $`curl -sS --max-time 20 --unix-socket ${HOME}/.mac-readers/run/${name}.sock ${`http://localhost${path}`} 2>&1`.nothrow().text());
    }
    await stop(`rust-${name}`);
  }

${BLOOD} pkg fetch`.cwd("blood").env({ ...process.env, BLOOD_CACHE_DIR: `${AT}/${cache}` });
  for (const name of NAMES) {
    await build(name, `${AT}/first`, `${AT}/cache-first`);
    const file = `${AT}/installed/mac-readers-${name}`;
    await $`cp ${AT}/first/mac-readers-${name} ${file}`;
    await grant(file, [SERVICE[name]]);
    const read = await once(name, file);
    check(`${name} read`, read.includes("access granted\n") && read.includes(": done"));
  }

  title("Blood readers, second build in the same place, permission untouched");
  for (const name of NAMES) {
    await build(name, `${AT}/second`, `${AT}/cache-second`);
    const file = `${AT}/installed/mac-readers-${name}`;
    check(`${name} same hash`, (await hashOf(`${AT}/second/mac-readers-${name}`)) === (await hashOf(file)));
    await $`rm ${file}`;
    await $`cp ${AT}/second/mac-readers-${name} ${file}`;
    await $`killall tccd`.nothrow().quiet();
    const read = await once(name, file);
    check(`${name} keeps its permission`, read.includes("access granted\n") && read.includes(": done"));
  }

  title("Blood readers, changed build in the same place: must lose it");
  await $`sed -i "" ${"s/access ${access/permission ${access/"} blood/calendar/trial.blood blood/reminders/trial.blood blood/contacts/trial.blood`;
  for (const name of NAMES) {
    await build(name, `${AT}/changed`, `${AT}/cache-second`);
    const file = `${AT}/installed/mac-readers-${name}`;
    await $`rm ${file}`;
    await $`cp ${AT}/changed/mac-readers-${name} ${file}`;
    await $`killall tccd`.nothrow().quiet();
    const read = await once(name, file);
    check(`${name} loses it when changed`, read.includes("permission ") && !read.includes("permission granted\n"));
  }

  title("permissions afterwards");
  console.log(await sql("SELECT service,client,client_type,auth_value,auth_reason,auth_version,length(csreq),flags FROM access WHERE client LIKE '%trial%' OR client LIKE '%mac-readers%';"));
  title("what macOS logged about permissions");
  console.log((await $`log show --last 15m --style compact --predicate ${'process == "tccd" AND (eventMessage CONTAINS "trial" OR eventMessage CONTAINS "mac-readers")'}`.nothrow().text()).split("\n").slice(-60).join("\n"));
};

await Effect.runPromise(Effect.promise(trial));
console.log(`\n${checks.filter(([, passed]) => passed).length} of ${checks.length} checks passed`);
process.exit(checks.every(([, passed]) => passed) ? 0 : 1);
