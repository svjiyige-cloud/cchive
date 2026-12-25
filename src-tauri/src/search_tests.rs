//! search 单测：深入搜索的行文本提取（元数据/工具行不参与）、
//! 中文多字节 snippet 边界、单文件扫描（大小写不敏感、封顶、首条预览）。

use super::*;

fn line(ty: &str, content: serde_json::Value) -> String {
    serde_json::json!({
        "type": ty,
        "uuid": format!("u-{ty}"),
        "message": { "role": ty, "content": content },
    })
    .to_string()
}

fn text_line(ty: &str, text: &str) -> String {
    line(ty, serde_json::json!([{ "type": "text", "text": text }]))
}

/// 文本行可提取；工具行/元数据行/summary 行不参与（杜绝伪命中）
#[test]
fn line_text_filters() {
    let t = line_text(&text_line("user", "找这个关键词")).unwrap();
    assert!(t.contains("关键词"));

    // tool_use / tool_result 行：无 text 项 → None
    let tool = line(
        "assistant",
        serde_json::json!([{ "type": "tool_use", "id": "t1", "name": "Bash", "input": {"cmd": "找这个关键词"} }]),
    );
    assert!(line_text(&tool).is_none(), "工具参数不参与搜索");

    // meta 行（命令回显）跳过
    let meta = serde_json::json!({
        "type": "user",
        "isMeta": true,
        "message": { "role": "user", "content": "<command-name>/clear</command-name>" },
    })
    .to_string();
    assert!(line_text(&meta).is_none());

    // 非 user/assistant 行（summary 等）跳过
    assert!(line_text(r#"{"type":"summary","summary":"找这个关键词"}"#).is_none());
    // 坏行跳过
    assert!(line_text("not json").is_none());
}

/// snippet：命中点上下文截取，多字节字符不切碎、换行压平
#[test]
fn snippet_edges() {
    let text = "前".repeat(100) + "命中词" + &"后".repeat(100);
    let pos = text.find("命中词").unwrap();
    let sn = snippet(&text, pos, "命中词".len());
    assert!(sn.starts_with('前') && sn.ends_with('后'));
    assert!(sn.contains("命中词"));
    // 前后各约 40/80 字节（中文对齐后 ≈13/27 字），远小于全文 203 字
    assert!(
        sn.chars().count() < 60,
        "上下文截取而非全文：{}",
        sn.chars().count()
    );

    // 换行压成空格；命中点贴近开头时不起负下标
    let sn2 = snippet("首行\n命中词", 0, 3);
    assert!(sn2.contains(' ') && !sn2.contains('\n'));
}

/// 单文件扫描：大小写不敏感、计数、首条预览、封顶
#[test]
fn scan_file_hits() {
    let dir = std::env::temp_dir().join(format!("cchive-search-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let f = dir.join("s.jsonl");
    let data = [
        text_line("user", "请帮我 Refactor 这个模块"),
        text_line("assistant", "refactor 完成了，共改三处"),
        text_line("assistant", "又发现一处 refactor 待办"),
        line("user", serde_json::json!("纯字符串 content 也算正文")),
        serde_json::json!({
            "type": "assistant",
            "uuid": "u-tool",
            "message": { "role": "assistant", "content": [
                { "type": "tool_use", "id": "t1", "name": "Grep", "input": {"pattern": "refactor"} },
            ]},
        })
        .to_string(),
    ]
    .join("\n");
    std::fs::write(&f, data).unwrap();

    let (count, preview) = scan_file(&f, "refactor");
    assert_eq!(count, 3, "user 1 次 + assistant 2 次，工具参数不算");
    assert!(preview.contains("Refactor") || preview.contains("refactor"));

    // 无命中
    assert_eq!(scan_file(&f, "不存在词").0, 0);
    // 文件不存在不炸
    assert_eq!(scan_file(&dir.join("none.jsonl"), "x").0, 0);
    std::fs::remove_dir_all(&dir).unwrap();
}
