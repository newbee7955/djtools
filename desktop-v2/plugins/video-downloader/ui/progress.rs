use super::*;
use dj_studio::downloader::{Op as DlOp, Platform, TaskStatus};

impl Desktop {
    pub(super) fn dl_progress_panel(&self, cx: &mut Ctx) -> Div {
        let tasks = &self.desk.dl.tasks;
        let active_count = tasks
            .iter()
            .filter(|t| {
                matches!(
                    t.status,
                    TaskStatus::Pending | TaskStatus::Downloading | TaskStatus::Merging
                )
            })
            .count();

        let mut list = col()
            .id("dl-tasks-scroll")
            .max_h(px(220.))
            .overflow_y_scroll()
            .gap_2();

        for (idx, t) in tasks.iter().enumerate() {
            let (status_label, status_color) = match t.status {
                TaskStatus::Pending => ("排队中", 0x4f46e5),
                TaskStatus::Downloading => ("下载中", 0x2563eb),
                TaskStatus::Merging => ("FFmpeg 混流中", 0xd97706),
                TaskStatus::Completed => ("已完成", GREEN),
                TaskStatus::Failed => ("下载失败", 0xb6402a),
                TaskStatus::Cancelled => ("已取消", 0x64748b),
            };
            let plat = match t.platform {
                Platform::Douyin => "抖音",
                Platform::Bilibili => "B站",
            };
            let task_id = t.task_id.clone();
            let pct = t.progress.min(100) as f32 / 100.0;
            let bar_color = match t.status {
                TaskStatus::Failed => 0xb6402a,
                TaskStatus::Completed => GREEN,
                TaskStatus::Merging => 0xd97706,
                _ => 0x2563eb,
            };

            let mut item = col()
                .p_3()
                .rounded_lg()
                .border_1()
                .border_color(palette::rgb(BORDER))
                .bg(palette::rgb(0xffffff))
                .gap_2()
                .child(
                    row()
                        .gap_2()
                        .child(badge(plat))
                        .child(
                            div()
                                .flex_1()
                                .font_weight(FontWeight::MEDIUM)
                                .line_clamp(1)
                                .child(t.filename.clone()),
                        )
                        .child(
                            hint(format!("{} · {}% · {}", status_label, t.progress, t.speed))
                                .text_color(palette::rgb(status_color)),
                        )
                        .when(
                            matches!(
                                t.status,
                                TaskStatus::Pending | TaskStatus::Downloading | TaskStatus::Merging
                            ),
                            |d| {
                                let tid = task_id.clone();
                                d.child(small(
                                    cx,
                                    format!("dl-cancel-{idx}"),
                                    "取消",
                                    false,
                                    move |s, _, cx| {
                                        s.dl_dispatch(
                                            DlOp::CancelTask {
                                                task_id: tid.clone(),
                                            },
                                            cx,
                                        );
                                    },
                                ))
                            },
                        )
                        .when(
                            matches!(t.status, TaskStatus::Failed | TaskStatus::Cancelled),
                            |d| {
                                let tid = task_id.clone();
                                d.child(small(
                                    cx,
                                    format!("dl-retry-{idx}"),
                                    "重试",
                                    false,
                                    move |s, _, cx| {
                                        s.dl_dispatch(
                                            DlOp::RetryTask {
                                                task_id: tid.clone(),
                                            },
                                            cx,
                                        );
                                    },
                                ))
                            },
                        ),
                )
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
                                .w(relative(if t.status == TaskStatus::Failed {
                                    1.0
                                } else {
                                    pct
                                }))
                                .bg(gpui::rgb(bar_color)),
                        ),
                );

            if let Some(err) = t.error.as_ref().filter(|e| !e.is_empty()) {
                item = item.child(
                    div()
                        .p_2()
                        .rounded_md()
                        .bg(palette::rgb(0xfff1e9))
                        .text_size(px(12.))
                        .text_color(palette::rgb(0xb6402a))
                        .child(format!("失败原因: {err}")),
                );
            }
            list = list.child(item);
        }

        col()
            .flex_none()
            .border_t_1()
            .border_color(palette::rgb(BORDER))
            .bg(palette::rgb(0xf6f9f7))
            .p_4()
            .gap_3()
            .child(
                row()
                    .gap_2()
                    .child(div().font_weight(FontWeight::SEMIBOLD).child(format!(
                        "下载任务监控（共 {} 项 · 进行中 {} 项）",
                        tasks.len(),
                        active_count
                    )))
                    .child(div().flex_1())
                    .child(small(
                        cx,
                        "dl-clear-done",
                        "清除已完成",
                        false,
                        |s, _, cx| {
                            s.dl_dispatch(
                                DlOp::ClearTasks {
                                    only_finished: true,
                                },
                                cx,
                            );
                        },
                    ))
                    .child(small(
                        cx,
                        "dl-clear-all",
                        "清空列表",
                        false,
                        |s, _, cx| {
                            s.dl_dispatch(
                                DlOp::ClearTasks {
                                    only_finished: false,
                                },
                                cx,
                            );
                        },
                    )),
            )
            .child(list)
    }
}
