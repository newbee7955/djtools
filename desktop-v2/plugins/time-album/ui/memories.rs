use super::*;
use dj_studio::album::{Op as AlbumOp, PhotoFilter};

impl Desktop {
    pub(super) fn album_memories_view(&self, cx: &mut Ctx) -> Div {
        let a = &self.desk.album;
        let cur_gen = a.source_gen;
        let mut page = col().flex_none().gap_4();

        // Map & GPS Backfill (AL-042, AL-043)
        let mut pins_row = row().flex_wrap().gap_2();
        for pin in &a.map_pins {
            let pname = pin.place_name.clone();
            pins_row = pins_row.child(btn(
                cx,
                format!("pin-{pname}"),
                format!("{} ({} · {:.2}, {:.2})", pname, pin.count, pin.lat, pin.lng),
                false,
                move |s, _, cx| {
                    s.desk.album_panel.tab = dj_studio::album::Tab::Timeline;
                    s.apply_album_filter(
                        PhotoFilter {
                            place_name: pname.clone(),
                            ..Default::default()
                        },
                        cx,
                    );
                },
            ));
        }

        let osm_on = a.osm_tiles_enabled;
        page = page.child(
            card()
                .flex_none()
                .gap_3()
                .child(
                    row()
                        .flex_wrap()
                        .gap_2()
                        .child(title("照片地图与离线足迹"))
                        .child(badge(format!("已有足迹地点 {} 个", a.map_pins.len())))
                        .child(hint(format!("待补全 GPS 照片 {} 张", a.missing_gps_count)))
                        .child(div().flex_1())
                        .child(small(
                            cx,
                            "mem-osm-toggle",
                            if osm_on {
                                "在线地图底图：开"
                            } else {
                                "纯离线坐标模式"
                            },
                            osm_on,
                            move |s, _, cx| {
                                s.album_dispatch(AlbumOp::ToggleOsmTiles(!osm_on), cx);
                            },
                        ))
                        .child(btn(
                            cx,
                            "mem-backfill-gps",
                            "补读缺失 GPS 信息",
                            true,
                            move |s, _, cx| {
                                s.album_dispatch(
                                    AlbumOp::BackfillMissingGps {
                                        source_gen: cur_gen,
                                    },
                                    cx,
                                );
                            },
                        )),
                )
                .when(a.map_pins.is_empty(), |d| {
                    d.child(label("暂无带经纬度坐标的照片。"))
                })
                .child(pins_row),
        );

        // Trips (AL-044)
        let mut trips_col = col().gap_2();
        for trip in &a.trips {
            let pname = trip.place_name.clone();
            trips_col = trips_col.child(
                row()
                    .flex_wrap()
                    .gap_2()
                    .child(badge(format!("{} 张", trip.count)))
                    .child(label(trip.title.clone()).flex_1())
                    .child(small(
                        cx,
                        format!("trip-{}", trip.trip_id),
                        "查看此旅行照片",
                        false,
                        move |s, _, cx| {
                            s.desk.album_panel.tab = dj_studio::album::Tab::Timeline;
                            s.apply_album_filter(
                                PhotoFilter {
                                    place_name: pname.clone(),
                                    ..Default::default()
                                },
                                cx,
                            );
                        },
                    )),
            );
        }
        page = page.child(
            card()
                .flex_none()
                .gap_2()
                .child(title(format!("旅行分组 ({})", a.trips.len())))
                .when(a.trips.is_empty(), |d| {
                    d.child(label(
                        "在同一城市/区域 48 小时内拍摄多张带 GPS 的照片将自动聚合为旅行。",
                    ))
                })
                .child(trips_col),
        );

        // Family growth timeline (AL-045)
        let mut growth_col = col().gap_2();
        for m in &a.growth {
            let pid = m.person_id;
            growth_col = growth_col.child(
                row()
                    .flex_wrap()
                    .gap_2()
                    .child(badge(m.person_name.clone()))
                    .child(label(format!("{} · {} 张", m.age_label, m.count)).flex_1())
                    .child(small(
                        cx,
                        format!("grow-{}-{}", pid, m.age_label),
                        "查看记录",
                        false,
                        move |s, _, cx| {
                            s.desk.album_panel.tab = dj_studio::album::Tab::People;
                            s.album_dispatch(AlbumOp::SelectPerson(Some(pid)), cx);
                        },
                    )),
            );
        }
        page.child(
            card()
                .flex_none()
                .gap_2()
                .child(title("家庭成员成长时间轴"))
                .when(a.growth.is_empty(), |d| {
                    d.child(label(
                        "在「人物」页中勾选「设为家庭成员」并填写生日即可生成成长时间轴。",
                    ))
                })
                .child(growth_col),
        )
    }
}
