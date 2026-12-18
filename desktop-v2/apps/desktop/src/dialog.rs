use super::{Context, Desktop, Window};
use std::ptr::null_mut;
use windows_sys::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetActiveWindow;
use windows_sys::Win32::UI::{Controls::Dialogs::*, WindowsAndMessaging::*};
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}
// Never run a Win32 modal loop inside a GPUI update. A cursor blink or
// other queued redraw can otherwise re-enter the borrowed App and abort.
impl Desktop {
    fn modal<T: Send + Default + 'static>(
        &mut self,
        cx: &mut Context<Self>,
        show: impl FnOnce(isize) -> T + Send + 'static,
        finish: impl FnOnce(&mut Self, T, &mut Window, &mut Context<Self>) + 'static,
    ) {
        if self.busy {
            return;
        }
        let owner = unsafe { GetActiveWindow() } as isize;
        let handle = self.handle;
        let (tx, rx) = async_channel::bounded(1);
        self.busy = true;
        cx.notify();
        std::thread::spawn(move || {
            let initialized =
                unsafe { CoInitializeEx(null_mut(), COINIT_APARTMENTTHREADED as u32) } >= 0;
            let picked = show(owner);
            if initialized {
                unsafe { CoUninitialize() };
            }
            let _ = tx.send_blocking(picked);
        });
        cx.spawn(async move |this, cx| {
            let result = rx.recv().await.unwrap_or_default();
            let _ = handle.update(cx, |_, w, cx| {
                let _ = this.update(cx, |s, cx| {
                    s.busy = false;
                    finish(s, result, w, cx);
                    cx.notify();
                });
            });
        })
        .detach();
    }
    pub fn ask_user(
        &mut self,
        text: impl Into<String>,
        cx: &mut Context<Self>,
        f: impl FnOnce(&mut Self, bool, &mut Window, &mut Context<Self>) + 'static,
    ) {
        let text = text.into();
        self.modal(cx, move |hwnd| confirm(hwnd, &text), f)
    }
    pub fn confirm(
        &mut self,
        text: impl Into<String>,
        cx: &mut Context<Self>,
        f: impl FnOnce(&mut Self, &mut Window, &mut Context<Self>) + 'static,
    ) {
        self.ask_user(text, cx, move |s, yes, w, cx| {
            if yes {
                f(s, w, cx)
            }
        })
    }
    pub fn pick(
        &mut self,
        kind: Pick,
        cx: &mut Context<Self>,
        f: impl FnOnce(&mut Self, String, &mut Window, &mut Context<Self>) + 'static,
    ) {
        let initial = self.desk.download_dir().to_owned();
        self.modal(
            cx,
            move |owner| match kind {
                Pick::Directory => folder(owner),
                Pick::Open => file(owner, false, "", ""),
                Pick::Save(ext) => file(owner, true, &ext, &initial),
            },
            move |s, p, w, cx| {
                if let Some(p) = p {
                    f(s, p, w, cx)
                }
            },
        )
    }
}
pub enum Pick {
    Open,
    Directory,
    Save(String),
}
fn confirm(owner: isize, text: &str) -> bool {
    unsafe {
        MessageBoxW(
            owner as _,
            wide(text).as_ptr(),
            wide("豆角 2.0  ·  操作确认").as_ptr(),
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION,
        ) == IDYES
    }
}
fn file(owner: isize, save: bool, extension: &str, initial: &str) -> Option<String> {
    let mut buf = vec![0u16; 32768];
    let filter = if save {
        wide(&format!("*.{extension}\0*.{extension}\0"))
    } else {
        wide("所有文件\0*.*\0")
    };
    let ext = wide(extension);
    let title = wide(if save {
        "保存到新文件"
    } else {
        "选择本次处理的文件"
    });
    let dir = wide(initial);
    let mut dialog = OPENFILENAMEW {
        lpstrInitialDir: if initial.is_empty() {
            null_mut()
        } else {
            dir.as_ptr()
        },
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        lpstrTitle: title.as_ptr(),
        lpstrFile: buf.as_mut_ptr(),
        nMaxFile: buf.len() as u32,
        lpstrFilter: filter.as_ptr(),
        lpstrDefExt: if save { ext.as_ptr() } else { null_mut() },
        Flags: OFN_NOCHANGEDIR
            | OFN_EXPLORER
            | OFN_PATHMUSTEXIST
            | OFN_DONTADDTORECENT
            | if save { 0 } else { OFN_FILEMUSTEXIST },
        ..Default::default()
    };
    let picked = unsafe {
        dialog.hwndOwner = owner as _;
        if save {
            GetSaveFileNameW(&mut dialog)
        } else {
            GetOpenFileNameW(&mut dialog)
        }
    };
    if picked == 0 {
        return None;
    }
    String::from_utf16(&buf[..buf.iter().position(|&x| x == 0)?]).ok()
}
fn folder(owner: isize) -> Option<String> {
    use windows_sys::Win32::{System::Com::CoTaskMemFree, UI::Shell::*};
    let name = wide("选择本次窗口的工作目录");
    let mut path = vec![0u16; 32768];
    unsafe {
        let info = BROWSEINFOW {
            hwndOwner: owner as _,
            lpszTitle: name.as_ptr(),
            ulFlags: BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE | BIF_EDITBOX,
            ..Default::default()
        };
        let item = SHBrowseForFolderW(&info);
        if item.is_null() {
            return None;
        }
        let ok = SHGetPathFromIDListW(item, path.as_mut_ptr());
        CoTaskMemFree(item.cast());
        if ok == 0 {
            return None;
        }
    }
    String::from_utf16(&path[..path.iter().position(|&x| x == 0)?]).ok()
}
