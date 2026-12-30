#!/usr/bin/env node
// Sheets: the formulas (no browser), then the real page in headless Chrome with real keys, mouse and touch.
// Node built-ins only. Runs against a made-up demo folder in a temp directory, on free 127.0.0.1 ports, with no Git remote and no AI.
// Usage: node tests/test_sheets.mjs      (CHROME=/path/to/chrome to override; SHOTS=folder saves screenshots)
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = process.env.SHOTS;
let failures = 0, passes = 0;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function check(name, fn) {
  try { await fn(); passes++; console.log("PASS " + name); }
  catch (e) { failures++; console.log(`FAIL ${name} - ${e.message}`); }
}
function eq(got, want, what = "") {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  if (a !== b) throw new Error(`${what} got ${a}, want ${b}`);
}

// ---------- formulas ----------
const box = vm.createContext({ window: { addEventListener() {} }, document: { addEventListener() {} }, navigator: { platform: "Mac" }, localISO: () => "2026-12-30", setTimeout, clearTimeout });
vm.runInContext(fs.readFileSync(path.join(ROOT, "web/sheet.js"), "utf8") + `
;globalThis.T = { shiftRefs, parseTable, csvSafe, showValue, toNumber,
  show(cells, at, nf) { const m = new Map(Object.entries(cells).map(([k, v]) => { const p = parseCell(k); return [cellKey(p.r, p.c), v]; })), p = parseCell(at); return showValue(calculate(m)(p.r, p.c), m.get(cellKey(p.r, p.c)) || "", nf); },
  time(m) { const t = Date.now(), get = calculate(m); return { ms: Date.now() - t, get }; }, cellKey };`, box);
const T = box.T, f = (formula, cells = {}, nf) => T.show({ ...cells, Z99: "=" + formula }, "Z99", nf);
const table = { A1: "Sam", B1: "10", A2: "Amira", B2: "20", A3: "sam", B3: "5.5", A4: "12 kg", C1: "2026-12-30", C2: "١٢", D1: "" };
for (const [formula, want] of [
  ["1+2*3", "7"], ["(1+2)*3", "9"], ["-2^2", "4"], ["2^3^2", "64"], ["10%*50", "5"], ["7/2", "3.5"], ["0.1+0.2", "0.3"], ["1/0", "#DIV/0!"],
  ["SUM(B1:B4)", "35.5"], ["sum(b1:b4, 4.5)", "40"], ["AVERAGE(B1:B3)", "11.8333333333333"], ["MIN(B1:B3)", "5.5"], ["MAX(B1:B3)", "20"], ["MEDIAN(B1:B3)", "10"],
  ["COUNT(A1:B4)", "3"], ["COUNTA(A1:B4)", "7"], ["AVERAGE(E1:E9)", "#DIV/0!"], ["SUM(E1:E9)", "0"], ["MAX(E1:E9)", "0"],
  ['SUMIF(A1:A4,"sam",B1:B4)', "15.5"], ['SUMIF(B1:B4,">6")', "30"], ['COUNTIF(B1:B4,"<=10")', "2"], ['COUNTIF(A1:A4,"<>Sam")', "2"], ['AVERAGEIF(A1:A4,"Sam",B1:B4)', "7.75"],
  ['IF(B1>5,"big","small")', "big"], ["IF(FALSE,1)", "FALSE"], ['IFERROR(1/0,"none")', "none"], ["AND(1,0)", "FALSE"], ["OR(1,0)", "TRUE"], ["NOT(1)", "FALSE"],
  ["ROUND(2.345,2)", "2.35"], ["ROUND(-2.5)", "-3"], ["ROUND(1234,-2)", "1200"], ["ABS(-3)", "3"], ["SQRT(9)", "3"], ["SQRT(-1)", "#VALUE!"], ["MOD(-1,3)", "2"], ["POWER(2,10)", "1024"],
  ['VLOOKUP("amira",A1:B4,2)', "20"], ['VLOOKUP("nobody",A1:B4,2)', "#N/A"], ["VLOOKUP(\"Sam\",A1:B4,5)", "#REF!"],
  ["TODAY()", "2026-12-30"], ["C1+2", "2027-01-01"], ["C1-DATE", "#NAME?"], ['C1-"2026-12-25"', "5"], ["TODAY()-C1", "0"],
  ['A1&" "&B1', "Sam 10"], ['LEN("سلام")', "4"], ['UPPER("a")', "A"], ['TRIM("  a   b ")', "a b"], ["CONCAT(A1:A2)", "SamAmira"], ['"say ""hi"""', 'say "hi"'],
  ["C2+1", "13"], ["١+٢", "3"], ["SUM(1،2)", "3"], ["SUM(1;2)", "3"], ["A4+1", "#VALUE!"], ["$A$1", "Sam"], ["B1=10", "TRUE"], ['A1="SAM"', "TRUE"], ["D1", ""], ["D1+1", "1"],
  ['COUNTIF(A1:A4,"a*")', "1"], ['COUNTIF(A1:A4,"?am")', "2"], ['COUNTIF(A1:A4,"*M*")', "3"], ['SUMIF(A1:A4,"<>s*",B1:B4)', "20"], ['COUNTIF(A1:A9,"")', "5"], ['COUNTIF(A1:A9,"<>")', "4"], ['COUNTIF(A1:A5,"<>Sam")', "3"],
  ["MAX(C1:C1)", "2026-12-30"], ["COUNT(C1:C2)", "2"], ["AND(B1:B3)", "TRUE"], ["OR(E1:E3)", "#VALUE!"], ["SUM(B:B)", "35.5"], ["SUM($a:B)", "35.5"], ["1234567890123+0", "1234567890123"], ['1234567890123&""', "1234567890123"],
  ["NOPE(1)", "#NAME?"], ["1+", "#ERROR!"], ["SUM(", "#ERROR!"], ["constructor(1)", "#NAME?"], ["toString()", "#NAME?"], ["alert(1)", "#NAME?"], ["A1.b", "#NAME?"], ["Z99", "#CYCLE!"], ["ZZ99", "#REF!"],
]) await check("formula " + formula, () => eq(f(formula, table), want));
await check("number formats", () => eq([f("1234.5", {}, "usd"), f("0.125", {}, "pct"), f("1234.56", {}, "int"), f("2", {}, "num"), T.show({ A1: "007" }, "A1"), T.show({ A1: "'=1+1" }, "A1")],
  ["$1,234.50", "12.5%", "1,235", "2.00", "007", "=1+1"]));
await check("circles are errors, also through other cells", () => { const c = { A1: "=B1", B1: "=C1+1", C1: "=A1", D1: "=5" }; eq(["A1", "B1", "C1", "D1"].map(k => T.show(c, k)), ["#CYCLE!", "#CYCLE!", "#CYCLE!", "5"]); });
await check("SUMIF works out formulas beside a short third range", () => eq(T.show({ A1: "=SUMIF(B1:B3,\"x\",C1)", B1: "x", B2: "x", B3: "x", C1: "=1", C2: "=2", C3: "=3" }, "A1"), "6"));
await check("a running total down the whole sheet works", () => { const m = new Map(); for (let r = 1; r <= 2000; r++) { m.set(T.cellKey(r, 1), "1"); m.set(T.cellKey(r, 2), `=SUM(A$1:A${r})`); } eq(T.time(m).get(2000, 2), 2000); });
await check("a chain of 2,000 formulas works, first cell last", () => {
  const m = new Map(); for (let r = 2; r <= 2000; r++) m.set(T.cellKey(r, 1), `=A${r - 1}+1`);
  m.set(T.cellKey(1, 1), "1"); eq(T.time(m).get(2000, 1), 2000);
});
await check("a hostile sheet can't freeze the page", () => {
  const m = new Map(); for (let r = 1; r <= 2000; r++) { for (let c = 1; c <= 19; c++) m.set(T.cellKey(r, c), "1"); m.set(T.cellKey(r, 20), "=SUM(A1:S2000)"); }
  const a = T.time(m); if (a.ms > 3000) throw new Error(a.ms + " ms"); eq(a.get(2000, 20)?.code, "#LIMIT!");
  const g = new Map([[T.cellKey(1, 1), "xxxxxxxxxx"]]); for (let r = 2; r < 60; r++) g.set(T.cellKey(r, 1), `=A${r - 1}&A${r - 1}`);
  eq(T.time(g).get(59, 1)?.code, "#LIMIT!");
  const w = new Map([[T.cellKey(1, 1), "x ".repeat(2500)]]);
  for (let r = 2; r <= 1000; r++) w.set(T.cellKey(r, 1), "=" + "TRIM(".repeat(50) + "A1" + ")".repeat(50)), w.set(T.cellKey(r, 2), '=COUNTIF(A:A,"*x*y*z")');
  const long = T.time(w).ms; if (long > 3000) throw new Error("long texts: " + long + " ms");
  eq([f("(".repeat(4000)), f("-".repeat(4000) + "1"), f("1" + "+1".repeat(2400))], ["#ERROR!", "#ERROR!", "2401"]);
});
await check("copied formulas move, $ stays, texts don't", () => eq([T.shiftRefs('=A1+$A$1+B$2&"A1"', 1, 1), T.shiftRefs("=SUM(A1:B2)", 0, 1), T.shiftRefs("=A1", -1, 0), T.shiftRefs("A1", 1, 1), T.shiftRefs("=LOG10(A1)", 1, 0), T.shiftRefs("=SUM(B:$C)", 3, 1)],
  ['=B2+$A$1+C$2&"A1"', "=SUM(B1:C2)", "=#REF!", "A1", "=LOG10(A2)", "=SUM(C:$C)"]));
await check("CSV in and out", () => {
  eq(T.parseTable('a,"b,1"\r\n"x ""y""","two\nlines"\r\n'), [["a", "b,1"], ['x "y"', "two\nlines"]]);
  eq(T.parseTable("\ufeffa;b\n1;2"), [["a", "b"], ["1", "2"]]);
  eq([T.csvSafe("=1+1"), T.csvSafe("@x"), T.csvSafe("-5"), T.csvSafe("+hi"), T.csvSafe("ok")], ["'=1+1", "'@x", "-5", "'+hi", "ok"]);
});

// ---------- the page ----------
const port = () => new Promise(done => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => done(p)); }); });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "multaqa-sheets-")), started = [];
const env = { PATH: process.env.PATH, HOME: tmp, LANG: "en_US.UTF-8", MULTAQA_DATA: path.join(tmp, "data"), MULTAQA_SPACES: "/dev/null", MULTAQA_SPACES_HOME: path.join(tmp, "spaces"),
  GIT_CONFIG_GLOBAL: path.join(tmp, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", PYTHONDONTWRITEBYTECODE: "1" };
fs.writeFileSync(env.GIT_CONFIG_GLOBAL, "[user]\n name = Test\n email = test@example.invalid\n");
async function main() {
  execFileSync("python3", ["tools/make-demo.py", env.MULTAQA_DATA], { cwd: ROOT, env, stdio: "ignore" });
  const [app, board, debug] = [await port(), await port(), await port()], A = `http://127.0.0.1:${app}`;
  started.push(spawn("python3", ["server.py", "--port", app, "--board-port", board, "--auto-sync", "0", "--no-ai"], { cwd: ROOT, env, stdio: "ignore", detached: true }));
  started.push(spawn(CHROME, ["--headless=new", "--remote-debugging-port=" + debug, "--user-data-dir=" + path.join(tmp, "chrome"), "--no-first-run", "--disable-extensions",
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "about:blank"], { stdio: "ignore", detached: true }));
  const until = async (fn, what, ms = 9000) => { const end = Date.now() + ms; let last; while (Date.now() < end) { try { const v = await fn(); if (v) return v; last = v; } catch (e) { last = e.message; } await sleep(50); } throw new Error(`${what}: never happened (${last})`); };
  await until(async () => (await fetch(A + "/api/projects")).ok, "the app starts", 20000);
  const ws = new WebSocket((await until(async () => (await fetch(`http://127.0.0.1:${debug}/json/version`)).json(), "Chrome starts", 20000)).webSocketDebuggerUrl);
  await new Promise(r => { ws.onopen = r; });
  let n = 0; const waiting = new Map(), errors = [];
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id) { const [a, b] = waiting.get(d.id); waiting.delete(d.id); d.error ? b(new Error(d.error.message)) : a(d.result); }
    else if (d.method === "Runtime.exceptionThrown") errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
    else if (d.method === "Log.entryAdded" && /Content Security/.test(d.params.entry.text)) errors.push(d.params.entry.text);
  };
  const send = (method, params = {}, sessionId) => new Promise((a, b) => { const id = ++n; waiting.set(id, [a, b]); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const api = async (p, body) => { const r = await fetch(A + p + (p.includes("?") ? "&" : "?") + "p=garden", body && { method: "POST", headers: { "Content-Type": "application/json", "X-Multaqa-Client": "test" }, body: JSON.stringify({ by: "Sam", ...body }) }); return r.json(); };
  const saved = async (name = "garden-budget") => (await api("/api/sheet?name=" + name)).cells;

  async function open(phone, dark, hash) {
    const { browserContextId } = await send("Target.createBrowserContext"), { targetId } = await send("Target.createTarget", { url: "about:blank", browserContextId });
    const { sessionId: s } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Emulation.setDeviceMetricsOverride", { width: phone ? 390 : 1280, height: phone ? 844 : 800, deviceScaleFactor: phone ? 2 : 1, mobile: !!phone }, s);
    if (phone) await send("Emulation.setTouchEmulationEnabled", { enabled: true }, s);
    for (const d of ["Page", "Runtime", "Log"]) await send(d + ".enable", {}, s);
    await send("Emulation.setFocusEmulationEnabled", { enabled: true }, s);
    await send("Page.addScriptToEvaluateOnNewDocument", { source: `try{localStorage.setItem("multaqa-me","Amira");localStorage.setItem("multaqa-theme","${dark ? "dark" : "light"}")}catch{}` }, s);
    const js = async x => { const r = await send("Runtime.evaluate", { expression: x, awaitPromise: true, returnByValue: true, userGesture: true }, s); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
    await send("Page.navigate", { url: A + "/" + hash }, s);
    const p = { js, s,
      async key(key, mods = "", text) {
        const m = (mods.includes("a") ? 1 : 0) | (mods.includes("c") ? 2 : 0) | (mods.includes("m") ? 4 : 0) | (mods.includes("s") ? 8 : 0);
        const vk = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, F2: 113, Home: 36, End: 35, PageDown: 34 }[key] || (/^[a-z0-9]$/i.test(key) ? key.toUpperCase().charCodeAt(0) : 0);
        const t = text ?? (key.length === 1 && !(m & 6) ? key : key === "Enter" ? "\r" : undefined);
        await send("Input.dispatchKeyEvent", { type: t ? "keyDown" : "rawKeyDown", key, code: /^[a-z]$/i.test(key) ? "Key" + key.toUpperCase() : key.length > 1 ? key : "", windowsVirtualKeyCode: vk, modifiers: m, text: t }, s);
        await send("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode: vk, modifiers: m }, s);
      },
      async type(text) { for (const ch of text) await p.key(ch); },
      at: sel => js(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`),
      async mouse(type, [x, y], o = {}) { await send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1, ...o }, s); },
      async click(sel, o) { const c = await p.at(sel); await p.mouse("mousePressed", c, o); await p.mouse("mouseReleased", c, o); },
      async drag(a, b) { const x = await p.at(a), y = await p.at(b); await p.mouse("mousePressed", x); await p.mouse("mouseMoved", [(x[0] + y[0]) / 2, (x[1] + y[1]) / 2]); await p.mouse("mouseMoved", y); await p.mouse("mouseReleased", y); },
      async tap(sel) { const [x, y] = await p.at(sel); await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] }, s); await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, s); await sleep(60); },
      cell: c => js(`document.querySelector("#cell-${c}")?.textContent`),
      here: () => js(`document.querySelector(".sh-name").value`),
      goto: async c => { await js(`(() => { const n = document.querySelector(".sh-name"); n.focus(); n.value = ${JSON.stringify(c)}; })()`); await p.key("Enter"); await until(async () => await p.here() === c, "go to " + c); },
      put: async (c, text) => { await p.goto(c); await p.type(text); await p.key("Enter"); },
      done: () => until(() => js(`document.querySelector(".ed-status").textContent === "Saved"`), "saved"),
      // Chrome doesn't run the clipboard for simulated keys: send the same events the browser would.
      clip: (type, text) => js(`(() => { const d = new DataTransfer(); ${text == null ? "" : `d.setData("text/plain", ${JSON.stringify(text)});`} const e = new ClipboardEvent("${type}", { clipboardData: d, bubbles: true, cancelable: true }); document.activeElement.dispatchEvent(e); return d.getData("text/plain"); })()`),
      async menu(label, item) { await js(`document.querySelector('.sh-tools [aria-label="${label}"]').click()`); await until(() => js(`(() => { const b = [...document.querySelectorAll(".sh-menu:popover-open button")].find(b => b.textContent.startsWith(${JSON.stringify(item)})); b?.click(); return !!b; })()`), "menu " + item); },
      async shot(name) { if (!SHOTS) return; await sleep(250); fs.mkdirSync(SHOTS, { recursive: true }); fs.writeFileSync(path.join(SHOTS, name + ".png"), Buffer.from((await send("Page.captureScreenshot", { format: "png" }, s)).data, "base64")); },
      close: () => send("Target.disposeBrowserContext", { browserContextId }),
    };
    if (hash.includes("/sheet/")) await until(() => js(`!!document.querySelector(".sh-c")`), "the sheet opens");
    return p;
  }

  const d = await open(false, false, "#/garden/sheet/garden-budget");
  await check("opens with worked-out values, formats and the title", async () => {
    eq([await d.cell("F2"), await d.cell("F8"), await d.cell("F10"), await d.cell("F12"), await d.js(`document.querySelector("#main h1").textContent`)], ["$15.00", "$238.60", "$61.40", "$202.00", "Garden budget"]);
    await d.shot("sheet-desktop");
  });
  await check("typing over a cell, Enter, Tab and arrows", async () => {
    await d.goto("H2"); await d.type("=D2*2"); await d.key("Enter"); eq(await d.here(), "H3");
    await d.type("one"); await d.key("Tab"); eq(await d.here(), "I3");
    await d.type("two"); await d.key("ArrowDown"); eq(await d.here(), "I4");
    eq([await d.cell("H2"), await d.cell("H3"), await d.cell("I3")], ["12", "one", "two"]);
    await d.done(); const c = await saved(); eq([c[2].H, c[3].H, c[3].I], ["=D2*2", "one", "two"]);
  });
  await check("changing a number updates the sums", async () => { await d.put("D2", "10"); eq([await d.cell("F2"), await d.cell("F8")], ["$25.00", "$248.60"]); });
  await check("Escape drops what was typed; F2 edits what is there", async () => {
    await d.goto("H3"); await d.type("zzz"); await d.key("Escape"); eq(await d.cell("H3"), "one");
    await d.key("F2"); await d.type("!"); await d.key("Enter"); eq(await d.cell("H3"), "one!");
  });
  await check("Arabic typed into a cell runs right to left", async () => {
    await d.put("H5", "سلام"); eq([await d.cell("H5"), await d.js(`getComputedStyle(document.querySelector("#cell-H5")).direction`)], ["سلام", "rtl"]);
  });
  await check("undo and redo", async () => {
    await d.put("J2", "5"); await d.key("z", "m"); eq(await d.cell("J2"), ""); await d.key("z", "ms"); eq(await d.cell("J2"), "5"); await d.key("z", "m"); await d.done(); eq((await saved())[2].J, undefined);
  });
  await check("clicking a cell while writing a formula puts its name in", async () => {
    await d.goto("H7"); await d.type("=SUM("); await d.drag("#cell-D2", "#cell-D4"); await d.type(")*2"); await d.key("Enter");
    eq(await d.js(`sheetView.st.raw(7, 8)`), "=SUM(D2:D4)*2"); eq(await d.cell("H7"), "60");
  });
  await check("dragging selects, and the bottom line adds up", async () => {
    await d.drag("#cell-D2", "#cell-D4"); eq(await d.here(), "D2:D4"); eq(await d.js(`document.querySelector(".sh-stats").textContent`), "Sum 30 · Average 10 · Count 3"); await d.shot("sheet-selection");
  });
  await check("copy and paste moves formulas along; text from elsewhere becomes cells", async () => {
    await d.goto("F2"); const text = await d.clip("copy"); eq(text, "$25.00"); await d.goto("F13"); await d.clip("paste", text);
    eq(await d.js(`sheetView.st.raw(13, 6)`), "=D13*E13");
    await d.goto("K2"); await d.clip("paste", 'a\tb\n1\t"x\ny"\n'); eq([await d.cell("K2"), await d.cell("L2"), await d.cell("K3"), await d.js(`sheetView.st.raw(3, 12)`)], ["a", "b", "1", "x\ny"]);
    await d.goto("K2:L3"); await d.clip("cut"); eq(await d.cell("K2"), "");
  });
  await check("the corner handle carries on a series", async () => {
    await d.put("K4", "1"); await d.put("K5", "3"); await d.goto("K4:K5"); await d.drag(".sh-handle", "#cell-K8"); eq([await d.cell("K6"), await d.cell("K8")], ["5", "9"]);
  });
  await check("bold, color, alignment and number format", async () => {
    await d.goto("K4"); await d.key("b", "m"); await d.menu("Fill color", "Blue"); await d.menu("Number format", "1,234.50"); await d.js(`document.querySelector('.sh-tools [aria-label="Align center"]').click()`);
    eq(await d.cell("K4"), "1.00"); await d.done(); eq((await api("/api/sheet?name=garden-budget")).styles[4].K, { al: "c", b: 1, bg: "blue", nf: "num" });
  });
  await check("sorting moves whole rows and keeps their formulas right", async () => {
    await d.goto("A2:F6"); await d.js(`document.querySelector(".sh-grid").focus()`); await d.menu("Sort", "Column A, Z to A");
    await until(async () => await d.cell("A2") === "Watering cans", "sorted"); eq([await d.js(`sheetView.st.raw(2, 6)`), await d.cell("F8")], ["=D2*E2", "$248.60"]);
    await d.key("z", "m"); await until(async () => await d.cell("A2") === "Bean seeds", "undone");
  });
  await check("inserting and deleting rows and columns keeps formulas right", async () => {
    await d.goto("A3"); await d.menu("Rows and columns", "Insert 1 row above"); await until(async () => await d.cell("A4") === "Tomato seedlings", "row added");
    eq([await d.js(`sheetView.st.raw(9, 6)`), await d.cell("F9")], ["=SUM(F2:F7)", "$248.60"]);
    await d.goto("A3"); await d.menu("Rows and columns", "Delete 1 row"); await until(async () => await d.cell("A3") === "Tomato seedlings", "row gone");
    await d.goto("K1"); await d.menu("Rows and columns", "Delete 1 column"); await until(() => d.js(`!!document.querySelector(".sh-ask[open]")`), "asks first"); await d.shot("sheet-ask");
    await d.js(`document.querySelector(".sh-ask .primary").click()`); await until(async () => await d.cell("K6") === "", "column gone"); eq(await d.cell("F8"), "$248.60");
  });
  await check("a column gets wider by dragging, and stays so", async () => {
    await d.key("Home", "m"); const [x, y] = await d.at('[data-grip="2"]'); await d.mouse("mousePressed", [x, y]); await d.mouse("mouseMoved", [x + 60, y]); await d.mouse("mouseReleased", [x + 60, y]);
    await until(async () => (await api("/api/sheet?name=garden-budget")).widths.B === 170, "width saved");
  });
  await check("far down: only the rows on screen exist, and the header row stays", async () => {
    await d.put("A1900", "far"); eq([await d.cell("A1900"), await d.js(`document.querySelectorAll(".sh-row").length < 70`), await d.cell("A1")], ["far", true, "Item"]); await d.key("Home", "m"); eq(await d.here(), "A1");
  });

  const e = await open(false, true, "#/garden/sheet/garden-budget");
  await check("two people: another cell arrives by itself, also while typing", async () => {
    await d.goto("H9"); await d.type("draft"); await e.put("I9", "from the other window"); await e.done();
    await until(async () => await d.cell("I9") === "from the other window", "the change arrives", 12000);
    eq(await d.js(`document.querySelector(".sh-edit").value`), "draft"); await d.key("Enter"); await d.done(); eq((await saved())[9].H, "draft");
  });
  await check("two people, one cell: the first is kept, the second is offered back", async () => {
    await d.js(`globalThis.realPull = sheetView.st.pull; sheetView.st.pull = async () => {}`);
    await api("/api/sheet", { name: "garden-budget", changes: [{ cell: "J9", v: "theirs", was: { v: "" } }] });
    await d.put("J9", "mine"); await until(() => d.js(`!document.querySelector(".sh-problem").hidden`), "says so");
    eq([await d.cell("J9"), (await saved())[9].J, await d.js(`document.querySelector(".sh-problem").textContent.includes("“mine”")`)], ["theirs", "theirs", true]); await d.shot("sheet-conflict");
    await d.js(`[...document.querySelectorAll(".sh-problem button")].find(b => b.textContent === "Use mine").click(); sheetView.st.pull = realPull`); await d.done(); eq((await saved())[9].J, "mine");
  });
  const theirs = (cell, v, was) => api("/api/sheet", { name: "garden-budget", changes: [{ cell, v, was: { v: was } }] });
  const problem = () => d.js(`document.querySelector(".sh-problem").hidden ? "" : document.querySelector(".sh-problem").textContent`);
  const dismiss = () => d.js(`[...document.querySelectorAll(".sh-problem button")].at(-1).click()`);
  await check("someone changes the cell you are typing in: both are shown, theirs is kept, Undo leaves it alone", async () => {
    await d.goto("J12"); await d.type("mine"); await theirs("J12", "theirs", ""); await until(async () => await d.cell("J12") === "theirs", "arrives", 12000);
    await d.key("Enter"); await until(async () => /“mine”/.test(await problem()), "says so"); await d.key("z", "m"); await d.done(); eq((await saved())[12].J, "theirs"); await dismiss();
  });
  await check("a row arrives above the cell you are typing in: nothing is overwritten", async () => {
    await d.goto("A4"); await d.key("F2"); await d.type("!!"); const { layout } = await api("/api/sheet?name=garden-budget");
    await api("/api/sheet/shape", { name: "garden-budget", op: "insert", axis: "row", at: 2, count: 1, layout }); await until(async () => await d.cell("A5") === "Compost bags", "arrives", 12000);
    await d.key("Enter"); await until(async () => /Compost bags!!/.test(await problem()), "says so"); eq(await d.js(`!![...document.querySelectorAll(".sh-problem button")].find(b => b.textContent === "Use mine")`), false);
    await d.done(); const c = await saved(); eq([c[4].A, c[5].A], ["Tomato seedlings", "Compost bags"]); await dismiss();
  });
  await check("rows move while Delete asks: nothing is deleted", async () => {
    await d.goto("A5"); await d.menu("Rows and columns", "Delete 1 row"); await until(() => d.js(`!!document.querySelector(".sh-ask[open]")`), "asks"); const { layout } = await api("/api/sheet?name=garden-budget");
    await api("/api/sheet/shape", { name: "garden-budget", op: "delete", axis: "row", at: 2, count: 1, layout }); await until(async () => await d.cell("A4") === "Compost bags", "arrives", 12000);
    await d.js(`document.querySelector(".sh-ask .primary").click()`); await until(() => d.js(`/added or removed/.test(document.querySelector("#toast").textContent)`), "refused");
    const c = await saved(); eq([c[2].A, c[4].A, c[5].A], ["Bean seeds", "Compost bags", "Timber for the beds"]);
  });
  await check("the computer is busy for a moment (503): the edit is sent again", async () => {
    await d.js(`globalThis.realFetch = fetch; globalThis.fetch = async (u, o) => o?.body ? new Response('{"error":"Nothing was saved: busy"}', { status: 503, headers: { "Content-Type": "application/json" } }) : realFetch(u, o)`);
    await d.put("J13", "patient"); await until(() => d.js(`/Not saved/.test(document.querySelector(".ed-status").textContent)`), "says so"); eq(await d.cell("J13"), "patient");
    await d.js(`globalThis.fetch = realFetch`); await until(async () => (await saved())[13]?.J === "patient", "sent later", 12000);
  });
  await check("no connection: edits wait and go out later", async () => {
    await d.js(`globalThis.realFetch = fetch; globalThis.fetch = async () => { throw new TypeError("offline"); }`);
    await d.put("J10", "kept"); await until(() => d.js(`/Not saved/.test(document.querySelector(".ed-status").textContent)`), "says so"); await d.put("J10", "kept 2");
    await d.js(`globalThis.fetch = realFetch`); await until(async () => (await saved())[10]?.J === "kept 2", "sent later", 12000);
  });
  await check("leaving the page at once still saves", async () => { await d.put("J11", "quick"); await d.js(`location.hash = "#/garden/todo"`); await until(async () => (await saved())[11]?.J === "quick", "saved"); });
  await check("search finds a cell and opens its row", async () => {
    await d.js(`location.hash = "#/garden/search/Compost"`); await until(() => d.js(`[...document.querySelectorAll(".results a")].some(a => a.href.includes("row=4"))`), "found");
    await d.js(`[...document.querySelectorAll(".results a")].find(a => a.href.includes("row=4")).click()`); await until(async () => await d.here() === "A4", "opens there");
  });
  await check("a new sheet from a CSV file", async () => {
    await d.js(`location.hash = "#/garden/new-sheet"`); await until(() => d.js(`!!document.querySelector("#main input[type=file]")`), "form"); await d.shot("sheet-new");
    await d.js(`(() => { const t = new DataTransfer(); t.items.add(new File(["name,qty\\nفول,3\\n=1+1,4"], "stock.csv")); const f = document.querySelector("#main input[type=file]"); f.files = t.files; f.dispatchEvent(new Event("change")); document.querySelector("#main .primary").click(); })()`);
    await until(async () => await d.cell("B2") === "3", "opens"); eq([await d.cell("A2"), await d.cell("A3"), await d.js(`location.hash`)], ["فول", "2", "#/garden/sheet/stock"]);
  });
  await check("rename", async () => {
    await d.js(`document.querySelector("#doc-options .write").click()`); await d.js(`document.querySelector(".sh-rename input").value = "Stock list"; document.querySelector(".sh-rename .primary").click()`);
    await until(() => d.js(`document.querySelector("#main h1").textContent === "Stock list" && document.querySelector("#nav").textContent.includes("Stock list")`), "renamed");
  });
  await check("text in cells is never run as a page", async () => { await d.put("C1", "<img src=x onerror=window.hacked=1>"); await d.put("C2", "javascript:alert(1)"); await d.goto("C2"); eq(await d.js(`[window.hacked, document.querySelectorAll(".sh-grid img").length, document.querySelector(".sh-link").hidden]`), [null, 0, true]); });
  await check("Escape leaves the grid for keyboard users", async () => { await d.js(`document.querySelector(".sh-grid").focus()`); await d.key("Escape"); eq(await d.js(`!!document.activeElement.closest(".sh-tools")`), true); });
  await e.goto("A1"); await e.shot("sheet-dark"); await e.close(); await d.close();

  const m = await open(true, false, "#/garden/sheet/garden-budget");
  await check("phone: fits, tap picks, a second tap types, big enough to touch", async () => {
    eq(await m.js(`document.documentElement.scrollWidth <= innerWidth`), true); await m.shot("sheet-phone");
    await m.tap("#cell-B3"); eq(await m.here(), "B3"); eq(await m.js(`document.querySelector(".sh-edit").hidden`), true);
    await m.tap("#cell-B3"); eq(await m.js(`document.activeElement === document.querySelector(".sh-edit")`), true); await m.type("!"); await m.shot("sheet-phone-typing"); await m.key("Enter"); eq(await m.cell("B3"), "Amira!");
    eq(await m.js(`[...document.querySelectorAll(".sh-tools .tb, .sh-name, .sh-bar")].every(b => b.offsetHeight >= 44)`), true);
    eq(await m.js(`parseFloat(getComputedStyle(document.querySelector(".sh-edit")).fontSize) >= 16`), true);
  });
  await check("phone: the bar at the top edits too", async () => { await m.tap("#cell-B4"); await m.tap(".sh-bar"); await m.js(`document.querySelector(".sh-bar").select()`); await m.type("Zed"); await m.key("Enter"); eq(await m.cell("B4"), "Zed"); await m.done(); });
  await m.close();
  await check("no script errors and nothing blocked by the security policy", () => eq(errors, []));
  ws.close();
}
try { await main(); } catch (e) { failures++; console.log("FAIL the run stopped - " + e.stack); }
const stop = sig => { for (const p of started) try { process.kill(-p.pid, sig); } catch { /* gone */ } };   // each with its own children
stop("SIGTERM");
await sleep(1200);
stop("SIGKILL");
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Chrome may still be closing */ }
console.log(`${passes} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
