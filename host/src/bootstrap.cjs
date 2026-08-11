// native messaging host 入口（CJS 包装）。
// 职责（按顺序）：
//  ① 探测常驻 daemon（127.0.0.1:49172）。在 → spawn bridge.cjs 继承 native stdio 做纯管道代理。
//  ② 不在 → 后台拉起 daemon，再等 ≤5s。在 → bridge；仍不在 → 回退 import index.js 全量 host。
// 为什么需要 CJS：native messaging 是黑盒——stdout 被协议占用、stderr 在浏览器拉起的进程里常被吞，
// 一旦 ESM import（如 node-pty）失败，进程静默退出、日志全空、无从排查。
// 所以用 CJS（无 import 提升）先做探活/桥接，失败栈落盘。
const fs = require("node:fs")
const path = require("node:path")
const net = require("node:net")
const { spawn } = require("node:child_process")
const LOG = path.join(__dirname, "..", "host-debug.log")
function log(s) {
  try {
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${s}\n`)
  } catch {
    /* 落盘不能影响 host */
  }
}
process.on("uncaughtException", (e) => {
  log("UNCAUGHT " + (e && (e.stack || e)))
  process.exit(1)
})
process.on("unhandledRejection", (e) => {
  log("UNHANDLED " + (e && (e.stack || e)))
})

const DAEMON_PORT = Number(process.env.OMEETY_DAEMON_PORT) || 49172

log("boot pid=" + process.pid + " node=" + process.version)

function probeDaemon(timeoutMs) {
  return new Promise((resolve) => {
    const sock = net.connect(DAEMON_PORT, "127.0.0.1")
    let done = false
    const fin = (ok) => {
      if (done) return
      done = true
      try {
        sock.destroy()
      } catch {
        /* ignore */
      }
      resolve(ok)
    }
    sock.on("connect", () => fin(true))
    sock.on("error", () => fin(false))
    setTimeout(() => fin(false), timeoutMs)
  })
}

function startDaemon() {
  const entry = path.join(__dirname, "daemon-entry.cjs")
  const child = spawn(process.execPath, [entry], { detached: true, stdio: "ignore" })
  child.unref()
  log("daemon spawned pid=" + child.pid)
}

async function main() {
  // ① 已有 daemon？
  let ok = await probeDaemon(2000)
  if (!ok) {
    // ② 拉起 daemon 再探（首启：安装器自启前，扩展第一次 connectNative 时兜底拉起）
    startDaemon()
    ok = await probeDaemon(5000)
  }
  if (ok) {
    // ③ bridge 接管 native stdio（继承本进程 fd0/fd1 = 浏览器的 native 管道）
    log("bridge mode")
    const bridge = path.join(__dirname, "bridge.cjs")
    const child = spawn(process.execPath, [bridge], { stdio: "inherit" })
    child.on("exit", () => process.exit(0))
    process.on("SIGTERM", () => child.kill())
    process.on("SIGHUP", () => child.kill())
    return
  }
  // ④ 回退全量 host（旧安装器 / node 异常 / daemon 起不来）：行为与旧版一致
  log("fallback full host mode")
  import("./index.js").catch((e) => {
    log("index.js FAILED " + (e && (e.stack || e)))
    process.exit(1)
  })
}

main()
