// ─── 设置 →「MCP」一键安装（2026-11-02，对齐 unified-collector 的 mcp_install.rs）───
// 把 cchive MCP 装进本机 Claude Code：自更新通道的 tarball（CF Worker manifest +
// COS 自包含包）与 MCP 自更新（mcp/src/updater.ts）共用版本目录体系：
//   ~/.local/share/cchive/mcp/<version>/   npm pack 形态（dist 预编译、依赖内嵌）
//   ~/.local/share/cchive/mcp/current      符号链接 → 当前版本目录
// claude mcp 配置指向固定入口 current/dist/index.js——升级 = 换链接，配置永不动。
//
// 与 collector 的差异：cchive MCP 走本机回环 HTTP，无 PAT/云端身份——注册
// 命令不需要任何 -e 环境变量（collector 的 PAT 不落 history 在此不适用）。
//
// 三个命令：
//   mcp_install_status()          探测 node/claude（login shell——GUI PATH 不含
//                                 用户 shell 路径，zsh -l 才能找到 nvm/homebrew
//                                 装的 CLI）+ 已装版本/入口
//   mcp_install_latest()          读 manifest → 下载 tarball → 解压 → 换 current
//   mcp_register_claude(...)      claude mcp remove/add（argv 直传不经 shell）
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Command;

/// 出网请求统一带真实浏览器 UA（用户全局规矩：裸 UA 是自曝身份）。
const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36";
const DEFAULT_MANIFEST: &str = "https://cchive.instantdb.pro/mcp/latest.json";

/// 版本包根目录（与 MCP src/updater.ts 的 MCP_DIR 同一口径）。
fn mcp_dir() -> PathBuf {
    home().join(".local").join("share").join("cchive").join("mcp")
}

fn home() -> PathBuf {
    if let Some(h) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        return PathBuf::from(h);
    }
    // 兜底：拿不到 HOME 时用当前目录（安装会失败但不 panic）
    PathBuf::from(".")
}

/// manifest 端点（本地调试可用 CCHIVE_MCP_MANIFEST 覆盖）。
fn manifest_url() -> String {
    std::env::var("CCHIVE_MCP_MANIFEST").unwrap_or_else(|_| DEFAULT_MANIFEST.to_string())
}

/// login shell 跑一条命令（GUI PATH 陷阱：launchd 环境无 nvm/homebrew 路径，
/// zsh -l 跑用户 profile 才解析得到 node/claude）。返回 (stdout, stderr)。
fn login_shell(cmd: &str) -> Result<(String, String), String> {
    let shell = if cfg!(windows) {
        return Command::new("cmd")
            .args(["/C", cmd])
            .output()
            .map(|o| {
                (
                    String::from_utf8_lossy(&o.stdout).to_string(),
                    String::from_utf8_lossy(&o.stderr).to_string(),
                )
            })
            .map_err(|e| e.to_string());
    } else if Path::new("/bin/zsh").exists() {
        ("/bin/zsh", vec!["-lc", cmd])
    } else {
        ("/bin/bash", vec!["-lc", cmd])
    };
    let out = Command::new(shell.0)
        .args(&shell.1)
        .output()
        .map_err(|e| format!("shell 执行失败: {e}"))?;
    Ok((
        String::from_utf8_lossy(&out.stdout).to_string(),
        String::from_utf8_lossy(&out.stderr).to_string(),
    ))
}

/// 读目录里 package.json 的 version（tarball 解压后即 npm pack 形态）。
fn pkg_version(dir: &Path) -> Option<String> {
    let txt = std::fs::read_to_string(dir.join("package.json")).ok()?;
    serde_json::from_str::<Value>(&txt)
        .ok()?
        .get("version")?
        .as_str()
        .map(String::from)
}

/// current 链接指向的版本目录的版本号（链接断/未装返回 None）。
fn current_version() -> Option<String> {
    let cur = mcp_dir().join("current");
    let target = std::fs::read_link(&cur).ok()?;
    // 相对链接按 current 所在目录解析
    let target = if target.is_absolute() {
        target
    } else {
        cur.parent()?.join(target)
    };
    pkg_version(&target)
}

/// ─── 状态探测：前端打开 MCP 设置页即调 ───
#[tauri::command]
pub async fn mcp_install_status() -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let (out, _) = login_shell("command -v node && node -v").unwrap_or_default();
        let mut lines = out.lines().filter(|l| !l.trim().is_empty());
        let node_path = lines.next().map(str::trim).map(String::from);
        let node_version = lines.next().map(str::trim).map(String::from);
        let (cout, _) = login_shell("command -v claude").unwrap_or_default();
        let claude_path = cout
            .lines()
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(String::from);
        // 已注册（best-effort，claude CLI 慢/失败不影响状态展示）
        let registered = login_shell("claude mcp list 2>/dev/null")
            .map(|(o, _)| o.lines().any(|l| l.trim_start().starts_with("cchive")))
            .unwrap_or(false);
        Ok(json!({
            "nodePath": node_path,
            "nodeVersion": node_version,
            "claudePath": claude_path,
            "installedVersion": current_version(),
            "registered": registered,
            "installDir": mcp_dir().join("current").join("dist").join("index.js"),
            "manifestUrl": manifest_url(),
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// ─── 安装/升级到 manifest 最新版 ───
#[tauri::command]
pub async fn mcp_install_latest() -> Result<Value, String> {
    let client = reqwest::Client::builder()
        .user_agent(UA)
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let url = manifest_url();
    let rel: Value = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("读取 manifest 失败: {e}"))?
        .error_for_status()
        .map_err(|e| format!("manifest HTTP 错误: {e}"))?
        .json()
        .await
        .map_err(|e| format!("manifest 解析失败: {e}"))?;
    let version = rel
        .get("version")
        .and_then(|v| v.as_str())
        .ok_or("manifest 缺 version")?
        .to_string();
    let download = rel
        .get("url")
        .and_then(|v| v.as_str())
        .ok_or("manifest 缺 url")?
        .to_string();
    // 版本号即目录名——形状闸防路径注入
    if version.is_empty()
        || !version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
    {
        return Err("bad version".into());
    }
    if !download.starts_with("https://") && !download.starts_with("http://") {
        return Err("bad url".into());
    }
    let bytes = client
        .get(&download)
        .send()
        .await
        .map_err(|e| format!("下载失败: {e}"))?
        .error_for_status()
        .map_err(|e| format!("下载失败: {e}"))?
        .bytes()
        .await
        .map_err(|e| format!("下载失败: {e}"))?
        .to_vec();
    install_bytes(version, bytes).await
}

/// 落盘 + 解压 + 版本目录 + current 链接（blocking 线程）。
async fn install_bytes(version: String, bytes: Vec<u8>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = mcp_dir();
        let dir = root.join(&version);
        // 幂等：同版本已在（另一进程/上次装过）直接换链接
        if dir.join("dist").join("loader.js").exists() {
            point_current(&root, &dir)?;
            return Ok(json!({ "dir": dir, "version": version }));
        }
        std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        // 写 tmp tgz → 系统 tar 解压（macOS/Linux/Win10+ 都有 tar）
        let tmp = root.join(format!(".tmp-install-{}-{}", std::process::id(), timestamp_ms()));
        std::fs::create_dir_all(&tmp).map_err(|e| e.to_string())?;
        let tgz = tmp.join("pkg.tgz");
        std::fs::write(&tgz, &bytes).map_err(|e| e.to_string())?;
        let st = Command::new("tar")
            .args(["-xzf"])
            .arg(&tgz)
            .arg("-C")
            .arg(&tmp)
            .output()
            .map_err(|e| format!("tar 执行失败: {e}"))?;
        if !st.status.success() {
            let err = String::from_utf8_lossy(&st.stderr).to_string();
            let _ = std::fs::remove_dir_all(&tmp);
            return Err(format!("解压失败: {}", err.chars().take(120).collect::<String>()));
        }
        let pkg = tmp.join("package");
        if !pkg.join("dist").join("loader.js").exists() {
            let _ = std::fs::remove_dir_all(&tmp);
            return Err("包形状不对（无 dist/loader.js）".into());
        }
        if dir.exists() {
            let _ = std::fs::remove_dir_all(&dir);
        }
        std::fs::rename(&pkg, &dir).map_err(|e| format!("安装移动失败: {e}"))?;
        let _ = std::fs::remove_dir_all(&tmp);
        point_current(&root, &dir)?;
        Ok(json!({ "dir": dir, "version": version }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 换 current 符号链接（已存在先删；目录形态残留也清）。
fn point_current(root: &Path, target: &Path) -> Result<(), String> {
    let cur = root.join("current");
    if let Ok(meta) = std::fs::symlink_metadata(&cur) {
        if meta.is_dir() && !meta.file_type().is_symlink() {
            let _ = std::fs::remove_dir_all(&cur);
        } else {
            let _ = std::fs::remove_file(&cur);
        }
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, &cur).map_err(|e| format!("current 链接失败: {e}"))?;
    #[cfg(windows)]
    {
        // Windows 符号链接要开发者模式/管理员权限——回落 junction（目录专用，无需权限）
        let target_str = target.to_string_lossy().to_string();
        Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&cur)
            .arg(&target_str)
            .output()
            .map_err(|e| format!("current 链接失败: {e}"))?;
    }
    #[cfg(not(any(unix, windows)))]
    return Err("不支持的平台".into());
    #[cfg(any(unix, windows))]
    Ok(())
}

fn timestamp_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// ─── 注册进 Claude Code：claude mcp remove + add（user scope）───
/// entry = current/dist/index.js 固定入口，升级换链接即可、配置永不动。
/// argv 直传（不经 shell 拼串），无凭据落 history 的风险。
#[tauri::command]
pub async fn mcp_register_claude(claude_path: String, node_path: String) -> Result<Value, String> {
    if claude_path.is_empty() || node_path.is_empty() {
        return Err("缺少 claude/node 路径（先刷新状态）".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let entry = mcp_dir().join("current").join("dist").join("index.js");
        if !entry.exists() {
            return Err("MCP 尚未安装（先跑安装）".into());
        }
        // 幂等：同名 server 先摘（user scope）
        let _ = Command::new(&claude_path)
            .args(["mcp", "remove", "cchive", "--scope", "user"])
            .output();
        let out = Command::new(&claude_path)
            .args(["mcp", "add", "cchive", "--scope", "user", "--", &node_path])
            .arg(&entry)
            .output()
            .map_err(|e| format!("claude mcp add 执行失败: {e}"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).to_string();
            return Err(format!(
                "claude mcp add 失败: {}",
                err.chars().take(200).collect::<String>()
            ));
        }
        Ok(json!({ "entry": entry }))
    })
    .await
    .map_err(|e| e.to_string())?
}
