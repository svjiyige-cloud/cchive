//! jsonl 行级基础判定（store 扫描与 chatlog 共用）：文本提取、meta/sidechain/
//! 中断标记行识别。无状态纯函数集。

use serde_json::Value;

// ---------------- jsonl 行级基础判定（scan 与 chatlog 共用） ----------------

/// 从 user/assistant 行提取纯文本（拼接 text 块）
pub fn extract_text(content: &Value) -> Option<String> {
    match content {
        Value::String(s) => Some(s.clone()),
        Value::Array(items) => {
            let mut out = String::new();
            for it in items {
                if it.get("type").and_then(|t| t.as_str()) == Some("text") {
                    if let Some(t) = it.get("text").and_then(|t| t.as_str()) {
                        if !out.is_empty() {
                            out.push('\n');
                        }
                        out.push_str(t);
                    }
                }
            }
            if out.is_empty() {
                None
            } else {
                Some(out)
            }
        }
        _ => None,
    }
}

/// 合成 user 行（skill 注入／图片伴随／compact 摘要等 cc 注入内容，非用户
/// 输入）的统一判定。同一行在两个视图里字段不同：jsonl 落盘写 `isMeta`，
/// stdout 流帧（--replay-user-messages 口径）剥成 `isSynthetic`（2026-10-30
/// 实测 2.1.314：skill 注入行落盘 isMeta+turnCompanion、流帧只剩 isSynthetic）。
/// 取并集，流层与读档共用一个口径
pub fn is_meta_line(v: &Value) -> bool {
    v.get("isMeta").and_then(|m| m.as_bool()).unwrap_or(false)
        || v.get("isSynthetic").and_then(|m| m.as_bool()).unwrap_or(false)
}

pub fn is_sidechain(v: &Value) -> bool {
    v.get("isSidechain")
        .and_then(|m| m.as_bool())
        .unwrap_or(false)
}

/// cc 的中断标记行：普通 user 行（非 meta）但 content 是 "[Request interrupted...]"
/// 文本（实证变体：by user / by user for tool use）。是流程标记而非真实用户输入，
/// 编辑重发的定位与渲染都要跳过它。
pub fn is_interrupt_text(text: &str) -> bool {
    text.trim_start().starts_with("[Request interrupted")
}

/// cc 注入的后台任务通知行（Agent 工具完成时写入 user 行，内容以
/// `<task-notification>` 开头的 XML 文本）。不是用户输入：渲染走系统通知，
/// 编辑重发的定位也要跳过（与前端 isTaskNoticeMsg 同口径）。
pub fn is_task_notice(text: &str) -> bool {
    text.trim_start().starts_with("<task-notification>")
}

/// cc 的图片伴随行（isMeta:true + turnCompanion:true 的 user 行，content 为
/// "[Image: original WxH, displayed at ...]" 占位文本——MCP 工具返回图片进
/// API 请求时落盘，Read 内置读图不生成（实测 2.1.310）；cc 官方渲染自身
/// 跳过）。jsonl 侧经 isMeta 拦截，但 stdout 的 --replay-user-messages 回放
/// 帧**剥掉 meta 字段**，流层必须按 turnCompanion 字段显式识别（2026-10-25
/// 实证：会话 ed7fd893 的伴随行渲染成了「你」的气泡）。不是用户输入。
pub fn is_turn_companion(v: &Value) -> bool {
    v.get("turnCompanion")
        .and_then(|m| m.as_bool())
        .unwrap_or(false)
}

/// 图片伴随行的文本兜底口径：回放帧剥字段后仅剩 "[Image: original" 前缀可辨
/// （MCP 图片占位文本的稳定开头，同 is_interrupt_text 的前缀判定思路）。
pub fn is_image_companion_text(text: &str) -> bool {
    text.trim_start().starts_with("[Image: original")
}

/// skill 注入行的文本兜底口径：Skill 工具展开的合成 user 行以固定前缀
/// "Base directory for this skill:" 开头（2026-10-30 实测 2.1.314，会话
/// ad9e5f0f 的 cn-relay 注入渲染成了「你」的气泡——流帧字段口径之外再兜
/// 一层前缀，同 is_image_companion_text 思路）。不是用户输入。
pub fn is_skill_injection_text(text: &str) -> bool {
    text.trim_start().starts_with("Base directory for this skill:")
}

/// 跨会话转发消息的文本口径：uds 通道（/tmp/cc-socks）投递进队列的消息消费
/// 后以 `<cross-session-message from="..." from-name="...">` XML 包装文本进
/// user 帧（2026-10-31 实测 2.1.314 会话 221fa2e4：ul-mirror 经 uds 转发的
/// 进度同步渲染成了「你」的气泡——它是别的会话发来的，不是本机用户输入；
/// jsonl 里只落 queue-operation 与 queued_command attachment 行，无独立
/// user 行）。渲染走中性跨会话条，编辑定位/摘要/回合切分都要跳过（与前端
/// isCrossSessionMsg 同口径）。
pub fn is_cross_session_text(text: &str) -> bool {
    text.trim_start().starts_with("<cross-session-message")
}

/// cc 的斜杠命令机制行（user 行，content 为命令展开的 XML 文本，/skill 与
/// 内置命令触发时写入；实证两种顺序：`<command-message>` 在前（skill）与
/// `<command-name>` 在前（内置），配套的 `<local-command-caveat>`（运行说明）
/// 与 `<local-command-stdout>`（输出回显）同属机制行——前缀口径与
/// store::clean_first_user 一致）。不是用户说的话：渲染走系统命令条（不
/// 冒充「你」），编辑重发的定位与摘要同样跳过（与前端 isCommandMsg 同口径）。
pub fn is_command_msg(text: &str) -> bool {
    let s = text.trim_start();
    s.starts_with("<command-message>")
        || s.starts_with("<command-name>")
        || s.starts_with("<local-command")
}
