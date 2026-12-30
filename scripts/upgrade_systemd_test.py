import os
from pathlib import Path
import pwd
import unittest
from unittest.mock import patch

from upgrade_systemd import unit_info


class UnitTests(unittest.TestCase):
    def info(self, **changes):
        settings = dict(Id="test.service", LoadState="loaded", NeedDaemonReload="no",
                        KillMode="control-group", User=pwd.getpwuid(os.getuid()).pw_name,
                        EnvironmentFiles="/state/maintenance.env (ignore_errors=yes)",
                        Job="", ControlGroup="/system.slice/test.service")
        settings.update(changes)
        raw = "\n".join(f"{k}={v}" for k, v in settings.items())
        with patch("subprocess.check_output", return_value=raw), \
                patch.object(Path, "read_text", return_value="0::/system.slice/runner.service\n"):
            return unit_info("test.service", Path("/state/maintenance.env"))

    def test_external(self):
        self.assertEqual(self.info()["Id"], "test.service")

    def test_reject_unsafe_units(self):
        for key, value in [("Job", "2"), ("Id", "other.service"), ("KillMode", "process"),
                           ("User", "different"), ("NeedDaemonReload", "yes"),
                           ("EnvironmentFiles", ""), ("ControlGroup", "/system.slice/runner.service"),
                           ("ControlGroup", "/system.slice")]:
            with self.subTest(key=key), self.assertRaises(RuntimeError):
                self.info(**{key: value})

    def test_reject_options(self):
        with self.assertRaises(RuntimeError):
            unit_info("--all.service", Path("/state/maintenance.env"))


if __name__ == "__main__":
    unittest.main()
