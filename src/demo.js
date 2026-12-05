"use strict";
// The demo: build a synthetic database in a temporary folder, then run the checks of the quick start.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const registry = require("./registry");
const { generate } = require("./gen");

function demo(io = {}) {
  const out = io.out || ((s) => process.stdout.write(s));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "outage-registry-"));
  const db = path.join(tmp, "demo.db");
  let status = 0;
  try {
    generate(db, 40, 11);
    out("gen_synthetic: wrote 40 synthetic households to demo.db\n");
    const steps = [
      ["outage --zone Z03 --hours 6", ["outage", "--db", db, "--zone", "Z03", "--hours", "6"]],
      ["scan", ["scan", "--db", db]],
      ["audit-verify", ["audit-verify", "--db", db]],
    ];
    for (const [label, argv] of steps) {
      out(`$ registry ${label} --db demo.db\n`);
      status = Math.max(status, registry.main(argv, { out, err: io.err, now: io.now }));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return status;
}

module.exports = { demo };
