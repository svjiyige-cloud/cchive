//! 白名单自愈单测：对账只补磁盘真实存在、勾选漏掉的 jsonl。

use super::*;
use crate::subs::SubDir;

/// 白名单对账：只补「磁盘有、勾选没有」的真实 jsonl；全量模式补缺，
/// warm 模式按订阅表水位过滤（显式取消的旧会话不复活），重复跑幂等
#[test]
fn adopt_missing_fills_whitelist_by_mode() {
    let root = std::env::temp_dir().join(format!("cchive-subs-adopt-{}", std::process::id()));
    let cwd = "/Users/probe/proj";
    let dir = root.join(crate::store::munge_cwd(cwd));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("known-id.jsonl"), "\n").unwrap();
    std::fs::write(dir.join("new-id.jsonl"), "\n").unwrap();
    std::fs::write(dir.join("notes.txt"), "ignore").unwrap();

    // 未订阅目录：不自动新增
    let mut s = SubsFile::default();
    s.dirs.push(SubDir {
        cwd: "/Users/probe/elsewhere".into(),
        session_ids: vec![],
    });
    assert_eq!(super::adopt_missing(&root, &mut s, None), 0);

    // 全量：只补缺的那一个（已有的不重复、非 jsonl 不算）
    let mut s = SubsFile::default();
    s.dirs.push(SubDir {
        cwd: cwd.into(),
        session_ids: vec!["known-id".into()],
    });
    assert_eq!(super::adopt_missing(&root, &mut s, None), 1);
    assert!(s.dirs[0].session_ids.iter().any(|x| x == "new-id"));
    // 幂等
    assert_eq!(super::adopt_missing(&root, &mut s, None), 0);

    // warm：水位在未来（模拟用户刚显式取消过）→ 一个都不补
    let mut w = SubsFile::default();
    w.dirs.push(SubDir {
        cwd: cwd.into(),
        session_ids: vec![],
    });
    let future = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 3600;
    assert_eq!(super::adopt_missing(&root, &mut w, Some(future)), 0);
    // warm：水位在过去 → 两个都补（停机/漏事件窗口内的新会话）
    assert_eq!(super::adopt_missing(&root, &mut w, Some(1)), 2);

    std::fs::remove_dir_all(&root).ok();
}
