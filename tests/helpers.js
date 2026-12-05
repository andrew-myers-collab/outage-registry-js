"use strict";
// Shared test helpers. All databases live in temporary folders.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const registry = require("../src/registry");

const TODAY = "2026-06-15";

// Run the CLI in process. Return {code, out, err}.
function run(argv, now = TODAY) {
  let out = "";
  let err = "";
  const code = registry.main(argv.map(String), {
    out: (s) => { out += s; },
    err: (s) => { err += s; },
    now: () => now,
  });
  return { code, out, err };
}

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "outage-test-"));
}

// A fresh registry in a temporary folder.
function newDb() {
  const dir = tmpDir();
  const db = path.join(dir, "t.db");
  const r = run(["init", "--db", db]);
  if (r.code !== 0) throw new Error(`init failed: ${r.err}`);
  return { dir, db, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function sql(db, query, args = []) {
  const conn = new DatabaseSync(db);
  try {
    return conn.prepare(query).all(...args);
  } finally {
    conn.close();
  }
}

function exec(db, query) {
  const conn = new DatabaseSync(db);
  try {
    conn.exec(query);
  } finally {
    conn.close();
  }
}

const pad4 = (n) => String(n).padStart(4, "0");

function addArgs(db, n, o = {}) {
  return ["add", "--db", db, "--code", `HH-${pad4(n)}`, "--zone", o.zone || "Z01",
    "--device-class", o.device || "OXY", "--backup-hours", o.hours ?? 10,
    "--contact-ref", `REF-${pad4(n)}`, "--consent-date", o.consent || "2026-06-14", ...(o.extra || [])];
}

function add(db, n, o) {
  return run(addArgs(db, n, o));
}

// Set the expiry of one row to yesterday, as if consent ran out.
function expire(db, code) {
  exec(db, `UPDATE household SET consent_expires='2026-06-14' WHERE code='${code}'`);
}

module.exports = { TODAY, run, tmpDir, newDb, sql, exec, add, addArgs, expire, pad4 };
