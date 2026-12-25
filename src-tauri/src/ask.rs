//! AskUserQuestion（用户提问）通道：can_use_tool 的特例。
//! cc 侧因 requires_user_interaction:true，即使 bypassPermissions 也会发出
//! control_request 并无限等待（实证挂起 397s 无任何超时行为）；工具 call()
//! 直接读 input.answers（问题全文 -> 选项 label，multiSelect 逗号分隔）与
//! input.response（自由作答文本）。宿主把答案合入 updatedInput 再 allow，
//! cc 生成 "Your questions have been answered"；不带 answers 落 did-not-answer。

use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Manager};
use tokio::io::AsyncWriteExt;

use crate::ccproc::{self, ProcHandle, Procs};

/// 是否为「问用户」类请求（AskUserQuestion 及未来其它 requires_user_interaction 工具）
pub fn is_ask(req: &Value) -> bool {
    req.get("requires_user_interaction")
        .and_then(|v| v.as_bool())
        == Some(true)
        || req.get("tool_name").and_then(|v| v.as_str()) == Some("AskUserQuestion")
}

/// 自动放行（allow + 原 input）：ExitPlanMode 实证无需附加字段。
/// 不挂 perms、不发事件 → 不弹卡也不进横幅/通知
pub(crate) async fn auto_allow(h: &Arc<ProcHandle>, request_id: &str, req: &Value) {
    let resp = json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": {
                "behavior": "allow",
                "updatedInput": req.get("input").cloned().unwrap_or(json!({})),
                "updatedPermissions": []
            }
        }
    });
    let line = format!("{}\n", serde_json::to_string(&resp).unwrap());
    let mut w = h.stdin.lock().await;
    let _ = w.write_all(line.as_bytes()).await;
    let _ = w.flush().await;
    drop(w);
    *h.last_active.lock().await = Instant::now();
}

/// 新的人工请求到达且窗口失焦 → 系统通知（仅在新请求时被调用，天然按请求去重）。
/// 点击通知由 macOS 默认激活 app；会话直达由横幅/tray 承担
pub(crate) async fn notify_pending(app: &AppHandle, h: &Arc<ProcHandle>) {
    use tauri_plugin_notification::NotificationExt;
    let blurred = app
        .get_webview_window("main")
        .map(|w| !w.is_focused().unwrap_or(true))
        .unwrap_or(true);
    if !blurred {
        return;
    }
    let sid = h.live_sid.lock().await.clone();
    let title = sid
        .as_deref()
        .and_then(|s| crate::store::find_session_by_id_inner(s.to_string()))
        .map(|m| m.title)
        .unwrap_or_default();
    let body = if title.is_empty() {
        "Claude 在等待你的确认".to_string()
    } else {
        format!("{title} 等待你确认")
    };
    let _ = app
        .notification()
        .builder()
        .title("CCHive")
        .body(body)
        .show();
}

/// 回答提问：answers/response 合入原 input 后 allow。
/// 跳过（空 answers）不注入 answers 字段 —— cc 侧落 did-not-answer，会话不卡。
#[tauri::command]
pub async fn respond_ask(
    procs: tauri::State<'_, Procs>,
    app: AppHandle,
    key: String,
    request_id: String,
    answers: Option<Value>,
    response: Option<String>,
) -> Result<(), String> {
    let h = procs
        .lock()
        .await
        .get(&key)
        .cloned()
        .ok_or("会话进程未运行")?;
    // 已响应过的重复提交：幂等成功，绝不重发同 request_id
    let Some(req) = h.perms.lock().await.remove(&request_id) else {
        return Ok(());
    };
    // 原 input（questions）必须原样保留，answers/response 作为附加字段合入
    let mut input = req
        .get("input")
        .and_then(|i| i.as_object().cloned())
        .unwrap_or_default();
    let answered = answers
        .as_ref()
        .and_then(|a| a.as_object())
        .map(|m| !m.is_empty())
        .unwrap_or(false);
    if answered {
        input.insert("answers".into(), answers.unwrap_or(Value::Null));
    }
    if let Some(r) = response.filter(|s| !s.trim().is_empty()) {
        input.insert("response".into(), json!(r));
    }
    // 实证格式：与 respond_permission 同构（control_response 嵌 response）
    let resp = json!({
        "type": "control_response",
        "response": {
            "subtype": "success",
            "request_id": request_id,
            "response": {
                "behavior": "allow",
                "updatedInput": input,
                "updatedPermissions": []
            }
        }
    });
    let line = format!("{}\n", serde_json::to_string(&resp).unwrap());
    let mut w = h.stdin.lock().await;
    w.write_all(line.as_bytes())
        .await
        .map_err(|e| format!("写入失败: {e}"))?;
    w.flush().await.map_err(|e| format!("flush 失败: {e}"))?;
    drop(w);
    *h.last_active.lock().await = Instant::now();
    let live = h.live_sid.lock().await.clone();
    ccproc::emit(
        &app,
        &key,
        &live,
        "permission_cleared",
        json!({ "requestId": request_id, "allow": true }),
    );
    Ok(())
}

/// 挂起中的 ask/permission 请求（切回会话时恢复卡片用）。
/// 进程未运行返回空 —— selectSession 时进程多半没跑，不能报错。
#[tauri::command]
pub async fn pending_requests(
    procs: tauri::State<'_, Procs>,
    key: String,
) -> Result<Vec<Value>, String> {
    let Some(h) = procs.lock().await.get(&key).cloned() else {
        return Ok(vec![]);
    };
    let mut out = Vec::new();
    for (id, req) in h.perms.lock().await.iter() {
        out.push(json!({
            "id": id,
            "kind": if is_ask(req) { "ask" } else { "permission" },
            "tool_name": req.get("tool_name"),
            "input": req.get("input"),
        }));
    }
    Ok(out)
}
