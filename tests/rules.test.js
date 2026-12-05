"use strict";
// Rule tests: each PRV rule fires and does not fire.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const registry = require("../src/registry");
const { run, newDb, sql, exec, add, addArgs, expire, TODAY } = require("./helpers");

function withDb(fn) {
  const t = newDb();
  try {
    fn(t);
  } finally {
    t.cleanup();
  }
}

const count = (db, table) => sql(db, `SELECT COUNT(*) AS n FROM ${table}`)[0].n;

test("PRV001: unknown option exits 2 and stores nothing", () => withDb(({ db }) => {
  assert.equal(add(db, 1, { extra: ["--note", "x"] }).code, 2);
  assert.equal(count(db, "household"), 0);
}));

test("PRV001: free text, abbreviation, and a missing command exit 2", () => withDb(({ db }) => {
  assert.equal(add(db, 1, { extra: ["free", "text"] }).code, 2);
  assert.equal(run(["outage", "--db", db, "--zon", "Z01"]).code, 2);
  assert.equal(run(["--db", db]).code, 2);
  assert.equal(run([]).code, 2);
  assert.equal(run(["nothing", "--db", db]).code, 2);
}));

test("PRV001: bad option values exit 2", () => withDb(({ db }) => {
  assert.equal(add(db, 1, { device: "TOASTER" }).code, 2);
  assert.equal(run(["outage", "--db", db, "--zone", "Z01", "--hours", "x"]).code, 2);
  assert.equal(run(["outage", "--db", db, "--zone", "Z01", "--actor", "lower"]).code, 2);
  assert.equal(run(["scan", "--db"]).code, 2);
}));

test("PRV001: --opt=value form works and --help exits 0", () => withDb(({ db }) => {
  assert.equal(run(["audit-verify", `--db=${db}`]).code, 0);
  assert.equal(run(["add", "--help"]).code, 0);
}));

test("PRV002: bad code pattern gives exit 1", () => withDb(({ db }) => {
  const r = run(["add", "--db", db, "--code", "HH-12", "--zone", "Z01", "--device-class", "OXY",
    "--backup-hours", 4, "--contact-ref", "REF-0001", "--consent-date", TODAY]);
  assert.equal(r.code, 1);
  assert.match(r.err, /PRV002/);
}));

test("PRV002: PII-like values are refused and never echoed", () => withDb(({ db }) => {
  const cases = [
    ["--code", "Sample Placeholder", "looks like name", "Sample"],
    ["--contact-ref", "nobody@example.invalid", "looks like email", "nobody"],
    ["--zone", "555-010-0199", "looks like phone", "555"],
    ["--contact-ref", "12 Sample Rd", "looks like street", "Sample"],
  ];
  for (const [opt, value, text, secret] of cases) {
    const argv = addArgs(db, 1);
    argv[argv.indexOf(opt) + 1] = value;
    const r = run(argv);
    assert.equal(r.code, 1, text);
    assert.ok(r.err.includes(text), text);
    assert.ok(!r.err.includes(secret), `${text} must not echo the value`);
  }
}));

test("PRV002: backup hours must be 0 to 168", () => withDb(({ db }) => {
  assert.equal(add(db, 1, { hours: 169 }).code, 1);
  assert.equal(add(db, 2, { hours: -1 }).code, 1);
  assert.equal(add(db, 3, { hours: 0 }).code, 0);
  assert.equal(add(db, 4, { hours: 168 }).code, 0);
}));

test("PRV003: future consent date is refused", () => withDb(({ db }) => {
  const r = add(db, 1, { consent: "2026-06-16" });
  assert.deepEqual([r.code, /PRV003/.test(r.err)], [1, true]);
}));

test("PRV003: consent older than 30 days is refused; day 30 is accepted", () => withDb(({ db }) => {
  assert.equal(add(db, 1, { consent: "2026-05-15" }).code, 1);
  assert.equal(add(db, 2, { consent: "2026-05-16" }).code, 0);
}));

test("PRV003: months must be 1 to 12", () => withDb(({ db }) => {
  assert.equal(add(db, 1, { extra: ["--months", "13"] }).code, 1);
  assert.equal(add(db, 2, { extra: ["--months", "0"] }).code, 1);
  assert.equal(add(db, 3, { extra: ["--months", "12"] }).code, 0);
}));

test("add: stores the row and prints the expiry", () => withDb(({ db }) => {
  const r = add(db, 1, { consent: TODAY });
  assert.equal(r.code, 0);
  assert.match(r.out, /consent_expires=2027-06-15/);
  const row = sql(db, "SELECT code, zone, consent_date, consent_expires, synthetic FROM household")[0];
  assert.deepEqual({ ...row }, { code: "HH-0001", zone: "Z01", consent_date: TODAY,
    consent_expires: "2027-06-15", synthetic: 1 });
}));

test("add: a duplicate code gives exit 1", () => withDb(({ db }) => {
  assert.equal(add(db, 1).code, 0);
  assert.equal(add(db, 1).code, 1);
  assert.equal(count(db, "household"), 1);
}));

test("calendar months clip to the last day, with leap years", () => {
  assert.equal(registry.addMonths("2027-01-31", 1), "2027-02-28");
  assert.equal(registry.addMonths("2026-08-31", 1), "2026-09-30");
  assert.equal(registry.addMonths("2028-01-31", 1), "2028-02-29");
  assert.equal(registry.addMonths("2028-02-29", 12), "2029-02-28");
  assert.equal(registry.addMonths("2028-02-29", 48), "2032-02-29");
  assert.equal(registry.addMonths("2026-12-15", 1), "2027-01-15");
});

test("renew: updates the dates; unknown code and months range fail", () => withDb(({ db }) => {
  add(db, 1, { consent: "2026-05-26" });
  const r = run(["renew", "--db", db, "--code", "HH-0001", "--consent-date", TODAY, "--months", 6]);
  assert.equal(r.code, 0);
  const row = sql(db, "SELECT consent_date, consent_expires FROM household")[0];
  assert.deepEqual([row.consent_date, row.consent_expires], ["2026-06-15", "2026-12-15"]);
  assert.equal(run(["renew", "--db", db, "--code", "HH-0009", "--consent-date", TODAY]).code, 1);
  const bad = run(["renew", "--db", db, "--code", "HH-0001", "--consent-date", TODAY, "--months", 13]);
  assert.deepEqual([bad.code, /PRV003/.test(bad.err)], [1, true]);
}));

function seedZone(db, hours = [12, 3, 0, 3, 40, 8], zone = "Z03") {
  hours.forEach((h, i) => add(db, i + 1, { zone, hours: h }));
}

test("outage: sort by hours left, then code", () => withDb(({ db }) => {
  seedZone(db);
  const r = run(["outage", "--db", db, "--zone", "Z03", "--format", "csv"]);
  assert.equal(r.code, 0);
  const codes = r.out.trim().split("\n").slice(1).map((l) => l.split(",")[0]);
  assert.deepEqual(codes, ["HH-0003", "HH-0002", "HH-0004", "HH-0006", "HH-0001", "HH-0005"]);
}));

test("outage: hours left never go below 0", () => withDb(({ db }) => {
  seedZone(db);
  const r = run(["outage", "--db", db, "--zone", "Z03", "--format", "csv", "--hours", 10]);
  const left = Object.fromEntries(r.out.trim().split("\n").slice(1).map((l) => l.split(",")).map((c) => [c[0], +c[3]]));
  assert.deepEqual(left, { "HH-0001": 2, "HH-0002": 0, "HH-0003": 0, "HH-0004": 0, "HH-0005": 30, "HH-0006": 0 });
}));

test("PRV004: outage skips expired rows and counts them (csv summary on stderr)", () => withDb(({ db }) => {
  seedZone(db);
  expire(db, "HH-0005");
  const r = run(["outage", "--db", db, "--zone", "Z03", "--format", "csv"]);
  assert.match(r.err, /zone=Z03 households=6 skipped_expired=1/);
  assert.ok(!r.out.includes("HH-0005"));
  assert.ok(!r.out.includes("zone="));
}));

test("PRV009: a zone with fewer than 5 active rows is refused", () => withDb(({ db }) => {
  [1, 2, 3].forEach((n) => add(db, n, { zone: "Z07" }));
  const r = run(["outage", "--db", db, "--zone", "Z07"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /zone too small/);
  assert.ok(!r.out.includes("HH-"));
}));

test("PRV009: the floor counts active rows only; 5 active rows pass", () => withDb(({ db }) => {
  seedZone(db);
  assert.equal(run(["outage", "--db", db, "--zone", "Z03"]).code, 0);
  expire(db, "HH-0001");
  assert.equal(run(["outage", "--db", db, "--zone", "Z03"]).code, 0);
  expire(db, "HH-0002");
  assert.equal(run(["outage", "--db", db, "--zone", "Z03"]).code, 1);
}));

test("outage: negative hours and a bad zone fail with the documented codes", () => withDb(({ db }) => {
  assert.equal(run(["outage", "--db", db, "--zone", "Z03", "--hours", -1]).code, 2);
  assert.equal(run(["outage", "--db", db, "--zone", "Zbad"]).code, 1);
}));

test("PRV005: withdraw deletes the row and the audit keeps only a hash", () => withDb(({ db }) => {
  add(db, 1);
  const r = run(["withdraw", "--db", db, "--code", "HH-0001"]);
  assert.equal(r.code, 0);
  assert.equal(count(db, "household"), 0);
  const last = sql(db, "SELECT action, code_hash FROM audit ORDER BY id DESC LIMIT 1")[0];
  assert.equal(last.action, "withdraw");
  assert.match(last.code_hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(sql(db, "SELECT * FROM audit")).includes("HH-0001"));
  assert.equal(run(["withdraw", "--db", db, "--code", "HH-0001"]).code, 1);
}));

test("PRV006: each command that reads or changes data adds one audit row; the chain verifies", () => withDb(({ db }) => {
  seedZone(db);
  const steps = [
    ["outage", "--db", db, "--zone", "Z03"],
    ["scan", "--db", db],
    ["purge", "--db", db],
    ["export-codes", "--db", db, "--out", path.join(path.dirname(db), "c.csv")],
    ["renew", "--db", db, "--code", "HH-0001", "--consent-date", TODAY],
  ];
  for (const argv of steps) {
    const before = count(db, "audit");
    assert.equal(run(argv).code, 0, argv[0]);
    assert.equal(count(db, "audit"), before + 1, argv[0]);
  }
  assert.equal(run(["audit-verify", "--db", db]).out, `audit: OK rows=${count(db, "audit")}\n`);
}));

test("PRV006: a failed command adds no audit row", () => withDb(({ db }) => {
  const before = count(db, "audit");
  run(["withdraw", "--db", db, "--code", "HH-0001"]);
  assert.equal(count(db, "audit"), before);
}));

test("PRV006: audit-verify names the first bad id", () => withDb(({ db }) => {
  seedZone(db);
  exec(db, "UPDATE audit SET actor='ZZ' WHERE id=3");
  const r = run(["audit-verify", "--db", db]);
  assert.deepEqual([r.code, r.out], [1, "audit: BAD first_bad_id=3\n"]);
}));

test("PRV006: a deleted audit row breaks the chain", () => withDb(({ db }) => {
  seedZone(db);
  exec(db, "DELETE FROM audit WHERE id=2");
  assert.equal(run(["audit-verify", "--db", db]).code, 1);
}));

test("PRV007: purge deletes rows that expired before the cutoff", () => withDb(({ db }) => {
  add(db, 1);
  add(db, 2);
  expire(db, "HH-0002");
  assert.equal(run(["purge", "--db", db, "--today", "2026-06-14"]).out, "purge: deleted 0\n");
  assert.equal(run(["purge", "--db", db]).out, "purge: deleted 1\n");
  assert.equal(count(db, "household"), 1);
  assert.equal(run(["purge", "--db", db, "--today", "June"]).code, 2);
  assert.match(sql(db, "SELECT action FROM audit ORDER BY id DESC LIMIT 1")[0].action, /^purge count=/);
}));

test("PRV008: export writes only code and zone, skips expired, sorts by code", () => withDb(({ dir, db }) => {
  add(db, 2, { zone: "Z02" });
  add(db, 1, { zone: "Z01" });
  add(db, 3);
  expire(db, "HH-0003");
  const out = path.join(dir, "codes.csv");
  const r = run(["export-codes", "--db", db, "--out", out]);
  assert.equal(r.code, 0);
  assert.match(r.out, /skipped_expired=1/);
  assert.equal(fs.readFileSync(out, "utf8"), "code,zone\nHH-0001,Z01\nHH-0002,Z02\n");
}));

test("PRV008: other columns exit 2 and write no file", () => withDb(({ dir, db }) => {
  const out = path.join(dir, "codes.csv");
  const r = run(["export-codes", "--db", db, "--out", out, "--columns", "code,contact_ref"]);
  assert.equal(r.code, 2);
  assert.ok(!fs.existsSync(out));
}));

test("PRV008: an unwritable output path exits 2 and rolls back the audit row", () => withDb(({ dir, db }) => {
  const before = count(db, "audit");
  const r = run(["export-codes", "--db", db, "--out", path.join(dir, "no-folder", "c.csv")]);
  assert.equal(r.code, 2);
  assert.equal(count(db, "audit"), before);
}));

test("PRV010: the scanner reports table, rowid, and rule, never the value", () => withDb(({ db }) => {
  exec(db, "CREATE TABLE notes (body TEXT)");
  const plant = { email: "nobody@example.invalid", phone: "(555) 010-0199", ssn: "000-00-0000",
    street: "12 sample Rd", name: "Sample Placeholder" };
  Object.values(plant).forEach((v) => exec(db, `INSERT INTO notes VALUES ('${v}')`));
  const r = run(["scan", "--db", db]);
  assert.equal(r.code, 1);
  Object.keys(plant).forEach((rule, i) => assert.ok(r.out.includes(`finding: table=notes rowid=${i + 1} rule=${rule}\n`), rule));
  assert.match(r.out, /scan: 5 findings/);
  for (const secret of ["example", "555", "000-00", "Sample"]) assert.ok(!r.out.includes(secret), secret);
}));

test("PRV010: codes, dates, hashes, allowed words, and one capital word do not fire", () => withDb(({ db }) => {
  exec(db, "CREATE TABLE notes (body TEXT)");
  for (const v of ["HH-0001", "REF-0001", "Z03", "OXY", "2026-06-15", "2026-06-15T10:00:00Z",
    "0123456789".repeat(6) + "abcd", "outage zone=Z03 n=5", "One capital only", "Demo Zone Household"]) {
    exec(db, `INSERT INTO notes VALUES ('${v}')`);
  }
  const r = run(["scan", "--db", db]);
  assert.deepEqual([r.code, r.out], [0, "scan: 0 findings\n"]);
}));

test("PRV010: a hit in the household table is found", () => withDb(({ db }) => {
  exec(db, "DROP TABLE household");
  exec(db, "CREATE TABLE household (code TEXT, zone TEXT)");
  exec(db, "INSERT INTO household VALUES ('HH-0001', 'nobody@example.invalid')");
  assert.match(run(["scan", "--db", db]).out, /table=household rowid=1 rule=email/);
}));

test("PRV011: init creates the tables, prints the reminder, and sets mode 0600 where supported", (t) => withDb(({ dir, db }) => {
  const names = sql(db, "SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
  for (const n of ["household", "audit", "meta"]) assert.ok(names.includes(n), n);
  const r = run(["init", "--db", path.join(dir, "b.db")]);
  assert.equal(r.code, 0);
  assert.match(r.out, /encrypted disk/);
  if (process.platform !== "win32") assert.equal(fs.statSync(db).mode & 0o777, 0o600);
}));

test("schema: the synthetic column only accepts 1", () => withDb(({ db }) => {
  assert.throws(() => exec(db, "INSERT INTO household VALUES ('HH-0001','Z01','OXY',5,'REF-0001','2026-06-01','2027-06-01',0)"));
}));

test("input: missing file, empty file, and a file that is not a registry exit 2", () => withDb(({ dir, db }) => {
  assert.equal(run(["scan", "--db", path.join(dir, "none.db")]).code, 2);
  const empty = path.join(dir, "empty.db");
  fs.writeFileSync(empty, "");
  assert.equal(run(["scan", "--db", empty]).code, 2);
  const junk = path.join(dir, "junk.db");
  fs.writeFileSync(junk, "this is not a database file at all, just text");
  assert.equal(run(["scan", "--db", junk]).code, 2);
  assert.equal(run(["scan", "--db", dir]).code, 2);
}));

test("input: init refuses an existing file; a bad date exits 2", () => withDb(({ db }) => {
  const r = run(["init", "--db", db]);
  assert.deepEqual([r.code, /file exists/.test(r.err)], [2, true]);
  assert.equal(add(db, 1, { consent: "15 June" }).code, 2);
  assert.equal(add(db, 2, { consent: "2026-02-30" }).code, 2);
}));

test("source has no network or process modules", () => {
  const root = path.join(__dirname, "..");
  const files = [...fs.readdirSync(path.join(root, "src")).map((f) => path.join(root, "src", f)),
    path.join(root, "bin", "cli.js")];
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    assert.ok(!/node:(net|http|https|http2|dgram|dns|tls|child_process)\b/.test(text), f);
    assert.ok(!/require\("(net|http|https|dgram|dns|tls|child_process)"\)/.test(text), f);
  }
});
