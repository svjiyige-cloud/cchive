//! mobile 下 tray 空壳（原 lib.rs 内联块挪出）：菜单栏图标是桌面专属
//! （tray-icon 不支持 Android），mobile 给同名空壳，ccproc/watcher 里的
//! tray::refresh 调用点无需条件编译
use crate::ccproc::Procs;
use tauri::AppHandle;

pub fn setup(_app: &AppHandle) -> tauri::Result<()> {
    Ok(())
}

pub async fn refresh(_app: &AppHandle, _procs: &Procs) {}
