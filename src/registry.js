"use strict";
// Opt-in outage check-in registry that holds coded data only.
// Node standard library only. No network code. Uses node:sqlite.
const fs = require("node:fs");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const PATTERNS = {
  code: "HH-\\d{4}",
  zone: "Z\\d{2}",
  contact_ref: "REF-\\d{4}",
};
const ACTOR_RE = /^[A-Z][A-Z0-9]{1,11}$/;
const DEVICE_CLASSES = ["OXY", "VENT", "CPAP", "PUMP", "OTHER"];
const ZONE_FLOOR = 5;
const MAX_CONSENT_AGE_DAYS = 30;
const MAX_MONTHS = 12;
const GENESIS = "0".repeat(64);
const EXPORT_COLUMNS = ["code", "zone"];

// PRV010 rules. A finding names the rule, never the value.
const SCAN_RULES = {
  email: /[\w.+-]+@[\w-]+\.[\w.]+/,
  phone: /\(?\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}/,
  ssn: /\d{3}-\d{2}-\d{4}/,
  street: /\d+\s+\w+\s+(St|Ave|Rd|Blvd|Ln|Dr)\b/,
};
const NAME_ALLOW = new Set(["Household", "Demo", "Zone"]);
const CAP_RUN = /[A-Z][a-z]+(?:\s+[A-Z][a-z]+)+/g;
// Hex digests and the salt are machine values; skip them so digit runs do not look like phones.
const HEX_CELL = /^(?:[0-9a-f]{32}|[0-9a-f]{64})$/;

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE household (
    code TEXT PRIMARY KEY CHECK (code GLOB 'HH-[0-9][0-9][0-9][0-9]'),
    zone TEXT NOT NULL CHECK (zone GLOB 'Z[0-9][0-9]'),
    device_class TEXT NOT NULL CHECK (device_class IN ('OXY','VENT','CPAP','PUMP','OTHER')),
    backup_hours INTEGER NOT NULL CHECK (backup_hours BETWEEN 0 AND 168),
    contact_ref TEXT NOT NULL CHECK (contact_ref GLOB 'REF-[0-9][0-9][0-9][0-9]'),
    consent_date TEXT NOT NULL,
    consent_expires TEXT NOT NULL,
    synthetic INTEGER NOT NULL CHECK (synthetic = 1)
);
CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    row_hash TEXT NOT NULL
);
`;

// A rule failure gives exit code 1. A usage or file error gives exit code 2.
class RuleError extends Error {}
class UsageError extends Error {}

// ---------- dates (ISO strings, UTC arithmetic) ----------

function localToday() {
  const n = new Date();
  return isoDate(new Date(Date.UTC(n.getFullYear(), n.getMonth(), n.getDate())));
}

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

function parseDate(text, field) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m) {
    const d = new Date(Date.UTC(2000, 0, 1));
    d.setUTCFullYear(+m[1], +m[2] - 1, +m[3]);
    if (isoDate(d) === text && +m[1] >= 1) return text;
  }
  throw new UsageError(`${field} must be YYYY-MM-DD`);
}

function addDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return isoDate(d);
}

// Calendar-month arithmetic, clipped to the last day of the month.
function addMonths(iso, months) {
  const [y, m, day] = iso.split("-").map(Number);
  const total = m - 1 + months;
  const year = y + Math.floor(total / 12);
  const month = (((total % 12) + 12) % 12) + 1;
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(Math.min(day, last)).padStart(2, "0")}`;
}

// ---------- rules ----------

function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

// Return the PRV010 rule names that match the text.
function piiRules(text) {
  const hits = Object.keys(SCAN_RULES).filter((name) => SCAN_RULES[name].test(text));
  for (const [run] of text.matchAll(CAP_RUN)) {
    if (run.split(/\s+/).filter((w) => !NAME_ALLOW.has(w)).length >= 2) {
      hits.push("name");
      break;
    }
  }
  return hits;
}

// PRV002: refuse PII-like values, then enforce the field pattern.
function checkValue(field, value) {
  const hits = piiRules(value);
  if (hits.length) throw new RuleError(`PRV002 ${field} looks like ${hits[0]}; use a code`);
  const pattern = PATTERNS[field];
  if (!new RegExp(`^(?:${pattern})$`).test(value)) {
    throw new RuleError(`PRV002 ${field} must match ${pattern}`);
  }
}

// PRV003: consent date in the window, months in range. Return the expiry date.
function checkConsent(consent, months, now) {
  if (consent > now) throw new RuleError("PRV003 consent date is in the future");
  if (consent < addDays(now, -MAX_CONSENT_AGE_DAYS)) {
    throw new RuleError(`PRV003 consent date is older than ${MAX_CONSENT_AGE_DAYS} days`);
  }
  if (!(months >= 1 && months <= MAX_MONTHS)) {
    throw new RuleError(`PRV003 months must be 1 to ${MAX_MONTHS}`);
  }
  return addMonths(consent, months);
}

// ---------- database ----------

function isConstraintError(e) {
  return typeof e.errcode === "number" && (e.errcode & 0xff) === 19;
}

// BEGIN IMMEDIATE ... COMMIT, or ROLLBACK on any error.
function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  let result;
  try {
    result = fn();
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  db.exec("COMMIT");
  return result;
}

function codeHash(db, code) {
  const salt = db.prepare("SELECT value FROM meta WHERE key='salt'").get().value;
  return sha256(salt + code);
}

function rowHash(prev, ts, actor, action, chash) {
  return sha256(prev + ts + actor + action + chash);
}

// PRV006: append one chained audit row. Call inside a transaction.
function appendAudit(db, actor, action, code) {
  const chash = code ? codeHash(db, code) : "";
  const last = db.prepare("SELECT row_hash FROM audit ORDER BY id DESC LIMIT 1").get();
  const prev = last ? last.row_hash : GENESIS;
  const ts = new Date().toISOString().slice(0, 19) + "Z";
  db.prepare(
    "INSERT INTO audit (ts, actor, action, code_hash, prev_hash, row_hash) VALUES (?,?,?,?,?,?)"
  ).run(ts, actor, action, chash, prev, rowHash(prev, ts, actor, action, chash));
}

function createDb(path, actor) {
  if (fs.existsSync(path)) throw new UsageError(`file exists: ${path}`);
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  transaction(db, () => {
    db.prepare("INSERT INTO meta VALUES ('salt', ?)").run(crypto.randomBytes(16).toString("hex"));
    db.prepare("INSERT INTO meta VALUES ('schema_version', '1')").run();
    appendAudit(db, actor, "init");
  });
  try {
    fs.chmodSync(path, 0o600); // PRV011; Windows keeps only the read-only flag
  } catch (e) {
    // Some file systems refuse the change; the reminder still tells the user to encrypt the disk.
  }
  return db;
}

// Open an existing registry. Push it to `opened` so that main() closes it.
function openDb(path, opened) {
  let ok = false;
  try {
    ok = fs.statSync(path).isFile();
  } catch (e) {
    ok = false;
  }
  if (!ok) throw new UsageError(`no such database: ${path}`);
  const db = new DatabaseSync(path);
  try {
    if (!db.prepare("SELECT value FROM meta WHERE key='salt'").get()) throw new Error("no salt");
  } catch (e) {
    db.close();
    throw new UsageError(`not a registry database: ${path}`);
  }
  opened.push(db);
  return db;
}

// Insert one household and its audit row in one transaction.
function insertHousehold(db, row, actor) {
  transaction(db, () => {
    try {
      db.prepare(
        "INSERT INTO household (code, zone, device_class, backup_hours, contact_ref," +
          " consent_date, consent_expires, synthetic) VALUES (?,?,?,?,?,?,?,1)"
      ).run(row.code, row.zone, row.device_class, row.backup_hours, row.contact_ref,
        row.consent_date, row.consent_expires);
    } catch (e) {
      if (isConstraintError(e)) throw new RuleError(`code already exists: ${row.code}`);
      throw e;
    }
    appendAudit(db, actor, "add", row.code);
  });
}

// PRV004: return all rows, the active rows, and the expired count for a query.
function splitActive(db, where, args, now) {
  const rows = db.prepare(`SELECT * FROM household WHERE ${where}`).all(...args);
  const active = rows.filter((r) => r.consent_expires >= now);
  return { rows, active, skipped: rows.length - active.length };
}

// PRV010: return {table, rowid, rule} for every hit in every text cell.
function scanDb(db) {
  const findings = [];
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  for (const table of tables) {
    for (const row of db.prepare(`SELECT rowid, * FROM "${table}"`).all()) {
      const [rowid, ...cells] = Object.values(row);
      const rules = new Set();
      for (const cell of cells) {
        if (typeof cell === "string" && !HEX_CELL.test(cell)) piiRules(cell).forEach((r) => rules.add(r));
      }
      for (const rule of [...rules].sort()) findings.push({ table, rowid, rule });
    }
  }
  return findings;
}

// Return {rows checked, first bad id or null}.
function verifyChain(db) {
  let prev = GENESIS;
  let n = 0;
  for (const r of db.prepare("SELECT * FROM audit ORDER BY id").all()) {
    n += 1;
    const expect = rowHash(r.prev_hash, r.ts, r.actor, r.action, r.code_hash);
    if (r.prev_hash !== prev || r.row_hash !== expect) return { n, bad: r.id };
    prev = r.row_hash;
  }
  return { n, bad: null };
}

// ---------- commands ----------
// Each command gets (args, ctx). ctx has: out, err, now, opened. It returns the exit code.

function csvLine(fields) {
  const q = (v) => {
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return fields.map(q).join(",") + "\n";
}

function cmdInit(a, ctx) {
  createDb(a.db, a.actor).close();
  ctx.out(`init: created ${a.db}\n`);
  ctx.out("reminder: keep this file on an encrypted disk (operating-system disk encryption)\n");
  return 0;
}

function cmdAdd(a, ctx) {
  checkValue("code", a.code);
  checkValue("zone", a.zone);
  checkValue("contact_ref", a["contact-ref"]);
  if (!(a["backup-hours"] >= 0 && a["backup-hours"] <= 168)) {
    throw new RuleError("PRV002 backup_hours must be 0 to 168");
  }
  const consent = parseDate(a["consent-date"], "consent-date");
  const expires = checkConsent(consent, a.months, ctx.now());
  const db = openDb(a.db, ctx.opened);
  insertHousehold(db, {
    code: a.code, zone: a.zone, device_class: a["device-class"], backup_hours: a["backup-hours"],
    contact_ref: a["contact-ref"], consent_date: consent, consent_expires: expires,
  }, a.actor);
  ctx.out(`add: ${a.code} consent_expires=${expires}\n`);
  return 0;
}

function cmdRenew(a, ctx) {
  checkValue("code", a.code);
  const consent = parseDate(a["consent-date"], "consent-date");
  const expires = checkConsent(consent, a.months, ctx.now());
  const db = openDb(a.db, ctx.opened);
  transaction(db, () => {
    const res = db.prepare("UPDATE household SET consent_date=?, consent_expires=? WHERE code=?")
      .run(consent, expires, a.code);
    if (res.changes === 0) throw new RuleError(`no record for ${a.code}`);
    appendAudit(db, a.actor, "renew", a.code);
  });
  ctx.out(`renew: ${a.code} consent_expires=${expires}\n`);
  return 0;
}

function cmdWithdraw(a, ctx) {
  checkValue("code", a.code);
  const db = openDb(a.db, ctx.opened);
  transaction(db, () => { // PRV005: delete and audit together
    const res = db.prepare("DELETE FROM household WHERE code=?").run(a.code);
    if (res.changes === 0) throw new RuleError(`PRV005 no record for ${a.code}`);
    appendAudit(db, a.actor, "withdraw", a.code);
  });
  ctx.out(`withdraw: ${a.code} deleted\n`);
  return 0;
}

function cmdOutage(a, ctx) {
  checkValue("zone", a.zone);
  if (a.hours < 0) throw new UsageError("--hours must be 0 or more");
  const db = openDb(a.db, ctx.opened);
  const { rows, active, skipped } = transaction(db, () => {
    const found = splitActive(db, "zone=?", [a.zone], ctx.now());
    if (found.active.length < ZONE_FLOOR) { // PRV009
      appendAudit(db, a.actor, `outage zone=${a.zone} refused`);
    } else {
      appendAudit(db, a.actor, `outage zone=${a.zone} n=${found.active.length}`);
    }
    return found;
  });
  const summary = `zone=${a.zone} households=${rows.length} skipped_expired=${skipped}`;
  if (active.length < ZONE_FLOOR) {
    ctx.out("zone too small\n");
    return 1;
  }
  const sheet = active
    .map((r) => [r.code, r.zone, r.device_class, Math.max(0, r.backup_hours - a.hours), r.contact_ref])
    .sort((x, y) => x[3] - y[3] || (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
  const header = ["code", "zone", "device_class", "backup_hours_left", "contact_ref"];
  const widths = [9, 6, 14, 19];
  const fmt = (cells) => cells.map((c, i) => (i < 4 ? String(c).padEnd(widths[i]) : String(c))).join("") + "\n";
  if (a.format === "csv") {
    ctx.err(summary + "\n"); // keep stdout a clean CSV
    ctx.out(csvLine(header));
    sheet.forEach((s) => ctx.out(csvLine(s)));
  } else {
    ctx.out(summary + "\n");
    ctx.out(fmt(header));
    sheet.forEach((s) => ctx.out(fmt(s)));
    ctx.out("If a person is in danger, call emergency services first.\n");
  }
  return 0;
}

function cmdPurge(a, ctx) {
  const cutoff = a.today ? parseDate(a.today, "today") : ctx.now();
  const db = openDb(a.db, ctx.opened);
  const n = transaction(db, () => { // PRV007
    const count = db.prepare("DELETE FROM household WHERE consent_expires < ?").run(cutoff).changes;
    appendAudit(db, a.actor, `purge count=${count}`);
    return count;
  });
  ctx.out(`purge: deleted ${n}\n`);
  return 0;
}

function cmdAuditVerify(a, ctx) {
  const db = openDb(a.db, ctx.opened);
  const { n, bad } = verifyChain(db);
  if (bad !== null) {
    ctx.out(`audit: BAD first_bad_id=${bad}\n`);
    return 1;
  }
  ctx.out(`audit: OK rows=${n}\n`);
  return 0;
}

function cmdScan(a, ctx) {
  const db = openDb(a.db, ctx.opened);
  const findings = transaction(db, () => {
    const found = scanDb(db);
    appendAudit(db, a.actor, `scan findings=${found.length}`);
    return found;
  });
  for (const f of findings) ctx.out(`finding: table=${f.table} rowid=${f.rowid} rule=${f.rule}\n`);
  ctx.out(`scan: ${findings.length} findings\n`);
  return findings.length ? 1 : 0;
}

const ERRNO_TEXT = {
  ENOENT: "No such file or directory",
  EACCES: "Permission denied",
  EISDIR: "Is a directory",
  ENOTDIR: "Not a directory",
};

function cmdExportCodes(a, ctx) {
  const cols = a.columns.split(",").map((c) => c.trim());
  if (!cols.length || cols.some((c) => !EXPORT_COLUMNS.includes(c))) { // PRV008
    throw new UsageError("PRV008 export allows only the columns code,zone");
  }
  const db = openDb(a.db, ctx.opened);
  const { active, skipped } = transaction(db, () => {
    const found = splitActive(db, "1=1", [], ctx.now());
    const sorted = [...found.active].sort((x, y) => (x.code < y.code ? -1 : x.code > y.code ? 1 : 0));
    try {
      fs.writeFileSync(a.out, csvLine(cols) + sorted.map((r) => csvLine(cols.map((c) => r[c]))).join(""), "utf8");
    } catch (e) {
      throw new UsageError(`cannot write ${a.out}: ${ERRNO_TEXT[e.code] || e.code}`);
    }
    appendAudit(db, a.actor, `export-codes n=${found.active.length}`);
    return found;
  });
  ctx.out(`skipped_expired=${skipped}\n`);
  ctx.out(`export: wrote ${active.length} rows to ${a.out}\n`);
  return 0;
}

// ---------- command line ----------
// A small parser with the rules of the original: unknown options and extra words fail (PRV001),
// abbreviations fail, and every command takes --db and --actor.

const intType = (v) => {
  if (!/^\s*[+-]?\d+\s*$/.test(v)) throw new UsageError(`invalid int value: '${v}'`);
  return parseInt(v, 10);
};
const actorType = (v) => {
  if (!ACTOR_RE.test(v)) throw new UsageError("must be a role code such as COORD1");
  return v;
};
const choice = (list) => (v) => {
  if (!list.includes(v)) throw new UsageError(`invalid choice: '${v}'`);
  return v;
};

const COMMON = [
  { name: "db", required: true },
  { name: "actor", type: actorType, default: "COORD1" },
];

const COMMANDS = {
  init: { run: cmdInit, opts: [] },
  add: {
    run: cmdAdd,
    opts: [
      { name: "code", required: true },
      { name: "zone", required: true },
      { name: "device-class", required: true, type: choice(DEVICE_CLASSES) },
      { name: "backup-hours", required: true, type: intType },
      { name: "contact-ref", required: true },
      { name: "consent-date", required: true },
      { name: "months", type: intType, default: 12 },
    ],
  },
  renew: {
    run: cmdRenew,
    opts: [
      { name: "code", required: true },
      { name: "consent-date", required: true },
      { name: "months", type: intType, default: 12 },
    ],
  },
  withdraw: { run: cmdWithdraw, opts: [{ name: "code", required: true }] },
  outage: {
    run: cmdOutage,
    opts: [
      { name: "zone", required: true },
      { name: "hours", type: intType, default: 0 },
      { name: "format", type: choice(["text", "csv"]), default: "text" },
    ],
  },
  purge: { run: cmdPurge, opts: [{ name: "today" }] },
  "audit-verify": { run: cmdAuditVerify, opts: [] },
  scan: { run: cmdScan, opts: [] },
  "export-codes": {
    run: cmdExportCodes,
    opts: [{ name: "out", required: true }, { name: "columns", default: "code,zone" }],
  },
};

// A token that starts with "-" is a value only when it looks like a negative number.
const looksLikeValue = (t) => !t.startsWith("-") || /^-\d+$|^-\d*\.\d+$/.test(t);

function parseArgs(argv) {
  const name = argv[0];
  if (name === undefined || !Object.prototype.hasOwnProperty.call(COMMANDS, name)) {
    throw new UsageError(name === undefined ? "a command is required" : `invalid command: '${name}'`);
  }
  const cmd = COMMANDS[name];
  const specs = [...COMMON, ...cmd.opts];
  const raw = {};
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith("--")) throw new UsageError(`unrecognized arguments: ${tok}`);
    const eq = tok.indexOf("=");
    const key = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
    if (!specs.some((s) => s.name === key)) throw new UsageError(`unrecognized arguments: ${tok}`);
    if (eq !== -1) {
      raw[key] = tok.slice(eq + 1);
    } else if (i + 1 < argv.length && looksLikeValue(argv[i + 1])) {
      raw[key] = argv[++i];
    } else {
      throw new UsageError(`argument --${key}: expected one argument`);
    }
  }
  const args = {};
  for (const s of specs) {
    if (raw[s.name] !== undefined) args[s.name] = s.type ? s.type(raw[s.name]) : raw[s.name];
    else if (s.required) throw new UsageError(`the following arguments are required: --${s.name}`);
    else args[s.name] = s.default;
  }
  return { cmd, args };
}

// Run the CLI. io: {out, err, now}. Return the exit code.
function main(argv, io = {}) {
  const ctx = {
    out: io.out || ((s) => process.stdout.write(s)),
    err: io.err || ((s) => process.stderr.write(s)),
    now: io.now || localToday,
    opened: [],
  };
  if (argv.includes("-h") || argv.includes("--help")) {
    ctx.out("usage: registry <command> --db FILE [options]\ncommands: " + Object.keys(COMMANDS).join(", ") + "\n");
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    ctx.err(`usage error: ${e.message}\n`); // argparse exits 2 on bad usage (PRV001)
    return 2;
  }
  try {
    return parsed.cmd.run(parsed.args, ctx);
  } catch (e) {
    if (e instanceof RuleError) {
      ctx.err(`error: ${e.message}\n`);
      return 1;
    }
    if (e instanceof UsageError) {
      ctx.err(`error: ${e.message}\n`);
      return 2;
    }
    if (e && e.code === "ERR_SQLITE_ERROR") {
      ctx.err(`error: database: ${e.message}\n`);
      return 2;
    }
    throw e;
  } finally {
    while (ctx.opened.length) ctx.opened.pop().close();
  }
}

module.exports = {
  main, createDb, insertHousehold, addMonths, addDays, parseDate, piiRules, checkValue, scanDb,
  verifyChain, SCAN_RULES, DEVICE_CLASSES, RuleError, UsageError, localToday,
};
