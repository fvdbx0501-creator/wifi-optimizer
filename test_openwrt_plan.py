"""Offline-only checks for the OpenWrt planner on any supported Python host."""
import json
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parent
CLI = ROOT / "routers" / "openwrt-plan.py"
EXAMPLE = ROOT / "examples" / "openwrt-radio0.txt"


def run_cli(fixture=None, channel=11, width=20, radio="radio0"):
    args = [sys.executable, str(CLI), "--snapshot", "-" if fixture is not None else str(EXAMPLE),
            "--radio", radio, "--channel", str(channel)]
    if width:
        args += ["--width", str(width)]
    data = fixture if isinstance(fixture, bytes) else fixture.encode() if fixture is not None else None
    return subprocess.run(args, input=data, capture_output=True, timeout=10)


class OpenWrtPlannerTests(unittest.TestCase):
    def setUp(self):
        self.text = EXAMPLE.read_text(encoding="utf-8")

    def test_documented_example_records_rollback(self):
        result = run_cli()
        self.assertEqual(result.returncode, 0)
        data = json.loads(result.stdout)
        self.assertEqual(data["mode"], "offline-plan-only")
        self.assertEqual(data["changes"], {"channel": {"from": "1", "to": "11"},
                                         "htmode": {"from": "HE40", "to": "HE20"}})
        self.assertEqual(data["restore_uci_set"], ["uci set 'wireless.radio0.channel=1'",
                                                   "uci set 'wireless.radio0.htmode=HE40'"])

    def test_already_selected_and_utf16_input(self):
        result = run_cli(self.text.replace("HE40", "HE20").encode("utf-16"), channel=1)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(json.loads(result.stdout)["changes"], {})

    def test_wrong_band_driver_type_or_disabled_refused(self):
        for old, new in (("2g", "5g"), ("mac80211", "proprietary"), ("wifi-device", "wifi-iface"),
                         ("disabled='0'", "disabled='1'"), ("HE40", "HT40+")):
            with self.subTest(value=new):
                self.assertNotEqual(run_cli(self.text.replace(old, new)).returncode, 0)

    def test_name_and_field_injection_rejected_without_echo(self):
        marker = "PRIVATE_DO_NOT_PRINT"
        for text, radio in ((self.text + "wireless.radio0.key='" + marker + "'\n", "radio0"),
                            (self.text.replace("HE40", marker), "radio0"),
                            (self.text.replace("radio0", "radio0;" + marker), "radio0;" + marker)):
            result = run_cli(text, radio=radio)
            self.assertNotEqual(result.returncode, 0)
            self.assertNotIn(marker.encode(), result.stdout + result.stderr)

    def test_wide_default_cannot_move_and_unknown_section_rejected(self):
        self.assertNotEqual(run_cli(self.text, width=None).returncode, 0)
        self.assertNotEqual(run_cli(self.text, radio="radio1").returncode, 0)
        self.assertNotEqual(run_cli(self.text + "wireless.radio0.band='5g'\n").returncode, 0)
        self.assertNotEqual(run_cli(self.text.replace("wireless.radio0=wifi-device", "wireless.radio0.section=wifi-device")).returncode, 0)

    def test_controlled_width_preserves_mode_family(self):
        for family in ("HT", "HE", "EHT"):
            with self.subTest(family=family):
                result = run_cli(self.text.replace("HE40", family+"40"))
                self.assertEqual(json.loads(result.stdout)["changes"]["htmode"]["to"], family+"20")

    def test_invalid_cli_and_oversize(self):
        for result in (run_cli(self.text, width=40), run_cli(self.text, channel=100),
                       run_cli(("X"*8193).encode())):
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(result.stdout, b"")


if __name__ == "__main__":
    unittest.main()
