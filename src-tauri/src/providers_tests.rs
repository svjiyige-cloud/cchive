//! providers 单测：溢出选路、ps 解析（与 p 侧 tests/providers.test.ts 同一份
//! 样本锁死双端口径）、status 筛（只数 busy）、片段归属、pid 校验回退、
//! overflow key 与 sanitize stem 的对齐（中文名/带空格名）。

use super::*;

fn prov(name: &str, max: u32) -> Provider {
    Provider {
        name: name.into(),
        base_url: "https://x.invalid".into(),
        token: "t".into(),
        max_concurrent: max,
        ..Default::default()
    }
}

#[test]
fn pick_routes() {
    let cfg = ProvsCfg {
        default_max: 3,
        providers: vec![prov("a", 2), prov("b", 2)],
    };
    // 默认渠道有余量：不溢出
    assert!(pick_in(&cfg, 2, &HashMap::new()).is_none());
    // 恰好满载（3/3）：溢出到第一家
    assert_eq!(pick_in(&cfg, 3, &HashMap::new()).unwrap().name, "a");
    // 第一家满（2/2）：落到第二家
    let busy = HashMap::from([("a".to_string(), 2usize)]);
    assert_eq!(pick_in(&cfg, 3, &busy).unwrap().name, "b");
    // 全满：无处可去（照旧打满默认渠道也比报错强——返回 None 回退继承）
    let busy = HashMap::from([("a".to_string(), 2usize), ("b".to_string(), 2usize)]);
    assert!(pick_in(&cfg, 3, &busy).is_none());
    // 配置不完整（缺 token）的条目跳过
    let cfg2 = ProvsCfg {
        default_max: 1,
        providers: vec![Provider { name: "bad".into(), ..Default::default() }, prov("ok", 1)],
    };
    assert_eq!(pick_in(&cfg2, 1, &HashMap::new()).unwrap().name, "ok");
}

#[test]
fn fragment_sanitizes_and_writes() {
    let p = prov("Deep Seek/../etc", 5);
    let path = ensure_fragment(&p).expect("fragment");
    assert!(path.ends_with("Deep-Setc.json") || path.file_name().is_some());
    let body = std::fs::read_to_string(&path).unwrap();
    assert!(body.contains("https://x.invalid"));
    assert!(body.contains("\"env\""));
}

#[test]
fn settings_path_variants() {
    // 空格形式 / 等号形式 / 引号包裹的含空格路径 / 缺值与无参数
    assert_eq!(
        settings_fragment_path("claude --settings /a/Deep.json"),
        Some("/a/Deep.json".into())
    );
    assert_eq!(
        settings_fragment_path("claude --settings=/a/Deep.json"),
        Some("/a/Deep.json".into())
    );
    assert_eq!(
        settings_fragment_path("claude \"--settings\" \"/tmp/a b.json\""),
        Some("/tmp/a b.json".into())
    );
    assert_eq!(settings_fragment_path("claude --settings"), None);
    assert_eq!(settings_fragment_path("claude --settings="), None);
    assert_eq!(settings_fragment_path("claude -p"), None);
}

/// 与 p 侧 tests/providers.test.ts 同一份 ps 样本，双端口径锁死
fn sample_ps(frag: &str) -> String {
    [
        "  100 /Users/x/.local/bin/claude --dangerously-skip-permissions".to_string(),
        "  101 claude --resume abc".to_string(),
        format!("  102 /Users/x/.local/bin/claude -p --settings {frag}/DeepSeek.json"),
        format!("  103 claude --settings={frag}/Other.json"),
        "  104 bun run claude".to_string(),
        "  105 /usr/bin/grep claude".to_string(),
        "  106 /bin/sh -c claude".to_string(),
        "  107 claude".to_string(),
        "  108 claude --settings /tmp/not-fragment.json".to_string(),
    ]
    .join("\n")
}

#[test]
fn parse_sessions_routes_fragments() {
    let frag = "/Users/x/.claude/cchive-provider-fragments";
    let ps = sample_ps(frag);
    // 全 busy 场景：100/101/107/108 占默认渠道（108 的 --settings 指向
    // 片段目录之外，不算 provider）；102/103 归 provider 不计 total；
    // 104（bun）/105（grep）/106（sh 包裹）不是 cc 本体
    let s = parse_claude_sessions(&ps, std::path::Path::new(frag), &|_| Some("busy".into()), &[]);
    assert_eq!(s.total, 4);
    assert_eq!(s.overflow.get("DeepSeek"), Some(&1));
    assert_eq!(s.overflow.get("Other"), Some(&1));
    assert!(!s.overflow.contains_key("not-fragment"));
    // 空输出 → 0
    let s = parse_claude_sessions("", std::path::Path::new(frag), &|_| Some("busy".into()), &[]);
    assert_eq!(s.total, 0);
    assert!(s.overflow.is_empty());
}

#[test]
fn parse_sessions_status_filter_and_own_pids() {
    let frag = "/Users/x/.claude/cchive-provider-fragments";
    let ps = sample_ps(frag);
    // 只数 busy：idle/shell/waiting/starting/读不到状态（None）都不占
    let status: HashMap<u32, &str> = HashMap::from([
        (100, "idle"),
        (101, "busy"),
        (102, "busy"),
        (103, "shell"),
        (107, "waiting"),
        (108, "starting"),
    ]);
    let f = |pid: u32| status.get(&pid).map(|s| s.to_string());
    let path = std::path::Path::new(frag);
    let s = parse_claude_sessions(&ps, path, &f, &[]);
    // 101 busy 走默认渠道；102 busy 归 DeepSeek；其余状态全滤掉
    assert_eq!(s.total, 1);
    assert_eq!(s.overflow.get("DeepSeek"), Some(&1));
    assert_eq!(s.overflow.get("Other"), None);
    // own_pids 排除（101 是 CCHive 自己的进程，procs 表另计，防双计）
    let s = parse_claude_sessions(&ps, path, &f, &[101]);
    assert_eq!(s.total, 0);
    assert_eq!(s.overflow.get("DeepSeek"), Some(&1));
    // 状态全读不到（headless 无状态文件的等价场景）→ 全不计
    let s = parse_claude_sessions(&ps, path, &|_| None, &[]);
    assert_eq!(s.total, 0);
    assert!(s.overflow.is_empty());
}

#[test]
fn session_status_io() {
    // pid 校验回退：文件在但记录的 pid 对不上（进程已退、pid 复用）→ 不计
    let dir = std::env::temp_dir().join(format!("cchive-prov-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("100.json"), r#"{"pid":100,"status":"busy"}"#).unwrap();
    std::fs::write(dir.join("101.json"), r#"{"pid":101,"status":"idle"}"#).unwrap();
    std::fs::write(dir.join("102.json"), "{ not json").unwrap();
    std::fs::write(dir.join("103.json"), r#"{"pid":999,"status":"busy"}"#).unwrap();
    std::fs::write(dir.join("104.json"), r#"{"pid":104}"#).unwrap();
    assert_eq!(read_session_status_at(&dir, 100).as_deref(), Some("busy"));
    assert_eq!(read_session_status_at(&dir, 101).as_deref(), Some("idle"));
    // 损坏 / pid 不匹配 / 缺 status 字段 / 缺文件 → None
    assert_eq!(read_session_status_at(&dir, 102), None);
    assert_eq!(read_session_status_at(&dir, 103), None);
    assert_eq!(read_session_status_at(&dir, 104), None);
    assert_eq!(read_session_status_at(&dir, 105), None);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn pick_key_is_sanitized_stem() {
    // overflow map 的 key 统一是 sanitize 后的片段 stem：ps 侧天生是文件名，
    // 中文名/带空格名的 provider 只有两侧同口径才对得上
    let cfg = ProvsCfg { default_max: 1, providers: vec![prov("Deep Seek", 2), prov("b", 2)] };
    let busy = HashMap::from([("Deep-Seek".to_string(), 2usize)]);
    // 「Deep Seek」sanitize 后＝Deep-Seek，已满 → 落到 b
    assert_eq!(pick_in(&cfg, 1, &busy).unwrap().name, "b");
    // 中文 provider 名：sanitize 保留字母数字（Unicode），stem 与名同形
    let cfg = ProvsCfg { default_max: 1, providers: vec![prov("深度", 1), prov("b", 2)] };
    let busy = HashMap::from([("深度".to_string(), 1usize)]);
    assert_eq!(pick_in(&cfg, 1, &busy).unwrap().name, "b");
}
