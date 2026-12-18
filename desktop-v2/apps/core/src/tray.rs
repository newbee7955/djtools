//! Hidden native window owns the tray icon and receives activation from a second launch.
use super::Event;
use anyhow::{ensure, Result};
use std::{
    mem::size_of,
    ptr::{null, null_mut},
    sync::{mpsc::Sender, OnceLock},
};
use windows_sys::Win32::{
    Foundation::*,
    System::{LibraryLoader::GetModuleHandleW, Threading::CreateMutexW},
    UI::{Shell::*, WindowsAndMessaging::*},
};
const TRAY: u32 = WM_APP + 1;
const OPEN: u32 = WM_APP + 2;
const ACCEPT_EXIT: u32 = WM_APP + 3;
pub fn finish(hwnd: isize) {
    unsafe {
        PostMessageW(hwnd as HWND, ACCEPT_EXIT, 0, 0);
    }
}
static CHANNEL: OnceLock<Sender<Event>> = OnceLock::new();
static RECREATE: OnceLock<u32> = OnceLock::new();
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}
pub fn alert(s: &str) {
    unsafe {
        MessageBoxW(
            null_mut(),
            wide(s).as_ptr(),
            wide("豆角 2.0").as_ptr(),
            MB_OK | MB_ICONWARNING,
        );
    }
}
fn event(e: Event) {
    if let Some(tx) = CHANNEL.get() {
        let _ = tx.send(e);
    }
}
unsafe fn icon(hwnd: HWND, op: u32) -> bool {
    let mut data = NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: hwnd,
        uID: 1,
        uFlags: NIF_TIP | NIF_ICON | NIF_MESSAGE,
        uCallbackMessage: TRAY,
        hIcon: LoadIconW(GetModuleHandleW(null()), std::ptr::without_provenance(1)),
        ..Default::default()
    };
    let label = wide("豆角 2.0  ·  点击打开，右键退出");
    data.szTip[..label.len()].copy_from_slice(&label);
    Shell_NotifyIconW(op, &data) != 0
}
unsafe extern "system" fn window(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    match msg {
        TRAY if l as u32 == WM_RBUTTONUP => {
            let menu = CreatePopupMenu();
            AppendMenuW(menu, MF_STRING, 1, wide("打开豆角 2.0").as_ptr());
            AppendMenuW(menu, MF_STRING, 2, wide("退出豆角 2.0").as_ptr());
            let mut p = POINT::default();
            GetCursorPos(&mut p);
            SetForegroundWindow(hwnd);
            let cmd = TrackPopupMenu(
                menu,
                TPM_RETURNCMD | TPM_RIGHTBUTTON,
                p.x,
                p.y,
                0,
                hwnd,
                null(),
            );
            DestroyMenu(menu);
            match cmd {
                1 => event(Event::Open),
                2 => {
                    event(Event::RequestQuit(hwnd as isize));
                }
                _ => {}
            }
        }
        TRAY if l as u32 == WM_LBUTTONUP => event(Event::Open),
        OPEN => event(Event::Open),
        WM_CLOSE => event(Event::RequestQuit(hwnd as isize)),
        ACCEPT_EXIT => {
            DestroyWindow(hwnd);
        }
        WM_DESTROY => {
            icon(hwnd, NIM_DELETE);
            event(Event::Exit);
            PostQuitMessage(0);
        }
        m if Some(&m) == RECREATE.get() => {
            icon(hwnd, NIM_ADD);
        }
        _ => return DefWindowProcW(hwnd, msg, w, l),
    }
    0
}
pub fn run(profile: &str, hidden: bool, sender: Sender<Event>) -> Result<()> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    let class = wide(&format!("Doujiao2.Tray.{profile}"));
    unsafe {
        let mutex = CreateMutexW(
            null(),
            0,
            wide(&format!("Local\\Doujiao2.Core.{profile}")).as_ptr(),
        );
        let exists = GetLastError() == ERROR_ALREADY_EXISTS;
        ensure!(!mutex.is_null(), "无法创建单实例锁");
        let _guard = OwnedHandle::from_raw_handle(mutex);
        if exists {
            for _ in 0..40 {
                let hwnd = FindWindowW(class.as_ptr(), null());
                if !hwnd.is_null() {
                    if !hidden {
                        PostMessageW(hwnd, OPEN, 0, 0);
                    }
                    return Ok(());
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            anyhow::bail!("已有实例正在启动");
        }
        let _ = CHANNEL.set(sender);
        let _ = RECREATE.set(RegisterWindowMessageW(wide("TaskbarCreated").as_ptr()));
        let wc = WNDCLASSW {
            lpfnWndProc: Some(window),
            hInstance: GetModuleHandleW(null()),
            lpszClassName: class.as_ptr(),
            ..Default::default()
        };
        ensure!(RegisterClassW(&wc) != 0, "无法注册托盘窗口");
        let hwnd = CreateWindowExW(
            0,
            class.as_ptr(),
            class.as_ptr(),
            0,
            0,
            0,
            0,
            0,
            null_mut(),
            null_mut(),
            wc.hInstance,
            null(),
        );
        ensure!(!hwnd.is_null(), "无法启动托盘");
        ensure!(icon(hwnd, NIM_ADD), "系统托盘不可用");
        if !hidden {
            event(Event::Open);
        }
        let mut m = MSG::default();
        while GetMessageW(&mut m, null_mut(), 0, 0) > 0 {
            TranslateMessage(&m);
            DispatchMessageW(&m);
        }
    }
    Ok(())
}
