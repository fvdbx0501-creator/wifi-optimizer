#!/usr/bin/env python3
"""Offline review plan for one OpenWrt 2.4 GHz mac80211 radio. No router I/O."""
import argparse
import json
from pathlib import Path
import re
import sys

MAX_BYTES = 8192
NAME = re.compile(r"[A-Za-z0-9_]{1,63}", re.ASCII)
MODES = re.compile(r"(HT|HE|EHT)(20|40)")
ALLOWED = {"section", "type", "band", "channel", "htmode", "disabled"}


class PlanError(ValueError):
    """Invalid or unsupported sanitized input."""


def parse_snapshot(text, radio):
    if not NAME.fullmatch(radio):
        raise PlanError("Use one named UCI section, for example radio0.")
    prefix = "wireless." + radio
    opts = {}
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        key, sep, value = line.partition("=")
        if key == prefix:
            option = "section"
        elif key.startswith(prefix + "."):
            option = key[len(prefix) + 1:]
            if option == "section":
                raise PlanError("Invalid snapshot field.")
        else:
            raise PlanError("Snapshot must contain only the selected radio, not full wireless config.")
        if not sep or option not in ALLOWED or option in opts:
            raise PlanError("Missing separator, unexpected field or duplicate in radio snapshot.")
        if len(value) >= 2 and value[0] == value[-1] == "'":
            value = value[1:-1]
        opts[option] = value
    if not {"section", "type", "band", "channel", "htmode"} <= opts.keys():
        raise PlanError("Snapshot needs section, type, band, channel and htmode.")
    if (opts["section"], opts["type"], opts["band"]) != ("wifi-device", "mac80211", "2g"):
        raise PlanError("Only named mac80211 wifi-device sections explicitly marked band=2g are supported.")
    if opts.get("disabled", "0") != "0":
        raise PlanError("Radio disabled or state unrecognized.")
    if opts["channel"] not in {"auto", *map(str, range(1, 14))}:
        raise PlanError("Unsupported current channel.")
    if not MODES.fullmatch(opts["htmode"]):
        raise PlanError("Unsupported or ambiguous htmode; inspect LuCI manually.")
    return opts


def plan(text, radio, channel, width=None):
    if channel not in (1, 6, 11) or width not in (None, 20):
        raise PlanError("Plan channels 1, 6 or 11; width may only narrow to 20 MHz.")
    opts = parse_snapshot(text, radio)
    family, old_width = MODES.fullmatch(opts["htmode"]).groups()
    if old_width == "40" and str(channel) != opts["channel"] and width is None:
        raise PlanError("At 40 MHz a channel move needs an explicit --width 20, or manual radio planning.")
    values = {"channel": str(channel), "htmode": family + "20" if width else opts["htmode"]}
    changes = {k: {"from": opts[k], "to": v} for k, v in values.items() if opts[k] != v}
    def commands(direction):
        return ["uci set 'wireless.{}.{}={}'".format(radio, k, v[direction]) for k, v in changes.items()]
    return {"mode": "offline-plan-only", "radio": radio, "changes": changes,
            "proposed_uci_set": commands("to"), "restore_uci_set": commands("from"),
            "note": "Nothing executed. Recheck live radio, local channel rules and pending changes before any manual apply."}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", required=True, help="Local sanitized snapshot, or '-' for stdin (see docs/routers.md)")
    parser.add_argument("--radio", required=True, help="Explicit named radio section from the snapshot.")
    parser.add_argument("--channel", choices=(1, 6, 11), type=int, required=True, help="Target from a fresh advisor recommendation.")
    parser.add_argument("--width", choices=(20,), type=int, help="Explicitly narrow to 20 MHz without changing Wi-Fi generation.")
    args = parser.parse_args()
    try:
        if args.snapshot == "-":
            data = sys.stdin.buffer.read(MAX_BYTES + 1)
        else:
            p = Path(args.snapshot)
            if args.snapshot.startswith(("//", "\\\\")) or not p.is_file():
                raise PlanError("Supply a local regular file or stdin.")
            with p.open("rb") as stream:
                data = stream.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise PlanError("Snapshot too large; provide only the allowed fields, not a full router configuration.")
        encoding = "utf-16" if data.startswith((b"\xff\xfe", b"\xfe\xff")) else "utf-8-sig"
        print(json.dumps(plan(data.decode(encoding), args.radio, args.channel, args.width), indent=2))
    except (OSError, UnicodeError):
        parser.exit(2, "Cannot read sanitized radio snapshot (UTF-8 or UTF-16 with BOM).\n")
    except PlanError as exc:
        parser.exit(2, str(exc) + "\n")


if __name__ == "__main__":
    main()
