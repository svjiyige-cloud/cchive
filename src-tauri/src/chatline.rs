//! JSONL 行模型层：「单条 jsonl 行怎么理解与构造」。
//! 行解析（parse_lines）、活跃分支结构（parentUuid 回溯）、行 → 消息转换
//! （usage 合计、queued_command attachment、msg_from_line）、写入行构造
//! 原语（gen_uuid、iso_now）。读取/跟随/截断等文件级操作在 chatlog.rs。

use serde_json::Value;
use std::collections::BTreeMap;

use crate::blocks::{Block, ChatMessage};
use crate::jsonline::{
    extract_text, is_command_msg, is_cross_session_text, is_interrupt_text, is_meta_line,
    is_sidechain, is_task_notice,
};

/// jsonl 文本 → 解析行（空行/坏行跳过，读取与编辑定位共用同一容忍口径）
pub(crate) fn parse_lines(data: &str) -> Vec<Value> {
    let mut lines = Vec::new();
    for line in data.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(line) {
            lines.push(v);
        }
    }
    lines
}

/// assistant 轮 usage 合计（input+output+cache 读/建）：None = 行不带 usage
fn usage_sum(u: Option<&Value>) -> Option<u64> {
    let u = u?;
    let mut sum = 0u64;
    let mut any = false;
    for k in [
        "input_tokens",
        "output_tokens",
        "cache_creation_input_tokens",
        "cache_read_input_tokens",
    ] {
        if let Some(n) = u.get(k).and_then(|v| v.as_u64()) {
            sum += n;
            any = true;
        }
    }
    any.then_some(sum)
}

/// 活跃分支行号集合：从最后一条主链消息（leaf）沿 parentUuid 回溯到根。
/// None = 无 leaf（调用方决定全保留还是报错）。
pub(crate) fn active_branch_set(lines: &[Value]) -> Option<std::collections::BTreeSet<usize>> {
    let mut by_uuid: BTreeMap<String, usize> = BTreeMap::new();
    for (i, v) in lines.iter().enumerate() {
        if let Some(u) = v.get("uuid").and_then(|u| u.as_str()) {
            by_uuid.insert(u.to_string(), i);
        }
    }
    // 找最后一条主链上的 user/assistant 消息作为 leaf
    let mut leaf: Option<usize> = None;
    for (i, v) in lines.iter().enumerate().rev() {
        let ty = v.get("type").and_then(|t| t.as_str());
        if (ty == Some("user") || ty == Some("assistant"))
            && !is_sidechain(v)
            && !is_meta_line(v)
            && v.get("uuid").is_some()
        {
            leaf = Some(i);
            break;
        }
    }
    let mut idx = leaf?;
    let mut set = std::collections::BTreeSet::new();
    let mut guard = 0;
    loop {
        guard += 1;
        if guard > 100_000 {
            break;
        }
        set.insert(idx);
        match lines[idx].get("parentUuid").and_then(|p| p.as_str()) {
            Some(p) => match by_uuid.get(p) {
                Some(&pi) => idx = pi,
                None => break,
            },
            None => break,
        }
    }
    Some(set)
}

/// 活跃分支上最后一条真实用户输入行（非 meta/sidechain、非 tool_result 回写、
/// 非 "[Request interrupted...]" 中断标记、非 `<task-notification>` 后台任务
/// 通知、非 `<cross-session-message>` 跨会话转发；与前端 lastUserMsg 判定
/// 同口径）。编辑重发的截断定位用。
pub(crate) fn last_branch_user_idx(
    lines: &[Value],
    branch: &std::collections::BTreeSet<usize>,
) -> Option<usize> {
    for &i in branch.iter().rev() {
        let v = &lines[i];
        if v.get("type").and_then(|t| t.as_str()) != Some("user")
            || is_meta_line(v)
            || is_sidechain(v)
        {
            continue;
        }
        let Some(msg) = v.get("message") else {
            continue;
        };
        let content = msg.get("content").unwrap_or(&Value::Null);
        let all_tool_result = content
            .as_array()
            .map(|a| {
                a.iter()
                    .all(|it| it.get("type").and_then(|t| t.as_str()) == Some("tool_result"))
            })
            .unwrap_or(false);
        match extract_text(content) {
            Some(t)
                if !all_tool_result
                    && !is_interrupt_text(&t)
                    && !is_task_notice(&t)
                    && !is_command_msg(&t)
                    && !is_cross_session_text(&t) =>
            {
                return Some(i)
            }
            _ => {}
        }
    }
    None
}

/// queued_command attachment 行 →「插入队列」用户消息。挂载点在活跃链上的
/// 分支过滤由调用方各自处理（read_session 查全量 uuid 表、follow 由父链
/// 校验保证连通），此处只做行级转换。prompt 双形态：数组（旧版 cc 的
/// content blocks）与字符串（2.1.314 实测 stdin 直插/uds 跨会话转发均落
/// str——只认数组会让插话消费后重开会话即消失，实时与读档不同构）。
/// task-notification 的排队快照跳过：cc 注入通知消费时恒落独立 user 行，
/// attachment 再产出会双份（is_task_notice 同判）
pub(crate) fn queued_msg_from_attachment(v: &Value) -> Option<ChatMessage> {
    let att = v.get("attachment").unwrap_or(&Value::Null);
    if att.get("type").and_then(|t| t.as_str()) != Some("queued_command") {
        return None;
    }
    let text = match att.get("prompt") {
        Some(Value::String(s)) => s.clone(),
        Some(p) => p
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|it| it.get("text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default(),
        _ => String::new(),
    };
    if text.is_empty() || is_task_notice(&text) {
        return None;
    }
    Some(ChatMessage {
        // uuid 优先取 attachment.source_uuid（stdin 直插时发送方自带的队列标识，
        // 与回显 user 事件同值）：召回（cancel_async_message）凭它撤回，重开会话
        // 后屏上条目的 uuid 仍与队列标识一致；旧数据无 source_uuid 退行 uuid
        uuid: att
            .get("source_uuid")
            .and_then(|u| u.as_str())
            .filter(|u| !u.is_empty())
            .or_else(|| v.get("uuid").and_then(|u| u.as_str()))
            .unwrap_or("")
            .to_string(),
        role: "user".into(),
        ts: v.get("timestamp").and_then(|t| t.as_str()).map(String::from),
        blocks: vec![Block {
            kind: "text",
            text: Some(text),
            name: None,
            input: None,
            is_error: false,
            media: None,
            data: None,
        }],
        tokens: None,
        // 不挂 queued 徽标：attachment 行只在消费时落盘（旧版 cc 形态；2.1.311
        // 起消费落独立 user 行），jsonl 里看得到的插话都已被消费——挂「已插入
        // 队列」徽标会让用户误以为还能撤回（实际点了必 cancelled:false）
        queued: None,
        compact: None,
        model: None,
    })
}

/// user/assistant 行 → ChatMessage（uuid/时间戳/usage 同构提取，read_session
/// 与 follow_session 共用——增量 append 与全量读的产出保证同构）
pub(crate) fn msg_from_line(v: &Value, role: &str, blocks: Vec<Block>) -> ChatMessage {
    ChatMessage {
        uuid: v
            .get("uuid")
            .and_then(|u| u.as_str())
            .unwrap_or("")
            .to_string(),
        role: role.into(),
        ts: v.get("timestamp").and_then(|t| t.as_str()).map(String::from),
        blocks,
        // usage 合计（四个字段全缺失 = None，不显示）
        tokens: usage_sum(v.pointer("/message/usage")),
        queued: None,
        compact: v
            .get("isCompactSummary")
            .and_then(|c| c.as_bool())
            .filter(|&b| b)
            .map(|_| true),
        model: v
            .pointer("/message/model")
            .and_then(|m| m.as_str())
            .map(String::from),
    }
}

// ---------------- 写入行构造原语 ----------------

/// 简易 uuid v4（时间 + 静态计数混淆，无需 uuid crate）
pub(crate) fn gen_uuid() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static CTR: AtomicU64 = AtomicU64::new(0);
    let n = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
        ^ CTR
            .fetch_add(0x9E3779B97F4A7C15, Ordering::Relaxed)
            .wrapping_mul(0x2545F4914F6CDD1D);
    let mut s = format!("{:032x}", n);
    s.truncate(32);
    // 补随机熵（计数与地址扰动）
    let extra = CTR.load(Ordering::Relaxed) as u64 ^ (&s as *const _ as u64);
    s = format!("{:032x}", n ^ extra.rotate_left(17));
    s.truncate(32);
    let b = s.as_bytes();
    let hex = |r: std::ops::Range<usize>| String::from_utf8_lossy(&b[r]).into_owned();
    format!(
        "{}-{}-4{}-{}-{}",
        hex(0..8),
        hex(8..12),
        hex(13..16),
        {
            // variant 位
            let mut v = hex(16..20);
            v.replace_range(0..1, "8");
            v
        },
        hex(20..32)
    )
}

/// ISO8601 UTC 时间戳（与 cc 写入格式一致）
pub(crate) fn iso_now() -> String {
    let d = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = d.as_secs() as i64;
    let ms = d.subsec_millis();
    let days = secs / 86400;
    let rem = secs % 86400;
    let (h, mi, se) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // days from civil
    let z = days + 719468;
    let era = z / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{day:02}T{h:02}:{mi:02}:{se:02}.{ms:03}Z")
}

// 测试体量大（构造 jsonl 场景多），独立文件维护
#[cfg(test)]
#[path = "chatline_tests.rs"]
mod tests;
