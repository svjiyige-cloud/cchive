//! 移动端远程通道全下沉（2026-10-15）：WebView JS fetch 从 secure context
//! （http://tauri.localhost）访问局域网明文 http 有 PNA/mixed-content 墙——
//! 真机实锤「同网络 nc 通、cleartext 放行、CORS 齐备，fetch 永远失败」，
//! 配对三级路径全灭即此。把远程 op 调用、配对探测、/24 扫描、SSE 事件桥
//! 全部搬进本模块：reqwest 是普通 TCP 客户端，无任何浏览器策略。
//! 浏览器远程面板形态（browser runtime）不走这里，仍用前端 JS 版。

use serde_json::{json, Value};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::Emitter;

#[derive(Clone, Debug)]
struct RemoteState {
	host: String,
	port: u16,
	sse_port: u16,
	token: String,
}

static REMOTE: Mutex<Option<RemoteState>> = Mutex::new(None);
/// SSE 任务代际：remote_set 重配对／remote_clear 时 +1，旧循环对不上即自杀
static SSE_GEN: AtomicU64 = AtomicU64::new(0);

fn client() -> &'static reqwest::Client {
	static C: OnceLock<reqwest::Client> = OnceLock::new();
	C.get_or_init(|| {
		reqwest::Client::builder()
			.connect_timeout(std::time::Duration::from_secs(3))
			.build()
			.expect("reqwest client")
	})
}

/// 云端出网走国内中转（relay.ts 同款规则：CF 域在移动网络可达性差；
/// 中转是 LE 签的 IP 证书，rustls 按 IP SAN 校验可通过）
fn relay_url(u: &str) -> String {
	match u.strip_prefix("https://cchive.instantdb.pro") {
		Some(rest) => format!("https://cchive-relay.example.invalid/cchive{rest}"),
		None => u.to_string(),
	}
}

/// 单点探测：POST {op} 带 Bearer——1＝命中；-1＝401（服务在 token 错）；
/// 0＝不通。探测 op 用 conn_info（新版全带）
async fn probe(host: &str, port: u16, token: &str, timeout_ms: u64) -> i32 {
	let url = format!("http://{host}:{port}/");
	let r = client()
		.post(&url)
		.timeout(std::time::Duration::from_millis(timeout_ms))
		.header("Content-Type", "application/json")
		.header("Authorization", format!("Bearer {token}"))
		.body(json!({ "op": "conn_info", "args": {} }).to_string())
		.send()
		.await;
	match r {
		Ok(res) if res.status() == reqwest::StatusCode::UNAUTHORIZED => -1,
		Ok(res) if res.status().is_success() => 1,
		_ => 0,
	}
}

/// 端口段探测（17883..=17892 并发）：命中返回 {port, ssePort}。
/// 401 抛「token 不正确」——与前端旧文案同构（错误可见性是配对准确性的一部分）
async fn probe_ports(host: &str, token: &str) -> Result<Option<Value>, String> {
	let mut jobs = tokio::task::JoinSet::new();
	for p in 17883..=17892u16 {
		let (h, t) = (host.to_string(), token.to_string());
		jobs.spawn(async move { (p, probe(&h, p, &t, 1500).await) });
	}
	let mut hit: Option<u16> = None;
	let mut auth_bad = false;
	while let Some(Ok((p, r))) = jobs.join_next().await {
		if r == -1 {
			auth_bad = true;
		} else if r == 1 && hit.is_none() {
			hit = Some(p);
		}
	}
	if auth_bad && hit.is_none() {
		return Err("配对 token 不正确（Mac 设置→远程访问里核对，或重置后重新配对）".into());
	}
	let Some(port) = hit else { return Ok(None) };
	// SSE 桥独立端口：conn_info 拿实际值，旧桌面端退回 port+1 约定
	let mut sse_port = port + 1;
	if let Ok(v) = remote_call_inner(&format!("http://{host}:{port}/"), token, "conn_info", &json!({}), 3000).await {
		if let Some(s) = v["sse_port"].as_u64() {
			sse_port = s as u16;
		}
	}
	Ok(Some(json!({ "port": port, "ssePort": sse_port })))
}

/// 远程 op 调用核心：POST {op,args} → {ok,data,error} 解开。
/// 401 明确报 token；网络错误区分超时/不可达（横幅文案用）
async fn remote_call_inner(
	base: &str,
	token: &str,
	op: &str,
	args: &Value,
	timeout_ms: u64,
) -> Result<Value, String> {
	let r = client()
		.post(base)
		.timeout(std::time::Duration::from_millis(timeout_ms))
		.header("Content-Type", "application/json")
		.header("Authorization", format!("Bearer {token}"))
		.body(json!({ "op": op, "args": args }).to_string())
		.send()
		.await;
	let res = match r {
		Ok(res) => res,
		Err(e) if e.is_timeout() => return Err("请求超时".into()),
		Err(_) => return Err("网络不可达".into()),
	};
	if res.status() == reqwest::StatusCode::UNAUTHORIZED {
		return Err("配对 token 不正确（Mac 设置里可重置）".into());
	}
	let j: Value = res
		.json()
		.await
		.map_err(|_| "响应解析失败".to_string())?;
	if j["ok"].as_bool() != Some(true) {
		return Err(j["error"].as_str().unwrap_or("unknown").to_string());
	}
	Ok(j["data"].clone())
}

// ---------------- 对前端的 op ----------------

/// 远程模式统一调用通道（替代 WebView fetch post）。timeout_ms 缺省 8s
#[tauri::command]
pub async fn remote_call(op: String, args: Value, timeout_ms: Option<u64>) -> Result<Value, String> {
	let st = REMOTE.lock().unwrap().clone();
	let Some(st) = st else {
		return Err("未配置远程连接".into());
	};
	remote_call_inner(
		&format!("http://{}:{}/", st.host, st.port),
		&st.token,
		&op,
		&args,
		timeout_ms.unwrap_or(8000),
	)
	.await
}

/// 指定 host 配对探测（手动填地址场景）：返回 {port,ssePort} 或 null
#[tauri::command]
pub async fn pair_probe(host: String, token: String) -> Result<Option<Value>, String> {
	// 容忍用户抄「IP:端口」——「:纯数字」结尾才剥（与前端旧正则同构）
	let h = host.trim();
	let bare = match h.rfind(':') {
		Some(i) if !h[i + 1..].is_empty()
			&& h[i + 1..].chars().all(|c| c.is_ascii_digit()) =>
			&h[..i],
		_ => h,
	};
	probe_ports(bare, &token).await
}

/// 自动配对（三级发现全 Rust 侧）：已存地址直试 → 云端心跳（10 分钟内）
/// → 已存网段 /24 扫描。返回 {host,port,ssePort} 或 null
#[tauri::command]
pub async fn auto_pair(app: tauri::AppHandle, token: String) -> Result<Option<Value>, String> {
	// 已存配置（前端双写的 remote-conn.json，cache 目录——与 mobile_ipc 同路径；
	// 不直接调它：那边 cfg(mobile)，本模块保持全平台可编译可测试）
	let saved: Option<Value> = {
		use tauri::Manager;
		let raw = app
			.path()
			.cache_dir()
			.ok()
			.and_then(|d| std::fs::read_to_string(d.join("remote-conn.json")).ok())
			.unwrap_or_default();
		serde_json::from_str::<Value>(&raw).ok()
	};
	let saved_host = saved
		.as_ref()
		.and_then(|v| v["host"].as_str())
		.map(|s| s.to_string());
	if let Some(h) = &saved_host {
		if let Some(mut r) = probe_ports(h, &token).await? {
			r["host"] = json!(h);
			return Ok(Some(r));
		}
	}
	// 云端发现（Mac 60s 心跳；key＝sha256(token) 前 32——与 announce/notify 同源）
	let key = crate::webfetch::notify_key(&token);
	if let Ok(d) = client()
		.get(relay_url(&format!("https://cchive.instantdb.pro/discover/{key}")))
		.timeout(std::time::Duration::from_secs(6))
		.send()
		.await
	{
		if let Ok(v) = d.json::<Value>().await {
			let at_ok = v["at"].as_i64().map(|at| {
				(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64 - at) < 600_000
			}).unwrap_or(false);
			if at_ok {
				if let Some(h) = v["host"].as_str() {
					if let Some(mut r) = probe_ports(h, &token).await? {
						r["host"] = json!(h);
						return Ok(Some(r));
					}
				}
			}
		}
	}
	// /24 扫描（无外网兜底）：网段取自已存 host；先扫 17883 定位 IP 再精确探端口段
	if let Some(sample) = &saved_host {
		let seg = sample.rsplit_once('.').map(|(a, _)| a.to_string());
		if let Some(seg) = seg {
			let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(96));
			let mut jobs = tokio::task::JoinSet::new();
			for i in 1..=254u32 {
				let permit = sem.clone().acquire_owned().await.unwrap();
				let (h, t) = (format!("{seg}.{i}"), token.clone());
				jobs.spawn(async move {
					let r = probe(&h, 17883, &t, 1500).await;
					drop(permit);
					(h, r)
				});
			}
			let mut auth_bad = false;
			while let Some(Ok((h, r))) = jobs.join_next().await {
				if r == -1 {
					auth_bad = true;
				} else if r == 1 {
					// 命中 IP：精确探端口段（可能非 17883）
					if let Ok(Some(mut v)) = probe_ports(&h, &token).await {
						v["host"] = json!(h);
						return Ok(Some(v));
					}
				}
			}
			if auth_bad {
				return Err("配对 token 不正确（Mac 设置→远程访问里核对）".into());
			}
		}
	}
	Ok(None)
}

/// 配对成功后设置远程目标（并启动 SSE 桥）
#[tauri::command]
pub fn remote_set(app: tauri::AppHandle, host: String, port: u16, sse_port: u16, token: String) {
	*REMOTE.lock().unwrap() = Some(RemoteState { host, port, sse_port, token });
	let gen = SSE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
	tauri::async_runtime::spawn(sse_loop(app, gen));
}

/// 断开（清配置回配对屏时）：SSE 循环随代际自杀
#[tauri::command]
pub fn remote_clear() {
	*REMOTE.lock().unwrap() = None;
	SSE_GEN.fetch_add(1, Ordering::SeqCst);
}

/// SSE 事件桥：Rust 侧维持长连接，事件经 emit("remote-sse") 转发前端，
/// 连接状态变化 emit("remote-conn-state")。断线 3s 自动重连（代际变了即退出）。
/// bytes_stream 不是 AsyncRead——逐 chunk 拼行缓冲手动切行
async fn sse_loop(app: tauri::AppHandle, gen: u64) {
	use futures_util::StreamExt;
	let mut ever_ok = false;
	'outer: loop {
		if SSE_GEN.load(Ordering::SeqCst) != gen {
			return;
		}
		let st = REMOTE.lock().unwrap().clone();
		let Some(st) = st else { return };
		let url = format!("http://{}:{}/events?token={}", st.host, st.sse_port, st.token);
		let mut stream = match client()
			.get(&url)
			.timeout(std::time::Duration::from_secs(600))
			.send()
			.await
		{
			Ok(res) if res.status().is_success() => res.bytes_stream(),
			_ => {
				// 连不上：3s 后重试（首连失败不立横幅——还没连上过不算断）
				for _ in 0..30 {
					if SSE_GEN.load(Ordering::SeqCst) != gen {
						return;
					}
					tokio::time::sleep(std::time::Duration::from_millis(100)).await;
				}
				continue 'outer;
			}
		};
		if !ever_ok {
			let _ = app.emit("remote-conn-state", json!({ "ok": true }));
		}
		ever_ok = true;
		let mut carry: Vec<u8> = Vec::new();
		let (mut ev_name, mut ev_data) = (String::new(), String::new());
		loop {
			// 行缓冲不足就拉下一 chunk
			if !carry.contains(&b'\n') {
				match stream.next().await {
					Some(Ok(b)) => carry.extend_from_slice(&b),
					_ => break, // EOF/错：对端断了
				}
				continue;
			}
			let pos = carry.iter().position(|&b| b == b'\n').unwrap();
			let line: Vec<u8> = carry.drain(..=pos).collect();
			let line = String::from_utf8_lossy(&line);
			let line = line.trim_end_matches(['\n', '\r']);
			if let Some(n) = line.strip_prefix("event: ") {
				ev_name = n.trim().to_string();
			} else if let Some(d) = line.strip_prefix("data: ") {
				ev_data = d.to_string();
			} else if line.is_empty() && !ev_name.is_empty() {
				let payload: Value =
					serde_json::from_str(&ev_data).unwrap_or(Value::String(ev_data.clone()));
				let _ = app.emit("remote-sse", json!({ "name": ev_name, "data": payload }));
				ev_name.clear();
				ev_data.clear();
			}
		}
		// 断线：立横幅 → 3s 后重试
		let _ = app.emit("remote-conn-state", json!({ "ok": false }));
		for _ in 0..30 {
			if SSE_GEN.load(Ordering::SeqCst) != gen {
				return;
			}
			tokio::time::sleep(std::time::Duration::from_millis(100)).await;
		}
	}
}
