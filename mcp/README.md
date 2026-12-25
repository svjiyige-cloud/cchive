# @unified-service/cchive-mcp

CCHive（Claude Code 会话浏览器）的 MCP server：会话浏览/检索、发消息、多设备任务派发与远程跟进、手机通知。与桌面 CCHive 共用同一套 Rust 协议层（本机回环 HTTP，端口文件 `~/.cache/cchive/port`）。

## 安装

推荐：CCHive 桌面 → 设置 → **MCP** → 「安装 MCP」（自动探测 node/claude、下载自包含包、注册 `claude mcp add cchive`）。

命令行等价：

```sh
npm i -g @unified-service/cchive-mcp --registry https://npm.example.invalid
claude mcp add cchive --scope user -- cchive-mcp
```

或直接用自更新通道的固定入口（先由桌面安装过一次）：

```sh
claude mcp add cchive --scope user -- node ~/.local/share/cchive/mcp/current/dist/index.js
```

安装后重进 Claude Code（或在 `/mcp` 重连 cchive）即可用。MCP 自身会自更新：启动 15s 后检查一次，之后每 30 分钟检查；发现新版下载并热替换，正在跑的会话立即生效。

## 架构

```
src/index.ts      稳定层：MCP stdio / ctx / reload 本体 / 自更新指针加载
src/loader.ts     活跃层入口：注入 api 通道、注册工具、挂自更新循环
src/core.ts       工具共享内核（渲染 helper、派发 sid 轮询）
src/tools/*.ts    业务工具（sessions / devices / misc）
src/http.ts       CCHive 本机回环 HTTP 通道
src/updater.ts    自更新（manifest 检查 → 下载 → 解压 → 热替换）
```

- **稳定层不静态 import 业务模块**；改动 `src/` 任意文件后调 MCP 的 `reload` 工具，同会话生效（仓库形态用 tsc 编译到 `dist/hot/<时间戳>/` 整图热替换）。
- 包安装/自更新形态没有 tsc，`reload` 会重载当前 `dist` 产物。

## 发布

```sh
# 1. 先 bump mcp/package.json 的 version 并提交
# 2. 仓库根 .env 需要 COS_SECRET_ID / COS_SECRET_KEY / UPDATE_TOKEN
bash mcp/scripts/publish.sh
```

`publish.sh` 做两件事：

1. `tsc` 构建 → `npm publish` 到私服 `https://npm.example.invalid`（`files` 含 `src` + `dist`）
2. `pack-release.mjs` 打 **esbuild 自包含 tarball**（依赖内嵌、无 node_modules）→ 传 COS `cchive/mcp/<version>.tgz` → PUT `https://cchive.instantdb.pro/mcp/latest.json`

自更新检查到 manifest 里的新版后下载 tarball，解压到 `~/.local/share/cchive/mcp/<version>/` 并整图热替换。

## 调试

```sh
npm run build
npm run smoke          # stdio 握手 + 工具列表 + reload（有运行中的 CCHive 时附带一次 list_sessions）
npm run test:selfupdate # 本地假 manifest + 假 9.9.9，验证检查→下载→解压→热替换→自激励闸
CCHIVE_MCP_MANIFEST=http://127.0.0.1:8080/mcp/latest.json   # 覆盖 manifest 端点
CCHIVE_MCP_CHECK_DELAY_MS=1500 CCHIVE_MCP_CHECK_INTERVAL_MS=60000  # 调试节奏
CCHIVE_PORT_FILE=port-dev   # ui_eval 连 tauri dev 实例（工具内 target:"dev" 同效）
```

设计细节与发布通道选择理由见仓库 `docs/mcp-self-update.md`。

## Agent 与执行设备

`create_session` 与 `dispatch_task` 支持可选的 `agent`、`model` 和 `effort`。例如 `{"cwd":"/Users/me/projects/demo","text":"检查构建","device":"mac","agent":"codex","model":"gpt-6.3-astra","effort":"high"}` 可用于 `dispatch_task`。Codex 只在已登录的本机 Mac 执行。远端只允许运行 Claude Code。
