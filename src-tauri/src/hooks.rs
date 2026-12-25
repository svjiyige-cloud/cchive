//! cc hooks 安装管理：往 ~/.claude/settings.json 合并/剔除 cchive 的
//! beacon hook 条目（事件打点见 activity.rs 的 beacon 段）。
//! 原则：只动自己名下的条目（command 含 /cchive/hook.cjs 即视为 ours），
//! 用户已有 hooks 原样保留；写回走 tmp+rename 原子替换。

use serde_json::{json, Value};
use std::path::{Path, PathBuf};

/// hook 脚本落盘位置与 settings 里的命令（含路径即 ours 标识）
fn hook_script_path() -> PathBuf {
    crate::paths::home_dir()
        .join(".cache")
        .join("cchive")
        .join("hook.cjs")
}

fn cc_settings_path() -> PathBuf {
    crate::paths::home_dir()
        .join(".claude")
        .join("settings.json")
}

/// 覆盖打点全生命周期的事件集：提交/工具前后/通知(等权限)/回合结束/会话起止
const HOOK_EVENTS: [&str; 7] = [
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "Notification",
    "Stop",
    "SessionStart",
    "SessionEnd",
];

/// unix 回退形态（Windows 分支的 command 形态不同，见 hook_command）
#[cfg(not(windows))]
const HOOK_COMMAND: &str = "node \"$HOME/.cache/cchive/hook.cjs\"";

/// hook 由 cc 子进程经 shell 执行，CCHive（GUI）拉起的 cc 只继承 app 的精简
/// PATH，`node` 往往不在其中——打点全部 127 失败（绿点只剩 jsonl 写入兜底）。
/// 安装时探测绝对路径写死进 command；找不到再退回裸 node（终端启动的场景可用）。
/// Windows：cc 经 cmd 执行 hook，环境变量引用是 %USERPROFILE% 形态且 node 是
/// node.exe（HOMEDRIVE+HOMEPATH 拼接展开用户目录，双引号裹路径防空格）
fn hook_command() -> String {
    #[cfg(windows)]
    {
        if let Ok(path) = std::env::var("PATH") {
            for dir in path.split(';') {
                if !dir.is_empty() {
                    let p = Path::new(dir).join("node.exe");
                    if p.is_file() {
                        return format!("\"{}\" \"%USERPROFILE%\\.cache\\cchive\\hook.cjs\"", p.display());
                    }
                }
            }
        }
        // 探测不到绝对路径，退回裸 node（PATH 齐全的场景可用，与 unix 回退同语义）
        return "node \"%USERPROFILE%\\.cache\\cchive\\hook.cjs\"".into();
    }
    #[cfg(not(windows))]
    {
        if let Ok(path) = std::env::var("PATH") {
            for dir in path.split(':') {
                if !dir.is_empty() {
                    let p = Path::new(dir).join("node");
                    if p.is_file() {
                        return format!("{} \"$HOME/.cache/cchive/hook.cjs\"", p.display());
                    }
                }
            }
        }
        for p in [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
        ] {
            if Path::new(p).is_file() {
                return format!("{p} \"$HOME/.cache/cchive/hook.cjs\"");
            }
        }
        HOOK_COMMAND.to_string()
    }
}

/// 脚本源在仓库 `scripts/hook.cjs`（beacon 打点 + 判官入口），编译期内嵌。
/// 判官逻辑在 `scripts/judge.cjs`（hook.cjs 运行时 require 同目录文件，
/// 2026-12-13 拆分防单文件触行数守卫——两个文件必须一起落盘）。
const HOOK_CJS: &str = include_str!("../../scripts/hook.cjs");
const JUDGE_CJS: &str = include_str!("../../scripts/judge.cjs");

fn is_ours(entry: &Value) -> bool {
    entry
        .get("hooks")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter().any(|h| {
                h.get("command")
                    .and_then(Value::as_str)
                    // Windows command 里是反斜杠路径（cmd 执行形态），归一后同判
                    .is_some_and(|c| c.replace('\\', "/").contains("/cchive/hook.cjs"))
            })
        })
        .unwrap_or(false)
}

/// 注入路径版安装/卸载（测试用）：install 时同时覆写 hook 脚本本体。
/// 返回 settings 是否发生变更（重复安装幂等）。
fn hook_apply_at(settings: &Path, script: &Path, install: bool) -> Result<bool, String> {
    if install {
        if let Some(dir) = script.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        std::fs::write(script, HOOK_CJS).map_err(|e| format!("写 hook 脚本失败: {e}"))?;
        // 判官模块与入口同目录（hook.cjs 里 require("./judge.cjs")）
        if let Some(dir) = script.parent() {
            std::fs::write(dir.join("judge.cjs"), JUDGE_CJS)
                .map_err(|e| format!("写 judge 脚本失败: {e}"))?;
        }
    }
    let mut root: Value = std::fs::read_to_string(settings)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_else(|| json!({}));
    if !root.is_object() {
        return Err("settings.json 顶层不是对象，拒绝改写".into());
    }
    let mut changed = false;
    if install {
        // 已存在同名事件（含用户自己的条目）原样保留，ours 剔旧后追加
        let mut merged: serde_json::Map<String, Value> = root
            .get("hooks")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let cmd = hook_command();
        for ev in HOOK_EVENTS {
            let existing: Vec<Value> = merged
                .remove(ev)
                .and_then(|v| v.as_array().cloned())
                .unwrap_or_default();
            // 用户条目保留；ours 条目同款 command 原样保留（启动期重刷不写盘），
            // 旧版 command（裸 node 等）丢弃待替换
            let mut arr: Vec<Value> = Vec::new();
            let mut ours_kept = false;
            for e in existing {
                if !is_ours(&e) {
                    arr.push(e);
                } else if !ours_kept
                    && e.get("hooks").and_then(Value::as_array).is_some_and(|hs| {
                        hs.iter()
                            .any(|h| h.get("command").and_then(Value::as_str) == Some(cmd.as_str()))
                    })
                {
                    arr.push(e);
                    ours_kept = true;
                }
            }
            if !ours_kept {
                arr.push(json!({ "hooks": [ { "type": "command", "command": cmd } ] }));
                changed = true;
            }
            merged.insert(ev.to_string(), Value::Array(arr));
        }
        root["hooks"] = Value::Object(merged);
    } else {
        let Some(hooks) = root.get_mut("hooks").and_then(Value::as_object_mut) else {
            return Ok(false);
        };
        for (_, arr) in hooks.iter_mut() {
            if let Some(a) = arr.as_array_mut() {
                let before = a.len();
                a.retain(|e| !is_ours(e));
                if a.len() != before {
                    changed = true;
                }
            }
        }
        hooks.retain(|_, v| !v.as_array().is_some_and(|a| a.is_empty()));
        if hooks.is_empty() {
            root.as_object_mut().unwrap().remove("hooks");
        }
    }
    if changed {
        let tmp = settings.with_extension("json.cchive-tmp");
        std::fs::write(
            &tmp,
            serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?,
        )
        .map_err(|e| format!("写临时文件失败: {e}"))?;
        std::fs::rename(&tmp, settings).map_err(|e| format!("替换 settings 失败: {e}"))?;
    }
    Ok(changed)
}

fn hook_installed_at(settings: &Path) -> bool {
    std::fs::read_to_string(settings)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| {
            v.get("hooks").and_then(Value::as_object).map(|h| {
                h.values()
                    .any(|arr| arr.as_array().is_some_and(|a| a.iter().any(is_ours)))
            })
        })
        .unwrap_or(false)
}

pub fn hook_install_inner() -> Result<(), String> {
    hook_apply_at(&cc_settings_path(), &hook_script_path(), true).map(|_| ())
}

pub fn hook_remove_inner() -> Result<(), String> {
    hook_apply_at(&cc_settings_path(), &hook_script_path(), false).map(|_| ())
}

pub fn hook_installed_at_inner() -> bool {
    hook_installed_at(&cc_settings_path())
}

/// 安装/卸载 cc 活跃打点 hook（设置菜单开关）
#[tauri::command]
pub fn hook_set(install: bool) -> Result<(), String> {
    if install {
        hook_install_inner()
    } else {
        hook_remove_inner()
    }
}

#[tauri::command]
pub fn hook_installed() -> bool {
    hook_installed_at_inner()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// settings 合并：保留用户已有 hooks 条目、ours 幂等不重复、卸载后干净
    #[test]
    fn hook_apply_preserves_user_entries() {
        let dir = std::env::temp_dir().join(format!("cchive-test-hk-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let settings = dir.join("settings.json");
        let script = dir.join("hook.cjs");
        std::fs::write(
            &settings,
            r#"{"model": "opus", "hooks": {"PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "/usr/bin/python3 net-guard.py"}]}]}}"#,
        )
        .unwrap();

        hook_apply_at(&settings, &script, true).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
        let pre = v["hooks"]["PreToolUse"].as_array().unwrap();
        assert_eq!(pre.len(), 2, "用户条目保留 + ours 追加");
        assert!(pre.iter().any(|e| e["matcher"] == "Bash"), "用户条目在前");
        assert!(pre.iter().any(is_ours));
        assert!(v["hooks"]["UserPromptSubmit"]
            .as_array()
            .unwrap()
            .iter()
            .any(is_ours));
        assert_eq!(v["model"], "opus", "无关字段不动");
        assert!(script.exists(), "hook 脚本已落盘");

        // 重复安装幂等
        hook_apply_at(&settings, &script, true).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
        assert_eq!(v["hooks"]["PreToolUse"].as_array().unwrap().len(), 2);

        // 卸载：只剩用户条目
        hook_apply_at(&settings, &script, false).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
        let pre = v["hooks"]["PreToolUse"].as_array().unwrap();
        assert_eq!(pre.len(), 1);
        assert!(pre.iter().all(|e| !is_ours(e)));
        assert!(v["hooks"]
            .as_object()
            .unwrap()
            .iter()
            .all(|(_, a)| !a.as_array().unwrap().is_empty()));

        // 无 hooks 的 settings 卸载 → 无变更、键不凭空出现
        let bare = dir.join("bare.json");
        std::fs::write(&bare, "{}").unwrap();
        assert!(!hook_apply_at(&bare, &script, false).unwrap());
        assert!(!hook_installed_at(&bare));

        // 同款 command 重装幂等：不再报告变更（启动期重刷不写盘）
        hook_apply_at(&settings, &script, true).unwrap();
        assert!(
            !hook_apply_at(&settings, &script, true).unwrap(),
            "同款 command 重装应无变更"
        );

        // 旧版裸 node command：重装时替换为当前探测版
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
        let mut legacy = v.clone();
        legacy["hooks"]["PostToolUse"][0]["hooks"][0]["command"] =
            json!("node \"$HOME/.cache/cchive/hook.cjs\"");
        std::fs::write(&settings, serde_json::to_string(&legacy).unwrap()).unwrap();
        assert!(
            hook_apply_at(&settings, &script, true).unwrap(),
            "旧 command 需替换"
        );
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
        let ours_cmd = v["hooks"]["PostToolUse"][0]["hooks"][0]["command"]
            .as_str()
            .unwrap();
        assert_ne!(
            ours_cmd, "node \"$HOME/.cache/cchive/hook.cjs\"",
            "裸 node 已被替换"
        );
        assert!(ours_cmd.contains("/cchive/hook.cjs"), "仍是 ours 标识");

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
