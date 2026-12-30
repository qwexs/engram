"""One system service, one operator invocation. No resident host process."""
import fcntl
import json
import os
from pathlib import Path
import pwd
import re
import subprocess as sp
import uuid


def check(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def unit_info(unit, envfile):
    check(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*\.service", unit), "invalid unit")
    props = ("Id,LoadState,ActiveState,MainPID,ControlGroup,KillMode,User,"
             "EnvironmentFiles,NeedDaemonReload,SubState,Job")
    raw = sp.check_output(["systemctl", "show", unit, "-p", props], text=True, timeout=8)
    info = dict(line.split("=", 1) for line in raw.splitlines() if "=" in line)
    check(info["LoadState"] == "loaded" and info["Id"] == unit
          and info["NeedDaemonReload"] == "no" and info["KillMode"] == "control-group"
          and info["User"] == pwd.getpwuid(os.getuid()).pw_name
          and not info.get("Job"), "unsafe or changing systemd unit")
    check(info["EnvironmentFiles"].endswith(str(envfile) + " (ignore_errors=yes)"),
          "missing final optional maintenance EnvironmentFile")
    group = info["ControlGroup"]
    if group:
        own = Path("/proc/self/cgroup").read_text().split("0::")[-1].strip()
        check(own != group and not own.startswith(group + "/"), "inside target cgroup")
    return info


def dispatch(api, args, unit):
    phase, rid, filename = args
    check(str(uuid.UUID(rid)) == rid, "invalid id")
    run = api.root / rid
    check(api.state.is_absolute() and api.config == api.state / "openclaw.json"
          and api.link.is_absolute() and api.link.is_symlink()
          and run.resolve() == run and str(run / "plan.json") == filename
          and (api.root / "active/run").read_text() == str(run)
          and all(p.stat().st_uid == os.getuid() and not p.stat().st_mode & 0o077
                  for p in (api.root, run)), "unsafe deployment")
    with (run / "systemd.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return transition(api, run, unit, phase, rid, filename)


def transition(api, run, unit, phase, rid, filename):
    envfile = api.root / "maintenance.env"
    marker = ("ENGRAM_UPGRADE_MAINTENANCE=" + rid + "\nOPENCLAW_SKIP_CRON=1\n").encode()
    snapshot = run / "systemd.json"
    candidate = str(api.builder.parent.parent)
    identity = [unit, str(api.link), api.url, candidate, rid, api.digest(Path(filename).read_bytes())]
    context = {} if phase == "check" else api.read(snapshot)
    check(not context or context["identity"] == identity, "deployment changed")
    check(not envfile.is_symlink() and (not envfile.exists() or envfile.read_bytes() == marker),
          "foreign maintenance environment")

    class Service(api.Gateway):
        @property
        def process(self):
            info = unit_info(unit, envfile)
            if info["ActiveState"] in ("inactive", "failed") and info["MainPID"] == "0":
                return None
            check(info["ActiveState"] == "active" and info["SubState"] == "running"
                  and int(info["MainPID"]) > 1, "unit not stable")
            self.pid = int(info["MainPID"])
            return self

        def poll(self):
            return 0 if self.process is None else None

        def control(self, action):
            sp.run(["sudo", "-n", "systemctl", action, unit], check=True, timeout=95)

        def stop(self):
            if self.process is not None:
                self.control("stop")
            check(self.process is None and not unit_info(unit, envfile)["ControlGroup"],
                  "unit not drained")

        def start(self, maintenance=None):
            check(self.process is None, "unit still running")
            if maintenance:
                api.publish(envfile, marker)
            else:
                check(envfile.read_bytes() == marker, "maintenance marker lost")
                envfile.unlink()
            self.control("start")

        def probe(self, expected, maintenance=None):
            check(self.process is not None and envfile.exists() == bool(maintenance),
                  "wrong boot mode")
            pid = self.pid
            result = super().probe(expected, maintenance)
            check(self.process is not None and self.pid == pid, "unit restarted during probe")
            return result

    host = api.Host()
    host.gateway = Service()
    if context:
        host.checked = tuple(identity[-2:] + [candidate])
        host.before = Path(context["before"])
        host.after = Path(candidate)
        host.config_hash = context["config"]
        host.jobs = context["jobs"]
        host.saved = (run / "systemd-old.js").read_bytes()
        host.target = (run / "systemd-new.js").read_bytes()
        att = api.read(Path(filename))["attestation"]
        check(api.digest(host.saved) == att["fromPluginDigest"] and
              api.digest(host.target) == att["toPluginDigest"], "snapshot changed")
        if context["owned"]:
            host.owner = host.checked
        host.step = context["step"]
        if context["verified"]:
            host.verified = (host.checked, host.step)
    result = host.request(phase, rid, filename, candidate)
    if phase == "check":
        api.publish(run / "systemd-old.js", host.saved)
        api.publish(run / "systemd-new.js", host.target)
    api.publish(snapshot, json.dumps(dict(identity=identity, before=str(host.before),
                config=host.config_hash, jobs=host.jobs, owned=bool(host.owner),
                step=getattr(host, "step", None), verified=phase == "verify")).encode())
    return result
