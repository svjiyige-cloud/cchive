//! 渲染协议层：cc 的 message.content → 前端统一 blocks 的转换。
//! 会话文件读取（chatlog）与进程流事件（ccproc）共用同一转换，保证
//! 历史记录与实时消息的展示口径完全一致。

use serde::Serialize;
use serde_json::Value;

#[derive(Serialize, Clone)]
pub struct Block {
    #[serde(rename = "type")]
    pub kind: &'static str, // text | thinking | tool_use | tool_result | image
    pub text: Option<String>,
    pub name: Option<String>,  // tool_use: 工具名
    pub input: Option<String>, // tool_use: input JSON 字符串
    pub is_error: bool,        // tool_result
    /// image: media_type（image/png 等，前端拼 data URL 用）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media: Option<String>,
    /// image: base64 数据（完整保留，截断即坏图；大图由前端 img 懒加载兜住）
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct ChatMessage {
    pub uuid: String,
    pub role: String,
    pub ts: Option<String>,
    pub blocks: Vec<Block>,
    /// assistant 轮次的 usage 合计（input+output+cache 读/建）：会话 token
    /// 统计用；user 行与无 usage 的行为 None
    pub tokens: Option<u64>,
    /// 生成中插入的消息（cc 队列吸收，jsonl 里只有 queued_command attachment
    /// 行、无独立 user 行）：渲染带「插入」标记，且不参与编辑/回退定位
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued: Option<bool>,
    /// cc 上下文压缩续接行（isCompactSummary）：系统注入的总结非用户输入，
    /// 渲染走居中提示条，编辑/回退定位跳过
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compact: Option<bool>,
    /// assistant 行的生成模型（message.model，如 glm-5.3 / deepseek-flash）：
    /// 消息级品牌徽标（图标+模型 id）用；user 行与无模型信息的旧消息为 None
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

fn tool_result_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(items) => {
            let mut out = String::new();
            for it in items {
                match it.get("type").and_then(|t| t.as_str()) {
                    Some("text") => {
                        if let Some(t) = it.get("text").and_then(|t| t.as_str()) {
                            out.push_str(t);
                            out.push('\n');
                        }
                    }
                    Some("image") => {
                        out.push_str("[图片]\n");
                    }
                    _ => {}
                }
            }
            out
        }
        _ => String::new(),
    }
}

/// message.content → 统一 blocks（read_session 与 cc 进程流事件共用）
pub fn content_to_blocks(content: &Value) -> Vec<Block> {
    let mut blocks: Vec<Block> = Vec::new();
    match content {
        Value::String(s) => {
            if !s.is_empty() {
                blocks.push(Block {
                    kind: "text",
                    text: Some(s.clone()),
                    name: None,
                    input: None,
                    is_error: false,
                    media: None,
                    data: None,
                });
            }
        }
        Value::Array(items) => {
            for it in items {
                match it.get("type").and_then(|t| t.as_str()) {
                    Some("text") => {
                        if let Some(t) = it.get("text").and_then(|t| t.as_str()) {
                            if !t.is_empty() {
                                blocks.push(Block {
                                    kind: "text",
                                    text: Some(t.to_string()),
                                    name: None,
                                    input: None,
                                    is_error: false,
                                    media: None,
                                    data: None,
                                });
                            }
                        }
                    }
                    Some("thinking") => {
                        if let Some(t) = it.get("thinking").and_then(|t| t.as_str()) {
                            blocks.push(Block {
                                kind: "thinking",
                                text: Some(t.to_string()),
                                name: None,
                                input: None,
                                is_error: false,
                                media: None,
                                data: None,
                            });
                        }
                    }
                    // 用户粘贴图片（stdin image block，2026-11-01 实证 cc 接受
                    // base64 source；jsonl 落盘同形态）。data 完整透传前端渲染
                    Some("image") => {
                        let src = it.get("source").unwrap_or(&Value::Null);
                        if src.get("type").and_then(|t| t.as_str()) == Some("base64") {
                            if let (Some(m), Some(d)) = (
                                src.get("media_type").and_then(|m| m.as_str()),
                                src.get("data").and_then(|d| d.as_str()),
                            ) {
                                blocks.push(Block {
                                    kind: "image",
                                    text: None,
                                    name: None,
                                    input: None,
                                    is_error: false,
                                    media: Some(m.to_string()),
                                    data: Some(d.to_string()),
                                });
                            }
                        }
                    }
                    Some("tool_use") => {
                        let name = it
                            .get("name")
                            .and_then(|n| n.as_str())
                            .unwrap_or("?")
                            .to_string();
                        let input = it
                            .get("input")
                            .map(|i| serde_json::to_string_pretty(i).unwrap_or_default())
                            .unwrap_or_default();
                        blocks.push(Block {
                            kind: "tool_use",
                            text: None,
                            name: Some(name),
                            // input 与下方 tool_result 同款 8000 字符截断：大工具
                            // 参数（写文件/长 prompt）不再整份常驻内存与渲染
                            input: Some(trunc(input, 8000)),
                            is_error: false,
                            media: None,
                            data: None,
                        });
                    }
                    Some("tool_result") => {
                        let text = tool_result_text(it.get("content").unwrap_or(&Value::Null));
                        let is_error = it
                            .get("is_error")
                            .and_then(|e| e.as_bool())
                            .unwrap_or(false);
                        blocks.push(Block {
                            kind: "tool_result",
                            text: Some(trunc(text, 8000)),
                            name: None,
                            input: None,
                            is_error,
                            media: None,
                            data: None,
                        });
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    blocks
}

fn trunc(s: String, max: usize) -> String {
    if s.chars().count() <= max {
        return s;
    }
    let t: String = s.chars().take(max).collect();
    format!("{}\n… (已截断)", t)
}
