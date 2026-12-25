//! smartdirs 单测：目录成员模型（成员组整组取入 children）、配置字段兼容。

use super::*;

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

fn dir_group(cwd: &str, n: usize) -> SideGroup {
    SideGroup {
        cwd: cwd.into(),
        kind: "dir",
        sessions: (0..n)
            .map(|i| m(&format!("s{i}"), cwd, 10 + i as u64))
            .collect(),
        devices: vec![],
        children: vec![],
    }
}

#[test]
fn smart_takes_member_groups_as_children() {
    // hugeicons 场景：多个 hugeicons-* 目录组聚合为一个虚拟父目录——
    // 成员组整组取入（组语义保留），点开子目录列该目录自己的会话
    let mut s = SubsFile::default();
    s.smart_dirs.push(SmartDir {
        name: "hugeicons".into(),
        dirs: vec![
            "/Users/user/.p/projects/hugeicons-figma".into(),
            "/Users/user/.p/projects/hugeicons-flutter".into(),
        ],
        created_at: 1,
    });
    let mut groups = vec![
        dir_group("/Users/user/.p/projects/cchive", 2),
        dir_group("/Users/user/.p/projects/hugeicons-figma", 2),
        SideGroup {
            cwd: "/x/import".into(),
            kind: "import",
            sessions: vec![m("i1", "/x", 1)],
            devices: vec![],
            children: vec![],
        },
        dir_group("/Users/user/.p/projects/hugeicons-flutter", 1),
    ];
    let smart = take_smart_groups_from(&s.smart_dirs, &mut groups);
    assert_eq!(smart.len(), 1);
    let g = &smart[0];
    assert_eq!((g.cwd.as_str(), g.kind), ("hugeicons", "smart"));
    assert_eq!(g.children.len(), 2);
    assert_eq!(g.sessions.len(), 3); // 平铺全集＝成员会话并集
    // 成员组从顶层消失（取走），非成员组与 import 组原位保留
    assert!(!groups.iter().any(|x| x.cwd.contains("hugeicons")));
    assert_eq!(groups.len(), 2);
    // attach 帮手：smart 组插在目录组与导入组之间
    let mut groups2 = vec![
        dir_group("/a", 1),
        SideGroup {
            cwd: "/i".into(),
            kind: "import",
            sessions: vec![m("i2", "/i", 1)],
            devices: vec![],
            children: vec![],
        },
    ];
    attach_smart_groups(&mut groups2);
    // 无成员匹配（/a 不在配置里）→ 原样
    assert_eq!(groups2.len(), 2);
    assert!(groups2.iter().all(|x| x.kind != "smart"));
}

#[test]
fn smart_missing_members_naturally_vanish() {
    // 成员目录退订/删除：找不到组＝子条目消失；全部找不到＝不下发 smart 组
    let conf = vec![SmartDir {
        name: "gone".into(),
        dirs: vec!["/nope/never".into()],
        created_at: 1,
    }];
    let mut groups = vec![dir_group("/Users/user/.p/projects/cchive", 1)];
    assert!(take_smart_groups_from(&conf, &mut groups).is_empty());
    assert_eq!(groups.len(), 1);
}

#[test]
fn smart_takes_import_groups_as_members() {
    // 独立导入组（kind import）也是合法成员：整组取入 children，
    // import 记录删除后子条目自然消失
    let conf = vec![SmartDir {
        name: "hugeicons".into(),
        dirs: vec![
            "/Users/user/.p/projects/hugeicons-figma".into(),
            "/x/imported/hugeicons-pro".into(),
        ],
        created_at: 1,
    }];
    let mut groups = vec![
        dir_group("/Users/user/.p/projects/hugeicons-figma", 2),
        SideGroup {
            cwd: "/x/imported/hugeicons-pro".into(),
            kind: "import",
            sessions: vec![m("i1", "/x/imported/hugeicons-pro", 30)],
            devices: vec![],
            children: vec![],
        },
    ];
    let smart = take_smart_groups_from(&conf, &mut groups);
    assert_eq!(smart.len(), 1);
    assert_eq!(smart[0].children.len(), 2);
    assert_eq!(smart[0].sessions.len(), 3);
    assert!(groups.is_empty()); // 两个成员组都被取走
}

#[test]
fn smart_dirs_field_backward_compat() {
    // 旧 cchive.json（无 dir_views/smart_dirs）可解析为空；新字段往返保留；
    // 旧 dir_views 字符串数组（通配父目录）解析为空成员表
    let legacy: SubsFile =
        serde_json::from_str(r#"{"dirs":[],"imports":[],"archived":[]}"#).unwrap();
    assert!(legacy.dir_views.is_empty());
    assert!(legacy.smart_dirs.is_empty());
    let legacy_arr: SubsFile = serde_json::from_str(
        r#"{"dirs":[],"imports":[],"archived":[],"dir_views":["/p/bt"]}"#,
    )
    .unwrap();
    assert_eq!(legacy_arr.dir_views.get("/p/bt").map(|v| v.len()), Some(0));
    let j = serde_json::to_string(&SubsFile {
        smart_dirs: vec![SmartDir {
            name: "n".into(),
            dirs: vec!["/p/x".into()],
            created_at: 5,
        }],
        ..Default::default()
    })
    .unwrap();
    assert!(j.contains("\"dirs\":[\"/p/x\"]"));
}
