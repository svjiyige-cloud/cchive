//! 按描述新建项目（p new 同款交互的 GUI 版）：
//! - 描述 → claude -p 生成 kebab-case 候选名（prompt 与解析规则同 p 的
//!   naming.ts 对齐：剥列表前缀/成对引号，容忍模型改吐 JSON 数组）
//! - 建目录（默认 ~/dev）＋订阅该目录（空勾选；随后新会话 init 时
//!   ensure_dir_session 自动把 sid 追进勾选）
//! - 全局快捷键唤起主窗口的新建弹窗（~/.claude/cchive-newproj.json）

use serde_json::{json, Value};
use std::path::PathBuf;
use tauri::{AppHandle, Emitter, Manager};

/// 默认全局快捷键：⌘⇧N（与终端 Ctrl+` 互不冲突）
const DEFAULT_SHORTCUT: &str = "CommandOrControl+Shift+N";
/// 候选名上限（与 p 的「生成 5 个」一致）
const MAX_NAMES: usize = 5;
/// claude -p 命名调用超时：模型偶发卡顿，不能把弹窗永远挂着
const SUGGEST_TIMEOUT_SECS: u64 = 60;

const NAME_RULES: &str = "\
- 只使用小写英文字母、数字和连字符
- 必须以字母开头
- 简洁、有意义、好记，优先 1-2 个词
- 数字直接跟在单词后面（如 blog2 而非 blog-2）";

fn cfg_path() -> PathBuf {
    let home = crate::paths::home_str();
    PathBuf::from(home)
        .join(".claude")
        .join("cchive-newproj.json")
}

fn read_shortcut() -> String {
    std::fs::File::open(cfg_path())
        .ok()
        .and_then(|f| serde_json::from_reader::<_, Value>(f).ok())
        .and_then(|v| v.get("shortcut").and_then(|s| s.as_str()).map(String::from))
        .unwrap_or_else(|| DEFAULT_SHORTCUT.into())
}

fn write_shortcut(s: &str) {
    let _ = std::fs::write(cfg_path(), json!({ "shortcut": s }).to_string());
}

/// 快捷键触发：主窗口置前（可能藏在菜单栏）＋通知前端打开新建弹窗
pub fn fire(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
    let _ = app.emit("cchive://newproj", ());
}

/// setup 阶段注册快捷键；失败不崩（println 留线索，设置里可改）
pub fn init(app: &AppHandle) {
    if let Err(e) = register(app, &read_shortcut()) {
        println!("[newproj] 全局快捷键注册失败（{e}），可在设置中重配");
    }
}

fn register(app: &AppHandle, s: &str) -> Result<(), String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let sc: tauri_plugin_global_shortcut::Shortcut = s
        .try_into()
        .map_err(|_| format!("快捷键字符串无法解析：{s}"))?;
    app.global_shortcut()
        .register(sc)
        .map_err(|e| format!("{e}"))
}

/// 是否本模块的快捷键触发（lib.rs 的 handler 里与终端快捷键分流）：
/// 配置字符串解析成 Shortcut 后等值比较（解析失败＝不是本模块的键）
pub fn is_mine(sc: &tauri_plugin_global_shortcut::Shortcut) -> bool {
    let cur: tauri_plugin_global_shortcut::Shortcut = match read_shortcut().as_str().try_into() {
        Ok(s) => s,
        Err(_) => return false,
    };
    sc == &cur
}

// ---------------- 候选名解析（口径同 p 的 naming.ts） ----------------

fn is_kebab(s: &str) -> bool {
    let b = s.as_bytes();
    if b.is_empty() || !b[0].is_ascii_lowercase() {
        return false;
    }
    b.iter()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// 剥列表前缀：数字编号（1.／1)／1、）后可有可无空白；bullet（-／*／•／·）与
/// 引用（>）后必须有空白——避免误剥 "-bot" 这类合法名。字符级扫描，多字节安全
fn strip_list_prefix(s: &str) -> &str {
    let mut it = s.char_indices();
    let Some((_, first)) = it.next() else {
        return s;
    };
    if first.is_ascii_digit() {
        if let Some((i, second)) = it.next() {
            if second == '.' || second == ')' || second == '、' {
                return s[i + second.len_utf8()..].trim_start();
            }
        }
        return s;
    }
    if first == '-' || first == '*' || first == '•' || first == '·' {
        if let Some((i, second)) = it.next() {
            if second.is_whitespace() {
                return s[i + second.len_utf8()..].trim_start();
            }
        }
        return s;
    }
    if first == '>' {
        let mut consumed = 0usize;
        for (i, c) in s.char_indices() {
            if c == '>' {
                consumed = i + c.len_utf8();
            } else if c.is_whitespace() {
                consumed = i + c.len_utf8();
                break;
            } else {
                return s; // > 后没空白：不是引用前缀
            }
        }
        return s[consumed..].trim_start();
    }
    s
}

/// 剥成对引号（中英文／反引号）
fn strip_quotes(s: &str) -> &str {
    let pairs = [
        ('"', '"'),
        ('\'', '\''),
        ('`', '`'),
        ('“', '”'),
        ('「', '」'),
        ('『', '』'),
    ];
    for (a, b) in pairs {
        if let Some(inner) = s.strip_prefix(a).and_then(|x| x.strip_suffix(b)) {
            return inner.trim();
        }
    }
    s
}

fn parse_names(raw: &str, max: usize) -> Vec<String> {
    // 模型有时无视格式要求改吐 JSON 数组，直接采纳
    if let Ok(v) = serde_json::from_str::<Value>(raw.trim()) {
        if let Some(arr) = v.as_array() {
            let names: Vec<String> = arr
                .iter()
                .filter_map(|x| x.as_str())
                .filter(|s| is_kebab(s))
                .map(String::from)
                .collect();
            if !names.is_empty() {
                return names.into_iter().take(max).collect();
            }
        }
    }
    let mut out: Vec<String> = Vec::new();
    for line in raw.lines() {
        let s = line.trim();
        if s.is_empty() || s.starts_with("```") {
            continue;
        }
        let s = strip_quotes(strip_list_prefix(s));
        if is_kebab(s) && !out.iter().any(|x| x == s) {
            out.push(s.to_string());
            if out.len() >= max {
                break;
            }
        }
    }
    out
}

/// 描述 → 候选项目名。exclude＝「换一批」要排除的已生成名称
#[tauri::command]
pub async fn newproj_suggest(
    description: String,
    exclude: Option<Vec<String>>,
) -> Result<Vec<String>, String> {
    let mut prompt = format!(
        "根据以下项目需求生成 5 个项目名称（kebab-case）：\n{description}\n\n命名规则：\n{NAME_RULES}\n\n输出格式：每行一个名称，不要编号、不要 markdown、不要任何解释。"
    );
    if let Some(ex) = exclude.filter(|v| !v.is_empty()) {
        prompt.push_str(&format!(
            "\n\n不要使用以下已生成过的名称：\n{}",
            ex.join("\n")
        ));
    }
    tokio::time::timeout(
        std::time::Duration::from_secs(SUGGEST_TIMEOUT_SECS),
        async {
            let exe = crate::cli::resolve_claude()?;
            let out = tokio::process::Command::new(&exe)
                .arg("-p")
                .arg(&prompt)
                .stdin(std::process::Stdio::null())
                .output()
                .await
                .map_err(|e| format!("运行 claude 失败: {e}"))?;
            if !out.status.success() {
                // 错误详情取尾部（有用的诊断通常在最后几行）
                let err_s = String::from_utf8_lossy(&out.stderr).trim().to_string();
                let n = err_s.chars().count();
                let tail: String = if n > 200 {
                    err_s.chars().skip(n - 200).collect()
                } else {
                    err_s
                };
                return Err(if tail.is_empty() {
                    format!("claude 退出码 {}", out.status.code().unwrap_or(-1))
                } else {
                    tail
                });
            }
            let names = parse_names(&String::from_utf8_lossy(&out.stdout), MAX_NAMES);
            if names.is_empty() {
                return Err("claude 未生成有效名称".into());
            }
            Ok(names)
        },
    )
    .await
    .map_err(|_| format!("claude 命名超时（{SUGGEST_TIMEOUT_SECS}s）"))?
}

/// 默认父目录：~/dev 存在用之，否则 $HOME（与全局终端起始目录同规则）
fn default_parent() -> PathBuf {
    let home = crate::paths::home_str();
    let dev = PathBuf::from(&home).join("dev");
    if dev.is_dir() {
        dev
    } else {
        PathBuf::from(home)
    }
}

fn expand_tilde(p: &str) -> PathBuf {
    crate::paths::expand_tilde(p)
}

/// 建目录＋订阅（空勾选）。目录名走 kebab 校验（天然防路径穿越）
#[tauri::command]
pub fn newproj_create(name: String, parent: Option<String>) -> Result<Value, String> {
    if !is_kebab(&name) {
        return Err("项目名仅允许小写字母、数字与连字符（字母开头）".into());
    }
    let base = parent
        .filter(|p| !p.trim().is_empty())
        .map(|p| expand_tilde(&p))
        .filter(|d| d.is_dir())
        .unwrap_or_else(default_parent);
    let dir = base.join(&name);
    if dir.exists() {
        return Err(format!("目录已存在：{}", dir.display()));
    }
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建目录失败: {e}"))?;
    // 订阅新目录（空勾选）：随后在项目里开新会话时 ensure_dir_session 自动补 sid
    crate::subs::save_dir_sub(dir.to_string_lossy().into_owned(), vec![]);
    Ok(json!({ "path": dir.to_string_lossy() }))
}

#[tauri::command]
pub fn newproj_get_settings() -> Value {
    json!({ "shortcut": read_shortcut() })
}

/// 改快捷键：先注册新值、成功才注销旧值（同 termwin 的原子策略）
#[tauri::command]
pub fn newproj_set_settings(app: AppHandle, shortcut: String) -> Result<Value, String> {
    use tauri_plugin_global_shortcut::GlobalShortcutExt;
    let cur = read_shortcut();
    if shortcut.is_empty() || shortcut == cur {
        return Ok(json!({ "shortcut": cur }));
    }
    let new_sc: tauri_plugin_global_shortcut::Shortcut = shortcut
        .as_str()
        .try_into()
        .map_err(|_| format!("快捷键字符串无法解析：{shortcut}"))?;
    app.global_shortcut()
        .register(new_sc)
        .map_err(|e| format!("注册失败（可能被其他应用占用）：{e}"))?;
    let old_sc: tauri_plugin_global_shortcut::Shortcut = cur
        .as_str()
        .try_into()
        .map_err(|_| format!("旧快捷键无法解析：{cur}"))?;
    let _ = app.global_shortcut().unregister(old_sc);
    write_shortcut(&shortcut);
    Ok(json!({ "shortcut": shortcut }))
}

// 测试体量增长后独立文件维护（与 store 同款 #[path] 模式）
#[cfg(test)]
#[path = "newproj_tests.rs"]
mod tests;
