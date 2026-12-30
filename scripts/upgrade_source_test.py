"""Real Git work trees and source switching; no running Gateway required."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch
import uuid


class SourceTest(unittest.TestCase):
    def test_source_switch_and_rollback(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            with patch.dict(os.environ, OPENCLAW_STATE_DIR=str(root), ENGRAM_LIVE_LINK=str(root/"live"),
                            OPENCLAW_CONFIG_PATH=str(root/"openclaw.json"), OPENCLAW_GATEWAY_PORT="12345"):
                spec = importlib.util.spec_from_file_location("host", Path(__file__).with_name("openclaw-upgrade-host.py"))
                api = importlib.util.module_from_spec(spec)
                mask = os.umask(0o077)
                try:
                    spec.loader.exec_module(api)
                finally:
                    os.umask(mask)
            def release(name):
                path = root / name
                path.mkdir()
                def git(*args):
                    return subprocess.check_output(["git", "-C", str(path), *args], text=True).strip()
                git("init", "-q")
                (path/"worker").write_text(name)
                git("add", "worker")
                git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", name)
                return path, git("rev-parse", "HEAD")
            old, before = release("old")
            new, after = release("new")
            api.link.symlink_to(old)
            api.config.write_text("{}")
            api.entry.parent.mkdir(parents=True)
            data = b"same bundle"
            api.entry.write_bytes(data)
            inode = api.entry.stat().st_ino
            rid = str(uuid.uuid4())
            run = api.root / rid
            run.mkdir(parents=True)
            (api.root/"active").mkdir()
            (api.root/"active/run").write_text(str(run))
            plan = run/"plan.json"
            plan.write_text(json.dumps(dict(planId="plan", installedPluginPath=str(api.entry),
                attestation=dict(fromPluginDigest=api.digest(data), toPluginDigest=api.digest(data),
                                 sourceOnly=dict(**{"from": before}, to=after)))))
            api.schedules = lambda: {}
            api.build = lambda _: data
            host = api.Host()
            host.gateway = Mock(process=None)
            host.gateway.probe.return_value = api.digest(data)
            def step(phase, status=None):
                (run/"status.json").write_text(json.dumps(dict(id=rid, phase=status or phase)))
                return host.request(phase, rid, str(plan), str(new))
            self.assertEqual(step("check","preflight")["candidateRevision"], after)
            step("pause")
            step("stage")
            self.assertEqual(api.link.resolve(), new)
            step("activate")
            self.assertEqual(step("verify","activate")["sourceRevision"], after)
            (new/"worker").write_text("drift")
            with self.assertRaises(RuntimeError):
                step("verify","activate")
            step("fence","rollback")
            step("rollback")
            self.assertEqual(step("verify","rollback")["sourceRevision"], before)
            step("resume","resume-old")
            self.assertEqual(api.link.resolve(), old)
            self.assertEqual(api.entry.stat().st_ino, inode)
