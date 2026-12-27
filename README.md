# kano-mcp

一个零依赖的 stdio [Model Context Protocol](https://modelcontextprotocol.io/) 服务器，让 AI Agent 通过 MCP 读取和操作 Kano（kano-go 后端）中的状态：应用、进程、GPU、Python 环境、文件系统、模型缓存等。

![Node.js ≥22](https://img.shields.io/badge/Node.js-%E2%89%A522-339933)
![MCP stdio](https://img.shields.io/badge/MCP-stdio-blue)
![Dependencies 0](https://img.shields.io/badge/dependencies-0-success)

## 目录

- [特性](#特性)
- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [配置](#配置)
- [工具列表](#工具列表)
- [安全模型](#安全模型)
- [目录结构](#目录结构)
- [开发与测试](#开发与测试)
- [设计说明](#设计说明)
- [故障排查](#故障排查)
- [License](#license)

## 特性

- **零第三方依赖** — 仅使用 Node.js 内置模块；Node.js ≥22 即可运行。
- **标准 MCP stdio 传输** — 通过 stdin/stdout 收发 newline-delimited JSON-RPC 2.0。
- **30 个工具** — 23 个只读工具 + 7 个受控写工具。
- **只读优先** — 只读工具随时可用；写工具被两层门禁保护（环境变量开关 + `apply: true`）。
- **直观的干跑预览** — 写工具不带 `apply: true` 时只返回 `dry_run` 预览，不执行任何操作。
- **无额外服务** — 直接与 Kano 的本地 `kano-go` JSON-RPC（默认 `http://127.0.0.1:9527`）通信。

## 环境要求

- [Node.js](https://nodejs.org/) ≥ 22
- 已安装并运行的 Kano 客户端（其 `kano-go` 后端默认监听 `http://127.0.0.1:9527`）

## 快速开始

```bash
git clone https://github.com/<owner>/kano-mcp.git
cd kano-mcp
node server.mjs
```

`server.mjs` 从 stdin 读取一行一条的 MCP JSON-RPC 消息，并把响应写到 stdout；日志只写 stderr。

在 MCP 客户端中配置（`command` 和 `args` 按实际路径替换）：

```json
{
  "mcpServers": {
    "kano": {
      "command": "node",
      "args": ["/path/to/kano-mcp/server.mjs"],
      "env": {
        "KANO_URL": "http://127.0.0.1:9527"
      }
    }
  }
}
```

可选：仓库附带 DeepSeek Harness（DSH）用的配置型 bundle：`dsh-bundle/`。安装前把 `dsh-bundle/cordis.patch.yml` 中的 `<NODE_EXE_PATH>`、`<KANO_MCP_DIR>` 换成自己的路径即可。

## 配置

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `KANO_URL` | `http://127.0.0.1:9527` | `kano-go` 后端地址（`/rpc` 与 `/health` 基于该地址） |
| `KANO_TIMEOUT_MS` | `60000` | 单次 RPC 超时（毫秒） |
| `KANO_MCP_MAX_TEXT` | `120000` | 单条工具结果文本的最大字符数（超出会截断并标注） |
| `KANO_MCP_ALLOW_WRITE` | `0` | 写工具总开关；必须为 `1` 才允许写，否则返回 `blocked` |
| `KANO_MCP_ALLOW_RAW_PRIVATE` | `0` | 设为 `1` 才允许 `kano_rpc` 调白名单外的方法（不建议） |

## 工具列表

### 只读工具（23）

`kano_health`、`kano_list_apps`、`kano_system_info`、`kano_gpus`、`kano_activity`、
`kano_list_processes`、`kano_process_status`、`kano_process_logs`、`kano_process_usage`、
`kano_python_info`、`kano_python_list_packages`、`kano_python_runtime_facts`、`kano_fs_list`、
`kano_fs_stat`、`kano_fs_read_text`、`kano_models_cache`、`kano_download_list`、`kano_tcp_port_info`、
`kano_host_capabilities`、`kano_launch_host_info`、`kano_git_info`、`kano_list_rpc_methods`、
`kano_rpc`（只读白名单逃生口）。

### 写工具（7，受两层门禁保护）

`kano_process_start`、`kano_process_stop`、`kano_process_remove`、`kano_fs_write_text`、
`kano_fs_mkdir`、`kano_fs_rename`、`kano_shell_open_folder`。

写工具规则：

1. 环境变量 `KANO_MCP_ALLOW_WRITE` 必须为 `1`，否则返回 `blocked` 对象（`isError: false`）。
2. 调用必须带 `apply: true`；不带时只返回 `{ dry_run: true, action, payload, note }` 预览。
3. 带 `apply: true` 才真正 `POST /rpc`。

`kano_rpc` 默认只接受 `kano_list_rpc_methods` 返回的只读白名单；调 `process.stop` 等写方法会被拒绝，并提示使用对应工具。

### 工具 → kano-go 方法 → 参数

| 工具 | kano-go 方法 | 关键参数 |
|---|---|---|
| `kano_health` | `GET /health` | — |
| `kano_list_apps` | 读取 `~/.kano/client/settings.json` | — |
| `kano_system_info` | `system.getInfo` | — |
| `kano_gpus` | `system.getGPUs` | — |
| `kano_activity` | `system.getActivity` | — |
| `kano_list_processes` | `process.list` | — |
| `kano_process_status` | `process.getStatus` | `{id}` 或 `{name}` |
| `kano_process_logs` | `process.getLogs` | `{id}`, `limit`（本地截尾） |
| `kano_process_usage` | `process.getUsage` | `{id}` |
| `kano_python_info` | `python.getInfo` | `{path}`（默认用设置里第一个应用的 pythonPath） |
| `kano_python_list_packages` | `python.listPackages` | `{path}`, `query`（本地过滤） |
| `kano_python_runtime_facts` | `python.getRuntimeFacts` | `{path}` |
| `kano_fs_list` / `kano_fs_stat` / `kano_fs_read_text` | `fs.listDir` / `fs.stat` / `fs.readTextFile` | `{path}` |
| `kano_models_cache` | `models.getCache` | `{app_id?, category?}` |
| `kano_download_list` | `download.list` | — |
| `kano_tcp_port_info` | `system.getTCPPortInfo` | `{port}` |
| `kano_host_capabilities` | `system.getHostCapabilities` | — |
| `kano_launch_host_info` | `system.getLaunchHostInfo` | — |
| `kano_git_info` | `git.getRepoInfo` | `{path}` |
| `kano_rpc` | 任意白名单只读方法 | `{method, params?}` |
| `kano_process_start` | `process.start` | `{name, command, args?, working_dir?, environment?, inherit_env?}` |
| `kano_process_stop` / `kano_process_remove` | `process.stop` / `process.remove` | `{id\|name, force?}` |
| `kano_fs_write_text` / `kano_fs_mkdir` / `kano_fs_rename` | `fs.writeFile` / `fs.mkdir` / `fs.rename` | 对应路径参数 |
| `kano_shell_open_folder` | `shell.openFolder` | `{path}` |

## 安全模型

- **只读工具**始终可用。
- **写工具**必须同时满足：`KANO_MCP_ALLOW_WRITE=1` 且调用参数带 `apply: true`；否则只会得到干跑预览。
- `kano_rpc` 默认只是只读白名单的逃生口；只有显式设置 `KANO_MCP_ALLOW_RAW_PRIVATE=1` 才会放开（不建议）。
- `kano-go` 后端无鉴权、只监听 loopback（`127.0.0.1:9527`），请勿把该端口暴露到公网。
- 读取 `settings.json` 时只返回白名单字段（`id`、`name`、`pluginId`、`path`、`pythonPath`、`params`、`skipLaunchDependencyPrep`、`order`、`createdAt`、`activePreset`、`pythonPackageIndex`）。

## 目录结构

```text
kano-mcp/
├── server.mjs          # MCP stdio 服务器（NDJSON JSON-RPC 2.0：initialize / tools/list / tools/call）
├── package.json        # 包元数据（Node ≥22, type: module）
├── dsh-bundle/         # DeepSeek Harness 配置型连接 bundle（可选）
├── test/
│   └── smoke.mjs       # 子进程端到端冒烟测试（需要 Kano 正在运行）
└── README.md
```

## 开发与测试

```bash
# 语法检查
node --check server.mjs

# 端到端冒烟（需要 Kano 后端在线，并已配置 ComfyUI）
npm test
```

`npm test` 会启动 `server.mjs` 作为子进程，验证 `initialize`、`tools/list`（30 个工具）、`kano_health` 与 `kano_list_apps`。

### 协议细节

- 传输：stdio 上的 newline-delimited JSON-RPC 2.0（每行一条消息）。
- `initialize` 会回传客户端请求的 `protocolVersion`（若在支持列表中），否则回 `2025-06-18`。
- 支持列表：`2025-06-18` / `2025-03-26` / `2024-11-05` / `2024-10-07`。
- 不提供 HTTP transport、resources 或 prompts（`resources/list` 返回 `[]`）。
- 宿主可能给工具名加前缀，例如 DeepSeek Harness 中是 `mcp__kano__kano_health`。
- stdin 关闭后，服务器会等待挂起请求处理完再退出。

## 设计说明

- `kano-go` 的 JSON-RPC 2.0 端点：`POST http://127.0.0.1:9527/rpc`，请求 `{ jsonrpc: "2.0", id, method, params }`，响应 `{ jsonrpc: "2.0", id, result }` 或 `{ error: { code, message, data } }`。
- 默认后端地址来自 kano-go 的本地端口；可用 `KANO_URL` 覆盖。
- 不依赖 `@modelcontextprotocol/sdk`：Node ≥22 内置的 `fetch` 与标准 IO 已足够。
- 文件读取默认上限 120000 字符；超出会截断并标注。
- 若 Kano 没运行，只读工具返回 `isError: true` 文本 `Cannot reach Kano backend ...`；启动 Kano 即可，不需要重新配置连接。

## 故障排查

| 现象 | 处理 |
|---|---|
| 工具返回 `Cannot reach Kano backend at http://127.0.0.1:9527` | Kano 未启动，或 `KANO_URL` 不对 |
| 工具列表里没有 `kano_*` | 检查 MCP 客户端配置的 `command` / `args` 是否正确 |
| 写工具返回 `blocked` | 检查环境变量 `KANO_MCP_ALLOW_WRITE=1` |
| 写工具只返回 `dry_run` | 确认调用参数带了 `apply: true` |

## License

[MIT](LICENSE)
