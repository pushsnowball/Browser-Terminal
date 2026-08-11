// 纯字节管道代理：native stdin/stdout ⇄ daemon IPC socket。
// 由 bootstrap.cjs 探测到 daemon 后 spawn，继承 bootstrap 的 fd0/fd1（即浏览器的 native 管道）。
// 握手成功后不再解析任何帧——两端帧格式一致（frame.js），stdin ⇄ socket 字节直通，零损耗零分类。
const net = require("node:net")
const stateDir = require("./state-dir.cjs")

const DAEMON_PORT = Number(process.env.OMEETY_DAEMON_PORT) || 49172
const secret = stateDir.readSecret()

const sock = net.connect(DAEMON_PORT, "127.0.0.1")
let acked = false

sock.on("connect", () => {
  sock.write(JSON.stringify({ type: "bridge_hello", version: 1, secret, pid: process.pid }) + "\n")
})

sock.on("data", (chunk) => {
  if (acked) return
  const text = chunk.toString("utf8")
  const nl = text.indexOf("\n")
  if (nl < 0) return // 半行握手帧，等更多
  try {
    const obj = JSON.parse(text.slice(0, nl).trim())
    if (obj.type === "bridge_ack") {
      acked = true
      const rest = text.slice(nl + 1)
      if (rest.length) process.stdout.write(Buffer.from(rest, "utf8")) // 握手帧可能粘连数据帧
      process.stdin.pipe(sock)
      sock.pipe(process.stdout)
    } else {
      process.exit(1) // 非 ack（含拒绝）
    }
  } catch {
    process.exit(1)
  }
})

sock.on("error", () => process.exit(1))
sock.on("close", () => process.exit(0))
process.stdin.on("end", () => process.exit(0))
process.stdin.on("error", () => process.exit(0))
process.stdout.on("error", () => process.exit(0))
