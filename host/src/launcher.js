// 浏览器启动器：daemon 无扩展代理连接（浏览器没开）时拉起浏览器，等扩展自连后 flush pending 工具调用。
// 安全边界：只允许预置浏览器白名单（已知路径 / open -a 固定名）+ http(s) URL；
// 绝不接受 agent/工具传入的二进制路径。不带 --user-data-dir——用真实 profile，已加载的扩展才在。
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { log } from "./log.js"

const BROWSER_LAUNCH_TIMEOUT_MS = Number(process.env.BROWSER_LAUNCH_TIMEOUT_MS) || 25000
const FIRST_TRY_WAIT_MS = 10000 // 首轮等 proxy 连接；超时换另一个浏览器再试

function winCandidates(envKey, subPath) {
  const base = envKey ? process.env[envKey] : null
  return base ? [base + subPath] : []
}
const EDGE_CANDIDATES = [
  ...winCandidates("ProgramFiles(x86)", "\\Microsoft\\Edge\\Application\\msedge.exe"),
  ...winCandidates("ProgramFiles", "\\Microsoft\\Edge\\Application\\msedge.exe"),
]
const CHROME_CANDIDATES = [
  ...winCandidates("ProgramFiles", "\\Google\\Chrome\\Application\\chrome.exe"),
  ...winCandidates("LOCALAPPDATA", "\\Google\\Chrome\\Application\\chrome.exe"),
  ...winCandidates("ProgramFiles(x86)", "\\Google\\Chrome\\Application\\chrome.exe"),
]

function findExecutable(candidates) {
  for (const c of candidates) if (c && existsSync(c)) return c
  return null
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function validHttpUrl(u) {
  try {
    const url = new URL(String(u || ""))
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

function pickLaunchTargets(lastBrowser) {
  // 返回按优先级排序的候选；lastBrowser 优先，其次另一个，都无则 null（走 cmd start 兜底）
  const byName = (name) => (name === "edge" ? findExecutable(EDGE_CANDIDATES) : findExecutable(CHROME_CANDIDATES))
  const targets = []
  const first = lastBrowser === "edge" || lastBrowser === "chrome" ? lastBrowser : null
  const second = first === "edge" ? "chrome" : "edge"
  if (first) {
    const exe = byName(first)
    if (exe) targets.push({ name: first, exe })
  }
  const exe2 = byName(second)
  if (exe2) targets.push({ name: second, exe: exe2 })
  // 若上面按 lastBrowser 一个都没找到，退化为任一存在的
  if (!targets.length) {
    const e = findExecutable(EDGE_CANDIDATES)
    if (e) targets.push({ name: "edge", exe: e })
    const c = findExecutable(CHROME_CANDIDATES)
    if (c) targets.push({ name: "chrome", exe: c })
  }
  return targets
}

function spawnBrowserWindows(exe, url) {
  const child = spawn(exe, [url], { detached: true, stdio: "ignore" })
  child.unref()
}

function spawnBrowserMac(name, url) {
  const app = name === "edge" ? "Microsoft Edge" : "Google Chrome"
  const child = spawn("open", ["-a", app, url], { detached: true, stdio: "ignore" })
  child.unref()
}

function spawnDefault(url) {
  // 兜底：系统默认浏览器（Windows）
  const child = spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true })
  child.unref()
}

export function attachLauncher({ deliver, proxies, getPending, getLastBrowser, audit }) {
  let launching = null
  let lastLaunchAt = null
  let lastLaunchBrowser = null
  const proxyCount = () => proxies.size

  function initialUrl() {
    const call = getPending().find((c) => /omeety_(open_tab|navigate)/.test(c.name || ""))
    return call && validHttpUrl(call.args?.url) ? call.args.url : null
  }

  function recordLaunch(name, exe, url, ok) {
    lastLaunchAt = Date.now()
    lastLaunchBrowser = name
    try {
      audit?.append({ kind: "browser.launch", browser: name, exe: exe || null, url: url || null, ok, at: Date.now() })
    } catch {
      /* 审计失败不致命 */
    }
  }

  async function ensureBrowserLaunched() {
    if (process.env.OMEETY_NO_BROWSER_LAUNCH === "1") return // 测试/保守环境：禁止拉起浏览器
    if (proxyCount() > 0) return
    if (launching) return launching
    launching = doLaunch()
    try {
      await launching
    } finally {
      launching = null
    }
  }

  async function doLaunch() {
    const url = initialUrl() || "about:blank"
    const isMac = process.platform === "darwin"
    const targets = pickLaunchTargets(getLastBrowser())
    const deadline = Date.now() + BROWSER_LAUNCH_TIMEOUT_MS

    // 至少一次尝试；targets 为空（找不到 exe）也走默认浏览器兜底
    const attempts = targets.length ? targets : [null]
    let attemptNo = 0
    for (const target of attempts) {
      if (proxyCount() > 0) return
      attemptNo += 1
      if (target) {
        log("launcher spawn", target.name, target.exe, url)
        recordLaunch(target.name, target.exe, url, true)
        try {
          if (isMac) spawnBrowserMac(target.name, url)
          else spawnBrowserWindows(target.exe, url)
        } catch (e) {
          log("launcher spawn FAILED", e?.message || String(e))
          recordLaunch(target.name, target.exe, url, false)
          continue
        }
      } else {
        log("launcher fallback default browser", url)
        recordLaunch("default", null, url, true)
        try {
          if (isMac) spawn("open", [url], { detached: true, stdio: "ignore" }).unref()
          else spawnDefault(url)
        } catch (e) {
          log("launcher default FAILED", e?.message || String(e))
          continue
        }
      }
      // 首轮等 proxy（最多 FIRST_TRY_WAIT_MS），没连上换下一个浏览器；总预算 BROWSER_LAUNCH_TIMEOUT_MS
      const waitMs = attemptNo === 1 ? FIRST_TRY_WAIT_MS : Math.max(1000, deadline - Date.now())
      if (waitMs <= 0) break
      const until = Date.now() + waitMs
      while (Date.now() < until && proxyCount() === 0) await sleep(500)
      if (proxyCount() > 0) {
        log("launcher: 浏览器已连接", target?.name || "default")
        return
      }
    }
    log("launcher: 已尝试启动浏览器但扩展未连接（请确认 Omeety 扩展已加载）")
  }

  function status() {
    return {
      connected: proxyCount() > 0,
      proxyCount: proxyCount(),
      lastBrowser: getLastBrowser() || null,
      lastLaunchAt: lastLaunchAt ? new Date(lastLaunchAt).toISOString() : null,
      lastLaunchBrowser: lastLaunchBrowser || null,
      pendingCalls: getPending().length,
    }
  }

  return { ensureBrowserLaunched, status }
}
