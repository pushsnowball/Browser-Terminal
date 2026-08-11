// Omeety Terminal native messaging host 入口（stdio 装配）。
// 两种模式：
//  ① 正常路径：bootstrap.cjs 探测到常驻 daemon 后由 bridge.cjs 承担纯管道代理，
//     本文件只在 daemon 无法启动时被回退加载（全量 host，行为与旧版完全一致）。
//  ② 全量模式：native stdio + PTY + MCP HTTP 同进程，MCP 随本进程起停。
import { nmSend, startNmReader } from "./nm-stdio.js"
import { startMcpHttp } from "./mcp-server.js"
import { createHostRuntime } from "./runtime.js"
import { log } from "./log.js"

const MCP_PORT = Number(process.env.OMEETY_MCP_PORT) || 49171

log("boot", {
  pid: process.pid,
  node: process.version,
  argv: process.argv,
  cwd: process.cwd(),
  stdinIsTTY: process.stdin.isTTY,
  stdoutIsTTY: process.stdout.isTTY,
})

const { browserCore } = startMcpHttp({ port: MCP_PORT, nmSend })
const runtime = createHostRuntime({
  sendFrame: nmSend,
  onExit: () => process.exit(0), // stdio host 生命周期 = 浏览器 native 连接
  onBrowserMessage: (msg) => {
    switch (msg?.type) {
      case "browser_event":
        browserCore.ingestEvent(msg.event || {})
        break
      case "browser_policy": {
        const policy = browserCore.updatePolicy(msg.policy || {})
        nmSend({ type: "browser_status", status: browserCore.status(), policy })
        break
      }
      case "browser_status_request":
        nmSend({ type: "browser_status", status: browserCore.status({ includeEvents: !!msg.includeEvents }) })
        break
      case "client_info":
        // daemon 消费此消息记录 lastBrowser；全量模式忽略。
        break
    }
  },
})

// 这里只执行用户明确选择的侧栏空闲策略。Native Messaging 管道的 EOF/error
// 才代表浏览器连接真正结束；不能用浏览器后台定时器的延迟来推断掉线，否则系统
// 睡眠或 Service Worker 调度变慢时会误杀仍正常运行的 PTY。
setInterval(() => {
  if (runtime.idleCleanupDue()) {
    log("session idle watchdog: 侧栏关闭超过 30 分钟，结束保活会话")
    runtime.killAllPtys()
    process.exit(0)
  }
}, 5000)

startNmReader((msg) => runtime.handleMessage(msg))

// 兜底：native messaging 是黑盒，任何未捕获异常都要落盘，否则看不到崩溃栈。
process.on("uncaughtException", (e) => {
  log("UNCAUGHT", e?.stack || String(e))
  try {
    nmSend({ type: "status", state: "mcp_error", msg: "host 崩溃：" + (e?.message || e) })
  } catch {
    /* stdout 可能也坏了 */
  }
  runtime.killAllPtys()
  process.exit(1)
})
process.on("unhandledRejection", (e) => {
  log("UNHANDLED REJECTION", e?.stack || String(e))
})

// 浏览器关闭端口时，stdout 写会 EPIPE；stdin EOF → 先杀 PTY 再干净退出。
process.stdout.on("error", (e) => {
  log("stdout error", e?.message || String(e))
  runtime.killAllPtys()
  process.exit(0)
})
process.stdin.on("end", () => {
  log("stdin END（浏览器关闭了 native 端口 / EOF）")
  runtime.killAllPtys()
  process.exit(0)
})
process.stdin.on("error", (e) => {
  log("stdin ERROR", e?.message || String(e))
  runtime.killAllPtys()
  process.exit(0)
})

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    log("signal", signal)
    runtime.killAllPtys()
    process.exit(0)
  })
}
