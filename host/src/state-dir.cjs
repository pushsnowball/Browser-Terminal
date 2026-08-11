// 常驻 daemon 的状态目录与握手 secret（CJS，bridge.cjs 与 daemon-entry.cjs 共享）。
// Windows: %LOCALAPPDATA%\Omeety；macOS: ~/Library/Application Support/Omeety
const os = require("node:os")
const path = require("node:path")
const fs = require("node:fs")
const crypto = require("node:crypto")

function stateDir() {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Omeety")
  }
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
  return path.join(base, "Omeety")
}

function readSecret() {
  try {
    return fs.readFileSync(path.join(stateDir(), "daemon.secret"), "utf8").trim()
  } catch {
    return ""
  }
}

function ensureSecret() {
  try {
    fs.mkdirSync(stateDir(), { recursive: true })
  } catch {
    /* ignore */
  }
  const file = path.join(stateDir(), "daemon.secret")
  if (!fs.existsSync(file)) {
    try {
      fs.writeFileSync(file, crypto.randomBytes(32).toString("hex"), { mode: 0o600 })
    } catch {
      /* ignore */
    }
  }
  return readSecret()
}

module.exports = { stateDir, readSecret, ensureSecret }
