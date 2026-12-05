"use strict";
// Tests of the synthetic generator, the random generator, and the demo.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { Random } = require("../src/mt");
const { generate } = require("../src/gen");
const { demo } = require("../src/demo");
const { tmpDir, sql } = require("./helpers");

test("random generator gives the same draws as the Python original (seed 11)", () => {
  const r = new Random(11);
  assert.deepEqual(Array.from({ length: 5 }, () => r.randint(0, 48)), [28, 35, 29, 28, 32]);
  assert.deepEqual(Array.from({ length: 5 }, () => r.choice(["a", "b", "c", "d", "e"])), ["e", "b", "b", "e", "d"]);
});

test("generator output equals the original for seed 11 on 2026-06-15", () => {
  const dir = tmpDir();
  try {
    const db = path.join(dir, "g.db");
    generate(db, 40, 11, "2026-06-15");
    const rows = sql(db, "SELECT code,zone,device_class,backup_hours,contact_ref,consent_date,consent_expires FROM household");
    assert.equal(rows.length, 40);
    const text = rows.map((r) => Object.values(r).join("|") + "\n").join("");
    // Hash made by the Python original with the same seed and date.
    assert.equal(crypto.createHash("sha256").update(text).digest("hex"),
      "85bca0ba381f5e4b62e51fb44f9960af9f9f976a50848ba026688933a75b46fc");
    assert.deepEqual(Object.values(rows[0]), ["HH-0001", "Z01", "PUMP", 35, "REF-0001", "2026-06-15", "2027-06-15"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("demo exits 0 and prints the summary lines", () => {
  let out = "";
  const code = demo({ out: (s) => { out += s; }, err: () => {} });
  assert.equal(code, 0);
  assert.match(out, /gen_synthetic: wrote 40 synthetic households/);
  assert.match(out, /zone=Z03 households=8 skipped_expired=1/);
  assert.match(out, /scan: 0 findings/);
  assert.match(out, /audit: OK rows=43/);
});

test("command line: demo exits 0; an unknown command exits 2", () => {
  const cli = path.join(__dirname, "..", "bin", "cli.js");
  const d = spawnSync(process.execPath, [cli, "demo"], { encoding: "utf8" });
  assert.equal(d.status, 0);
  assert.match(d.stdout, /If a person is in danger, call emergency services first\./);
  assert.equal(spawnSync(process.execPath, [cli, "frobnicate"], { encoding: "utf8" }).status, 2);
});
