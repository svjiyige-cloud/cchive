//! remote_route 的第二组用例（与 remote_route_tests.rs 共用假设备 agent）：
//! agent「复用」已有条目的复核、竞态降级、并列设备定归属、外部写入者守卫的
//! 时钟口径与二次采样。 harness 与投递助手在父模块，这里 `use super::*`。

use super::*;

// ---------------- agent「复用」已有条目 ----------------

#[test]
fn reused_dead_entry_is_not_mistaken_for_delivery() {
    // v5 agent 把按信号退出的死条目当活进程复用（不 spawn）：随后的 send 会假成功、
    // 消息凭空消失——复核进程表，不在跑就明说怎么办
    let f = fake(Cfg {
        statuses: vec![json!({ "key": "k-dead", "live_sid": SID, "running": false })],
        reuse: Some("k-dead"),
        ..Default::default()
    });
    let err = deliver_as(&f, "hosta", Some(SID)).unwrap_err();
    assert!(err.error.contains("旧进程异常退出"), "{}", err.error);
    assert!(err.error.contains("重启设备 agent"), "{}", err.error);
    assert!(err.error.chars().count() + 7 <= 60, "{}", err.error.chars().count());
    assert!(!f.ops().contains(&"send".to_string()), "{:?}", f.ops());
}

#[test]
fn reused_live_entry_is_steered() {
    // 竞态：查完进程表后别的发送方刚拉起同一个会话——agent 复用它，消息插进去
    let f = fake(Cfg {
        statuses: vec![json!({ "key": "k-other", "live_sid": SID, "running": true })],
        reuse: Some("k-other"),
        ..Default::default()
    });
    let out = deliver(&f, Some(SID)).unwrap();
    assert_eq!(out.key.as_deref(), Some("k-other"));
    assert_eq!(f.args_of("send")[0]["key"], "k-other");
}

// ---------------- 竞态降级（statuses 与 send 之间进程恰好退出） ----------------

#[test]
fn dead_session_send_revives_via_resume() {
    let f = fake(Cfg {
        statuses: vec![json!({ "key": "k1", "live_sid": SID, "running": true })],
        send_errors: vec![("k1", "会话进程未运行")],
        ..Default::default()
    });
    let out = deliver(&f, Some(SID)).unwrap();
    assert_eq!(f.ops(), ["statuses", "send", "start", "send"]);
    // 重启必须带原 sid resume，第二条 send 用新进程的 key
    assert_eq!(f.args_of("start")[0]["resume"], SID);
    let nk = f.args_of("start")[0]["key"].clone();
    assert_ne!(nk, "k1");
    assert_eq!(f.args_of("send")[1]["key"], nk);
    assert_eq!(out.key.as_deref(), nk.as_str());
}

#[test]
fn unrelated_send_error_not_revived() {
    // 其他错误（连接/协议类）不触发降级，直接失败——不能盲重启
    let f = fake(Cfg {
        statuses: vec![json!({ "key": "k1", "live_sid": SID, "running": true })],
        send_errors: vec![("k1", "本轮生成中：插话通道不支持图片，等本轮结束后再发")],
        ..Default::default()
    });
    assert!(deliver(&f, Some(SID)).is_err());
    assert_eq!(f.ops(), ["statuses", "send"]);
}

// ---------------- 并列设备：谁认得这个会话谁接 ----------------

#[test]
fn tied_devices_pick_the_running_one() {
    let a = fake(Cfg::default());
    let b = fake(Cfg {
        statuses: vec![json!({ "key": "kb", "live_sid": SID, "running": true })],
        ..Default::default()
    });
    let cands = [dev(a.port, "a"), dev(b.port, "b")];
    let out = deliver_with(&cands, "foreign-cwd", RCWD, Some(SID), "继续", &[], &|_| {}).unwrap();
    assert_eq!(out.device.id, "b");
    assert_eq!(out.key.as_deref(), Some("kb"));
    assert_eq!(b.ops(), ["statuses", "send"]);
    // 落选的那台只被问了一次进程表
    assert_eq!(a.ops(), ["statuses"]);
}

#[test]
fn tied_devices_pick_the_one_holding_the_file() {
    // 都没在跑：会话文件在哪台就 resume 哪台（另一台起的话 agent 只能降级成全新会话）
    let a = fake(Cfg { mtime_ago: None, ..Default::default() });
    let b = fake(Cfg::default());
    let cands = [dev(a.port, "a"), dev(b.port, "b")];
    let out = deliver_with(&cands, "foreign-cwd", RCWD, Some(SID), "继续", &[], &|_| {}).unwrap();
    assert_eq!(out.device.id, "b");
    assert_eq!(a.ops(), ["statuses", "session_stat"]);
    assert_eq!(b.ops(), ["statuses", "session_stat", "start", "send"]);
    assert_eq!(b.args_of("start")[0]["resume"], SID);
}

#[test]
fn tied_devices_fall_back_to_first_reachable() {
    // 哪台都没有文件：交给排在前的那台，由 start 的 resumeDropped 兜底
    let a = fake(Cfg { mtime_ago: None, ..Default::default() });
    let b = fake(Cfg { mtime_ago: None, ..Default::default() });
    let cands = [dev(a.port, "a"), dev(b.port, "b")];
    let out = deliver_with(&cands, "foreign-cwd", RCWD, Some(SID), "继续", &[], &|_| {}).unwrap();
    assert_eq!(out.device.id, "a");
    assert!(a.ops().contains(&"start".to_string()));
    assert_eq!(b.ops(), ["statuses", "session_stat"]);
}

#[test]
fn unreachable_devices_report_error() {
    // 全部不可达：报错，不归某台
    let p = dead_port();
    let cands = [dev(p, "a"), dev(dead_port(), "b")];
    let err = deliver_with(&cands, "foreign-cwd", RCWD, Some(SID), "继续", &[], &|_| {}).unwrap_err();
    assert!(err.error.contains("连接"), "{}", err.error);
    assert!(err.device.is_none());
    // 单台不可达：错误里带上设备名，派发记录看得出是发往谁失败
    let err = deliver_with(&[dev(p, "lonely")], "foreign-cwd", RCWD, Some(SID), "继续", &[], &|_| {})
        .unwrap_err();
    assert!(err.error.contains("lonely"), "{}", err.error);
    assert_eq!(err.device.map(|d| d.id), Some("lonely".into()));
}

// ---------------- 外部写入者判定的时钟口径（纯函数） ----------------

fn stat(age: i64, remote_now: bool, skew: i64) -> Value {
    let now = now_ms() + skew;
    let mut st = json!({ "exists": true, "size": 10, "mtime": now - age });
    if remote_now {
        st["now"] = json!(now);
    }
    st
}

#[test]
fn written_window_follows_remote_clock() {
    assert!(written_recently(&stat(14_999, true, 0)));
    assert!(!written_recently(&stat(15_001, true, 0)));
    // 远端时钟快一小时：自报 now 时照样判得准
    assert!(written_recently(&stat(3_000, true, 3_600_000)));
    assert!(!written_recently(&stat(600_000, true, 3_600_000)));
}

#[test]
fn clock_skew_never_blocks_a_normal_resume() {
    // 现网 v5 agent 不自报 now，只能拿本机时钟比远端 mtime：远端时钟快一小时时
    // 一次写入之后 mtime 长期「在未来」——夹容差，绝不把正常续发误拦
    assert!(!written_recently(&stat(600_000, false, 3_600_000)));
    assert!(!written_recently(&stat(3_000, false, 3_600_000)));
    // 无偏差：3s 前写的算在写，10 分钟前的不算
    assert!(written_recently(&stat(3_000, false, 0)));
    assert!(!written_recently(&stat(600_000, false, 0)));
    // 本机时钟快一小时（等价远端慢一小时）：10 分钟前的写入仍是 10 分钟前
    assert!(!written_recently(&stat(600_000, false, -3_600_000)));
}

#[test]
fn missing_stat_or_file_is_not_written() {
    // 探不到文件 / 字段缺失：守卫不拦，由 start 兜底
    assert!(!written_recently(&json!({ "exists": false })));
    assert!(!written_recently(&json!({ "exists": true, "size": 10 })));
    assert_eq!(settle_wait(&json!({ "exists": false })), Duration::from_millis(0));
}

#[test]
fn settle_waits_out_the_rest_of_the_window() {
    assert_eq!(settle_wait(&stat(3_000, true, 0)), Duration::from_millis(12_000));
    assert_eq!(settle_wait(&stat(0, true, 0)), Duration::from_millis(15_000));
    // mtime 略在未来（毫秒取整）：封顶一个窗
    assert_eq!(settle_wait(&stat(-3_000, true, 0)), Duration::from_millis(15_000));
}

#[test]
fn second_sample_must_show_new_writes() {
    let first = json!({ "exists": true, "size": 10, "mtime": 100 });
    assert!(!written_again(&first, &first));
    assert!(!written_again(&first, &json!({ "exists": true, "size": 10, "mtime": 100, "tail_b64": "x" })));
    assert!(written_again(&first, &json!({ "exists": true, "size": 10, "mtime": 101 })));
    assert!(written_again(&first, &json!({ "exists": true, "size": 11, "mtime": 100 })));
    // 文件没了不算新写入
    assert!(!written_again(&first, &json!({ "exists": false })));
}
