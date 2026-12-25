//! store 单测：标题净化、cc 私有目录过滤。

use super::*;

#[test]
fn clean_title() {
    assert_eq!(
        clean_first_user("<bash-input>ls</bash-input>").as_deref(),
        Some("$ ls")
    );
    assert_eq!(clean_first_user("<command-name>/init</command-name>"), None);
    assert!(
        clean_first_user("  <pasted_content id=\"x\">  curl https://a.com\nmore")
            .unwrap()
            .starts_with("[粘贴] curl")
    );
}

#[test]
fn cc_private_cwd_filter() {
    for p in [
        "/private/tmp/claude-501/-Users-Apple--p-projects-cchive/abc",
        "/tmp/claude-501/x",
        "/tmp/claude-x/",
    ] {
        assert!(is_cc_private_cwd(p), "{p} 应判 cc 私有目录");
    }
    for p in [
        "/Users/user/.p/projects/cchive",
        "/tmp/other",
        "/private/tmp/claude", // claude 本体（无 -<uid> 后缀）不是 cc 工作目录
        "/tmp",
    ] {
        assert!(!is_cc_private_cwd(p), "{p} 不应过滤");
    }
}

#[test]
fn route_judge_recognition() {
    use std::path::Path;
    // 行内 cwd 命中判定目录
    assert!(is_route_judge(
        Path::new("/x/-home-ubuntu-collector-router/abc.jsonl"),
        ROUTE_JUDGE_CWD
    ));
    assert!(is_route_judge(
        Path::new("/x/whatever/abc.jsonl"),
        "/home/user/collector-router/"
    ));
    // 派发出去干活的任务会话不是判定会话（同一个 hosta，但 cwd 是项目目录）
    assert!(!is_route_judge(
        Path::new("/x/-home-ubuntu-projects-unified-collector/a.jsonl"),
        "/home/user/projects/unified-collector"
    ));
    // cwd 缺失时按文件所在桶兜底
    assert!(is_route_judge(
        Path::new("/x/-home-ubuntu-collector-router/abc.jsonl"),
        ""
    ));
    assert!(!is_route_judge(
        Path::new("/x/-Users-Apple--p-projects-cchive/abc.jsonl"),
        ""
    ));
}

#[test]
fn parse_meta_marks_judge_session() {
    let dir = std::env::temp_dir().join(format!("cchive-judge-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("aaaa-bbbb.jsonl");
    let lines = [
        r#"{"type":"user","cwd":"/home/user/collector-router","message":{"role":"user","content":[{"type":"text","text":"你是 Collector 的「路由判定器」。唯一职责：判断每条条目属于哪个项目，输出 JSON。"}]}}"#,
        r#"{"type":"ai-title","aiTitle":"路由判定 2026-10-26 00:52"}"#,
    ];
    std::fs::write(&f, lines.join("\n")).unwrap();
    let m = parse_meta(&f, u64::MAX);
    assert!(m.judge);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn route_dispatch_recognition() {
    // 派发任务书首行前缀（与 unified-collector taskbook 模板对齐）
    assert!(is_route_dispatch(Some(
        "【路由派发】cchive｜路由派发会话专属图标标识\n条目：collector_xxx"
    )));
    // 首部空白不影响判定
    assert!(is_route_dispatch(Some("  【路由派发】unified-collector｜修复 x")));
    // 判定器自身的开场白不是任务书
    assert!(!is_route_dispatch(Some("你是 Collector 的「路由判定器」")));
    // 普通用户消息、空值都不算
    assert!(!is_route_dispatch(Some("帮我看看侧栏图标")));
    assert!(!is_route_dispatch(None));
}

#[test]
fn dispatch_title_prefix_stripped() {
    // 剥前缀只影响显示；不带前缀的原样返回
    assert_eq!(
        strip_dispatch_prefix("【路由派发】cchive｜修 x\n条目：collector_1"),
        "cchive｜修 x\n条目：collector_1"
    );
    assert_eq!(strip_dispatch_prefix("  【路由派发】a｜b"), "a｜b");
    assert_eq!(strip_dispatch_prefix("帮我看看侧栏图标"), "帮我看看侧栏图标");
    // 前缀剥掉后标题短了：让要点能进 80 字窗口（前缀本身占 5 字）
    assert_eq!(
        trunc_title(strip_dispatch_prefix("【路由派发】cchive｜一句话要点"), 80),
        "cchive｜一句话要点"
    );
    // 任务书显示标题：剥前缀 + 只留首行（条目/目标项目等元信息不进标题）
    assert_eq!(
        dispatch_title("【路由派发】cchive｜修 x\n条目：collector_1\n目标项目：cchive"),
        Some("cchive｜修 x")
    );
    assert_eq!(
        dispatch_title("【路由派发】   "),
        None,
        "前缀后无内容则回落全文剥前缀"
    );
    assert_eq!(dispatch_title("普通消息\n第二行"), None);
}

#[test]
fn parse_meta_marks_dispatch_session() {
    let dir = std::env::temp_dir().join(format!("cchive-dispatch-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("cccc-dddd.jsonl");
    let lines = [
        r#"{"type":"queue-operation","operation":"enqueue"}"#,
        r#"{"type":"user","cwd":"/Users/user/.p/projects/cchive","message":{"role":"user","content":[{"type":"text","text":"【路由派发】cchive｜路由派发会话专属图标标识\n—— 处理约定 ——\n1. 先定位再动手"}]}}"#,
        r#"{"type":"ai-title","aiTitle":"CChive 路由派发会话图标"}"#,
    ];
    std::fs::write(&f, lines.join("\n")).unwrap();
    let m = parse_meta(&f, u64::MAX);
    assert!(m.dispatch, "首条消息是派发任务书 → dispatch");
    assert!(!m.judge, "派发会话不是判定会话");
    assert_eq!(
        m.title, "CChive 路由派发会话图标",
        "有 ai-title 时标题取 ai-title（本身不含前缀）"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn parse_meta_dispatch_title_without_ai_title() {
    // 真实形态：headless 派发会话没有 ai-title，标题回落到首条用户消息——
    // 这里必须剥掉【路由派发】前缀，任务书正文（初始 prompt）原样不动
    let dir = std::env::temp_dir().join(format!("cchive-dispatch-title-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("eeee-ffff.jsonl");
    let lines = [
        r#"{"type":"user","cwd":"/Users/user/.p/projects/cchive","message":{"role":"user","content":[{"type":"text","text":"【路由派发】会话标题剥路由派发前缀\n条目：collector_1c4a7e9c"}]}}"#,
    ];
    std::fs::write(&f, lines.join("\n")).unwrap();
    let m = parse_meta(&f, u64::MAX);
    assert!(m.dispatch);
    assert_eq!(m.title, "会话标题剥路由派发前缀", "标题只取任务书首行");
    assert!(!m.title.contains(ROUTE_DISPATCH_PREFIX), "显示标题不带派发前缀");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn parse_meta_marks_system_session() {
    // 系统会话判据＝显示标题以 `【` 开头（任务书首行前缀约定）：
    // 【定时任务】/【统筹 Agent 发版指令】/【通知续做】等各自动化体系自定
    let dir = std::env::temp_dir().join(format!("cchive-system-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // 定时任务（无 ai-title，标题回落首条用户消息）
    let f = dir.join("5555-6666.jsonl");
    let lines = [
        r#"{"type":"user","cwd":"/Users/user/.p/projects/ul-mirror","message":{"role":"user","content":[{"type":"text","text":"【定时任务】每日镜像日志巡检（00:00）\n条目：collector_693dc0cb"}]}}"#,
    ];
    std::fs::write(&f, lines.join("\n")).unwrap();
    let m = parse_meta(&f, u64::MAX);
    assert!(m.system, "【定时任务】任务书首行 → system");
    // 统筹发版指令
    let f2 = dir.join("7777-8888.jsonl");
    let lines2 = [
        r#"{"type":"user","cwd":"/Users/user/.p/projects/unified-collector","message":{"role":"user","content":[{"type":"text","text":"【统筹 Agent 发版指令】unified-collector beta 发版（自动把握时机）\n背景：项目持续交付中"}]}}"#,
    ];
    std::fs::write(&f2, lines2.join("\n")).unwrap();
    let m2 = parse_meta(&f2, u64::MAX);
    assert!(m2.system, "【统筹 Agent 发版指令】→ system");
    // 普通用户手写消息不以【开头 → 不是系统会话
    let f3 = dir.join("9999-aaaa.jsonl");
    let lines3 = [
        r#"{"type":"user","cwd":"/Users/user/.p/projects/cchive","message":{"role":"user","content":[{"type":"text","text":"帮我看看侧栏图标"}]}}"#,
    ];
    std::fs::write(&f3, lines3.join("\n")).unwrap();
    let m3 = parse_meta(&f3, u64::MAX);
    assert!(!m3.system, "普通手写会话不误伤");
    // 派发会话：显示标题已剥【路由派发】前缀，system 不重判（dispatch 已覆盖）
    let f4 = dir.join("bbbb-cccc.jsonl");
    let lines4 = [
        r#"{"type":"user","cwd":"/Users/user/.p/projects/cchive","message":{"role":"user","content":[{"type":"text","text":"【路由派发】cchive｜修 x\n条目：collector_1"}]}}"#,
    ];
    std::fs::write(&f4, lines4.join("\n")).unwrap();
    let m4 = parse_meta(&f4, u64::MAX);
    assert!(m4.dispatch && !m4.system, "路由派发走 dispatch，system 不重");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn parse_meta_marks_external_session() {
    // 外部打开判据：首条真用户输入行的 entrypoint（cli＝终端交互式；
    // sdk-cli＝本应用/sdk headless 拉起）。实测形态 2026-11-12（cc 2.1.322）
    let dir = std::env::temp_dir().join(format!("cchive-ext-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    // 终端交互式（ghostty 里 p 命令）：entrypoint=cli + promptSource=typed
    let f = dir.join("1111-2222.jsonl");
    let lines = [
        r#"{"type":"user","cwd":"/Users/user/.p/projects/timetap","entrypoint":"cli","promptSource":"typed","turnOrigin":"human","userType":"external","message":{"role":"user","content":[{"type":"text","text":"帮我看下页面布局"}]}}"#,
    ];
    std::fs::write(&f, lines.join("\n")).unwrap();
    let m = parse_meta(&f, u64::MAX);
    assert!(m.external, "终端交互式会话 → external");
    // cchive/sdk headless：entrypoint=sdk-cli
    let f2 = dir.join("3333-4444.jsonl");
    let lines2 = [
        r#"{"type":"user","cwd":"/Users/user/.p/projects/cchive","entrypoint":"sdk-cli","promptSource":"sdk","turnOrigin":"sdk","userType":"external","message":{"role":"user","content":[{"type":"text","text":"【路由派发】cchive｜测试"}]}}"#,
    ];
    std::fs::write(&f2, lines2.join("\n")).unwrap();
    let m2 = parse_meta(&f2, u64::MAX);
    assert!(!m2.external, "sdk headless 会话不是外部打开");
    // 老会话无 entrypoint 字段：判 false（宁可漏标不误标）
    let f3 = dir.join("5555-6666.jsonl");
    let lines3 = [
        r#"{"type":"user","cwd":"/x","message":{"role":"user","content":[{"type":"text","text":"旧版本会话"}]}}"#,
    ];
    std::fs::write(&f3, lines3.join("\n")).unwrap();
    let m3 = parse_meta(&f3, u64::MAX);
    assert!(!m3.external);
    // tool_result 回写行不参与判定（它带 entrypoint 也不算——真用户输入行才算）
    let f4 = dir.join("7777-8888.jsonl");
    let lines4 = [
        r#"{"type":"user","cwd":"/x","entrypoint":"cli","message":{"role":"user","content":[{"type":"tool_result","content":"ok"}]}}"#,
        r#"{"type":"user","cwd":"/x","entrypoint":"sdk-cli","message":{"role":"user","content":[{"type":"text","text":"真正的首条输入"}]}}"#,
    ];
    std::fs::write(&f4, lines4.join("\n")).unwrap();
    let m4 = parse_meta(&f4, u64::MAX);
    assert!(!m4.external, "tool_result 行的 entrypoint 不参与判定");
    let _ = std::fs::remove_dir_all(&dir);
}
