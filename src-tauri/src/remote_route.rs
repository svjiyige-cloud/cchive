//! 会话消息路由（异机会话的桌面插话）：一条消息该由本机 cc 处理，还是
//! 发往会话所属的远端设备。判据只在这里一处（Rust 单一数据源），前端拿
//! 「local=true / 已远端送达」两种结果，不自己猜。
//!
//! 背景（2026-10-26 collector_9cc17f26）：Agent 路由派发到 hosta 的会话经
//! session-sync 拉回 Mac 侧栏后，桌面端插话仍走本机链路——start_session 拿
//! 远端路径 `/home/user/…` 当 current_dir 本地 spawn，报
//! 「启动 claude 失败: No such file or directory (os error 2)」。这类会话本机
//! 没有写入权，消息必须经远端协议直达：对方生成中＝stdin steering 插话，
//! 空闲/已退＝带 sid 远端 resume 后发送。
//!
//! ⚠️ 设备 agent 的 op 面是**第三套命名空间**——与桌面 http.rs 的 op 名、前端
//! command 名都不同（见 docs/claude/remote-routing.md）。这里只调
//! scripts/cchive-agent.mjs 的 OPS 表里真实存在的 op：statuses / start / send /
//! stop / session_stat / append_user_message。初版按桌面 op 名写了 find_session
//! 与 `append_user_message {file}`，agent 一个都没有：空闲会话的续发从上线起
//! 就没通过，2026-11-25 实锤「远端发送失败: op `find_session` 不存在」
//! （collector_4b25d464）。改这里调任何 op，先对一遍 agent 的 OPS 表。

use crate::delegate::{find_device, pick_live_key};
use crate::devices::{device_call, map_cwd, read_devices, Device};
use serde_json::{json, Value};
use std::time::Duration;

/// 远端 jsonl 多久内被写过算「有人在写」（与本机 activity::active_ids 的
/// 15s recent 窗同口径）
const WRITTEN_WINDOW_MS: i64 = 15_000;
/// 回落本机时钟时的负向容差。远端自报的 now 缺席（v5 及更早的 agent）时
/// 只能拿本机时钟比远端 mtime：容差之外一律不算「在写」——时钟偏差只会
/// 漏判「外部在写」（由 start 兜底），绝不把正常续发误拦成「正被写入」
const CLOCK_TOLERANCE_MS: i64 = 5_000;

/// 远端 cwd → 归属设备候选：设备 pathMap 的远端前缀（以及它的家目录级前缀，
/// 覆盖 pathMap 之外的目录，如路由判定会话的 /home/user/collector-router）
/// 最长前缀胜，**并列全留**——多台设备共用同一段远端前缀时（hosta 与 hostb
/// 的 pathMap 都是 /home/user/projects/）光看 cwd 分不出谁家，留给
/// resolve_owner 按「谁认得这个会话」定。本机路径（/Users/…）与非绝对路径
/// 一律不算异机。
fn match_devices(list: &[Device], cwd: &str) -> Vec<Device> {
    if !cwd.starts_with('/') || cwd.starts_with("/Users/") {
        return Vec::new();
    }
    let mut best: Vec<(usize, Device)> = Vec::new();
    for d in list {
        // 该设备命中的最长前缀（pathMap 可有多条，取最长）
        let mut hit: Option<usize> = None;
        for m in &d.path_map {
            let to = m.to.trim_end_matches('/');
            if to.is_empty() {
                continue;
            }
            // 家目录级前缀：/home/user/projects → /home/user
            let home = to.rsplit_once('/').map(|(h, _)| h).unwrap_or(to);
            for p in [to, home] {
                if p.is_empty() {
                    continue;
                }
                let matched = cwd == p || cwd.starts_with(&format!("{p}/"));
                if matched && hit.map(|len| p.len() > len).unwrap_or(true) {
                    hit = Some(p.len());
                }
            }
        }
        if let Some(len) = hit {
            let top = best.first().map(|(l, _)| *l).unwrap_or(0);
            if len > top {
                best.clear();
            }
            if len >= top {
                best.push((len, d.clone()));
            }
        }
    }
    best.into_iter().map(|(_, d)| d.clone()).collect()
}

/// 会话归属候选（纯本地，不触网）：委托标记优先（这类会话 cwd 仍是 Mac
/// 视角，标记里有确切设备），其次远端 cwd 前缀
fn route_devices(cwd: &str, sid: Option<&str>) -> Option<(Vec<Device>, &'static str)> {
    if let Some(info) = sid.and_then(crate::subs::delegated_of) {
        if let Ok(d) = find_device(&info.device) {
            return Some((vec![d], "delegated"));
        }
    }
    let cands = match_devices(&read_devices(), cwd);
    (!cands.is_empty()).then(|| (cands, "foreign-cwd"))
}
/// 远端起进程用的 cwd：已是设备本地路径原样用，Mac 视角路径按 pathMap 换算
fn remote_cwd_of(d: &Device, cwd: &str) -> String {
    if cwd.starts_with('/') && !cwd.starts_with("/Users/") {
        cwd.to_string()
    } else {
        map_cwd(d, cwd)
    }
}

/// 会话归属判定（纯本地，不触网）：本机会话 → `{ "local": true }`；
/// 异机会话 → 设备信息＋远端 cwd（前端据此跳过本机链路）。多台设备并列时
/// 报的是设备表里排在前的那台——真正落点由 session_send_remote 定
pub fn session_route_inner(cwd: &str, sid: Option<&str>) -> Result<Value, String> {
    Ok(match route_devices(cwd, sid) {
        Some((cands, why)) => {
            let d = &cands[0];
            json!({
                "local": false,
                "device": { "id": d.id, "name": d.name },
                "why": why,
                "remoteCwd": remote_cwd_of(d, cwd),
            })
        }
        None => json!({ "local": true }),
    })
}

enum Owner {
    /// 受管进程在跑：stdin 插话
    Live(Device, String),
    /// 没有受管进程在跑（空闲回收后 / agent 重启后 / 外部会话）：resume 或留言。
    /// 带定归属时顺手取到的 session_stat（并列设备才取）——外部写入者守卫
    /// 直接复用，同一台设备不重复问
    Idle(Device, Option<Value>),
}

/// 并发问多台设备（设备数少、各自超时，谁慢谁自己等）：结果与入参同序。
/// 每设备一条全新线程——device_call 内部的 block_on 要求线程不在运行时
/// 上下文里
fn fan_out<T: Send>(cands: &[Device], ask: impl Fn(&Device) -> T + Sync + Send) -> Vec<T> {
    let mut out: Vec<Option<T>> = cands.iter().map(|_| None).collect();
    let ask = &ask;
    std::thread::scope(|s| {
        for (slot, d) in out.iter_mut().zip(cands) {
            s.spawn(move || *slot = Some(ask(d)));
        }
    });
    out.into_iter().map(|o| o.expect("每台设备一线程，必有结果")).collect()
}

/// 并列设备里定归属：在跑的那台 > 认得会话文件的那台 > 排在前且可达的那台。
/// 全部不可达才报错（带第一台的错误摘要）
fn resolve_owner(cands: &[Device], cwd: &str, sid: &str) -> Result<Owner, String> {
    // tail:0——只要进程表，不读各会话 jsonl 尾窗（默认每条读 256KB，纯浪费）
    let sts = fan_out(cands, |d| {
        device_call(d, "statuses", json!({ "tail": 0 }), Duration::from_secs(8))
    });
    for (d, r) in cands.iter().zip(&sts) {
        if let Some(k) = r.as_ref().ok().and_then(|v| pick_live_key(v, sid)) {
            return Ok(Owner::Live(d.clone(), k));
        }
    }
    let reach: Vec<Device> = cands
        .iter()
        .zip(&sts)
        .filter(|(_, r)| r.is_ok())
        .map(|(d, _)| d.clone())
        .collect();
    let Some(first) = reach.first() else {
        return Err(sts
            .iter()
            .find_map(|r| r.as_ref().err().cloned())
            .unwrap_or_else(|| "没有可用设备".into()));
    };
    if reach.len() == 1 {
        return Ok(Owner::Idle(first.clone(), None));
    }
    let stats: Vec<Option<Value>> = fan_out(&reach, |d| {
        device_call(
            d,
            "session_stat",
            json!({ "cwd": remote_cwd_of(d, cwd), "sid": sid }),
            Duration::from_secs(8),
        )
    })
    .into_iter()
    .map(|r| r.ok())
    .collect();
    let holds = |st: &Option<Value>| {
        st.as_ref().is_some_and(|v| v.get("exists").and_then(Value::as_bool) == Some(true))
    };
    // 认得会话文件的那台；都不认得＝排在前且可达的那台。stat 原样带出，守卫复用
    let i = stats.iter().position(holds).unwrap_or(0);
    Ok(Owner::Idle(reach[i].clone(), stats[i].clone()))
}

/// 外部写入者守卫的结论
enum Writer {
    /// 没人在写：照常 resume
    Quiet,
    /// 等过写入窗还在写：不受 agent 管的 cc（终端里的、路由器自己拉的
    /// claude -p）在跑——留言，不另起进程
    Active,
}

/// 外部写入者守卫：走到这里说明没有受管进程在跑，jsonl 却有人在写。另起
/// resume 是同 sid 续写同一文件（cc 2.1.310 实测），有别的进程在写就会双写、
/// 链分叉。
///
/// 「刚被写过」单采一次说明不了是谁：受管进程停止/退出时 cc 会写收尾行
/// （last-prompt、cost-state 等），mtime 同样新鲜——hosta 实测「停掉马上重发」
/// 被误拦。所以刚被写过时先等写入窗过去（settle，生产是 sleep）再采一次：
/// 期间又有新写入才算外部在写，否则是刚退出的进程留下的，照常续发。
/// stat＝定归属时已取到的 session_stat，没有才现问
fn external_writer(
    d: &Device,
    rcwd: &str,
    sid: &str,
    stat: Option<Value>,
    settle: &dyn Fn(Duration),
) -> Writer {
    // 探不到（v2 老 agent 无此 op / 会话文件不在）不拦：由 start 兜底
    let fetch = || {
        device_call(
            d,
            "session_stat",
            json!({ "cwd": rcwd, "sid": sid }),
            Duration::from_secs(8),
        )
        .ok()
    };
    let Some(first) = stat.or_else(fetch) else {
        return Writer::Quiet;
    };
    if !written_recently(&first) {
        return Writer::Quiet;
    }
    settle(settle_wait(&first));
    match fetch() {
        Some(second) if written_again(&first, &second) => Writer::Active,
        _ => Writer::Quiet,
    }
}

fn ms_of(st: &Value, k: &str) -> Option<i64> {
    st.get(k).and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)))
}

/// session_stat 的「现在」：优先远端自报的 now（agent v6 起带，与 mtime 同源），
/// 回落本机时钟
fn now_of(st: &Value) -> Option<i64> {
    ms_of(st, "now").or_else(|| {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .and_then(|d| d.as_millis().try_into().ok())
    })
}

/// 距上次写入多久（毫秒；探不到＝None）
fn since_write(st: &Value) -> Option<i64> {
    if st.get("exists").and_then(Value::as_bool) != Some(true) {
        return None;
    }
    Some(now_of(st)? - ms_of(st, "mtime")?)
}

/// session_stat → 是否 15s 内被写过。回落本机时钟时夹负向容差：远端时钟快
/// 到容差之外一律不算「在写」——时钟偏差只会漏判「外部在写」（由 start 兜底），
/// 绝不把正常续发误拦
fn written_recently(st: &Value) -> bool {
    since_write(st).is_some_and(|age| age >= -CLOCK_TOLERANCE_MS && age < WRITTEN_WINDOW_MS)
}

/// 等到写入窗过去还要多久（最多一个窗）
fn settle_wait(st: &Value) -> Duration {
    let left = (WRITTEN_WINDOW_MS - since_write(st).unwrap_or(WRITTEN_WINDOW_MS))
        .clamp(0, WRITTEN_WINDOW_MS);
    Duration::from_millis(left as u64)
}

/// 二次采样相对首次有没有新写入（mtime 或体积变了；文件没了不算）
fn written_again(first: &Value, second: &Value) -> bool {
    second.get("exists").and_then(Value::as_bool) == Some(true)
        && (second.get("mtime") != first.get("mtime") || second.get("size") != first.get("size"))
}

/// 留言 op 的失败翻译：老 agent 没这个 op（「op `x` 不存在`」）→ 说清「正被
/// 写入、这版 agent 留不了言、怎么办」，别把协议层的生硬报错甩给用户。
/// 用设备短 id 不用展示名：前端 toast 封顶 60 字，带括号注释的长设备名会把
/// 出路截掉
fn note_unavailable(device: &str, e: String) -> String {
    if e.starts_with("op `") {
        format!("{device} 上该会话正被其他进程写入，这版 agent 不支持留言——等它空闲后再发或升级 agent")
    } else {
        e
    }
}

/// 远端起进程（新会话 / 空闲已有会话 resume）。agent 在 resume 的 jsonl 已
/// 不存在时会降级成全新会话并回 resumeDropped——桌面的「续发」到此为止：
/// 一条「继续」进了空白上下文，等于放一个不知道前情的 agent 进项目
fn start_remote(d: &Device, rcwd: &str, resume: Option<&str>) -> Result<String, String> {
    let nkey = crate::chatline::gen_uuid();
    let mut args = json!({ "key": nkey, "cwd": rcwd });
    if let Some(s) = resume {
        args["resume"] = json!(s);
    }
    let st = device_call(d, "start", args, Duration::from_secs(20))?;
    let key = st.get("key").and_then(|v| v.as_str()).unwrap_or(&nkey).to_string();
    if st.get("resumeDropped").and_then(Value::as_bool) == Some(true) {
        let origin = resume.unwrap_or_default();
        drop_degraded(d, &key, origin, Duration::from_secs(8));
        let short = origin.chars().take(8).collect::<String>();
        return Err(format!(
            "{id} 上没有会话 {short} 的记录，未发送（jsonl 已不在远端，原上下文无法恢复）",
            id = d.id
        ));
    }
    // agent 把一个已有条目当活进程复用了。走到这里说明刚查过没有在跑的受管进程：
    // 要么是竞态（别的发送方刚拉起同一个会话），要么是 v5 的缺陷——按信号退出
    // 的死条目 exitCode 仍为 null，被误当活的复用，不 spawn，接着 send 还假成功，
    // 消息凭空消失。复核一眼：不在跑就明说
    if resume.is_some()
        && st.get("reused").and_then(Value::as_bool) == Some(true)
        && !device_call(d, "statuses", json!({ "tail": 0 }), Duration::from_secs(8))
            .ok()
            .and_then(|sts| {
                let live = sts.as_array()?.iter().find(|s| {
                    s.get("key").and_then(Value::as_str) == Some(key.as_str())
                })?;
                Some(live.get("running").and_then(Value::as_bool) == Some(true))
            })
            .unwrap_or(false)
    {
        return Err(format!(
            "{id} 上该会话的旧进程异常退出，这版 agent 误当在跑——重启设备 agent 后再发",
            id = d.id
        ));
    }
    Ok(key)
}

/// 收掉降级出来的全新会话。刚 spawn 的 cc 还没装好信号处理，这时 SIGINT 会让
/// 它「按信号退出」——v5 agent 的空闲回收只按 exitCode 判死，这种条目此后每
/// 90s 被反复 reap（日志刷屏，还朝一个已不存在的进程组发信号）。所以等它
/// init 完（statuses 里该 key 的 live_sid 从原 sid 换成新会话 id）再停，以
/// 正常退出码收场；budget 内等不到照停——不留活进程优先
fn drop_degraded(d: &Device, key: &str, origin: &str, budget: Duration) {
    let deadline = std::time::Instant::now() + budget;
    loop {
        let born = device_call(d, "statuses", json!({ "tail": 0 }), Duration::from_secs(8))
            .ok()
            .and_then(|sts| {
                let sid = sts
                    .as_array()?
                    .iter()
                    .find(|s| s.get("key").and_then(Value::as_str) == Some(key))?
                    .get("live_sid")
                    .and_then(Value::as_str);
                Some(sid.is_some_and(|s| s != origin))
            })
            .unwrap_or(false);
        if born || std::time::Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(400));
    }
    let _ = device_call(d, "stop", json!({ "key": key }), Duration::from_secs(8));
}

/// 远端 send：首发报「会话进程未运行」（statuses 查询与 send 之间进程恰好
/// 退出——空闲回收竞态等）时带 sid resume 重启再发一次，插话不因竞态丢失；
/// 其他错误照常上抛
fn send_with_revive(
    d: &Device,
    rcwd: &str,
    key: &str,
    sid: Option<&str>,
    text: &str,
    images: &[crate::ccproc::ImageInput],
) -> Result<String, String> {
    let send = |k: &str| {
        device_call(
            d,
            "send",
            json!({ "key": k, "text": text, "images": images }),
            Duration::from_secs(10),
        )
        .map(|_| k.to_string())
    };
    let out = send(key);
    if let Err(e) = &out {
        if sid.is_some() && e.contains("会话进程未运行") {
            let nk = start_remote(d, rcwd, sid)?;
            return send(&nk);
        }
    }
    out
}

/// 送达结果（device 供派发记录与返回体共用）
#[derive(Debug)]
struct Sent {
    device: Device,
    /// 留言没有进程 key
    key: Option<String>,
    /// true＝以留言落盘（对方正被别的进程写，没另起进程）
    note: bool,
    why: &'static str,
}

/// 失败带上设备：派发记录里看得出是发往谁失败
#[derive(Debug)]
struct Fail {
    device: Option<Device>,
    error: String,
}

impl Fail {
    fn on(d: &Device, error: String) -> Self {
        Fail { device: Some(d.clone()), error }
    }
}

/// 异机会话直发消息，三种落法（与本地链路的语义一一对应）：
/// - 受 CCHive 管理的进程在跑 → stdin 插话（steering，同本机「生成中插话」）
/// - 没在跑但 jsonl 正被别的进程写（外部 cc）→ 留言落盘，**绝不另起进程**双写
///   （agent v6 起支持；更早的 agent 明确报错不硬发）
/// - 没在跑也没人写 → 带 sid 远端 resume 后发送；sid 缺省＝远端目录里新建
fn deliver_remote(
    cwd: &str,
    sid: Option<&str>,
    text: &str,
    images: &[crate::ccproc::ImageInput],
) -> Result<Sent, Fail> {
    let Some((cands, why)) = route_devices(cwd, sid) else {
        return Err(Fail { device: None, error: "本机会话请走本地发送链路".into() });
    };
    deliver_with(&cands, why, cwd, sid, text, images, &std::thread::sleep)
}

/// 投递本体（候选非空）：设备表读取与路由判定在 deliver_remote，分开是为了
/// 测试能注入假设备与「等写入窗」的实现（生产 sleep，测试空转）
fn deliver_with(
    cands: &[Device],
    why: &'static str,
    cwd: &str,
    sid: Option<&str>,
    text: &str,
    images: &[crate::ccproc::ImageInput],
    settle: &dyn Fn(Duration),
) -> Result<Sent, Fail> {
    let d = match sid {
        // 新会话：远端目录里直接起
        None => cands[0].clone(),
        Some(s) => match resolve_owner(&cands, cwd, s) {
            Ok(Owner::Live(d, key)) => {
                let rcwd = remote_cwd_of(&d, cwd);
                let key = send_with_revive(&d, &rcwd, &key, sid, text, images)
                    .map_err(|e| Fail::on(&d, e))?;
                return Ok(Sent { device: d, key: Some(key), note: false, why });
            }
            Ok(Owner::Idle(d, stat)) => {
                let rcwd = remote_cwd_of(&d, cwd);
                // 外部写入者守卫：确认有别的进程在写才留言，绝不另起进程
                // （判据与等待见 external_writer）
                if let Writer::Active = external_writer(&d, &rcwd, s, stat, settle) {
                    device_call(
                        &d,
                        "append_user_message",
                        json!({ "cwd": rcwd, "sid": s, "text": text, "images": images }),
                        Duration::from_secs(10),
                    )
                    .map_err(|e| Fail::on(&d, note_unavailable(&d.id, e)))?;
                    return Ok(Sent { device: d, key: None, note: true, why });
                }
                d
            }
            Err(e) => {
                return Err(Fail {
                    // 单设备不可达：记下是谁；并列多台全挂不归某台
                    device: (cands.len() == 1).then(|| cands[0].clone()),
                    error: e,
                })
            }
        },
    };
    let rcwd = remote_cwd_of(&d, cwd);
    let key = start_remote(&d, &rcwd, sid).map_err(|e| Fail::on(&d, e))?;
    let key = send_with_revive(&d, &rcwd, &key, sid, text, images).map_err(|e| Fail::on(&d, e))?;
    Ok(Sent { device: d, key: Some(key), note: false, why })
}

pub fn session_send_remote_inner(
    app: &tauri::AppHandle,
    cwd: &str,
    sid: Option<&str>,
    text: &str,
    images: &[crate::ccproc::ImageInput],
) -> Result<Value, String> {
    let out = deliver_remote(cwd, sid, text, images);
    // 派发记录与 device_send 同源落盘（kind=send），远端跟进有迹可查。成功失败
    // 都记——旧实现只在拿到进程 key 之后才落盘，路由/归属阶段的失败一片空白
    // （2026-11-25 的报错在派发记录里查无此事）
    let (dev, key, err) = match &out {
        Ok(s) => (Some(&s.device), s.key.as_deref(), None),
        Err(f) => (f.device.as_ref(), None, Some(f.error.as_str())),
    };
    if let Some(d) = dev {
        crate::device_ops::log_send(
            Some(app),
            &d.id,
            &d.name,
            sid.unwrap_or_default(),
            text,
            key,
            err,
        );
    }
    out.map(|s| {
        json!({
            "device": { "id": s.device.id, "name": s.device.name },
            "key": s.key,
            "note": s.note,
            "why": s.why,
            "remoteCwd": remote_cwd_of(&s.device, cwd),
        })
    })
    .map_err(|f| f.error)
}

// ---------------- tauri command（桌面态前端 invoke；远程态/MCP 走 http.rs dispatch 同名 op）----------------

#[tauri::command]
pub async fn session_route(cwd: String, sid: Option<String>) -> Result<Value, String> {
    session_route_inner(&cwd, sid.as_deref())
}

#[tauri::command]
pub async fn session_send_remote(
    app: tauri::AppHandle,
    cwd: String,
    sid: Option<String>,
    text: String,
    images: Option<Vec<crate::ccproc::ImageInput>>,
) -> Result<Value, String> {
    let imgs = images.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        session_send_remote_inner(&app, &cwd, sid.as_deref(), &text, &imgs)
    })
    .await
    .map_err(|e| e.to_string())?
}

// 测试体量增长后独立文件维护（与 lineage/store/subs 同款 #[path] 模式）
#[cfg(test)]
#[path = "remote_route_tests.rs"]
mod tests;
