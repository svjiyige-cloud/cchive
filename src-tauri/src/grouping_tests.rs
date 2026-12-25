//! grouping 单测：目录锚定组键、设备拆分、目录视图折叠。

use super::*;
use std::collections::BTreeMap;

fn m(id: &str, cwd: &str, last_active: u64) -> SessionMeta {
    SessionMeta {
        id: id.into(),
        file: format!("/f/{id}.jsonl"),
        cwd: cwd.into(),
        title: id.into(),
        last_active,
        msg_count: 0,
        size_bytes: 0,
        is_empty: false,
        ..Default::default()
    }
}

#[test]
fn anchor_picks_local_dominant_cwd() {
    let dir = "-Users-Apple--p-projects-unified-service";
    // 82 本机＋4 异机（remotedev 同步）：组键归并到本机 cwd，不再拆两组
    let mut bucket: Vec<SessionMeta> = (0..82)
        .map(|i| m(&format!("l{i}"), "/Users/user/.p/projects/unified-service", 100 + i))
        .collect();
    bucket.extend(
        ["40b0", "3c73", "dcc7", "2d17"]
            .iter()
            .map(|id| m(id, "/home/user/projects/unified-service", 200)),
    );
    assert_eq!(
        bucket_anchor(dir, &bucket),
        "/Users/user/.p/projects/unified-service"
    );
}

#[test]
fn anchor_all_foreign_falls_back_to_dominant_cwd() {
    // 纯异机同步目录（无本机会话）：退回桶内主导 cwd（仍是真实行内 cwd）
    let dir = "-Users-Apple--p-projects-remote-only";
    let bucket = vec![
        m("a", "/home/user/projects/remote-only", 10),
        m("b", "/home/user/projects/remote-only", 20),
        m("c", "/home/bob/projects/other", 99),
    ];
    assert_eq!(
        bucket_anchor(dir, &bucket),
        "/home/user/projects/remote-only"
    );
}

#[test]
fn split_local_first_then_foreign_by_recency() {
    let dir = "-Users-Apple--p-projects-unified-service";
    let ss = vec![
        m("u1", "/home/user/projects/unified-service", 200),
        m("l1", "/Users/user/.p/projects/unified-service", 50),
        m("l2", "/Users/user/.p/projects/unified-service", 90),
        m("b1", "/Users/bob/work/unified-service", 300),
    ];
    let ds = split_devices(dir, &ss);
    assert_eq!(ds.len(), 3);
    assert_eq!((ds[0].device.as_str(), ds[0].local), ("本机", true));
    // 本机组内最新在前
    assert_eq!(
        ds[0].sessions.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        ["l2", "l1"]
    );
    // 异机按最近活跃降序；设备名取 /home|/Users 后的用户段
    assert_eq!((ds[1].device.as_str(), ds[1].local), ("bob", false));
    assert_eq!(ds[2].device.as_str(), "ubuntu");
    // 纯本机：单设备一组
    let only_local = vec![
        m("l1", "/Users/user/.p/projects/unified-service", 1),
        m("l2", "/Users/user/.p/projects/unified-service", 2),
    ];
    let ds = split_devices(dir, &only_local);
    assert_eq!(ds.len(), 1);
    assert!(ds[0].local);
}

#[test]
fn dir_view_folds_configured_parent_only() {
    let mk = |cwd: &str, n: usize| {
        let base = cwd.rsplit('/').next().unwrap().to_string();
        SideGroup {
            cwd: cwd.into(),
            kind: "dir",
            sessions: (0..n)
                .map(|i| m(&format!("s{i}-{base}"), cwd, 10 + i as u64))
                .collect(),
            devices: vec![],
            children: vec![],
        }
    };
    // 未配置：一律平铺（原样）
    let build = || {
        vec![
            mk("/Users/user/.p/projects/cchive", 2),
            mk("/Users/user/.p/blindtest/realtimedb-sdk-r2", 1),
            mk("/Users/user/.p/blindtest/realtimedb-sdk-r3", 3),
            mk("/Users/user/.p/blindtest/realtimedb-sdk-r4", 1),
        ]
    };
    let out = fold_dir_views(build(), &BTreeMap::new());
    assert_eq!(out.len(), 4);
    assert!(out.iter().all(|g| g.children.is_empty()));
    // 通配（成员空表）：父目录下全部已订阅子目录聚合；子目录 0..n 会话不设假设
    let mut views = BTreeMap::new();
    views.insert("/Users/user/.p/blindtest".to_string(), vec![]);
    let out = fold_dir_views(build(), &views);
    assert_eq!(out.len(), 2);
    let parent = out.iter().find(|g| g.cwd == "/Users/user/.p/blindtest").unwrap();
    assert_eq!(parent.children.len(), 3);
    assert_eq!(parent.sessions.len(), 5); // 平铺全集＝子目录会话总和
    // 大组不属该父目录，原样保留
    assert!(out.iter().any(|g| g.cwd == "/Users/user/.p/projects/cchive"));
    // 显式成员表：只收列出的子目录（按目录显示＝仅当前组的语义）
    let mut views = BTreeMap::new();
    views.insert(
        "/Users/user/.p/blindtest".to_string(),
        vec!["/Users/user/.p/blindtest/realtimedb-sdk-r3".to_string()],
    );
    let out = fold_dir_views(build(), &views);
    let parent = out.iter().find(|g| g.cwd == "/Users/user/.p/blindtest").unwrap();
    assert_eq!(parent.children.len(), 1);
    assert_eq!(parent.children[0].cwd, "/Users/user/.p/blindtest/realtimedb-sdk-r3");
}

#[test]
fn imports_merge_into_matching_dir_group() {
    // 订阅组 unified-service（纯本机 2 条，无 devices 字段）＋ import 组 4 条
    // remotedev 会话（cwd=/home/user/…，basename 同名）→ 并进订阅组设备段
    let local = "/Users/user/.p/projects/unified-service";
    let mut dirs = vec![SideGroup {
        cwd: local.into(),
        kind: "dir",
        sessions: vec![m("l1", local, 50), m("l2", local, 90)],
        devices: vec![],
        children: vec![],
    }];
    let imports = vec![
        (
            "/home/user/projects/unified-service".to_string(),
            ["u1", "u2", "u3", "u4"]
                .iter()
                .map(|id| m(id, "/home/user/projects/unified-service", 200))
                .collect(),
        ),
        // basename 对不上任何订阅组：保持 import 组独立
        (
            "/srv/other".to_string(),
            vec![m("o1", "/srv/other", 30)],
        ),
    ];
    let rest = merge_imports_into_dirs(&mut dirs, imports);
    assert_eq!(rest.len(), 1);
    assert_eq!(rest[0].0, "/srv/other");
    let g = &dirs[0];
    assert_eq!(g.sessions.len(), 6); // 平铺全集扩充
    assert_eq!(g.devices.len(), 2); // 本机在前、异机设备组「ubuntu」
    assert_eq!((g.devices[0].device.as_str(), g.devices[0].sessions.len()), ("本机", 2));
    assert_eq!((g.devices[1].device.as_str(), g.devices[1].sessions.len()), ("ubuntu", 4));
    // 无匹配订阅组时整组原样独立（不强行归并）
    let mut dirs2: Vec<SideGroup> = vec![];
    let rest2 = merge_imports_into_dirs(
        &mut dirs2,
        vec![("/x/alone".to_string(), vec![m("a", "/x/alone", 1)])],
    );
    assert_eq!(rest2.len(), 1);
    assert_eq!(rest2[0].1.len(), 1);
}

#[test]
fn dir_view_ignores_import_and_smart_kinds() {
    let groups = vec![
        SideGroup {
            cwd: "/q/import".into(),
            kind: "import",
            sessions: vec![m("d", "/q/import", 4)],
            devices: vec![],
            children: vec![],
        },
        SideGroup {
            cwd: "收藏".into(),
            kind: "smart",
            sessions: vec![m("e", "/q/x", 5)],
            devices: vec![],
            children: vec![],
        },
    ];
    let mut views = BTreeMap::new();
    views.insert("/q".to_string(), vec![]);
    let out = fold_dir_views(groups, &views);
    assert_eq!(out.len(), 2);
    assert!(out.iter().all(|g| g.children.is_empty()));
}

#[test]
fn dir_view_merges_into_existing_parent_subscription() {
    // 父目录本身也订阅过：children 并入既有组而非新开父组（防同 cwd 双组）
    let groups = vec![
        SideGroup {
            cwd: "/Users/user/.p/blindtest".into(),
            kind: "dir",
            sessions: vec![
                m("root1", "/Users/user/.p/blindtest", 10),
                m("root2", "/Users/user/.p/blindtest", 20),
            ],
            devices: vec![],
            children: vec![],
        },
        SideGroup {
            cwd: "/Users/user/.p/blindtest/r2".into(),
            kind: "dir",
            sessions: vec![m("s2", "/Users/user/.p/blindtest/r2", 30)],
            devices: vec![],
            children: vec![],
        },
        SideGroup {
            cwd: "/Users/user/.p/blindtest/r3".into(),
            kind: "dir",
            sessions: vec![m("s3", "/Users/user/.p/blindtest/r3", 40)],
            devices: vec![],
            children: vec![],
        },
    ];
    let mut views = BTreeMap::new();
    views.insert("/Users/user/.p/blindtest".to_string(), vec![]);
    let out = fold_dir_views(groups, &views);
    assert_eq!(out.len(), 1);
    let g = &out[0];
    assert_eq!(g.cwd, "/Users/user/.p/blindtest");
    assert_eq!(g.children.len(), 2);
    // 平铺全集含根订阅＋子目录会话
    assert_eq!(g.sessions.len(), 4);
}
