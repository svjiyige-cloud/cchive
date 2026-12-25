//! 会话内容操作层：「会话文件怎么读写」。
//! 对话读取（read_session）、增量跟随（follow_session/session_tail）、
//! 留言追加（append_user_message）、编辑重发的截断回退（edit_resend）。
//! JSONL 行级解析与行 → 消息转换在 chatline.rs，渲染 blocks 转换在
//! blocks.rs，行级基础判定与存储根路径在 store.rs。

use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;

use crate::blocks::{content_to_blocks, ChatMessage};
use crate::chatline::{
    active_branch_set, gen_uuid, iso_now, last_branch_user_idx, msg_from_line, parse_lines,
    queued_msg_from_attachment,
};
use crate::jsonline::{extract_text, is_meta_line, is_sidechain, is_turn_companion};
use crate::store::{backup_file_to_trash, projects_root};

/// 读取会话并提取当前活跃分支（从最后一个 leaf 沿 parentUuid 回溯到根）。
#[tauri::command]
pub async fn read_session(file: String) -> Result<Vec<ChatMessage>, String> {
    tauri::async_runtime::spawn_blocking(move || read_session_inner(file))
        .await
        .map_err(|e| e.to_string())?
}

pub fn read_session_inner(file: String) -> Result<Vec<ChatMessage>, String> {
    let data = fs::read_to_string(&file).map_err(|e| e.to_string())?;
    let lines = parse_lines(&data);
    let active = active_branch_set(&lines);

    let keep = |i: usize| -> bool { active.as_ref().map(|a| a.contains(&i)).unwrap_or(true) };
    // uuid → 行号（queued_command attachment 的挂载点判定：parentUuid 落在
    // 活跃链上的插入才显示，旧分支的插入随分支一起沉没）
    let by_uuid: BTreeMap<&str, usize> = lines
        .iter()
        .enumerate()
        .filter_map(|(i, v)| v.get("uuid").and_then(|u| u.as_str()).map(|u| (u, i)))
        .collect();

    let mut out: Vec<ChatMessage> = Vec::new();
    for (i, v) in lines.iter().enumerate() {
        // 生成中插入的消息：cc 队列吸收后 jsonl 只落 queued_command attachment
        // 行（无独立 user 行）——不解析上屏的话，重开会话这条用户消息就从界面
        // 上消失（发送时的乐观上屏 local 态也不在 jsonl）。attachment 行不在
        // 活跃集合（active_branch_set 只收 user/assistant 行号），必须在 keep
        // 之前处理，挂载点判定自带分支过滤
        if v.get("type").and_then(|t| t.as_str()) == Some("attachment") {
            // 挂载点在活跃链上才显示：旧分支上的插入随分支一起沉没
            let on_branch = v
                .get("parentUuid")
                .and_then(|p| p.as_str())
                .and_then(|p| by_uuid.get(p))
                .map(|&pi| keep(pi))
                .unwrap_or(false);
            if on_branch {
                if let Some(msg) = queued_msg_from_attachment(v) {
                    out.push(msg);
                }
            }
            continue;
        }
        if !keep(i) {
            continue;
        }
        let role = match v.get("type").and_then(|t| t.as_str()) {
            Some("user") => "user",
            Some("assistant") => "assistant",
            _ => continue,
        };
        if is_sidechain(v) || is_meta_line(v) || is_turn_companion(v) {
            continue;
        }
        let Some(msg) = v.get("message") else {
            continue;
        };
        let blocks = content_to_blocks(msg.get("content").unwrap_or(&Value::Null));
        if blocks.is_empty() {
            continue;
        }
        // tool_result 在 jsonl 里挂在 user 行下，但语义属于前一条 assistant 的
        // 工具调用 → 并回该消息，避免出现「你 / 工具输出」的误导展示
        let all_tool_result = blocks.iter().all(|b| b.kind == "tool_result");
        if role == "user" && all_tool_result {
            if let Some(last) = out.last_mut() {
                if last.role == "assistant" {
                    last.blocks.extend(blocks);
                    continue;
                }
            }
        }
        out.push(msg_from_line(v, role, blocks));
    }
    Ok(out)
}

// ---------------- 增量跟随（外部写入的 append 式消费） ----------------

/// follow_session 的返回。reload=true 表示增量无从判定（父链断裂/文件被
/// 截断或重写/sidechain 或 summary 落盘/坏行），调用方应走全量路径
/// （read_session + session_tail 重建锚点）——宁可全量重读也不出错。
/// reload=false 时 append 为本窗口新增消息（可为空＝只有残行），offset /
/// tail_uuid 是推进后的新锚点（offset 恒停在完整行边界，残行留给下次）
#[derive(Serialize)]
pub struct FollowOut {
    pub reload: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub append: Vec<ChatMessage>,
    pub offset: u64,
    pub tail_uuid: Option<String>,
}

/// session_tail 的返回：增量跟随的起点锚
#[derive(Serialize)]
pub struct SessionTail {
    /// 最后一个完整行（'\n' 之后）的字节位置——文件尾的残行不进锚点，
    /// 写完后由 follow_session 补读
    pub offset: u64,
    /// 尾行（最后一个带 uuid 的完整行）uuid。取「文件尾行」而非活跃分支
    /// leaf：cc 新行的 parentUuid 挂在文件尾行上（活跃分支 leaf 可能早于
    /// 尾行，如尾行是 attachment/meta，用 leaf 永远对不上链）；尾行是
    /// sidechain 时后续行照旧 sidechain，follow 校验会直接 reload，不受影响
    pub tail_uuid: Option<String>,
}

fn follow_reload() -> FollowOut {
    FollowOut {
        reload: true,
        append: Vec::new(),
        offset: 0,
        tail_uuid: None,
    }
}

/// 最后一个完整行的结尾字节位置（最后一个 '\n' 之后；无换行＝0）
fn last_complete_line_end(data: &[u8]) -> usize {
    data.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1)
}

/// 会话尾锚：初始全量加载后调一次，作为 follow_session 的起点
#[tauri::command]
pub async fn session_tail(file: String) -> Result<SessionTail, String> {
    tauri::async_runtime::spawn_blocking(move || session_tail_inner(&file))
        .await
        .map_err(|e| e.to_string())?
}

pub fn session_tail_inner(file: &str) -> Result<SessionTail, String> {
    let data = fs::read(file).map_err(|e| e.to_string())?;
    let end = last_complete_line_end(&data);
    let mut tail: Option<String> = None;
    for line in data[..end].split(|&b: &u8| b == b'\n') {
        let Ok(s) = std::str::from_utf8(line) else {
            continue; // 坏行跳过（与 parse_lines 同容忍口径）
        };
        let t = s.trim();
        if t.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(t) {
            if let Some(u) = v.get("uuid").and_then(|u| u.as_str()) {
                tail = Some(u.to_string());
            }
        }
    }
    Ok(SessionTail {
        offset: end as u64,
        tail_uuid: tail,
    })
}

/// 增量跟随：从 offset 起只读新增字节，逐行 parse 并做父链校验（首条接
/// tail_uuid，其后逐条相接），全部成立才把转换后的消息 append 给前端——
/// 免掉「整个 jsonl 重读 + 整组替换」的全量路径（外部写入跟随的常态分支）
#[tauri::command]
pub async fn follow_session(
    file: String,
    offset: u64,
    tail_uuid: Option<String>,
) -> Result<FollowOut, String> {
    tauri::async_runtime::spawn_blocking(move || follow_session_inner(&file, offset, tail_uuid))
        .await
        .map_err(|e| e.to_string())?
}

pub fn follow_session_inner(
    file: &str,
    offset: u64,
    tail_uuid: Option<String>,
) -> Result<FollowOut, String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = fs::File::open(file).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    // 文件比锚点短＝被截断/重写（编辑重发/回退/清理）：锚点作废，全量重读
    if len < offset {
        return Ok(follow_reload());
    }
    if len == offset {
        return Ok(FollowOut {
            reload: false,
            append: Vec::new(),
            offset,
            tail_uuid,
        });
    }
    f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
    let mut buf = Vec::with_capacity((len - offset) as usize);
    f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    // 只消费到最后一个完整换行：残行（写入中途被 FSEvents 撞见）不消费，
    // offset 停在完整行边界，残行写完后的下一窗再收
    let Some(nl) = buf.iter().rposition(|&b| b == b'\n') else {
        return Ok(FollowOut {
            reload: false,
            append: Vec::new(),
            offset,
            tail_uuid,
        });
    };
    let Ok(chunk) = std::str::from_utf8(&buf[..=nl]) else {
        // 锚点不在行边界/文件异常：保守全量
        return Ok(follow_reload());
    };
    let new_offset = offset + (nl + 1) as u64;

    let mut out: Vec<ChatMessage> = Vec::new();
    let mut prev_uuid: Option<String> = tail_uuid;
    for line in chunk.split('\n') {
        let t = line.trim();
        if t.is_empty() {
            continue;
        }
        // 完整行还 parse 失败＝文件异常（残行已被上面排除），保守全量
        let Ok(v) = serde_json::from_str::<Value>(t) else {
            return Ok(follow_reload());
        };
        let ty = v.get("type").and_then(|t| t.as_str());
        // summary（压缩落盘）/ sidechain（子代理分支）改变活跃分支口径，
        // 增量无从判断——保守全量重读
        if ty == Some("summary") || is_sidechain(&v) {
            return Ok(follow_reload());
        }
        // 队列操作行（enqueue/dequeue/remove/popAll）：无 parentUuid/uuid，
        // 不参与父链也不产出消息——直接跳过（不跳的话会因缺 uuid 触发无谓
        // 的全量重读）；插话消费与否由流层 queue_lifecycle 事件负责
        if ty == Some("queue-operation") {
            continue;
        }
        // 父链校验：首条接锚点尾行（tail_uuid 为 None 时要求行无 parent，
        // 即从文件头起步），其后逐条相接——任何断裂（分支切换/并发写/乱序）
        // 都全量重读
        let parent = v.get("parentUuid").and_then(|p| p.as_str()).map(String::from);
        if parent != prev_uuid {
            return Ok(follow_reload());
        }
        let Some(uuid) = v.get("uuid").and_then(|u| u.as_str()).map(String::from) else {
            return Ok(follow_reload());
        };
        prev_uuid = Some(uuid);
        // ---- 以下与 read_session 的行处理同口径（共用转换函数保证同构）----
        if ty == Some("attachment") {
            // 挂载点必在活跃链上（父链校验已保证与锚点连通），直接上屏
            if let Some(msg) = queued_msg_from_attachment(&v) {
                out.push(msg);
            }
            continue;
        }
        let role = match ty {
            Some("user") => "user",
            Some("assistant") => "assistant",
            _ => continue,
        };
        if is_meta_line(&v) || is_turn_companion(&v) {
            continue;
        }
        let Some(msg) = v.get("message") else {
            continue;
        };
        let blocks = content_to_blocks(msg.get("content").unwrap_or(&Value::Null));
        if blocks.is_empty() {
            continue;
        }
        let all_tool_result = blocks.iter().all(|b| b.kind == "tool_result");
        if role == "user" && all_tool_result {
            if let Some(last) = out.last_mut() {
                if last.role == "assistant" {
                    last.blocks.extend(blocks);
                    continue;
                }
            }
            // 前一条 assistant 不在本批（跨界）：作为独立消息返回，由前端
            // 并回屏上尾条 assistant（read_session 的整文件口径在文件内
            // 就地并回，这里只有跨界这一种留白）
        }
        out.push(msg_from_line(&v, role, blocks));
    }
    Ok(FollowOut {
        reload: false,
        append: out,
        offset: new_offset,
        tail_uuid: prev_uuid,
    })
}

// ---------------- 留言（不启动进程的追加） ----------------

/// 插入用户消息（留言）：直接往 jsonl 追加一条合法 user 行，不启动进程——
/// 不打扰外部正在跑的会话；消息进入历史，下次 resume 的进程会看到。
/// images 可选：粘贴附件图，与 stdin 链路同形态落盘（build_content 共用口径）
#[tauri::command]
pub async fn append_user_message(
    file: String,
    text: String,
    images: Option<Vec<crate::ccproc::ImageInput>>,
) -> Result<(), String> {
    let content = crate::ccproc::build_content(&text, &images.unwrap_or_default())?;
    tauri::async_runtime::spawn_blocking(move || append_user_message_inner(&file, &content))
        .await
        .map_err(|e| e.to_string())?
}

fn append_user_message_inner(file: &str, content: &[Value]) -> Result<(), String> {
    let data = fs::read_to_string(file).map_err(|e| e.to_string())?;
    // 已委托的会话本机拒绝追加留言（冻结语义，防 jsonl 分叉）
    if let Some(sid) = data
        .lines()
        .rev()
        .find_map(|l| serde_json::from_str::<Value>(l.trim()).ok())
        .and_then(|v| {
            v.get("sessionId")
                .and_then(|s| s.as_str())
                .map(String::from)
        })
    {
        if let Some(info) = crate::subs::delegated_of(&sid) {
            return Err(format!(
                "会话已委托到 {}，本机已冻结；如需继续请先回拉",
                info.device_name
            ));
        }
    }
    let mut leaf_uuid: Value = Value::Null;
    let mut session_id = String::new();
    let mut cwd = String::new();
    let mut version = String::new();
    for line in data.lines().rev() {
        let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
            continue;
        };
        if session_id.is_empty() {
            if let Some(s) = v.get("sessionId").and_then(|s| s.as_str()) {
                session_id = s.to_string();
            }
        }
        if cwd.is_empty() {
            if let Some(c) = v.get("cwd").and_then(|c| c.as_str()) {
                cwd = c.to_string();
            }
        }
        if version.is_empty() {
            if let Some(vv) = v.get("version").and_then(|x| x.as_str()) {
                version = vv.to_string();
            }
        }
        if leaf_uuid.is_null() {
            if let Some(u) = v.get("uuid").and_then(|u| u.as_str()) {
                leaf_uuid = Value::String(u.to_string());
            }
        }
        if !leaf_uuid.is_null() && !session_id.is_empty() && !cwd.is_empty() && !version.is_empty()
        {
            break;
        }
    }
    let cwd = if cwd.is_empty() { ".".into() } else { cwd };
    let line = serde_json::json!({
        "parentUuid": leaf_uuid,
        "isSidechain": false,
        "userType": "external",
        "cwd": cwd,
        "sessionId": session_id,
        "version": version,
        "type": "user",
        "message": { "role": "user", "content": content },
        "uuid": gen_uuid(),
        "timestamp": iso_now(),
    });
    // O_APPEND 追加，与外部进程的写入并行安全
    use std::io::Write;
    let mut f = fs::OpenOptions::new()
        .append(true)
        .open(file)
        .map_err(|e| e.to_string())?;
    writeln!(f, "{}", line).map_err(|e| e.to_string())?;
    // 留言是自身操作，写入刷新的 mtime 不能点亮「外部活跃」：不压的话 badge
    // 假亮「运行中」，且 60s 内后续发送也会被滞留的判活继续引去留言（死循环）；
    // 真有外部 cc 在写会因 mtime 持续前进自动解除抑制
    crate::activity::suppress_active(file);
    Ok(())
}

// ---------------- 编辑重发（截断回退） ----------------

/// 定位截断点：活跃分支最后一条 user 消息行的起始字节偏移。
/// expect_prefix 是原文前缀——消息对不上（有并发写入）时绝不截断，这是防错删的唯一闸门。
fn locate_cut_offset(data: &str, expect_prefix: &str) -> Result<usize, String> {
    if expect_prefix.is_empty() {
        return Err("编辑校验文本为空".into());
    }
    // 行解析与字节偏移平行推进（Null 占位保索引对齐，不匹配任何消息类型）
    let mut lines: Vec<Value> = Vec::new();
    let mut offsets: Vec<usize> = Vec::new();
    let mut off = 0;
    for line in data.split('\n') {
        offsets.push(off);
        let t = line.trim();
        lines.push(if t.is_empty() {
            Value::Null
        } else {
            serde_json::from_str::<Value>(t).unwrap_or(Value::Null)
        });
        off += line.len() + 1;
    }
    let branch = active_branch_set(&lines).ok_or("会话无活跃分支，无法编辑")?;
    let idx = last_branch_user_idx(&lines, &branch).ok_or("没有可编辑的用户消息")?;
    let original = extract_text(
        lines[idx]
            .get("message")
            .and_then(|m| m.get("content"))
            .unwrap_or(&Value::Null),
    )
    .ok_or("无法提取原消息文本")?;
    if !original.starts_with(expect_prefix) {
        return Err("消息内容已变化，编辑已取消（文件未修改）".into());
    }
    Ok(offsets[idx])
}

/// 编辑重发：把 jsonl 截断到「活跃分支最后一条 user 消息」之前（旧轮次整体移除），
/// 前端随后 stop + --resume 重启进程发送新文本——长驻进程的内存上下文无法回退，
/// 必须靠文件级回退 + 重启实现「忽略旧版本，按新版本重来」。
#[tauri::command]
pub async fn edit_resend(file: String, expect_prefix: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || edit_resend_inner(&file, &expect_prefix))
        .await
        .map_err(|e| e.to_string())?
}

fn edit_resend_inner(file: &str, expect_prefix: &str) -> Result<(), String> {
    let p = std::path::Path::new(file);
    // 安全校验：只动 ~/.claude/projects 下的 jsonl（与 delete_sessions 同款）
    if !p.starts_with(projects_root()) || p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
        return Err("仅允许编辑 ~/.claude/projects 下的会话文件".into());
    }
    let data = fs::read(p).map_err(|e| e.to_string())?;
    let text = std::str::from_utf8(&data).map_err(|_| String::from("会话文件不是合法 UTF-8"))?;
    let cut = locate_cut_offset(text, expect_prefix)?;
    backup_file_to_trash(p)?;
    // 原始字节切片 + 原子替换；绝不 serde 重序列化（会丢字段顺序与未知字段）
    let tmp = p.with_extension("cchive-tmp");
    fs::write(&tmp, &data[..cut]).map_err(|e| format!("写入临时文件失败: {e}"))?;
    fs::rename(&tmp, p).map_err(|e| format!("替换会话文件失败: {e}"))?;
    // rename 会刷新 mtime，压掉因此误亮的外部活跃；下一次真实写入自动解除
    crate::activity::suppress_active(file);
    Ok(())
}

/// uuid → 截断 offset（该 user 行的起始字节）。找不到＝消息已不在（分支切换
/// 或已被截断），不改文件
fn locate_cut_by_uuid(text: &str, uuid: &str) -> Result<usize, String> {
    let mut off = 0usize;
    for line in text.split('\n') {
        if !line.trim().is_empty() {
            if let Ok(v) = serde_json::from_str::<Value>(line) {
                if v.get("type").and_then(Value::as_str) == Some("user")
                    && v.get("uuid").and_then(Value::as_str) == Some(uuid)
                {
                    return Ok(off);
                }
            }
        }
        off += line.len() + 1;
    }
    Err("没找到该消息（会话可能已变化），未做修改".into())
}

/// 会话回退（/rewind 的 Restore conversation 等价物）：截断 jsonl 到指定
/// user 消息（uuid 定位）之前，之后的轮次整体移除；校验／备份／原子替换与
/// edit_resend 同款。前端须先 stop 进程再调用（绝无写入者时才动文件）
#[tauri::command]
pub async fn rewind_conversation(file: String, uuid: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || rewind_conversation_inner(&file, &uuid))
        .await
        .map_err(|e| e.to_string())?
}

pub fn rewind_conversation_inner(file: &str, uuid: &str) -> Result<(), String> {
    let p = std::path::Path::new(file);
    if !p.starts_with(projects_root()) || p.extension().and_then(|e| e.to_str()) != Some("jsonl") {
        return Err("仅允许回退 ~/.claude/projects 下的会话文件".into());
    }
    let data = fs::read(p).map_err(|e| e.to_string())?;
    let text = std::str::from_utf8(&data).map_err(|_| String::from("会话文件不是合法 UTF-8"))?;
    let cut = locate_cut_by_uuid(text, uuid)?;
    backup_file_to_trash(p)?;
    let tmp = p.with_extension("cchive-tmp");
    fs::write(&tmp, &data[..cut]).map_err(|e| format!("写入临时文件失败: {e}"))?;
    fs::rename(&tmp, p).map_err(|e| format!("替换会话文件失败: {e}"))?;
    crate::activity::suppress_active(file);
    Ok(())
}

// 测试体量大（构造 jsonl 场景多），独立文件维护
#[cfg(test)]
#[path = "chatlog_tests.rs"]
mod tests;
