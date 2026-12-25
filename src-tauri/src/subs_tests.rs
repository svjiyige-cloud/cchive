//! subs 单测：归档拆分、delegated 标记序列化回合。

use super::*;
use crate::grouping::split_archived;

fn meta(id: &str, last_active: u64) -> SessionMeta {
    SessionMeta {
        id: id.into(),
        file: format!("/f/{id}.jsonl"),
        cwd: "/p".into(),
        title: id.into(),
        last_active,
        msg_count: 0,
        size_bytes: 0,
        is_empty: false,
        ..Default::default()
    }
}

#[test]
fn split_archived_moves_and_drops_empty_groups() {
    let groups = vec![
        SideGroup {
            cwd: "/a".into(),
            kind: "dir",
            sessions: vec![meta("1", 10), meta("2", 5)],
            devices: vec![],
            children: vec![],
        },
        SideGroup {
            cwd: "/b".into(),
            kind: "dir",
            sessions: vec![meta("3", 20)],
            devices: vec![],
            children: vec![],
        }, // 整组归档 → 剔除
    ];
    let arch: std::collections::HashSet<&str> = ["2", "3"].into_iter().collect();
    let d = split_archived(groups, &arch, BTreeMap::new());
    assert_eq!(d.groups.len(), 1);
    assert_eq!(d.groups[0].cwd, "/a");
    assert_eq!(
        d.groups[0]
            .sessions
            .iter()
            .map(|s| s.id.as_str())
            .collect::<Vec<_>>(),
        ["1"]
    );
    // 归档区单独聚出，最新在前
    assert_eq!(
        d.archived.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(),
        ["3", "2"]
    );
    // delegated 随载荷带出（会话留在分组内，仅徽标）
    assert!(d.delegated.is_empty());
}

#[test]
fn delegated_roundtrip_and_legacy() {
    let mut s = SubsFile::default();
    s.delegated.insert(
        "sid-1".into(),
        DelegatedInfo {
            device: "d".into(),
            device_name: "云盒".into(),
            at: 123,
        },
    );
    let j = serde_json::to_string(&s).unwrap();
    assert!(j.contains("\"delegated\""));
    let back: SubsFile = serde_json::from_str(&j).unwrap();
    assert_eq!(back.delegated["sid-1"].device_name, "云盒");
    // 旧文件（无 delegated 字段）可解析为空表
    let legacy: SubsFile = serde_json::from_str(r#"{"dirs":[],"imports":[],"archived":[]}"#).unwrap();
    assert!(legacy.delegated.is_empty());
}
