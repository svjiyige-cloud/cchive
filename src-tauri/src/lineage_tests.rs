//! lineage 单测：磁盘表读写、晋升流程（路径参数化，不碰真实 HOME）。

use super::*;

#[test]
fn load_save_roundtrip_and_corrupt_tolerated() {
    let dir = std::env::temp_dir().join(format!("cchive-lineage-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join("l.json");
    let mut m = BTreeMap::new();
    m.insert(
        "child".into(),
        ParentLink {
            sid: "parent".into(),
            title: "主会话标题".into(),
            at: 42,
        },
    );
    save(&p, &m);
    assert_eq!(load(&p)["child"].title, "主会话标题");
    // 损坏文件按空表处理（不 panic、不传染）
    std::fs::write(&p, b"not json").unwrap();
    assert!(load(&p).is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn promote_moves_pending_to_sid() {
    // pending → promote：spawn 键上的登记晋升为子 sid 关联（临时路径验证，
    // 不碰真实 HOME）；晋升消耗 pending，重复晋升无事发生
    let dir = std::env::temp_dir().join(format!("cchive-lineage-prom-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join("l.json");
    note_pending("spawn-key-1", "parent-1");
    promote_into(&p, "spawn-key-1", "child-sid-1");
    promote_into(&p, "spawn-key-1", "child-sid-2");
    let m = load(&p);
    assert_eq!(m.len(), 1);
    assert_eq!(m["child-sid-1"].sid, "parent-1");
    // 标题快照查不到该 sid → 空串回退（展示时前端回退 id 前缀）
    assert_eq!(m["child-sid-1"].title, "");
    // record_at 自反/空值防御
    record_at(&p, "", "p");
    record_at(&p, "same", "same");
    assert_eq!(load(&p).len(), 1);
    // 晋升消耗了 pending
    assert!(pending().lock().unwrap_or_else(|e| e.into_inner()).is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}
