"""Run Preview 8 packages on the current host, then upgrade each in a disposable profile."""

import hashlib
import json
import os
import secrets
import subprocess
import sys
import tempfile
from pathlib import Path


def snapshot(base):
    return {
        p.relative_to(base): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in base.rglob("*")
        if p.is_file()
    }


def test(previous, current):
    old = previous.parent / "plugins"
    bundled = current.parent / "plugins"
    assert len(list(old.glob("*-2.3.0.djn"))) == 5
    assert len(list(bundled.glob("*-2.4.0.djn"))) == 5
    baseline = [snapshot(p.parent) for p in (previous, current)]
    with tempfile.TemporaryDirectory(prefix="djcompat-") as name:
        local = Path(name)
        (local / "roaming").mkdir()
        profile = "compat-" + secrets.token_hex(5)
        base = local / "Doujiao2/profiles" / profile / "native-v1"
        env = dict(os.environ, APPDATA=str(local / "roaming"), LOCALAPPDATA=name)

        def call(*args):
            result = subprocess.run(
                [current, "--batch", "--profile", profile, *args],
                cwd=current.parent,
                env=env,
                timeout=110,
                capture_output=True,
            )
            assert result.returncode == 0, (args, result.stderr)

        def versions():
            return {
                key: entry["current"]["version"]
                for key, entry in json.loads((base / "apps.json").read_bytes()).items()
            }

        for package in sorted(old.glob("*-2.3.0.djn")):
            call("--install", package)
        original = versions()
        assert len(original) == 5 and set(original.values()) == {"2.3.0"}
        call("--verify")
        for name in sorted(original):
            call("--upgrade", bundled / (name + "-2.4.0.djn"))
            assert versions() == {**original, name: "2.4.0"}
            call("--check-ui", name)
            call("--rollback", name)
            assert versions() == original
            call("--check-ui", name)
            print(
                name, "2.3.0 -> 2.4.0 -> 2.3.0, other four unchanged PASS", flush=True
            )
        call("--verify")
        assert baseline == [snapshot(p.parent) for p in (previous, current)]
        assert set(p.name for p in base.parent.parent.iterdir()) == {profile}


if __name__ == "__main__":
    test(Path(sys.argv[1]).resolve(strict=True), Path(sys.argv[2]).resolve(strict=True))
