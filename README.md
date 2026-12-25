# CCHive

多设备 Claude Code 会话管理/派发中枢。Tauri 2 应用：macOS 桌面端为主体，Android WebView 版复用同一套前端作远程客户端；数据逻辑全部在 Rust 侧，前端只做渲染。

围绕 `claude` CLI 的无头 stream-json 协议构建——会话浏览、消息收发、权限审批、多设备任务派发、会话委托/回拉，全部走同一套实证过的协议层。

> 本仓库是**脱敏后的公开快照**（独立历史，不含开发历史）：内部文档、部署脚本和服务端组件不在其中，中转地址是占位符。

## 功能概览

- **订阅制侧栏**：默认为空，`+` 订阅项目目录（浏览全部已知项目 → 勾选要显示的会话），或粘贴任意含会话 ID 的文本批量导入。侧栏秒开——启动只读磁盘 meta 快照，点开才加载会话重内容。
- **点击即读**：直接解析 `~/.claude/projects` 下的 jsonl 渲染聊天记录，不依赖 claude CLI 是否在跑。展示当前活跃分支（从最后的 leaf 沿 `parentUuid` 回溯），支持 markdown、thinking、tool_use/tool_result 折叠块、命令条居中渲染。
- **生成态管理**：发消息即按需拉起 `claude -p --output-format stream-json` 子进程（stdin 写消息、stdout 逐行事件转发 UI）；权限请求转发为 UI 卡片（Allow/Deny 回写控制帧）；优雅中断优先 interrupt 控制帧；5 分钟无活动自动休眠回收。生成中可直插 stdin 插话（steering）。
- **多设备派发**：Mac 侧把任务投到远端设备（服务器上的 `cchive-agent`）执行，侧栏混排显示远端会话；支持会话委托（jsonl+memory 跨设备传输）、环境同步、路径映射。外部系统可经 dispatch API 一键无头起任务（Mac 在线投 Mac，离线落远端）。
- **Android 远程客户端**：claude CLI 与会话数据都在 Mac，手机经局域网（HTTP op + SSE 事件桥）或公网中转连接桌面端，复用桌面同款 UI（单栏导航适配）。
- **MCP 操作入口**：内置 `cchive-mcp`（热加载架构），Agent 经 MCP 工具直接操作应用——列会话、发消息、派发任务、读记录，与 UI 共用同一套 Rust 逻辑与进程状态。
- **应用内更新**：桌面走 Tauri updater（manifest 挂 `cchive.instantdb.pro/updates/latest.json`）；Android 无官方 updater，走自制 manifest + APK 安装器链路。
- **中英双语**：字典按域分文件（`src/i18n/locales/{zh,en}/`），glob 自动聚合，`localStorage` 偏好 + storage 事件跨窗跟随。
- **其他**：全局搜索（⌘K，含会话 ID 检索）、集成终端（PTY）、托盘、开机自启、断连手机通知、空会话识别清理。

## 快速开始

### 环境要求

- Node.js ≥ 20，pnpm ≥ 10
- Rust stable（rustup）+ Xcode Command Line Tools（macOS）
- `claude` CLI 在 PATH 或常见位置（Homebrew / `~/.local/bin` / nvm / volta；也可用 `CCHIVE_CLAUDE` 环境变量指定）
- Android 构建（可选）：JDK 17、Android SDK（platform 36 / build-tools）、NDK、`rustup target add aarch64-linux-android`

`@unified-service/i18n` 以 workspace 包收在 `packages/i18n`。`unified-realtime` crate 来自维护者的私有 registry，不在本仓库里：公开快照可以构建前端和 MCP，Tauri 应用需要自备这个 crate。

### 安装

```sh
pnpm install          # 前端依赖（自动构建 packages/i18n 的时机见 dev/build 脚本）
cd mcp && npm install # 可选：MCP server 子项目依赖（独立 npm 项目）
```

### 运行与构建

```sh
pnpm tauri dev        # 桌面开发（弹窗，端口 1420）
pnpm tauri build      # 桌面打包 .app
cargo test            # Rust 单测（在 src-tauri/ 下跑；对真实 jsonl 验证主线回溯等）

# Android（详见 ANDROID.md）
ANDROID_HOME=~/android-sdk NDK_HOME=~/android-sdk/ndk/27.2.12479018 \
JAVA_HOME=~/.jdks/jdk-17.0.20.1+1/Contents/Home \
npm run tauri android build   # 产物 universal release APK
```

### 接入 MCP（可选）

```sh
claude mcp add cchive -- node <仓库路径>/mcp/index.mjs
```

MCP 与应用本体经 localhost HTTP 通信（端口写在 `~/.cache/cchive/port`），不依赖应用是否前台。

## 架构说明

```
src/                前端（React 19 + Tailwind v4，shadcn base-luma 风格）
  App.tsx             状态容器：事件路由、乐观渲染、会话切换
  components/         Sidebar / ChatView / SettingsDialog / Overlays …
  lib/ipc.ts          双后端适配层：桌面走 Tauri invoke/listen，远程走 HTTP+SSE
  i18n/               i18n 业务壳 + 字典文件（通用实现在 packages/i18n）

src-tauri/          桌面与移动壳（数据逻辑全在这）
  src/                Rust 全部业务：sessions/subs（扫描/订阅/侧栏组装）、
                      ccproc（claude 子进程生命周期与休眠回收）、chatlog
                      （jsonl 解析/主线回溯）、devices/remote_route（多设备
                      注册与派发）、http_remote（远程 op 白名单分发）、
                      delegate/recall（会话委托/回拉）等
  gen/android/        Android WebView 壳（与桌面同一前端）

packages/i18n       轻量通用 i18n 包（字典注入/检测链/跨窗广播/React 绑定）

mcp/                cchive-mcp：Agent 的 MCP 操作入口（index.mjs 稳定层 +
                    tools.mjs 热加载活跃层，独立 npm 子项目）

（部署侧组件——远端 agent、relay / update Worker、发版与设备引导脚本——不在公开快照里。）

```

架构原则：**性能与数据逻辑全部下沉 Rust**——jsonl 扫描解析、主线回溯、订阅组装、流事件转换都在 `src-tauri`，前端只做渲染；跨域出网走 Rust `http_json`（WebView fetch 受 CORS/后台冻结双重限制）。

## 开发规范

- Android 构建细节见 [ANDROID.md](ANDROID.md)
