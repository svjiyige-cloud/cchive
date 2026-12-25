//! 跨平台用户主目录（2026-11-02 Windows 端适配）。
//!
//! **Windows 默认没有 `HOME` 环境变量**（只有 `USERPROFILE`）——此前全仓
//! 26 处 `std::env::var("HOME")` 在 Windows 上会静默拿到空值，`.claude` /
//! `.cache` 全部落到进程 cwd。统一收敛到本模块：HOME 优先（macOS/Linux，
//! 显式设置仍生效），回退 USERPROFILE（Windows 恒存在）。
//! 目录结构不做 Windows 特化（不搬 AppData）——与 collector 同配方：
//! `$USERPROFILE/.claude` 直接顶替 `$HOME/.claude`，cc 在 Windows 上同样
//! 读 `%USERPROFILE%\.claude\projects`，路径天然对齐。

use std::path::PathBuf;

/// 用户主目录：HOME → USERPROFILE，都没有时空 PathBuf（极端场景，
/// 调用点 join 出相对路径，行为与原 `unwrap_or_default()` 一致）
pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// home_dir 的 String 形态（多数调用点拿 String 拼 join）
pub fn home_str() -> String {
    home_dir().to_string_lossy().into_owned()
}

/// 展开 `~` / `~/rest` 前缀（用户输入的目录配置可能带波浪号）；
/// 其余原样返回。termwin / newproj 的展开逻辑共用（原两处同款实现）
pub fn expand_tilde(p: &str) -> PathBuf {
    if p == "~" {
        return home_dir();
    }
    if let Some(rest) = p.strip_prefix("~/") {
        return home_dir().join(rest);
    }
    PathBuf::from(p)
}
