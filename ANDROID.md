# CCHive Android 客户端

Android 形态是**远程客户端**：claude CLI 与会话数据都在 Mac 上，手机通过局域网连接桌面端（HTTP op 协议＋SSE 事件桥），复用同一套 React UI（单栏导航适配）。

## 架构

```
手机（CCHive Android，Tauri 2 webview）
  ├─ op 调用：POST http://<mac>:17883/  ｛op, args｝＋Bearer token   （http_remote.rs 白名单分发）
  └─ 事件流：GET  http://<mac>:17884/events?token=…                 （独立 listener，每帧 flush）
                └─ 桥接桌面 Tauri 事件（cc://evt／proc_changed／…），前端 listen 逻辑与桌面完全同构
```

- 前端入口 `src/lib/ipc.ts`：`call()`／`sub()` 双后端适配层——桌面走 Tauri invoke/listen，远程走 HTTP＋SSE，业务组件零感知。
- Rust 侧桌面专属代码（tray／菜单／watcher／MCP 回环 server）用 `#[cfg(desktop)]` 隔离；mobile 下 setup 只留通知权限与 state 骨架。
- 配对 token 存 Mac 的 `~/.claude/cchive-remote.json`（设置 → 远程访问，可重置）；手机侧连接配置存 localStorage。

## 桌面端（Mac）开启远程访问

设置菜单 → 「远程访问（手机客户端）」→ 允许手机连接。显示 `IP:端口` 与 token，手机按此配对。

## 构建

依赖：JDK 17、Android SDK（platform 36／build-tools）、NDK、Rust android targets（`rustup target add aarch64-linux-android`）。

```bash
export JAVA_HOME=<jdk17>
export ANDROID_HOME=<sdk>

# Debug APK（arm64）
npx tauri android build --apk --target aarch64 --debug
# 产物：src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk

# 安装
adb install -r <apk>

# 开发热更（手机连 USB，Mac 与手机同网）
npx tauri android dev
```

## 双端不回归验证

```bash
cargo check                                    # macOS
cargo check --target aarch64-linux-android     # Android
npm run build                                  # 前端（含行数守卫）
```
