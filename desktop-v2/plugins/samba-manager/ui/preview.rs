use super::*;

fn parse_seek_input(raw: &str) -> Option<f64> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if let Some((a, b)) = s.split_once(':') {
        let m: f64 = a.trim().parse().ok()?;
        let sec: f64 = b.trim().parse().ok()?;
        if m >= 0.0 && sec >= 0.0 {
            return Some(m * 60.0 + sec);
        }
        return None;
    }
    s.parse::<f64>().ok().filter(|v| *v >= 0.0)
}

impl Desktop {
    pub(super) fn smb_seek_from_input(&mut self, cx: &mut Ctx) {
        let Some(vi) = self.desk.smb.video_info.clone() else {
            return;
        };
        let raw = self.desk.smb_panel.seek_input.read(cx).value().to_string();
        let Some(pos) = parse_seek_input(&raw) else {
            self.alert("请输入有效的跳转时间（例如 01:30 或 90）", cx);
            return;
        };
        let clamped = if vi.duration_secs > 0.0 {
            pos.min(vi.duration_secs)
        } else {
            pos
        };
        self.smb_seek_to(clamped, cx);
    }

    fn smb_seek_to(&mut self, pos: f64, cx: &mut Ctx) {
        let Some(vi) = self.desk.smb.video_info.clone() else {
            return;
        };
        if !vi.can_play {
            self.alert(
                "未检测到 FFmpeg，无法在窗口内解码跳转；请复制串流地址用外部播放器打开",
                cx,
            );
            return;
        }
        let target = pos.max(0.0);
        self.desk.smb_panel.video_pos = target;
        self.desk.smb_panel.video_playing = true;
        self.smb_dispatch(
            SmbOp::VideoPlay {
                profile_id: vi.profile_id,
                path: vi.path,
                position_secs: target,
                session_id: vi.session_id,
            },
            cx,
        );
    }

    pub(super) fn smb_text_modal(&self, cx: &mut Ctx) -> Div {
        let Some(tp) = &self.desk.smb.text_preview else {
            return div();
        };
        let pid = self.desk.smb.active_profile_id.clone().unwrap_or_default();
        let path = tp.path.clone();
        let content = tp.content.clone();

        div()
            .absolute()
            .inset_0()
            .bg(gpui::rgba(0x00000066))
            .flex()
            .items_center()
            .justify_center()
            .p_6()
            .child(
                card()
                    .w(px(760.))
                    .h(px(540.))
                    .gap_3()
                    .child(
                        row()
                            .gap_2()
                            .child(
                                div()
                                    .flex_1()
                                    .font_weight(FontWeight::BOLD)
                                    .line_clamp(1)
                                    .child(tp.name.clone()),
                            )
                            .child(badge(tp.encoding.clone()))
                            .when(tp.truncated, |d| d.child(badge("已截断前 512 KB")))
                            .child(hint(format_bytes(tp.size)))
                            .child(btn(
                                cx,
                                "smb-txt-copy",
                                "复制全文",
                                false,
                                move |s, _, cx| {
                                    cx.write_to_clipboard(ClipboardItem::new_string(
                                        content.clone(),
                                    ));
                                    s.notice = "已复制文本内容到剪贴板".into();
                                    cx.notify();
                                },
                            ))
                            .child(btn(
                                cx,
                                "smb-txt-dl",
                                "下载到本地",
                                false,
                                move |s, _, cx| {
                                    s.desk.smb_panel.show_transfers = true;
                                    s.smb_dispatch(
                                        SmbOp::StartDownload {
                                            profile_id: pid.clone(),
                                            remote_path: path.clone(),
                                            save_path: None,
                                        },
                                        cx,
                                    );
                                },
                            ))
                            .child(btn(
                                cx,
                                "smb-txt-close",
                                "关闭 (Esc)",
                                true,
                                |s, _, cx| {
                                    s.desk.smb.text_preview = None;
                                    cx.notify();
                                },
                            )),
                    )
                    .child(
                        div().flex_1().min_h_0().child(
                            Textarea::new(&self.desk.smb_panel.text_area)
                                .readonly(true)
                                .h(relative(1.)),
                        ),
                    ),
            )
    }

    pub(super) fn smb_image_modal(&self, cx: &mut Ctx) -> Div {
        let Some(ip) = &self.desk.smb.image_preview else {
            return div();
        };
        let pid = self.desk.smb.active_profile_id.clone().unwrap_or_default();
        let path = ip.path.clone();

        div()
            .absolute()
            .inset_0()
            .bg(gpui::rgba(0x00000077))
            .flex()
            .items_center()
            .justify_center()
            .p_6()
            .child(
                card()
                    .w(px(780.))
                    .h(px(560.))
                    .gap_3()
                    .child(
                        row()
                            .gap_2()
                            .child(
                                div()
                                    .flex_1()
                                    .font_weight(FontWeight::BOLD)
                                    .line_clamp(1)
                                    .child(ip.name.clone()),
                            )
                            .child(hint(format_bytes(ip.size)))
                            .child(btn(
                                cx,
                                "smb-img-dl",
                                "下载到本地",
                                false,
                                move |s, _, cx| {
                                    s.desk.smb_panel.show_transfers = true;
                                    s.smb_dispatch(
                                        SmbOp::StartDownload {
                                            profile_id: pid.clone(),
                                            remote_path: path.clone(),
                                            save_path: None,
                                        },
                                        cx,
                                    );
                                },
                            ))
                            .child(btn(
                                cx,
                                "smb-img-close",
                                "关闭 (Esc)",
                                true,
                                |s, _, cx| {
                                    s.desk.smb.image_preview = None;
                                    s.desk.smb_panel.preview_image = None;
                                    cx.notify();
                                },
                            )),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_h_0()
                            .rounded_lg()
                            .bg(palette::rgb(0xf4f6f5))
                            .flex()
                            .items_center()
                            .justify_center()
                            .when_some(self.desk.smb_panel.preview_image.clone(), |d, image| {
                                d.child(img(image).w_full().h_full().object_fit(ObjectFit::Contain))
                            }),
                    ),
            )
    }

    pub(super) fn smb_video_modal(&self, cx: &mut Ctx) -> Div {
        let Some(vi) = &self.desk.smb.video_info else {
            return div();
        };
        let p = &self.desk.smb_panel;
        let pid = vi.profile_id.clone();
        let path = vi.path.clone();
        let url = vi.stream_url.clone();
        let url_ext = vi.stream_url.clone();
        let sid = vi.session_id;
        let dur = p.video_dur.max(vi.duration_secs);
        let pos = p.video_pos;
        let ratio = if dur > 0.0 {
            (pos / dur).clamp(0.0, 1.0) as f32
        } else {
            0.0
        };

        div()
            .absolute()
            .inset_0()
            .bg(gpui::rgba(0x00000077))
            .flex()
            .items_center()
            .justify_center()
            .p_5()
            .child(
                card()
                    .w(px(820.))
                    .h(px(610.))
                    .gap_3()
                    .child(
                        row()
                            .flex_wrap()
                            .gap_2()
                            .child(div().flex_1().font_weight(FontWeight::BOLD).line_clamp(1).child(vi.name.clone()))
                            .child(btn(cx, "smb-vid-copy", "复制串流地址", false, move |s, _, cx| {
                                cx.write_to_clipboard(ClipboardItem::new_string(url.clone()));
                                s.notice = "已复制串流地址，可在 PotPlayer / VLC 中打开网络串流播放".into();
                                cx.notify();
                            }))
                            .child(btn(cx, "smb-vid-ext", "外部播放器打开", false, move |s, _, cx| {
                                s.smb_dispatch(SmbOp::OpenExternalStream { url: url_ext.clone() }, cx);
                            }))
                            .child(btn(cx, "smb-vid-revoke", "撤销串流授权", false, {
                                let pid_r = pid.clone();
                                move |s, _, cx| {
                                    s.desk.smb_panel.video_playing = false;
                                    s.desk.smb_panel.video_frame = None;
                                    s.smb_dispatch(SmbOp::RevokeStreams { profile_id: pid_r.clone() }, cx);
                                }
                            }))
                            .child(btn(cx, "smb-vid-dl", "下载到本地", false, {
                                let pid_d = pid.clone();
                                let path_d = path.clone();
                                move |s, _, cx| {
                                    s.desk.smb_panel.show_transfers = true;
                                    s.smb_dispatch(
                                        SmbOp::StartDownload {
                                            profile_id: pid_d.clone(),
                                            remote_path: path_d.clone(),
                                            save_path: None,
                                        },
                                        cx,
                                    );
                                }
                            }))
                            .child(btn(cx, "smb-vid-close", "关闭 (Esc)", true, move |s, _, cx| {
                                s.desk.smb_panel.video_playing = false;
                                s.desk.smb_panel.video_frame = None;
                                s.desk.smb.video_info = None;
                                s.smb_dispatch(SmbOp::VideoStop { session_id: sid }, cx);
                            })),
                    )
                    .child(hint(vi.note.clone()))
                    .child(
                        div()
                            .flex_1()
                            .min_h_0()
                            .rounded_lg()
                            .bg(gpui::rgb(0x111615))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(if let Some(frame) = p.video_frame.clone() {
                                img(frame)
                                    .w_full()
                                    .h_full()
                                    .object_fit(ObjectFit::Contain)
                                    .into_any_element()
                            } else {
                                col()
                                    .items_center()
                                    .gap_2()
                                    .child(
                                        label(if vi.can_play {
                                            "点击下方「播放」开始从本机 HTTP Range 流解码播放"
                                        } else {
                                            "未检测到 FFmpeg：可复制串流地址用 PotPlayer / VLC 播放，或配置 FFmpeg"
                                        })
                                        .text_color(gpui::rgb(0xd1dcd8)),
                                    )
                                    .when(!vi.can_play, |d| {
                                        d.child(btn(cx, "smb-vid-settings", "前往应用设置配置 FFmpeg", false, |s, _, cx| {
                                            if let Err(e) = dj_plugin_service::open(Some("settings")) {
                                                s.alert(e.to_string(), cx);
                                            }
                                        }))
                                    })
                                    .into_any_element()
                            }),
                    )
                    .child(
                        col()
                            .gap_2()
                            .child(
                                div()
                                    .w_full()
                                    .h(px(6.))
                                    .rounded_full()
                                    .bg(palette::rgb(0xe5ece9))
                                    .child(
                                        div()
                                            .h_full()
                                            .rounded_full()
                                            .w(relative(ratio))
                                            .bg(gpui::rgb(GREEN)),
                                    ),
                            )
                            .child(
                                row()
                                    .flex_wrap()
                                    .gap_2()
                                    .child(btn(
                                        cx,
                                        "smb-vid-toggle",
                                        if p.video_playing { "暂停" } else { "播放" },
                                        true,
                                        {
                                            let pid_p = pid.clone();
                                            let path_p = path.clone();
                                            move |s, _, cx| {
                                                if s.desk.smb_panel.video_playing {
                                                    s.desk.smb_panel.video_playing = false;
                                                    s.smb_dispatch(SmbOp::VideoPause { session_id: sid }, cx);
                                                } else {
                                                    let cur_pos = s.desk.smb_panel.video_pos;
                                                    s.desk.smb_panel.video_playing = true;
                                                    s.smb_dispatch(
                                                        SmbOp::VideoPlay {
                                                            profile_id: pid_p.clone(),
                                                            path: path_p.clone(),
                                                            position_secs: cur_pos,
                                                            session_id: sid,
                                                        },
                                                        cx,
                                                    );
                                                }
                                            }
                                        },
                                    ))
                                    .child(small(cx, "smb-vid-back15", "-15s", false, move |s, _, cx| {
                                        let target = (s.desk.smb_panel.video_pos - 15.0).max(0.0);
                                        s.smb_seek_to(target, cx);
                                    }))
                                    .child(small(cx, "smb-vid-fwd15", "+15s", false, move |s, _, cx| {
                                        let target = s.desk.smb_panel.video_pos + 15.0;
                                        s.smb_seek_to(target, cx);
                                    }))
                                    .when(dur > 0.0, |d| {
                                        d.child(small(cx, "smb-vid-p0", "0%", false, |s, _, cx| s.smb_seek_to(0.0, cx)))
                                            .child(small(cx, "smb-vid-p25", "25%", false, move |s, _, cx| s.smb_seek_to(dur * 0.25, cx)))
                                            .child(small(cx, "smb-vid-p50", "50%", false, move |s, _, cx| s.smb_seek_to(dur * 0.50, cx)))
                                            .child(small(cx, "smb-vid-p75", "75%", false, move |s, _, cx| s.smb_seek_to(dur * 0.75, cx)))
                                    })
                                    .child(hint(format!("{} / {}", format_time_secs(pos), format_time_secs(dur))))
                                    .child(div().w(px(120.)).child(Input::new(&p.seek_input)))
                                    .child(small(cx, "smb-vid-jump", "跳转", false, |s, _, cx| {
                                        s.smb_seek_from_input(cx);
                                    })),
                            ),
                    ),
            )
    }
}
