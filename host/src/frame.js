// 4 字节小端长度前缀 + JSON 帧编解码（从 nm-stdio.js 抽离，供 stdio/daemon/bridge 共用）。
// native messaging 协议帧、daemon↔bridge 的 IPC 数据帧两端都走这个格式，字节可直通。
import { Buffer } from "node:buffer"

export const MAX_FRAME_BYTES = 1024 * 1024

export function encodeFrame(obj) {
  const buf = Buffer.from(JSON.stringify(obj), "utf8")
  if (buf.length > MAX_FRAME_BYTES) return null // 与旧 nmSend 一致：拒绝 >1MB
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32LE(buf.length, 0)
  return Buffer.concat([header, buf])
}

// 半包缓冲解码器：stdin / socket 的数据 chunk 喂给它，按帧回调。
export function createFrameDecoder() {
  let queue = Buffer.alloc(0)
  const handlers = new Set()
  function push(chunk) {
    queue = Buffer.concat([queue, Buffer.from(chunk)])
    while (queue.length >= 4) {
      const len = queue.readUInt32LE(0)
      if (queue.length < 4 + len) break // 半包，等更多
      const raw = queue.subarray(4, 4 + len)
      queue = queue.subarray(4 + len)
      let msg
      try {
        msg = JSON.parse(raw.toString("utf8"))
      } catch {
        continue // 坏帧跳过，不中断流
      }
      for (const h of [...handlers]) h(msg)
    }
  }
  function onMessage(cb) {
    handlers.add(cb)
    return () => handlers.delete(cb)
  }
  return { push, onMessage }
}
