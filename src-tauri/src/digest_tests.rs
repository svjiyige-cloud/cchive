//! digest 单测：总结段提取启发式。构造多轮 jsonl 场景验证——
//! 正常总结、中断轮、纯工具轮（进行中）、短收尾、叙述与收尾的区分、
//! 废弃分支不读、代码围栏不计长度、缓存 mtime＋size 口径。

use super::*;

fn mk_line(ty: &str, uuid: &str, parent: Option<&str>, text: &str, side: bool) -> String {
    serde_json::json!({
        "type": ty,
        "uuid": uuid,
        "parentUuid": parent,
        "isSidechain": side,
        "message": { "role": ty, "content": [{ "type": "text", "text": text }] },
    })
    .to_string()
}

/// 带时间戳的行（验证 ts 解析与排序键）
fn mk_line_ts(ty: &str, uuid: &str, parent: Option<&str>, text: &str, ts: &str) -> String {
    serde_json::json!({
        "type": ty,
        "uuid": uuid,
        "parentUuid": parent,
        "isSidechain": false,
        "timestamp": ts,
        "message": { "role": ty, "content": [{ "type": "text", "text": text }] },
    })
    .to_string()
}

/// 工具行（块拆行格式：content 仅一个 tool_use）
fn tool_line(uuid: &str, parent: &str, name: &str) -> String {
    serde_json::json!({
        "type": "assistant",
        "uuid": uuid,
        "parentUuid": parent,
        "isSidechain": false,
        "message": { "role": "assistant", "content": [
            { "type": "tool_use", "id": format!("id-{uuid}"), "name": name, "input": {} },
        ]},
    })
    .to_string()
}

/// 工具结果行（挂在 user 行下）
fn result_line(uuid: &str, parent: &str) -> String {
    serde_json::json!({
        "type": "user",
        "uuid": uuid,
        "parentUuid": parent,
        "isSidechain": false,
        "message": { "role": "user", "content": [
            { "type": "tool_result", "tool_use_id": format!("id-{parent}"), "content": "ok" },
        ]},
    })
    .to_string()
}

fn extract(data: &str) -> Vec<DigestItem> {
    extract_segments(&crate::chatline::parse_lines(data), 0)
}

fn ch(n: usize) -> String {
    "字".repeat(n)
}

/// 多轮会话：每轮各取一段收尾总结（长度达标与结构化两条路径都覆盖）
#[test]
fn multi_turn_summaries() {
    let long1 = format!("## 第一轮结论\n{}\n- 完成扫描\n- 缓存就位", ch(90));
    let long2 = format!("第二轮收尾：{}\n接下来会继续。", ch(210));
    let data = [
        mk_line("user", "u1", None, "任务一", false),
        mk_line("assistant", "t1", Some("u1"), "先想想", false),
        tool_line("tool1", "t1", "Bash"),
        result_line("r1", "tool1"),
        mk_line("assistant", "s1", Some("r1"), &long1, false),
        mk_line("user", "u2", Some("s1"), "任务二", false),
        mk_line("assistant", "s2", Some("u2"), &long2, false),
    ]
    .join("\n");
    let segs = extract(&data);
    assert_eq!(segs.len(), 2, "两轮各一段：{segs:?}");
    assert_eq!((segs[0].turn, segs[0].uuid.as_str()), (1, "s1"));
    assert_eq!((segs[1].turn, segs[1].uuid.as_str()), (2, "s2"));
    assert_eq!(segs[0].reason, "structure");
    assert_eq!(segs[1].reason, "len");
    assert!(segs[0].text.contains("第一轮结论"));
}

/// 中断轮：硬中断后的半截话不算；其后完整回合的总结正常提取
#[test]
fn interrupted_turn_skipped() {
    let half = ch(300); // 够长，但被硬中断砍掉
    let full = format!("重做完成：{}", ch(220));
    let data = [
        mk_line("user", "u1", None, "任务", false),
        mk_line("assistant", "p1", Some("u1"), &half, false),
        mk_line(
            "user",
            "i1",
            Some("p1"),
            "[Request interrupted by user]",
            false,
        ),
        mk_line("user", "u2", Some("i1"), "重做", false),
        mk_line("assistant", "s2", Some("u2"), &full, false),
    ]
    .join("\n");
    let segs = extract(&data);
    assert_eq!(segs.len(), 1, "只有重做回合的总结：{segs:?}");
    assert_eq!(segs[0].uuid, "s2");
    assert_eq!(segs[0].turn, 2);
}

/// 「for tool use」中断变体是工具应答流程，回合继续：收尾总结保留
#[test]
fn interrupt_for_tool_use_keeps_turn() {
    let full = format!("处理完成：{}", ch(230));
    let data = [
        mk_line("user", "u1", None, "任务", false),
        tool_line("tool1", "u1", "Bash"),
        mk_line(
            "user",
            "i1",
            Some("tool1"),
            "[Request interrupted by user for tool use]",
            false,
        ),
        result_line("r1", "i1"),
        mk_line("assistant", "s1", Some("r1"), &full, false),
    ]
    .join("\n");
    let segs = extract(&data);
    assert_eq!(segs.len(), 1, "工具应答中断不杀回合：{segs:?}");
    assert_eq!(segs[0].uuid, "s1");
}

/// 纯工具轮（回合停在工具结果上，总结尚未落盘）与进行中回合：无总结段
#[test]
fn pure_tool_turn_no_summary() {
    let data = [
        mk_line("user", "u1", None, "任务", false),
        tool_line("tool1", "u1", "Read"),
        result_line("r1", "tool1"),
    ]
    .join("\n");
    assert!(extract(&data).is_empty());

    // 工具调用悬空（无结果无文本）同样不算
    let data2 = [
        mk_line("user", "u1", None, "任务", false),
        mk_line("assistant", "t1", Some("u1"), "开始", false),
        tool_line("tool1", "t1", "Bash"),
    ]
    .join("\n");
    assert!(extract(&data2).is_empty());
}

/// 短收尾阈值：不足长度又无结构的不算；长度与结构两条达路径边界精确可验
#[test]
fn short_tail_rejected() {
    let cases: Vec<(String, bool)> = vec![
        (ch(199), false),                               // 纯长度差一个字符
        (ch(200), true),                                // 纯长度达标
        (format!("- 项一\n- 项二\n{}", ch(50)), false), // 结构化但总长不足（６０）
        (format!("- 项一\n- 项二\n{}", ch(70)), true),  // 结构化且恰好 ≥８０
        ("好的，完成了。".to_string(), false),          // 寒暄
        (format!("## 结论\n{}", ch(74)), true),         // 标题结构（恰好 ≥８０）
        (format!("**要点**：{}", ch(73)), true),        // 加粗（恰好 ≥８０）
    ];
    for (i, (text, want)) in cases.iter().enumerate() {
        let data = [
            mk_line("user", "u1", None, "任务", false),
            mk_line("assistant", "s1", Some("u1"), text, false),
        ]
        .join("\n");
        let got = !extract(&data).is_empty();
        assert_eq!(got, *want, "case {i}: {text:.40}…");
    }
}

/// 叙述与收尾的区分：工具调用之前的文本是叙述，收尾取工具之后的那段
#[test]
fn narration_before_tools_not_summary() {
    let narration = ch(150); // 够长但后面还有工具调用
    let summary = format!("全部完成：{}", ch(240));
    let data = [
        mk_line("user", "u1", None, "任务", false),
        mk_line("assistant", "n1", Some("u1"), &narration, false),
        tool_line("tool1", "n1", "Bash"),
        result_line("r1", "tool1"),
        mk_line("assistant", "s1", Some("r1"), &summary, false),
    ]
    .join("\n");
    let segs = extract(&data);
    assert_eq!(segs.len(), 1);
    assert_eq!(segs[0].uuid, "s1");
    assert!(segs[0].text.contains("全部完成"));
}

/// 废弃分支（旧迭代）里的总结不读：只看活跃分支
#[test]
fn stale_branch_excluded() {
    let old = format!("旧版总结：{}", ch(220));
    let s1 = format!("第一轮：{}", ch(220));
    let fin = format!("最终版：{}", ch(220));
    let data = [
        mk_line("user", "u1", None, "任务", false),
        mk_line("assistant", "s1", Some("u1"), &s1, false),
        // 从 s1 分叉的废弃轮次（u2 → 旧总结），主链走向 u3 → 最终总结
        mk_line("user", "u2", Some("s1"), "旧方向", false),
        mk_line("assistant", "sold", Some("u2"), &old, false),
        mk_line("user", "u3", Some("s1"), "新方向", false),
        mk_line("assistant", "sfin", Some("u3"), &fin, false),
    ]
    .join("\n");
    let segs = extract(&data);
    assert_eq!(segs.len(), 2, "废弃分支的 sold 不读：{segs:?}");
    let uuids: Vec<&str> = segs.iter().map(|s| s.uuid.as_str()).collect();
    assert!(uuids.contains(&"s1") && uuids.contains(&"sfin"));
    assert!(!uuids.contains(&"sold"));
}

/// 代码围栏不计长度：纯代码倾倒不算总结，散文＋结构才算
#[test]
fn fenced_code_not_counted() {
    let code_dump = format!("```rust\nfn main() {{}}\n{}\n```", ch(300));
    let data = [
        mk_line("user", "u1", None, "任务", false),
        mk_line("assistant", "c1", Some("u1"), &code_dump, false),
    ]
    .join("\n");
    assert!(extract(&data).is_empty(), "纯代码倾倒不算");

    // 围栏外的散文带结构且达标：算
    let mixed = format!("- {}\n- {}\n```js\n{}\n```", ch(40), ch(40), ch(40));
    let data2 = [
        mk_line("user", "u1", None, "任务", false),
        mk_line("assistant", "c2", Some("u1"), &mixed, false),
    ]
    .join("\n");
    assert_eq!(extract(&data2).len(), 1);
}

/// 标准单行回合格式：content 多块一行（thinking／text／tool_use 同行），
/// 收尾是纯 text 行——叙述（同行带 tool_use）被正确排除
#[test]
fn single_line_turn_format() {
    let turn_mid = serde_json::json!({
        "type": "assistant",
        "uuid": "a1",
        "parentUuid": "u1",
        "isSidechain": false,
        "message": { "role": "assistant", "content": [
            { "type": "thinking", "thinking": "想" },
            { "type": "text", "text": ch(300) },
            { "type": "tool_use", "id": "t1", "name": "Edit", "input": {} },
        ]},
    })
    .to_string();
    let summary = format!("完成：{}", ch(220));
    let data = [
        mk_line("user", "u1", None, "改一下", false),
        turn_mid,
        result_line("r1", "a1"),
        mk_line("assistant", "a2", Some("r1"), &summary, false),
    ]
    .join("\n");
    let segs = extract(&data);
    assert_eq!(segs.len(), 1);
    assert_eq!(segs[0].uuid, "a2");
}

/// 连续纯文本行（块拆行格式的收尾被拆开）：合并成一段
#[test]
fn consecutive_text_lines_merge() {
    let part1 = format!("完成情况：{}", ch(120));
    let part2 = format!("\n后续计划：{}", ch(120));
    let data = [
        mk_line("user", "u1", None, "任务", false),
        mk_line("assistant", "p1", Some("u1"), &part1, false),
        mk_line("assistant", "p2", Some("p1"), &part2, false),
    ]
    .join("\n");
    let segs = extract(&data);
    assert_eq!(segs.len(), 1, "连续文本合并为一段：{segs:?}");
    assert!(segs[0].text.contains("完成情况") && segs[0].text.contains("后续计划"));
    assert_eq!(segs[0].uuid, "p1", "段定位取收尾首行");
}

/// API 报错行（assistant 纯文本但 isApiErrorMessage）不是总结
#[test]
fn api_error_line_skipped() {
    let err = serde_json::json!({
        "type": "assistant",
        "uuid": "e1",
        "parentUuid": "u1",
        "isSidechain": false,
        "isApiErrorMessage": true,
        "message": { "role": "assistant", "content": [
            { "type": "text", "text": ch(300) },
        ]},
    })
    .to_string();
    let data = [mk_line("user", "u1", None, "任务", false), err].join("\n");
    assert!(extract(&data).is_empty());
}

/// 后台任务通知与 meta 行不破坏回合状态（总结之后的 task-notification 不吞掉它）
#[test]
fn task_notice_after_summary_keeps_it() {
    let summary = format!("完成：{}", ch(220));
    let notice = "<task-notification>\n<task-id>t1</task-id>\n<summary>Agent \"x\" finished</summary>\n</task-notification>";
    let data = [
        mk_line("user", "u1", None, "任务", false),
        mk_line("assistant", "s1", Some("u1"), &summary, false),
        mk_line("user", "n1", Some("s1"), notice, false),
    ]
    .join("\n");
    let segs = extract(&data);
    assert_eq!(segs.len(), 1);
    assert_eq!(segs[0].uuid, "s1");
}

/// 时间戳解析与排序键：消息 ts 优先，缺失时回会话 mtime
#[test]
fn ts_unix_parsed_and_fallback() {
    let data = [
        mk_line_ts("user", "u1", None, "任务", "2026-10-09T10:00:00.000Z"),
        mk_line_ts(
            "assistant",
            "s1",
            Some("u1"),
            &ch(220),
            "2026-10-09T12:50:33.123Z",
        ),
    ]
    .join("\n");
    let segs = extract(&data);
    assert_eq!(segs[0].ts_unix, 1_791_550_233);
    assert_eq!(segs[0].ts.as_deref(), Some("2026-10-09T12:50:33.123Z"));

    // 无时间戳：回 fallback（会话 mtime）
    let data2 = [
        mk_line("user", "u1", None, "任务", false),
        mk_line("assistant", "s1", Some("u1"), &ch(220), false),
    ]
    .join("\n");
    let segs2 = extract_segments(&crate::chatline::parse_lines(&data2), 1_700_000_000);
    assert_eq!(segs2[0].ts_unix, 1_700_000_000);
    assert_eq!(segs2[0].ts, None);
}

/// parse_iso_unix 边界：纪元零点、闰年二月、非法输入
#[test]
fn parse_iso_unix_edges() {
    assert_eq!(parse_iso_unix("1970-01-01T00:00:00Z"), Some(0));
    assert_eq!(
        parse_iso_unix("2025-01-02T03:04:05.999Z"),
        Some(1_735_787_045)
    );
    assert_eq!(parse_iso_unix("2024-02-29T00:00:00Z"), Some(1_709_164_800));
    assert_eq!(parse_iso_unix("not a date"), None);
    assert_eq!(parse_iso_unix("2026-13-01T00:00:00Z"), None, "月份越界");
    assert_eq!(parse_iso_unix(""), None);
}

/// 文件级提取＋缓存口径：mtime＋size 未变直接回缓存；变化后重提取
#[test]
fn digest_for_file_cache_invalidation() {
    let dir = std::env::temp_dir().join(format!("cchive-digest-{}-a", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("s.jsonl");
    let mk = |txt: &str| {
        [
            mk_line("user", "u1", None, "任务", false),
            mk_line("assistant", "s1", Some("u1"), txt, false),
        ]
        .join("\n")
    };
    std::fs::write(&f, mk(&ch(220))).unwrap();
    let md = std::fs::metadata(&f).unwrap();
    let mtime = md
        .modified()
        .unwrap()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let items = digest_for_file(&f, mtime, md.len(), 0);
    assert_eq!(items.len(), 1);
    // 缓存命中：同 mtime＋size 直接回缓存条目
    let again = digest_for_file(&f, mtime, md.len(), 0);
    assert_eq!(again.len(), 1);
    let key = f.to_string_lossy().into_owned();
    {
        let st = digest_cache().lock().unwrap();
        assert!(st.data.contains_key(&key), "提取结果已入缓存");
    }
    // size 变化（内容追加）→ 缓存失效重提取：短收尾不再产出
    std::fs::write(&f, mk("好的")).unwrap();
    let md2 = std::fs::metadata(&f).unwrap();
    let mtime2 = md2
        .modified()
        .unwrap()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let items2 = digest_for_file(&f, mtime2, md2.len(), 0);
    assert!(items2.is_empty(), "size 变化后重提取：{items2:?}");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// summary_reason 直接验证（启发式的对外口径快照）
#[test]
fn summary_reason_rules() {
    assert_eq!(summary_reason(&ch(500)), Some("len"));
    assert_eq!(
        summary_reason(&format!("## 报告\n{}", ch(100))),
        Some("structure")
    );
    assert_eq!(summary_reason(&ch(30)), None);
    assert_eq!(summary_reason(""), None);
    assert_eq!(
        summary_reason(&format!("1. 步骤一\n2. 步骤二\n{}", ch(70))),
        Some("structure")
    );
}
