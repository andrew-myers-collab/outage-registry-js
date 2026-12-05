"""Make the golden files from the Python original. Usage: python tools/make_golden.py PATH_TO_ORIGINAL
Each case holds seed rows, optional SQL, and a command list. The original runs with a fixed
"today" of 2026-06-15. The output is written to golden/<case>/expected.json.
"""
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
from datetime import date
from unittest import mock

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, sys.argv[1])
import registry  # noqa: E402

TODAY = date(2026, 6, 15)


def hh(n, zone="Z03", hours=10, device="OXY", expires="2099-01-01", consent="2026-06-01"):
    return dict(code=f"HH-{n:04d}", zone=zone, device_class=device, backup_hours=hours,
                contact_ref=f"REF-{n:04d}", consent_date=consent, consent_expires=expires)


def cmd(*argv, files=None):
    return {"argv": list(argv), "out": bool(files)}


def add_args(n, zone="Z03", hours=5, consent="2026-06-15", device="OXY", extra=()):
    return ["add", "--db", "{DB}", "--code", f"HH-{n:04d}", "--zone", zone, "--device-class", device,
            "--backup-hours", str(hours), "--contact-ref", f"REF-{n:04d}", "--consent-date", consent, *extra]


CASES = {
    "clean": {
        "description": "Clean registry: one zone with 6 active rows, no findings, a good audit chain.",
        "rows": [hh(1, hours=12), hh(2, hours=3, device="VENT"), hh(3, hours=0, device="CPAP"),
                 hh(4, hours=3, device="PUMP"), hh(5, hours=40, device="OTHER"), hh(6, hours=8),
                 hh(7, zone="Z04")],
        "commands": [
            ["outage", "--db", "{DB}", "--zone", "Z03", "--hours", "6"],
            ["outage", "--db", "{DB}", "--zone", "Z03", "--format", "csv"],
            ["outage", "--db", "{DB}", "--zone", "Z03", "--hours", "10", "--format", "csv"],
            ["scan", "--db", "{DB}"],
            ["audit-verify", "--db", "{DB}"],
            ["export-codes", "--db", "{DB}", "--out", "{OUT}"],
            ["purge", "--db", "{DB}", "--today", "2000-01-01"],
            add_args(8),
            ["renew", "--db", "{DB}", "--code", "HH-0008", "--consent-date", "2026-06-10", "--months", "6"],
            ["outage", "--db", "{DB}", "--zone", "Z03", "--hours", "1"],
            ["withdraw", "--db", "{DB}", "--code", "HH-0008"],
            ["scan", "--db", "{DB}"],
            ["audit-verify", "--db", "{DB}"],
        ],
    },
    "defects": {
        "description": "Planted defects: PII-like text in cells, a broken audit chain, a zone that is too small.",
        "rows": [hh(1, consent="nobody@example.invalid"), hh(2, consent="(555) 010-0199"),
                 hh(3, consent="000-00-0000"), hh(4, consent="12 sample Rd"),
                 hh(5, consent="Sample Placeholder"), hh(6, zone="Z05"), hh(7, zone="Z05"),
                 hh(8, zone="Z05")],
        "sql": ["CREATE TABLE notes (body TEXT)", "INSERT INTO notes VALUES ('Demo Zone Household')",
                "INSERT INTO notes VALUES ('Another Fake Person')",
                "UPDATE audit SET actor='ZZ' WHERE id=1"],
        "commands": [
            ["audit-verify", "--db", "{DB}"],
            ["scan", "--db", "{DB}"],
            ["outage", "--db", "{DB}", "--zone", "Z05"],
            ["outage", "--db", "{DB}", "--zone", "Z03", "--format", "csv"],
            ["audit-verify", "--db", "{DB}"],
        ],
    },
    "edge": {
        "description": "Edges: zone floor of 5, expiry on today, 0 and 168 hours, ties, clamp, and input errors.",
        "rows": [hh(1, hours=0, expires="2026-06-15"), hh(2, hours=168), hh(3, hours=5),
                 hh(4, hours=5), hh(5, hours=48), hh(6, hours=3, expires="2026-06-14"),
                 hh(11, zone="Z04", expires="2026-06-14"), hh(12, zone="Z04", expires="2026-06-14"),
                 hh(13, zone="Z04"), hh(14, zone="Z04"), hh(15, zone="Z04"), hh(16, zone="Z04"),
                 hh(17, zone="Z04")],
        "commands": [
            ["outage", "--db", "{DB}", "--zone", "Z03"],
            ["outage", "--db", "{DB}", "--zone", "Z03", "--hours", "200", "--format", "csv"],
            ["outage", "--db", "{DB}", "--zone", "Z04", "--hours", "5"],
            ["export-codes", "--db", "{DB}", "--out", "{OUT}", "--columns", "zone,code"],
            ["purge", "--db", "{DB}"],
            ["outage", "--db", "{DB}", "--zone", "Z03"],
            ["outage", "--db", "{DB}", "--zone", "Zbad"],
            ["outage", "--db", "{DB}", "--zone", "Z03", "--hours", "-1"],
            ["outage", "--db", "none.db", "--zone", "Z03"],
            ["outage", "--db", "{DB}", "--zone", "Z03", "--format", "xml"],
            ["purge", "--db", "{DB}", "--today", "2026-13-40"],
            ["export-codes", "--db", "{DB}", "--out", "{OUT}", "--columns", "code,zone,contact_ref"],
            ["withdraw", "--db", "{DB}", "--code", "HH-0999"],
            ["renew", "--db", "{DB}", "--code", "HH-0999", "--consent-date", "2026-06-15"],
            add_args(20, hours=169),
            add_args(21, hours=-1),
            add_args(22, consent="2026-06-16"),
            add_args(23, consent="2026-05-16"),
            add_args(24, consent="2026-05-15"),
            add_args(25, extra=["--months", "13"]),
            add_args(26, extra=["--months", "1"], consent="2026-05-31"),
            add_args(27, device="TOASTER"),
            add_args(28, extra=["--note", "free text"]),
            add_args(3),
            add_args(29, consent="June 15"),
            ["add", "--db", "{DB}", "--code", "Sample Placeholder", "--zone", "Z03", "--device-class", "OXY",
             "--backup-hours", "5", "--contact-ref", "REF-0001", "--consent-date", "2026-06-15"],
            ["scan", "--db", "{DB}"],
            ["audit-verify", "--db", "{DB}"],
            ["frobnicate", "--db", "{DB}"],
        ],
    },
}


def run(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = registry.main(argv)
    return code, out.getvalue(), err.getvalue()


def build(path, spec):
    conn = registry.create_db(path, "GOLD")
    for r in spec["rows"]:
        conn.execute("INSERT INTO household VALUES (?,?,?,?,?,?,?,1)",
                     (r["code"], r["zone"], r["device_class"], r["backup_hours"], r["contact_ref"],
                      r["consent_date"], r["consent_expires"]))
    for sql in spec.get("sql", []):
        conn.execute(sql)
    conn.close()


def main():
    for name, spec in CASES.items():
        tmp = tempfile.mkdtemp()
        db, out_file = os.path.join(tmp, "t.db"), os.path.join(tmp, "codes.csv")
        results = []
        with mock.patch.object(registry, "today", return_value=TODAY):
            build(db, spec)
            for argv in spec["commands"]:
                real = [a.replace("{DB}", db).replace("{OUT}", out_file) for a in argv]
                if "none.db" in real:
                    real[real.index("none.db")] = os.path.join(tmp, "none.db")
                code, so, se = run(real)
                so, se = so.replace(db, "{DB}").replace(out_file, "{OUT}"), se.replace(tmp, "{TMP}")
                item = {"argv": argv, "exit": code, "stdout": so}
                if code != 2:  # usage messages differ between argparse and the port
                    item["stderr"] = se
                if "--out" in argv and code == 0:
                    with open(out_file, newline="", encoding="utf-8") as f:
                        item["file"] = f.read()
                results.append(item)
        shutil.rmtree(tmp, True)
        d = os.path.join(HERE, "golden", name)
        os.makedirs(d, exist_ok=True)
        for fname, obj in (("input.json", {"description": spec["description"], "now": TODAY.isoformat(),
                                           "rows": spec["rows"], "sql": spec.get("sql", [])}),
                           ("expected.json", results)):
            with open(os.path.join(d, fname), "w", newline="\n", encoding="utf-8") as f:
                json.dump(obj, f, indent=2)
                f.write("\n")
        print(name, [r["exit"] for r in results])


main()
