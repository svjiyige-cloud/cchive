//! 会话内容深入搜索（全局搜索第三级）：订阅集合全量 jsonl 流式扫描。
//! 前两级（标题、总结段）在 UI 内存／digest 缓存命中，秒回；本层是
//! 人工触发兜底——只读 message 正文（extract_text 口径，元数据不参与，
//! 杜绝 uuid／工具参数伪命中），单会话计数封顶、预览只留首条。

use serde::Serialize;
use serde_json::Value;
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::Path;

use crate::jsonline::{extract_text, is_meta_line};

/// 深入搜索单会话命中：定位信息＋命中规模＋首条预览
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ContentHit {
    pub session_id: String,
    pub title: String,
    pub file: String,
    pub cwd: String,
    pub count: u32,
    pub preview: String,
}

/// 单会话命中计数上限：超大命中（搜常见词）只报满额，防结果体量失控
const HIT_CAP: u32 = 50;

/// 单行 → 可搜索文本：user/assistant 的 message.content（多段 text 拼接）。
/// meta 行（命令回显等）跳过；tool_result/tool_use 行 extract_text 自然返回 None。
fn line_text(line: &str) -> Option<String> {
    let v: Value = serde_json::from_str(line).ok()?;
    let t = v.get("type").and_then(|t| t.as_str())?;
    if t != "user" && t != "assistant" {
        return None;
    }
    if is_meta_line(&v) {
        return None;
    }
    extract_text(v.get("message")?.get("content").unwrap_or(&Value::Null))
}

/// 命中点上下文片段：前 40 后 80 字节、char 边界对齐，换行压成空格
fn snippet(text: &str, pos: usize, len: usize) -> String {
    let start = floor_boundary(text, pos.saturating_sub(40));
    let end = ceil_boundary(text, (pos + len + 80).min(text.len()));
    text[start..end].replace('\n', " ")
}

/// 向下对齐 char 边界（多字节字符不被从中间切开）
fn floor_boundary(s: &str, mut i: usize) -> usize {
    while i > 0 && !s.is_char_boundary(i) {
        i -= 1;
    }
    i
}

/// 向上对齐 char 边界
fn ceil_boundary(s: &str, mut i: usize) -> usize {
    while i < s.len() && !s.is_char_boundary(i) {
        i += 1;
    }
    i
}

/// 单文件扫描：返回（命中数封顶值，首条预览）；大小写不敏感
fn scan_file(path: &Path, needle: &str) -> (u32, String) {
    let Ok(f) = File::open(path) else {
        return (0, String::new());
    };
    let (mut count, mut preview) = (0u32, String::new());
    for line in BufReader::new(f).lines() {
        let Ok(line) = line else { break };
        let Some(text) = line_text(&line) else {
            continue;
        };
        if let Some(pos) = text.to_lowercase().find(needle) {
            count += 1;
            if preview.is_empty() {
                preview = snippet(&text, pos, needle.len());
            }
            if count >= HIT_CAP {
                break;
            }
        }
    }
    (count, preview)
}

/// 订阅集合全量扫描（与侧栏 side_data 同口径），按命中数降序。
/// 归档会话一并扫（2026-11-12：「找到之前的会话」恰以归档区为主——
/// 只扫未归档会让老会话永远搜不到，全局搜索名不副实）
pub fn content_search_inner(q: &str) -> Vec<ContentHit> {
    let needle = q.trim().to_lowercase();
    if needle.is_empty() {
        return Vec::new();
    }
    let mut out: Vec<ContentHit> = Vec::new();
    let data = crate::subs::side_data_inner();
    for g in &data.groups {
        for s in &g.sessions {
            if s.file.is_empty() {
                continue;
            }
            let (count, preview) = scan_file(Path::new(&s.file), &needle);
            if count > 0 {
                out.push(ContentHit {
                    session_id: s.id.clone(),
                    title: s.title.clone(),
                    file: s.file.clone(),
                    cwd: g.cwd.clone(),
                    count,
                    preview,
                });
            }
        }
    }
    // 归档区是平铺会话表（无分组），cwd 用会话自身的
    for s in &data.archived {
        if s.file.is_empty() {
            continue;
        }
        let (count, preview) = scan_file(Path::new(&s.file), &needle);
        if count > 0 {
            out.push(ContentHit {
                session_id: s.id.clone(),
                title: s.title.clone(),
                file: s.file.clone(),
                cwd: s.cwd.clone(),
                count,
                preview,
            });
        }
    }
    out.sort_by(|a, b| b.count.cmp(&a.count));
    out
}

#[tauri::command]
pub async fn content_search(q: String) -> Result<Vec<ContentHit>, String> {
    // 全量 jsonl 流式扫描（订阅集合可能上百文件），必须离开主线程
    tauri::async_runtime::spawn_blocking(move || content_search_inner(&q))
        .await
        .map_err(|e| e.to_string())
}

// 测试体量大（行型构造／边界场景），独立文件维护（与 chatlog 同款 #[path] 模式）
#[cfg(test)]
#[path = "search_tests.rs"]
mod tests;
