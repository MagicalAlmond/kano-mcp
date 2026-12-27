# Kano MCP 连接（DeepSeek Harness bundle）

本 bundle 为 DeepSeek Harness 增加一条指向 `kano-mcp`（stdio）的 MCP 连接。

- 服务器：`server.mjs`（Node.js ≥22，无第三方依赖）
- 后端：Kano 的 `kano-go` JSON-RPC（默认 `http://127.0.0.1:9527/rpc`）
- 连接名：`kano` → 工具名前缀 `mcp__kano__*`

## 前提

1. Kano 正在运行（`GET http://127.0.0.1:9527/health` 应返回 `status: ok`）。
2. 已安装 Node.js ≥22。
3. 已配置至少一个 Kano 应用（`kano_list_apps` 会读取 `~/.kano/client/settings.json`）。

## 安装前

把 `cordis.patch.yml` 中的 `<NODE_EXE_PATH>` 与 `<KANO_MCP_DIR>` 换成实际绝对路径后，
再通过 DSH 的 bundle 安装流程安装 `dsh-bundle/` 目录。

## 工具

详见仓库根目录的 [README](../README.md)。

## 故障排查

- 工具报 `Cannot reach Kano backend at http://127.0.0.1:9527` → 启动 Kano。
- 工具未出现 → 检查该 connection 是否已启用，或重启会话。
- 写工具返回 `blocked` → 检查 bundle 的 `KANO_MCP_ALLOW_WRITE` 是否为 `1`。
