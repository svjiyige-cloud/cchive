//! 模型 provider 溢出选路：默认渠道（继承 ~/.claude/settings.json，通常是
//! 订阅套餐，有并发上限）占满后，按序把新会话溢出到配置里的 API provider。
//!
//! 注入方式＝cc 的 --settings 片段文件。实测（2026-10-20）：cc 启动时用
//! settings.json 的 env 块**覆盖**继承的进程环境变量，spawn 时直接
//! .env("ANTHROPIC_BASE_URL", …) 会被套餐配置盖掉；命令行 --settings 的
//! 优先级高于 user settings.json，是唯一能盖过它的通道（假 token 探针收到
//! DeepSeek 401 实锤）。片段落 ~/.claude/cchive-provider-fragments/<name>.json，
//! 0600 权限，每次选路前重写（配置变更即刻生效，幂等）。
//!
//! 计数口径（2026-10-21 对齐 p 侧 providers.ts）：套餐限制的是**同时在途
//! 请求**，只数 status=busy 的会话——停在输入框的 idle 会话不占并发，只数
//! 进程会让开着的旧标签页把 defaultMax 虚占满、新会话误溢出。外部进程的
//! busy 判定读 cc 自维护的 ~/.claude/sessions/<pid>.json；带 provider 片段
//! 的会话走 provider 端点，归入该 provider 的 overflow 计数、不占默认渠道。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Provider {
    /// 显示名（同时是片段文件名与状态 badge），空＝不可用
    pub name: String,
    /// Anthropic 兼容端点（如 https://api.deepseek.com/anthropic）
    pub base_url: String,
    /// API Key（注入 ANTHROPIC_AUTH_TOKEN）
    pub token: String,
    /// 主力模型（ANTHROPIC_MODEL）
    pub model: String,
    pub opus_model: String,
    pub sonnet_model: String,
    pub haiku_model: String,
    pub subagent_model: String,
    /// 该 provider 允许的并发会话数（API 按量计费，默认宽裕）
    pub max_concurrent: u32,
}

impl Provider {
    /// name/base_url/token 齐备才算配置完整（模型映射可空＝交给端点自动映射）
    fn usable(&self) -> bool {
        !self.name.is_empty() && !self.base_url.is_empty() && !self.token.is_empty()
    }
}

impl Default for Provider {
    fn default() -> Self {
        // 模型映射预填：DeepSeek 全档统一 deepseek-flash[1m]（1M 上下文版，
        // 用户定，2026-10-20）
        Self {
            name: String::new(),
            base_url: String::new(),
            token: String::new(),
            model: "deepseek-flash[1m]".into(),
            opus_model: "deepseek-flash[1m]".into(),
            sonnet_model: "deepseek-flash[1m]".into(),
            haiku_model: "deepseek-flash[1m]".into(),
            subagent_model: "deepseek-flash[1m]".into(),
            max_concurrent: 50,
        }
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct ProvsCfg {
    /// 默认渠道（继承 settings.json）的并发上限，满载才溢出
    pub default_max: u32,
    pub providers: Vec<Provider>,
}

impl Default for ProvsCfg {
    fn default() -> Self {
        Self { default_max: 3, providers: Vec::new() }
    }
}

fn cfg_path() -> PathBuf {
    let home = crate::paths::home_str();
    PathBuf::from(home).join(".claude").join("cchive-providers.json")
}

fn read_cfg() -> ProvsCfg {
    std::fs::File::open(cfg_path())
        .ok()
        .and_then(|f| serde_json::from_reader(f).ok())
        .unwrap_or_default()
}

fn write_cfg(c: &ProvsCfg) -> Result<(), String> {
    let s = serde_json::to_string_pretty(c).map_err(|e| e.to_string())?;
    std::fs::write(cfg_path(), s).map_err(|e| format!("写入 provider 配置失败: {e}"))
}

fn frag_dir() -> PathBuf {
    let home = crate::paths::home_str();
    PathBuf::from(home).join(".claude").join("cchive-provider-fragments")
}

// ==================== 会话级渠道偏好（/provider 切换的固化）====================

/// 偏好文件：{ sid: "default" | "<name>" }。手动切换过后，回收/重启唤醒
/// 仍走指定渠道（start_session resume 时查），不回退自动溢出选路——切换
/// 意图属于会话，跟进程生命周期无关
fn prefs_path() -> PathBuf {
    crate::paths::home_dir()
        .join(".claude")
        .join("cchive-provider-prefs.json")
}

pub fn provider_pref(sid: &str) -> Option<String> {
    let v: HashMap<String, String> = std::fs::File::open(prefs_path())
        .ok()
        .and_then(|f| serde_json::from_reader(f).ok())
        .unwrap_or_default();
    v.get(sid).cloned()
}

pub fn set_provider_pref(sid: &str, name: &str) {
    let p = prefs_path();
    let mut v: HashMap<String, String> = std::fs::File::open(&p)
        .ok()
        .and_then(|f| serde_json::from_reader(f).ok())
        .unwrap_or_default();
    v.insert(sid.into(), name.into());
    let _ = std::fs::write(&p, serde_json::to_string_pretty(&v).unwrap_or_default());
}

/// 按名取可用 provider（不存在/配置不完整 → None）
pub fn by_name(name: &str) -> Option<Provider> {
    read_cfg()
        .providers
        .into_iter()
        .find(|p| p.usable() && p.name == name)
}

/// 可用 provider 名单（/provider 无参回显用）
pub fn usable_names() -> Vec<String> {
    read_cfg()
        .providers
        .into_iter()
        .filter(|p| p.usable())
        .map(|p| p.name)
        .collect()
}

/// 一次 ps 扫描的结果（语义对齐 p 侧 parseClaudeSessions 的 {total, overflow}）：
/// total＝默认渠道正在生成的会话数；overflow＝各 provider 片段名（sanitize
/// 后的文件名 stem，与 ensure_fragment 的命名同源）名下的会话数
#[derive(Default)]
pub struct ClaudeSessions {
    pub total: usize,
    pub overflow: HashMap<String, usize>,
}

/// cc 自维护的活会话注册表目录：交互式 cc 每个进程一份 <pid>.json
/// （含 status/sessionId/cwd）。headless `-p` 不写这里（实测 2026-10-21），
/// 所以 CCHive 自己拉起的会话不能用这条链路计数
fn session_dir() -> PathBuf {
    crate::paths::home_dir()
        .join(".claude")
        .join("sessions")
}

/// ps 一行 → (pid, 命令行)。先 trim 再切：pid= 输出可能带列对齐空白，
/// 直接按首 token 长度切片会把 pid 尾字符混进命令行
fn parse_ps_line(line: &str) -> Option<(u32, &str)> {
    let line = line.trim_start();
    let pid_str = line.split_whitespace().next()?;
    let pid: u32 = pid_str.parse().ok()?;
    let cmd = line[pid_str.len()..].trim_start();
    (!cmd.is_empty()).then_some((pid, cmd))
}

/// 命令首段（可执行文件）basename 是否为 claude。sh -c 包裹、bun run
/// claude、grep claude 等首段不是 claude 的不算——那些进程不是 cc 本体，
/// 它们真正拉起的子 claude 会单独出现在 ps 里
fn is_claude_command(cmd: &str) -> bool {
    cmd.split_whitespace()
        .next()
        .and_then(|b| b.rsplit('/').next())
        == Some("claude")
}

/// 按 shell 引号规则切分命令行。ps 的 command 列是 argv 空格拼接，含空格
/// 的参数只在「shell -c 字符串里带引号」的场景可见引号字符（exec 裸传的
/// 空格参数无法与分隔区分，但片段名经 sanitize 不含空格，无此形态）
fn tokenize_command(cmd: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    for ch in cmd.chars() {
        match quote {
            Some(q) if ch == q => quote = None,
            Some(_) => cur.push(ch),
            None if ch == '"' || ch == '\'' => quote = Some(ch),
            None if ch.is_whitespace() => {
                if !cur.is_empty() {
                    tokens.push(std::mem::take(&mut cur));
                }
            }
            None => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    tokens
}

/// 从命令行提取 --settings 片段路径（`--settings <path>` 与 `--settings=<path>`
/// 两种形式；引号包裹的含空格路径按引号规则分词后仍可取到）
fn settings_fragment_path(cmd: &str) -> Option<String> {
    let tokens = tokenize_command(cmd);
    let mut it = tokens.iter();
    while let Some(t) = it.next() {
        if t == "--settings" {
            return it.next().filter(|s| !s.is_empty()).cloned();
        }
        if let Some(v) = t.strip_prefix("--settings=") {
            return (!v.is_empty()).then(|| v.to_string());
        }
    }
    None
}

/// 片段路径 → 片段名（仅认片段目录下的 .json；其他 --settings 文件——如
/// 用户手动指定的任意配置——不算 provider，该会话仍占默认渠道）
fn fragment_stem(path: &str, frag_dir: &Path) -> Option<String> {
    let p = std::path::Path::new(path);
    if p.parent()? != frag_dir {
        return None;
    }
    p.file_name()?.to_str()?.strip_suffix(".json").map(str::to_string)
}

/// 读某 pid 的会话状态（cc 自己维护，值域 busy/idle/shell/waiting/starting）。
/// busy＝正在生成或执行工具，会真的发出模型请求；idle 停在输入框、shell
/// 在跑用户 shell、waiting 等确认，都不占套餐并发。文件缺失/损坏/记录的
/// pid 对不上（进程已退、pid 复用）→ None 不计。dir 注入供测试
fn read_session_status_at(dir: &std::path::Path, pid: u32) -> Option<String> {
    #[derive(Deserialize)]
    struct Rec {
        pid: Option<u64>,
        status: Option<String>,
    }
    let rec: Rec = serde_json::from_str(
        &std::fs::read_to_string(dir.join(format!("{pid}.json"))).ok()?,
    )
    .ok()?;
    if rec.pid != Some(pid as u64) {
        return None;
    }
    rec.status
}

/// 解析 ps 输出：只统计 status=busy 的 claude 会话，带片段的按片段名归入
/// overflow 且不计默认渠道 total（走 provider 的请求不占套餐并发）。
/// own_pids＝CCHive procs 表自己管的进程，排除——headless 无 sessions 状态
/// 文件会被 status 筛漏掉，且调用方另有 procs 表计数，不排除会双计/漏计
/// 两头出错。status_of 注入供测试
fn parse_claude_sessions(
    ps_output: &str,
    frag_dir: &std::path::Path,
    status_of: &dyn Fn(u32) -> Option<String>,
    own_pids: &[u32],
) -> ClaudeSessions {
    let mut s = ClaudeSessions::default();
    for line in ps_output.lines() {
        let Some((pid, cmd)) = parse_ps_line(line) else { continue };
        if !is_claude_command(cmd) || own_pids.contains(&pid) {
            continue;
        }
        if status_of(pid).as_deref() != Some("busy") {
            continue;
        }
        match settings_fragment_path(cmd).and_then(|p| fragment_stem(&p, frag_dir)) {
            Some(stem) => *s.overflow.entry(stem).or_insert(0) += 1,
            None => s.total += 1,
        }
    }
    s
}

/// 全账号口径扫描外部 claude 会话（终端／p cli 拉起的交互式 cc；套餐并发
/// 不分谁拉起，CCHive 只数得到自己的 procs，外部靠 ps）。ps 不可用 → 空
/// （宁可低估也不误报，走默认渠道）。own_pids 语义同 parse_claude_sessions
pub fn scan_claude_sessions(own_pids: &[u32]) -> ClaudeSessions {
    let Ok(out) = std::process::Command::new("ps")
        .args(["-eo", "pid=,command="])
        .output()
    else {
        return ClaudeSessions::default();
    };
    let txt = String::from_utf8_lossy(&out.stdout);
    let dir = session_dir();
    let frag = frag_dir();
    parse_claude_sessions(&txt, &frag, &|pid| read_session_status_at(&dir, pid), own_pids)
}

/// 选路：默认渠道还有余量 → None（照旧继承）；否则按序找第一个
/// 未满且配置完整的 provider。overflow_busy 的 key 统一是 sanitize 后的
/// 片段 stem（ps 侧天生是文件名，procs 侧 h.provider 存原始名——内部
/// 先 sanitize 再查，中文名/带空格名的 provider 两侧对得上）
pub fn pick(default_busy: usize, overflow_busy: &HashMap<String, usize>) -> Option<Provider> {
    pick_in(&read_cfg(), default_busy, overflow_busy)
}

fn pick_in(cfg: &ProvsCfg, default_busy: usize, overflow_busy: &HashMap<String, usize>) -> Option<Provider> {
    if (default_busy as u32) < cfg.default_max {
        return None;
    }
    cfg.providers.clone().into_iter().find(|p| {
        p.usable()
            && overflow_busy.get(&sanitize_name(&p.name)).copied().unwrap_or(0) < p.max_concurrent as usize
    })
}

/// 生成（重写）provider 的 --settings 片段，返回路径。每次选路都重写：
/// 文件极小，换来「改完配置立即生效」不用记失效逻辑。
pub fn ensure_fragment(p: &Provider) -> Result<PathBuf, String> {
    let dir = frag_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建片段目录失败: {e}"))?;
    let mut env = serde_json::Map::new();
    env.insert("ANTHROPIC_BASE_URL".into(), json!(p.base_url));
    env.insert("ANTHROPIC_AUTH_TOKEN".into(), json!(p.token));
    // 第三方 Anthropic 兼容端点（DeepSeek/BigModel 等）不认识 CC 新协议序列化出的
    // tool_definition 块，会 422 unknown variant 当场杀会话；关闭工具搜索让工具全内联。
    // 双保险：~/.claude/settings.json 也置 false，这里钉死防被其它工具改回。
    env.insert("ENABLE_TOOL_SEARCH".into(), json!("false"));
    for (k, v) in [
        ("ANTHROPIC_MODEL", &p.model),
        ("ANTHROPIC_DEFAULT_OPUS_MODEL", &p.opus_model),
        ("ANTHROPIC_DEFAULT_SONNET_MODEL", &p.sonnet_model),
        ("ANTHROPIC_DEFAULT_HAIKU_MODEL", &p.haiku_model),
        ("CLAUDE_CODE_SUBAGENT_MODEL", &p.subagent_model),
    ] {
        if !v.is_empty() {
            env.insert(k.into(), json!(v));
        }
    }
    let path = dir.join(format!("{}.json", sanitize_name(&p.name)));
    let body = serde_json::to_string(&json!({ "env": env })).map_err(|e| e.to_string())?;
    std::fs::write(&path, &body).map_err(|e| format!("写入 provider 片段失败: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(path)
}

/// 片段文件名净化：只留安全字符，防路径穿越。也是 overflow 计数 map 的
/// 统一 key（见 pick）：ps 侧片段 stem、procs 侧 h.provider 原始名都收敛
/// 到这个值再查表
pub(crate) fn sanitize_name(s: &str) -> String {
    let cleaned: String = s
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    if cleaned.is_empty() { "provider".into() } else { cleaned }
}

/// 读配置（设置界面）。本机 UI 编辑用，完整返回；远程态不注册此 op
#[cfg(desktop)]
#[tauri::command]
pub fn providers_get() -> Value {
    let c = read_cfg();
    json!({ "defaultMax": c.default_max, "providers": c.providers })
}

/// 全量保存（设置界面）。顺手清掉改名后遗留的旧片段文件
#[cfg(desktop)]
#[tauri::command]
pub fn providers_set(default_max: Option<u32>, providers: Option<Vec<Provider>>) -> Result<Value, String> {
    let mut c = read_cfg();
    if let Some(m) = default_max {
        c.default_max = m.max(1);
    }
    if let Some(p) = providers {
        c.providers = p;
    }
    write_cfg(&c)?;
    // 可用条目重写片段（改名/删除的旧片段顺带清理）
    let keep: Vec<String> = c.providers.iter().filter(|p| p.usable()).map(|p| sanitize_name(&p.name)).collect();
    if let Ok(ents) = std::fs::read_dir(frag_dir()) {
        for e in ents.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.ends_with(".json") && !keep.iter().any(|k| name == format!("{k}.json")) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    Ok(json!({ "defaultMax": c.default_max, "providers": c.providers }))
}

#[cfg(test)]
#[path = "providers_tests.rs"]
mod providers_tests;
