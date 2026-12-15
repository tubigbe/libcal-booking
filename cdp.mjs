// SCRIPT: REUSABLE | Purpose: tiny zero-dependency CDP client (launch Edge and run Runtime.evaluate) used by libcal-book.mjs | Use: import { launchEdge, connectTab } from './cdp.mjs' | Rerun: only if an Edge update changes the debug protocol flags
/**
 * Minimal Chrome DevTools Protocol client - no npm dependencies.
 *
 * Why: LibCal booking needs a real authenticated browser session (NCL SAML SSO).
 * Node 24 ships a global WebSocket, so we can drive Edge directly.
 *
 * Exports:
 *   findEdge()                      -> path to msedge.exe
 *   freePort(start)                 -> first free TCP port
 *   launchEdge({profileDir, port, headless, edgePath}) -> { child, port }
 *   waitForDevtools(port, timeoutMs)-> browser version info
 *   openTab(port, url)              -> { targetId, wsUrl }
 *   connectTab(wsUrl)               -> CDP session { send, evaluate, navigate, close }
 *   killBrowser(child)              -> force-kill the whole tree
 */

import { spawn, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

const EDGE_CANDIDATES = [
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
];

export function findEdge(explicit) {
  if (explicit) {
    if (!existsSync(explicit)) throw new Error(`Edge not found: ${explicit}`);
    return explicit;
  }
  const hit = EDGE_CANDIDATES.find((p) => existsSync(p));
  if (!hit) throw new Error("Microsoft Edge not found in the standard locations");
  return hit;
}

function portFree(port) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once("error", () => resolve(false));
    srv.once("listening", () => srv.close(() => resolve(true)));
    srv.listen(port, "127.0.0.1");
  });
}

export async function freePort(start = 9333) {
  for (let p = start; p < start + 200; p += 1) {
    if (await portFree(p)) return p;
  }
  throw new Error("no free port found");
}

/**
 * Launch Edge with a dedicated user-data-dir and the DevTools endpoint enabled.
 * The caller owns the child process and must kill it (see killBrowser).
 */
export function launchEdge({ profileDir, port, headless = true, edgePath }) {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-features=msEdgeSidebarV2,msWebDiscovery",
    "--window-size=1280,900",
  ];
  if (headless) args.push("--headless=new", "--disable-gpu");
  args.push("about:blank");

  const child = spawn(findEdge(edgePath), args, {
    stdio: "ignore",
    detached: false,
    windowsHide: headless,
  });
  return { child, port };
}

export async function waitForDevtools(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(2000),
      });
      if (res.ok) return await res.json();
    } catch (err) {
      lastErr = err;
    }
    await sleep(300);
  }
  throw new Error(`DevTools endpoint did not come up on :${port} (${lastErr?.message ?? "timeout"})`);
}

/** Open a new tab and return its per-target WebSocket URL. */
export async function openTab(port, url) {
  const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: "PUT",
  });
  if (!res.ok) throw new Error(`cannot open tab: HTTP ${res.status}`);
  const target = await res.json();
  return { targetId: target.id, wsUrl: target.webSocketDebuggerUrl };
}

export class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      const slot = msg.id && this.pending.get(msg.id);
      if (!slot) return;
      this.pending.delete(msg.id);
      msg.error ? slot.reject(new Error(JSON.stringify(msg.error))) : slot.resolve(msg.result);
    });
    ws.addEventListener("close", () => {
      for (const [, slot] of this.pending) slot.reject(new Error("CDP socket closed"));
      this.pending.clear();
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    const cdp = new CDP(ws);
    cdp.send("Runtime.enable").catch(() => {});
    cdp.send("Page.enable").catch(() => {});
    return cdp;
  }

  send(method, params = {}, timeoutMs = 30000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluate JS in the page and return the JSON-serialisable result. */
  async evaluate(expression, { awaitPromise = true, timeout = 30000 } = {}) {
    const r = await this.send(
      "Runtime.evaluate",
      { expression, awaitPromise, returnByValue: true, timeout },
      timeout + 5000,
    );
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(`page JS error: ${d.exception?.description ?? d.text ?? "unknown"}`);
    }
    return r.result?.value;
  }

  async url() {
    try {
      return await this.evaluate("location.href", { awaitPromise: false });
    } catch {
      return null;
    }
  }

  async close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

export async function connectTab(port, url) {
  const { wsUrl } = await openTab(port, url);
  return CDP.connect(wsUrl);
}

/** Kill the browser and all of its child processes. */
export function killBrowser(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  try {
    execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }
}

export { sleep };
