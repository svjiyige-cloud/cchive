//! 项目代码同步（多设备协同 v5）：把 Mac 上的项目工作区推到远端 agent 的
//! `~/projects/<name>`，让「@ 云端 Agent 派活」不缺代码上下文。
//!
//! 两条形态（agent 端 `project_sync` op 同名实现，cchive-agent.mjs v5）：
//! - tar 全量：Mac 打包（含 .git，排除产物目录）→ base64 → 远端解包。
//!   指纹门控（双端逐字节同口径的内容指纹）让一致时零传输；clean 语义
//!   （先清目录再解包）保证本地已删文件不残留。
//! - git 形态：远端自己 clone / fetch+reset（GitHub 项目不依赖 Mac 中转）。
//!
//! 自动同步（dispatch 到远端前）只在两种情形推：远端没有目录；或远端自
//! 上次同步未被改动（同步记录指纹吻合）且本地已变。远端被 agent 改过 →
//! 不覆盖（保远端工作副本），手动 project_sync 才覆盖。
//!
//! 指纹口径与 scripts/cchive-agent.mjs 的 SYNC_SKIP_DIRS/projectWalk 逐字节
//! 同源：walk 排除产物目录/.git/符号链接/超限文件 → 每文件
//! `rel|size|sha256(content)` 行按 rel 排序 → 整体 sha256。

use crate::delegate::{b64_encode, dyn_timeout, find_device};
use crate::devices::{device_call, map_cwd, Device};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// 排除目录名（agent 端 SYNC_SKIP_DIRS 同口径；.git 不进指纹但进 tar 载荷）
const SYNC_SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "build",
    "dist",
    ".gradle",
    ".next",
    ".turbo",
    ".cache",
    ".venv",
    "__pycache__",
    ".idea",
    ".git",
];
const SYNC_SKIP_FILES: &[&str] = &[".DS_Store"];
/// 单文件上限：超限文件两端同口径跳过（指纹仍可比对；tar 载荷同样不含）
const SYNC_MAX_FILE: u64 = 64 * 1024 * 1024;
/// tar 原始载荷上限（超出拒绝同步——项目级异常，人工介入）
const SYNC_MAX_TAR: u64 = 400 * 1024 * 1024;

pub struct ProjectStat {
    pub fingerprint: String,
    pub head: Option<String>,
    pub files: usize,
    pub total_bytes: u64,
    #[allow(dead_code)]
    pub skipped_large: usize,
}

fn sha_hex(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    format!("{:x}", h.finalize())
}

/// 递归收集文件清单（skip_dirs 匹配目录名；符号链接跳过；超限文件跳过）。
/// 返回 (总字节数, 跳过数)；清单写 out（rel → (size, sha256)）。
fn walk_files(
    dir: &Path,
    rel: &str,
    skip_dirs: &[&str],
    out: &mut BTreeMap<String, (u64, String)>,
) -> (u64, usize) {
    let mut total = 0u64;
    let mut skipped = 0usize;
    let Ok(ents) = std::fs::read_dir(dir) else { return (0, 0) };
    for e in ents.flatten() {
        let Ok(name) = e.file_name().into_string() else { continue };
        if skip_dirs.contains(&name.as_str()) || SYNC_SKIP_FILES.contains(&name.as_str()) {
            continue;
        }
        let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        let p = e.path();
        let Ok(md) = std::fs::symlink_metadata(&p) else { continue };
        if md.is_dir() {
            let (t, s) = walk_files(&p, &r, skip_dirs, out);
            total += t;
            skipped += s;
        } else if md.is_file() {
            if md.len() > SYNC_MAX_FILE {
                skipped += 1;
                continue;
            }
            let Ok(bytes) = std::fs::read(&p) else { continue };
            total += bytes.len() as u64;
            out.insert(r, (bytes.len() as u64, sha_hex(&bytes)));
        }
    }
    (total, skipped)
}

/// 本地项目指纹（SYNC_SKIP_DIRS 含 .git → 指纹不含 .git；head 单独取）
fn local_stat(cwd: &str) -> Result<ProjectStat, String> {
    let dir = Path::new(cwd);
    if !dir.is_dir() {
        return Err(format!("本机没有目录 {cwd}"));
    }
    let (map, total, skipped) = manifest_of(dir)?;
    let st = stat_from(map, total, skipped, dir);
    Ok(st)
}

/// 一次遍历取清单（walk_files 的便捷包装，与 stat_and_pack 同源）
fn manifest_of(dir: &Path) -> Result<(BTreeMap<String, (u64, String)>, u64, usize), String> {
    let mut map = BTreeMap::new();
    let (total, skipped) = walk_files(dir, "", SYNC_SKIP_DIRS, &mut map);
    Ok((map, total, skipped))
}

/// 清单 → 指纹（行 `rel|size|sha` **整行**排序拼接的 sha256；与 agent 端
/// rows.sort() 逐字节同口径）。⚠️ 不能按路径键排序：`gradlew` 与
/// `gradlew.bat` 的前缀序（键序）和整行序（`|`=0x7C > `.`）不同——实测
/// 双端指纹因此恒不一致。
fn stat_from(
    map: BTreeMap<String, (u64, String)>,
    total: u64,
    skipped: usize,
    dir: &Path,
) -> ProjectStat {
    let mut rows: Vec<String> = map.iter().map(|(r, (s, h))| format!("{r}|{s}|{h}")).collect();
    rows.sort();
    ProjectStat {
        fingerprint: sha_hex(rows.join("\n").as_bytes()),
        head: git_at(dir, "rev-parse HEAD"),
        files: map.len(),
        total_bytes: total,
        skipped_large: skipped,
    }
}

/// git origin 地址（GitHub 形态同步用；非 git／无 origin 返 None）
fn git_remote_at(dir: &Path) -> Option<String> {
    if !dir.join(".git").exists() {
        return None;
    }
    std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["remote", "get-url", "origin"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// 本地当前分支名（git 形态的 ref；detached HEAD 返 None → 远端 FETCH_HEAD）
fn git_branch_at(dir: &Path) -> Option<String> {
    git_at(dir, "rev-parse --abbrev-ref HEAD").filter(|b| b != "HEAD")
}

/// git 子命令（stdout 首行；失败/非 git 目录返 None）
fn git_at(dir: &Path, args: &str) -> Option<String> {
    if !dir.join(".git").exists() {
        return None;
    }
    std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args.split_whitespace())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// 打 tar.gz（工作区＋.git；排除口径与指纹一致，.git 整目录另收）。
/// 系统 tar（macOS/Linux/Win10+ 自带；mcp_install.rs 同款先例），清单文件
/// 喂 -T——避开 --exclude 在 bsdtar/GNU tar 间的模式差异（实测踩过：模式
/// 不带路径前缀时子目录产物全漏进来）。
/// work 清单由调用方传入（stat_and_pack 一次遍历的产物）——指纹与载荷
/// 必须同源，独立两次 walk 会因编译期 regen 文件（gen/schemas）而脱节。
fn pack_tar(cwd: &str, work: &BTreeMap<String, (u64, String)>) -> Result<Vec<u8>, String> {
    let dir = Path::new(cwd);
    let mut files: Vec<String> = work.keys().cloned().collect();
    if dir.join(".git").is_dir() {
        let mut gitfiles = BTreeMap::new();
        walk_files(&dir.join(".git"), ".git", &[], &mut gitfiles);
        files.extend(gitfiles.into_keys());
    }
    if files.is_empty() {
        return Err("打包清单为空（目录为空或全部被排除）".into());
    }

    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let tmp = std::env::temp_dir().join(format!("cchive-pack-{}-{ts}.list", std::process::id()));
    {
        let mut f = std::fs::File::create(&tmp).map_err(|e| format!("写清单失败: {e}"))?;
        for rel in &files {
            writeln!(f, "{rel}").map_err(|e| format!("写清单失败: {e}"))?;
        }
    }
    let out = std::process::Command::new("tar")
        .arg("-czf")
        .arg("-")
        .arg("-C")
        .arg(cwd)
        .arg("-T")
        .arg(&tmp)
        // macOS bsdtar 默认把扩展属性打包成 ._<name> AppleDouble 成员，远端
        // GNU tar 会解成真实文件（实测多出 392 个 ._ 垃圾）——关掉
        .env("COPYFILE_DISABLE", "1")
        .stderr(std::process::Stdio::piped())
        .output()
        .map_err(|e| format!("tar 执行失败: {e}"));
    let _ = std::fs::remove_file(&tmp);
    let out = out?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("tar 打包失败: {}", err.chars().take(300).collect::<String>()));
    }
    if out.stdout.len() as u64 > SYNC_MAX_TAR {
        return Err(format!(
            "tar 载荷 {}MB 超上限 {}MB（清理大文件或产物目录后重试）",
            out.stdout.len() / 1048576,
            SYNC_MAX_TAR / 1048576
        ));
    }
    Ok(out.stdout)
}

// ---------------- 同步记录（自动同步的「远端未被改动」判据）----------------

fn safe_seg(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_alphanumeric() || c == '-' { c } else { '_' })
        .collect()
}

fn record_path(device_id: &str, cwd: &str) -> PathBuf {
    crate::paths::home_dir()
        .join(".claude")
        .join("cchive-sync")
        .join(safe_seg(device_id))
        .join(format!("{}.json", crate::store::munge_cwd(cwd)))
}

struct SyncRecord {
    fingerprint: String,
    head: Option<String>,
    /// 上次同步时的本地快指纹（mtime/size 口径；状态面秒级预判用）。
    /// 旧记录无此字段 → None（状态面显示未建立基准）。
    quick: Option<String>,
    /// 上次同步时刻（ms；状态面「N 小时前同步」展示用）
    at: u64,
}

fn read_record(device_id: &str, cwd: &str) -> Option<SyncRecord> {
    let v: Value =
        serde_json::from_str(&std::fs::read_to_string(record_path(device_id, cwd)).ok()?).ok()?;
    Some(SyncRecord {
        fingerprint: v.get("fingerprint")?.as_str()?.to_string(),
        head: v.get("head").and_then(|h| h.as_str()).map(String::from),
        quick: v.get("quick").and_then(|q| q.as_str()).map(String::from),
        at: v.get("at").and_then(|t| t.as_u64()).unwrap_or(0),
    })
}

fn write_record(device_id: &str, cwd: &str, st: &ProjectStat, quick: Option<&str>) {
    let p = record_path(device_id, cwd);
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let _ = std::fs::write(
        &p,
        serde_json::to_string(&json!({
            "fingerprint": st.fingerprint, "head": st.head, "at": at,
            "quick": quick, "files": st.files, "total_bytes": st.total_bytes,
        }))
        .unwrap_or_default(),
    );
}

// ---------------- 远端 stat 与推送决策 ----------------

struct RemoteStat {
    exists: bool,
    fingerprint: String,
    head: Option<String>,
}

/// 远端项目现状（老 agent 无此 op → Ok(None)，调用方降级跳过自动同步）
fn remote_stat(d: &Device, rcwd: &str) -> Result<Option<RemoteStat>, String> {
    match device_call(d, "project_stat", json!({ "cwd": rcwd }), Duration::from_secs(60)) {
        Ok(v) => Ok(Some(RemoteStat {
            exists: v.get("exists").and_then(|b| b.as_bool()).unwrap_or(false),
            fingerprint: v
                .get("fingerprint")
                .and_then(|f| f.as_str())
                .unwrap_or_default()
                .to_string(),
            head: v.get("head").and_then(|h| h.as_str()).map(String::from),
        })),
        // op 不存在＝老 agent（错误串来自 agent 的「op 不存在」/路由器兜底）
        Err(e) if e.contains("不存在") => Ok(None),
        Err(e) => Err(e),
    }
}

/// 推送决策：目录缺失（或空目录——占位目录不是 agent 工作副本）/ 远端自
/// 上次同步未动且本地已变 → Push；远端被改过（≠记录且≠本地）→ NotPushed
///（保远端工作副本）；一致 → InSync。
enum Decision {
    Push { reason: &'static str },
    InSync,
    NotPushed { reason: String },
}

/// 空清单的 sha256（远端空目录的指纹形态）
const EMPTY_FP: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

fn decide(local: &ProjectStat, remote: &RemoteStat, record: Option<&SyncRecord>) -> Decision {
    if !remote.exists || remote.fingerprint == EMPTY_FP {
        return Decision::Push {
            reason: if remote.exists { "远端目录为空（占位目录）" } else { "远端无此项目" },
        };
    }
    if remote.fingerprint == local.fingerprint && remote.head == local.head {
        return Decision::InSync;
    }
    // 远端是否被改动过：与上次同步记录不一致（记录缺失视为未知 → 保守不推）
    match record {
        Some(r) if r.fingerprint == remote.fingerprint && r.head == remote.head => {
            Decision::Push { reason: "本地更新（远端自上次同步未动）" }
        }
        _ => Decision::NotPushed {
            reason: "远端副本与上次同步记录不一致（可能被远端 agent 改动），不自动覆盖——手动 project_sync 可强制".into(),
        },
    }
}

/// 一次遍历同时产出指纹与 tar 载荷（同源——独立两次 walk 会因编译期
/// regen 文件脱节，实测门控因此恒 conflict）
fn stat_and_pack(cwd: &str) -> Result<(ProjectStat, Vec<u8>), String> {
    let dir = Path::new(cwd);
    if !dir.is_dir() {
        return Err(format!("本机没有目录 {cwd}"));
    }
    let (map, total, skipped) = manifest_of(dir)?;
    let tar = pack_tar(cwd, &map)?;
    let st = stat_from(map, total, skipped, dir);
    Ok((st, tar))
}

/// 打包并推送一次（clean 语义：全量快照）。成功后落同步记录（记录与载荷
/// 同一次遍历的指纹）。
fn push_once(d: &Device, cwd: &str, rcwd: &str) -> Result<Value, String> {
    let (local, tar) = stat_and_pack(cwd)?;
    let r = device_call(
        d,
        "project_sync",
        json!({ "cwd": rcwd, "tar_b64": b64_encode(&tar), "clean": true }),
        dyn_timeout(tar.len() as u64 * 2),
    )?;
    write_record(&d.id, cwd, &local, quick_stat(Path::new(cwd)).map(|q| q.0).as_deref());
    Ok(json!({
        "action": "pushed", "remote": r,
        "tar_bytes": tar.len(), "files": local.files,
        "head": local.head, "fingerprint": local.fingerprint,
    }))
}

/// git 形态推送：远端自己 clone / fetch-reset 到 origin/<本地分支>（不依赖
/// Mac 传载荷，GitHub 直连；本地未 push 的改动不在内——需先 push）。成功后
/// 以**远端实际指纹**写记录（远端是 GitHub 状态而非本地工作区快照，后续
/// tar 门控按此基准判「远端被改」）。
fn push_git(d: &Device, cwd: &str, rcwd: &str) -> Result<Value, String> {
    let dir = Path::new(cwd);
    let repo =
        git_remote_at(dir).ok_or_else(|| format!("{cwd} 没有 git origin（GitHub 同步需要）"))?;
    let branch = git_branch_at(dir);
    let mut args = json!({ "cwd": rcwd, "repo": repo });
    if let Some(b) = &branch {
        args["ref"] = json!(b);
    }
    let r = device_call(d, "project_sync", args, Duration::from_secs(180))?;
    let st = ProjectStat {
        fingerprint: r.get("fingerprint").and_then(|f| f.as_str()).unwrap_or_default().to_string(),
        head: r.get("head").and_then(|h| h.as_str()).map(String::from),
        files: 0,
        total_bytes: 0,
        skipped_large: 0,
    };
    if !st.fingerprint.is_empty() {
        write_record(&d.id, cwd, &st, quick_stat(dir).map(|q| q.0).as_deref());
    }
    Ok(json!({
        "action": "git_synced", "remote": r, "repo": repo,
        "ref": branch.unwrap_or_else(|| "FETCH_HEAD".into()),
    }))
}

/// 手动同步入口（op：project_sync / 回环 project_sync_out；force 跳过门控直接推）。
/// mode＝"git" 走 GitHub 形态（远端 clone/fetch-reset），缺省 tar 全量快照；
/// 两种形态共用指纹门控（远端被 agent 改过不覆盖，force 才强推）。
pub fn project_sync_inner(
    device: &str,
    cwd: &str,
    force: bool,
    mode: &str,
) -> Result<Value, String> {
    let d = find_device(device)?;
    if !Path::new(cwd).is_dir() {
        return Err(format!("本机没有目录 {cwd}"));
    }
    let rcwd = map_cwd(&d, cwd);
    let local = local_stat(cwd)?;
    if !force {
        if let Some(remote) = remote_stat(&d, &rcwd)? {
            match decide(&local, &remote, read_record(&d.id, cwd).as_ref()) {
                Decision::InSync => {
                    write_record(&d.id, cwd, &local, quick_stat(Path::new(cwd)).map(|q| q.0).as_deref());
                    return Ok(json!({ "action": "skipped", "reason": "指纹一致", "files": local.files }));
                }
                Decision::NotPushed { reason } => {
                    return Ok(json!({ "action": "conflict", "reason": reason }))
                }
                Decision::Push { .. } => {}
            }
        }
    }
    if mode == "git" {
        push_git(&d, cwd, &rcwd)
    } else {
        push_once(&d, cwd, &rcwd)
    }
}

/// 快指纹（状态面专用）：walk 排除口径同内容指纹但**只 stat 不读内容**
/// （`rel|size|mtime_ms` 整行排序 sha256）——1.9GB 项目集实测 0.5s 级
/// （内容指纹同集 100s+）。仅 Mac 本地与同步记录比对（判断「本地自上次
/// 同步后动没动」），不与远端比对（跨端 mtime 不可比）；推送门控仍走
/// 内容指纹的 decide（状态面是秒级预判，门控是真相）。
fn quick_stat(dir: &Path) -> Option<(String, usize, u64)> {
    fn walk(
        dir: &Path,
        rel: &str,
        out: &mut Vec<String>,
        total: &mut u64,
    ) {
        let Ok(ents) = std::fs::read_dir(dir) else { return };
        for e in ents.flatten() {
            let Ok(name) = e.file_name().into_string() else { continue };
            if SYNC_SKIP_DIRS.contains(&name.as_str()) || SYNC_SKIP_FILES.contains(&name.as_str())
            {
                continue;
            }
            let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let Ok(md) = e.metadata() else { continue };
            if md.is_dir() {
                walk(&e.path(), &r, out, total);
            } else if md.is_file() && md.len() <= SYNC_MAX_FILE {
                let mtime = md
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                out.push(format!("{r}|{}|{mtime}", md.len()));
                *total += md.len();
            }
        }
    }
    let mut rows = Vec::new();
    let mut total = 0u64;
    walk(dir, "", &mut rows, &mut total);
    rows.sort();
    Some((sha_hex(rows.join("\n").as_bytes()), rows.len(), total))
}

/// 单项目状态判定（sync_status 的并行单元；永不 Err——状态自带失败原因）。
/// 判定用「远端内容指纹 vs 记录」＋「本地快指纹 vs 记录」：远端判定是准的
/// （同口径内容指纹），本地侧是 mtime 预判（快）；推送门控另走 decide。
fn one_status(d: &Device, cwd: &str) -> Value {
    let dir = Path::new(cwd);
    let mut v = json!({
        "cwd": cwd,
        "git_remote": git_remote_at(dir),
        "branch": git_branch_at(dir),
    });
    let state = |v: &mut Value, s: &str, reason: &str| {
        v["state"] = json!(s);
        v["reason"] = json!(reason);
    };
    if !dir.is_dir() {
        state(&mut v, "local_missing", "本机目录不存在");
        return v;
    }
    let (quick, files, total_bytes) = match quick_stat(dir) {
        Some(q) => q,
        None => {
            state(&mut v, "error", "快指纹计算失败");
            return v;
        }
    };
    v["files"] = json!(files);
    v["total_bytes"] = json!(total_bytes);
    v["head"] = json!(git_at(dir, "rev-parse HEAD"));
    let rcwd = map_cwd(d, cwd);
    let remote = match remote_stat(d, &rcwd) {
        Ok(Some(r)) => r,
        Ok(None) => {
            state(&mut v, "no_support", "远端 agent 不支持项目同步（需 cchive-agent v5）");
            return v;
        }
        Err(e) => {
            state(&mut v, "error", &format!("远端 stat 失败: {e}"));
            return v;
        }
    };
    let rec = read_record(&d.id, cwd);
    if let Some(r) = &rec {
        v["synced_at"] = json!(r.at);
    }
    if !remote.exists || remote.fingerprint == EMPTY_FP {
        state(&mut v, "push_needed", if remote.exists { "远端目录为空（占位）" } else { "远端无此项目" });
    } else if rec.as_ref().is_none_or(|r| r.fingerprint != remote.fingerprint || r.head != remote.head) {
        if rec.is_none() {
            state(&mut v, "never_synced", "从未同步（远端已有目录，推送将覆盖远端副本）");
        } else {
            state(&mut v, "conflict", "远端副本与上次同步记录不一致（可能被远端 agent 改动）");
        }
    } else if rec.as_ref().is_none_or(|r| r.quick.as_deref() != Some(&quick)) {
        if rec.is_none() {
            state(&mut v, "never_synced", "从未同步");
        } else {
            state(&mut v, "push_needed", "本地有更新");
        }
    } else {
        state(&mut v, "in_sync", "已同步");
    }
    v
}
/// （指纹门控同款判定）。
/// 候选过滤＝path_map 可映射到远端（同步语义就是 Mac 项目 → 远端 ~/projects
/// 围栏，映射不到的目录 Downloads/tmp/云盘推过去也会被 agent 围栏拒）且本机
/// 存在——订阅表里临时测试目录/已删目录一律不进状态面（实测 69 个订阅目录
/// 全量 sha256 含下载目录/云盘会把比对挂死几分钟）。本地 sha256 与远端 stat
/// 都是重 IO——8 线程并行，按状态排序（需处理在前，已一致沉底）。
pub fn sync_status_inner(device: &str) -> Result<Value, String> {
    let d = find_device(device)?;
    let dirs: Vec<String> = crate::subs::read_subs()
        .dirs
        .iter()
        .map(|x| x.cwd.clone())
        .filter(|cwd| {
            crate::devices::map_cwd(&d, cwd) != *cwd && Path::new(cwd).is_dir()
        })
        .collect();
    let results: std::sync::Mutex<Vec<Value>> = std::sync::Mutex::new(Vec::new());
    std::thread::scope(|sc| {
        for part in dirs.chunks(8) {
            let results = &results;
            let d = &d;
            sc.spawn(move || {
                for cwd in part {
                    results.lock().unwrap().push(one_status(d, cwd));
                }
            });
        }
    });
    let rank = |v: &Value| match v["state"].as_str().unwrap_or_default() {
        "conflict" => 0,
        "push_needed" => 1,
        "no_support" | "error" => 2,
        _ => 3, // in_sync 沉底
    };
    let mut list = results.into_inner().unwrap_or_default();
    list.sort_by_key(|v| (rank(v), v["cwd"].as_str().unwrap_or_default().to_string()));
    Ok(json!({ "device": device, "projects": list }))
}

/// dispatch 前的自动同步（devices.rs Target::Remote 接线）。永不 Err——
/// 老 agent / stat 失败 / 冲突都只回报原因，不阻塞派发（start 自会报目录错误）。
pub fn auto_sync_for_dispatch(d: &Device, cwd: &str) -> Value {
    let fail = |e: String| json!({ "synced": false, "reason": e });
    if !Path::new(cwd).is_dir() {
        return fail(format!("本机没有目录 {cwd}（无法同步代码）"));
    }
    let rcwd = map_cwd(d, cwd);
    let local = match local_stat(cwd) {
        Ok(l) => l,
        Err(e) => return fail(e),
    };
    let remote = match remote_stat(d, &rcwd) {
        Ok(Some(r)) => r,
        Ok(None) => return fail("远端 agent 不支持项目同步（需升级 cchive-agent v5）".into()),
        Err(e) => return fail(format!("远端 stat 失败: {e}")),
    };
    match decide(&local, &remote, read_record(&d.id, cwd).as_ref()) {
        Decision::InSync => json!({ "synced": false, "reason": "已一致" }),
        Decision::NotPushed { reason } => json!({ "synced": false, "reason": reason }),
        Decision::Push { reason } => match push_once(d, cwd, &rcwd) {
            Ok(mut v) => {
                v["synced"] = json!(true);
                v["reason"] = json!(reason);
                v
            }
            Err(e) => fail(format!("推送失败: {e}")),
        },
    }
}

/// sync_project 的完整编排（代码＋会话；http.rs 的 sync_project op 与
/// lib.rs 的 tauri command 共用）。code=false 时与旧行为等价（只推会话）。
pub fn sync_all_inner(
    device: &str,
    cwd: &str,
    code: bool,
    force: bool,
    mode: &str,
) -> Result<Value, String> {
    let mut out = json!({ "project": cwd, "device": device });
    if code {
        // 代码段失败不吞：上下文缺失的任务派发出去也是空跑
        out["code"] = project_sync_inner(device, cwd, force, mode)?;
    }
    out["sessions"] = crate::delegate::sync_project_inner(device, cwd)?;
    Ok(out)
}

/// 桌面态前端 invoke（远程态/MCP 走 http.rs dispatch 的 project_sync op）
#[tauri::command]
pub async fn project_sync(
    device: String,
    cwd: String,
    force: Option<bool>,
    mode: Option<String>,
) -> Result<Value, String> {
    let mode = mode.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        project_sync_inner(&device, &cwd, force.unwrap_or(false), &mode)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 同步状态面（同步对话框数据源）：订阅目录 × 设备的逐项目门控判定
#[tauri::command]
pub async fn sync_status(device: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || sync_status_inner(&device))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 指纹口径：排除产物目录、随内容变化、跨调用稳定、同尺寸不同内容可辨
    #[test]
    fn fingerprint_stable_and_sensitive() {
        let tmp = std::env::temp_dir().join(format!("cchive-fp-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("node_modules")).unwrap();
        std::fs::create_dir_all(tmp.join("src")).unwrap();
        std::fs::write(tmp.join("src/a.rs"), "fn main() {}").unwrap();
        std::fs::write(tmp.join("node_modules/x.js"), "junk").unwrap();
        std::fs::write(tmp.join(".DS_Store"), "junk").unwrap();

        let mut map = BTreeMap::new();
        walk_files(&tmp, "", SYNC_SKIP_DIRS, &mut map);
        assert_eq!(map.len(), 1, "只收 src/a.rs（node_modules/.DS_Store 排除）");
        let fp1 = {
            let mut rows: Vec<String> = map.iter().map(|(r, (s, h))| format!("{r}|{s}|{h}")).collect();
            rows.sort();
            sha_hex(rows.join("\n").as_bytes())
        };
        let mut map2 = BTreeMap::new();
        walk_files(&tmp, "", SYNC_SKIP_DIRS, &mut map2);
        let mut rows2: Vec<String> = map2.iter().map(|(r, (s, h))| format!("{r}|{s}|{h}")).collect();
        rows2.sort();
        assert_eq!(fp1, sha_hex(rows2.join("\n").as_bytes()), "跨调用稳定");

        std::fs::write(tmp.join("src/a.rs"), "fn main() { changed }").unwrap();
        let mut map3 = BTreeMap::new();
        walk_files(&tmp, "", SYNC_SKIP_DIRS, &mut map3);
        let mut rows3: Vec<String> = map3.iter().map(|(r, (s, h))| format!("{r}|{s}|{h}")).collect();
        rows3.sort();
        assert_ne!(fp1, sha_hex(rows3.join("\n").as_bytes()), "内容变化指纹变");

        // 同尺寸不同内容 → hash 不同（size-only 门控会漏，内容 hash 的意义）
        std::fs::write(tmp.join("src/a.rs"), "fn maib() { changed }").unwrap();
        let mut map4 = BTreeMap::new();
        walk_files(&tmp, "", SYNC_SKIP_DIRS, &mut map4);
        assert_eq!(map3.get("src/a.rs").unwrap().0, map4.get("src/a.rs").unwrap().0, "尺寸相同");
        assert_ne!(map3.get("src/a.rs").unwrap().1, map4.get("src/a.rs").unwrap().1, "hash 不同");

        // 前缀文件名回归（gradlew/gradlew.bat 实测坑）：整行序（`|`=0x7C > `.`）
        // ≠ 路径键序（前缀规则）——stat_from 必须按整行排序
        let tmp2 = std::env::temp_dir().join(format!("cchive-fp-prefix-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp2);
        std::fs::create_dir_all(&tmp2).unwrap();
        std::fs::write(tmp2.join("gradlew"), "g").unwrap();
        std::fs::write(tmp2.join("gradlew.bat"), "b").unwrap();
        let st = local_stat(tmp2.to_str().unwrap()).unwrap();
        let mut expect = vec![
            format!("gradlew.bat|1|{}", sha_hex(b"b")),
            format!("gradlew|1|{}", sha_hex(b"g")),
        ];
        expect.sort();
        assert_eq!(
            st.fingerprint,
            sha_hex(expect.join("\n").as_bytes()),
            "整行序：gradlew.bat 行在前（| > .）"
        );
        let _ = std::fs::remove_dir_all(&tmp);
        let _ = std::fs::remove_dir_all(&tmp2);
    }

    /// 决策矩阵：缺失推 / 一致停 / 记录吻合推 / 远端被改不推
    #[test]
    fn decide_matrix() {
        let local = ProjectStat {
            fingerprint: "L".into(),
            head: Some("h1".into()),
            files: 1,
            total_bytes: 1,
            skipped_large: 0,
        };
        let rec = SyncRecord { fingerprint: "R".into(), head: Some("h0".into()), quick: None, at: 0 };

        let remote_missing = RemoteStat { exists: false, fingerprint: String::new(), head: None };
        assert!(matches!(decide(&local, &remote_missing, None), Decision::Push { .. }));

        // 远端空目录（占位）＝缺失 → 推（而非 conflict）
        let empty_remote = RemoteStat { exists: true, fingerprint: EMPTY_FP.into(), head: None };
        assert!(matches!(decide(&local, &empty_remote, None), Decision::Push { .. }));

        let same = RemoteStat { exists: true, fingerprint: "L".into(), head: Some("h1".into()) };
        assert!(matches!(decide(&local, &same, None), Decision::InSync));

        let untouched = RemoteStat { exists: true, fingerprint: "R".into(), head: Some("h0".into()) };
        assert!(matches!(decide(&local, &untouched, Some(&rec)), Decision::Push { .. }));

        let dirty = RemoteStat { exists: true, fingerprint: "X".into(), head: Some("h9".into()) };
        assert!(matches!(decide(&local, &dirty, Some(&rec)), Decision::NotPushed { .. }));
        assert!(matches!(decide(&local, &dirty, None), Decision::NotPushed { .. }));
    }

    /// 打包 smoke：小目录打包 → tar 回读清单（产物目录被排除、普通文件都在）
    #[test]
    fn pack_tar_smoke() {
        let tmp = std::env::temp_dir().join(format!("cchive-pack-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join("sub")).unwrap();
        std::fs::write(tmp.join("root.txt"), "hello").unwrap();
        std::fs::write(tmp.join("sub/inner.md"), "# doc").unwrap();
        std::fs::create_dir_all(tmp.join("dist")).unwrap();
        std::fs::write(tmp.join("dist/compiled.js"), "built").unwrap();

        let (map, _, _) = manifest_of(&tmp).expect("清单");
        let tar = pack_tar(tmp.to_str().unwrap(), &map).expect("打包");
        assert!(!tar.is_empty(), "tar 非空");
        let out = std::process::Command::new("tar")
            .arg("-tzf")
            .arg("-")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .and_then(|mut c| {
                if let Some(mut si) = c.stdin.take() {
                    si.write_all(&tar).ok();
                }
                c.wait_with_output()
            })
            .expect("tar -t 回读");
        let list = String::from_utf8_lossy(&out.stdout);
        assert!(list.contains("root.txt"), "清单含 root.txt:\n{list}");
        assert!(list.contains("sub/inner.md"), "清单含 sub/inner.md:\n{list}");
        assert!(!list.contains("compiled.js"), "dist 被排除:\n{list}");
        let _ = std::fs::remove_dir_all(&tmp);
    }
}



