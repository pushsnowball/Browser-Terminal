// 常驻 daemon：不依赖浏览器独立存活，保证 MCP 总在线。
//  - MCP Streamable HTTP @127.0.0.1:49171（复用 startMcpHttp / listenWithRetry）
//  - IPC @127.0.0.1:49172：接收扩展经 stdio host（bridge.cjs）桥接上来的 native 代理连接
//  - BrowserCore 的 tool_call 经 active proxy 转发到扩展执行；无 proxy（浏览器没开）时
//    缓存 pending，M3 由 launcher.js 拉起浏览器后 flush
//  - PTY 会话保留在 daemon 内，跨浏览器重启存活（原"Edge 全退会话丢"的限制消失）
import net from "node:net"
import { startMcpHttp } from "./mcp-server.js"
import { createHostRuntime } from "./runtime.js"
import { encodeFrame, createFrameDecoder } from "./frame.js"
import stateDir from "./state-dir.cjs"
import { log } from "./log.js"

const MCP_PORT = Number(process.env.OMEETY_MCP_PORT) || 49171
const IPC_PORT = Number(process.env.OMEETY_DAEMON_PORT) || 49172
const secret = stateDir.ensureSecret()

const proxies = new Map() // connId -> { socket, peer, connectedAt }
let activeProxyId = null
let pendingToolCalls = [] // 无 proxy 时缓存的 tool_call（浏览器启动后 flush）
let lastBrowser = null // 扩展 client_info 上报的浏览器身份，启动器优先复用
let connSeq = 0

function writeProxy(connId, frame) {
  const conn = proxies.get(connId)
  if (!conn) return false
  try {
    conn.socket.write(frame)
    return true
  } catch {
    return false
  }
}

// sendFrame：把 runtime / MCP 的消息发给当前活跃的扩展代理；没有则缓存 tool_call。
function deliver(obj) {
  const frame = encodeFrame(obj)
  if (!frame) return
  if (activeProxyId && writeProxy(activeProxyId, frame)) return
  if (obj?.type === "tool_call") {
    pendingToolCalls.push(obj)
    log("daemon pending tool_call (no proxy)", obj?.name, "id=" + obj?.id)
    maybeLaunchBrowser()
  } else {
    log("daemon drop (no proxy)", obj?.type)
  }
}

function flushPending() {
  if (!pendingToolCalls.length) return
  const calls = pendingToolCalls
  pendingToolCalls = []
  log("daemon flush pending tool_calls", calls.length)
  for (const call of calls) deliver(call)
}

function cleanupConn(connId) {
  const conn = proxies.get(connId)
  if (!conn) return
  proxies.delete(connId)
  log("daemon proxy detached", connId, "peer=" + conn.peer)
  if (activeProxyId === connId) {
    activeProxyId = null
    // 选最近连接的作为新 active（多 profile / 多浏览器并存时，最新者最可能是当前浏览器）
    let latest = null
    let latestAt = 0
    for (const [id, c] of proxies) {
      if (c.connectedAt > latestAt) {
        latest = id
        latestAt = c.connectedAt
      }
    }
    activeProxyId = latest
  }
}

const { browserCore } = startMcpHttp({ port: MCP_PORT, nmSend: deliver, maxRetries: Infinity })
const runtime = createHostRuntime({
  sendFrame: deliver,
  onExit: null, // daemon 常驻：shutdown / panel close 不退出进程，只按 keepAliveMode 清 PTY
  onBrowserMessage: (msg) => {
    switch (msg?.type) {
      case "browser_event":
        browserCore.ingestEvent(msg.event || {})
        break
      case "browser_policy": {
        const policy = browserCore.updatePolicy(msg.policy || {})
        deliver({ type: "browser_status", status: browserCore.status(), policy })
        break
      }
      case "browser_status_request":
        deliver({ type: "browser_status", status: browserCore.status({ includeEvents: !!msg.includeEvents }) })
        break
      case "client_info":
        lastBrowser = msg.browser || lastBrowser
        log("daemon client_info browser=" + lastBrowser, "ext=" + msg.extVersion)
        break
    }
  },
})

// M3：浏览器没开时由 launcher.js 拉起，等扩展自连后 flush pending 工具调用。
let maybeLaunchBrowser = () => {}
let launcherApi = null
try {
  const { attachLauncher } = await import("./launcher.js")
  launcherApi = attachLauncher({
    deliver,
    proxies,
    getPending: () => pendingToolCalls,
    getLastBrowser: () => lastBrowser,
    audit: browserCore.audit,
  })
  maybeLaunchBrowser = () => launcherApi.ensureBrowserLaunched()
  browserCore.bridgeStatus = () => launcherApi.status() // 让 omeety_browser_status 暴露桥接状态
} catch {
  /* launcher 未就绪（M2）或加载失败都不致命 */
}

// 侧栏空闲策略：30m 模式下清闲置 PTY（daemon 本身继续常驻）。
setInterval(() => {
  if (runtime.idleCleanupDue()) {
    log("daemon idle watchdog: 侧栏关闭超过 30 分钟，清理 PTY 会话")
    runtime.killAllPtys()
  }
}, 5000)

// ---- IPC server（bridge 代理接入）----
const ipc = net.createServer((socket) => {
  connSeq += 1
  const connId = connSeq
  let handshaked = false
  socket.setNoDelay(true)
  const decoder = createFrameDecoder()
  decoder.onMessage((msg) => runtime.handleMessage(msg))

  socket.on("data", (chunk) => {
    if (!handshaked) {
      const text = chunk.toString("utf8")
      const nl = text.indexOf("\n")
      if (nl < 0) return // 半行握手帧
      let hello
      try {
        hello = JSON.parse(text.slice(0, nl).trim())
      } catch {
        socket.destroy()
        return
      }
      if (hello?.type !== "bridge_hello" || hello?.secret !== secret) {
        log("daemon bridge rejected secret", connId, "peer=" + hello?.pid)
        socket.destroy()
        return
      }
      handshaked = true
      const rest = text.slice(nl + 1)
      if (rest.length) decoder.push(Buffer.from(rest, "utf8")) // 握手帧可能粘连数据帧
      socket.write(JSON.stringify({ type: "bridge_ack" }) + "\n")
      proxies.set(connId, { socket, peer: hello.pid || null, connectedAt: Date.now() })
      activeProxyId = connId
      log("daemon proxy attached", connId, "peer=" + hello.pid)
      flushPending()
      return
    }
    decoder.push(chunk)
  })
  socket.on("error", () => cleanupConn(connId))
  socket.on("close", () => cleanupConn(connId))
})

ipc.on("error", (e) => {
  if (e?.code === "EADDRINUSE") {
    log("daemon IPC port in use——已有 daemon，本实例退出")
    process.exit(0)
  }
  log("daemon IPC error", e?.message || String(e))
})

ipc.listen(IPC_PORT, "127.0.0.1", () => {
  log("daemon IPC listening", "127.0.0.1:" + IPC_PORT)
})

// 兜底：daemon 常驻进程的异常也要落盘（复用 host-debug.log）。
process.on("uncaughtException", (e) => {
  log("DAEMON UNCAUGHT", e?.stack || String(e))
  process.exit(1)
})
process.on("unhandledRejection", (e) => {
  log("DAEMON UNHANDLED REJECTION", e?.stack || String(e))
})
