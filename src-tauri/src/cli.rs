//! claude CLI 定位：从 ccproc 拆出的纯路径探测（ccproc 体积守卫）。
//! GUI app 的 PATH 往往不全，按候选位置探测，末位回退 which。

use serde_json::{json, Value};
use std::path::PathBuf;

/// 找 claude 可执行文件；CCHIVE_CLAUDE 显式指定优先。
#[tauri::command]
pub fn resolve_claude() -> Result<PathBuf, String> {
    if let Ok(p) = std::env::var("CCHIVE_CLAUDE") {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Ok(pb);
        }
    }
    let home = crate::paths::home_dir();
    let mut candidates: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        // Windows：native installer 落 %USERPROFILE%\.local\bin\claude.exe（主流
        // 形态）。npm -g 的 .cmd 垫片不进候选——CreateProcess 不直接执行
        // 批处理，spawn 会失败；npm 形态请用 CCHIVE_CLAUDE 显式指定
        candidates.push(home.join(".local").join("bin").join("claude.exe"));
    } else {
        candidates.push(PathBuf::from("/opt/homebrew/bin/claude"));
        candidates.push(PathBuf::from("/usr/local/bin/claude"));
        if !home.as_os_str().is_empty() {
            for d in [
                ".local/bin",
                ".claude/local",
                ".nvm/versions",
                ".volta/bin",
                "bin",
            ] {
                candidates.push(home.join(d).join("claude"));
            }
            // nvm 的版本目录结构特殊，扫一层
            let nvm = home.join(".nvm/versions/node");
            if let Ok(rd) = std::fs::read_dir(&nvm) {
                let mut vers: Vec<_> = rd.flatten().collect();
                vers.sort_by(|a, b| b.file_name().cmp(&a.file_name()));
                for v in vers {
                    candidates.push(v.path().join("bin").join("claude"));
                }
            }
        }
    }
    for c in candidates {
        if c.exists() {
            return Ok(c);
        }
    }
    // 最后试 PATH（unix 用 which，Windows 用 where——.cmd 垫片忽略，同上理由）
    let probe = if cfg!(windows) { "where" } else { "which" };
    if let Ok(out) = std::process::Command::new(probe).arg("claude").output() {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let hit = s
                .lines()
                .find(|l| l.trim().to_lowercase().ends_with(".exe"));
            if let Some(l) = hit {
                return Ok(PathBuf::from(l.trim()));
            }
        }
    }
    Err("找不到 claude CLI，可在环境变量 CCHIVE_CLAUDE 中指定路径".into())
}

// ---------------- cc 版本检查与自更新 ----------------

/// 语义化版本比较（按 . 分段数字逐位比，缺位补 0）
fn ver_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let num = |s: &str| -> Vec<u64> { s.split('.').map(|x| x.parse().unwrap_or(0)).collect() };
    let (pa, pb) = (num(a), num(b));
    for i in 0..pa.len().max(pb.len()) {
        let (x, y) = (
            pa.get(i).copied().unwrap_or(0),
            pb.get(i).copied().unwrap_or(0),
        );
        if x != y {
            return x.cmp(&y);
        }
    }
    std::cmp::Ordering::Equal
}

/// 当前版本：`claude --version` 输出形如「2.1.295 (Claude Code)」，取首个数字开头的 token
#[tauri::command]
pub async fn cc_check_update() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let exe = resolve_claude()?;
        let cur = std::process::Command::new(&exe)
            .arg("--version")
            .output()
            .map_err(|e| format!("运行 --version 失败: {e}"))?;
        let s = String::from_utf8_lossy(&cur.stdout).trim().to_string();
        let current = s
            .split_whitespace()
            .find(|t| t.starts_with(|c: char| c.is_ascii_digit()))
            .unwrap_or(&s)
            .to_string();
        // 最新版本：npm registry 的 latest（官方分发主渠道；curl 零依赖）
        let reg = std::process::Command::new("curl")
            .args([
                "-sS",
                "--max-time",
                "10",
                "https://registry.npmjs.org/@anthropic-ai/claude-code/latest",
            ])
            .output()
            .map_err(|e| format!("请求 registry 失败: {e}"))?;
        let body = String::from_utf8_lossy(&reg.stdout);
        let v: Value =
            serde_json::from_str(&body).map_err(|e| format!("解析 registry 响应失败: {e}"))?;
        let latest = v
            .get("version")
            .and_then(|x| x.as_str())
            .ok_or("registry 响应缺少 version 字段")?
            .to_string();
        Ok(json!({ "current": current, "latest": latest, "upToDate": ver_cmp(&current, &latest) != std::cmp::Ordering::Less }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 自更新：走 cc 官方 `claude update` 通道（native／npm 安装通吃），
/// 等待完成返回合并输出（成败原因都在里面，由前端展示）
#[tauri::command]
pub async fn cc_update() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let exe = resolve_claude()?;
        let out = std::process::Command::new(&exe)
            .arg("update")
            .output()
            .map_err(|e| format!("运行 update 失败: {e}"))?;
        let mut s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        if !err.is_empty() {
            if !s.is_empty() {
                s.push('\n');
            }
            s.push_str(&err);
        }
        Ok(s)
    })
    .await
    .map_err(|e| e.to_string())?
}
