#!/usr/bin/env python3
"""Exclusive foreground OpenClaw supervisor and engram upgrade driver (Linux)."""
import hashlib
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import subprocess as sp
import sys
import time
import uuid

os.umask(0o077)
state = Path(os.environ["OPENCLAW_STATE_DIR"])
root = state / "engram-upgrades"
address = str(root / "host.sock")
entry = state / "extensions/engram-memory-observation/index.js"
link = Path(os.environ["ENGRAM_LIVE_LINK"])
config = Path(os.environ["OPENCLAW_CONFIG_PATH"])
url = "ws://127.0.0.1:" + str(int(os.environ["OPENCLAW_GATEWAY_PORT"]))


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def read(path):
    return json.loads(path.read_bytes())


def publish(path, data):
    tmp = path.with_name("." + secrets.token_hex(16))
    if isinstance(data, Path):
        tmp.symlink_to(data)
    else:
        with tmp.open("xb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
    tmp.replace(path)
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def verified_revision(repo, expected):
    def git(*args):
        return sp.check_output(["git", "--no-optional-locks", "-C", str(repo), *args],
                               text=True, timeout=15).strip()
    require(git("rev-parse", "--show-toplevel") == str(repo)
            and git("rev-parse", "HEAD") == expected
            and not git("status", "--porcelain", "--untracked-files=all"),
            "source revision changed")
    return expected


def build(repo):
    return sp.check_output(["bun", str(builder)], cwd=repo, timeout=15)


def rpc(method, **params):
    return json.loads(sp.check_output([
        "openclaw", "gateway", "call", method, "--expect-url", url,
        "--params", json.dumps(params), "--timeout", "8000", "--json"
    ], timeout=22, stderr=sp.DEVNULL))


class Gateway:
    process = None

    def start(self, maintenance=None):
        require(self.process is None, "already running")
        env = os.environ.copy()
        if maintenance:
            env.update(ENGRAM_UPGRADE_MAINTENANCE=maintenance, OPENCLAW_SKIP_CRON="1")
        with (root / "gateway.log").open("ab") as log:
            self.process = sp.Popen(["openclaw", "gateway", "run", "--bind", "loopback"],
                                    start_new_session=True, env=env, stdin=sp.DEVNULL,
                                    stdout=log, stderr=sp.STDOUT)

    def stop(self):
        p = self.process
        if p is None:
            return
        if p.poll() is None:
            p.terminate()
            p.wait(timeout=90)
        try:
            os.killpg(p.pid, 0)
        except ProcessLookupError:
            self.process = None
            return
        raise RuntimeError("surviving gateway process group")

    def probe(self, expected, maintenance=None):
        nonce = secrets.token_hex(16)
        deadline = time.monotonic() + 85
        while True:
            require(self.process.poll() is None, "gateway exited")
            try:
                reply = rpc("engram.observation.runtime", nonce=nonce)
            except (sp.SubprocessError, ValueError):
                if time.monotonic() >= deadline:
                    raise RuntimeError("gateway unavailable")
                time.sleep(2)
                continue
            require(reply["schema"] == "engram.observation.runtime.v1"
                    and reply["nonce"] == nonce and reply["maintenance"] == maintenance
                    and os.getpgid(reply["pid"]) == self.process.pid
                    and reply["loadedDigest"] == expected, "wrong gateway runtime")
            if not maintenance and reply["serviceStarted"] is False and time.monotonic() < deadline:
                time.sleep(2)
                continue
            require(reply["serviceStarted"] is (maintenance is None), "service state mismatch")
            return reply["loadedDigest"]


def schedules():
    page = rpc("cron.list", includeDisabled=True, limit=100)
    jobs = page["jobs"]
    require(not page["hasMore"] and len(jobs) == page["total"], "incomplete cron inventory")
    require(not any(j.get("state", {}).get("runningAtMs") for j in jobs), "active job")
    return {j["id"]: [j["enabled"], j["schedule"], j["configRevision"]] for j in jobs}


class Host:
    def __init__(self):
        self.gateway = Gateway()
        self.owner = None

    def request(self, phase, run_id, filename, candidate):
        require(str(uuid.UUID(run_id)) == run_id, "invalid id")
        run = root / run_id
        path = run / "plan.json"
        require(str(path) == filename and path.resolve() == path
                and (root / "active/run").read_text() == str(run), "inactive run")
        status = read(run / "status.json")
        allowed = {"check": ["preflight"], "fence": ["rollback"],
                   "verify": ["activate", "rollback"], "resume": ["resume", "resume-old"]}
        require(status["id"] == run_id and status["phase"] in allowed.get(phase, [phase]),
                "phase mismatch")
        plan = read(path)
        require(plan["installedPluginPath"] == str(entry) and entry.resolve() == entry,
                "wrong installation")
        old, new = (plan["attestation"][key] for key in ("fromPluginDigest", "toPluginDigest"))
        source = plan["attestation"].get("sourceOnly")
        require((old == new) == bool(source), "source mode mismatch")
        key = (run_id, digest(path.read_bytes()), candidate)
        response = dict(ok=True, phase=phase, id=run_id, planId=plan["planId"])
        if phase == "check":
            require(self.owner is None and link.is_symlink(), "not an idle link deployment")
            self.before, self.after = link.resolve(strict=True), Path(candidate)
            require(self.after.resolve(strict=True) == self.after and self.before != self.after
                    and self.after not in self.before.parents and self.before not in self.after.parents,
                    "not isolated")
            if source:
                response.update(sourceRevision=verified_revision(self.before, source["from"]),
                                candidateRevision=verified_revision(self.after, source["to"]))
            self.saved = entry.read_bytes()
            self.target = build(self.after)
            require(digest(self.saved) == old and build(self.before) == self.saved
                    and digest(self.target) == new, "release mismatch")
            self.config_hash = digest(config.read_bytes())
            self.gateway.probe(old)
            self.jobs = schedules()
            self.checked = key
            return dict(response, loadedDigest=old, sourceDigest=old, isolatedCandidate=True,
                        deferredActivation=True, rollbackReady=True)
        require(self.checked == key and digest(config.read_bytes()) == self.config_hash,
                "configuration or plan changed")
        if phase == "pause":
            require(not self.owner and self.jobs == schedules(), "cron changed")
            self.gateway.probe(old)
            require(link.resolve() == self.before and entry.read_bytes() == self.saved,
                    "source changed")
            self.owner = key
            publish(run / "previous.js", self.saved)
            publish(run / "host.json", json.dumps(dict(previous=str(self.before),
                    candidate=candidate, configDigest=self.config_hash, jobs=self.jobs)).encode())
            self.gateway.stop()
            self.step = "pause"
        require(self.owner == key, "wrong owner")
        if phase == "fence":
            self.gateway.stop()
            self.step = "fence"
        elif phase in ("stage", "rollback"):
            forward = phase == "stage"
            require(self.step == ("pause" if forward else "fence")
                    and self.gateway.process is None, "not stopped")
            dest, data = (self.after, self.target) if forward else (self.before, self.saved)
            require(link.is_symlink() and link.resolve() in (self.before, self.after)
                    and entry.read_bytes() in (self.saved, self.target)
                    and build(dest) == data, "release conflict")
            if source:
                verified_revision(dest, source["to" if forward else "from"])
            else:
                publish(entry, data)
            publish(link, dest)
            self.step = phase
        elif phase == "activate":
            require(self.step == "stage", "not staged")
            self.step = phase
        elif phase not in ("pause", "verify", "resume"):
            raise RuntimeError("unknown phase")
        if phase in ("activate", "rollback"):
            self.gateway.start(run_id)
        if phase in ("activate", "rollback", "verify", "resume"):
            require(self.step in ("activate", "rollback"), "not activated")
            expected = new if self.step == "activate" else old
            forward = self.step == "activate"
            if source:
                response["sourceRevision"] = verified_revision(link.resolve(), source["to" if forward else "from"])
            require(link.resolve() == (self.after if forward else self.before)
                    and digest(build(link.resolve())) == digest(entry.read_bytes()) == expected,
                    "source verification failed")
            loaded = self.gateway.probe(expected, run_id)
            if phase == "resume":
                require(self.verified == (key, self.step), "unverified")
                self.gateway.stop()
                self.gateway.start()
                try:
                    self.gateway.probe(expected)
                    require(self.jobs == schedules(), "cron changed at resume")
                except Exception:
                    self.gateway.stop()
                    raise
                self.owner = None
                return dict(response, restored=True, loadedDigest=loaded, jobs=len(self.jobs))
            if phase == "verify":
                self.verified = (key, self.step)
            response.update(healthy=True, loadedDigest=loaded, sourceDigest=expected)
        else:
            require(self.gateway.process is None, "not stopped")
            response.update(lastLoadedDigest=old, stopped=True)
        return dict(response, quiescent=True, capturePaused=True, activeWorkers=0)


def supervise():
    require(state.is_absolute() and state.resolve() == state and config == state / "openclaw.json"
            and link.is_absolute() and link.is_symlink(), "invalid deployment")
    require(not os.getenv("OPENCLAW_SKIP_CRON") and not os.getenv("ENGRAM_UPGRADE_MAINTENANCE"),
            "unexpected maintenance environment")
    root.mkdir(mode=0o700, exist_ok=True)
    require(root.resolve() == root and root.stat().st_uid == os.getuid()
            and not root.stat().st_mode & 0o077 and not (root / "active").exists(), "unsafe root")
    host = Host()
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(address)
        server.listen(1)
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        try:
            host.gateway.start()
            while True:
                conn, _ = server.accept()
                with conn:
                    conn.settimeout(5)
                    try:
                        args = json.loads(conn.makefile("rb").readline(16384))
                        reply = host.request(*args)
                    except Exception as exc:
                        print("host failure:", type(exc).__name__,
                              str(exc) if isinstance(exc, RuntimeError) else "", flush=True)
                        reply = {"ok": False}
                    try:
                        conn.sendall(json.dumps(reply).encode())
                    except OSError:
                        pass
        finally:
            host.gateway.stop()
            Path(address).unlink()


builder = Path(__file__).resolve().with_name("upgrade-bundle.ts")
if __name__ == "__main__":
    if os.getenv("ENGRAM_SYSTEMD_UNIT"):
        sys.dont_write_bytecode = True
        from upgrade_systemd import dispatch
        print(json.dumps(dispatch(sys.modules[__name__], sys.argv[1:], os.environ["ENGRAM_SYSTEMD_UNIT"])))
    elif sys.argv[1:] == ["supervise", "--exclusive-drained-profile"]:
        supervise()
    else:
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(175)
            client.connect(address)
            client.sendall(json.dumps([*sys.argv[1:], str(builder.parent.parent)]).encode() + b"\n")
            print(client.makefile().read())
