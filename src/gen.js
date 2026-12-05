"use strict";
// Build a synthetic demo registry. Every row is fake and has synthetic=1.
const fs = require("node:fs");
const path = require("node:path");
const registry = require("./registry");
const { Random } = require("./mt");

const SPREAD_DAYS = 425; // about 14 months of consent dates

// Write n synthetic households to a new database at dbPath. `on` is an ISO date (default today).
function generate(dbPath, n = 40, seed = 11, on = registry.localToday()) {
  const rng = new Random(seed);
  if (fs.existsSync(dbPath)) fs.rmSync(dbPath);
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = registry.createDb(dbPath, "GEN");
  const pad = (v, w) => String(v).padStart(w, "0");
  for (let i = 0; i < n; i++) {
    // Even spread back in time; rows older than 12 months are expired.
    const offset = Math.round((i * SPREAD_DAYS) / Math.max(n - 1, 1));
    const consent = registry.addDays(on, -offset);
    registry.insertHousehold(db, {
      code: `HH-${pad(i + 1, 4)}`,
      zone: `Z${pad((i % 5) + 1, 2)}`,
      device_class: rng.choice(registry.DEVICE_CLASSES),
      backup_hours: rng.randint(0, 48),
      contact_ref: `REF-${pad(i + 1, 4)}`,
      consent_date: consent,
      consent_expires: registry.addMonths(consent, 12),
    }, "GEN");
  }
  db.close();
}

module.exports = { generate };
