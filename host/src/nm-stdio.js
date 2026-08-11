// Native messaging 的 4 字节小端长度前缀 JSON 帧读写。
// 重要：host 绝不能用 console.log（污染 stdout）—— 日志一律 console.error → stderr。
// 帧编解码已抽到 frame.js，这里只做 stdio 装配（行为与原实现逐字节一致）。
import { stdin, stdout } from "node:process"
import { encodeFrame, createFrameDecoder } from "./frame.js"

export function nmSend(obj) {
  const buf = encodeFrame(obj)
  if (!buf) {
    console.error("[nm] 拒绝发送 >1MB 的消息")
    return
  }
  stdout.write(buf)
}

export function startNmReader(onMessage) {
  const decoder = createFrameDecoder()
  decoder.onMessage(onMessage)
  stdin.on("data", (chunk) => decoder.push(chunk))
}
