"""Check a Preview 9 release before exercising it on the isolated desktop."""

from hashlib import sha256
import json
from pathlib import Path
import re
import sys
from zipfile import ZipFile


def digest(data):
    return sha256(data).hexdigest()


def unpack_manifest(data, plugin, version, gpui):
    assert data[:8] == b"DJNATV01"
    offset = 76 + int.from_bytes(data[8:12], "little")
    manifest = json.loads(data[76:offset])
    app = manifest["app"]
    assert app["id"] == plugin and app["version"] == version
    assert app["runtime"]["api"] == 2 and app["runtime"]["min"] == "2.0.0"
    assets = {}
    for item in manifest["items"]:
        length = item["length"]
        name = item["file"]
        assert name not in assets
        assert name in ("app.exe", "view.dll") or re.fullmatch(
            r"[a-z0-9-]+-[0-9.]+\.djp(?:\.sig)?", name
        )
        assets[name] = digest(data[offset : offset + length])
        assert assets[name] == item["digest"]
        offset += length
    assert offset == len(data) and "app.exe" in assets
    if plugin in ("file-workspace", "dev-toys"):
        assert app["api"] == 2 and "view.dll" not in assets
    else:
        assert (
            app["api"] == 3 and "view.dll" in assets and app["runtime"]["abi"] == gpui
        )
    return assets


def validate(base, extract):
    name = "Doujiao2-Preview9"
    folder = base / "Preview9-Packages"
    path = base / (name + "-win-x64.zip")
    print(path.name, path.stat().st_size, digest(path.read_bytes()))
    source = Path(__file__).resolve().parents[2]
    with ZipFile(path) as arc:
        plugins = [
            "knowledge-base",
            "markdown-editor",
            "settings",
            "dev-toys",
            "file-workspace",
            "video-downloader",
            "samba-manager",
            "time-album",
        ]
        expected = {
            "version.txt",
            "README.md",
            "dependencies.txt",
            "dj-core.exe",
            "SHA256SUMS.txt",
        }
        expected.update("plugins/" + plugin + "-2.4.0.djn" for plugin in plugins)
        runtime = "runtime/2.1.0/"
        (std_name,) = [
            Path(f).name
            for f in arc.namelist()
            if re.fullmatch(name + "/" + runtime + r"std-[a-f0-9]{16}\.dll", f)
        ]
        expected.update(
            runtime + value
            for value in ("dj-ui.exe", "dj_gpui_v1.dll", std_name, "ui.sig")
        )
        assert sorted(arc.namelist()) == sorted(name + "/" + f for f in expected)

        def data(f):
            return arc.read(name + "/" + f)

        index = data("SHA256SUMS.txt").decode("ascii").splitlines()
        checksums = {f: h.lower() for h, f in (line.split("  ", 1) for line in index)}
        assert len(checksums) == len(index) and set(checksums) == expected - {
            "SHA256SUMS.txt"
        }
        for f, h in checksums.items():
            assert digest(data(f)) == h
        assert data("version.txt") == b"2.0.0-preview.9"
        assert data("README.md") == (source / "README.md").read_bytes()
        assert data("dj-core.exe") == (base / "dj-core-preview9.exe").read_bytes()
        gpui = checksums[runtime + "dj_gpui_v1.dll"]
        for plugin in plugins:
            fresh = (folder / f"{plugin}-2.4.0.djn").read_bytes()
            assert fresh == data(f"plugins/{plugin}-2.4.0.djn")
            update = (folder / f"{plugin}-2.4.1.djn").read_bytes()
            a = unpack_manifest(fresh, plugin, "2.4.0", gpui)
            b = unpack_manifest(update, plugin, "2.4.1", gpui)
            assert a.keys() == b.keys()
            for f, h in a.items():
                assert (h != b[f]) == (f in ("app.exe", "view.dll")), (plugin, f)
            print(plugin, len(fresh), len(update), digest(update))
        print("unpacked", sum(f.file_size for f in arc.infolist()), "bytes")
        extract.mkdir(parents=True, exist_ok=False)
        arc.extractall(extract)
        for f, h in checksums.items():
            assert digest((extract / name / f).read_bytes()) == h
        print("14 ZIP files, 13 hashes, five base packages and five real upgrades PASS")


if __name__ == "__main__":
    validate(Path(sys.argv[1]), Path(sys.argv[2]))
