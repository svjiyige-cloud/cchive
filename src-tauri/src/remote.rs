//! 远程访问（手机客户端）配置层：
//! - 独立配置文件 ~/.claude/cchive-remote.json（不掺进订阅数据）
//! - 开关与 token 由桌面设置界面管理；开启后 http.rs 的远程 server 线程
//!   绑 0.0.0.0 并强制 Bearer 鉴权（回环 MCP 通道不受影响）
//! - token 是唯一凭据：随机 ２４ ｈｅｘ，重置即踢掉全部旧客户端

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct RemoteCfg {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub token: String,
}

fn cfg_path() -> PathBuf {
    let home = crate::paths::home_str();
    PathBuf::from(home)
        .join(".claude")
        .join("cchive-remote.json")
}

pub fn read_cfg() -> RemoteCfg {
    std::fs::File::open(cfg_path())
        .ok()
        .and_then(|f| serde_json::from_reader(f).ok())
        .unwrap_or_default()
}

fn write_cfg(c: &RemoteCfg) {
    if let Ok(s) = serde_json::to_string_pretty(c) {
        let _ = std::fs::write(cfg_path(), s);
    }
}

fn gen_token() -> String {
    // 不引 rand：时间熵＋地址扰动混 ２４ ｈｅｘ（配对凭据，强度足够）
    let n = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut x = (n as u64) ^ (&n as *const u128 as u64).rotate_left(23);
    let mut out = String::new();
    for _ in 0..6 {
        x = x
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        out.push_str(&format!("{:04x}", (x >> 32) as u16));
    }
    out
}

/// 局域网 IPv4（设置页展示给手机配对用）。
/// 旧实现 UDP connect 公网地址借路由决策——被 TUN/代理劫持时返回 198.18.0.1
/// 假地址（2026-10-12 实锤：Clash TUN 下手机拿到不可达 IP）。改为枚举物理
/// 接口：剔虚拟口（utun/tun/tap/lo）、剔 TUN 假段 198.18.0.0/15 与链路本地，
/// 私网地址里物理口（en*/wlan*/eth*）优先。
pub fn lan_ip() -> Option<String> {
    let ifaces = if_addrs::get_if_addrs().ok()?;
    let is_virtual = |name: &str| {
        name.starts_with("utun")
            || name.starts_with("tun")
            || name.starts_with("tap")
            || name == "lo"
            || name.starts_with("lo0")
            || name.starts_with("docker")
            || name.starts_with("veth")
            || name.starts_with("bridge")
    };
    let is_lan = |v4: std::net::Ipv4Addr| {
        let o = v4.octets();
        let private =
            o[0] == 10 || o[0] == 192 && o[1] == 168 || o[0] == 172 && (16..=31).contains(&o[1]);
        private && o[0] != 198 // 198.18.0.0/15 是 TUN 假段（私网判定外的兜底剔除）
    };
    let mut fallback: Option<String> = None;
    for iface in ifaces {
        if is_virtual(&iface.name) {
            continue;
        }
        if let std::net::IpAddr::V4(v4) = iface.ip() {
            if !is_lan(v4) {
                continue;
            }
            let s = v4.to_string();
            let physical = iface.name.starts_with("en")
                || iface.name.starts_with("wlan")
                || iface.name.starts_with("eth");
            if physical {
                return Some(s); // 物理口私网地址，最优解
            }
            fallback = fallback.or(Some(s));
        }
    }
    fallback
}

/// 远程状态查询（设置界面显示：开关／token／实际监听端口／局域网地址）
#[tauri::command]
pub fn remote_access_status() -> serde_json::Value {
    let c = read_cfg();
    serde_json::json!({
        "enabled": c.enabled,
        "token": c.token,
        "port": crate::http_remote::remote_port(),
        "ssePort": crate::http_remote::sse_port(),
        "lanIp": lan_ip().unwrap_or_default(),
    })
}

/// 开关远程访问：写入配置并即时起／停远程 server（无需重启 app）。
/// reset=true 时换新 token（旧客户端全部失效）。
#[tauri::command]
pub fn remote_access_set(
    app: tauri::AppHandle,
    enabled: bool,
    reset: Option<bool>,
) -> Result<serde_json::Value, String> {
    let mut c = read_cfg();
    // 从未生成过 token（首次开启）或显式重置：换新
    if (enabled && c.token.is_empty()) || reset.unwrap_or(false) {
        c.token = gen_token();
    }
    c.enabled = enabled;
    write_cfg(&c);
    #[cfg(desktop)]
    {
        if enabled {
            crate::http_remote::spawn_remote(app);
        } else {
            crate::http_remote::stop_remote();
        }
    }
    let _ = app;
    Ok(serde_json::json!({
        "enabled": c.enabled,
        "token": c.token,
        "port": crate::http_remote::remote_port(),
        "ssePort": crate::http_remote::sse_port(),
        "lanIp": lan_ip().unwrap_or_default(),
    }))
}

#[cfg(test)]
mod tests {
    use super::lan_ip;

    /// 真机行为验证：TUN 环境下必须返回物理口私网地址（198.18.0.1 假地址是
    /// 2026-10-12 修复前的实锤故障形态）。本机若恰好无局域网（离线）则跳过。
    #[test]
    fn lan_ip_not_tun_fake() {
        if let Some(ip) = lan_ip() {
            assert!(!ip.starts_with("198.18."), "lan_ip 被 TUN 污染: {ip}");
            assert!(
                ip.starts_with("192.168.") || ip.starts_with("10.") || ip.starts_with("172."),
                "非私网地址: {ip}"
            );
        }
    }
}
