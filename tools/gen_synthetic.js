#!/usr/bin/env node
"use strict";
// Build a synthetic demo registry. Usage: node tools/gen_synthetic.js --out FILE [--n 40] [--seed 11]
const { generate } = require("../src/gen");

const opt = { n: 40, seed: 11 };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  const key = argv[i].replace(/^--/, "");
  if (!["out", "n", "seed"].includes(key) || argv[i + 1] === undefined) {
    console.error("usage: node tools/gen_synthetic.js --out FILE [--n N] [--seed S]");
    process.exit(2);
  }
  opt[key] = key === "out" ? argv[i + 1] : Number(argv[i + 1]);
}
if (!opt.out || !Number.isInteger(opt.n) || opt.n < 1 || opt.n > 9999 || !Number.isInteger(opt.seed)) {
  console.error("error: --out is required and --n must be 1 to 9999");
  process.exit(2);
}
generate(opt.out, opt.n, opt.seed);
console.log(`gen_synthetic: wrote ${opt.n} synthetic households to ${opt.out}`);
