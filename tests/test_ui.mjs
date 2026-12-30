#!/usr/bin/env node
// Multaqa UI regression suite: the real web app in headless Chrome (desktop 1440x900, then iPhone 390x844).
// Node 24 built-ins only (fetch, WebSocket); Chrome is driven over the DevTools protocol. No npm packages.
//
// Safety: everything runs against a throwaway copy of the app (temp folder multaqa-ui-*), with two temp spaces,
// its own servers on free 127.0.0.1 ports, a sanitized environment, and a Chrome that can only reach 127.0.0.1.
// The server runs with --no-ai (and /api/ask is answered by this script), the app copy has no git remote
// (so /api/about has nothing to fetch). It never touches the configured data folder, the real spaces or the real ports.
//
// Usage: node tests/test_ui.mjs      (CHROME=/path/to/chrome to override)

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const LEGACY_PREFIX = "oldapp-", LEGACY_THEME = "Old green";   // synthetic stand-ins for the legacy names

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- results ----------
// KNOWN maps a check name (without the "desktop: " / "iphone: " prefix) to the real app bug it exposes.
// A known check is expected to fail (XFAIL, not counted); if it starts passing, that is reported as a failure
// so the entry gets removed.
const KNOWN = {
};
let failures = 0, xfails = 0, passes = 0;
const knownKey = (name) => name.replace(/^(desktop|iphone): /, (m, k) => (k === "iphone" ? "phone: " : ""));

function record(ok, name, detail = "") {
  const known = KNOWN[knownKey(name)] || KNOWN[name.replace(/^(desktop|iphone): /, "")];
  if (known) {
    if (ok) { failures++; console.log(`FAIL ${name} (listed as a known bug but it passes now: remove it from KNOWN)`); }
    else { xfails++; console.log(`XFAIL ${name} (known: ${known})`); }
    return ok;
  }
  if (ok) { passes++; console.log(`PASS ${name}`); }
  else { failures++; console.log(`FAIL ${name}${detail ? ` - ${detail}` : ""}`); }
  return ok;
}

async function check(name, fn) {
  try {
    const res = await fn();
    if (res === true || res === undefined) return record(true, name);
    return record(false, name, String(res));
  } catch (err) {
    return record(false, name, err?.message || String(err));
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(typeof msg === "function" ? msg() : msg);
}

async function waitFor(fn, { timeout = 8000, interval = 60, msg = "condition timed out" } = {}) {
  const end = Date.now() + timeout;
  let lastErr = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await sleep(interval);
  }
  throw new Error(lastErr ? `${msg}: ${lastErr.message}` : msg);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function localISO(d = new Date()) {
  const x = new Date(d.getTime() - d.getTimezoneOffset() * 6e4);
  return x.toISOString().slice(0, 10);
}


// ---------- tiny CDP client ----------
class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const onOpen = () => { cleanup(); resolve(); };
      const onErr = (e) => { cleanup(); reject(new Error(e.message || "WebSocket error")); };
      const cleanup = () => {
        this.ws.removeEventListener("open", onOpen);
        this.ws.removeEventListener("error", onErr);
      };
      this.ws.addEventListener("open", onOpen);
      this.ws.addEventListener("error", onErr);
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result || {});
      } else if (msg.method) {
        const fns = this.listeners.get(msg.method);
        if (fns) for (const fn of fns) fn(msg.params || {}, msg.sessionId || null);
      }
    });
  }
  send(method, params = {}, sessionId = undefined, timeout = 15000) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, method });
      this.ws.send(JSON.stringify(payload));
    });
  }
  on(event, fn) {
    let arr = this.listeners.get(event);
    if (!arr) this.listeners.set(event, (arr = []));
    arr.push(fn);
    return () => {
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    };
  }
  close() {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("CDP closed"));
    }
    this.pending.clear();
    try { this.ws?.close(); } catch {}
  }
}

// ---------- page harness ----------
async function createPass(cdp, { appBase, boardBase, width, height, mobile, touch, dpr }) {
  const boardOrigin = new URL(boardBase).origin;
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });

  const childSessions = new Set();
  const contexts = new Map(); // contextId -> { origin, frameId, sessionId }
  const errors = [];
  const cspViolations = [];
  let allowNetworkStatus = null; // e.g. /status of 40[09]/ when testing negative paths
  let askIntercepted = 0;
  let mockBatch409 = null; // { element: {...} }

  const recordError = (kind, text) => {
    if (allowNetworkStatus && allowNetworkStatus.test(text)) return;
    errors.push(`[${kind}] ${text}`);
  };
  const recordCsp = (text) => cspViolations.push(text);

  const offs = [];
  const isOurs = (sid) => sid === sessionId || childSessions.has(sid);

  offs.push(cdp.on("Runtime.executionContextCreated", (params, sid) => {
    if (!isOurs(sid)) return;
    const ctx = params.context || {};
    contexts.set(ctx.id, { origin: ctx.origin || "", frameId: ctx.auxData?.frameId || "", sessionId: sid, isDefault: !!ctx.auxData?.isDefault });
  }));
  offs.push(cdp.on("Runtime.executionContextDestroyed", (params, sid) => {
    if (!isOurs(sid)) return;
    contexts.delete(params.executionContextId);
  }));
  offs.push(cdp.on("Runtime.executionContextsCleared", (_, sid) => {
    for (const [k, v] of contexts) if (v.sessionId === sid) contexts.delete(k);
  }));
  offs.push(cdp.on("Runtime.exceptionThrown", (params, sid) => {
    if (!isOurs(sid)) return;
    const d = params.exceptionDetails || {};
    const msg = d.exception?.description || d.text || "uncaught exception";
    if (/content security policy|csp/i.test(msg)) recordCsp(msg);
    else recordError("exception", msg);
  }));
  offs.push(cdp.on("Runtime.consoleAPICalled", (params, sid) => {
    if (!isOurs(sid)) return;
    if (params.type !== "error") return;
    const txt = (params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
    if (/\[MULTAQA-CSP\]/.test(txt)) recordCsp(txt);
    else if (/content security policy|violates the following|refused to/i.test(txt)) recordCsp(txt);
    else recordError("console.error", txt);
  }));
  offs.push(cdp.on("Log.entryAdded", (params, sid) => {
    if (!isOurs(sid)) return;
    const e = params.entry || {};
    const txt = `${e.text || ""}${e.url ? ` (${e.url})` : ""}`;
    if (e.source === "security" || /content security policy|violates the following|refused to apply inline style|refused to/i.test(txt)) {
      recordCsp(txt);
    } else if (e.level === "error") {
      recordError(`log:${e.source || "browser"}`, txt);
    }
  }));

  const handleFetchPaused = async (params, sid) => {
    if (!isOurs(sid)) return;
    const { requestId, request } = params;
    const url = request.url || "";
    try {
      if (url.includes("/api/ask")) {
        askIntercepted++;
        const stream = [
          JSON.stringify({ t: "start", session: "test-session" }),
          JSON.stringify({ t: "delta", text: "Canned AI reply from test harness." }),
          JSON.stringify({ t: "done", session: "test-session", changed: false, seconds: 0.1 }),
        ].join("\n") + "\n";
        await cdp.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: 200,
          responseHeaders: [
            { name: "Content-Type", value: "application/x-ndjson; charset=utf-8" },
            { name: "Cache-Control", value: "no-store" },
          ],
          body: Buffer.from(stream, "utf8").toString("base64"),
        }, sid);
        return;
      }
      if (url.includes("/api/state")) {
        const res = await fetch(url, { cache: "no-store" });
        const json = await res.json();
        json.ai = true; // Ensure Ask AI UI tests run even when `claude` binary is absent.
        await cdp.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: res.status,
          responseHeaders: [
            { name: "Content-Type", value: "application/json; charset=utf-8" },
            { name: "Cache-Control", value: "no-store" },
          ],
          body: Buffer.from(JSON.stringify(json), "utf8").toString("base64"),
        }, sid);
        return;
      }
      if (url.includes("/api/batch") && mockBatch409 && /"expect"/.test(request.postData || "")) {
        const mock = mockBatch409;
        mockBatch409 = null;   // one answer only: what the board does next goes to the real server
        const payload = {
          error: mock.element ? "someone changed this text while you were editing it" : "someone deleted this while you were editing it",
          conflict: true,
          element: mock.element ?? null,
        };
        await cdp.send("Fetch.fulfillRequest", {
          requestId,
          responseCode: 409,
          responseHeaders: [
            { name: "Content-Type", value: "application/json; charset=utf-8" },
            { name: "Cache-Control", value: "no-store" },
          ],
          body: Buffer.from(JSON.stringify(payload), "utf8").toString("base64"),
        }, sid);
        return;
      }
      await cdp.send("Fetch.continueRequest", { requestId }, sid);
    } catch {
      try { await cdp.send("Fetch.continueRequest", { requestId }, sid); } catch {}
    }
  };
  offs.push(cdp.on("Fetch.requestPaused", handleFetchPaused));

  const setupChild = async (sid) => {
    childSessions.add(sid);
    try {
      await cdp.send("Runtime.enable", {}, sid);
      await cdp.send("Log.enable", {}, sid);
      await cdp.send("Fetch.enable", {
        patterns: [{ urlPattern: "*/api/batch*" }],
      }, sid);
    } catch {}
  };
  offs.push(cdp.on("Target.attachedToTarget", (params, sid) => {
    if (sid !== sessionId) return;
    if (params.targetInfo?.type === "iframe") setupChild(params.sessionId);
  }));

  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send("Runtime.enable", {}, sessionId);
  await cdp.send("Log.enable", {}, sessionId);
  await cdp.send("DOM.enable", {}, sessionId);
  await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
  await cdp.send("Fetch.enable", {
    patterns: [
      { urlPattern: "*/api/ask*" },
      { urlPattern: "*/api/state*" },
      { urlPattern: "*/api/batch*" },
    ],
  }, sessionId);

  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      document.addEventListener("securitypolicyviolation", (e) => {
        console.error("[MULTAQA-CSP] " + e.violatedDirective + " blocked=" + e.blockedURI);
      });
    `,
  }, sessionId);

  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: dpr,
    mobile,
  }, sessionId);
  await cdp.send("Emulation.setTouchEmulationEnabled", {
    enabled: touch,
    maxTouchPoints: touch ? 5 : 1,
  }, sessionId);

  const evalJS = async (expression, { sid = sessionId, contextId = undefined, awaitPromise = true } = {}) => {
    const params = { expression, returnByValue: true, awaitPromise };
    if (contextId !== undefined) params.contextId = contextId;
    const res = await cdp.send("Runtime.evaluate", params, sid);
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "eval error");
    }
    return res.result?.value;
  };

  const findBoardContext = () => {
    for (const [id, ctx] of contexts) {
      if (ctx.isDefault && ctx.origin === boardOrigin) return { contextId: id, sid: ctx.sessionId };
    }
    for (const [id, ctx] of contexts) {
      if (ctx.origin === boardOrigin) return { contextId: id, sid: ctx.sessionId };
    }
    return null;
  };

  const boardEval = async (expression, { awaitPromise = true } = {}) => {
    const ctx = await waitFor(findBoardContext, { timeout: 8000, msg: "whiteboard iframe context not found" });
    return evalJS(expression, { sid: ctx.sid, contextId: ctx.contextId, awaitPromise });
  };

  const navigate = async (urlOrHash) => {
    const target = urlOrHash.startsWith("http") ? urlOrHash : `${appBase}/${urlOrHash}`;
    await cdp.send("Page.navigate", { url: target }, sessionId);
    await waitFor(() => evalJS(`document.readyState === "complete" && !!document.querySelector("#main .head")`), {
      timeout: 8000,
      msg: `page did not load: ${target}`,
    });
    await sleep(180);
  };

  const setHash = async (hash) => {
    await evalJS(`location.hash = ${JSON.stringify(hash)}`);
    await sleep(260);
  };

  const setViewportHeight = async (h, w = width) => {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: w,
      height: h,
      deviceScaleFactor: dpr,
      mobile,
    }, sessionId);
    await sleep(280);
  };

  const pressKey = async (key, code = key, vk = undefined, modifiers = 0) => {
    const base = { key, code, modifiers };
    if (vk !== undefined) base.windowsVirtualKeyCode = vk;
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...base }, sessionId);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sessionId);
  };

  const touchTap = async (x, y) => {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, radiusX: 8, radiusY: 8, force: 1, id: 1 }] }, sessionId);
    await sleep(40);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sessionId);
  };

  const touchSwipe = async (x0, y0, x1, y1, { steps = 8, durationMs = 220, onMid = null } = {}) => {
    await cdp.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: x0, y: y0, radiusX: 10, radiusY: 10, force: 1, id: 1 }],
    }, sessionId);
    const stepDelay = Math.max(12, Math.floor(durationMs / steps));
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const x = Math.round(x0 + (x1 - x0) * t);
      const y = Math.round(y0 + (y1 - y0) * t);
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y, radiusX: 10, radiusY: 10, force: 1, id: 1 }],
      }, sessionId);
      if (onMid && i === Math.ceil(steps / 2)) await onMid();
      await sleep(stepDelay);
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sessionId);
    await sleep(220);
  };

  const mouseClick = async (x, y) => {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, sessionId);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, sessionId);
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }, sessionId);
  };

  const close = async () => {
    for (const off of offs) off();
    try { await cdp.send("Target.closeTarget", { targetId }); } catch {}
  };

  return {
    sessionId,
    evalJS,
    boardEval,
    navigate,
    setHash,
    setViewportHeight,
    reducedMotion: value => cdp.send("Emulation.setEmulatedMedia", {
      features: value ? [{ name: "prefers-reduced-motion", value }] : [],
    }, sessionId),
    pressKey,
    touchTap,
    mouseClick,
    touchSwipe,
    errors,
    cspViolations,
    getAskIntercepted: () => askIntercepted,
    setMockBatch409: (v) => { mockBatch409 = v; },
    withAllowedNetwork: async (re, fn) => {
      const prev = allowNetworkStatus;
      allowNetworkStatus = re;
      try { return await fn(); }
      finally { allowNetworkStatus = prev; }
    },
    clearStorage: async () => {
      await evalJS(`localStorage.clear(); sessionStorage.clear();`);
    },
    clearErrors: () => {
      errors.length = 0;
      cspViolations.length = 0;
    },
    close,
  };
}


// ---------- stack: a throwaway copy of the app with two spaces, its own servers, nothing shared ----------
// Everything lives under one temp folder (multaqa-ui-*): app copy (no git remote, so /api/about cannot fetch),
// two spaces ("Team" with alpha + beta, "Just me" with secret), the app server (--no-ai) and the whiteboard child.
const GIT = (() => {
  try { return execFileSync("/usr/bin/which", ["git"], { encoding: "utf8" }).trim(); } catch { return "/usr/bin/git"; }
})();
const PY = (() => {
  if (process.env.PYTHON) return process.env.PYTHON;
  try { return execFileSync("/usr/bin/which", ["python3"], { encoding: "utf8" }).trim(); } catch { return "/usr/bin/python3"; }
})();

function cleanEnv(tmpHome, extra = {}) {
  return {
    PATH: [path.dirname(GIT), path.dirname(PY), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    HOME: tmpHome,
    TMPDIR: tmpHome,
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUTF8: "1",
    PYTHONNOUSERSITE: "1",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "UI Test", GIT_AUTHOR_EMAIL: "ui-test@example.invalid",
    GIT_COMMITTER_NAME: "UI Test", GIT_COMMITTER_EMAIL: "ui-test@example.invalid",
    NO_PROXY: "*",
    ...extra,
  };
}

function run(cmd, args, env, cwd) {
  return execFileSync(cmd, args, { env, cwd, stdio: "pipe", timeout: 60000, encoding: "utf8" });
}

function copyTree(src, dst) {
  fs.cpSync(src, dst, { recursive: true, filter: (s) => !s.includes("__pycache__") });
}

function waitExit(proc, ms) {
  return new Promise((resolve) => {
    if (!proc || proc.exitCode !== null || proc.signalCode) return resolve(true);
    const t = setTimeout(() => resolve(false), ms);
    proc.once("exit", () => { clearTimeout(t); resolve(true); });
  });
}

function killGroup(proc, signal) {
  if (!proc || !proc.pid) return;
  try { process.kill(-proc.pid, signal); } catch { try { proc.kill(signal); } catch {} }
}

async function stopProc(proc) {
  if (!proc) return;
  killGroup(proc, "SIGTERM");
  if (!(await waitExit(proc, 4000))) {
    killGroup(proc, "SIGKILL");
    await waitExit(proc, 3000);
  }
}

async function startStack(tmpBase, name, empty = false) {
  const dir = path.join(tmpBase, name);
  const home = path.join(dir, "home");
  const app = path.join(dir, "app");
  const team = path.join(dir, "team");
  const mine = path.join(dir, "mine");
  const spacesFile = path.join(dir, "spaces.json");
  const spacesHome = path.join(dir, "new-spaces");
  for (const d of [home, path.join(app, "tools"), path.join(app, "whiteboard"), team, mine, spacesHome]) fs.mkdirSync(d, { recursive: true });

  // app code only (never local/, .git or real projects)
  fs.copyFileSync(path.join(ROOT, "server.py"), path.join(app, "server.py"));
  fs.copyFileSync(path.join(ROOT, "whiteboard", "server.py"), path.join(app, "whiteboard", "server.py"));
  for (const f of fs.readdirSync(path.join(ROOT, "tools"))) {
    if (/\.(py|sh)$/.test(f)) fs.copyFileSync(path.join(ROOT, "tools", f), path.join(app, "tools", f));
  }
  copyTree(path.join(ROOT, "web"), path.join(app, "web"));
  // The real app may carry a marked block of legacy browser-storage names (or none, in the public build).
  // Whatever it holds, the tests run against synthetic ones so the migration is tested without real names.
  {
    const f = path.join(app, "web", "app.js");
    const src = fs.readFileSync(f, "utf8");
    // the private copy has the marked block; the public snapshot (tools/strip-private.py) has `const LEGACY = null;`
    let re = /\/\/ legacy-migration:begin[\s\S]*?\/\/ legacy-migration:end/;
    if (!re.test(src)) re = /^const LEGACY = null;$/m;
    if (!re.test(src)) throw new Error("web/app.js has neither the legacy-migration block nor `const LEGACY = null;`");
    fs.writeFileSync(f, src.replace(re, `const LEGACY = {prefix: ${JSON.stringify(LEGACY_PREFIX)}, theme: ${JSON.stringify(LEGACY_THEME)}};`));
  }
  copyTree(path.join(ROOT, "whiteboard", "web"), path.join(app, "whiteboard", "web"));

  const env = cleanEnv(home, { MULTAQA_DATA: team, MULTAQA_SPACES: spacesFile, MULTAQA_SPACES_HOME: spacesHome });
  const gitInit = (d) => {
    run(GIT, ["init", "-q", "-b", "main"], env, d);
    run(GIT, ["config", "core.symlinks", "false"], env, d);
  };
  gitInit(app);
  run(GIT, ["add", "-A"], env, app);
  run(GIT, ["commit", "-qm", "Temporary app source"], env, app);

  for (const d of [team, mine]) {
    fs.mkdirSync(path.join(d, "projects"), { recursive: true });
    fs.mkdirSync(path.join(d, "boards"), { recursive: true });
    gitInit(d);
    fs.writeFileSync(path.join(d, ".gitignore"), "boards/.history/\n");
  }
  fs.writeFileSync(spacesFile, JSON.stringify(empty ? [{ id: "team", path: team, name: "Team" }] : [
    { id: "team", path: team, name: "Team" },
    { id: "mine", path: mine, name: "Just me" },
  ]));

  if (!empty) seedProjects(app, env, dir);
  for (const d of [team, mine]) {
    run(GIT, ["add", "-A"], env, d);
    run(GIT, ["commit", "-qm", "Initial data"], env, d);
  }

  const appPort = await freePort();
  const boardPort = await freePort();
  const log = fs.openSync(path.join(dir, "server.log"), "w");
  const proc = spawn(PY, [path.join(app, "server.py"), "--port", String(appPort), "--board-port", String(boardPort), "--auto-sync", "0", "--no-ai"], {
    cwd: app, env, stdio: ["ignore", log, log], detached: true,
  });
  fs.closeSync(log);
  const appBase = `http://127.0.0.1:${appPort}`;
  const boardBase = `http://127.0.0.1:${boardPort}`;
  const stack = { dir, app, team, mine, appBase, boardBase, proc, env, home };
  stack.stop = async () => {
    await stopProc(proc);
    try { execFileSync("/usr/bin/pkill", ["-f", path.join(app, "whiteboard", "server.py")], { stdio: "ignore" }); } catch {}
  };
  try {
    await waitFor(async () => {
      if (proc.exitCode !== null) throw new Error("server exited: " + fs.readFileSync(path.join(dir, "server.log"), "utf8").slice(-600));
      const r = await fetch(`${appBase}/api/projects`, { cache: "no-store" });
      const j = await r.json();
      // make sure the thing that answers is our server (it knows our seeded projects)
      if (empty) return r.ok && Array.isArray(j) && j.length === 0;
      return r.ok && j.some((x) => x.slug === "alpha") && j.some((x) => x.slug === "secret");
    }, { timeout: 15000, interval: 150, msg: "app server did not start" });
    if (!empty) await waitFor(async () => (await fetch(`${boardBase}/api/board?b=alpha`)).ok, { timeout: 15000, interval: 150, msg: "whiteboard server did not start" });
  } catch (e) {
    await stack.stop();
    throw e;
  }
  return stack;
}

function seedProjects(app, env, dir) {
  const today = localISO();
  const tomorrow = localISO(new Date(Date.now() + 864e5));
  const py = `
import datetime, json, os, sys
sys.path.insert(0, os.path.join(${JSON.stringify(app)}, "tools"))
import hub

today = ${JSON.stringify(today)}
tomorrow = ${JSON.stringify(tomorrow)}

alpha = hub.create_project("Alpha Project", "alpha", "Primary regression test project", "team")
beta = hub.create_project("Beta Lab", "beta", "Secondary regression test project", "team")
secret = hub.create_project("Secret Notes", "secret", "Only on this computer", "mine")

now = datetime.datetime.now()
alpha.post("general", "Alice", "Welcome to Alpha ALPHA_ONLY_TOKEN SHARED_SEARCH_TOKEN", login="phone@example.invalid", now=now - datetime.timedelta(minutes=20))
first_key = alpha.messages("general")[0]["key"]
alpha.post("general", "Bob", "Initial reply from Bob", now=now - datetime.timedelta(minutes=10), reply_to=first_key)
alpha.react("general", first_key, "\\U0001F44D", "Bob", True)
alpha.post("general", "Alice", "Third message to make chat scroll cleanly", now=now - datetime.timedelta(minutes=5))
base = now.replace(second=0, microsecond=0) - datetime.timedelta(minutes=7)
for i in range(8):   # one author, one minute: enough lines to scroll, and replies to them carry "#n"
    alpha.post("general", "Zed", "Seed line %d for scrolling.\\nSecond line %d." % (i, i), now=base + datetime.timedelta(seconds=i * 2))

beta.post("general", "Dana", "Hello from Beta BETA_ONLY_TOKEN SHARED_SEARCH_TOKEN", now=now - datetime.timedelta(minutes=8))
secret.post("general", "Eve", "Private note SECRET_ONLY_TOKEN", now=now - datetime.timedelta(minutes=3))

t1 = alpha.add_todo({"text": "Decide launch date", "who": "Alice", "group": "Decide"}, "Alice")
t2 = alpha.add_todo({"text": "Draft release notes", "who": "Bob", "group": "Next"}, "Bob")
t3 = alpha.add_todo({"text": "Old finished task", "who": "Alice", "group": "Done"}, "Alice")
alpha.tick_todo(t3["id"], True, "Alice")
alpha.comment_todo(t1["id"], "Bob", "Ready to discuss soon")

alpha.add_event({"title": "Design sync", "start": today, "time": "10:00", "duration": 60, "who": "Alice", "where": "https://meet.example.test", "notes": "Review desktop and phone UI"})
alpha.add_event({"title": "Overlap review", "start": today, "time": "10:30", "duration": 60, "who": "Bob"})
alpha.add_event({"title": "All-day sprint day", "start": today, "who": "Team"})
alpha.add_event({"title": "Milestone: Beta launch", "start": tomorrow, "who": "Team"})

beta.add_event({"title": "Team walk", "start": tomorrow, "time": "16:00", "who": "Dana", "where": "Elm Street"})
beta.add_event({"title": "Milestone: Finish", "start": tomorrow, "time": "18:00"})

alpha.save_doc("notes/plan.md", "# Alpha Plan\\n\\nInitial plan text with SHARED_SEARCH_TOKEN.\\n")
alpha.save_doc("beds.md", "# Garden plan\\n\\n| Bed | Crop |\\n| :--- | ---: |\\n| 🌟 إِدَارَة | Beans |\\n")
alpha.save_doc("notes/conflict.md", "# Conflict doc\\n\\nOriginal text.\\n")
alpha.links_file.write_text(json.dumps([
    {"title": "Alpha live site", "url": "https://alpha.example.test", "site": True},
    {"title": "Docs link", "url": "https://docs.example.test"}
], indent=2) + "\\n", encoding="utf-8")

board_data = {"board": "alpha", "version": 1, "elements": [
    {"id": "e1", "type": "sticky", "x": 120, "y": 140, "w": 180, "h": 180, "color": "yellow", "text": "Seed sticky"}]}
hub.board_file("alpha").write_text(json.dumps(board_data, indent=1) + "\\n", encoding="utf-8")
`;
  run(PY, ["-c", py], env, dir);
}

async function postJson(base, pathname, body) {
  const r = await fetch(base + pathname, { method: "POST", headers: { "Content-Type": "application/json", "X-Multaqa-Client": "test" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function getJson(base, pathname) {
  const r = await fetch(base + pathname, { cache: "no-store" });
  return { status: r.status, json: await r.json().catch(() => null) };
}

// ---------- Chrome ----------
async function startChrome(tmpBase) {
  const profile = path.join(tmpBase, "chrome-profile");
  fs.mkdirSync(profile, { recursive: true });
  const port = await freePort();
  const proc = spawn(CHROME, [
    "--headless=new",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--remote-allow-origins=*",
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-dev-shm-usage", "--disable-extensions",
    // nothing but 127.0.0.1: no update checks, sync, safe-browsing pings, DNS for anything else
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--disable-background-networking", "--disable-sync", "--disable-component-update", "--disable-default-apps",
    "--disable-domain-reliability", "--no-pings", "--metrics-recording-only", "--disable-features=OptimizationHints,Translate,MediaRouter",
    "about:blank",
  ], { stdio: "ignore", detached: true });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitFor(async () => (await fetch(`${base}/json/version`)).ok, { timeout: 15000, interval: 150, msg: "Chrome did not start" });
    const ver = await (await fetch(`${base}/json/version`)).json();
    const cdp = new CDP(ver.webSocketDebuggerUrl);
    await cdp.connect();
    return { proc, cdp, stop: async () => { try { cdp.close(); } catch {} await stopProc(proc); } };
  } catch (e) {
    await stopProc(proc);
    throw e;
  }
}

// ---------- shared test helpers ----------
const q = JSON.stringify;

async function setUserName(p, name = "Tester") {
  await p.evalJS(`
    (() => {
      localStorage.setItem("multaqa-me", ${q(name)});
      const el = document.querySelector("#me");
      if (el) { el.value = ${q(name)}; el.dispatchEvent(new Event("change")); }
    })()
  `);
  await sleep(150);
}

async function waitMainContains(p, text, timeout = 8000) {
  try {
    await waitFor(() => p.evalJS(`document.querySelector("#main")?.innerText.includes(${q(text)})`), { timeout, msg: `expected #main to contain ${q(text)}` });
  } catch (e) {
    const seen = await p.evalJS(`document.querySelector("#main")?.innerText.replace(/\\s+/g, " ").slice(0, 300)`).catch(() => "?");
    throw new Error(`${e.message}; the page says: ${seen}`);
  }
}

async function clearToast(p) {
  await p.evalJS(`(() => { const t = document.querySelector("#toast"); if (t) { t.textContent = ""; t.classList.remove("show"); } })()`);
}
async function waitToast(p, re, msg) {
  await waitFor(() => p.evalJS(`new RegExp(${q(re.source)}, ${q(re.flags)}).test(document.querySelector("#toast")?.textContent || "")`), {
    msg: msg || `toast matching ${re} did not appear`,
  });
}

async function go(p, hash, readyJs) {
  await p.setHash(hash);
  if (readyJs) await waitFor(() => p.evalJS(readyJs), { msg: `${hash} did not render (${readyJs})` });
}

// click something the way a finger would (a real touch at its centre), or the plain DOM click on desktop
async function tapSel(p, sel) {
  const pt = await p.evalJS(`
    (() => {
      const el = document.querySelector(${q(sel)});
      if (!el) return null;
      el.scrollIntoView({ block: "center", inline: "center" });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()
  `);
  assert(pt, `nothing matches ${sel}`);
  await sleep(60);
  await p.touchTap(pt.x, pt.y);
}

// Composite translucent backgrounds over their ancestors before computing text contrast.
function contrast(el) {
  const rgba = color => color.match(/[\d.]+/g).map(Number);
  const background = node => {
    const [r, g, b, a = 1] = rgba(getComputedStyle(node).backgroundColor);
    if (a === 1) return [r, g, b];
    const under = background(node.parentElement);
    return [r, g, b].map((v, i) => a * v + (1 - a) * under[i]);
  };
  const luminance = rgb => {
    const [r, g, b] = rgb.map(x => x / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
    return .2126 * r + .7152 * g + .0722 * b;
  };
  const fg = luminance(rgba(getComputedStyle(el).color)), bg = luminance(background(el));
  return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
}

// ---------- phone tap targets and accessible names ----------
async function checkChoice(p, selector) {
  assert(await p.evalJS(`(() => {
    const el = document.querySelector(${q(selector)}), mark = getComputedStyle(el, "::before");
    return el.offsetWidth >= 44 && el.offsetHeight >= 44 && mark.width === "22px" && mark.height === "22px" &&
      getComputedStyle(el).accentColor !== "auto";
  })()`), selector + " should have a small mark in a full tap target");
  assert(await p.evalJS(`(() => {
    const input = document.querySelector(${q(selector)}), row = input.parentElement;
    const group = row.closest(".task-group, .space-kinds, .ed-bar"), old = group.dir;
    const heading = group.querySelector("h2, legend") || row;
    try {
      return ["ltr", "rtl"].every(dir => {
        group.dir = dir;
        const r = input.getBoundingClientRect(), rtl = dir === "rtl", edge = rtl ? "right" : "left";
        const range = document.createRange();
        range.selectNodeContents(input.nextSibling);
        const label = input.matches(".check") ? input.nextSibling.getBoundingClientRect() : range.getBoundingClientRect();
        const gap = rtl ? r.left - label.right : label.left - r.right;
        const inset = (44 - 22 + parseFloat(getComputedStyle(input).paddingInlineStart)) / 2;
        return r.left >= 0 && r.right <= innerWidth && gap >= 0 && gap + 22 - inset >= 8 && gap + 22 - inset <= 10.5 &&
          Math.abs(r[edge] + (rtl ? -inset : inset) - heading.getBoundingClientRect()[edge]) < 1;
      });
    } finally { group.dir = old; }
  })()`), selector + " mark alignment or label gap");
}

async function checkTapTargets(p, label) {
  await check(`${label}: no horizontal overflow on phone`, async () => {
    const m = await p.evalJS(`({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })`);
    assert(m.sw <= m.iw + 1, `scrollWidth=${m.sw} > innerWidth=${m.iw}`);
  });
  await check(`${label}: phone tap targets are at least 40x40 px`, async () => {
    const small = await p.evalJS(`
      (() => {
        const out = [];
        const sels = "button, a.btn, a.hc-site, a.home-card, .icon-btn, input[type=checkbox], input[type=radio], select, .skip-not";
        for (const el of document.querySelectorAll(sels)) {
          const st = getComputedStyle(el);
          if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) continue;
          if (el.closest("[hidden]")) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.right <= 0 || r.left >= innerWidth || r.bottom <= 0 || r.top >= innerHeight) continue;   // not on screen
          if (r.width < 39.5 || r.height < 39.5) {
            out.push((el.id ? "#" + el.id : el.tagName.toLowerCase()) + (el.className && typeof el.className === "string" ? "." + el.className.trim().split(/\\s+/)[0] : "") + "(" + Math.round(r.width) + "x" + Math.round(r.height) + ")");
          }
        }
        return [...new Set(out)];
      })()
    `);
    assert(small.length === 0, () => `under 40x40: ${small.slice(0, 14).join(", ")}${small.length > 14 ? ` (+${small.length - 14} more)` : ""}`);
  });
}

async function checkNames(p, label) {
  await check(`${label}: every visible button and field has an accessible name`, async () => {
    const bad = await p.evalJS(`
      (() => {
        const out = [];
        for (const b of document.querySelectorAll("button, input:not([type=hidden]), textarea, select")) {
          const st = getComputedStyle(b);
          if (st.display === "none" || st.visibility === "hidden" || b.closest("[hidden]")) continue;
          const r = b.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const labelledBy = (b.getAttribute("aria-labelledby") || "").split(/\\s+/).map(id => document.getElementById(id)?.textContent?.trim() || "").join(" ").trim();
          const wrap = b.closest("label")?.textContent?.trim() || "";
          const name = (b.getAttribute("aria-label") || labelledBy || (b.tagName === "BUTTON" ? b.textContent : "") || b.getAttribute("title") || b.getAttribute("placeholder") || wrap || "").trim();
          if (!name) out.push(b.outerHTML.slice(0, 120));
        }
        return out;
      })()
    `);
    assert(bad.length === 0, `unnamed: ${bad.join(" | ")}`);
  });
}

// ---------- whiteboard helpers (board server on its own port) ----------
async function boardOps(stack, ops, board = "alpha") {
  const r = await postJson(stack.boardBase, `/api/batch?b=${board}`, { ops });
  assert(r.status === 200, `board write failed ${r.status}: ${JSON.stringify(r.json)}`);
}
async function boardElements(stack, board = "alpha") {
  const r = await getJson(stack.boardBase, `/api/board?b=${board}`);
  return r.json?.elements || [];
}
const sticky = (id, text, x = 120, y = 140) => ({ id, type: "sticky", x, y, w: 180, h: 180, color: "yellow", text });

async function openBoard(c, readyId) {
  const { p } = c;
  await go(p, "#/alpha/home", `document.querySelector("#ws-name")?.textContent === "Alpha Project"`);
  await p.setHash("#/alpha/board");
  await waitFor(() => p.evalJS(`document.body.classList.contains("board-full") && !!document.querySelector(".board-exit") && !!document.querySelector("iframe.boardframe")`),
    { msg: "board did not enter full-screen mode" });
  await waitFor(() => p.boardEval(`document.querySelector("#status")?.classList.contains("live") && !!document.querySelector('.el[data-id=${q(readyId)}]')`),
    { timeout: 12000, msg: `whiteboard did not become live with ${readyId}` });
  // the saved view of an earlier pass may have the note off screen: fit everything, then wait until it holds still
  await p.boardEval(`document.querySelector("#fit").click()`);
  let last = "";
  await waitFor(async () => {
    const r = await p.boardEval(`JSON.stringify(document.querySelector('.el[data-id=${q(readyId)}]').getBoundingClientRect())`);
    const same = r === last; last = r; return same;
  }, { timeout: 5000, interval: 150, msg: "board view did not settle" });
}

async function pageCenterOf(c, id) {
  const { p } = c;
  const fr = await p.evalJS(`(() => { const r = document.querySelector("iframe.boardframe").getBoundingClientRect(); return { left: r.left, top: r.top }; })()`);
  const el = await p.boardEval(`(() => { const r = document.querySelector('.el[data-id=${q(id)}]').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
  return { x: Math.round(fr.left + el.x), y: Math.round(fr.top + el.y), w: el.w, h: el.h };
}

// select a note with a real click (mouse) or a single real tap (touch), once
async function selectNote(c, id) {
  const { p, isPhone } = c;
  // already selected (e.g. after Cancel): a second tap would count as "tap it twice" and open the editor
  if (await p.boardEval(`!document.querySelector("#selbar").hidden && sel.has(${q(id)})`)) return;
  const pt = await pageCenterOf(c, id);
  assert(pt.x > 0 && pt.y > 0 && pt.w > 8, `note ${id} is not on screen: ${JSON.stringify(pt)}`);
  if (isPhone) await p.touchTap(pt.x, pt.y); else await p.mouseClick(pt.x, pt.y);
  await waitFor(() => p.boardEval(`!document.querySelector("#selbar").hidden`), { msg: "selection bar did not appear" });
}

// edit a note's text. between() runs while the editor is open (before the text is handed in).
async function editNote(c, id, text, { finish = true } = {}) {
  const { p, isPhone } = c;
  await selectNote(c, id);
  await p.boardEval(`document.querySelector("#seledit").click()`);
  if (isPhone) {
    await waitFor(() => p.boardEval(`!!document.querySelector("#txtsheet textarea")`), { msg: "#txtsheet did not open" });
    await p.boardEval(`(() => { const ta = document.querySelector("#txtsheet textarea"); ta.value = ${q(text)}; ta.dispatchEvent(new Event("input")); })()`);
    if (finish) await p.boardEval(`document.querySelector("#txtsheet .done").click()`);
  } else {
    await waitFor(() => p.boardEval(`!!document.querySelector('.el[data-id=${q(id)}] .txt.editing')`), { msg: "text editor did not open" });
    await p.boardEval(`(() => { const n = document.querySelector('.el[data-id=${q(id)}] .txt.editing'); n.innerText = ${q(text)}; n.dispatchEvent(new Event("input", { bubbles: true })); })()`);
    if (finish) await p.boardEval(`document.querySelector('.el[data-id=${q(id)}] .txt.editing').dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))`);
  }
}

async function noteTextOnServer(stack, id) {
  return (await boardElements(stack)).find((e) => e.id === id)?.text;
}

async function closeBoard(p) {
  await p.evalJS(`document.querySelector(".board-exit").click()`);
  await waitFor(() => p.evalJS(`!document.body.classList.contains("board-full")`), { timeout: 20000, msg: "Close did not leave the full-screen board" });
}

// ---------- the pass ----------
async function runPass(label, cdp, opts, stack) {
  const isPhone = !!opts.mobile;
  const { appBase, boardBase } = stack;
  console.log(`\n=== ${label} (${opts.width}x${opts.height}) ===`);
  const p = await createPass(cdp, { appBase, boardBase, ...opts });
  const c = { p, label, isPhone, stack, opts };
  const stamp = `${label.toUpperCase()}_${Date.now()}`;
  try {
    await p.navigate("#/");
    await p.clearStorage();
    await p.navigate("#/");
    p.clearErrors();

    await check(`${label}: viewport media matches`, async () => {
      const m = await p.evalJS(`({ w: window.innerWidth, coarse: matchMedia("(pointer: coarse)").matches, narrow: matchMedia("(max-width: 760px)").matches })`);
      assert(m.w === opts.width, `innerWidth=${m.w}, expected ${opts.width}`);
      assert(m.coarse === isPhone, `pointer:coarse=${m.coarse}, expected ${isPhone}`);
      assert(m.narrow === isPhone, `max-width:760=${m.narrow}, expected ${isPhone}`);
    });

    await check(`${label}: failed poll shows host warning until contact resumes`, async () => {
      assert(await p.evalJS(`(async () => {
        const real = fetch;
        try {
          window.fetch = () => Promise.reject(new Error("offline"));
          await refresh(false);
          if ($("#disconnected").hidden || !$("#disconnected").textContent.includes("Last contact")) return false;
        } finally { window.fetch = real; }
        await refresh(false);
        return $("#disconnected").hidden;
      })()`), "host warning did not track connectivity");
    });

    // ===== 1. Home: grouped by space =====
    await check(`${label}: Home is grouped by space (Team, Just me)`, async () => {
      await waitFor(() => p.evalJS(`document.querySelectorAll(".home-card").length >= 3`), { msg: "home cards missing" });
      const info = await p.evalJS(`
        [...document.querySelectorAll(".space-sec")].map(s => ({
          name: s.querySelector(".space-head h2")?.textContent.trim(),
          tag: s.querySelector(".space-tag")?.textContent.trim(),
          local: !!s.querySelector(".space-tag.local"),
          cards: [...s.querySelectorAll(".home-card:not(.new) h2")].map(h => h.textContent.trim()),
          newCard: !!s.querySelector(".home-card.new"),
        }))
      `);
      assert(info.length === 2, `expected 2 space sections, got ${q(info)}`);
      assert(info[0].name === "Team" && q(info[0].cards.sort()) === q(["Alpha Project", "Beta Lab"]), q(info[0]));
      assert(info[1].name === "Just me" && q(info[1].cards) === q(["Secret Notes"]), q(info[1]));
      assert(info[1].local && /only on this computer/i.test(info[1].tag), `local space tag: ${q(info[1])}`);
      assert(info[0].tag, `team space tag: ${q(info[0])}`);   // (no GitHub remote in this fixture, so it is local too)
      assert(info[0].newCard && !info[1].newCard, "the New project card should sit once, in the first space");
    });

    await check(`${label}: local badge contrast in both themes`, async () => {
      const ratios = await p.evalJS(`(() => {
        const cls = document.documentElement.classList, was = cls.contains("dark");
        try { return [false, true].map(dark => { cls.toggle("dark", dark); return (${contrast})($(".space-tag.local")); }); }
        finally { cls.toggle("dark", was); }
      })()`);
      assert(ratios.every(r => r >= 4.5), q(ratios));
    });

    await check(`${label}: Arabic project summaries and Markdown list indentation`, async () => {
      assert(await p.evalJS(`(() => {
        const summary = $(".hc-desc"), old = summary.textContent;
        const doc = h("div", { class: "md", html: md("- English\\n\\n1. العربية") });
        document.body.append(doc);
        try {
          summary.textContent = "الملخص ABC";
          const en = getComputedStyle($("ul", doc)), ar = getComputedStyle($("ol", doc));
          return getComputedStyle(summary).direction === "rtl" && $(".hc-latest bdi") &&
            parseFloat(en.paddingLeft) > 10 && en.paddingRight === "0px" &&
            parseFloat(ar.paddingRight) > 10 && ar.paddingLeft === "0px";
        } finally { summary.textContent = old; doc.remove(); }
      })()`), "summary direction or list padding incorrect");
    });

    await check(`${label}: Home card facts (unread, open tasks, next up, live site link)`, async () => {
      const info = await p.evalJS(`
        (() => {
          const item = [...document.querySelectorAll(".home-item")].find(li => li.textContent.includes("Alpha Project"));
          if (!item) return null;
          const badge = item.querySelector(".home-card .badge")?.textContent.trim();
          const facts = Object.fromEntries([...item.querySelectorAll(".hc-facts div")].map(d => [d.querySelector("dt")?.textContent.trim(), d.querySelector("dd")?.textContent.trim()]));
          const site = item.querySelector("a.hc-site");
          return { badge, facts, siteHref: site?.getAttribute("href"), siteTarget: site?.getAttribute("target"), siteRel: site?.getAttribute("rel") || "" };
        })()
      `);
      assert(info, "Alpha Project card not found");
      assert(Number(info.badge) >= 3, `expected unread badge >= 3, got ${info.badge}`);
      assert(info.facts["Open tasks"] === "2", `expected Open tasks=2, got ${info.facts["Open tasks"]}`);
      // the all-day event sorts before the 10:00 meeting, so either is a correct "next up" for today
      assert(/Design sync|sprint day/.test(info.facts["Next"] || ""), `unexpected Next up: ${info.facts["Next"]}`);
      assert(info.siteHref === "https://alpha.example.test" && info.siteTarget === "_blank" && info.siteRel.includes("noopener"), q(info));
    });

    await check(`${label}: project cards keep counts and next event side by side`, async () => {
      const r = await p.evalJS(`(() => {
        const card = $(".home-card"), rect = s => $(s, card).getBoundingClientRect();
        return { title: getComputedStyle($(".head h1")).fontSize, section: getComputedStyle($("h2", card)).fontSize,
          body: getComputedStyle(document.body).fontSize, star: rect(".mark").width, sameRow: rect(".hc-open dt").top === rect(".hc-open dd").top &&
          rect(".hc-open").top === rect(".hc-next").top && rect(".hc-open").right < rect(".hc-next").left };
      })()`);
      assert(r.sameRow && r.star >= 44 && r.star <= 48 && r.section === "17px" &&
        r.title === (isPhone ? "22px" : "24px") && r.body === (isPhone ? "16px" : "15px"), q(r));
    });

    await check(`${label}: Ask AI not available on Home`, async () => {
      const st = await p.evalJS(`(() => { const b = document.querySelector("#ai-btn"); return { hidden: b?.hidden, display: b ? getComputedStyle(b).display : "missing", aiOpen: document.body.classList.contains("ai-open") }; })()`);
      assert(st.hidden && st.display === "none" && !st.aiOpen, q(st));
    });

    await checkNames(p, `${label} Home`);
    if (isPhone) await checkTapTargets(p, `${label} Home`);

    if (isPhone) {
      await check(`${label}: swipe right on Home does not open the hidden menu`, async () => {
        await p.touchSwipe(20, 400, 220, 400, { steps: 6, durationMs: 180 });
        const open = await p.evalJS(`document.body.classList.contains("nav-open")`);
        await p.evalJS(`document.body.classList.remove("nav-open")`);
        assert(!open, "the nav drawer opened on Home, where the sidebar is hidden");
        assert(await p.evalJS('!$("#bottom").offsetWidth && !$("#menu").offsetWidth && $(".brandline").offsetWidth > 0'), "empty drawer button still shown");
      });
    }

    await check(`${label}: search all projects (across spaces)`, async () => {
      await p.evalJS(`(() => { const q = document.querySelector("#q"); q.value = "SHARED_SEARCH_TOKEN"; q.focus(); })()`);
      await p.pressKey("Enter", "Enter", 13);
      await waitFor(() => p.evalJS(`location.hash.startsWith("#/search-all/") && document.querySelectorAll("ul.results li").length >= 2`), { msg: "all-project search did not return hits from both projects" });
      const text = await p.evalJS(`document.querySelector("ul.results").innerText`);
      assert(await p.evalJS('$("#q").getAttribute("aria-label") === "Search all projects"'), "wrong global search label");
      assert(await p.evalJS('$(".results .chip").querySelectorAll("bdi").length === 2'), "project and channel are not isolated");
      assert(text.includes("Alpha Project") && text.includes("Beta Lab"), `hits: ${text.slice(0, 200)}`);
      await p.evalJS(`(() => { const q = document.querySelector("#q"); q.value = "SECRET_ONLY_TOKEN"; q.focus(); })()`);
      await p.pressKey("Enter", "Enter", 13);
      await waitFor(() => p.evalJS(`document.querySelector("ul.results")?.innerText.includes("Secret Notes")`), { msg: "search did not find the note in the Just me space" });
    });

    await check(`${label}: open project from Home card`, async () => {
      await p.setHash("#/");
      await waitFor(() => p.evalJS(`document.querySelectorAll(".home-card").length >= 3`));
      await p.evalJS(`document.querySelector('a.home-card[href="#/alpha/home"]').click()`);
      await waitFor(() => p.evalJS(`location.hash === "#/alpha/home" && document.querySelector("#ws-name")?.textContent === "Alpha Project"`));
      assert(await p.evalJS(`!document.querySelector("#ai-btn").hidden`), "Ask AI button should be visible inside a project");
    });

    if (isPhone) await check(`${label}: project bar opens channel list and More, restores focus and clears the composer`, async () => {
      assert(await p.evalJS('$("#bottom").offsetHeight === 56 && $("#overview").matches("[aria-current]") && !$("#colors").offsetWidth && !$("#theme").offsetWidth && +$("#channels .badge").textContent > 0'), "bar, unread count or appearance");
      await tapSel(p, "#more");
      await waitFor(() => p.evalJS('!!$(".phone-menu:modal")'));
      assert(await p.evalJS('["Calendar","Docs","Whiteboards","Files","Links","Appearance","Settings"].every(s => $(".phone-menu").innerText.includes(s))'), "missing menu destinations");
      const dark = await p.evalJS('document.documentElement.classList.contains("dark")');
      await tapSel(p, ".phone-menu .theme-toggle");
      assert(await p.evalJS('document.documentElement.classList.contains("dark")') !== dark, "theme did not change from More");
      await tapSel(p, ".phone-menu .theme-toggle");
      await p.pressKey("Escape", "Escape", 27);
      await waitFor(() => p.evalJS('!$(".phone-menu") && document.activeElement === $("#more")'));
      await tapSel(p, "#channels");
      await waitFor(() => p.evalJS('!!$(".phone-menu:modal a[href$=general]")'));
      assert(await p.evalJS(`(() => {
        const cls = document.documentElement.classList, wasDark = cls.contains("dark");
        try {
          cls.add("dark");
          applyColors({ side: "#ffffff", action: "#14724c", accent: "#ebb820" });
          return (${contrast})($(".phone-menu .unread")) >= 4.5 && (${contrast})($("#bottom [aria-current]")) >= 4.5;
        } finally { cls.toggle("dark", wasDark); applyColors(savedColors()); }
      })()`), "unread channel or active tab lost contrast with a light sidebar");
      await tapSel(p, ".phone-menu a[href$=general]");
      await waitFor(() => p.evalJS('!!$("#composer textarea") && !$(".phone-menu")'));
      assert(await p.evalJS('$("#composer").getBoundingClientRect().bottom <= $("#bottom").getBoundingClientRect().top + 1'), "composer covered");
      await tapSel(p, "#tasks");
      await waitFor(() => p.evalJS('!!$(".task") && $("#tasks").matches("[aria-current]")'));
    });

    await check(`${label}: Overview shows the earliest event and opens it`, async () => {
      await go(p, "#/beta/home", '$(".event-link")?.innerText.includes("Team walk")');
      await waitFor(() => p.evalJS('!!$(".feed-meta time")'));
      assert(await p.evalJS(`$(".p-today.muted").firstChild.textContent === "Nothing scheduled today" &&
        $(".p-today a[href='#/beta/cal']").textContent === "See the calendar"`), "empty calendar message should be separate from the link");
      assert(await p.evalJS(`$(".hero-meta a[href='#/beta/todo']").textContent === "See tasks"`), "ambiguous progress action");
      const next = await p.evalJS('$(".event-link").innerText');
      assert(/4:00|16:00/.test(next) && next.includes("Dana") && next.includes("Elm Street"), next);
      assert(await p.evalJS(`$(".p-decide").children.length === 1 && $(".feed-meta time").innerText.length < 15`), "sparse sections or timestamp");
      if (!isPhone) {
        assert(await p.evalJS('$(".p-feed").offsetLeft > $(".summary").offsetLeft'), "wide columns missing");
        await p.evalJS('$("#ai-btn").click()');
        await waitFor(() => p.evalJS('$(".p-feed").offsetLeft === $(".summary").offsetLeft'));
        await p.evalJS('$("#ai-btn").click()');
      }
      await p.evalJS('$(".event-link").click()');
      await waitFor(() => p.evalJS('$(".cal-sheet:modal")?.innerText.includes("Team walk")'));
      await p.pressKey("Escape", "Escape", 27);
      await go(p, "#/alpha/home", '$(".head h1")?.innerText === "Alpha Project" && !!$(".overview")');
    });

    await check(`${label}: Arabic Overview excerpts stay under the author in both themes`, async () => {
      await waitFor(() => p.evalJS('!!$(".feed .one")'));
      assert(await p.evalJS(`(() => {
        const text = $(".feed .one"), old = text.textContent, cls = document.documentElement.classList, dark = cls.contains("dark");
        try {
          text.textContent = "بذور ABC";
          return [false, true].every(on => {
            cls.toggle("dark", on);
            const box = text.getBoundingClientRect(), author = $(".feed-meta b").getBoundingClientRect();
            return getComputedStyle(text).direction === "rtl" && box.width < 200 && Math.abs(box.left - author.left) < 2;
          });
        } finally { text.textContent = old; cls.toggle("dark", dark); }
      })()`), "detached excerpt or incorrect direction");
    });

    await check(`${label}: partial and total channel failures keep Overview honest and allow retry`, async () => {
      await p.evalJS(`(async () => {
        const real = fetch;
        try {
          window.fetch = (u, o) => String(u).includes("/api/channel/claude-log") ? Promise.reject(new Error("offline")) : real(u, o);
          await render();
          window.partialFeed = !!$(".feed li") && !!$(".p-feed [role=alert]");
          window.fetch = (u, o) => String(u).includes("/api/channel/") ? Promise.reject(new Error("offline")) : real(u, o);
          await render();
        } finally { window.fetch = real; }
      })()`);
      assert(await p.evalJS('window.partialFeed && !!$(".hero") && !!$(".p-feed [role=alert]") && !$(".p-feed").innerText.includes("No messages")'), "failed channels shown as empty");
      await p.evalJS('$(".p-feed button").click()');
      await waitFor(() => p.evalJS('!!$(".feed li") && !$(".p-feed [role=alert]")'));
    });
    await check(`${label}: page failure offers Retry, distinct from an empty Done filter`, async () => {
      await p.evalJS(`(() => {
        const real = fetch;
        window.fetch = (u, o) => {
          if (!String(u).startsWith("/api/todo")) return real(u, o);
          window.fetch = real;
          return Promise.reject(new Error("TODO offline"));
        };
      })()`);
      await go(p, "#/beta/todo", '$(".load-error")?.innerText.includes("TODO offline")');
      await p.evalJS('$(".load-error button").click()');
      await waitFor(() => p.evalJS('!!$(".todo-head")'));
      await p.evalJS('$(".tabs button:nth-child(3)").click()');
      await waitFor(() => p.evalJS('$(".empty-art")?.innerText.includes("No completed tasks")'));
      await p.evalJS('$(".tabs button").click()');
      await waitFor(() => p.evalJS('$(".empty-art")?.innerText.includes("Add the first")'));
      await go(p, "#/alpha/home", '!!$(".feed li")');
    });

    await check(`${label}: search one project stays inside it`, async () => {
      await p.evalJS(`(() => { const q = document.querySelector("#q"); q.value = "BETA_ONLY_TOKEN"; q.focus(); })()`);
      await p.pressKey("Enter", "Enter", 13);
      await waitFor(() => p.evalJS(`location.hash.startsWith("#/alpha/search/") && document.querySelector("#main .head")?.innerText.includes("0 results")`), { msg: "project search leaked Beta's token or failed to render" });
      await p.evalJS(`(() => { const q = document.querySelector("#q"); q.value = "ALPHA_ONLY_TOKEN"; q.focus(); })()`);
      await p.pressKey("Enter", "Enter", 13);
      await waitFor(() => p.evalJS(`document.querySelectorAll("ul.results li").length >= 1`), { msg: "project search did not find ALPHA_ONLY_TOKEN" });
    });

    await check(`${label}: search shows failures, Retry, truncation and Arabic matches`, async () => {
      await p.evalJS(`(async () => {
        const real = fetch;
        window.fetch = (u, o) => {
          if (!String(u).startsWith("/api/search")) return real(u, o);
          window.fetch = real;
          return Promise.reject(new Error("offline"));
        };
        await render();
      })()`);
      await waitFor(() => p.evalJS('!!$("#main [role=alert] button")'));
      await p.evalJS('$("#main [role=alert] button").click()');
      await waitFor(() => p.evalJS('!!$(".results a")'));
      await p.evalJS(`(async () => {
        const real = fetch;
        try {
          window.fetch = () => Promise.resolve(Response.json(Array(61).fill({kind:"todo", where:"t1", snippet:"🌟 إِدَارَة", ranges:[[2,10]]})));
          await viewSearch("اداره", false);
        } finally { window.fetch = real; }
      })()`);
      assert(await p.evalJS('$(".results mark").innerText === "إِدَارَة" && document.querySelectorAll(".results li").length === 60 && $("#main").innerText.includes("first 60")'), "missing highlight or limit");
      assert(await p.evalJS('getComputedStyle($(".results mark")).direction === "rtl"'), "Arabic snippet direction lost");
      await p.evalJS("render()");
    });

    await check(`${label}: excerpts keep whole words and trailing Arabic marks`, async () => {
      const excerpt = await p.evalJS(`hl(plainPreview("# Heading\\n" + "orchard ".repeat(16) + "🌟 إِدَارَةٌ " + "vegetables ".repeat(20)), "اداره")`);
      assert(/^…(orchard )+🌟 <mark>إِدَارَةٌ<\/mark>( vegetables)+…$/.test(excerpt), excerpt);
    });

    await check(`${label}: clipped excerpts drop only the separators at the cut`, async () => {
      const [heading, table] = await p.evalJS(`(() => {
        const text = plainPreview("# Community Garden\\nPlanning the shared garden on Elm Street: beds");
        const i = text.indexOf("beds");
        return [hl(text, "beds", [[i, i + 4]]), hl("beds · " + "beans ".repeat(23) + "· tomatoes", "beds", [[0, 4]])];
      })()`);
      assert(heading === "…Planning the shared garden on Elm Street: <mark>beds</mark>", heading);
      assert(table === "<mark>beds</mark> · " + "beans ".repeat(23).trimEnd() + "…", table);
    });

    await check(`${label}: clean doc and reply previews keep the query and Arabic highlight`, async () => {
      assert(await p.evalJS(`(() => {
        const old = STATIC, text = "Re: 2026-12-25 20:00 - Amira Ali #2\\n\\n# Beds\\n| --- | --- |\\n| Beans | 🌟 إِدَارَة |";
        try {
          STATIC = {p:{alpha:{state:{}, messages:{general:[{by:"Sam", text}]}, todo:[], calendar:[], docs:{}}}};
          const hit = staticSearch("اداره", 1, true)[0];
          return plainPreview(text) === "Beds — Beans · 🌟 إِدَارَة" &&
            hl(plainPreview(hit.snippet), "اداره").includes("Sam: Beds — Beans · 🌟 <mark>إِدَارَة</mark>");
        } finally { STATIC = old; }
      })()`), "read-only preview or Arabic marks");
      await go(p, "#/search-all/" + encodeURIComponent("اداره"), '!!$(".results a[href*=beds]")');
      assert(await p.evalJS(`$("#q").value === "اداره" && $(".r-meta").innerText.includes("Garden plan") &&
        $(".results mark").innerText === "إِدَارَة" && !/[#|]|---/.test($(".excerpt").innerText)`), "title, query or cleaned highlight");
      await go(p, "#/alpha/search/Initial%20reply", '!!$(".results a[href*=general]")');
      assert(await p.evalJS(`$("#q").value === "Initial reply" && !$(".excerpt").innerText.includes("Re:") &&
        $(".excerpt mark").innerText === "Initial"`), "reply metadata leaked or shifted match");
    });

    await check(`${label}: search links reveal the message, completed task, event and board item`, async () => {
      for (const [query, target] of [
        ["ALPHA_ONLY_TOKEN", '$(".msg.hit")?.innerText.includes("Welcome to Alpha")'],
        ["finished", '$(".task.done.hit .thread")'],
        ["Design", '$(".cal-card")?.innerText.includes("Design sync")'],
        ["sticky", '$("iframe.boardframe")'],
      ]) {
        await go(p, "#/alpha/search/" + query, '!!$(".results a")');
        const href = await p.evalJS('$(".results a").getAttribute("href")');
        await p.evalJS('$(".results a").click()');
        await waitFor(() => p.evalJS(`!!(${target})`), { msg: "missed search target " + href });
        if (query === "ALPHA_ONLY_TOKEN") {
          assert(await p.evalJS('$(".msg.hit header").innerText.includes("via phone") && !$("#main").innerText.includes("phone@example.invalid")'), "phone mark or login privacy");
        }
      }
      await waitFor(() => p.boardEval('sel.has("e1")'), { msg: "sticky not selected" });
      await closeBoard(p);
    });

    await check(`${label}: dark mode toggle (from either start)`, async () => {
      const startDark = await p.evalJS(`document.documentElement.classList.contains("dark")`);
      const before = await p.evalJS(`getComputedStyle(document.querySelector("#main")).backgroundColor`);
      await p.evalJS(`document.querySelector("#theme").click()`);
      await sleep(80);
      const flipped = await p.evalJS(`({ dark: document.documentElement.classList.contains("dark"), stored: localStorage.getItem("multaqa-theme"), bg: getComputedStyle(document.querySelector("#main")).backgroundColor })`);
      assert(flipped.dark === !startDark && flipped.stored === (startDark ? "light" : "dark"), q(flipped));
      assert(flipped.bg !== before, `background did not change (${before})`);
      await p.evalJS(`document.querySelector("#theme").click()`);
      await sleep(80);
      assert(await p.evalJS(`document.documentElement.classList.contains("dark")`) === startDark, "toggle back failed");
    });

    await check(`${label}: dark presets and custom actions, accents and ticks stay legible`, async () => {
      const failed = await p.evalJS(`(() => {
        const root = document.documentElement, wasDark = root.classList.contains("dark"), failed = [];
        const get = k => getComputedStyle(root).getPropertyValue("--" + k).trim();
        const ratio = (a, b) => (Math.max(lum(a), lum(b)) + .05) / (Math.min(lum(a), lum(b)) + .05);
        const tick = h("input", { type: "checkbox", checked: true });
        const primary = h("button", { class: "btn primary" }, "Save"), link = h("a", { href: "#/" }, "Home");
        const rgb = hex => "rgb(" + [1,3,5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(", ") + ")";
        document.body.append(tick, primary, link);
        try {
          if (!wasDark) $("#theme").click();
          for (const c of [...PRESETS, {name:"Custom", side:"#eeeeee", action:"#111111", accent:"#111111"}]) {
            applyColors(c);
            if (ratio(get("emerald"), get("paper")) < 4.5 || ratio(get("goldtext"), get("gold-soft")) < 4.5 ||
                get("action-fill") !== c.action || ratio(get("on-action"), get("action-fill")) < 4.5 ||
                getComputedStyle(primary).backgroundColor !== getComputedStyle(tick, "::before").backgroundColor ||
                getComputedStyle(primary).color !== getComputedStyle(tick, "::after").borderRightColor ||
                getComputedStyle(link).color !== rgb(get("emerald")) || getComputedStyle(primary).backgroundColor !== rgb(c.action) ||
                getComputedStyle(tick, "::after").borderRightColor === getComputedStyle(tick, "::before").backgroundColor)
              failed.push(c.name);
          }
          localStorage.setItem("multaqa-colors", JSON.stringify(PRESETS[0]));
          $("#theme").click(); $("#theme").click();
          if (get("emerald") !== "#6cc497" || get("goldtext") !== "#e9b949") failed.push("theme switch");
        } finally {
          tick.remove(); primary.remove(); link.remove(); localStorage.removeItem("multaqa-colors"); applyColors(null);
          if (!wasDark) $("#theme").click();
        }
        return failed;
      })()`);
      assert(!failed.length, q(failed));
    });

    await check(`${label}: old browser storage names move to the new ones on load, keeping theme, name and colours`, async () => {
      const old = LEGACY_PREFIX, oldPreset = LEGACY_THEME;   // synthetic names injected into the test copy of app.js
      await p.evalJS(`(() => {
        for (const k of ["multaqa-theme", "multaqa-me", "multaqa-colors"]) localStorage.removeItem(k);
        localStorage.setItem(${q(old)} + "theme", "dark"); localStorage.setItem(${q(old)} + "me", "Old Name");
        localStorage.setItem(${q(old)} + "folded", '{"ch":true}');
        localStorage.setItem("multaqa-colors", JSON.stringify({ name: ${q(oldPreset)}, side: "#124a33", action: "#1f7a54", accent: "#c99a2e" }));
      })()`);
      await p.navigate("?migrate=1#/");   // a real page load (a hash change alone would not run the page's start-up again)
      const r = await p.evalJS(`({ theme: localStorage.getItem("multaqa-theme"), me: localStorage.getItem("multaqa-me"), folded: localStorage.getItem("multaqa-folded"),
        field: document.querySelector("#me").value, dark: document.documentElement.classList.contains("dark"),
        left: Object.keys(localStorage).filter(k => k.startsWith(${q(old)})) })`);
      assert(r.theme === "dark" && r.me === "Old Name" && r.folded === '{"ch":true}' && r.field === "Old Name" && r.dark && r.left.length === 0, q(r));
      await p.evalJS(`document.querySelector("#colors").click()`);
      await sleep(120);
      const on = await p.evalJS(`document.querySelector(".color-pop .swatch.on")?.dataset.name`);
      assert(on === "Emerald", "a saved choice under the old preset name should select Emerald, got " + on);
      await p.evalJS(`document.querySelector(".color-pop")?.remove(); localStorage.removeItem("multaqa-colors"); localStorage.setItem("multaqa-theme", "light"); localStorage.removeItem("multaqa-me")`);
      await p.navigate("?done=1#/");
    });

    await check(`${label}: Colors dialog keeps focus and returns it on Escape`, async () => {
      if (isPhone) await p.evalJS('$("#home-more").click(); $(".phone-menu [aria-haspopup]").focus(); $(".phone-menu [aria-haspopup]").click(); $(".phone-menu .dialog-close").focus()');
      else await p.evalJS('$("#colors").focus(); $("#colors").click(); $("#theme").focus()');
      assert(await p.evalJS('!!document.activeElement.closest(".color-pop:modal")'), "focus escaped Colors");
      assert(await p.evalJS('document.activeElement.matches("h2") && $(".color-pop .dialog-close svg") && getComputedStyle($(".color-pop"), "::backdrop").backgroundColor !== "rgba(0, 0, 0, 0)"'), "Colors backdrop or initial focus missing");
      await p.pressKey("Escape", "Escape", 27);
      await waitFor(() => p.evalJS(`!$(".color-pop") && document.activeElement === $("${isPhone ? ".phone-menu [aria-haspopup]" : "#colors"}")`));
      if (isPhone) await p.pressKey("Escape", "Escape", 27);
    });

    await check(`${label}: focus visible indicator`, async () => {
      await p.evalJS(`document.querySelector("${isPhone ? "#home-more" : "#theme"}").focus()`);
      await p.pressKey("Tab", "Tab", 9);
      await sleep(80);
      const f = await p.evalJS(`
        (() => {
          const a = document.activeElement;
          if (!a || a === document.body) return { ok: false, why: "no element focused" };
          const st = getComputedStyle(a);
          const outlineOk = st.outlineStyle !== "none" && parseFloat(st.outlineWidth) >= 1;
          const shadowOk = st.boxShadow && st.boxShadow !== "none";
          return { ok: a.matches(":focus-visible") && (outlineOk || shadowOk), tag: a.tagName, id: a.id, outline: st.outlineStyle + " " + st.outlineWidth, boxShadow: st.boxShadow };
        })()
      `);
      assert(f.ok, q(f));
    });

    await setUserName(p, "Tester");

    // ===== 2. Channel =====
    await go(p, "#/alpha/c/general", `document.querySelectorAll(".msg").length >= 3`);

    if (!isPhone) await check(`${label}: messages align with the channel title and composer`, async () => {
      assert(await p.evalJS(`(() => {
        const left = s => $(s).getBoundingClientRect().left, x = left(".head h1");
        return left("#composer .box") === x && left(".msg .body") === x && left(".msg.cont .body") === x &&
          left(".msg.reply") === x && left(".msg.reply .body") > x && !!$(".msg.cont .actions time");
      })()`), "message column, thread indent or continuation time");
    });

    await check(`${label}: scrolled-up channel stays unread until jump, with matching badges`, async () => {
      await p.evalJS(`(async () => {
        folded.ch = false;
        await api("/api/channel/general", {text: "Earlier " + "line\\n".repeat(45)});
        await refresh(true);
        markSeen("general", document.querySelectorAll(".msg").length);
        const s = $("#main .scroll");
        s.style.maxHeight = "200px"; s.scrollTop = 0;
        await api("/api/channel/general", {text: "New arrival"});
        await refresh(true);
      })()`);
      await waitFor(() => p.evalJS('$(".jump-new")?.offsetWidth > 0'));
      assert(await p.evalJS('$("#nav .item.on .badge")?.textContent === "1" && document.title.startsWith("(1)")'), "badge or title lost unread");
      await p.evalJS('$(".jump-new").click()');
      await waitFor(() => p.evalJS('$(".jump-new").hidden && !$("#nav .item.on .badge") && !document.title.startsWith("(")'));
    });

    await check(`${label}: a hidden channel waits for visibility before marking messages read`, async () => {
      assert(await p.evalJS(`(async () => {
        const s = $("#main .scroll"); s.scrollTop = s.scrollHeight;
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        try {
          await api("/api/channel/general", {text: "While hidden"});
          await refresh(true);
          if ($("#nav .item.on .badge")?.textContent !== "1") return false;
        } finally {
          delete document.hidden;
          document.dispatchEvent(new Event("visibilitychange"));
        }
        return !$("#nav .item.on .badge") && !document.title.startsWith("(");
      })()`), "hidden message was marked read too soon or stayed unread");
    });

    await check(`${label}: skip link focuses main without changing the route`, async () => {
      assert(await p.evalJS(`(() => {
        const route = location.href;
        $(".skip").focus(); $(".skip").click();
        return document.activeElement === $("#main") && location.href === route;
      })()`), "skip link navigated or missed main");
    });

    await check(`${label}: enabled Send contrast in both themes and custom colors`, async () => {
      const ratios = await p.evalJS(`(() => {
        const cls = document.documentElement.classList, was = cls.contains("dark"), send = $("#composer .send");
        const disabled = send.disabled; send.disabled = false;
        try {
          return [false, true].flatMap(dark => [null, "#888888", "#124a33"].map(action => {
            cls.toggle("dark", dark);
            applyColors(action && {...PRESETS[0], action});
            return (${contrast})(send);
          }));
        } finally { send.disabled = disabled; cls.toggle("dark", was); applyColors(savedColors()); }
      })()`);
      assert(ratios.every(r => r >= 4.5), q(ratios));
    });

    await check(`${label}: channel post message`, async () => {
      const tok = `UI_POST_${stamp}`;
      await p.evalJS(`(() => { const ta = document.querySelector("#composer textarea"); ta.value = ${q(tok)}; ta.dispatchEvent(new Event("input")); })()`);
      await waitFor(() => p.evalJS(`!document.querySelector("#composer .send").disabled`), { msg: "Send stayed disabled" });
      await p.evalJS(`document.querySelector("#composer .send").click()`);
      await waitMainContains(p, tok);
    });

    await check(`${label}: saved without a commit clears only the posted draft`, async () => {
      await p.evalJS(`(() => {
        const real = window.fetch;
        window.fetch = async (url, options) => {
          if (!String(url).includes("/api/channel/") || !options?.body) return real(url, options);
          window.fetch = real;
          const result = await (await real(url, options)).json();
          return Response.json({saved:true, committed:false, result, error:"Git failed"}, {status:500});
        };
        const ta = document.querySelector("#composer textarea");
        ta.value = "posted-once"; ta.dispatchEvent(new Event("input"));
        document.querySelector("#composer .send").click();
      })()`);
      await waitMainContains(p, "posted-once");
      assert(await p.evalJS(`document.querySelector("#composer textarea").value === "" &&
        !localStorage.getItem("multaqa-msg:alpha:general") && !document.querySelector("#save-warning").hidden`),
        "partial save was hidden or left a duplicate ready to send");
      await p.evalJS('document.querySelector("#save-warning button").click()');
    });

    await check(`${label}: toast is tappable above drawers only while shown`, async () => {
      assert(await p.evalJS(`(() => {
        toast("Long error ".repeat(14), true);
        const t = $("#toast"), style = getComputedStyle(t);
        const visible = style.pointerEvents === "auto" && Number(style.zIndex) > 45;
        t.click();
        return visible && !t.matches(".show") && style.pointerEvents === "none";
      })()`), "toast hidden behind drawer or intercepting taps after dismissal");
    });

    await check(`${label}: local sync and update status are accurate`, async () => {
      if (isPhone) {
        await tapSel(p, "#menu");
        await waitFor(() => p.evalJS('$("#side").getBoundingClientRect().left >= 0 && getComputedStyle($("#side")).visibility === "visible"'));
      }
      try {
        assert(await p.evalJS(`$("#sync").innerText === "Sync spaces" && $("#gitline").innerText.includes("Local only") &&
          !!$("#gitline a[href='#/spaces']")`), "local storage unclear");
        const sizes = await p.evalJS(`[".files-nav", ".files-nav .plus", "#sync", "#gitline", ".update"].map(sel => $(sel)?.offsetHeight)`);
        const [row, upload, sync, status, update] = sizes;
        assert(isPhone ? [row, upload, sync, update].every(h => h >= 44) :
          row <= 30 && sync <= 34 && status <= 22 && update <= 28, q(sizes));
        if (!isPhone) assert(await p.evalJS(`$("#nav a:last-child[target=_blank]").getBoundingClientRect().bottom <=
          $("#nav").getBoundingClientRect().bottom && $("#nav").scrollTop === 0`), "Links below the fold by " + await p.evalJS(`$("#nav a:last-child[target=_blank]").getBoundingClientRect().bottom - $("#nav").getBoundingClientRect().bottom`));
      } finally { if (isPhone) await p.evalJS("setNav(false)"); }
      const ok = await p.evalJS(`(async () => {
        const real = fetch;
        try {
          for (const n of [0, 2]) {
            window.fetch = (u, o) => String(u).includes("/api/about") ?
              Promise.resolve(Response.json({date:"", commit:"", can_update:true, app_updates:n})) : real(u, o);
            await drawAbout();
            if ($("#about span").textContent !== "Multaqa" || $(".update").classList.contains("has") !== !!n ||
                (parseInt(getComputedStyle($(".update")).borderWidth) > 0) !== !!n) return false;
          }
          return true;
        } finally { window.fetch = real; await drawAbout(); }
      })()`);
      assert(ok, "version or update emphasis");
    });

    await check(`${label}: failed Sync keeps details even without error words`, async () => {
      await p.evalJS(`(async () => {
        const real = window.fetch;
        window.fetch = (u, o) => String(u).includes("/api/sync") ?
          Promise.resolve(Response.json({ok:false, message:"Check access"})) : real(u, o);
        try { await syncNow(); } finally { window.fetch = real; }
        document.querySelector("#sync-result summary").click();
      })()`);
      assert(await p.evalJS(`document.querySelector("#sync-result").open &&
        document.querySelector("#sync-result summary").textContent.includes("Sync failed") &&
        document.querySelector("#sync-result div").textContent.includes("Check access") &&
        document.querySelector("#toast").classList.contains("err")`), "no persistent failure details");
      await p.evalJS('document.querySelector("#sync-result summary").click()');
      await clearToast(p);
    });

    await check(`${label}: typing and formatting during a send keep the next draft`, async () => {
      const sent = `delayed-${stamp}`;
      await p.evalJS(`(() => {
        const real = window.fetch;
        window.fetch = (url, options) => {
          if (!String(url).includes("/api/channel/") || !options?.body) return real(url, options);
          window.fetch = real;
          return new Promise(resolve => { window.finishPost = () => resolve(real(url, options)); });
        };
        const ta = document.querySelector("#composer textarea");
        ta.value = ${q(sent)}; ta.dispatchEvent(new Event("input"));
        document.querySelector("#composer .send").click();
        ta.value = "التالي"; ta.dispatchEvent(new Event("input")); ta.select();
        document.querySelector('#composer [title="Bold"]').click();
        window.finishPost();
      })()`);
      await waitMainContains(p, sent);
      assert(await p.evalJS(`localStorage.getItem("multaqa-msg:alpha:general") === "**التالي**" &&
        document.querySelector("#composer textarea").value === "**التالي**"`), "next draft lost");
      await p.evalJS(`(() => { const ta = document.querySelector("#composer textarea"); ta.value = ""; ta.dispatchEvent(new Event("input")); })()`);
    });

    await check(`${label}: delayed and failed project switches never retarget a composer`, async () => {
      await p.evalJS(`(() => {
        const real = window.fetch;
        window.fetch = (url, options) => {
          if (String(url).includes("/api/state?p=beta")) {
            return new Promise((resolve, reject) => { window.finishSwitch = fail => {
              window.fetch = real; delete window.finishSwitch;
              if (fail) reject(new Error("test load failed")); else resolve(real(url, options));
            }; });
          }
          if (String(url).includes("/api/channel/") && options?.body) {
            window.postTarget = url;
            return Promise.resolve(new Response("{}"));
          }
          return real(url, options);
        };
      })()`);
      await go(p, "#/beta/home", "!!window.finishSwitch");
      await p.evalJS(`(() => { const ta = document.querySelector("#composer textarea");
        ta.value = "original project"; ta.dispatchEvent(new Event("input")); document.querySelector("#composer .send").click();
      })()`);
      assert(await p.evalJS(`P === "alpha" && S.project.slug === P && window.postTarget.endsWith("?p=alpha")`), "composer retargeted");
      await go(p, "#/alpha/todo", '!!document.querySelector(".task")');
      await p.evalJS("window.finishSwitch(false)");
      await sleep(300);
      assert(await p.evalJS('P === "alpha" && !!document.querySelector(".task")'), "late view replaced TODO");
      await p.evalJS(`(() => {
        const real = window.fetch;
        window.fetch = (u, o) => {
          if (!String(u).includes("/api/state?p=beta")) return real(u, o);
          window.fetch = real; return Promise.reject(new Error("test load failed"));
        };
      })()`);
      await go(p, "#/beta/home", 'location.hash === "#/alpha/home" && P === "alpha" && S.project.slug === P');
      await go(p, "#/alpha/c/general", '!!document.querySelector("#composer")');
    });

    await check(`${label}: Tab reaches Reply and Copy on a plain message`, async () => {
      await p.evalJS('$("#main").focus()');
      for (let n = 0; n < 20 && !await p.evalJS('document.activeElement.closest("#m2 .actions") !== null'); n++)
        await p.pressKey("Tab", "Tab", 9);
      for (const action of ["Like", "Add a reaction", "Reply", "Copy"]) {
        if (action !== "Like") await p.pressKey("Tab", "Tab", 9);
        assert(await p.evalJS(`document.activeElement.closest("#m2 .actions") &&
          getComputedStyle($("#m2 .actions")).opacity === "1" &&
          (document.activeElement.title || document.activeElement.textContent) === ${q(action)}`),
          action + " missed, focused " + await p.evalJS('document.activeElement.outerHTML.slice(0, 120)'));
      }
    });

    if (isPhone) await check(`${label}: message ellipsis and text taps reveal the same actions`, async () => {
      assert(await p.evalJS(`[...document.querySelectorAll(".msg")].every(m => {
        const b = $(".msg-more", m);
        return b.offsetWidth >= 44 && b.offsetHeight >= 44 && b.querySelector("svg") && b.getAttribute("aria-controls") === $(".actions", m).id;
      })`), "missing action button");
      for (const sel of [".msg-more", ".md"]) {
        await tapSel(p, "#m2 " + sel);
        await waitFor(() => p.evalJS('$("#m2 .msg-more").getAttribute("aria-expanded") === "true" && getComputedStyle($("#m2 .actions")).opacity === "1"'));
        await tapSel(p, "#m2 .msg-more");
        await waitFor(() => p.evalJS('$("#m2 .msg-more").getAttribute("aria-expanded") === "false" && getComputedStyle($("#m2 .actions")).opacity === "0"'));
      }
      await p.evalJS('$("#m2 .msg-more").click(); $("#m2 .actions button").focus()');
      await p.pressKey("Escape", "Escape", 27);
      assert(await p.evalJS('document.activeElement === $("#m2 .msg-more") && !$("#m2").matches(".tapped")'), "Escape lost focus");
    });
    const replyTo = async (needle, tok) => {
      const idx = await p.evalJS(`[...document.querySelectorAll(".msg")].findIndex(m => m.innerText.includes(${q(needle)}))`);
      assert(idx >= 0, `no message with ${needle}`);
      if (isPhone) {   // there is no hover on a phone: a real tap on the message shows Reply / React / Copy
        await tapSel(p, `.msg:nth-of-type(${idx + 1}) .md`).catch(() => {});
        await p.evalJS(`document.querySelectorAll(".msg")[${idx}].classList.add("tapped")`);
      }
      await p.evalJS(`[...document.querySelectorAll(".msg")][${idx}].querySelectorAll(".actions button").forEach(b => { if (b.textContent.trim() === "Reply") b.click(); })`);
      await waitFor(() => p.evalJS(`!!document.querySelector("#composer .reply-to")`), { msg: "reply banner missing" });
      await p.evalJS(`(() => { const ta = document.querySelector("#composer textarea"); ta.value = ${q(tok)}; ta.dispatchEvent(new Event("input")); document.querySelector("#composer .send").click(); })()`);
      await waitFor(() => p.evalJS(`[...document.querySelectorAll(".msg")].some(m => m.innerText.includes(${q(tok)}))`), { msg: "reply not posted" });
      // the reply, and the top message it sits under (the nearest message before it that is not a reply)
      return p.evalJS(`(() => {
        const all = [...document.querySelectorAll(".msg")], i = all.findIndex(m => m.innerText.includes(${q(tok)}));
        const r = all[i]; let top = null; for (let j = i - 1; j >= 0; j--) if (!all[j].classList.contains("reply")) { top = all[j]; break; }
        return { isReply: r.classList.contains("reply"), top: top ? top.querySelector(".md").innerText : "",
                 quote: r.querySelector(".quote")?.innerText || "", body: r.querySelector(".md").innerText,
                 canReply: [...r.querySelectorAll(".actions button")].some(b => b.textContent.trim() === "Reply") };
      })()`);
    };
    let r1 = null, r2 = null;
    await check(`${label}: channel reply sits under its message`, async () => {
      r1 = await replyTo("Welcome to Alpha", `UI_REPLY_${stamp}`);
      assert(r1.isReply && r1.top.includes("Welcome to Alpha"), q(r1));
    });
    await check(`${label}: channel reply text has no leftover Re: line`, async () => {
      assert(r1 && !r1.body.includes("Re: ") && !r1.quote, q(r1));
    });
    await check(`${label}: a reply cannot be replied to`, async () => {
      assert(r1 && !r1.canReply, q(r1));
    });
    await check(`${label}: reply to one of several posts in the same minute goes under that post`, async () => {
      r2 = await replyTo("Seed line 5", `UI_REPLY2_${stamp}`);
      assert(r2.isReply && r2.top.includes("Seed line 5") && !r2.body.includes("Re: "), q(r2));
    });

    await check(`${label}: channel react and take the reaction back`, async () => {
      const before = await p.evalJS(`document.querySelectorAll(".msg .react.mine").length`);
      await p.evalJS(`(() => { const m = [...document.querySelectorAll(".msg")].pop(); m.querySelector('.actions button[aria-label="Like"]').click(); })()`);
      await waitFor(() => p.evalJS(`document.querySelectorAll(".msg .react.mine").length === ${before + 1}`), { msg: "my reaction chip did not appear" });
      await p.evalJS(`[...document.querySelectorAll(".msg .react.mine")].pop().click()`);
      await waitFor(() => p.evalJS(`document.querySelectorAll(".msg .react.mine").length === ${before}`), { msg: "reaction was not taken back" });
    });

    if (isPhone) {
      await check(`${label}: 320px formatter scrolls beside Send and all emoji are reachable`, async () => {
        await p.setViewportHeight(340, 320);
        try {
          assert(await p.evalJS(`(() => {
            const fmt = $(".fmt"), send = $("#composer .send"), x = send.getBoundingClientRect().left;
            fmt.scrollLeft = fmt.scrollWidth;
            const last = fmt.lastElementChild.getBoundingClientRect(), sr = send.getBoundingClientRect();
            if (!fmt.scrollLeft || last.right > sr.left || x !== sr.left || sr.right > innerWidth || sr.bottom > innerHeight) return false;
            fmt.scrollLeft = 0;
            fmt.querySelector('[title="Emoji"]').click();
            const pop = $(".emoji-pop"), r = pop.getBoundingClientRect();
            pop.scrollTop = pop.scrollHeight;
            return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
              pop.scrollWidth <= pop.clientWidth && pop.lastElementChild.getBoundingClientRect().bottom <= r.bottom;
          })()`), "Send, formatting or emoji clipped");
        } finally {
          await p.evalJS('$(".emoji-pop")?.remove()');
          await p.setViewportHeight(opts.height);
        }
      });
      await check(`${label}: keyboard shrink keeps composer visible and chat pinned`, async () => {
        await p.setHash("#/alpha/home");
        await go(p, "#/alpha/c/general", `(() => { const s = document.querySelector("#main .scroll"); return s && s.scrollHeight > s.clientHeight; })()`);
        await p.evalJS(`(() => { const s = document.querySelector("#main .scroll"); s.scrollTop = s.scrollHeight; document.querySelector("#composer textarea").focus(); })()`);
        await sleep(120);
        await p.setViewportHeight(460);
        const state = await p.evalJS(`(() => {
          const cr = document.querySelector("#composer").getBoundingClientRect();
          const s = document.querySelector("#main .scroll");
          return { bar: $("#bottom").offsetHeight, innerHeight: window.innerHeight, compTop: Math.round(cr.top), compBottom: Math.round(cr.bottom), dist: Math.round(s.scrollHeight - s.scrollTop - s.clientHeight) };
        })()`);
        await p.setViewportHeight(opts.height);
        assert(!state.bar && state.compTop >= 0 && state.compBottom <= state.innerHeight + 2, `composer clipped: ${q(state)}`);
        assert(state.dist < 80, `chat not pinned to bottom: ${q(state)}`);
      });
      await p.evalJS(`(() => { const m = [...document.querySelectorAll(".msg")].pop(); m?.classList.add("tapped"); })()`);
      await checkTapTargets(p, `${label} Channel`);
    }
    await check(`${label}: navigation and formatting use local line icons`, async () => {
      assert(await p.evalJS(`["#menu","#theme","#colors","#ai-btn","#bottom > *","#nav .item",".fmt button"].every(sel => {
        const buttons = [...document.querySelectorAll(sel)];
        return buttons.length && buttons.every(b => {
          const svg = b.querySelector('svg[viewBox="0 0 24 24"][aria-hidden=true]');
          return svg && getComputedStyle(svg).stroke === getComputedStyle(svg).color && getComputedStyle(svg).strokeWidth === "1.8px";
        });
      })`), "missing or inconsistent icons");
    });
    await check(`${label}: Arabic and mixed message blocks stay beside the author`, async () => {
      assert(await p.evalJS(`(() => {
        const msg = $(".msg:not(.cont)"), body = $(".md", msg), old = body.innerHTML;
        try {
          body.innerHTML = md("العربية ABC 123\\n\\nEnglish مرحبا\\n\\n- بذور ABC\\n- English نص\\n\\n1. الأول");
          const left = $(".who", msg).getBoundingClientRect().left;
          return [...body.children].every(e => Math.abs(e.getBoundingClientRect().left - left) < 2 && e.offsetWidth < 230 && e.scrollWidth <= e.clientWidth + 1) &&
            [...body.querySelectorAll("p, li")].map(e => getComputedStyle(e).direction).join() === "rtl,ltr,rtl,ltr,rtl" &&
            getComputedStyle($("ol", body)).direction === "rtl";
        } finally { body.innerHTML = old; }
      })()`), "detached text or incorrect direction");
    });
    await check(`${label}: populated channel has one heading and no introduction`, async () => {
      assert(await p.evalJS('!!$(".msg") && !$(".intro") && $(".head h1").innerText === "#general"'), "duplicate introduction");
    });
    await checkNames(p, `${label} Channel`);

    await check(`${label}: Files opens from the sidebar even before uploading`, async () => {
      assert(await p.evalJS(`$("#nav a[href='#/alpha/files']").textContent.includes("Files (0)")`), "empty Files link missing");
      await p.evalJS(`$("#nav a[href='#/alpha/files']").click()`);
      await waitFor(() => p.evalJS('$("#main").innerText.includes("No files yet") && $(".head button")?.innerText === "Upload file"'));
      await go(p, "#/alpha/c/general", '!!$("#composer")');
    });

    // ===== 3. Files: drop a file in the message box, view it =====
    let uploaded = "";
    await check(`${label}: dropping a file into the message box uploads and links it`, async () => {
      await go(p, "#/alpha/c/general", `!!document.querySelector("#composer textarea")`);
      await p.evalJS(`(() => {
        const dt = new DataTransfer();
        dt.items.add(new File(["Hello from the upload test ${stamp}\\n"], "upload-${stamp}.txt", { type: "text/plain" }));
        const drop = () => $("#composer").dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
        const real = confirm, realUpload = uploadOne;
        try {
          window.uploads = 0;
          uploadOne = (...args) => { window.uploads++; return realUpload(...args); };
          window.confirm = m => { window.warning = m; return false; };
          drop();
          if (!window.warning?.includes("before you send")) throw Error("no upload warning");
          if (window.uploads) throw Error("uploaded despite cancellation");
          window.confirm = () => true; drop();
        } finally { window.confirm = real; uploadOne = realUpload; }
      })()`);
      await waitFor(() => p.evalJS(`document.querySelector("#composer textarea").value.includes("](file:")`), { msg: "the link to the uploaded file was not inserted" });
      const val = await p.evalJS(`document.querySelector("#composer textarea").value`);
      assert(await p.evalJS(`localStorage.getItem("multaqa-msg:alpha:general")`) === val, "attachment missing from draft");
      uploaded = (val.match(/\(file:([^)]+)\)/) || [])[1];
      assert(uploaded && uploaded.endsWith(`upload-${stamp}.txt`), `link: ${val}`);
      await p.evalJS(`(() => { const ta = document.querySelector("#composer textarea"); ta.value = ""; ta.dispatchEvent(new Event("input")); })()`);
      const r = await fetch(`${appBase}/api/file?p=alpha&name=${encodeURIComponent(uploaded)}`);
      assert(r.status === 200 && (await r.text()).includes(`Hello from the upload test ${stamp}`), `served file: ${r.status}`);
    });

    await check(`${label}: Arabic attachment keeps its label and extension`, async () => {
      await p.evalJS(`(async () => {
        const file = new File(["text"], "الخطة.pdf", {type:"application/pdf"});
        const real = confirm;
        try { window.confirm = () => true; await uploadAll([file], link => { window.arabicLink = link; }); }
        finally { window.confirm = real; }
      })()`);
      const link = await p.evalJS("window.arabicLink");
      assert(/^\[الخطة\.pdf\]\(file:[A-Za-z0-9_-]+\.pdf\)$/.test(link), q(link));
    });

    await check(`${label}: Files lists the upload and the viewer shows it`, async () => {
      assert(uploaded, "no upload to look at");
      const st = (await getJson(appBase, "/api/state?p=alpha")).json;
      assert(st.files.some((f) => f.name === uploaded), `the server's state does not list the upload (files: ${st.files.length})`);
      await waitFor(() => p.evalJS(`S.files.some(f => f.name === ${q(uploaded)})`), { msg: "the page's own state never got the upload" });
      await go(p, "#/alpha/files", `document.querySelector("#main .head h1")?.textContent === "Files"`);
      await waitMainContains(p, `upload-${stamp}.txt`);
      await go(p, `#/alpha/file/${uploaded}`, `!!document.querySelector("pre.plain-text")`);
      assert((await p.evalJS(`document.querySelector("pre.plain-text").innerText`)).includes(`Hello from the upload test ${stamp}`), "file text not shown");
      assert(await p.evalJS(`!!document.querySelector('#main a[download]')`), "no Download link");
    });

    await check(`${label}: an uploaded web page is shown in a sandboxed frame; odd names and types are refused`, async () => {
      const html = `<h1>hi</h1><script>document.title="pwned"</script>`;
      const up = await postJson(appBase, "/api/upload?p=alpha", { by: "Tester", name: `page-${stamp}.html`, data: Buffer.from(html).toString("base64") });
      assert(up.status === 200 && up.json?.name, `upload: ${up.status} ${q(up.json)}`);
      await go(p, `#/alpha/file/${up.json.name}`, `!!document.querySelector("iframe.viewer-frame")`);
      const fr = await p.evalJS(`(() => { const f = document.querySelector("iframe.viewer-frame"); return { sandbox: f.getAttribute("sandbox"), src: f.getAttribute("src") }; })()`);
      assert(fr.sandbox === "", `iframe sandbox attribute: ${q(fr.sandbox)} (every permission must be off)`);
      // the page's own script must be blocked by the sandbox: that message is the proof, then it is not an error of ours
      await waitFor(() => p.cspViolations.some((v) => /sandboxed/.test(v)), { msg: "the uploaded page's script was not blocked by the sandbox" });
      for (let i = p.cspViolations.length - 1; i >= 0; i--) if (/sandboxed/.test(p.cspViolations[i])) p.cspViolations.splice(i, 1);
      const bad = await postJson(appBase, "/api/upload?p=alpha", { by: "Tester", name: "evil.exe", data: Buffer.from("MZ").toString("base64") });
      assert(bad.status >= 400, `an .exe upload was accepted (${bad.status})`);
      for (const n of ["../../server.py", "..%2F..%2Fserver.py", "/etc/hosts"]) {
        const r = await fetch(`${appBase}/api/file?p=alpha&name=${n.includes("%") ? n : encodeURIComponent(n)}`);
        assert(r.status !== 200, `traversal ${n} answered ${r.status}`);
      }
    });

    // ===== 4. TODO =====
    await go(p, "#/alpha/todo", `document.querySelectorAll(".task").length >= 2`);
    await check(`${label}: Arabic tasks sit by their checkbox and keep mixed text direction`, async () => {
      assert(await p.evalJS(`(() => {
        const text = $(".task-text span"), old = text.innerHTML, x = $(".task .check").getBoundingClientRect().right;
        try {
          return ["شراء بذور ABC", "Buy بذور"].every((s, i) => {
            text.textContent = s;
            const r = text.getBoundingClientRect();
            return r.left > x && r.left - x < 24 && r.width < 200 && getComputedStyle(text).direction === (i ? "ltr" : "rtl");
          });
        } finally { text.innerHTML = old; }
      })()`), "detached task or incorrect direction");
    });
    if (isPhone) await check(`${label}: 320px TODO checkbox leaves room for text`, async () => {
      await p.setViewportHeight(opts.height, 320);
      try {
        assert(await p.evalJS(`[...document.querySelectorAll(".task-row")].every(row =>
          row.querySelector(".check").getBoundingClientRect().right < row.querySelector(".task-text").getBoundingClientRect().left)`),
          "checkbox overlaps task text");
      } finally { await p.setViewportHeight(opts.height); }
    });
    await check(`${label}: TODO progress sits by the bar and Comment is visible without hover`, async () => {
      assert(await p.evalJS(`$(".head h1").textContent === "Tasks" && $("#nav .item.on .lbl").textContent === "Tasks" && location.hash.endsWith("/todo")`), "Tasks label or route");
      assert(await p.evalJS(`$(".meter.wide").parentElement.innerText.includes("1 of 3 done") &&
        $(".ccount.zero").innerText === "Comment" && getComputedStyle($(".ccount.zero")).opacity === "1"`), "missing count or Comment");
    });
    const todoTitle = `UI_TODO_${stamp}`;
    let todoId = "";

    await check(`${label}: TODO keeps pasted text past the limit and reverts a refused tick`, async () => {
      assert(await p.evalJS(`(() => {
        const field = document.querySelector(".quick-add [name=text]");
        field.value = "😀".repeat(301); field.dispatchEvent(new Event("input"));
        const ok = !field.checkValidity() && [...field.value].length === 301 &&
          document.querySelector(".quick-add .text-limit").textContent.includes("301/300");
        field.value = ""; field.dispatchEvent(new Event("input"));
        return ok;
      })()`), "pasted TODO was clipped or counted incorrectly");
      await p.evalJS(`(() => {
        const real = window.fetch;
        window.fetch = (url, options) => {
          if (!String(url).includes("/done")) return real(url, options);
          window.fetch = real;
          return Promise.resolve(Response.json({error:"Tick refused"}, {status:400}));
        };
        document.querySelector(".task .check").click();
      })()`);
      await waitToast(p, /Tick refused/);
      assert(await p.evalJS('!document.querySelector(".task .check").checked'), "tick stayed on");
      await clearToast(p);
    });

    await check(`${label}: TODO add task`, async () => {
      assert(await p.evalJS(`$(".quick-add .btn.primary").innerText === "Add task" &&
        $(".quick-add [aria-label='New task']").placeholder === "Add a task"`), "task wording");
      await p.evalJS(`(() => {
        const f = document.querySelector(".quick-add");
        f.querySelector('[name="text"]').value = ${q(todoTitle)};
        f.querySelector('[name="who"]').value = "Alice";
        f.querySelector('[name="group"]').value = "Next";
        f.requestSubmit();
      })()`);
      await waitMainContains(p, todoTitle);
      todoId = await p.evalJS(`[...document.querySelectorAll(".task")].find(li => li.innerText.includes(${q(todoTitle)})).id`);
    });

    await check(`${label}: TODO comment`, async () => {
      const commentTxt = `Comment_${stamp}`;
      await p.evalJS(`document.querySelector("#${todoId} .task-text").click()`);
      await waitFor(() => p.evalJS(`!!document.querySelector("#${todoId} .addc input")`), { msg: "comment box did not open" });
      await p.evalJS(`(() => { const row = document.getElementById(${q(todoId)}); row.querySelector(".addc input").value = ${q(commentTxt)}; [...row.querySelectorAll(".addc button")].find(b => b.textContent.trim() === "Comment").click(); })()`);
      await waitMainContains(p, commentTxt);
      assert(await p.evalJS(`$("#${todoId} .addc input").value === ""`), "posted text came back");
    });

    if (isPhone) await check(`${label}: comment field has its own row at 390 and 320px`, async () => {
      try {
        for (const width of [opts.width, 320]) {
          await p.setViewportHeight(opts.height, width);
          assert(await p.evalJS(`(() => {
            const row = $("#${todoId} .addc"), field = $("input", row).getBoundingClientRect();
            return field.width === row.getBoundingClientRect().width && field.height >= 44 && field.right <= innerWidth &&
              [...row.querySelectorAll("button")].every(b => b.getBoundingClientRect().top >= field.bottom);
          })()`), "cramped comment field at " + width);
        }
      } finally { await p.setViewportHeight(opts.height); }
    });

    await check(`${label}: comment drafts stay with the task when a thread closes`, async () => {
      const first = await p.evalJS(`(() => { const row = $(".task:not(#${todoId})"); $(".task-text", row).click(); return row.id; })()`);
      await waitFor(() => p.evalJS(`!!$("#${first} .addc input")`));
      await p.evalJS(`(() => {
        const input = $("#${first} .addc input");
        input.value = "مسودة"; input.dispatchEvent(new Event("input"));
        $("#${first} .task-text").click();
      })()`);
      await waitFor(() => p.evalJS(`!$("#${first} .addc input")`));
      assert(await p.evalJS(`$("#${todoId} .addc input").value === ""`), "draft moved to another task");
      await p.evalJS(`$("#${first} .task-text").click()`);
      await waitFor(() => p.evalJS(`$("#${first} .addc input")?.value === "مسودة"`));
    });

    await check(`${label}: TODO edit keeps the old values in a comment`, async () => {
      await p.evalJS(`[...document.querySelectorAll("#${todoId} .addc button")].find(b => b.textContent.trim() === "Edit task").click()`);
      await waitFor(() => p.evalJS(`!!document.querySelector("#${todoId} .edit-form")`), { msg: "edit form did not open" });
      await clearToast(p);
      await p.evalJS(`(() => { const f = document.querySelector("#${todoId} .edit-form"); f.querySelector('[name="who"]').value = "Carol"; f.requestSubmit(); })()`);
      await waitToast(p, /Task changed/);
      const t = (await getJson(appBase, "/api/todo?p=alpha")).json.find((x) => x.id === todoId);
      assert(t.who === "Carol", `who is ${t.who}`);
    });

    const discardEdit = async () => {
      await p.evalJS(`(() => { const real = confirm; try { window.confirm = () => true; $(".cancel-edit").click(); } finally { window.confirm = real; } })()`);
      await waitFor(() => p.evalJS('!$(".edit-form")'));
    };

    await check(`${label}: TODO stale edit is refused with a clear message`, async () => {
      await p.evalJS(`(() => { const row = document.getElementById(${q(todoId)}); if (!row.querySelector(".edit-form")) { if (!row.classList.contains("open")) row.querySelector(".task-text").click(); } })()`);
      await waitFor(() => p.evalJS(`!!document.querySelector("#${todoId} .addc")`), { msg: "thread did not open" });
      await p.evalJS(`[...document.querySelectorAll("#${todoId} .addc button")].find(b => b.textContent.trim() === "Edit task").click()`);
      await waitFor(() => p.evalJS(`!!document.querySelector("#${todoId} .edit-form")`), { msg: "edit form did not open" });
      const cur = (await getJson(appBase, "/api/todo?p=alpha")).json.find((x) => x.id === todoId);
      const bump = await postJson(appBase, "/api/todo/" + todoId + "/edit?p=alpha", { by: "OtherPerson", base: cur.rev, who: "Eve" });
      assert(bump.status === 200, `concurrent edit failed: ${q(bump)}`);
      await p.evalJS(`(() => { const i = $("#${todoId} .edit-form [name=text]"); i.value = "مسودة"; i.dispatchEvent(new Event("input")); })()`);
      await go(p, "#/alpha/home");
      await go(p, "#/alpha/todo", `$("#${todoId} .edit-form [name=text]")?.value === "مسودة"`);
      await clearToast(p);
      await p.withAllowedNetwork(/status of 4\d\d/, async () => {
        await p.evalJS(`(() => { const f = document.querySelector("#${todoId} .edit-form"); f.querySelector('[name="text"]').value = ${q(todoTitle + " stale")}; f.requestSubmit(); })()`);
        await waitToast(p, /Someone changed this item since you opened it/i, "stale-edit message did not appear");
      });
      assert((await getJson(appBase, "/api/todo?p=alpha")).json.find((x) => x.id === todoId).text === todoTitle, "the stale edit was saved anyway");
      await discardEdit();
    });

    await check(`${label}: TODO tick moves it to Done and un-tick brings it back`, async () => {
      await go(p, "#/alpha/todo", `document.getElementById(${q(todoId)})`);
      await p.evalJS(`(() => { const cb = document.querySelector("#${todoId} input.check"); cb.checked = true; cb.dispatchEvent(new Event("change")); })()`);
      await waitFor(() => p.evalJS(`!document.getElementById(${q(todoId)})`), { msg: "ticked item did not leave the Open tab" });
      await p.evalJS(`[...document.querySelectorAll(".tabs button")].find(b => b.textContent.startsWith("Done")).click()`);
      await waitFor(() => p.evalJS(`!!document.getElementById(${q(todoId)})`), { msg: "ticked item not under Done" });
      await p.evalJS(`(() => { const cb = document.querySelector("#${todoId} input.check"); cb.checked = false; cb.dispatchEvent(new Event("change")); })()`);
      await waitFor(() => p.evalJS(`!document.getElementById(${q(todoId)})`), { msg: "un-ticked item stayed under Done" });
      await p.evalJS(`[...document.querySelectorAll(".tabs button")].find(b => b.textContent.startsWith("Open")).click()`);
      await waitFor(() => p.evalJS(`!!document.getElementById(${q(todoId)})`), { msg: "un-ticked item not back under Open" });
    });

    await check(`${label}: TODO tabs count items`, async () => {
      const t = (await getJson(appBase, "/api/todo?p=alpha")).json;
      const counts = await p.evalJS(`Object.fromEntries([...document.querySelectorAll(".tabs button")].map(b => [b.childNodes[0].textContent.trim(), b.querySelector(".n")?.textContent]))`);
      assert(counts.Open === String(t.filter((x) => !x.done).length) && counts.All === String(t.length) && counts.Done === String(t.filter((x) => x.done).length), q(counts));
    });

    await check(`${label}: TODO checkbox size`, () => checkChoice(p, ".task .check"));
    if (isPhone) await checkTapTargets(p, `${label} TODO`);
    await checkNames(p, `${label} TODO`);

    // ===== 5. Calendar =====
    await go(p, "#/alpha/cal", `!!document.querySelector(".cal-month")`);

    if (isPhone) await check(`${label}: compact calendar header keeps month and arrows together`, async () => {
      assert(await p.evalJS(`$(".head h1").getBoundingClientRect().top >= $("#top").getBoundingClientRect().bottom + 6 &&
        $(".cal-title").getBoundingClientRect().top < $(".cal-nav").getBoundingClientRect().bottom &&
        $(".cal-title").getBoundingClientRect().bottom > $(".cal-nav").getBoundingClientRect().top &&
        $(".cal-grid").getBoundingClientRect().top <= 180 && $(".cal-bar .seg").getBoundingClientRect().right <= $(".cal-new").getBoundingClientRect().left`), "calendar header stacked or crowded");
    });
    if (isPhone) await check(`${label}: calendar options work at 320px with two rows`, async () => {
      try {
        await p.setViewportHeight(opts.height, 320);
        assert(await p.evalJS(`$(".cal-grid").getBoundingClientRect().top <= 180 &&
          $(".cal-bar .seg").getBoundingClientRect().right <= $(".cal-new").getBoundingClientRect().left &&
          !$("#cal-options a").offsetWidth && $(".head").scrollWidth <= innerWidth`), "header wraps or export visible");
        await p.evalJS('const moreCal = $("[popovertarget=cal-options]"); moreCal.focus(); moreCal.click()');
        await waitFor(() => p.evalJS('$("#cal-options a[download]").offsetHeight >= 44'));
        await p.pressKey("Escape", "Escape", 27);
        await waitFor(() => p.evalJS('!$("#cal-options").offsetWidth && document.activeElement.matches("[popovertarget=cal-options]")'));
      } finally { await p.setViewportHeight(opts.height, opts.width); }
    });
    await check(`${label}: calendar fits four, five and six Monday-first weeks`, async () => {
      const sizes = await p.evalJS(`(async () => {
        const saved = {...CAL}, counts = [];
        try {
          for (const start of ["2021-02-01","2026-12-01","2026-03-01"]) {
            CAL.pick = CAL.at = start;
            await render();
            counts.push(document.querySelectorAll(".cal-cell").length);
          }
        } finally { Object.assign(CAL, saved); await render(); }
        return counts;
      })()`);
      assert(sizes.join() === "28,35,42", q(sizes));
      assert(await p.evalJS(`getComputedStyle($(".cal-ev .n")).whiteSpace !== "nowrap"`), "event title cannot wrap");
    });
    await check(`${label}: calendar arrows move focus and Enter and Space select a day`, async () => {
      await p.evalJS('$(".cal-cell.today").focus()');
      for (const [key, code, vk] of [["ArrowRight", "ArrowRight", 39], ["Enter", "Enter", 13],
                                    ["ArrowLeft", "ArrowLeft", 37], [" ", "Space", 32]]) {
        await p.pressKey(key, code, vk);
        assert(await p.evalJS(`document.querySelectorAll('.cal-cell[tabindex="0"]').length === 1 &&
          document.activeElement === $(".cal-cell.today${["ArrowRight", "Enter"].includes(key) ? " + .cal-cell" : ""}") &&
          document.activeElement.tabIndex === 0 &&
          document.activeElement.matches('.cal-pick[aria-selected="true"]') === ${!key.startsWith("Arrow")}`), key);
      }
    });

    await check(`${label}: calendar Month navigation (previous, Today, next)`, async () => {
      const t0 = await p.evalJS(`document.querySelector(".cal-title").textContent`);
      await p.evalJS(`document.querySelector('.cal-nav button[aria-label="Next month"]').click()`);
      await waitFor(() => p.evalJS(`document.querySelector(".cal-title").textContent !== ${q(t0)}`));
      await p.evalJS(`document.querySelector('.cal-nav button[aria-label="Previous month"]').click()`);
      await waitFor(() => p.evalJS(`document.querySelector(".cal-title").textContent === ${q(t0)}`));
      await p.evalJS(`document.querySelector('.cal-nav button[aria-label="Next month"]').click()`);
      await waitFor(() => p.evalJS(`document.querySelector(".cal-title").textContent !== ${q(t0)}`));
      await p.evalJS(`[...document.querySelectorAll(".cal-nav button")].find(b => b.textContent.trim() === "Today").click()`);
      await waitFor(() => p.evalJS(`document.querySelector(".cal-title").textContent === ${q(t0)}`));
    });

    if (isPhone) {
      await check(`${label}: calendar phone month shows a day list`, async () => {
        assert(await p.evalJS(`!!document.querySelector(".cal-month.compact") && document.querySelector(".cal-daylist").innerText.includes("Design sync")`), "compact month or today's list missing");
        const oldH3 = await p.evalJS(`document.querySelector(".cal-daylist h3").textContent`);
        await p.evalJS(`[...document.querySelectorAll(".cal-cell")].find(c => !c.classList.contains("today") && !c.classList.contains("out")).click()`);
        await waitFor(() => p.evalJS(`document.querySelector(".cal-daylist h3").textContent !== ${q(oldH3)}`));
        await p.evalJS(`[...document.querySelectorAll(".cal-nav button")].find(b => b.textContent.trim() === "Today").click()`);
        await waitFor(() => p.evalJS(`document.querySelector(".cal-daylist").innerText.includes("Design sync")`));
      });
      await checkTapTargets(p, `${label} Calendar`);
    }

    await check(`${label}: calendar event details card, Escape closes it`, async () => {
      await p.evalJS(`(() => {
        const b = [...document.querySelectorAll(".cal-ev")].find(b => b.innerText.includes("Design sync"));
        b.focus(); b.click(); $(phoneWidth() ? "#more" : "#theme").focus();
      })()`);
      await waitFor(() => p.evalJS(`!!document.activeElement.closest("dialog.cal-sheet:modal .cal-card")`), { msg: "details dialog did not open" });
      assert(await p.evalJS(`document.activeElement.matches("h2") && $(".cal-card .dialog-close svg") &&
        $(".cal-card .dialog-close").offsetWidth >= 44 && getComputedStyle($(".cal-card .dialog-close")).color === getComputedStyle($(".cal-card")).color`), "close button or initial focus");
      assert((await p.evalJS(`document.querySelector(".cal-card").innerText`)).includes("Alice"), "organiser missing in details");
      await p.pressKey("Escape", "Escape", 27);
      await waitFor(() => p.evalJS(`!$(".cal-sheet").open && document.activeElement.matches(".cal-ev") && document.activeElement.innerText.includes("Design sync")`), { msg: "Escape did not close the details" });
    });

    await check(`${label}: calendar save error stays inside the dialog`, async () => {
      await p.evalJS(`(() => {
        $(".cal-ev").click(); $(".cal-card-actions button").click();
        const real = window.fetch;
        window.fetch = (url, opts) => {
          if (!String(url).includes("/api/calendar/") || !opts?.body) return real(url, opts);
          window.fetch = real;
          return Promise.reject(new Error("Save offline"));
        };
        $(".cal-sheet .edit-form").requestSubmit();
      })()`);
      await waitFor(() => p.evalJS('$(".cal-sheet:modal [role=alert]")?.innerText.includes("Save offline")'));
      await discardEdit();
    });

    await check(`${label}: calendar edit survives refresh, Escape and backdrop until discarded`, async () => {
      await p.evalJS(`(async () => {
        $(".cal-ev").click(); $(".cal-card-actions button").click();
        const field = $(".edit-form [name=notes]"); field.value = "مسودة"; field.dispatchEvent(new Event("input"));
        await refresh(true);
      })()`);
      assert(await p.evalJS(`(() => {
        const real = confirm; let count = 0;
        try {
          window.confirm = () => { count++; return false; };
          $(".edit-form").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          $(".cal-sheet").click();
          return count === 2 && $(".cal-sheet").matches(":modal") && $(".edit-form [name=notes]").value === "مسودة";
        } finally { window.confirm = real; }
      })()`), "calendar edit lost");
      await discardEdit();
    });

    await check(`${label}: calendar Week view`, async () => {
      await p.evalJS(`[...document.querySelectorAll('.seg button[role="tab"]')].find(b => b.textContent.trim() === "Week").click()`);
      if (isPhone) {
        await waitFor(() => p.evalJS(`document.querySelectorAll(".cal-weeklist .cal-wl-day").length === 7`), { msg: "phone week list did not render 7 days" });
      } else {
        await waitFor(() => p.evalJS(`document.querySelectorAll(".cal-week .cal-block").length >= 2`), { msg: "desktop week blocks did not render" });
        const blocks = await p.evalJS(`[...document.querySelectorAll(".cal-week .cal-block")].map(b => ({ top: b.style.top, height: b.style.height, left: Math.round(b.getBoundingClientRect().left), h: Math.round(b.getBoundingClientRect().height) }))`);
        for (const b of blocks) assert(b.top && b.height && b.h >= 24, `block not positioned (CSP blocked style?): ${q(b)}`);
        assert(blocks[0].left !== blocks[1].left, `overlapping events should sit side by side: ${q(blocks)}`);
      }
      const title0 = await p.evalJS(`document.querySelector(".cal-title").textContent + "|" + document.body.innerText.slice(0, 0) + [...document.querySelectorAll(".cal-wkday b, .cal-wl-day .cal-num")].map(e => e.textContent).join(",")`);
      await p.evalJS(`document.querySelector('.cal-nav button[aria-label="Next week"]').click()`);
      await waitFor(() => p.evalJS(`(document.querySelector(".cal-title").textContent + "|" + [...document.querySelectorAll(".cal-wkday b, .cal-wl-day .cal-num")].map(e => e.textContent).join(",")) !== ${q(title0)}`), { msg: "Next week did not change the days shown" });
      await p.evalJS(`[...document.querySelectorAll(".cal-nav button")].find(b => b.textContent.trim() === "Today").click()`);
      await waitFor(() => p.evalJS(`(document.querySelector(".cal-title").textContent + "|" + [...document.querySelectorAll(".cal-wkday b, .cal-wl-day .cal-num")].map(e => e.textContent).join(",")) === ${q(title0)}`), { msg: "Today did not come back" });
    });

    const evTitle = `UI event ${stamp}`;
    const evDay = localISO(new Date(Date.now() + 3 * 864e5));
    let evId = "";
    await check(`${label}: calendar create an event`, async () => {
      await p.evalJS(`[...document.querySelectorAll('.seg button[role="tab"]')].find(b => b.textContent.trim() === "Month").click()`);
      await waitFor(() => p.evalJS(`!!document.querySelector(".cal-month")`));
      await p.evalJS(`document.querySelector(".cal-new").click()`);
      await waitFor(() => p.evalJS(`!document.querySelector(".cal-add").hidden`), { msg: "new-event form did not open" });
      await clearToast(p);
      await p.evalJS(`(() => {
        const f = document.querySelector(".cal-add");
        f.start.value = ${q(evDay)}; f.time.value = "14:00"; f.title.value = ${q(evTitle)}; f.who.value = "Tester"; f.where.value = "Room 4";
        f.requestSubmit();
      })()`);
      await waitToast(p, /Event added/);
      const evs = (await getJson(appBase, "/api/calendar?p=alpha")).json;
      const ev = evs.find((e) => e.title === evTitle);
      assert(ev && ev.start === evDay && ev.time === "14:00", `saved event: ${q(ev)}`);
      evId = ev.id;
    });

    const openAgendaEdit = async (title) => {
      await p.evalJS(`[...document.querySelectorAll('.seg button[role="tab"]')].find(b => b.textContent.trim() === "Agenda").click()`);
      // the page redraws itself after a click: press Edit again until the form is really there
      await waitFor(() => p.evalJS(`(() => {
        if (document.querySelector(".edit-form")) return true;
        const ev = [...document.querySelectorAll("ol.timeline .ev")].find(e => e.innerText.includes(${q(title)}));
        ev?.querySelector("button.linkish")?.click();
        return false;
      })()`), { timeout: 8000, interval: 250, msg: `edit form for ${title} did not open` });
    };

    await check(`${label}: calendar Agenda lists it, edit saves the change`, async () => {
      await openAgendaEdit(evTitle);
      await clearToast(p);
      await p.evalJS(`(() => { const f = document.querySelector(".edit-form"); f.title.value = ${q(evTitle + " v2")}; f.requestSubmit(); })()`);
      await waitToast(p, /Event changed/);
      const ev = (await getJson(appBase, "/api/calendar?p=alpha")).json.find((e) => e.id === evId);
      assert(ev.title === evTitle + " v2", `title is ${ev.title}`);
    });

    await check(`${label}: calendar stale edit is refused`, async () => {
      await go(p, "#/alpha/cal", `!!document.querySelector(".cal-title")`);
      await openAgendaEdit(evTitle + " v2");
      const cur = (await getJson(appBase, "/api/calendar?p=alpha")).json.find((e) => e.id === evId);
      const bump = await postJson(appBase, `/api/calendar/${evId}/edit?p=alpha`, { by: "OtherPerson", base: cur.rev, where: "Elsewhere" });
      assert(bump.status === 200, `concurrent edit failed: ${q(bump)}`);
      await clearToast(p);
      await p.withAllowedNetwork(/status of 4\d\d/, async () => {
        await p.evalJS(`(() => { const f = document.querySelector(".edit-form"); f.title.value = "stale title"; f.requestSubmit(); })()`);
        await waitToast(p, /Someone changed this item since you opened it/i, "stale calendar message did not appear");
      });
      const after = (await getJson(appBase, "/api/calendar?p=alpha")).json.find((e) => e.id === evId);
      assert(after.title === evTitle + " v2" && after.where === "Elsewhere", `stale edit changed the event: ${q(after)}`);
      await discardEdit();
    });

    await check(`${label}: calendar .ics link downloads the calendar`, async () => {
      await go(p, "#/alpha/cal", `!!document.querySelector(".cal-title")`);
      const link = await p.evalJS(`(() => { const a = [...document.querySelectorAll("#main a.btn")].find(a => a.textContent.includes(".ics")); return a && { href: a.getAttribute("href"), dl: a.getAttribute("download") }; })()`);
      assert(link && link.href === "/api/calendar.ics?p=alpha" && link.dl === "alpha.ics", q(link));
      const r = await fetch(appBase + link.href);
      const body = await r.text();
      assert(r.status === 200 && /text\/calendar/.test(r.headers.get("content-type") || ""), `ics answer ${r.status} ${r.headers.get("content-type")}`);
      assert(body.includes("BEGIN:VCALENDAR") && body.includes("Design sync") && body.includes(evTitle), "the .ics file lacks the events");
    });

    await check(`${label}: calendar Agenda view`, async () => {
      await p.evalJS(`[...document.querySelectorAll('.seg button[role="tab"]')].find(b => b.textContent.trim() === "Agenda").click()`);
      await waitFor(() => p.evalJS(`!!document.querySelector("ol.timeline") && document.querySelector("ol.timeline").innerText.includes("Design sync")`), { msg: "agenda did not render events" });
    });

    // ===== 6. Docs =====
    await go(p, "#/alpha/doc/notes/plan.md", `document.querySelector("#main")?.innerText.includes("Alpha Plan")`);

    await check(`${label}: document path and move action open from the compact header`, async () => {
      assert(await p.evalJS(`$(".head").offsetHeight <= 62 && !$("#doc-options").offsetWidth`), "doc header too tall");
      await p.evalJS(`$("[popovertarget=doc-options]").click()`);
      assert(await p.evalJS(`$("#doc-options").innerText.includes("docs/notes/plan.md") && $("#doc-options button").offsetWidth > 0`), "missing path or move");
      await p.pressKey("Escape", "Escape", 27);
      await waitFor(() => p.evalJS(`!$("#doc-options").offsetWidth`));
    });
    await check(`${label}: docs edit, autosave and preview`, async () => {
      await p.setHash("#/alpha/edit/notes/plan.md");
      await waitFor(() => p.evalJS(`!!document.querySelector(".md-src")`), { msg: "doc editor did not load" });
      assert(await p.evalJS('!$("#bottom").offsetHeight'), "bar in editor");
      assert(await p.evalJS('$(".tb") && [...document.querySelectorAll(".tb")].every(b => b.getAttribute("aria-label") && b.querySelector("svg"))'), "editor tool missing label or icon");
      await checkChoice(p, ".autosave input");
      if (isPhone) assert(await p.evalJS(`(() => {
        const tools = document.querySelector(".ed-toolbar"), box = tools.getBoundingClientRect();
        const save = document.querySelector(".autosave").getBoundingClientRect();
        const mode = document.querySelector(".ed-bar .seg").getBoundingClientRect();
        return box.width >= innerWidth - 32 && box.top >= mode.bottom && save.top < mode.bottom &&
          tools.scrollWidth > box.width && getComputedStyle(tools).maskImage !== "none" &&
          [...tools.querySelectorAll("button")].every(b => b.offsetWidth >= 44 && b.offsetHeight >= 44);
      })()`), "formatting needs a full scrollable row below autosave and view controls");
      if (isPhone) {
        assert(await p.evalJS('getComputedStyle($(".ed-bar"), "::after").content !== "none"'), "missing scroll cue");
        try {
          await p.setViewportHeight(opts.height, 760);
          await waitFor(() => p.evalJS(`$(".ed-toolbar").scrollWidth === $(".ed-toolbar").clientWidth &&
            getComputedStyle($(".ed-bar"), "::after").content === "none" && getComputedStyle($(".ed-toolbar")).maskImage === "none"`));
        } finally { await p.setViewportHeight(opts.height, opts.width); }
        await waitFor(() => p.evalJS('getComputedStyle($(".ed-bar"), "::after").content !== "none"'));
        await p.evalJS('$(".ed-toolbar").scrollLeft = $(".ed-toolbar").scrollWidth');
        await waitFor(() => p.evalJS('getComputedStyle($(".ed-bar"), "::after").content === "none" && $(".tb:last-child").getBoundingClientRect().right <= innerWidth - 24'));
      }
      const marker = `AUTOSAVE_${stamp}`;
      await p.evalJS(`(() => { const ta = document.querySelector(".md-src"); ta.value = "# Alpha Plan\\n\\nUpdated with **${marker}**.\\n"; ta.dispatchEvent(new Event("input")); })()`);
      await p.evalJS(`document.querySelector('.seg button[data-m="preview"]').click()`);
      await waitFor(() => p.evalJS(`document.querySelector(".ed-grid.preview") && document.querySelector(".md-preview b")?.textContent === ${q(marker)}`), { msg: "preview did not render the bold text" });
      if (isPhone) assert(await p.evalJS(`!document.querySelector(".ed-toolbar").offsetHeight`), "preview still shows formatting");
      await waitFor(() => p.evalJS(`/^Saved\\b/.test(document.querySelector(".ed-status")?.textContent || "")`), { timeout: 8000, msg: "autosave did not finish" });
      const saved = (await getJson(appBase, "/api/doc?p=alpha&path=notes/plan.md")).json;
      assert(saved.text.includes(marker), "autosaved text is not on the server");
    });

    await check(`${label}: failed autosave keeps the draft and offers Retry until saved`, async () => {
      await p.evalJS(`(() => {
        const real = fetch;
        window.fetch = (u, o) => {
          if (String(u).startsWith("/api/doc") && o?.method === "POST") {
            window.fetch = real;
            return Promise.reject(new Error("offline"));
          }
          return real(u, o);
        };
        const ta = $(".md-src"); ta.value += "Retry me"; ta.dispatchEvent(new Event("input"));
      })()`);
      await waitFor(() => p.evalJS('$(".ed-status").textContent.includes("Save failed") && !$(".ed-recovery button").hidden'));
      assert(await p.evalJS('$(".ed-status [role=status]").textContent.startsWith("Save failed")'), "save failure not announced");
      await p.evalJS('$(".ed-recovery button").click()');
      await waitFor(() => p.evalJS('$(".ed-status").textContent.startsWith("Saved") && $(".ed-recovery button").hidden'));
      assert(await p.evalJS('$(".ed-status [role=status]").textContent === "Saved" && $(".ed-status").textContent.includes("words")'),
        "save result missing or word count in live region");
      assert((await getJson(appBase, "/api/doc?p=alpha&path=notes/plan.md")).json.text.includes("Retry me"), "retry lost the edit");
    });

    await check(`${label}: first visit to the doc editor shows a pressed view mode`, async () => {
      await p.evalJS(`localStorage.removeItem("multaqa-edmode")`);
      await go(p, "#/alpha/home");
      await go(p, "#/alpha/edit/notes/plan.md", `!!document.querySelector(".md-src")`);
      const st = await p.evalJS(`(() => {
        const vis = b => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(b).display !== "none"; };
        const btns = [...document.querySelectorAll(".seg button")].filter(vis);
        return { visible: btns.map(b => b.textContent + ":" + b.getAttribute("aria-pressed")), pressed: btns.some(b => b.getAttribute("aria-pressed") === "true") };
      })()`);
      assert(st.pressed, `no pressed mode among the visible buttons: ${q(st.visible)}`);
    });

    await check(`${label}: create a new doc`, async () => {
      const docPath = `notes/ui-new-${label}-${Date.now()}.md`;
      await go(p, "#/alpha/newdoc", `!!document.querySelector(".md-src") && !!document.querySelector(".edit-bar input")`);
      await p.evalJS(`(() => {
        document.querySelector(".edit-bar input").value = ${q(docPath)};
        const ta = document.querySelector(".md-src"); ta.value = "# Brand new\\n\\nWritten by the UI test.\\n"; ta.dispatchEvent(new Event("input"));
      })()`);
      await clearToast(p);
      await p.evalJS(`[...document.querySelectorAll("#main .btn-row button")].find(b => b.textContent.trim() === "Save").click()`);
      await waitFor(() => p.evalJS(`location.hash === ${q("#/alpha/edit/" + docPath)}`), { msg: "did not move to the saved doc" });
      const saved = (await getJson(appBase, "/api/doc?p=alpha&path=" + encodeURIComponent(docPath))).json;
      assert(saved.text.includes("Written by the UI test."), "new doc not saved");
    });

    const openConflictDoc = async (mineText, theirsText) => {
      await p.evalJS(`localStorage.setItem("multaqa-autosave", "off"); Object.keys(localStorage).filter(k => k.startsWith("multaqa-draft")).forEach(k => localStorage.removeItem(k));`);
      await go(p, "#/alpha/home");
      await go(p, "#/alpha/edit/notes/conflict.md", `!!document.querySelector(".md-src")`);
      await p.evalJS(`(() => { const ta = document.querySelector(".md-src"); ta.value = ${q(mineText)}; ta.dispatchEvent(new Event("input")); })()`);
      const cur = (await getJson(appBase, "/api/doc?p=alpha&path=notes/conflict.md")).json;
      const w = await postJson(appBase, "/api/doc?p=alpha", { path: "notes/conflict.md", text: theirsText, base_mtime: cur.mtime, by: "Other" });
      assert(w.status === 200, `their save failed: ${q(w)}`);
      await p.evalJS(`edState.check(true)`);
      await waitFor(() => p.evalJS(`(() => { const b = document.querySelector(".ed-banner"); return b && !b.hidden && /Someone changed this doc/.test(b.innerText); })()`), { msg: "conflict banner did not appear" });
    };

    await check(`${label}: reopening a stale draft twice keeps its original base`, async () => {
      const key = "multaqa-draft:alpha:notes/conflict.md";
      await go(p, "#/alpha/home", '!!document.querySelector(".overview")');
      await p.evalJS(`localStorage.setItem(${q(key)}, JSON.stringify({text:"Old draft", base:"123"}))`);
      for (let i = 0; i < 2; i++) {
        await go(p, "#/alpha/edit/notes/conflict.md", '!!document.querySelector(".md-src")');
        await p.evalJS(`(() => { const t = document.querySelector(".md-src"); t.value += "!"; t.dispatchEvent(new Event("input")); })()`);
        assert(await p.evalJS(`JSON.parse(localStorage.getItem(${q(key)})).base === "123" &&
          /paused/.test(document.querySelector(".ed-banner").textContent)`), "stale draft became current");
        await go(p, "#/alpha/home", '!!document.querySelector(".overview")');
      }
      await p.evalJS(`localStorage.removeItem(${q(key)})`);
    });

    await check(`${label}: late autosave cannot clear another project's draft`, async () => {
      await go(p, "#/alpha/edit/notes/plan.md", '!!document.querySelector(".md-src")');
      await p.evalJS(`(() => {
        localStorage.removeItem("multaqa-autosave");
        localStorage.setItem("multaqa-draft:beta:notes/plan.md", "Beta draft");
        const real = window.fetch;
        window.fetch = (u, o) => {
          if (!String(u).startsWith("/api/doc?") || !o?.body) return real(u, o);
          window.fetch = real;
          return new Promise(resolve => { window.finishDoc = () => resolve(real(u, o)); });
        };
        const ta = document.querySelector(".md-src"); ta.value += "More"; ta.dispatchEvent(new Event("input"));
      })()`);
      await go(p, "#/beta/home", 'P === "beta" && !!window.finishDoc');
      await p.evalJS("window.finishDoc()");
      await waitFor(() => p.evalJS('!localStorage.getItem("multaqa-draft:alpha:notes/plan.md")'));
      assert(await p.evalJS('localStorage.getItem("multaqa-draft:beta:notes/plan.md") === "Beta draft"'), "deleted Beta draft");
    });

    await check(`${label}: docs conflict, Use theirs keeps my text on this device`, async () => {
      await openConflictDoc("My local edit one\n", "# Conflict doc\n\nTheir edit one.\n");
      await p.evalJS(`[...document.querySelectorAll(".ed-banner button")].find(b => b.textContent === "See their version").click()`);
      await waitFor(() => p.evalJS(`$(".md-preview").offsetWidth > 0 && $(".md-preview").innerText.includes("Their edit one")`), { msg: "their version not visible" });
      await p.evalJS(`$(".ed-banner button").click()`);
      assert(await p.evalJS(`!!$(".ed-grid.${isPhone ? "write" : "split"}") && !$(".md-preview.theirs")`), "comparison did not restore mode");
      await p.evalJS(`$(".ed-banner button").click()`);
      await p.evalJS(`[...document.querySelectorAll(".ed-banner button")].find(b => b.textContent === "Use theirs").click()`);
      await waitFor(() => p.evalJS(`document.querySelector(".md-src").value.includes("Their edit one")`), { msg: "text did not switch to theirs" });
      assert(await p.evalJS(`localStorage.getItem("multaqa-replaced:alpha:notes/conflict.md")`) === "My local edit one\n", "my replaced text was not kept");
      await p.evalJS('$(".ed-recovery button:last-child").click()');
      assert(await p.evalJS('$(".md-src").value') === "My local edit one\n", "restore did not bring back my text");
    });

    await check(`${label}: docs conflict, Keep mine then Save replaces theirs`, async () => {
      await openConflictDoc("My second edit\n", "# Conflict doc\n\nTheir edit two.\n");
      await p.evalJS(`[...document.querySelectorAll(".ed-banner button")].find(b => b.textContent === "Keep mine").click()`);
      await clearToast(p);
      await p.evalJS(`[...document.querySelectorAll("#main .btn-row button")].find(b => b.textContent.trim() === "Save").click()`);
      await waitToast(p, /^Saved/);
      const saved = (await getJson(appBase, "/api/doc?p=alpha&path=notes/conflict.md")).json;
      assert(saved.text.includes("My second edit") && !saved.text.includes("Their edit two"), `server text: ${saved.text}`);
      await p.evalJS(`localStorage.removeItem("multaqa-autosave")`);
    });

    await check(`${label}: docs stale save without the banner is refused by the server`, async () => {
      const cur = (await getJson(appBase, "/api/doc?p=alpha&path=notes/plan.md")).json;
      const r = await postJson(appBase, "/api/doc?p=alpha", { path: "notes/plan.md", text: "# stale\n", base_mtime: String(Number(cur.mtime) - 1000), by: "Other" });
      assert(r.status === 400 && /changed this doc/i.test(r.json?.error || ""), `${r.status} ${q(r.json)}`);
    });

    if (isPhone) await checkTapTargets(p, `${label} Doc editor`);
    await go(p, "#/alpha/guide", `!!document.querySelector(".md-src")`);
    await go(p, "#/alpha/files", `document.querySelector("#main .head h1")?.textContent === "Files"`);

    // ===== 7. Ask AI panel, phone gestures =====
    await go(p, "#/alpha/home", `document.querySelector("#ws-name")?.textContent === "Alpha Project"`);
    if (isPhone) {
      await check(`${label}: offline pull leaves a warning and clears the spinner`, async () => {
        await p.evalJS(`(() => {
          const real = fetch; window.restoreFetch = () => window.fetch = real;
          window.fetch = () => Promise.reject(new Error("offline"));
          $("#main .scroll").scrollTop = 0;
        })()`);
        try {
          await p.touchSwipe(160, 220, 160, 470, { steps: 7, durationMs: 260 });
          await waitFor(() => p.evalJS('!$("#disconnected").hidden && !$(".ptr.on") && !$(".ptr.busy")'), { msg: "stuck after pull" });
        } finally {
          await p.evalJS("restoreFetch(); refresh(false)");
          await clearToast(p);
        }
      });
      await check(`${label}: swipe right opens the menu`, async () => {
        await p.evalJS(`document.body.classList.remove("nav-open", "ai-open")`);
        await p.touchSwipe(20, 400, 220, 400, { steps: 6, durationMs: 180 });
        assert(await p.evalJS(`document.body.classList.contains("nav-open")`), "nav-open was not set after the swipe");
        await p.evalJS(`document.querySelector("#scrim").click()`);
        await waitFor(() => p.evalJS(`!document.body.classList.contains("nav-open")`));
      });
      await check(`${label}: a swipe survives a redraw while the finger is down`, async () => {
        // the background refresh can replace the touched element: its later touch events no longer bubble to the page
        await p.evalJS(`document.addEventListener("touchstart", e => { const v = e.target.closest("#main .scroll"); window.__gone = !!v; v?.replaceWith(v.cloneNode(true)); }, { once: true })`);
        let followed = false;
        await p.touchSwipe(360, 400, 305, 400, { steps: 5, durationMs: 360, onMid: async () => { followed = await p.evalJS(`!!document.querySelector("#ai.dragging")`); } });
        const after = await p.evalJS(`({ gone: window.__gone, open: document.body.classList.contains("ai-open"), dragging: !!document.querySelector("#ai.dragging") })`);
        assert(after.gone, "the test did not replace the touched element");
        assert(followed, "the panel stopped following the finger after the redraw");
        assert(!after.open && !after.dragging, `did not spring back: ${q(after)}`);
      });
      await check(`${label}: short swipe left springs back`, async () => {
        let sawDragging = false;
        await p.touchSwipe(360, 400, 305, 400, { steps: 5, durationMs: 360, onMid: async () => { sawDragging = await p.evalJS(`!!document.querySelector("#ai.dragging")`); } });
        const after = await p.evalJS(`({ open: document.body.classList.contains("ai-open"), dragging: !!document.querySelector("#ai.dragging") })`);
        assert(sawDragging, "the panel never followed the finger");
        assert(!after.open && !after.dragging, `did not spring back: ${q(after)}`);
      });
      await check(`${label}: swipe left opens Ask AI and the panel follows the finger`, async () => {
        let midTx = null;
        await p.touchSwipe(360, 400, 100, 400, { steps: 8, durationMs: 220, onMid: async () => {
          midTx = await p.evalJS(`(() => { const el = document.querySelector("#ai"); if (!el || !el.classList.contains("dragging")) return null; return new DOMMatrix(getComputedStyle(el).transform).m41; })()`);
        } });
        assert(midTx !== null && midTx > 0 && midTx < opts.width, `panel did not follow the finger (midTx=${midTx})`);
        await waitFor(() => p.evalJS(`document.body.classList.contains("ai-open")`), { msg: "Ask AI did not open" });
      });
    } else {
      await check(`${label}: Ask AI panel opens`, async () => {
        await p.evalJS(`document.querySelector("#ai-btn").click()`);
        await waitFor(() => p.evalJS(`document.body.classList.contains("ai-open") && !!document.querySelector("#ai-in")`));
      });
    }
    if (isPhone) await checkTapTargets(p, `${label} Ask AI`);

    await check(`${label}: live Ask AI keeps free text and readable starter questions`, async () => {
      await p.evalJS('Promise.all($("#ai").getAnimations().map(a => a.finished)).then(() => true)');
      assert(await p.evalJS(`(() => {
        const list = $(".ai-chips"), log = $(".ai-log");
        return $("#ai-in").matches("textarea:enabled") && !$(".demo-presets") && $("#ai .send") && list.children.length &&
          [...list.children].every(b => b.scrollWidth <= b.clientWidth && (!phoneWidth() || b.offsetHeight >= 44)) &&
          (!phoneWidth() || (!$("#bottom").offsetHeight && $(".ai-empty").getBoundingClientRect().top - log.getBoundingClientRect().top < 40));
      })()`), "starter layout or live input");
    });
    await check(`${label}: Ask AI Latest respects reduced motion`, async () => {
      try {
        for (const [value, expected] of [["reduce", "instant"], ["no-preference", "smooth"]]) {
          await p.reducedMotion(value);
          const behavior = await p.evalJS(`(() => {
            const log = $(".ai-log"); let result;
            log.scrollTo = opts => result = opts.behavior;
            try { $(".ai-latest").click(); return result; } finally { delete log.scrollTo; }
          })()`);
          assert(behavior === expected, value + " gave " + behavior);
        }
      } finally { await p.reducedMotion(null); }
    });

    await check(`${label}: Ask AI announces start and failure without repeating on redraw`, async () => {
      assert(await p.evalJS(`(async () => {
        const sr = $("#ai-sr"), real = fetch, changes = [];
        const observer = new MutationObserver(() => changes.push(sr.textContent));
        observer.observe(sr, { childList: true });
        try {
          window.fetch = (url, options) => String(url).startsWith("/api/ask") ?
            Promise.resolve(Response.json({error:"Test failure"}, {status:503})) : real(url, options);
          await aiSend("Test the failure message");
          drawAI();
          await Promise.resolve();
          return sr === $("#ai-sr") && changes.length === 2 && changes[0].includes("working") && changes[1].includes("Test failure");
        } finally { window.fetch = real; observer.disconnect(); }
      })()`), "missing or repeated AI status");
    });

    await check(`${label}: Ask AI keeps drafts and destination per project`, async () => {
      await p.evalJS(`$("#ai-in").value = "مسودة"; $("#ai-in").dispatchEvent(new Event("input"))`);
      await p.evalJS(`(() => {
        const data = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="), c => c.charCodeAt(0));
        window.pic = new File([data], "private.png", { type: "image/png" });
        aiAttach([pic]); $(".ai-pending button").click(); aiAttach([pic]);
      })()`);
      await waitFor(() => p.evalJS('$(".ai-pending img")?.src.startsWith("data:")'));
      assert(!(await getJson(appBase, "/api/state?p=alpha")).json.files.some(f => f.name.endsWith("private.png")), "shared before Send");
      await go(p, "#/beta/home", '$("#ai-in")?.dataset.project === "beta"');
      assert(await p.evalJS('!$(".ai-pending img") && !$("#ai-in").value && $(".destination").innerText === "Beta Lab" && $(".destination").offsetWidth > 0'), "wrong destination or leaked text");
      await go(p, "#/alpha/home", '$("#ai-in")?.dataset.project === "alpha"');
      assert(await p.evalJS('!!$(".ai-pending img") && $("#ai-in").value === "مسودة"'), "lost Alpha draft");
    });

    await check(`${label}: Ask AI answers from the canned stream (no real AI)`, async () => {
      const before = p.getAskIntercepted();
      await p.evalJS('window.liveAnswer = $("#ai-sr")');
      await p.evalJS(`(() => { const inp = document.querySelector("#ai-in"); inp.value = "Ping from regression suite"; inp.dispatchEvent(new Event("input")); document.querySelector("#ai .ai-ib.send").click(); })()`);
      await waitFor(() => p.evalJS(`document.querySelector("#ai .ai-log")?.innerText.includes("Canned AI reply from test harness.")`), { msg: "canned reply did not render" });
      assert((await getJson(appBase, "/api/state?p=alpha")).json.files.filter(f => f.name.endsWith("private.png")).length === 1, "picture was not uploaded once on Send");
      assert(p.getAskIntercepted() === before + 1, "expected /api/ask to be intercepted exactly once");
      await waitFor(() => p.evalJS('liveAnswer === $("#ai-sr") && liveAnswer.getAttribute("aria-live") === "polite" && liveAnswer.textContent === "The AI answered."'),
        { msg: "AI completion announcement missing or live region replaced" });
      await p.evalJS("delete window.liveAnswer");
      await p.evalJS(`document.querySelector('#ai .ai-pill button[aria-label="Close"]')?.click()`);
      await waitFor(() => p.evalJS(`!document.body.classList.contains("ai-open")`));
    });

    // ===== 8. Whiteboard =====
    await check(`${label}: whiteboard full screen with Close`, async () => {
      await openBoard(c, "e1");
      assert(await p.evalJS('!$("#bottom").offsetHeight'), "bar on whiteboard");
      const info = await p.evalJS(`({ full: document.body.classList.contains("board-full"), exit: document.querySelector(".board-exit")?.textContent.trim() })`);
      assert(info.full && info.exit.includes("Close"), q(info));
      if (isPhone) {
        const small = await p.boardEval(`[...document.querySelectorAll("#toolbar button, #corner button, #selbar button")].filter(b => { const r = b.getBoundingClientRect(); return r.width > 0 && (r.width < 39.5 || r.height < 39.5); }).map(b => (b.id || b.title || b.className) + "(" + Math.round(b.getBoundingClientRect().width) + "x" + Math.round(b.getBoundingClientRect().height) + ")")`);
        assert(small.length === 0, `whiteboard buttons under 40x40: ${small.join(", ")}`);
      }
      await closeBoard(p);
    });

    if (isPhone) await check(`${label}: narrow board starts at content, fits distant notes and exposes all tools`, async () => {
      await p.setViewportHeight(640, 320);
      try {
        await openBoard(c, "e1");
        const result = await p.boardEval(`(() => {
          const rect = s => $(s).getBoundingClientRect();
          const visible = b => { const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.width >= 44 && r.height >= 44 && r.bottom <= innerHeight; };
          const tools = [...document.querySelectorAll("#toolbar button")].filter(b => b.offsetWidth);
          if (tools.length !== 7 || !tools.every(visible) || ![...document.querySelectorAll("#corner button")].every(visible)) return "clipped controls";
          for (const group of ["shapes", "extras"]) {
            $('[popovertarget=' + group + ']').click();
            if (![...document.querySelectorAll("#" + group + " button")].every(visible)) return group;
            $("#" + group + " [data-tool]").click();
            if (!$("#" + group + " .on") || $("#" + group).matches(":popover-open")) return "tool state";
          }
          setTool("select");
          els.set("distant", { ...els.get("e1"), id:"distant", x:2600, y:3400 }); order.push("distant");
          localStorage.removeItem("wb-view:fresh-test"); restoreView("fresh-test");
          const first = rect(".el");
          if (view.z < .85 || view.z > 1 || first.left < 10 || first.right > innerWidth || first.top < rect("#toolbar").bottom || first.bottom > rect("#corner").top) return "first note";
          fit();
          const dots = parseFloat(stage.style.backgroundSize);
          if (dots < 18 || dots > 32 || view.z >= .2 || view.y + 3580 * view.z > rect("#corner").top - 15 || view.y + 140 * view.z < rect("#toolbar").bottom + 15) return "fit";
          sel.add("e1"); renderOverlay(); updateToolbar();
          if (![...document.querySelectorAll("#styles button")].every(visible) || rect("#styles").bottom > rect("#corner").top) return "selection";
          status("live");
          return parseFloat(getComputedStyle($("#status"), "::before").marginInlineEnd) >= 6 || "status gap";
        })()`);
        assert(result === true, String(result));
      } finally { await closeBoard(p); await p.setViewportHeight(opts.height); }
    });

    await check(`${label}: whiteboard status contrast for live and failure`, async () => {
      await openBoard(c, "e1");
      const ratios = await p.boardEval(`(() => {
        const s = document.querySelector("#status"), live = (${contrast})(s);
        s.classList.add("bad");
        try { return [live, (${contrast})(s)]; } finally { s.classList.remove("bad"); }
      })()`);
      await closeBoard(p);
      assert(ratios.every(r => r >= 4.5), q(ratios));
    });

    await check(`${label}: whiteboard keyboard selection, resize target and per-board viewport`, async () => {
      await openBoard(c, "e1");
      await p.boardEval('document.querySelector("#stage").focus()');
      await p.pressKey("Tab", "Tab", 9);
      assert(await p.boardEval('document.activeElement.dataset.id === "e1" && sel.has("e1")'), "Tab missed sticky");
      if (isPhone) assert(await p.boardEval(`[0.5, 2].every(z => {
        zoomAt(innerWidth / 2, innerHeight / 2, z / view.z);
        return document.querySelector(".handle").getBoundingClientRect().width >= 39.5;
      })`), "small touch resize target");
      await p.pressKey("Enter", "Enter", 13);
      assert(await p.boardEval('editing?.id === "e1"'), "Enter did not edit selected sticky");
      await p.boardEval('cancelEdit(); fit(); saveView()');
      await waitFor(() => p.boardEval('localStorage.getItem("wb-view:alpha") === JSON.stringify(view)'));
      assert(await p.boardEval(`(() => {
        const before = JSON.stringify(view);
        localStorage.setItem("wb-view:other", JSON.stringify({x: 12, y: 23, z: 0.33}));
        restoreView("other");
        const separate = view.z === 0.33;
        restoreView("alpha");
        return separate && JSON.stringify(view) === before;
      })()`), "viewport shared across boards");
      await closeBoard(p);
    });

    await check(`${label}: whiteboard toolbar Space belongs to the button`, async () => {
      await openBoard(c, "e1");
      assert(await p.boardEval(`(() => {
        const b = document.querySelector("#fit"); b.focus();
        return b.dispatchEvent(new KeyboardEvent("keydown", {key:" ", bubbles:true, cancelable:true})) &&
          !document.querySelector("#stage").classList.contains("panning");
      })()`), "Space intercepted for panning");
      await closeBoard(p);
    });

    await check(`${label}: whiteboard Arabic text direction survives editing`, async () => {
      const id = "rtl-" + label;
      await boardOps(stack, [{ op: "add", element: { ...sticky(id, "النص ABC"), type: "text" } }]);
      await openBoard(c, id);
      const rtl = `(() => {
        const style = getComputedStyle(divOf(${q(id)}).querySelector(".txt"));
        return style.direction === "rtl" && style.textAlign === "start";
      })()`;
      assert(await p.boardEval(rtl), "rendered text is not RTL");
      await p.boardEval(`startEdit(${q(id)})`);
      assert(await p.boardEval('getComputedStyle(editing.ta || editing.node).direction === "rtl"'), "editor direction changed");
      await p.boardEval("cancelEdit()");
      assert(await p.boardEval(rtl), "lost RTL on redraw");
      await closeBoard(p);
    });

    await check(`${label}: whiteboard keeps long text editable`, async () => {
      const id = `limit-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "short") }]);
      await openBoard(c, id);
      await editNote(c, id, "س".repeat(4001));
      assert(await p.boardEval(`editing?.value.length === 4001 && document.querySelector(".edit-limit.over").textContent.includes("4001/4000")`),
        "editor lost the text or failed to show its limit");
      assert((await noteTextOnServer(stack, id)) === "short", "saved a clipped note");
      await p.boardEval("cancelEdit()");
      await closeBoard(p);
    });

    await check(`${label}: whiteboard edit is saved and Undo brings the old text back`, async () => {
      const id = `u-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "before undo") }]);
      await openBoard(c, id);
      await editNote(c, id, "after edit");
      await waitFor(async () => (await noteTextOnServer(stack, id)) === "after edit", { msg: "the edit did not reach the server" });
      await p.boardEval(`document.querySelector("#undo").click()`);
      await waitFor(async () => (await noteTextOnServer(stack, id)) === "before undo", { msg: "Undo did not restore the old text on the server" });
      await closeBoard(p);
    });

    if (isPhone) {
      await check(`${label}: whiteboard phone text box, Cancel keeps the text and Done saves it`, async () => {
        const id = "ph1";
        await boardOps(stack, [{ op: "add", element: sticky(id, "phone original") }]);
        await openBoard(c, id);
        await editNote(c, id, "should be cancelled", { finish: false });
        await p.boardEval(`document.querySelector("#txtsheet .cancel").click()`);
        await waitFor(() => p.boardEval(`!document.querySelector("#txtsheet")`));
        assert((await p.boardEval(`document.querySelector('.el[data-id="${id}"] .txt').textContent`)) === "phone original", "Cancel changed the text on screen");
        await sleep(400);   // far from a double tap
        await editNote(c, id, "saved with Done");
        await waitFor(async () => (await noteTextOnServer(stack, id)) === "saved with Done", { msg: "Done did not save" });
        await closeBoard(p);
      });
      await check(`${label}: whiteboard Close saves a text that was not confirmed with Done`, async () => {
        const id = "ph2";
        await boardOps(stack, [{ op: "add", element: sticky(id, "close original") }]);
        await openBoard(c, id);
        await editNote(c, id, "saved by Close", { finish: false });
        await closeBoard(p);   // waits for the board to confirm the flush (up to 20 s, the app gives it 12 s)
        await waitFor(async () => (await noteTextOnServer(stack, id)) === "saved by Close", { msg: "Close lost the pending edit" });
      });
    }

    await check(`${label}: whiteboard Escape closes the board`, async () => {
      await openBoard(c, "e1");
      await p.boardEval(`window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
      await waitFor(() => p.evalJS(`!document.body.classList.contains("board-full")`), { timeout: 20000, msg: "Escape did not close the board" });
    });

    await check(`${label}: whiteboard conflict, Keep mine puts my text over theirs`, async () => {
      const id = `km-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "start text") }]);
      await openBoard(c, id);
      p.setMockBatch409({ element: sticky(id, "Teammate version") });
      await p.withAllowedNetwork(/status of 409/, async () => {
        await editNote(c, id, "My conflicting version");
        await waitFor(() => p.boardEval(`!!document.querySelector('#conflict[role="alertdialog"]')`), { msg: "conflict box did not appear" });
        const txt = await p.boardEval(`document.querySelector("#conflict").innerText`);
        assert(txt.includes("Teammate version") && txt.includes("My conflicting version"), `conflict text: ${txt}`);
        assert(await p.boardEval(`["Delete", "Enter"].every(key =>
          document.querySelector("#conflict .done").dispatchEvent(new KeyboardEvent("keydown", {key, bubbles:true, cancelable:true}))) && !editing`),
          "canvas shortcut ran behind the conflict");
        await boardOps(stack, [{ op: "update", id, set: { text: "Teammate version" } }]);   // what the box shows is really on the server
        await p.boardEval(`document.querySelector("#conflict .done").click()`);   // Keep mine
        await waitFor(async () => (await noteTextOnServer(stack, id)) === "My conflicting version", { msg: "Keep mine did not save my text" });
      });
      await closeBoard(p);
    });

    await check(`${label}: whiteboard conflict, Use theirs drops my text`, async () => {
      const id = `ut-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "theirs start") }]);
      await openBoard(c, id);
      p.setMockBatch409({ element: sticky(id, "Their text wins") });
      await p.withAllowedNetwork(/status of 409/, async () => {
        await editNote(c, id, "Mine loses");
        await waitFor(() => p.boardEval(`!!document.querySelector("#conflict")`), { msg: "conflict box did not appear" });
        await p.boardEval(`document.querySelector("#conflict .cancel").click()`);   // Use theirs
        await waitFor(() => p.boardEval(`!document.querySelector("#conflict")`));
      });
      await sleep(400);
      assert((await noteTextOnServer(stack, id)) === "theirs start", "Use theirs must not write my text");
      await closeBoard(p);
    });

    await check(`${label}: whiteboard conflict on a deleted note offers to add mine as a new note`, async () => {
      const id = `dl-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "to be deleted") }]);
      await openBoard(c, id);
      p.setMockBatch409({ element: null });
      await p.withAllowedNetwork(/status of 409/, async () => {
        await editNote(c, id, `Rescued text ${stamp}`);
        await waitFor(() => p.boardEval(`!!document.querySelector("#conflict")`), { msg: "conflict box did not appear" });
        assert(/deleted/i.test(await p.boardEval(`document.querySelector("#conflict .h").textContent`)), "the box should say it was deleted");
        await p.boardEval(`document.querySelector("#conflict .done").click()`);   // Add it as a new note
      });
      await waitFor(async () => (await boardElements(stack)).some((e) => e.text === `Rescued text ${stamp}`), { msg: "the rescued note was not added" });
      await closeBoard(p);
    });

    // Board saves that fail, a third person's edit after the conflict box, and leaving by Back
    const breakSaves = (on) => p.boardEval(`(() => {
      if (!window.__realFetch) { window.__realFetch = window.fetch; window.__sent = [];
        window.fetch = (u, o) => { if (String(u).includes("/api/batch")) { window.__sent.push(o && o.body); if (window.__fail === "bad") return Promise.resolve(new Response(JSON.stringify({ error: "no such element (test)" }), { status: 400, headers: { "Content-Type": "application/json" } })); if (window.__fail) return Promise.reject(new Error("offline (test)")); } return window.__realFetch(u, o); }; }
      window.__fail = ${JSON.stringify(on)};
    })()`);
    await check(`${label}: rejected multi-item undo and redo keep history and teammate changes`, async () => {
      const a = `ua-${label}`, b = `ub-${label}`;
      await boardOps(stack, [a, b].map(id => ({ op: "add", element: sticky(id, "start") })));
      await openBoard(c, a);
      await p.boardEval(`updateFields([[${q(a)}, {x: 210}], [${q(b)}, {w: 260}]]); settled()`);
      for (const action of ["undo", "redo"]) {
        const stackName = action + "Stack";
        const expected = await p.boardEval(`${stackName}.at(-1).${action === "undo" ? "inverse" : "ops"}[1].expect.w`);
        const width = expected + 50;
        await boardOps(stack, [{ op: "update", id: b, set: { w: width } }]);
        await p.withAllowedNetwork(/status of 409/, async () => {
          await p.boardEval(`${action}(); settled()`);
          await waitFor(() => p.boardEval('!!document.querySelector("#conflict")'));
        });
        assert(await p.boardEval(`${stackName}.length === 1`), "lost history");
        assert((await boardElements(stack)).find(e => e.id === b).w === width, "changed teammate width");
        await p.boardEval('document.querySelector("#conflict .cancel").click()');
        await boardOps(stack, [{ op: "update", id: b, set: { w: expected } }]);
        await p.boardEval(`${action}(); settled()`);
        assert(await p.boardEval(`${stackName}.length === 0`), "history retry failed");
      }
      await closeBoard(p);
    });

    await check(`${label}: whiteboard Close retries a save that failed earlier and then reports saved`, async () => {
      const id = `rt-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "retry original") }]);
      await openBoard(c, id);
      await breakSaves(true);
      await editNote(c, id, "saved after retry");
      await waitFor(() => p.boardEval(`/Not saved/.test(document.querySelector("#toast").textContent)`), { msg: "no Not saved toast" });
      assert((await noteTextOnServer(stack, id)) === "retry original", "the failed save must not reach the server");
      await breakSaves(false);
      await closeBoard(p);   // flush: retries the remembered change first
      await waitFor(async () => (await noteTextOnServer(stack, id)) === "saved after retry", { msg: "Close did not retry the failed save" });
    });
    await check(`${label}: whiteboard Close does not say saved while an earlier save is still failing`, async () => {
      const id = `nf-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "still failing") }]);
      await openBoard(c, id);
      await breakSaves(true);
      await editNote(c, id, "never saved");
      await waitFor(() => p.boardEval(`/Not saved/.test(document.querySelector("#toast").textContent)`), { msg: "no Not saved toast" });
      await sleep(300);
      await p.evalJS(`document.querySelector(".board-exit").click()`);
      await waitFor(() => p.evalJS(`/Close anyway/.test(document.querySelector(".board-exit")?.textContent || "")`), { timeout: 20000, msg: "Close said saved although the save failed earlier" });
      assert(await p.evalJS(`document.body.classList.contains("board-full")`), "the board must stay open");
      assert(await p.boardEval(`!window.dispatchEvent(new Event("beforeunload", { cancelable: true }))`), "no unload warning");
      await closeBoard(p);   // Close anyway
      await p.setHash("#/alpha/board");
      await waitFor(() => p.boardEval('document.querySelector("#conflict textarea")?.value === "never saved"'), { msg: "lost unsaved text after reopening" });
      await p.boardEval('document.querySelector("#conflict .done").click()');
      await waitFor(async () => (await noteTextOnServer(stack, id)) === "never saved", { msg: "recovered batch did not save" });
      await closeBoard(p);
    });
    await check(`${label}: whiteboard Keep mine sends theirs as expect, so a third edit raises another conflict`, async () => {
      const id = `k3-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "k3 start") }]);
      await openBoard(c, id);
      await breakSaves(false);
      p.setMockBatch409({ element: sticky(id, "Teammate version") });
      await p.withAllowedNetwork(/status of 409/, async () => {
        await editNote(c, id, "Mine again");
        await waitFor(() => p.boardEval(`!!document.querySelector("#conflict")`), { msg: "conflict box did not appear" });
        await boardOps(stack, [{ op: "update", id, set: { text: "Third person" } }]);   // after the box appeared
        await p.boardEval(`window.__sent.length = 0; document.querySelector("#conflict .done").click()`);   // Keep mine
        await waitFor(() => p.boardEval(`window.__sent.some((b) => /"expect"/.test(b || ""))`), { msg: "Keep mine did not send a save" });
        const sent = JSON.parse(await p.boardEval(`window.__sent.find((b) => /"expect"/.test(b || ""))`));
        assert(sent.ops[0].expect?.text === "Teammate version", `expect: ${JSON.stringify(sent.ops[0].expect)}`);
        await waitFor(() => p.boardEval(`!!document.querySelector("#conflict")`), { msg: "the third person's edit was not reported as a conflict" });
      });
      await sleep(300);
      assert((await noteTextOnServer(stack, id)) === "Third person", "the third person's edit was overwritten");
      await p.boardEval(`document.querySelector("#conflict .cancel").click()`);   // Use theirs
      await closeBoard(p);
    });
    await check(`${label}: whiteboard a later save of another field does not forget a failed one, and a marker stays`, async () => {
      const id = `ff-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "field original") }]);
      await openBoard(c, id);
      await breakSaves(true);
      await editNote(c, id, "text that failed");
      await waitFor(() => p.boardEval(`/Not saved/.test(document.querySelector("#toast").textContent)`), { msg: "no Not saved toast" });
      await breakSaves(false);
      await p.boardEval(`updateFields([[${q(id)}, { color: "blue" }]])`);   // another field of the same note saves fine
      await waitFor(async () => (await boardElements(stack)).find((e) => e.id === id)?.color === "blue", { msg: "the colour did not save" });
      assert((await p.boardEval(`unsaved.length`)) === 1, "the failed text save was forgotten");
      await p.boardEval(`toast("something else")`);
      assert(await p.boardEval(`/Not saved/.test(document.querySelector("#status").textContent)`), "no lasting Not saved marker");
      await closeBoard(p);   // the flush retries it
      await waitFor(async () => (await noteTextOnServer(stack, id)) === "text that failed", { msg: "the failed text was not retried" });
    });
    await check(`${label}: whiteboard refuses automatic retry, resyncs and keeps rejected text across reload`, async () => {
      const id = `bd-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "refused original") }]);
      await openBoard(c, id);
      await breakSaves("bad");
      await editNote(c, id, "refused text");
      await waitFor(() => p.boardEval(`/Couldn't save/.test(document.querySelector("#toast").textContent)`), { msg: "no Couldn't save toast" });
      assert((await p.boardEval(`unsaved.length`)) === 0, "a refused save must not be kept for retry");
      await breakSaves(false);
      await waitFor(() => p.boardEval(`document.querySelector('.el[data-id=${q(id)}] .txt').textContent === "refused original"`), { msg: "the board did not resync" });
      await p.evalJS('$(".board-exit").click()');
      await waitFor(() => p.evalJS('!!$(".board-exit")?.dataset.force'), { msg: "Close reported success on refusal" });
      const before = await p.boardEval("CID");
      const off = cdp.on("Page.javascriptDialogOpening", (params, sid) => {
        if (sid === p.sessionId && params.type === "beforeunload") cdp.send("Page.handleJavaScriptDialog", { accept: true }, sid);
      });
      try {
        await p.boardEval("setTimeout(() => location.reload(), 0)");
        await waitFor(() => p.boardEval(`CID !== ${q(before)} && document.querySelector("#conflict textarea")?.value === "refused text"`),
          { msg: "reload lost rejected text" });
      } finally { off(); }
      assert(!await p.boardEval('!!document.querySelector("#conflict .done")'), "refused write offered for retry");
      await p.boardEval('document.querySelector("#conflict .cancel").click()');
      assert((await noteTextOnServer(stack, id)) === "refused original", "refused change was replayed");
      await closeBoard(p);
    });
    await check(`${label}: whiteboard a reload keeps an unsaved change and sends it again`, async () => {
      const id = `rl-${label}`, other = `rlo-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "reload original") }, { op: "add", element: sticky(other, "other", 400, 140) }]);
      await openBoard(c, id);
      await breakSaves(true);
      await editNote(c, id, "survives a reload");
      await waitFor(() => p.boardEval(`unsaved.length === 1`), { msg: "the failed save was not kept" });
      await breakSaves(false);
      await boardOps(stack, [{ op: "update", id: other, set: { text: "teammate wrote" } }]);   // a teammate writes: the board reloads
      await waitFor(async () => (await noteTextOnServer(stack, id)) === "survives a reload", { timeout: 12000, msg: "the reload lost the unsaved change" });
      await closeBoard(p);
    });
    await check(`${label}: whiteboard a retry does not overwrite a newer edit of the same note`, async () => {
      const id = `nw-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "newer original") }]);
      await openBoard(c, id);
      await breakSaves(true);
      await editNote(c, id, "older edit");
      await waitFor(() => p.boardEval(`unsaved.length === 1`), { msg: "the failed save was not kept" });
      await p.boardEval(`updateFields([[${q(id)}, { text: "newer edit" }]])`);   // also fails
      await waitFor(() => p.boardEval(`unsaved.length >= 1`));
      await breakSaves(false);
      assert(await p.boardEval('!!document.querySelector("button#status:enabled")'), "Retry is not a keyboard button");
      await p.boardEval(`window.__sent.length = 0; document.querySelector("#status").click()`);   // tap to retry
      await waitFor(async () => (await noteTextOnServer(stack, id)) === "newer edit", { msg: "the newer edit did not arrive" });
      const sent = await p.boardEval(`window.__sent.join("")`);
      assert(!sent.includes("older edit"), "the retry sent the older edit");
      await closeBoard(p);
    });
    await check(`${label}: leaving the board by a route change saves a pending edit first`, async () => {
      const id = `lv-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "leave original") }]);
      await openBoard(c, id);
      await editNote(c, id, "saved on leaving", { finish: false });
      await p.setHash("#/alpha/home");   // like the browser Back button: no Close pressed
      await waitFor(() => p.evalJS(`!document.body.classList.contains("board-full")`), { timeout: 20000, msg: "did not leave the board" });
      await waitFor(async () => (await noteTextOnServer(stack, id)) === "saved on leaving", { msg: "leaving lost the pending edit" });
    });
    await check(`${label}: leaving the board with an unsaved change stays on it, a second try leaves`, async () => {
      const id = `ls-${label}`;
      await boardOps(stack, [{ op: "add", element: sticky(id, "stay original") }]);
      await openBoard(c, id);
      await breakSaves(true);
      await editNote(c, id, "unsaved on leaving", { finish: false });
      await p.setHash("#/alpha/home");
      await waitToast(p, /hasn't saved/, "no toast after leaving with an unsaved change");
      await sleep(300);
      const st = await p.evalJS(`({ full: document.body.classList.contains("board-full"), hash: location.hash, btn: document.querySelector(".board-exit")?.textContent })`);
      assert(st.full && st.hash === "#/alpha/board" && /Close anyway/.test(st.btn), `state: ${JSON.stringify(st)}`);
      await p.setHash("#/alpha/home");
      await waitFor(() => p.evalJS(`!document.body.classList.contains("board-full")`), { timeout: 20000, msg: "the second attempt did not leave" });
    });

    // ===== 9. Spaces: the Spaces page and the New project picker =====
    await check(`${label}: Spaces page lists both spaces and says where they live`, async () => {
      await go(p, "#/spaces", `document.querySelectorAll(".space-row").length >= 2`);
      await checkChoice(p, ".radio input");
      const rows = await p.evalJS(`[...document.querySelectorAll(".space-row")].map(r => r.innerText)`);
      assert(rows.length === 2, `rows: ${rows.length}`);
      assert(rows[0].includes("Team") && rows[0].includes("alpha") && rows[0].includes("beta"), rows[0]);
      assert(rows[1].includes("Just me") && /only on this computer/i.test(rows[1]) && rows[1].includes("secret"), rows[1]);
    });

    await check(`${label}: pasted link selects join and refresh keeps it`, async () => {
      assert(await p.evalJS(`(() => {
        const f = document.querySelector(".create-space");
        if (f.elements.url.required || f.elements.url.getClientRects().length) return false;
        const dt = new DataTransfer(); dt.setData("text/plain", "github.com/team/repo");
        f.elements.name.dispatchEvent(new ClipboardEvent("paste", {clipboardData: dt, bubbles:true, cancelable:true}));
        return f.elements.kind.value === "clone" && f.elements.url.required;
      })()`), "paste did not select join");
      await p.evalJS("refresh(true)");
      assert(await p.evalJS('document.querySelector(".create-space").elements.url.value === "github.com/team/repo" && document.querySelector("[value=clone]").checked'), "lost join mode");
    });

    let scratchId = "";
    await check(`${label}: add a space that stays on this computer`, async () => {
      await clearToast(p);
      await p.evalJS(`(() => {
        const f = document.querySelector("form.form-card");
        f.querySelector('input[name=kind][value=local]').click();
        f.querySelector('input[name=name]').value = "Scratch Space";
        f.requestSubmit();
      })()`);
      await waitToast(p, /Added Scratch Space/);
      await waitFor(() => p.evalJS(`document.querySelectorAll(".space-row").length === 3`), { msg: "the new space is not listed" });
      const sp = (await getJson(appBase, "/api/spaces")).json.find((s) => s.name === "Scratch Space");
      assert(sp && sp.local_only === true, `space: ${q(sp)}`);
      scratchId = sp.id;
    });

    await check(`${label}: New project asks which space and files it there`, async () => {
      await go(p, "#/new-project", `document.querySelector("select[name=space]")?.options.length === 3 && !document.querySelector(".form-actions .btn.primary").disabled`);
      assert(await p.evalJS(`(() => {
        const f = $(".project-form"), name = f.elements.name, id = f.elements.slug;
        if (!$(".proj.add.on[aria-current=page]") || $(".proj.on:not(.add), .proj:not(.add)[aria-current]") ||
            $("#side").offsetWidth || !id.closest("details:not([open])")) return false;
        const count = n => {
          name.value = "A".repeat(n); name.dispatchEvent(new Event("input"));
          return name.closest("label").querySelector(".text-limit");
        };
        return count(48).hidden && !count(55).hidden && count(61).classList.contains("over") && !name.validity.valid &&
          count(10).hidden && name.validity.valid;
      })()`), "project context, optional ID or counter threshold");
      assert(await p.evalJS(`!document.querySelector("label.space-pick").hidden`), "the space picker should show with 3 spaces");
      await p.evalJS(`(() => {
        const f = document.querySelector("form.form-card");
        f.name.value = "Gamma Plan"; f.description.value = "made by the UI test";
        f.space.value = ${q(scratchId)};
        f.space.dispatchEvent(new Event("change"));
      })()`);
      assert(await p.evalJS(`$(".project-form [role=status]").textContent === "Create in Scratch Space · Local only"`), "local destination missing");
      await p.evalJS("refresh(true)");
      await p.evalJS(`(() => {
        const f = document.querySelector("form.form-card");
        f.requestSubmit();
      })()`);
      await waitFor(() => p.evalJS(`location.hash === "#/gamma-plan/home"`), { msg: "did not open the new project" });
      const pr = (await getJson(appBase, "/api/projects")).json.find((x) => x.slug === "gamma-plan");
      assert(pr && pr.space === scratchId && pr.local_only === true, `project: ${q(pr)}`);
      await go(p, "#/gamma-plan/c/general", '!!$(".intro")');
      assert(await p.evalJS('$(".intro").innerText.includes("Start the conversation") && !$(".intro").innerText.includes("#general")'), "empty channel prompt");
      await go(p, "#/", `document.querySelectorAll(".space-sec").length === 3`);
      assert(await p.evalJS(`[...document.querySelectorAll(".space-sec")].find(s => s.getAttribute("aria-label") === "Scratch Space")?.innerText.includes("Gamma Plan")`), "Gamma Plan is not under Scratch Space");
    });

    // ===== 10. Whole pass: no CSP violations, no JS errors =====
    await check(`${label}: search marks no page in the bottom bar, and a tapped menu puts no ring on a link`, async () => {
      await go(p, "#/alpha/search/plan", `!!document.querySelector(".results, .page .muted")`);
      assert(!(await p.evalJS(`!!document.querySelector("#bottom [aria-current]")`)), "a bottom button is marked while searching");
      if (isPhone) {
        await tapSel(p, "#menu");
        await waitFor(() => p.evalJS(`document.activeElement?.id === "side"`), { msg: "a tap should focus the menu itself" });
        await p.evalJS(`setNav(false); setNav(true, true)`);
        await waitFor(() => p.evalJS(`!!document.activeElement?.closest("#side a, #side button")`), { msg: "a key should go to a link" });
        await p.evalJS(`setNav(false)`);
      }
    });
    await check(`${label}: table rows stay apart in previews, dates on cards are short`, async () => {
      const got = await p.evalJS(`[plainPreview("| Bed | What |\\n| --- | --- |\\n| 1 | Beans |\\n| 2 | Herbs |"), stamp(addDays(localISO(), -1) + " 10:00"), /\\d/.test(stamp(localISO() + " 10:00"))]`);
      assert(/Beans; 2/.test(got[0]) && got[1] === "Yesterday" && got[2], JSON.stringify(got));
    });
    await check(`${label}: Projects has join and spaces at the top; New project has its own arrow`, async () => {
      await go(p, "#/", `!!document.querySelector(".space-more")`);
      const r = await p.evalJS(`[document.querySelector(".space-more").getBoundingClientRect().top < document.querySelector(".home-grid, .space-group, .hc")?.getBoundingClientRect().top, document.querySelector(".space-more").offsetHeight >= 44]`);
      assert(r[0] && r[1], JSON.stringify(r));
      await go(p, "#/new-project", `!!document.querySelector(".project-form summary .ic")`);
    });
    await check(`${label}: no CSP violations`, async () => {
      assert(p.cspViolations.length === 0, p.cspViolations.join(" | "));
    });
    await check(`${label}: no JS or console errors`, async () => {
      assert(p.errors.length === 0, p.errors.join(" | "));
    });
  } finally {
    await p.close();
  }
}

// ---------- main ----------
// A new, empty data folder: the page says there are no projects, and the first one can be made right there.
async function runEmptyPass(cdp, stack) {
  console.log("\n=== empty data folder ===");
  const p = await createPass(cdp, { appBase: stack.appBase, boardBase: stack.boardBase, width: 1440, height: 900, mobile: false, touch: false, dpr: 1 });
  try {
    await p.navigate("#/");
    await p.clearStorage();
    await p.navigate("#/");
    p.clearErrors();
    await check("empty: the page says there are no projects yet and offers to create one", async () => {
      await waitFor(() => p.evalJS(`document.querySelector("#main h1")?.textContent.includes("No projects yet") && !!document.querySelector("form.first-project")`), { msg: "empty state missing" });
      await waitFor(() => p.evalJS(`$(".first-project [role=status]")?.textContent === "Create in Team · Local only"`));
    });
    await check("empty: join asks for a name and keeps errors and progress in the form", async () => {
      await p.evalJS('document.querySelector(".join-link a").click()');
      await waitFor(() => p.evalJS('!!document.querySelector(".create-space")'));
      assert(await p.evalJS(`(() => {
        const f = document.querySelector(".create-space"), real = window.fetch;
        if (!f.elements.who.required || !f.elements.url.required || f.elements.kind.value !== "clone") return false;
        window.fetch = (u, o) => {
          if (!String(u).startsWith("/api/spaces") || !o?.body) return real(u, o);
          window.fetch = real;
          window.joinBody = JSON.parse(o.body);
          return Promise.resolve(new Response(JSON.stringify({error:"Check access"}), {status:400, headers:{"Content-Type":"application/json"}}));
        };
        f.elements.url.value = "github.com/team/notes"; f.elements.who.value = "أمل"; f.elements.name.value = "Team";
        f.requestSubmit();
        return f.querySelector("button").disabled && f.querySelector("[role=status]").textContent.includes("cloning");
      })()`), "missing name, link or progress");
      await waitFor(() => p.evalJS('document.querySelector(".create-space [role=alert]").textContent === "Check access"'));
      assert(await p.evalJS('window.joinBody.kind === "clone" && window.joinBody.by === "أمل"'), "wrong join request");
      await go(p, "#/", '!!document.querySelector("form.first-project") && !!document.querySelector("select[name=space]").value');
    });
    await check("empty: other addresses lead back to the start page", async () => {
      await p.setHash("#/nothing/todo");
      await waitFor(() => p.evalJS(`location.hash === "#/" && !!document.querySelector("form.first-project")`), { msg: "did not return to the start page" });
    });
    await check("empty: the first project is made from that page, with the name typed there", async () => {
      await p.evalJS(`(() => { const f = document.querySelector("form.first-project");
        if (!f.slug.closest("details:not([open])")) throw new Error("first project ID must be optional");
        f.who.value = "Amira"; f.name.value = "Community Garden"; f.slug.value = "garden"; f.requestSubmit(); })()`);
      await waitFor(() => p.evalJS(`location.hash.startsWith("#/garden")`), { msg: "first project was not opened" });
      await waitFor(() => p.evalJS(`document.querySelector("#main .head h1")?.textContent.includes("Community Garden")`), { msg: "project page missing" });
      const st = await p.evalJS(`({ me: localStorage.getItem("multaqa-me"), proj: localStorage.getItem("multaqa-project"), field: document.querySelector("#me").value })`);
      assert(st.me === "Amira" && st.proj === "garden" && st.field === "Amira", q(st));
      assert(await p.evalJS(`(() => {
        const name = $(".proj.on .proj-name");
        return name.innerText === "Community Garden" && name.offsetHeight > 20 && name.scrollHeight <= name.offsetHeight + 1;
      })()`), "rail clipped Community Garden");
      const r = await getJson(stack.appBase, "/api/projects");
      assert(r.json.length === 1 && r.json[0].slug === "garden", q(r));
    });
    await check("empty: no JS or console errors", async () => {
      assert(p.errors.length === 0, p.errors.join(" | "));
    });
  } finally {
    await p.close();
  }
}

async function main() {
  if (!fs.existsSync(CHROME)) {
    console.log(`SKIP: Chrome not found at ${CHROME} (set CHROME to run the UI suite)`);
    process.exit(0);
  }
  let tmpBase = null, chrome = null;
  const stacks = [];
  let cleaning = null;
  const cleanup = async () => {
    cleaning ||= (async () => {
      for (const s of stacks) { try { await s.stop(); } catch {} }
      try { await chrome?.stop(); } catch {}
      if (tmpBase) { try { fs.rmSync(tmpBase, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); } catch {} }
    })();
    return cleaning;
  };
  process.on("SIGINT", () => cleanup().finally(() => process.exit(130)));
  process.on("SIGTERM", () => cleanup().finally(() => process.exit(143)));
  const overall = setTimeout(() => {
    console.log("FAIL suite timeout (more than 4 minutes)");
    cleanup().finally(() => process.exit(1));
  }, 240000);

  const t0 = Date.now();
  try {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "multaqa-ui-"));
    chrome = await startChrome(tmpBase);
    const passes = [
      ["desktop", { width: 1440, height: 900, mobile: false, touch: false, dpr: 1 }],
      ["iphone", { width: 390, height: 844, mobile: true, touch: true, dpr: 3 }],
    ];
    for (const [name, opts] of passes) {
      if (process.env.ONLY && process.env.ONLY !== name) continue;
      let stack = null;
      try {
        stack = await startStack(tmpBase, name);
        stacks.push(stack);
        await runPass(name, chrome.cdp, opts, stack);
      } catch (err) {
        record(false, `${name}: pass could not complete`, err?.stack || String(err));
      } finally {
        if (stack) await stack.stop();
      }
    }
    if (!process.env.ONLY || process.env.ONLY === "empty") {
      let stack = null;
      try {
        stack = await startStack(tmpBase, "empty", true);
        stacks.push(stack);
        await runEmptyPass(chrome.cdp, stack);
      } catch (err) {
        record(false, "empty: pass could not complete", err?.stack || String(err));
      } finally {
        if (stack) await stack.stop();
      }
    }
  } catch (err) {
    record(false, "suite setup", err?.stack || String(err));
  } finally {
    clearTimeout(overall);
    await cleanup();
  }
  console.log(`\n${passes} passed, ${xfails} known failures, ${failures} failed (${Math.round((Date.now() - t0) / 1000)} s)`);
  process.exit(failures > 0 ? 1 : 0);
}

main().catch(async (err) => {
  console.error(err);
  process.exit(1);
});
