//! WebView 出网统一下沉（reqwest）。JS fetch 有两道墙：
//! - CORS：跨域响应无 ACAO 头即拒（cchive.instantdb.pro 直连/中转都不带，
//!   真机实测「Type Error: Failed to fetch」即此——中转只解决了可达性）；
//! - 后台冻结：页面 visibility 卡 hidden 时 timers/网络回调全停，promise
//!   永久 pending（Android WebView 真机实测，连 AbortSignal 都不触发）。
//! app 内跨域出网（更新 manifest 检查、断连自愈 discover、桌面 announce
//! 心跳）一律走本 op；同进程直连（remote 17883）不走这里。浏览器远程面板
//! 形态无 Rust，仍走 JS fetch（Worker 侧已补 CORS 头兜底）。

use serde_json::Value;
use sha2::{Digest, Sha256};

/// 轻量 JSON HTTP：GET/PUT/POST，2xx 返回解析后的 JSON body。
/// 非 2xx 报 `HTTP <status>` + body 摘要（discover 404＝无记录，调用方按
/// 噪声静默即可）；网络错误原样透传 reqwest 文案。
#[tauri::command]
pub async fn http_json(method: String, url: String, body: Option<String>) -> Result<Value, String> {
	let client = reqwest::Client::builder()
		.connect_timeout(std::time::Duration::from_secs(10))
		.timeout(std::time::Duration::from_secs(20))
		.build()
		.map_err(|e| format!("client: {e}"))?;
	let m = method.to_uppercase();
	let mut req = match m.as_str() {
		"GET" => client.get(&url),
		"PUT" => client.put(&url),
		"POST" => client.post(&url),
		_ => return Err(format!("不支持的方法: {m}")),
	};
	if let Some(b) = body {
		req = req.header("Content-Type", "application/json").body(b);
	}
	let res = req.send().await.map_err(|e| format!("请求: {e}"))?;
	let status = res.status();
	let text = res.text().await.map_err(|e| format!("读响应: {e}"))?;
	if !status.is_success() {
		let brief: String = text.chars().take(120).collect();
		return Err(if brief.is_empty() {
			format!("HTTP {status}")
		} else {
			format!("HTTP {status}: {brief}")
		});
	}
	serde_json::from_str(&text).map_err(|e| format!("JSON 解析: {e}"))
}

// ---------------- Agent→手机通知（MCP phone_notify） ----------------

/// 通知投递 key＝sha256(配对 token) 前 32 hex：token 只有桌面与手机知道，
/// key 即凭证（与 announce/discover 同一套派生），无需独立 bearer。
/// remote_client 的云端发现也用（同源派生）
pub fn notify_key(token: &str) -> String {
	let mut h = Sha256::new();
	h.update(token.as_bytes());
	h.finalize()
		.iter()
		.map(|b| format!("{b:02x}"))
		.collect::<String>()[..32]
		.to_string()
}

/// 投递一条通知到云端（Worker /notify/<key>，KV TTL 10 分钟取即焚）。
/// Android 端 MainActivity 常驻看护 10s 一拍 GET 轮询取件后响铃＋出
/// 系统通知。同步 blocking 实现：dispatch 线程是 std::thread，不占
/// tokio worker。
pub fn phone_notify_inner(title: String, body: String) -> Result<(), String> {
	let cfg = crate::remote::read_cfg();
	if !cfg.enabled || cfg.token.is_empty() {
		return Err("远程访问未开启——手机通知依赖配对 token".into());
	}
	let client = reqwest::blocking::Client::builder()
		.connect_timeout(std::time::Duration::from_secs(10))
		.timeout(std::time::Duration::from_secs(15))
		.build()
		.map_err(|e| format!("client: {e}"))?;
	let resp = client
		.put(format!(
			"https://cchive.instantdb.pro/notify/{}",
			notify_key(&cfg.token)
		))
		.header("Content-Type", "application/json")
		.body(
			serde_json::json!({ "title": title, "body": body, "at":
				std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
					.map(|d| d.as_millis()).unwrap_or(0) }).to_string(),
		)
		.send()
		.map_err(|e| format!("投递: {e}"))?;
	if !resp.status().is_success() {
		return Err(format!("HTTP {}", resp.status()));
	}
	Ok(())
}
