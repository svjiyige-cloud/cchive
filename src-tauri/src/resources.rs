//! 项目资源查看：CLAUDE.md／记忆／MCP／Skills 的只读清单 + 受限文本读取。
//! 资源分项目级（cwd 下）与全局（~/.claude 下）两个 scope；
//! 读取有路径围栏：canonicalize 后必须在 ~/.claude 或 cwd 子树内。

use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

/// cwd → cc 的项目目录名（`/` 与 `.` 一对一换 `-`，
/// 如 /Users/x/.p/projects/cchive → -Users-x--p-projects-cchive）
fn munge(cwd: &str) -> String {
    cwd.replace(['/', '.'], "-")
}

fn home() -> PathBuf {
    PathBuf::from(crate::paths::home_str())
}

/// SKILL.md frontmatter 的 description（name 行之后的一行描述，截 160 字）
fn skill_desc(p: &Path) -> Option<String> {
    let s = fs::read_to_string(p).ok()?;
    let mut in_fm = false;
    for line in s.lines().take(30) {
        let t = line.trim();
        if t == "---" {
            if in_fm {
                break;
            }
            in_fm = true;
            continue;
        }
        if in_fm {
            if let Some(rest) = t.strip_prefix("description:") {
                let d = rest.trim().trim_matches('"').trim_matches('\'').to_string();
                if !d.is_empty() {
                    let mut d = d;
                    if d.chars().count() > 160 {
                        d = d.chars().take(160).collect::<String>() + "…";
                    }
                    return Some(d);
                }
            }
        }
    }
    None
}

fn push_md(list: &mut Vec<Value>, path: &Path, scope: &str) {
    if path.is_file() {
        list.push(json!({ "path": path.to_string_lossy(), "scope": scope }));
    }
}

fn push_skills(list: &mut Vec<Value>, root: &Path, scope: &str) {
    let Ok(rd) = fs::read_dir(root) else {
        return;
    };
    for e in rd.flatten() {
        let sk = e.path().join("SKILL.md");
        if sk.is_file() {
            list.push(json!({
                "path": sk.to_string_lossy(),
                "name": e.file_name().to_string_lossy(),
                "desc": skill_desc(&sk),
                "scope": scope,
            }));
        }
    }
}

/// 项目资源清单（四类，全只读）：CLAUDE.md／记忆／MCP／Skills。
/// sync core（`_inner` 惯例）：tauri command 与 http dispatch（远程客户端）
/// 共用——dispatch 本就在工作线程，直接同步算
pub fn project_resources_inner(cwd: &str) -> Result<Value, String> {
    let cwd = cwd.to_string();
    let dir = PathBuf::from(&cwd);
    let claude_home = home().join(".claude");

    // CLAUDE.md：项目根入口 + .claude/ 下全部 *.md（大文档拆分模式，
    // 根 CLAUDE.md 常只是索引，正文拆在 .claude/*.md——unified-service 式）
    // + 全局 ~/.claude/CLAUDE.md。skills/ 子目录不在此列（Skills 类专属）
    let mut claude_md = Vec::new();
    push_md(&mut claude_md, &dir.join("CLAUDE.md"), "project");
    if let Ok(rd) = fs::read_dir(dir.join(".claude")) {
        let mut parts: Vec<(String, PathBuf)> = rd
            .flatten()
            .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
            .filter(|(_, p)| p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("md"))
            .collect();
        // .claude/CLAUDE.md 是指令主文件，排拆分文档前；其余按文件名
        parts.sort_by(|a, b| (a.0 != "CLAUDE.md", &a.0).cmp(&(b.0 != "CLAUDE.md", &b.0)));
        for (n, p) in parts {
            claude_md.push(json!({ "path": p.to_string_lossy(), "name": n, "scope": "project" }));
        }
    }
    push_md(&mut claude_md, &claude_home.join("CLAUDE.md"), "global");
    // 全局拆分：~/.claude/rules/*.md（用户级全局指令的拆分位置）
    if let Ok(rd) = fs::read_dir(claude_home.join("rules")) {
        let mut parts: Vec<(String, PathBuf)> = rd
            .flatten()
            .map(|e| (e.file_name().to_string_lossy().into_owned(), e.path()))
            .filter(|(_, p)| p.is_file() && p.extension().and_then(|e| e.to_str()) == Some("md"))
            .collect();
        parts.sort_by(|a, b| a.0.cmp(&b.0));
        for (n, p) in parts {
            claude_md.push(json!({ "path": p.to_string_lossy(), "name": n, "scope": "global" }));
        }
    }

    // 记忆：~/.claude/projects/<munged>/memory/*.md（MEMORY.md 索引排最前）
    let mut memory = Vec::new();
    let mem_dir = claude_home
        .join("projects")
        .join(munge(&cwd))
        .join("memory");
    if let Ok(rd) = fs::read_dir(&mem_dir) {
        let mut files: Vec<PathBuf> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("md"))
            .collect();
        files.sort_by_key(|p| {
            let n = p
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            (n != "MEMORY.md", n) // false（MEMORY.md）排在 true 前
        });
        for p in files {
            memory.push(json!({
                "path": p.to_string_lossy(),
                "name": p.file_name().and_then(|s| s.to_str()).unwrap_or(""),
                "scope": "memory",
            }));
        }
    }

    // MCP：项目 .mcp.json + 全局 ~/.claude.json（后者体量大，提取 mcpServers 内联）
    let mut mcp = Vec::new();
    let proj_mcp = dir.join(".mcp.json");
    if proj_mcp.is_file() {
        mcp.push(json!({ "path": proj_mcp.to_string_lossy(), "scope": "project" }));
    }
    let global_json = home().join(".claude.json");
    if let Ok(s) = fs::read_to_string(&global_json) {
        if let Ok(v) = serde_json::from_str::<Value>(&s) {
            if v.get("mcpServers")
                .map(|m| !m.as_object().unwrap_or(&Default::default()).is_empty())
                .unwrap_or(false)
            {
                mcp.push(json!({
                    "path": "~/.claude.json",
                    "scope": "global",
                    "content": serde_json::to_string_pretty(v.get("mcpServers").unwrap())
                        .unwrap_or_default(),
                }));
            }
        }
    }

    // Skills：项目 .claude/skills + 全局 ~/.claude/skills
    let mut skills = Vec::new();
    push_skills(&mut skills, &dir.join(".claude").join("skills"), "project");
    push_skills(&mut skills, &claude_home.join("skills"), "global");

    Ok(json!({
        "claudeMd": claude_md,
        "memory": memory,
        "mcp": mcp,
        "skills": skills,
    }))
}

#[tauri::command]
pub async fn project_resources(cwd: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || project_resources_inner(&cwd))
        .await
        .map_err(|e| e.to_string())?
}

/// 受限文本读取：路径必须在 ~/.claude 或 cwd 子树内（防任意文件读取），
/// 超过 512KB 截断
#[tauri::command]
pub async fn read_text_file(path: String, cwd: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let p = PathBuf::from(&path);
        let canon = p.canonicalize().map_err(|e| format!("读取失败: {e}"))?;
        let roots = [home().join(".claude"), PathBuf::from(&cwd)];
        let mut ok = false;
        for r in roots {
            if let Ok(rc) = r.canonicalize() {
                if canon.starts_with(&rc) {
                    ok = true;
                    break;
                }
            }
        }
        if !ok {
            return Err("路径不在允许范围内（仅 ~/.claude 与项目目录）".into());
        }
        let mut s = fs::read_to_string(&canon).map_err(|e| format!("读取失败: {e}"))?;
        if s.len() > 512 * 1024 {
            let t: String = s.chars().take(512 * 1024).collect();
            s = format!("{t}\n… (已截断)");
        }
        Ok(s)
    })
    .await
    .map_err(|e| e.to_string())?
}
