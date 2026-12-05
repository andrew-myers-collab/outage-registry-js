"use strict";
// One test per golden case. The golden files come from the Python original (see golden/README.md).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const registry = require("../src/registry");
const { run, tmpDir } = require("./helpers");

const GOLDEN = path.join(__dirname, "..", "golden");

// Build the database of a case: create it, then insert the rows and run the SQL of the input file.
function build(dbPath, input) {
  const { DatabaseSync } = require("node:sqlite");
  registry.createDb(dbPath, "GOLD").close();
  const conn = new DatabaseSync(dbPath);
  const ins = conn.prepare("INSERT INTO household VALUES (?,?,?,?,?,?,?,1)");
  for (const r of input.rows) {
    ins.run(r.code, r.zone, r.device_class, r.backup_hours, r.contact_ref, r.consent_date, r.consent_expires);
  }
  for (const s of input.sql) conn.exec(s);
  conn.close();
}

const cases = fs.readdirSync(GOLDEN, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

test("golden folder has at least 3 cases", () => {
  assert.ok(cases.length >= 3);
});

for (const name of cases) {
  test(`golden case: ${name}`, () => {
    const input = JSON.parse(fs.readFileSync(path.join(GOLDEN, name, "input.json"), "utf8"));
    const expected = JSON.parse(fs.readFileSync(path.join(GOLDEN, name, "expected.json"), "utf8"));
    const dir = tmpDir();
    try {
      const db = path.join(dir, "t.db");
      const outFile = path.join(dir, "codes.csv");
      build(db, input);
      expected.forEach((step, i) => {
        const argv = step.argv.map((a) => (a === "none.db" ? path.join(dir, "none.db") : a))
          .map((a) => a.replace("{DB}", db).replace("{OUT}", outFile));
        const r = run(argv, input.now);
        const label = `step ${i + 1}: ${step.argv.join(" ")}`;
        assert.equal(r.code, step.exit, `${label} exit code`);
        assert.equal(r.out.replaceAll(db, "{DB}").replaceAll(outFile, "{OUT}"), step.stdout, `${label} stdout`);
        if (step.stderr !== undefined) assert.equal(r.err, step.stderr, `${label} stderr`);
        if (step.file !== undefined) assert.equal(fs.readFileSync(outFile, "utf8"), step.file, `${label} file`);
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
