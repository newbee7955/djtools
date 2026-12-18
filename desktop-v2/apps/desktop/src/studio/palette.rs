use super::{App, Theme, ThemeMode, Window, BORDER, GREEN, INK, MUTED, TINT};
use dj_studio::Appearance;
thread_local! {static MODE:std::cell::Cell<Appearance>=const{std::cell::Cell::new(Appearance::Light)};}
pub(super) fn apply(theme: Appearance, w: &mut Window, cx: &mut App) {
    MODE.set(theme);
    let light = theme == Appearance::Light;
    dj_markdown::set_dark(!light);
    Theme::change(
        if light {
            ThemeMode::Light
        } else {
            ThemeMode::Dark
        },
        Some(w),
        cx,
    )
}
pub(super) fn rgb(c: u32) -> gpui_kit::Rgba {
    let mode = MODE.get();
    let blue = mode == Appearance::Blue;
    gpui_kit::rgb(if mode == Appearance::Light {
        c
    } else {
        match c {
            0xffffff => {
                if blue {
                    0x0e1b33
                } else {
                    0x1c1f22
                }
            }
            0xf6f9f7 => {
                if blue {
                    0x0b1629
                } else {
                    0x15181b
                }
            }
            GREEN => {
                if blue {
                    0x3779cc
                } else {
                    0x26815e
                }
            }
            INK => 0xf2f6fa,
            MUTED => {
                if blue {
                    0xb4c7df
                } else {
                    0xb9c6c5
                }
            }
            BORDER | 0xa6d1ba => {
                if blue {
                    0x293e5d
                } else {
                    0x3a4446
                }
            }
            TINT | 0xd8f3e5 | 0xe3eee8 | 0xe4f0e9 | 0xf1f8f4 | 0xdbece4 => {
                if blue {
                    0x203f6a
                } else {
                    0x203d34
                }
            }
            0xeff4f2 | 0xddece6 | 0xf2f7f3 | 0xf4faf6 | 0xf5f8f6 => {
                if blue {
                    0x203550
                } else {
                    0x333a3c
                }
            }
            0x0b6444 => {
                if blue {
                    0x3467ae
                } else {
                    0x156445
                }
            }
            0xfff1e9 | 0xfcecea | 0xffeee9 => 0x482c2b,
            0xb6402a | 0xb45309 | 0x9e392c => 0xffaf93,
            0x147956 => {
                if blue {
                    0x91c5ff
                } else {
                    0x74dbb5
                }
            }
            _ => c,
        }
    })
}
pub(super) fn accent() -> gpui_kit::Rgba {
    if MODE.get() == Appearance::Light {
        gpui_kit::rgb(GREEN)
    } else {
        rgb(0x147956)
    }
}
