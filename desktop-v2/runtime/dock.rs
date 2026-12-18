//! Shared by the two window backends. Window messages carry only handles and
//! navigation commands. The host checks the controller and child process before docking.
use gpui_kit::{px, size, App, Bounds, KeyDownEvent, Window, WindowBounds, WindowOptions};
/// Both plugin APIs use the same top-level window policy. Each plugin still
/// owns its view and its controller. Probes must never take focus.
pub fn options(cx: &mut App, probe: bool) -> WindowOptions {
    gpui_kit::init(cx);
    cx.on_window_closed(|cx, _| {
        if cx.windows().is_empty() {
            cx.quit()
        }
    })
    .detach();
    let bounds = Bounds::centered(None, size(px(1210.), px(780.)), cx);
    WindowOptions {
        show: !probe && !managed(),
        focus: !probe && !managed(),
        window_bounds: Some(WindowBounds::Windowed(bounds)),
        window_min_size: (!managed()).then_some(size(px(1000.), px(635.))),
        app_id: Some("Doujiao.Desktop.V2".into()),
        ..Default::default()
    }
}

use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::{env, ptr::null, sync::OnceLock};
use windows_sys::Win32::{Foundation::HWND, UI::WindowsAndMessaging::*};

pub fn managed() -> bool {
    static MANAGED: OnceLock<bool> = OnceLock::new();
    *MANAGED.get_or_init(|| {
        env::var_os("DOUJIAO_DOCK").is_some()
            && env::var("DOUJIAO_WINDOW_PROBE").as_deref() != Ok("1")
    })
}
fn find(name: String) -> HWND {
    let utf16 = name.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
    unsafe { FindWindowW(utf16.as_ptr(), null()) }
}
fn post(w: &Window, what: u32) -> bool {
    if !managed() {
        return false;
    }
    let Some(RawWindowHandle::Win32(raw)) =
        HasWindowHandle::window_handle(w).ok().map(|h| h.as_raw())
    else {
        return false;
    };
    let Ok(profile) = env::var("DOUJIAO_PROFILE") else {
        return false;
    };
    let Ok(id) = env::var("DOUJIAO_DOCK") else {
        return false;
    };
    let main = find(format!("Doujiao2.Manager.{profile}"));
    let controller = find(format!("Doujiao2.Native.{profile}.{id}"));
    if main.is_null() || controller.is_null() {
        return false;
    }
    unsafe {
        PostMessageW(
            main,
            WM_APP + what,
            raw.hwnd.get() as usize,
            controller as isize,
        ) != 0
    }
}
pub fn register(w: &mut Window) {
    if managed() && !post(w, 81) {
        // A controller must not keep an invisible, unreachable editor alive.
        w.remove_window();
    }
}
pub fn activate(w: &mut Window) {
    if !post(w, 82) && !managed() {
        w.activate_window()
    }
}
pub fn shortcut(w: &Window, e: &KeyDownEvent) -> bool {
    let k = &e.keystroke;
    if !k.modifiers.control || k.modifiers.alt || !managed() {
        return false;
    }
    let code = match k.key.as_str() {
        "w" if !k.modifiers.shift => 83,
        "tab" if k.modifiers.shift => 84,
        "tab" => 85,
        "enter" if k.modifiers.shift => 86,
        "p" if k.modifiers.shift => 87,
        number
            if !k.modifiers.shift
                && number.len() == 1
                && matches!(number.as_bytes()[0], b'1'..=b'9') =>
        {
            87 + u32::from(number.as_bytes()[0] - b'0')
        }
        _ => return false,
    };
    post(w, code)
}
