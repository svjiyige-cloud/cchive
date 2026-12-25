//! 原子窗口 frame 设置：一次调用同时改「左缘位置＋宽度」（macOS NSWindow
//! setFrame）。侧栏收起要求「从左往右收、右缘（会话区）不动」，此前前端
//! setPosition＋setSize 是两次独立窗口操作，中间有一帧中间态（右缘先外扩
//! 再回位）；最大化场景还要先 unmaximize（系统恢复动画）再叠两跳——用户
//! 实锤「一闪一闪」（2026-12-13）。setFrame:display:animate:NO 一帧到位，
//! zoomed 状态随 frame 改变自动解除，最大化场景也无需先 unmaximize。
//!
//! 参数口径：x＝外框左缘（Tauri logical；AppKit 水平坐标与 Tauri 同向同
//! 原点，直接使用），w＝内容内宽（与前端 setSize 同口径，内部换算外框）。
//! y 与外框高沿用当前 frame——收起/展开高度不变，AppKit y 是底缘、高度
//! 不动则顶底都不动，无需做坐标系翻转。

use tauri::WebviewWindow;

#[tauri::command]
pub fn set_window_frame(window: WebviewWindow, x: f64, w: f64) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::NSWindow;

        let ptr = window.ns_window().map_err(|e| e.to_string())?;
        let ns_win: &NSWindow = unsafe { &*(ptr as *mut NSWindow) };
        let frame = ns_win.frame();
        // 外框与内容区的横向 chrome 差（titleBarStyle Overlay 无装饰窗口
        // ≈0，保险换算保证右缘语义精确）
        let content = ns_win.contentRectForFrameRect(frame);
        let chrome_w = frame.size.width - content.size.width;
        let new_frame = objc2_foundation::NSRect::new(
            objc2_foundation::NSPoint::new(x, frame.origin.y),
            objc2_foundation::NSSize::new(w + chrome_w, frame.size.height),
        );
        // 一帧到位（display:YES 立即重绘）。动画由前端 rAF 分步驱动（每帧一
        // 次本 command，缓动插值）——NSWindow setFrame:animate:YES 与
        // NSAnimationContext+animator 在 wry 窗口上实测均被跳过不动画
        // （CGWindowList 合成器真值两态直达，2026-12-13），分步是唯一可靠
        // 的平滑路径；每步绝对设置无累积误差，右缘全程不动
        ns_win.setFrame_display_animate(new_frame, true, false);
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, x, w);
        Err("set_window_frame: 仅 macOS 实现；其他平台前端回退 setPosition+setSize".into())
    }
}
