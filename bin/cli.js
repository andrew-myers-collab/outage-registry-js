#!/usr/bin/env node
"use strict";
// Hide the one experimental warning of node:sqlite; pass every other warning on.
const emit = process.emitWarning;
process.emitWarning = (warning, ...rest) =>
  String(warning).includes("SQLite") ? undefined : emit.call(process, warning, ...rest);

const { main } = require("../src/registry");
const { demo } = require("../src/demo");

const argv = process.argv.slice(2);
process.exitCode = argv.length === 1 && argv[0] === "demo" ? demo() : main(argv);
