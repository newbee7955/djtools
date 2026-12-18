"""Exercise the packaged workspace on its own Windows desktop."""

from pathlib import Path
import sys
import time
import json
import hashlib
from run import find, k, DWORD, B, P
import ctypes as c
from run import demo, wait, fn, H, u, w, waitproc, expect

parent = fn(u, "GetParent", H, H)
control = fn(u, "GetDlgItem", H, H, c.c_int)
showing = fn(u, "IsWindowVisible", w.BOOL, H)
send = fn(u, "SendMessageW", c.c_ssize_t, H, w.UINT, w.WPARAM, w.LPARAM)


def children(root):
    result = {}

    def collect(handle, data):
        s = c.create_unicode_buffer(300)
        u.GetWindowTextW(handle, s, 300)
        if "豆角 2.0" in s.value and "Preview" in s.value:
            result[s.value] = handle
        return True

    u.EnumChildWindows(root, c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)(collect), 0)
    return result


def title(h):
    s = c.create_unicode_buffer(512)
    u.GetWindowTextW(h, s, len(s))
    return s.value


def box(h):
    r = w.RECT()
    expect(u.GetClientRect(h, c.byref(r)))
    return r.right, r.bottom


def pid(h):
    n = DWORD()
    u.GetWindowThreadProcessId(h, c.byref(n))
    return n.value


def ping(h):
    answer = c.c_size_t()
    request = fn(
        u,
        "SendMessageTimeoutW",
        c.c_ssize_t,
        H,
        w.UINT,
        w.WPARAM,
        w.LPARAM,
        w.UINT,
        w.UINT,
        P,
    )
    expect(request(h, 0, 0, 0, 2, 6000, c.byref(answer)))


def point(h, x, y):
    dpi = u.GetDpiForWindow(h)
    x = round(x * dpi / 96)
    y = round(y * dpi / 96)
    pos = (y << 16) | x
    for key, flag in [(0x200, 0), (0x201, 1), (0x202, 0)]:
        expect(u.PostMessageW(h, key, flag, pos))
        time.sleep(0.05)


def type_in(h, s):
    for char in s:
        expect(u.PostMessageW(h, 0x102, ord(char), 1))
        time.sleep(0.04)


def shot(h, name):
    if len(sys.argv) < 4:
        return
    from PIL import Image

    g = c.WinDLL("gdi32")
    width, height = box(h)
    src = fn(u, "GetDC", H, H)(h)
    dst = fn(g, "CreateCompatibleDC", H, H)(src)
    bmp = fn(g, "CreateCompatibleBitmap", H, H, c.c_int, c.c_int)(src, width, height)
    select = fn(g, "SelectObject", H, H, H)
    old = select(dst, bmp)
    cap = fn(u, "PrintWindow", B, H, H, w.UINT)(h, dst, 3)
    select(dst, old)
    buf = c.create_string_buffer(4 * width * height)
    import struct

    info = struct.pack(
        "<IiiHHIIiiII", 40, width, -height, 1, 32, 0, len(buf), 0, 0, 0, 0
    )
    if cap and fn(g, "GetDIBits", c.c_int, H, H, w.UINT, w.UINT, P, P, w.UINT)(
        dst, bmp, 0, height, buf, info, 0
    ):
        Image.frombytes("RGB", (width, height), buf.raw, "raw", "BGRX").save(
            Path(sys.argv[3]) / (name + ".png")
        )
    fn(g, "DeleteObject", B, H)(bmp)
    fn(g, "DeleteDC", B, H)(dst)
    fn(u, "ReleaseDC", c.c_int, H, H)(h, src)


def visible_frames():
    frames = []

    def collect(handle, data):
        if showing(handle) and "豆角 2.0" in title(handle):
            frames.append(handle)
        return True

    u.EnumWindows(c.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)(collect), 0)
    return set(frames)


def cold_settings(start, job, root, profile, win, core, samples):
    main = win()
    wait(
        lambda: (
            showing(main) and "应用设置" in title(main) and len(children(main)) == 1
        ),
        "direct settings startup",
        40,
    )
    view = next(iter(children(main).values()))
    assert showing(view) and parent(view) == main
    ping(view)
    assert visible_frames() == {main}
    print("cold open settings into single visible main window PASS", flush=True)


def scenario(start, job, root, profile, win, core, samples):
    def check(*args, ok=True):
        p = start(*args)
        assert waitproc(p.hp, 60000) == 0, args
        result = DWORD()
        expect(fn(k, "GetExitCodeProcess", B, H, P)(p.hp, c.byref(result)))
        assert (result.value == 0) == ok, (args, result.value)

    def state():
        return json.loads((root / "native-v1/apps.json").read_bytes())

    main = win()
    bar = control(main, 100)
    pages = [
        "knowledge-base",
        "file-workspace",
        "markdown-editor",
        "dev-toys",
        "settings",
        "video-downloader",
        "samba-manager",
        "time-album",
    ]

    def docked(name):
        return next(
            (h for text, h in children(main).items() if names[name] in text), None
        )

    def active(name):
        h = docked(name)
        return h and parent(h) == main and showing(h) and names[name] in title(main)

    def ready(name):
        wait(lambda: active(name), "no active " + name, 40)
        h = docked(name)
        assert sum(bool(showing(x)) for x in children(main).values()) == 1
        ping(h)
        return h

    def click(id, base=None):
        ping(base or main)
        handle = control(base or main, id)
        assert handle and showing(handle) and u.IsWindowEnabled(handle), (
            id,
            title(base or main),
        )
        time.sleep(0.14)
        send(handle, 0xF5, 0, 0)

    def left(name):
        rows = sorted(state().values(), key=lambda item: item["current"]["order"])
        i = next(j for j, s in enumerate(rows) if s["current"]["id"] == name)
        assert send(bar, 0x186, i, 0) == i
        expect(u.PostMessageW(main, 0x111, 100 | (1 << 16), bar))
        return ready(name)

    def floating(view):
        frame = parent(view)
        if not frame or frame == main or not showing(view):
            return None
        if find("Doujiao2.Floating." + profile, title(frame)) == frame:
            return frame
        return None

    def pop(name, view):
        before = pid(view)
        click(12)
        wait(lambda: floating(view), "pop " + name, 15)
        ping(view)
        assert pid(view) == before and docked(name) is None
        return floating(view)

    def join(name, view, f):
        click(13, f)
        wait(lambda: parent(view) == main and not u.IsWindow(f), "return " + name)
        assert ready(name) == view

    names = {i: slot["current"]["title"] for i, slot in state().items()}
    assert send(bar, 0x18B, 0, 0) == len(names)
    a = "file-workspace"
    wait(lambda: showing(main), "normal launch did not show workspace")
    check("--center")
    assert visible_frames() == {main}
    time.sleep(0.25)
    shot(main, "home")
    check("--open", a)
    view = ready(a)
    print("first tab opened", box(view), flush=True)
    time.sleep(0.5)
    shot(main, "files")
    point(view, 385, 115)
    type_in(view, "047")
    time.sleep(0.25)
    shot(main, "typed")
    check("--open", a)
    assert ready(a) == view
    f = pop(a, view)
    print("popped", box(view), flush=True)
    time.sleep(0.35)
    shot(f, "pop")
    join(a, view, f)
    original = box(view)
    expect(u.SetWindowPos(main, 0, 0, 0, 1020, 590, 0x14))
    wait(lambda: box(view) != original, "resize")
    small = box(view)
    assert small[0] < box(main)[0] and small[1] < box(main)[1]
    expect(u.SetWindowPos(main, 0, 0, 0, 1370, 756, 0x14))
    wait(lambda: box(view) != small, "grow")
    assert left(a) == view
    time.sleep(0.5)
    shot(main, "returned")
    print("focus reuse / float / dock / resize / sidebar PASS", flush=True)
    if len(names) == 1:
        time.sleep(0.2)
        click(301)
        wait(lambda: not u.IsWindow(view), "close", 10)
        print("close PASS", flush=True)
        time.sleep(0.7)
        ping(main)
        return
    kb, files, markdown, tools, settings, downloader, samba, album = pages
    assert set(pages) == set(names)
    handles = {files: view}
    # The first text document in the test folder opens the real editor.
    if u.GetDpiForWindow(view) == 96:
        point(view, 342, 174)
        handles[markdown] = ready(markdown)
        print("File to editor via document link PASS", flush=True)
    else:
        handles[markdown] = left(markdown)
    time.sleep(0.7)
    shot(main, "markdown")
    doc = root / "documents" / "文档 000.md"
    before = doc.read_bytes()
    if u.GetDpiForWindow(view) == 96:
        point(handles[markdown], 105, 182)
        type_in(handles[markdown], "keep7")
        time.sleep(0.3)
        shot(main, "dirty")
    for name in [kb, tools, settings, downloader, samba, album]:
        h = left(name)
        handles[name] = h
        time.sleep(0.6)
        shot(main, name)
        print("docked", name, pid(h), box(h), flush=True)
    assert len(children(main)) == 8
    check("--open", settings)
    time.sleep(0.6)
    assert ready(settings) == handles[settings]
    assert visible_frames() == {main}
    for name in [settings, tools, kb, downloader, samba, album, markdown]:
        h = left(name)
        f = pop(name, h)
        time.sleep(0.22)
        if name == settings:
            shot(f, "settings-pop")
        assert h == handles[name]
        join(name, h, f)
        print("pop/return", name, flush=True)
    if u.GetDpiForWindow(view) == 96:
        assert doc.read_bytes() == before
        time.sleep(0.4)
        shot(main, "after-join")
        point(handles[markdown], box(handles[markdown])[0] - 46, 33)

        def saved():
            # A save temporarily locks the target while checking its identity.
            # Observe the completed write without sending another Save command.
            try:
                data = doc.read_bytes()
            except PermissionError:
                return False
            return data.count(b"keep7") == 1 and data.replace(b"keep7", b"") == before

        wait(saved, "saved document did not preserve original content and edit", 10)
        print("edits survived docking, disk changed only on Save PASS", flush=True)
    click(300)
    assert ready(files) == view
    time.sleep(0.35)
    shot(main, "restored")

    def navigate(name, code):
        owner = find("Doujiao2.Native." + profile + "." + name, None)
        assert owner
        expect(u.PostMessageW(main, 0x8000 + code, handles[name], owner))

    navigate(files, 85)
    assert ready(markdown) == handles[markdown]
    navigate(markdown, 84)
    assert ready(files) == view
    print("next and previous via dock protocol PASS", flush=True)
    navigate(files, 89)
    assert ready(markdown) == handles[markdown]
    navigate(markdown, 87)
    wait(lambda: "插件中心" in title(main), "dock to manager")
    assert left(settings) == handles[settings]
    navigate(settings, 88)
    assert ready(files) == view
    print("numbered tabs and plugin center via registered controller PASS", flush=True)
    first = pop(files, view)
    second = pop(settings, left(settings))
    assert first != second
    assert left(tools) == handles[tools]
    check("--open", files)
    time.sleep(0.35)
    assert parent(view) == first and parent(handles[settings]) == second
    assert visible_frames() == {main, first, second}
    assert len(children(main)) == 6
    assert len(children(first)) == len(children(second)) == 1
    join(files, view, first)
    ping(handles[settings])
    join(settings, handles[settings], second)
    print("two floating frames / reuse / independent return PASS", flush=True)
    assert left(files) == view
    click(301)
    wait(lambda: not u.IsWindow(view), "close files tab")
    handles[files] = left(files)
    assert len(children(main)) == 8
    print("tab close / reopen PASS", flush=True)
    click(11)
    wait(
        lambda: (
            "插件中心" in title(main) and not any(showing(h) for h in handles.values())
        ),
        "management page",
    )
    time.sleep(0.35)
    shot(main, "manage")
    assert left(settings) == handles[settings]
    expect(u.PostMessageW(main, 0x10, 0, 0))
    wait(lambda: not showing(main), "minimize to tray")
    check("--open", kb)
    assert ready(kb) == handles[kb]
    print("Five tabs / management / tray restore PASS", flush=True)

    def digest(p):
        return hashlib.sha256(p.read_bytes()).hexdigest()

    engine = core.parent / "runtime" / "2.1.0" / "dj-ui.exe"
    runtime_files = [
        core,
        engine,
        *sorted(engine.parent.glob("*.dll")),
        engine.parent / "ui.sig",
    ]
    hashes = [digest(path) for path in runtime_files]
    assert len(runtime_files) == 5

    def verify_images(name, view):
        # Inspect only processes for views created by this isolated fixture.
        from run import close

        proc = expect(fn(k, "OpenProcess", H, DWORD, B, DWORD)(0x410, False, pid(view)))
        try:
            modules = (H * 512)()
            needed = DWORD()
            expect(
                fn(k, "K32EnumProcessModules", B, H, P, DWORD, P)(
                    proc, modules, c.sizeof(modules), c.byref(needed)
                )
            )
            images = {}
            for handle in list(modules)[: needed.value // c.sizeof(H)]:
                path = c.create_unicode_buffer(32768)
                expect(
                    fn(k, "K32GetModuleFileNameExW", DWORD, H, H, w.LPWSTR, DWORD)(
                        proc, handle, path, len(path)
                    )
                )
                real = Path(path.value).resolve()
                images[real.name.lower()] = real
            for file in runtime_files[1:-1]:
                assert images.get(file.name.lower()) == file.resolve(), (name, file)
            app = state()[name]["current"]
            if app["api"] == 3:
                assert (
                    images.get("view.dll")
                    == (
                        root / "native-v1" / "apps" / name / app["version"] / "view.dll"
                    ).resolve()
                )
            else:
                assert app["api"] == 2 and "view.dll" not in images
        finally:
            close(proc)

    for name, handle in handles.items():
        verify_images(name, handle)
    print(
        "all eight load the same renderer, GPUI and std paths; six load their own signed view PASS",
        flush=True,
    )
    for target, peer in [
        (tools, files),
        (files, tools),
        (markdown, files),
        (kb, settings),
        (settings, kb),
        (downloader, files),
        (samba, kb),
        (album, files),
    ]:
        other = left(peer)
        keep = pid(other)
        old = handles[target]
        independent = target in (tools, settings)
        if independent:
            old = left(target)
            detached = pop(target, old)
            assert left(peer) == other
        check("--upgrade", str(samples / (target + "-2.4.1.djn")))
        assert state()[target]["current"]["version"] == "2.4.1"
        wait(lambda: not u.IsWindow(old), "old tab was not removed")
        if independent:
            wait(lambda: not u.IsWindow(detached), "floating frame still exists")
        time.sleep(0.4)
        assert pid(other) == keep and docked(peer) == other
        ping(other)
        updated = left(target)
        assert "2.4.1" in title(updated), title(updated)
        verify_images(target, updated)
        check("--rollback", target)
        assert state()[target]["current"]["version"] == "2.4.0"
        wait(lambda: not u.IsWindow(updated), "rolled back window not closed")
        time.sleep(0.45)
        handles[target] = left(target)
        assert "2.4.1" not in title(handles[target])
        assert pid(other) == keep
        ping(other)
        assert [digest(p) for p in runtime_files] == hashes
        verify_images(target, handles[target])
        assert all(docked(k) == v for k, v in handles.items())
        print("upgrade + rollback + other four survive", target, flush=True)
    check("--uninstall", tools)
    wait(lambda: not u.IsWindow(handles[tools]), "uninstall")
    assert tools not in state()
    check("--verify")
    check("--install", str(core.parent / "plugins" / "dev-toys-2.4.0.djn"))
    time.sleep(0.45)
    handles[tools] = left(tools)
    assert len(children(main)) == 8
    print("standalone uninstall / reinstall PASS", flush=True)
    tab = handles[settings]
    assert left(settings) == tab
    f = pop(settings, tab)
    expect(u.PostMessageW(f, 0x10, 0, 0))
    wait(lambda: not u.IsWindow(tab) and not u.IsWindow(f), "close floating settings")
    assert left(settings) != tab
    time.sleep(0.35)
    assert len(children(main)) == 8
    print("settings close / reopen PASS", flush=True)


if __name__ == "__main__":
    core = Path(sys.argv[1]).resolve()
    samples = Path(sys.argv[2]).resolve()
    if len(sys.argv) > 3:
        Path(sys.argv[3]).mkdir(parents=True, exist_ok=True)
    demo(core, [], samples, cold_settings, ("--open", "settings"))
    demo(core, [], samples, scenario, ())
