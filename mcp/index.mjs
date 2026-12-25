// 兼容旧注册入口（历史配置：claude mcp add cchive -- node .../mcp/index.mjs）。
// 新入口是包内 dist/index.js（npm bin: cchive-mcp）。这里转发到构建产物，
// 保留老配置无需改 ~/.claude.json。
import "./dist/index.js";
