//! chatline 单测：行 → 消息的转换口径（块序、并回、usage、queued 渲染）。
//! 转换原语在本模块，端到端经 read_session 验证（全量读与增量 follow 共用
//! 同一套转换，锁一处口径即锁两处）。

use super::*;
use crate::blocks::content_to_blocks;
use crate::chatlog::read_session_inner;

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

/// 工具行构造:content 仅一个 tool_use(fork 每块一行格式的工具行)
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

/// 工具结果行:挂在 user 行下(fork 与标准格式共用)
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

/// fork 格式回归:一个回合按块拆行(thinking/text/tool_use 各自成行,靠 parentUuid 串链),
/// 回合完成态的末条必须是 assistant 总结——不被 tool_result 并回挤掉、不与相邻消息错位。
/// 现场样本:f7e04f64(2026-10-09)重启加载后末条总结消失的排查结论锁行为。
#[test]
fn read_tail_summary_survives_block_per_line() {
    let data = [
        mk_line("user", "u1", None, "任务", false),
        mk_line("assistant", "t1", Some("u1"), "思考", false),
        mk_line("assistant", "a1", Some("t1"), "说明", false),
        tool_line("tool1", "a1", "Bash"),
        result_line("r1", "tool1"),
        mk_line("assistant", "s1", Some("r1"), "最终总结", false),
    ]
    .join("\n");
    let dir = std::env::temp_dir().join(format!("cchive-tail-{}-a", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("s.jsonl");
    std::fs::write(&f, &data).unwrap();
    let msgs = read_session_inner(f.to_string_lossy().into_owned()).unwrap();
    std::fs::remove_dir_all(&dir).unwrap();

    let last = msgs.last().expect("非空");
    assert_eq!(last.role, "assistant", "末条角色");
    assert_eq!(last.uuid, "s1", "末条必须是总结行本身");
    assert_eq!(last.blocks.len(), 1);
    assert_eq!(last.blocks[0].kind, "text");
    // tool_result 并回 tool_use 所在消息,不产生「你 / 工具输出」尾巴
    let tool_msg = msgs.iter().find(|m| m.uuid == "tool1").expect("工具行");
    assert!(
        tool_msg.blocks.iter().any(|b| b.kind == "tool_result"),
        "result 应并回工具消息"
    );
}

/// fork 格式:回合进行中(jsonl 末行是 tool_result,总结尚未落盘)——末条如实是工具输出,
/// 上一回合的总结仍在链上可见(不被活跃分支回溯丢弃)
#[test]
fn read_in_progress_turn_keeps_earlier_summary() {
    let data = [
        mk_line("user", "u1", None, "任务一", false),
        mk_line("assistant", "s1", Some("u1"), "上一回合总结", false),
        mk_line("user", "u2", Some("s1"), "任务二", false),
        mk_line("assistant", "t2", Some("u2"), "思考", false),
        tool_line("tool2", "t2", "Read"),
        result_line("r2", "tool2"),
    ]
    .join("\n");
    let dir = std::env::temp_dir().join(format!("cchive-tail-{}-b", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("s.jsonl");
    std::fs::write(&f, &data).unwrap();
    let msgs = read_session_inner(f.to_string_lossy().into_owned()).unwrap();
    std::fs::remove_dir_all(&dir).unwrap();

    // 进行中的末条 = 工具消息(含并回的 result)——数据如此,如实展示
    let last = msgs.last().unwrap();
    assert_eq!(last.uuid, "tool2");
    assert_eq!(last.blocks.last().unwrap().kind, "tool_result");
    // 上一回合总结没有被丢
    assert!(msgs.iter().any(|m| m.uuid == "s1"
        && m.blocks
            .iter()
            .any(|b| b.kind == "text" && b.text.as_deref() == Some("上一回合总结"))));
}

/// 标准格式回归:一个回合一行(content 多块),tool_result 挂 user 行。
/// 末条回合总结 + result 并回同一消息的口径
#[test]
fn read_tail_summary_survives_single_line_turn() {
    let turn = serde_json::json!({
        "type": "assistant",
        "uuid": "a9",
        "parentUuid": "r8",
        "isSidechain": false,
        "message": { "role": "assistant", "content": [
            { "type": "thinking", "thinking": "想" },
            { "type": "text", "text": "总结收尾" },
            { "type": "tool_use", "id": "t9", "name": "Edit", "input": {} },
        ]},
    })
    .to_string();
    let data = [
        mk_line("user", "u8", None, "改一下", false),
        tool_line("a8", "u8", "Bash"),
        result_line("r8", "a8"),
        turn,
    ]
    .join("\n");
    let dir = std::env::temp_dir().join(format!("cchive-tail-{}-c", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("s.jsonl");
    std::fs::write(&f, &data).unwrap();
    let msgs = read_session_inner(f.to_string_lossy().into_owned()).unwrap();
    std::fs::remove_dir_all(&dir).unwrap();

    let last = msgs.last().unwrap();
    assert_eq!(last.uuid, "a9");
    // thinking/text/tool_use 三块齐全,末块序 = [thinking, text, tool_use]
    let kinds: Vec<&str> = last.blocks.iter().map(|b| b.kind).collect();
    assert_eq!(kinds, vec!["thinking", "text", "tool_use"]);
}

/// 生成中插入的消息：旧版 cc 消费时只落 queued_command attachment 行（无独立
/// user 行；2.1.311 起消费落独立 user 行）——读取时上屏为普通 user 消息
/// （queued 徽标不挂：jsonl 里看得到的插话都已被消费，挂了会误导「还能撤」）；
/// 挂载点不在活跃链上的插入（旧分支）不显示
#[test]
fn queued_command_renders_on_active_branch() {
    let queued_line = |uuid: &str, parent: &str, text: &str| {
        serde_json::json!({
            "type": "attachment",
            "uuid": uuid,
            "parentUuid": parent,
            "timestamp": "2026-10-12T02:17:33.389Z",
            "attachment": {
                "type": "queued_command",
                "prompt": [{ "type": "text", "text": text }],
            },
        })
        .to_string()
    };
    let data = [
        mk_line("user", "u1", None, "第一条", false),
        mk_line("assistant", "a1", Some("u1"), "回复一", false),
        // 旧分支（rewind 抛弃的岔路）及其上的插入：都不显示
        mk_line("user", "old-u", Some("a1"), "旧分支", false),
        queued_line("q2", "old-u", "旧分支的插入"),
        // 主链继续，leaf 在最后 → 回溯 u1→a1→a2→new-u
        mk_line("assistant", "a2", Some("a1"), "回复二", false),
        queued_line("q1", "a1", "生成中插入的话"),
        mk_line("user", "new-u", Some("a2"), "继续", false),
    ]
    .join("\n");
    let dir =
        crate::store::projects_root().join(format!("-cchive-queued-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("s.jsonl");
    std::fs::write(&f, &data).unwrap();
    let msgs = read_session_inner(f.to_string_lossy().into_owned()).unwrap();
    std::fs::remove_dir_all(&dir).unwrap();

    let ins: Vec<&ChatMessage> = msgs.iter().filter(|m| m.uuid == "q1").collect();
    assert_eq!(ins.len(), 1, "只有活跃分支上的插入上屏");
    assert_eq!(ins[0].role, "user");
    assert_eq!(ins[0].blocks[0].text.as_deref(), Some("生成中插入的话"));
    // 已消费的插入不挂 queued（撤回入口凭它判定，jsonl 口径恒已消费）
    assert!(ins[0].queued.is_none());
    // 位置：按行序插在 a2 之后（attachment 挂 a1，但行序落在 a2 与 new-u 之间）
    let idx = msgs.iter().position(|m| m.uuid == "q1").unwrap();
    assert_eq!(msgs[idx - 1].uuid, "a2");
    assert_eq!(msgs[idx + 1].uuid, "new-u");
    // 全部消息 queued 为 None（前端不渲染标记）
    assert!(msgs.iter().all(|m| m.queued.is_none()));
}

/// assistant 轮 usage 合计上屏（input+output+cache 读/建）；无 usage 行为 None
#[test]
fn usage_tokens_summed_per_assistant_turn() {
    let with_usage = serde_json::json!({
        "type": "assistant",
        "uuid": "a1",
        "parentUuid": "u1",
        "isSidechain": false,
        "message": {
            "role": "assistant",
            "content": [{ "type": "text", "text": "回复" }],
            "usage": {
                "input_tokens": 100,
                "output_tokens": 40,
                "cache_creation_input_tokens": 7,
                "cache_read_input_tokens": 953,
            },
        },
    })
    .to_string();
    let data = [
        mk_line("user", "u1", None, "问", false),
        with_usage,
        mk_line("user", "u2", Some("a1"), "再问", false),
        mk_line("assistant", "a2", Some("u2"), "旧版行无 usage", false),
    ]
    .join("\n");
    let dir =
        crate::store::projects_root().join(format!("-cchive-usage-test-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("s.jsonl");
    std::fs::write(&f, &data).unwrap();
    let msgs = read_session_inner(f.to_string_lossy().into_owned()).unwrap();
    std::fs::remove_dir_all(&dir).unwrap();

    let a1 = msgs.iter().find(|m| m.uuid == "a1").unwrap();
    assert_eq!(a1.tokens, Some(100 + 40 + 7 + 953));
    let a2 = msgs.iter().find(|m| m.uuid == "a2").unwrap();
    assert_eq!(a2.tokens, None);
    let u1 = msgs.iter().find(|m| m.uuid == "u1").unwrap();
    assert_eq!(u1.tokens, None);
}

/// tool_use 的 input 超长截断（与 tool_result 同款 8000 字符 + 省略标记）
#[test]
fn tool_use_input_truncated() {
    let big = "x".repeat(9000);
    let content = serde_json::json!([
        { "type": "tool_use", "name": "Write", "input": { "content": big } }
    ]);
    let blocks = content_to_blocks(&content);
    assert_eq!(blocks.len(), 1);
    let input = blocks[0].input.as_ref().unwrap();
    assert!(input.chars().count() <= 8000 + 20);
    assert!(input.contains("已截断"));
}
