//! updater 单测：进度节流阀、状态序列化契约（camelCase）、版本号三处同步。

use super::*;

#[test]
fn progress_gate_throttle() {
    // 小 chunk 累计不满 128KB 台阶不放行
    let mut g = ProgressGate::new();
    assert_eq!(g.push(1024, Some(10 * 1024 * 1024)), None);
    assert_eq!(g.push(100 * 1024, Some(10 * 1024 * 1024)), None);
    // 跨过台阶放行一次（101KB＋30KB＝131KB ≥ 128KB）
    assert_eq!(
        g.push(30 * 1024, Some(10 * 1024 * 1024)),
        Some((131 * 1024, 10 * 1024 * 1024))
    );
    // 台阶之上零头不重复放行
    assert_eq!(g.push(1, Some(10 * 1024 * 1024)), None);
}

#[test]
fn progress_gate_unknown_total_and_finish() {
    // 总量未知（total=None → 0）：仍按字节台阶放行
    let mut g = ProgressGate::new();
    assert_eq!(g.push(200 * 1024, None), Some((200 * 1024, 0)));
    // 下载收尾（loaded ≥ total）：不满台阶也放行——终值必须对齐到 100%
    let mut g2 = ProgressGate::new();
    assert_eq!(g2.push(5, Some(5)), Some((5, 5)));
    // 中途才知道总量：后续推送带准确 total
    let mut g3 = ProgressGate::new();
    assert_eq!(g3.push(1, None), None);
    assert_eq!(
        g3.push(128 * 1024, Some(256 * 1024)),
        Some((128 * 1024 + 1, 256 * 1024))
    );
}

#[test]
fn state_serializes_camel_case() {
    // 前端 UpdateState 接口按 camelCase 消费（invoke 返回与 app_info op 共用
    // 同一序列化）：字段名漂移在这里拦下
    let s = UpdateState {
        current: "0.1.0".into(),
        status: "available".into(),
        latest: Some("0.2.0".into()),
        notes: Some("修复若干问题".into()),
        downloaded: 1,
        total: 2,
        error: None,
        checked_at: 123,
    };
    let j = serde_json::to_value(&s).unwrap();
    assert_eq!(j["checkedAt"], 123);
    assert_eq!(j["current"], "0.1.0");
    assert!(j.get("checked_at").is_none(), "蛇形字段不应出现");
}

/// 版本号三处同步钉死：tauri.conf.json（运行时真值）＝Cargo.toml＝前端
/// package.json——手工各改一份必然在这里暴露（版本单一来源的需求约束）
#[test]
fn version_single_source() {
    let dir = env!("CARGO_MANIFEST_DIR");
    let conf: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(format!("{dir}/tauri.conf.json")).unwrap())
            .unwrap();
    let conf_ver = conf["version"]
        .as_str()
        .expect("tauri.conf.json 缺 version");
    let pkg: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(format!("{dir}/../package.json")).unwrap())
            .unwrap();
    assert_eq!(
        conf_ver,
        env!("CARGO_PKG_VERSION"),
        "tauri.conf.json 与 Cargo.toml 版本漂移——发版必须三处同步"
    );
    assert_eq!(
        conf_ver,
        pkg["version"].as_str().expect("package.json 缺 version"),
        "tauri.conf.json 与 package.json 版本漂移——发版必须三处同步"
    );
}
