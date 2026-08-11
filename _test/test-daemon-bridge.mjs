// daemon 桥接集成测试（无浏览器、无扩展）：验证常驻 daemon 的三条链路
//  ① MCP 在线 + tools/list（浏览器没开 MCP 也总在）
//  ② bridge 代理握手（hello/secret/ack）+ 数据帧转发（ping→pong）
//  ③ 无 proxy 时工具调用缓存 pending → bridge 连接 flush → tool_result 回环（M3 核心）
// 端口随机高位，不干扰真实 host/daemon；禁浏览器启动（OMEETY_NO_BROWSER_LAUNCH=1）。
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer, Socket } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"
import { createRequire } from "node:module"
import { Client } from "../host/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js"
import { StreamableHTTPClientTransport } from "../host/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js"

const require = createRequire(import.meta.url)
const { readSecret } = require("../host/src/state-dir.cjs")
const HOST_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "host")

async function findAvailablePort() {
  const probe = createServer()
  probe.listen(0, "127.0.0.1")
  await once(probe, "listening")
  const port = probe.address().port
  await new Promise((resolve, reject) => probe.close((e) => (e ? reject(e) : resolve())))
  return port
}

const MCP_PORT = await findAvailablePort()
const IPC_PORT = await findAvailablePort()
let child = null
let client = null

function encodeFrame(obj) {
  const b = Buffer.from(JSON.stringify(obj), "utf8")
  const h = Buffer.alloc(4)
  h.writeUInt32LE(b.length)
  return Buffer.concat([h, b])
}

before(async () => {
  child = spawn(process.execPath, ["src/daemon-entry.cjs"], {
    cwd: HOST_DIR,
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      OMEETY_MCP_PORT: String(MCP_PORT),
      OMEETY_DAEMON_PORT: String(IPC_PORT),
      OMEETY_NO_BROWSER_LAUNCH: "1",
    },
  })
  // 等 MCP 就绪（GET 405 = server 活）
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${MCP_PORT}/mcp`)
      if (r.status === 405 || r.ok) break
    } catch {
      /* not up yet */
    }
    await sleep(200)
  }
})

after(async () => {
  if (child && child.exitCode === null) {
    try { child.kill("SIGTERM") } catch {}
    await Promise.race([once(child, "exit").catch(() => {}), sleep(1000)])
    if (child.exitCode === null) {
      try { child.kill("SIGKILL") } catch {}
    }
  }
})

// 建立一条 mock bridge 代理：握手后把收到的 tool_call 自动回 tool_result。
// 返回 { socket, done }，done 在收到第一个 tool_call 时 resolve。
function openMockBridge() {
  const sock = new Socket()
  let acked = false
  let buf = Buffer.alloc(0)
  let onToolCall = null
  sock.connect(IPC_PORT, "127.0.0.1")
  sock.on("connect", () => {
    sock.write(JSON.stringify({ type: "bridge_hello", version: 1, secret: readSecret(), pid: process.pid }) + "\n")
  })
  sock.on("data", (chunk) => {
    if (!acked) {
      const text = chunk.toString("utf8")
      const nl = text.indexOf("\n")
      if (nl < 0) return
      const obj = JSON.parse(text.slice(0, nl).trim())
      if (obj.type !== "bridge_ack") return onError(new Error("握手未 ack"))
      acked = true
      const rest = text.slice(nl + 1)
      if (rest.length) buf = Buffer.concat([buf, Buffer.from(rest, "utf8")])
      return
    }
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0)
      if (buf.length < 4 + len) break
      const raw = buf.subarray(4, 4 + len)
      buf = buf.subarray(4 + len)
      const msg = JSON.parse(raw.toString("utf8"))
      if (msg.type === "tool_call" && onToolCall) {
        sock.write(encodeFrame({ type: "tool_result", id: msg.id, ok: true, result: { mocked: true, tool: msg.name } }))
        onToolCall(msg)
      }
    }
  })
  let onError = () => {}
  sock.on("error", (e) => onError(e))
  const done = new Promise((resolve, reject) => {
    onToolCall = (msg) => resolve(msg.name)
    onError = reject
    setTimeout(() => reject(new Error("等待 tool_call 超时")), 5000)
  })
  return { socket: sock, done }
}

// 无状态 Streamable HTTP tools/call（与 mock-native 冒烟一致），解析 SSE 里第一条 data 的 result。
async function callMcpTool(name, args) {
  const resp = await fetch(`http://127.0.0.1:${MCP_PORT}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args || {} } }),
  })
  const raw = await resp.text()
  const match = raw.match(/data: (\{.*\})/)
  if (!match) return raw
  try {
    const parsed = JSON.parse(match[1])
    return parsed?.result?.content?.[0]?.text || JSON.stringify(parsed?.result || parsed)
  } catch {
    return raw
  }
}

test("① daemon MCP 在线：浏览器没开也能 tools/list", async () => {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${MCP_PORT}/mcp`))
  client = new Client({ name: "test-daemon-bridge", version: "0.0.1" })
  await client.connect(transport)
  const { tools } = await client.listTools()
  assert.ok(tools.length > 10, `tools/list 应返回大量工具，实际 ${tools.length}`)
  assert.ok(tools.some((t) => t.name === "omeety_list_tabs"), "应含 omeety_list_tabs")
})

test("② bridge 握手 + ping→pong 数据帧转发", async () => {
  const gotPong = await new Promise((resolve, reject) => {
    const sock = new Socket()
    let acked = false
    let buf = Buffer.alloc(0)
    sock.connect(IPC_PORT, "127.0.0.1")
    sock.on("connect", () => {
      sock.write(JSON.stringify({ type: "bridge_hello", version: 1, secret: readSecret(), pid: process.pid }) + "\n")
    })
    sock.on("data", (chunk) => {
      if (!acked) {
        const text = chunk.toString("utf8")
        const nl = text.indexOf("\n")
        if (nl < 0) return
        const obj = JSON.parse(text.slice(0, nl).trim())
        if (obj.type !== "bridge_ack") return reject(new Error("握手未 ack"))
        acked = true
        const rest = text.slice(nl + 1)
        if (rest.length) buf = Buffer.concat([buf, Buffer.from(rest, "utf8")])
        sock.write(encodeFrame({ type: "ping", sentAt: Date.now() }))
        return
      }
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 4) {
        const len = buf.readUInt32LE(0)
        if (buf.length < 4 + len) break
        const raw = buf.subarray(4, 4 + len)
        buf = buf.subarray(4 + len)
        const msg = JSON.parse(raw.toString("utf8"))
        if (msg.type === "pong") {
          sock.destroy()
          resolve(true)
        }
      }
    })
    sock.on("error", (e) => reject(e))
    sock.on("close", () => {})
    setTimeout(() => reject(new Error("ping→pong 超时")), 4000)
  })
  assert.equal(gotPong, true, "ping→pong 应通过 bridge 转发")
})

test("③ 无 proxy 时工具调用 pending → bridge flush → tool_result 回环", async () => {
  // 无 bridge 时先发出浏览器工具调用 → daemon 缓存 pending（不丢）
  const callPromise = callMcpTool("omeety_list_tabs", {})
  await sleep(600)
  // 然后 bridge 连上 → daemon flush pending → bridge 收到 tool_call 并回 tool_result
  const bridge = openMockBridge()
  const name = await bridge.done
  assert.equal(name, "omeety_list_tabs", "bridge 应收到被 pending 的工具调用")
  const text = await callPromise
  assert.ok(text.includes("mocked"), `MCP 应收到 mock 的 tool_result，实际: ${text.slice(0, 120)}`)
  bridge.socket.destroy()
})
