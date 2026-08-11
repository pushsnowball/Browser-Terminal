// 常驻 daemon 启动入口（CJS）。被 bootstrap.cjs / 安装器自启拉起，stdio 为 ignore。
// 镜像 bootstrap.cjs 的容错：CJS 先落盘启动/异常栈，再动态 import ESM 的 daemon.js。
const fs = require("node:fs")
const path = require("node:path")
const LOG = path.join(__dirname, "..", "host-debug.log")
function log(s) {
  try {
    fs.appendFileSync(LOG, `[${new Date().toISOString()}] ${s}\n`)
  } catch {
    /* 落盘不能影响 daemon */
  }
}
process.on("uncaughtException", (e) => {
  log("DAEMON UNCAUGHT " + (e && (e.stack || e)))
  process.exit(1)
})
process.on("unhandledRejection", (e) => {
  log("DAEMON UNHANDLED " + (e && (e.stack || e)))
})
log("daemon boot pid=" + process.pid + " node=" + process.version)
import("./daemon.js").catch((e) => {
  log("daemon.js FAILED " + (e && (e.stack || e)))
  process.exit(1)
})
