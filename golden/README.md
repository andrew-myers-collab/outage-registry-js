# Golden files

Each folder holds one case made by running the Python original (`outage-registry`) on synthetic data.

- `input.json`: the seed rows, extra SQL (planted defects), and the fixed "today" (2026-06-15).
- `expected.json`: for each command, the argument list, exit code, stdout, stderr (not kept for exit 2,
  because the argument parser texts differ), and the exported file when the command writes one.

| Case | What it covers |
|---|---|
| `clean` | A clean zone, all report formats, scan, audit chain, export, purge, add, renew, withdraw |
| `defects` | PII-like text in cells (email, phone, SSN, street, name), a broken audit chain, a zone that is too small |
| `edge` | Zone floor of 5, expiry on today, 0 and 168 hours, ties, clamp to 0, 20 input and rule errors |

The original ran with a fixed "today", so no result depends on the date of the run.
Make the files again with `python tools/make_golden.py <folder of the original>`.
The tests build the database with the port and compare stdout and exit code of every command.
All data is synthetic.
