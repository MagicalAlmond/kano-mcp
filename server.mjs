#!/usr/bin/env node
/**
 * kano-mcp — a zero-dependency MCP (stdio) server for the local Kano backend.
 *
 * Transport: newline-delimited JSON-RPC 2.0 over stdin/stdout (MCP stdio).
 * Backend:   kano-go JSON-RPC at POST http://127.0.0.1:9527/rpc
 *            (protocolVersion 2, health at GET /health).
 *
 * Security model: read-only tools are always available. The handful of
 * mutating tools are gated: KANO_MCP_ALLOW_WRITE must be "1" AND the caller
 * must pass apply:true (without it you get a dry-run preview only).
 * kano_rpc only accepts methods from the read-only allowlist.
 */

import { readFile, stat as fsStat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const VERSION = "1.0.0";
const KANO_URL = (process.env.KANO_URL || "http://127.0.0.1:9527").replace(/\/+$/, "");
const RPC_URL = `${KANO_URL}/rpc`;
const HEALTH_URL = `${KANO_URL}/health`;
const RPC_TIMEOUT_MS = Number(process.env.KANO_TIMEOUT_MS || 60000);
const MAX_TEXT = Number(process.env.KANO_MCP_MAX_TEXT || 120000);
const ALLOW_WRITE = process.env.KANO_MCP_ALLOW_WRITE === "1";
const ALLOW_RAW_PRIVATE = process.env.KANO_MCP_ALLOW_RAW_PRIVATE === "1";

let rpcSeq = 0;

class KanoRpcError extends Error {
  constructor(message, code, data) {
    super(message);
    this.name = "KanoRpcError";
    this.code = code;
    this.data = data;
  }
}

/** Call one kano-go JSON-RPC method (POST /rpc). Returns `result`. */
async function rpc(method, params = {}) {
  const id = ++rpcSeq;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), RPC_TIMEOUT_MS);
  let res;
  let raw;
  try {
    res = await fetch(RPC_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: ac.signal,
    });
    raw = await res.text();
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(`Kano RPC timeout after ${RPC_TIMEOUT_MS} ms: ${method}`);
    }
    const cause = err && err.cause ? err.cause : err;
    const code = cause && (cause.code || cause.errno) ? cause.code || cause.errno : "";
    throw new Error(
      `Cannot reach Kano backend at ${KANO_URL} (${method}): ${cause && cause.message ? cause.message : String(err)}${code ? ` [${code}]` : ""}. Is Kano running?`,
    );
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new Error(`Kano RPC HTTP ${res.status} for ${method}: ${raw.slice(0, 500)}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error(`Kano RPC returned non-JSON for ${method}: ${raw.slice(0, 300)}`);
  }
  if (data && data.error) {
    const e = data.error;
    throw new KanoRpcError(
      `Kano RPC ${method} failed (${e.code}): ${e.message}${e.data !== undefined ? ` — ${JSON.stringify(e.data)}` : ""}`,
      e.code,
      e.data,
    );
  }
  return data ? data.result : undefined;
}

async function kanoHealth() {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.min(RPC_TIMEOUT_MS, 10000));
  try {
    const res = await fetch(HEALTH_URL, { signal: ac.signal });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* keep text */ }
    return { url: HEALTH_URL, status: res.status, ok: res.ok, body: json ?? text };
  } catch (err) {
    return { url: HEALTH_URL, ok: false, error: String(err && err.message ? err.message : err) };
  } finally {
    clearTimeout(timer);
  }
}

const SETTINGS_PATH = path.join(os.homedir(), ".kano", "client", "settings.json");

async function loadSettings() {
  try {
    const raw = await readFile(SETTINGS_PATH, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function sanitizeApp(app) {
  const keep = ["id", "name", "pluginId", "path", "pythonPath", "params", "skipLaunchDependencyPrep",
    "order", "createdAt", "activePreset", "pythonPackageIndex"];
  const out = {};
  for (const k of keep) if (app && app[k] !== undefined) out[k] = app[k];
  return out;
}

async function listApps() {
  const s = await loadSettings();
  const apps = s && Array.isArray(s.apps) ? s.apps : [];
  return {
    settings_path: SETTINGS_PATH,
    settings_found: !!s,
    top_level_keys: s ? Object.keys(s) : [],
    apps: apps.map(sanitizeApp),
  };
}

async function defaultPythonPath(explicit) {
  if (explicit) return explicit;
  const s = await loadSettings();
  const app = s && Array.isArray(s.apps) ? s.apps[0] : null;
  if (app && app.pythonPath) return app.pythonPath;
  throw new Error("python_path is required (could not read a default from ~/.kano/client/settings.json)");
}

/** Methods safe to expose through the generic kano_rpc escape hatch. */
const READ_ONLY_METHODS = [
  "system.getInfo", "system.getGPUs", "system.getLaunchHostInfo", "system.getTCPPortInfo",
  "system.getVCRuntimeStatus", "system.getHostCapabilities", "system.getActivity",
  "process.list", "process.getStatus", "process.getUsage", "process.getLogs", "process.probeExternal",
  "python.toolInfo", "python.runtimeCatalog", "python.managedEnvironment", "python.checkDependencies",
  "python.find", "python.getInfo", "python.getRuntimeFacts", "python.listPackages", "python.showPackage",
  "python.getInstallStatus", "python.checkPackageUpdates", "python.freeze",
  "models.getCache", "models.getDetail", "models.getSafetensorsMeta", "models.getScanJob",
  "download.list", "download.getStatus", "download.getConfig",
  "fs.listDir", "fs.exists", "fs.isDir", "fs.stat", "fs.readTextFile", "fs.readFile", "fs.fileContains",
  "git.listBranches", "git.listTags", "git.listCommits", "git.listPendingCommits",
  "git.getCurrentCommit", "git.getRemoteUrl", "git.getCurrentBranch", "git.getRepoInfo",
  "git.batchGetRepoInfo", "git.batchGetRepoBasicInfo", "git.checkUpdates", "git.listRemoteRefs",
  "install.getStatus", "install.getPendingResults", "settings.getNetwork", "settings.testNetwork",
  "node.getInfo", "node.find", "npm.getPackage", "storage.inventory",
];

const READ_ONLY_SET = new Set(READ_ONLY_METHODS);

// ---------------------------------------------------------------------------
// Tool registry
// ---------------------------------------------------------------------------

const TOOLS = [];

function addTool(def) {
  TOOLS.push(def);
}

function textResult(value) {
  let text;
  if (typeof value === "string") text = value;
  else if (value === undefined) text = "(no result)";
  else text = JSON.stringify(value, null, 2);
  if (text.length > MAX_TEXT) {
    return { content: [{ type: "text", text: text.slice(0, MAX_TEXT) + `\n\n[truncated at ${MAX_TEXT} chars]` }], isError: false };
  }
  const out = { content: [{ type: "text", text }], isError: false };
  if (value && typeof value === "object" && !Array.isArray(value)) out.structuredContent = value;
  return out;
}

function errorResult(err) {
  return { content: [{ type: "text", text: err && err.message ? err.message : String(err) }], isError: true };
}

/** Returns an object when the caller has NOT confirmed; null when allowed to proceed. */
function writeGate(args, action, payload) {
  if (!ALLOW_WRITE) {
    return {
      blocked: true,
      reason: "KANO_MCP_ALLOW_WRITE is not set to 1 — write tools are disabled for this server.",
      action,
      payload,
    };
  }
  if (args && args.apply === true) return null;
  return {
    dry_run: true,
    action,
    payload,
    note: "未执行。请核对 payload；确认后对同一调用加 apply:true 再发一次。",
  };
}

const S = (props, required = []) => ({ type: "object", properties: props, required });
const P = (type, description, extra = {}) => ({ type, description, ...extra });

// ---- read tools -----------------------------------------------------------

addTool({
  name: "kano_health",
  description: "检查 Kano 后端（kano-go，默认 127.0.0.1:9527）是否在线，返回 status / version / protocolVersion。",
  inputSchema: S({}),
  readOnly: true,
  handler: async () => kanoHealth(),
});

addTool({
  name: "kano_list_apps",
  description: "读取 Kano 客户端设置 ~/.kano/client/settings.json 中的已配置应用（如 ComfyUI），返回 id、name、path、pythonPath 等。",
  inputSchema: S({}),
  readOnly: true,
  handler: async () => listApps(),
});

addTool({
  name: "kano_system_info",
  description: "调用 system.getInfo：Kano 主机/服务的基础信息（操作系统、CPU、内存等）。",
  inputSchema: S({}),
  readOnly: true,
  handler: async () => rpc("system.getInfo"),
});

addTool({
  name: "kano_gpus",
  description: "调用 system.getGPUs：显卡型号、显存与占用。",
  inputSchema: S({}),
  readOnly: true,
  handler: async () => rpc("system.getGPUs"),
});

addTool({
  name: "kano_activity",
  description: "调用 system.getActivity：Kano 是否有正在进行的活动（任务/下载/安装等）。",
  inputSchema: S({}),
  readOnly: true,
  handler: async () => rpc("system.getActivity"),
});

addTool({
  name: "kano_list_processes",
  description: "调用 process.list：列出 Kano 管理的进程（app、状态、pid 等）。",
  inputSchema: S({}),
  readOnly: true,
  handler: async () => rpc("process.list"),
});

addTool({
  name: "kano_process_status",
  description: "调用 process.getStatus：查询一个 Kano 管理进程的状态。传 id 或 name 之一。",
  inputSchema: S({
    id: P("string", "进程 id"),
    name: P("string", "进程名（应用 id/name）"),
  }),
  readOnly: true,
  handler: async (a) => {
    if (a.id) return rpc("process.getStatus", { id: a.id });
    if (a.name) return rpc("process.getStatus", { name: a.name });
    throw new Error("需要 id 或 name");
  },
});

addTool({
  name: "kano_process_logs",
  description: "调用 process.getLogs：读取某进程最近日志。limit 只保留尾部 N 条。",
  inputSchema: S({
    id: P("string", "进程 id"),
    limit: P("integer", "只返回最后 N 条（可选）", { minimum: 1 }),
  }, ["id"]),
  readOnly: true,
  handler: async (a) => {
    const out = await rpc("process.getLogs", { id: a.id });
    if (Array.isArray(out) && a.limit) return out.slice(-a.limit);
    return out;
  },
});

addTool({
  name: "kano_process_usage",
  description: "调用 process.getUsage：某个 Kano 进程的 CPU/内存占用。",
  inputSchema: S({ id: P("string", "进程 id") }, ["id"]),
  readOnly: true,
  handler: async (a) => rpc("process.getUsage", { id: a.id }),
});

addTool({
  name: "kano_python_info",
  description: "调用 python.getInfo：某个 Python 解释器的信息。不传 python_path 时用 settings 里第一个应用的 pythonPath。",
  inputSchema: S({ python_path: P("string", "Python 可执行文件路径（可选）") }),
  readOnly: true,
  handler: async (a) => rpc("python.getInfo", { path: await defaultPythonPath(a.python_path) }),
});

addTool({
  name: "kano_python_list_packages",
  description: "调用 python.listPackages：列出某 Python 环境的已装包。可用 query 按名字/版本过滤。",
  inputSchema: S({
    python_path: P("string", "Python 可执行文件路径（可选）"),
    query: P("string", "可选，子串过滤 name/version（不区分大小写）"),
  }),
  readOnly: true,
  handler: async (a) => {
    const out = await rpc("python.listPackages", { path: await defaultPythonPath(a.python_path) });
    if (!a.query || !Array.isArray(out)) return out;
    const q = String(a.query).toLowerCase();
    return out.filter((p) => JSON.stringify(p).toLowerCase().includes(q));
  },
});

addTool({
  name: "kano_python_runtime_facts",
  description: "调用 python.getRuntimeFacts：Python 运行时的版本、平台、CUDA/torch 等事实。",
  inputSchema: S({ python_path: P("string", "Python 可执行文件路径（可选）") }),
  readOnly: true,
  handler: async (a) => rpc("python.getRuntimeFacts", { path: await defaultPythonPath(a.python_path) }),
});

addTool({
  name: "kano_fs_list",
  description: "调用 fs.listDir：列出 Kano 主机上一个目录。",
  inputSchema: S({ path: P("string", "目录路径") }, ["path"]),
  readOnly: true,
  handler: async (a) => rpc("fs.listDir", { path: a.path }),
});

addTool({
  name: "kano_fs_stat",
  description: "调用 fs.stat：文件/目录元数据。",
  inputSchema: S({ path: P("string", "路径") }, ["path"]),
  readOnly: true,
  handler: async (a) => rpc("fs.stat", { path: a.path }),
});

addTool({
  name: "kano_fs_read_text",
  description: "调用 fs.readTextFile：读取文本文件。max_chars 截断返回文本。",
  inputSchema: S({
    path: P("string", "文件路径"),
    max_chars: P("integer", "最多返回多少字符（默认 120000）", { minimum: 1 }),
  }, ["path"]),
  readOnly: true,
  handler: async (a) => {
    const out = await rpc("fs.readTextFile", { path: a.path });
    const limit = a.max_chars || MAX_TEXT;
    if (typeof out === "string" && out.length > limit) {
      return out.slice(0, limit) + `\n\n[truncated at ${limit} chars]`;
    }
    return out;
  },
});

addTool({
  name: "kano_models_cache",
  description: "调用 models.getCache：读取某应用的模型缓存列表（只读缓存，不重新扫描）。",
  inputSchema: S({
    app_id: P("string", "应用 id（可选，默认全部）"),
    category: P("string", "模型类别（可选）"),
  }),
  readOnly: true,
  handler: async (a) => {
    const p = {};
    if (a.app_id) p.app_id = a.app_id;
    if (a.category) p.category = a.category;
    return rpc("models.getCache", p);
  },
});

addTool({
  name: "kano_download_list",
  description: "调用 download.list：列出 Kano 的下载任务。",
  inputSchema: S({}),
  readOnly: true,
  handler: async () => rpc("download.list"),
});

addTool({
  name: "kano_tcp_port_info",
  description: "调用 system.getTCPPortInfo：端口是否被保留/占用范围。",
  inputSchema: S({ port: P("integer", "端口号") }, ["port"]),
  readOnly: true,
  handler: async (a) => rpc("system.getTCPPortInfo", { port: a.port }),
});

addTool({
  name: "kano_host_capabilities",
  description: "调用 system.getHostCapabilities：主机能力快照（CPU/GPU/内存等，返回可能很大）。",
  inputSchema: S({}),
  readOnly: true,
  handler: async () => rpc("system.getHostCapabilities"),
});

addTool({
  name: "kano_launch_host_info",
  description: "调用 system.getLaunchHostInfo：启动宿主机信息。",
  inputSchema: S({}),
  readOnly: true,
  handler: async () => rpc("system.getLaunchHostInfo"),
});

addTool({
  name: "kano_git_info",
  description: "调用 git.getRepoInfo：某个目录的 git 仓库信息（branch、remote、commit 等）。",
  inputSchema: S({ path: P("string", "仓库路径") }, ["path"]),
  readOnly: true,
  handler: async (a) => rpc("git.getRepoInfo", { path: a.path }),
});

addTool({
  name: "kano_list_rpc_methods",
  description: "列出 kano_rpc 可调用的只读方法白名单，以及已封装的写工具名。",
  inputSchema: S({}),
  readOnly: true,
  handler: async () => ({
    read_only_methods: READ_ONLY_METHODS,
    write_tools: ["kano_process_start", "kano_process_stop", "kano_process_remove", "kano_fs_write_text", "kano_fs_mkdir", "kano_fs_rename", "kano_shell_open_folder"],
  }),
});

addTool({
  name: "kano_rpc",
  description: "通用只读逃生口：调用 kano-go 的任意只读 RPC 方法（白名单见 kano_list_rpc_methods）。写操作请用对应写工具。",
  inputSchema: S({
    method: P("string", "kano-go JSON-RPC 方法名，如 system.getInfo"),
    params: P("object", "该方法参数（默认 {}）"),
  }, ["method"]),
  readOnly: true,
  handler: async (a) => {
    if (!READ_ONLY_SET.has(a.method) && !ALLOW_RAW_PRIVATE) {
      throw new Error(`kano_rpc only allows read-only methods in the allowlist (see kano_list_rpc_methods); '${a.method}' is not in it. Use a dedicated write tool or set KANO_MCP_ALLOW_RAW_PRIVATE=1 explicitly.`);
    }
    return rpc(a.method, a.params || {});
  },
});

// ---- write tools (gated by ALLOW_WRITE + apply:true) ---------------------

addTool({
  name: "kano_process_start",
  description: "写操作：调用 process.start 启动一个 Kano 管理进程。必须带 apply:true 才会执行；否则只返回 dry-run 预览。",
  inputSchema: S({
    name: P("string", "进程名（唯一）"),
    command: P("string", "可执行文件路径"),
    args: P("array", "命令行参数", { items: { type: "string" } }),
    working_dir: P("string", "工作目录"),
    environment: P("object", "额外环境变量"),
    inherit_env: P("boolean", "是否继承环境变量"),
    apply: P("boolean", "确认执行（true）"),
  }, ["name", "command"]),
  readOnly: false,
  handler: async (a) => {
    const p = { name: a.name, command: a.command };
    for (const k of ["args", "working_dir", "environment", "inherit_env"]) if (a[k] !== undefined) p[k] = a[k];
    const g = writeGate(a, "process.start", p);
    if (g) return g;
    return rpc("process.start", p);
  },
});

addTool({
  name: "kano_process_stop",
  description: "写操作：调用 process.stop 停止一个 Kano 管理进程（id 或 name）。必须带 apply:true。",
  inputSchema: S({
    id: P("string", "进程 id"),
    name: P("string", "进程名"),
    force: P("boolean", "强制"),
    apply: P("boolean", "确认执行（true）"),
  }),
  readOnly: false,
  handler: async (a) => {
    const p = a.id ? { id: a.id } : a.name ? { name: a.name } : null;
    if (!p) throw new Error("需要 id 或 name");
    if (a.force !== undefined) p.force = a.force;
    const g = writeGate(a, "process.stop", p);
    if (g) return g;
    return rpc("process.stop", p);
  },
});

addTool({
  name: "kano_process_remove",
  description: "写操作：调用 process.remove 移除一个 Kano 管理进程（id 或 name）。必须带 apply:true。",
  inputSchema: S({
    id: P("string", "进程 id"),
    name: P("string", "进程名"),
    apply: P("boolean", "确认执行（true）"),
  }),
  readOnly: false,
  handler: async (a) => {
    const p = a.id ? { id: a.id } : a.name ? { name: a.name } : null;
    if (!p) throw new Error("需要 id 或 name");
    const g = writeGate(a, "process.remove", p);
    if (g) return g;
    return rpc("process.remove", p);
  },
});

addTool({
  name: "kano_fs_write_text",
  description: "写操作：调用 fs.writeFile 覆盖写入文本文件。必须带 apply:true。",
  inputSchema: S({
    path: P("string", "文件路径"),
    content: P("string", "完整文本内容"),
    apply: P("boolean", "确认执行（true）"),
  }, ["path", "content"]),
  readOnly: false,
  handler: async (a) => {
    const p = { path: a.path, content: a.content };
    const g = writeGate(a, "fs.writeFile", { path: a.path, content_chars: String(a.content).length });
    if (g) return g;
    return rpc("fs.writeFile", p);
  },
});

addTool({
  name: "kano_fs_mkdir",
  description: "写操作：调用 fs.mkdir 创建目录。必须带 apply:true。",
  inputSchema: S({ path: P("string", "目录路径"), apply: P("boolean", "确认执行（true）") }, ["path"]),
  readOnly: false,
  handler: async (a) => {
    const p = { path: a.path };
    const g = writeGate(a, "fs.mkdir", p);
    if (g) return g;
    return rpc("fs.mkdir", p);
  },
});

addTool({
  name: "kano_fs_rename",
  description: "写操作：调用 fs.rename 重命名/移动。必须带 apply:true。",
  inputSchema: S({
    old_path: P("string", "原路径"), new_path: P("string", "新路径"),
    apply: P("boolean", "确认执行（true）"),
  }, ["old_path", "new_path"]),
  readOnly: false,
  handler: async (a) => {
    const p = { old_path: a.old_path, new_path: a.new_path };
    const g = writeGate(a, "fs.rename", p);
    if (g) return g;
    return rpc("fs.rename", p);
  },
});

addTool({
  name: "kano_shell_open_folder",
  description: "写操作（有界面副作用）：调用 shell.openFolder 在资源管理器中打开文件夹。必须带 apply:true。",
  inputSchema: S({ path: P("string", "文件夹路径"), apply: P("boolean", "确认执行（true）") }, ["path"]),
  readOnly: false,
  handler: async (a) => {
    const p = { path: a.path };
    const g = writeGate(a, "shell.openFolder", p);
    if (g) return g;
    return rpc("shell.openFolder", p);
  },
});

// ---------------------------------------------------------------------------
// JSON-RPC / MCP plumbing
// ---------------------------------------------------------------------------

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];

function jsonRpcResult(id, result) { return { jsonrpc: "2.0", id, result }; }
function jsonRpcError(id, code, message, data) {
  const e = { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
  if (data !== undefined) e.error.data = data;
  return e;
}

function listTools() {
  return {
    tools: TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: t.readOnly
        ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
        : { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    })),
  };
}

async function callTool(params) {
  const name = params && params.name;
  const t = TOOLS.find((x) => x.name === name);
  if (!t) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  try {
    const value = await t.handler(params.arguments || {});
    return textResult(value);
  } catch (err) {
    return errorResult(err);
  }
}

async function handleMessage(msg) {
  if (msg === null || typeof msg !== "object" || Array.isArray(msg)) {
    return jsonRpcError(null, -32600, "Invalid Request");
  }
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  if (method === "initialize") {
    const requested = params && params.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
    const result = {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "kano-mcp", version: VERSION },
      instructions:
        "Kano MCP 服务器：通过本地 kano-go JSON-RPC（127.0.0.1:9527）读取 Kano/ComfyUI 状态。先用 kano_health、kano_list_apps；用 kano_list_rpc_methods 查看可用的只读 RPC。写工具必须带 apply:true。",
    };
    return isNotification ? null : jsonRpcResult(id, result);
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return null;
  }
  if (method === "ping") return isNotification ? null : jsonRpcResult(id, {});
  if (method === "tools/list") return isNotification ? null : jsonRpcResult(id, listTools());
  if (method === "tools/call") {
    if (isNotification) return null;
    const result = await callTool(params || {});
    return jsonRpcResult(id, result);
  }
  if (method === "resources/list") return isNotification ? null : jsonRpcResult(id, { resources: [] });
  if (method === "prompts/list") return isNotification ? null : jsonRpcResult(id, { prompts: [] });

  if (isNotification) return null;
  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

async function main() {
  process.stderr.write(`[kano-mcp] v${VERSION} starting; backend=${KANO_URL}; write=${ALLOW_WRITE ? "enabled" : "disabled"}\n`);
  if (process.argv.includes("--version")) {
    process.stdout.write(VERSION + "\n");
    return;
  }
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let pending = Promise.resolve();
  const handleLine = async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch {
      process.stdout.write(JSON.stringify(jsonRpcError(null, -32700, "Parse error")) + "\n");
      return;
    }
    try {
      const out = await handleMessage(msg);
      if (out !== null && out !== undefined) process.stdout.write(JSON.stringify(out) + "\n");
    } catch (err) {
      const e = jsonRpcError(msg && msg.id !== undefined ? msg.id : null, -32603,
        err && err.message ? err.message : String(err));
      process.stdout.write(JSON.stringify(e) + "\n");
    }
  };
  rl.on("line", (line) => { pending = pending.then(() => handleLine(line)); });
  rl.on("close", () => {
    // Let queued requests finish (they may be awaiting the Kano HTTP backend)
    // before the stdio session ends. Do not call process.exit() here: on
    // Windows Node 24 that can trip a libuv async-handle assertion.
    pending.then(() => { process.stderr.write("[kano-mcp] stdin closed; exiting\n"); });
  });
  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
}

main().catch((err) => { process.stderr.write(`[kano-mcp] fatal: ${err.stack || err}\n`); process.exit(1); });
