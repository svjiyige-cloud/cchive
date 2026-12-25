//! rtclient 真实服务冒烟——`cargo run --example rt_smoke`。
//!
//! 凭据从 `src-tauri/.rt-smoke.env` 读（RT_URL/RT_APP/RT_KEY，已 gitignore；
//! app `rt-client-test` 动态注册在 api.instantdb.pro，冒烟专用可反复写）。
//!
//! 验证链路：连接（root key 当票）→ 订阅 init → transact（mid ack）→
//! update-d 增量推送 → presence 房间 join/publish/peers。断线重连续传
//! （resume-ok/resume-batch）属长跑行为，真机使用中验证。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use unified_realtime::{proto::TxOp, RtConfig};
use serde_json::json;

fn load_env() -> (String, String, String) {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/.rt-smoke.env");
    let raw = std::fs::read_to_string(path).expect("缺 .rt-smoke.env（见 example 头注释）");
    let mut map = std::collections::HashMap::new();
    for line in raw.lines() {
        if let Some((k, v)) = line.split_once('=') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    (
        map.get("RT_URL")
            .cloned()
            .unwrap_or_else(|| "https://api.instantdb.pro".into()),
        map.get("RT_APP")
            .cloned()
            .unwrap_or_else(|| "rt-client-test".into()),
        map.expect_key(),
    )
}

trait GetKey {
    fn expect_key(&self) -> String;
}
impl GetKey for std::collections::HashMap<String, String> {
    fn expect_key(&self) -> String {
        self.get("RT_KEY").cloned().expect("缺 RT_KEY")
    }
}

#[tokio::main]
async fn main() {
    let (url, app, key) = load_env();
    println!("[smoke] 连接 {url} app={app}");

    let got_init = Arc::new(AtomicBool::new(false));
    let got_delta = Arc::new(AtomicBool::new(false));
    let got_acked = Arc::new(AtomicBool::new(false));

    let handle = unified_realtime::spawn(RtConfig {
        url: url.clone(),
        app: app.clone(),
        ticket: key.clone(),
        on_status: Some(Box::new(|s| println!("[smoke] status → {s}"))),
        on_error: Some(Box::new(|c, e| println!("[smoke] error {c}: {e}"))),
    });

    let sid = handle.subscribe(
        json!({"smoke": {}}),
        Box::new({
            let got_init = got_init.clone();
            let got_delta = got_delta.clone();
            move |data| {
                let rows = &data["smoke"];
                let n = rows.as_array().map(|a| a.len()).unwrap_or(0);
                if !got_delta.load(Ordering::Relaxed) && n > 0 {
                    println!("[smoke] 数据到达（{n} 行）：{rows}");
                } else {
                    println!("[smoke] 快照（{n} 行）");
                }
                if !got_init.load(Ordering::Relaxed) {
                    got_init.store(true, Ordering::Relaxed);
                }
            }
        }),
    );
    println!("[smoke] 已订阅 smoke（sid={sid}），等 init…");

    // init 到达后写两行（create + update 同一事务），验证 mid ack 与增量推送
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis();
    let id1 = format!("smoke-rs-{stamp}-1");
    let id2 = format!("smoke-rs-{stamp}-2");
    println!("[smoke] transact：create ×2 + update t1.n=99");
    let ops = vec![
        TxOp::Create {
            entity: "smoke".into(),
            id: id1.clone(),
            data: json!({"name": "rust-1", "n": 1}),
        },
        TxOp::Create {
            entity: "smoke".into(),
            id: id2.clone(),
            data: json!({"name": "rust-2", "n": 2}),
        },
        TxOp::Update {
            entity: "smoke".into(),
            id: id1.clone(),
            data: json!({"n": 99}),
            delete_fields: None,
        },
    ];
    match handle.transact(ops).await {
        Ok(()) => {
            println!("[smoke] ✓ mutate-ok（mid ack）");
            got_acked.store(true, Ordering::Relaxed);
        }
        Err(e) => println!("[smoke] ✗ mutate 失败：{e}"),
    }

    // 增量应在 1-2s 内到达（update-d）
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    if let Some(cached) = handle.cached(sid) {
        let rows = &cached["smoke"];
        let hit1 = rows
            .as_array()
            .map(|a| a.iter().any(|r| r["id"] == json!(id1) && r["n"] == 99));
        if hit1 == Some(true) {
            println!("[smoke] ✓ 增量已合并（t1.n=99 可见）");
            got_delta.store(true, Ordering::Relaxed);
        }
    }

    // presence：join + publish + peers 回读
    let peers_seen = Arc::new(AtomicBool::new(false));
    let presence = unified_realtime::spawn_presence(
        &url,
        &app,
        "smoke:test-rs",
        json!({"who": "rust-client"}),
        Box::new({
            let peers_seen = peers_seen.clone();
            move |peers| {
                let n = peers.as_object().map(|o| o.len()).unwrap_or(0);
                println!("[smoke] presence peers（{n}）：{peers}");
                peers_seen.store(true, Ordering::Relaxed);
            }
        }),
    );
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    presence.publish(json!({"who": "rust-client", "phase": "post-transact"}));

    // 收尾：清掉冒烟行（delete t1/t2），保持表干净
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    let _ = handle
        .transact(vec![
            TxOp::Delete {
                entity: "smoke".into(),
                id: id1,
            },
            TxOp::Delete {
                entity: "smoke".into(),
                id: id2,
            },
        ])
        .await;
    println!("[smoke] 冒烟行已清理");

    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    presence.leave();
    handle.close();

    let ok = got_init.load(Ordering::Relaxed)
        && got_delta.load(Ordering::Relaxed)
        && got_acked.load(Ordering::Relaxed)
        && peers_seen.load(Ordering::Relaxed);
    println!(
        "\n[smoke] 结果：init={} delta={} mutate-ack={} presence={} → {}",
        got_init.load(Ordering::Relaxed),
        got_delta.load(Ordering::Relaxed),
        got_acked.load(Ordering::Relaxed),
        peers_seen.load(Ordering::Relaxed),
        if ok {
            "✅ 全链路通过"
        } else {
            "❌ 有未通过项"
        }
    );
    std::process::exit(if ok { 0 } else { 1 });
}
