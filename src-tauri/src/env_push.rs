//! 环境同步（多设备协同 P5）：把本机 ~/.claude 全目录（配置类内容）推送到
//! 远端 agent。增量：env_stat 取远端文件清单，只传 新增/尺寸变化 的文件
//! （v3 agent；旧版降级全量）。不删除远端多余文件——服务器自建内容不碰。
//! mcpServers 清单照旧：url 型 ready 直搬、stdio 型 manual 供人工部署参考。

use crate::delegate::{b64_encode, dyn_timeout, find_device};
use crate::devices::{device_call, Device};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;
use std::time::Duration;

/// 环境同步的顶层排除（运行时数据/凭据/本机状态——与 agent 端 ENV_SKIP_TOP
/// 同口径）：会话走 session_import/export 通道、plugins 远端自装、hooks/settings
/// 绑定本机路径不搬。其余（CLAUDE.md/rules/skills/agents/commands 及用户自拆
/// 的任意目录）全部覆盖。
const ENV_SKIP_TOP: &[&str] = &[
    "projects",
    "plugins",
    "cache",
    "debug",
    "downloads",
    "file-history",
    "ide",
    "jobs",
    "paste-cache",
    "plans",
    "session-env",
    "sessions",
    "shell-snapshots",
    "state",
    "sync-trash",
    "tasks",
    "telemetry",
    "backups",
    "daemon",
    "hooks",
    "todos",
    "statsig",
    "history.jsonl",
    "settings.json",
    ".DS_Store",
];

/// 单文件上限（8MB：超大的属异常/数据文件，不进环境通道）
const MAX_FILE: u64 = 8 * 1024 * 1024;

/// 收集本机环境清单（rel → size）；skills/ 顶层子目录应用设备 skillExclude
fn walk_env(claude: &Path, d: &Device, out: &mut BTreeMap<String, u64>) {
    fn rec(dir: &Path, rel: &str, d: &Device, out: &mut BTreeMap<String, u64>) {
        let Ok(ents) = std::fs::read_dir(dir) else { return };
        for e in ents.flatten() {
            let name = match e.file_name().into_string() {
                Ok(n) => n,
                Err(_) => continue,
            };
            let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if name.starts_with('.') && name != ".DS_Store" {
                // 隐藏文件排除（.DS_Store 显式在 ENV_SKIP_TOP；其余 .xxx 运行态）
                continue;
            }
            if ENV_SKIP_TOP.contains(&r.split('/').next().unwrap_or("")) {
                continue;
            }
            let p = e.path();
            if p.is_dir() {
                // skillExclude：skills/<name> 顶层目录（等于或前缀匹配）
                if rel == "skills"
                    && d
                        .skill_exclude
                        .iter()
                        .any(|x| name == *x || name.starts_with(x.as_str()))
                {
                    continue;
                }
                rec(&p, &r, d, out);
            } else if p.is_file() {
                if let Ok(md) = p.metadata() {
                    if md.len() <= MAX_FILE {
                        out.insert(r, md.len());
                    }
                }
            }
        }
    }
    rec(claude, "", d, out);
}

pub fn env_push_inner(device: &str, force: bool) -> Result<Value, String> {
    let d = find_device(device)?;
    let home = crate::paths::home_str();
    let claude = Path::new(&home).join(".claude");

    // 本机环境清单 → 与远端 env_stat 比对 → 只传差异（v3；旧 agent 降级全量）
    let mut local: BTreeMap<String, u64> = BTreeMap::new();
    walk_env(&claude, &d, &mut local);
    let remote: BTreeMap<String, u64> = device_call(&d, "env_stat", json!({}), Duration::from_secs(30))
        .ok()
        .and_then(|v| {
            v.get("files").and_then(|f| f.as_object()).map(|m| {
                m.iter()
                    .filter_map(|(k, x)| {
                        x.get("size").and_then(|s| s.as_u64()).map(|s| (k.clone(), s))
                    })
                    .collect()
            })
        })
        .unwrap_or_default();

    let mut files: Vec<Value> = Vec::new();
    let mut total: u64 = 0;
    let mut unchanged = 0usize;
    for (rel, size) in &local {
        let need = force || remote.get(rel) != Some(size);
        if !need {
            unchanged += 1;
            continue;
        }
        if let Ok(b) = std::fs::read(claude.join(rel)) {
            total += b.len() as u64;
            files.push(json!({ "path": rel, "b64": b64_encode(&b) }));
        }
    }

    // mcpServers 分类（~/.claude.json；不属于 ~/.claude 树，单独带）
    let mut ready = serde_json::Map::new();
    let mut manual: Vec<Value> = Vec::new();
    let mut excluded_mcp: Vec<String> = Vec::new();
    if let Ok(txt) = std::fs::read_to_string(Path::new(&home).join(".claude.json")) {
        if let Ok(cfg) = serde_json::from_str::<Value>(&txt) {
            if let Some(servers) = cfg.get("mcpServers").and_then(|v| v.as_object()) {
                for (name, s) in servers {
                    if d
                        .mcp_exclude
                        .iter()
                        .any(|x| name == x || name.starts_with(x.as_str()))
                    {
                        excluded_mcp.push(name.clone());
                        continue;
                    }
                    let is_url = s.get("type").and_then(|v| v.as_str()) == Some("http")
                        || s.get("url").is_some();
                    if is_url {
                        ready.insert(name.clone(), s.clone());
                    } else {
                        manual.push(json!({
                            "name": name,
                            "command": s.get("command").cloned().unwrap_or(Value::Null),
                            "args": s.get("args").cloned().unwrap_or(Value::Null),
                            "note": "stdio 型：服务器需自行部署（路径/依赖与本机不同）",
                        }));
                    }
                }
            }
        }
    }

    let manifest = json!({ "ready": ready, "manual": manual, "excluded": excluded_mcp });
    device_call(
        &d,
        "env_sync",
        json!({ "files": files, "mcp_manifest": manifest }),
        dyn_timeout(total * 2),
    )?;
    Ok(json!({
        "files_sent": files.len(),
        "files_unchanged": unchanged,
        "bytes_sent": total,
        "excluded_mcp": excluded_mcp,
        "manual_mcp": manual.len(),
        "forced": force,
    }))
}

/// 桌面态前端 invoke（远程态/MCP 走 http.rs dispatch 的 env_push op）
#[tauri::command]
pub async fn env_push(device: String, force: Option<bool>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || env_push_inner(&device, force.unwrap_or(false)))
        .await
        .map_err(|e| e.to_string())?
}
