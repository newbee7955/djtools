"""Exercise the shell's argument and the global AI preferences on a disposable desktop."""

import sqlite3
import sys
from contextlib import closing
import time
from pathlib import Path
from run import demo, expect, wait, waitproc, u
from paired import capture, until_pixel, ACTIVE, BUTTON
from tabs import box, children, showing, point, shot, title


def test_routes(start, job, root, profile, win, core, samples):
    main = win()

    def target(label):
        return next(
            (
                v
                for name, v in children(main).items()
                if label in name and showing(v) and label in title(main)
            ),
            None,
        )

    def open_plugin(name, label, *args):
        p = start("--open", name, *args)
        assert waitproc(p.hp, 40000) == 0
        wait(lambda: target(label), "no active " + label, 45)
        view = target(label)
        assert u.GetDpiForWindow(view) == 96
        time.sleep(1.5)
        return view

    source = root.parents[2] / "测试收录材料.md"
    source.write_text("# 临时验收文档\n蓝色标签用于本地验收。", encoding="utf8")
    library = open_plugin("knowledge-base", "知识库", "--kb-ingest=" + str(source))
    with capture(library) as pixel:
        until_pixel(pixel, 245, 18, ACTIVE)
        until_pixel(pixel, box(library)[0] - 130, 268, BUTTON)
    shot(library, "capture")
    (database,) = root.rglob("knowledge.sqlite3")

    def entries():
        with closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as db:
            return db.execute(
                """SELECT l.path, e.review, e.published, r.body FROM capture_log l
                JOIN entries e ON e.id=l.entry AND e.head=l.version
                JOIN revisions r ON e.id=r.id AND e.head=r.version
                WHERE l.done=1"""
            ).fetchall()

    assert entries() == [], "capture preview committed without approval"
    point(library, box(library)[0] - 90, 274)
    wait(entries, "capture not committed")
    ((path, review, published, body),) = entries()
    assert Path(path).name == source.name and review == 1 and published is None
    assert "蓝色标签用于本地验收" in body
    print(
        "preview before capture / source and pending content checked PASS", flush=True
    )
    time.sleep(1.5)
    shot(library, "captured")
    config = open_plugin("settings", "应用设置")
    point(config, 64, 153)
    expect(u.PostMessageW(config, 0x200, 0, (420 << 16) | 660))
    time.sleep(1.2)
    with capture(config) as pixel:
        until_pixel(pixel, 22, 146, ACTIVE)
    shot(config, "models")
    assert open_plugin("knowledge-base", "知识库", "--ask") == library
    with capture(library) as pixel:
        until_pixel(pixel, 102, 18, ACTIVE)
    shot(library, "ask")
    assert source.read_text(encoding="utf8").endswith("本地验收。")
    print("shell / global settings / ask activate same library view PASS", flush=True)


if __name__ == "__main__":
    Path(sys.argv[3]).mkdir(parents=True, exist_ok=True)
    demo(Path(sys.argv[1]).resolve(), [], None, test_routes)
