use std::ptr::null_mut;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetActiveWindow;
use windows_sys::Win32::UI::{Controls::Dialogs::*, WindowsAndMessaging::*};
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}
pub fn confirm(text: &str) -> bool {
    unsafe {
        MessageBoxW(
            GetActiveWindow(),
            wide(text).as_ptr(),
            wide("豆角 2.0  ·  插件管理").as_ptr(),
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION,
        ) == IDYES
    }
}
pub fn choose(save: bool) -> Option<String> {
    let mut buf = vec![0u16; 32768];
    let filter = wide(if save {
        "PNG 图像\0*.png\0"
    } else {
        "所有文件\0*.*\0"
    });
    let ext = wide("png");
    let title = wide(if save {
        "保存到新文件"
    } else {
        "选择本次处理的文件"
    });
    let mut dialog = OPENFILENAMEW {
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
        dialog.hwndOwner = GetActiveWindow();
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
