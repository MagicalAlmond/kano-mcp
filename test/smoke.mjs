#!/usr/bin/env node
/**
 * End-to-end smoke test for kano-mcp (spawns server.mjs over stdio).
 * Requires the Kano backend to be running at http://127.0.0.1:9527.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "..", "server.mjs");
const child = spawn(process.execPath, [serverPath], { stdio: ["pipe", "pipe", "pipe"] });

let buf = "";
let nextId = 1;
const pending = new Map();

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  }
});
child.stderr.setEncoding("utf8");
child.stderr.on("data", (d) => process.stderr.write(d));

function rpcRequest(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout: ${method}`)); }, 60000);
    pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
function notify(method) { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n"); }

let failed = 0;
function check(cond, label) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);
  if (!cond) failed++;
}

const init = await rpcRequest("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "kano-mcp-smoke", version: "1.0.0" } });
check(init.result && init.result.serverInfo && init.result.serverInfo.name === "kano-mcp", "initialize -> serverInfo.name=kano-mcp");
notify("notifications/initialized");

const listed = await rpcRequest("tools/list", {});
const names = (listed.result?.tools ?? []).map((t) => t.name);
check(names.length === 30, `tools/list -> 30 tools (got ${names.length})`);
check(names.includes("kano_health") && names.includes("kano_rpc"), "tools/list includes kano_health / kano_rpc");

const health = await rpcRequest("tools/call", { name: "kano_health", arguments: {} });
check(health.result && health.result.isError === false && health.result.content[0].text.includes('"status": "ok"'), "kano_health -> protocolVersion 2 / ok");

const apps = await rpcRequest("tools/call", { name: "kano_list_apps", arguments: {} });
check(apps.result && apps.result.isError === false && apps.result.content[0].text.includes("ComfyUI"), "kano_list_apps -> ComfyUI");

child.stdin.end();
await new Promise((resolve) => child.on("close", resolve));
console.log(failed ? `FAILED: ${failed}` : "ALL PASS");
process.exitCode = failed ? 1 : 0;
