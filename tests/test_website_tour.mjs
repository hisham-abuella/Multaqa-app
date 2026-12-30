#!/usr/bin/env node
// The website's behaviour in headless Chrome: Before/After toggle, the guided tour (start, pause drops what is in
// flight, Next stays paused, Escape leaves nothing on screen, chapters drive the app) and the read-only demo
// (writes refused with a notice, local search, no history added by the tour).
// Node built-ins only. Chrome is reached over the DevTools protocol and can only open 127.0.0.1; website/ is served
// by python3 -m http.server on a free port. Usage: node tests/test_website_tour.mjs   (CHROME=/path to override)

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0, passes = 0;

async function check(name, fn) {
  try { const r = await fn(); if (r === undefined || r === true) { passes++; console.log("PASS " + name); } else { failures++; console.log(`FAIL ${name} - ${r}`); } }
  catch (e) { failures++; console.log(`FAIL ${name} - ${e.message}`); }
}
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.unref(); s.on("error", rej); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); }); });
async function waitFor(fn, { timeout = 15000, interval = 100, msg = "timed out" } = {}) {
  const end = Date.now() + timeout;
  for (;;) { try { const v = await fn(); if (v) return v; } catch { /* retry */ } if (Date.now() > end) throw new Error(msg); await sleep(interval); }
}

class Page {
  constructor(ws) { this.ws = ws; this.id = 1; this.pending = new Map(); this.errors = []; }
  async connect() {
    this.sock = new WebSocket(this.ws);
    await new Promise((res, rej) => { this.sock.addEventListener("open", res); this.sock.addEventListener("error", () => rej(new Error("websocket"))); });
    this.sock.addEventListener("message", ev => { const m = JSON.parse(String(ev.data));
      if (m.method === "Runtime.exceptionThrown") this.errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      if (m.method === "Log.entryAdded" && m.params.entry.level === "error") this.errors.push(m.params.entry.text + " " + (m.params.entry.url || "")); const p = m.id && this.pending.get(m.id); if (p) { this.pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); } });
  }
  send(method, params = {}) { const id = this.id++; return new Promise((res, rej) => { this.pending.set(id, { res, rej }); this.sock.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) {
    const r = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  }
  async goto(url) { await this.send("Page.navigate", { url }); await sleep(400); await waitFor(() => this.eval("document.readyState === 'complete'")); }
}

const FR = "document.querySelector('#demo').contentWindow";   // the demo app's window
async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "multaqa-web-tour-"));
  const httpPort = await freePort(), dbgPort = await freePort();
  const procs = [];
  // Exercise the current app in a temporary export, leaving the generated demo alone.
  const siteRoot = path.join(tmp, "website");
  fs.cpSync(path.join(ROOT, "website"), siteRoot, { recursive: true, filter: f => path.basename(f) !== "demo" });
  execFileSync("python3", [path.join(ROOT, "tools", "build-website.py"), "--test-output", path.join(siteRoot, "demo")],
    { env: { ...process.env, HOME: tmp, PYTHONDONTWRITEBYTECODE: "1" } });
  const http = spawn("python3", ["-m", "http.server", String(httpPort), "--bind", "127.0.0.1", "-d", siteRoot], { stdio: "ignore" });
  const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${dbgPort}`, `--user-data-dir=${path.join(tmp, "profile")}`, "--remote-allow-origins=*",
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--disable-background-networking", "--disable-sync", "--no-pings", "about:blank"], { stdio: "ignore", detached: true });
  procs.push(http, chrome);
  try {
    await waitFor(async () => (await fetch(`http://127.0.0.1:${httpPort}/`)).ok, { msg: "http server did not start" });
    await waitFor(async () => (await fetch(`http://127.0.0.1:${dbgPort}/json/version`)).ok, { msg: "Chrome did not start" });
    const tab = await (await fetch(`http://127.0.0.1:${dbgPort}/json/new?about:blank`, { method: "PUT" })).json();
    const p = new Page(tab.webSocketDebuggerUrl);
    await p.connect();
    await p.send("Page.enable"); await p.send("Runtime.enable"); await p.send("Log.enable");
    await p.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    const site = `http://127.0.0.1:${httpPort}/`;
    await p.goto(site);

    await check("hero: starts full size with an unclipped intro and at most 700 ms of motion", async () => {
      const r = await p.eval(`(() => {
        const st = document.querySelector("#stage"), mini = st.querySelector(".mini"), line = document.querySelector("#flip");
        return { step: st.dataset.step, visible: getComputedStyle(mini).visibility, opacity: +getComputedStyle(mini).opacity,
          size: mini.getBoundingClientRect().width / st.querySelector(".stage-box").offsetWidth,
          overflow: getComputedStyle(line).overflow, intro: line.textContent,
          end: Math.max(...st.getAnimations({subtree:true}).map(a => a.effect.getComputedTiming().endTime)) };
      })()`);
      return (r.step === "4" && r.visible === "visible" && r.opacity === 1 && r.size >= .85 && r.overflow === "visible" &&
        r.intro === "One place. Yours." && r.end > 0 && r.end <= 700) || JSON.stringify(r);
    });
    await check("hero: Before holds the clutter, After turns, grows a full window and settles", async () => {
      const q = e => p.eval(e);
      await q("document.querySelector('#ba-before').click()");
      if ((await q("document.querySelector('#stage').dataset.step + document.querySelector('#ba-before').getAttribute('aria-pressed')")) !== "1true") return "before not pressed";
      if ((await q("document.querySelector('.unread-n').textContent")) !== "99+") return "the unread count did not show its end";
      if ((await q("document.querySelector('#flip-w').textContent")) !== "Which chat was that in?") return "flip word";
      if ((await q("+getComputedStyle(document.querySelector('.cw3')).opacity")) !== 1) return "windows not shown in Before";
      await q("document.querySelector('#ba-after').click()");
      await waitFor(() => q("document.querySelector('#stage').dataset.step === '2'"), { timeout: 3000, msg: "no turn" });
      await waitFor(() => q("document.querySelector('#stage').dataset.step === '4'"), { timeout: 6000, msg: "After never settled" });
      await sleep(1500);
      const r = await q(`(() => { const x = s => document.querySelector(s); return { flip: x('#flip-w').textContent, fin: x('#flip').classList.contains('final'), mini: +getComputedStyle(x('.mini')).opacity,
        w: Math.round(x('.mini').getBoundingClientRect().width / x('.stage-box').getBoundingClientRect().width * 100), reply: +getComputedStyle(x('.mini-msg.reply')).opacity, t1: getComputedStyle(x('.mini-todo.t1 > span')).textDecorationLine,
        bub: +getComputedStyle(x('.bub')).opacity, cap: x('#stage-cap').textContent, after: x('#ba-after').getAttribute('aria-pressed'), tagAfter: +getComputedStyle(x('.tag-after')).opacity }; })()`);
      return (r.flip === "One place. Yours." && r.fin && r.mini === 1 && r.w >= 85 && r.reply === 1 && /line-through/.test(r.t1) && r.bub === 0 && /^After/.test(r.cap) && r.after === "true" && r.tagAfter === 1) || JSON.stringify(r);
    });
    await check("hero: both completed tasks have visible white check marks", async () => {
      return await p.eval(`(() => {
        const boxes = [...document.querySelectorAll(".mini-todo i")];
        return boxes.length === 2 && boxes.every(box => {
          const tick = getComputedStyle(box, "::after");
          return box.offsetWidth && tick.content !== "none" && tick.borderRightWidth === "2px" &&
            tick.borderBottomWidth === "2px" && tick.borderRightColor === "rgb(255, 255, 255)" && tick.transform !== "none";
        });
      })()`) || "missing check marks";
    });
    await check("hero: the story takes 4.2 s (turn at 1.5, window at 2.4, rest at 4.2), with no wandering cursor, no second stroke", async () => {
      await p.eval("window.__t = []; const st = document.querySelector('#stage'); const t0 = performance.now(); new MutationObserver(() => window.__t.push([st.dataset.step, Math.round(performance.now() - t0)])).observe(st, { attributes: true, attributeFilter: ['data-step'] }); document.querySelector('#replay').click()");
      await waitFor(() => p.eval("window.__t.some(x => x[0] === '4')"), { timeout: 8000, msg: "replay never settled" });
      const t = Object.fromEntries((await p.eval("window.__t")).map(([k, v]) => [k, v]));
      const near = (v, want) => Math.abs(v - want) <= 350;
      if (!(near(t["2"], 1500) && near(t["3"], 2400) && near(t["4"], 4200))) return JSON.stringify(t);
      return (await p.eval("document.querySelectorAll('.cur, .strike .s2').length")) === 0 || "the old cursor or second stroke is still there";
    });

    await waitFor(() => p.eval(`!!(${FR}.document && ${FR}.document.querySelector('#main') && ${FR}.document.querySelector('#side a'))`), { msg: "demo app did not render" });
    const hostVisible = () => p.eval(`(() => {
      const details = document.querySelectorAll(".pc-out, .pc-badges span, .g-list li, .ph-msg, .tn-head, .ph-allow li");
      const grid = document.querySelector("#host-grid").getBoundingClientRect();
      return grid.top >= 0 && grid.bottom <= innerHeight && details.length === 14 &&
        [...details].every(el => el.offsetHeight && getComputedStyle(el).opacity === "1" && getComputedStyle(el).visibility === "visible");
    })()`);
    await check("hosting: details are visible immediately on a jump", async () => {
      await p.eval("document.querySelector('#host').scrollIntoView({behavior:'instant'})");
      return await hostVisible() || "missing details on jump";
    });
    await check("hosting: fast scroll past the section and back keeps details visible", async () => {
      await p.eval(`(async () => {
        for (const id of ["top", "how", "host-grid"]) {
          document.getElementById(id).scrollIntoView({block:"center", behavior:"instant"});
          await new Promise(requestAnimationFrame);
        }
      })()`);
      return await hostVisible() || "missing details after fast scroll";
    });
    await p.eval("document.querySelector('#app').scrollIntoView()");

    await check("demo: the project rail shows no stray word \"null\" and the initials sit above the star", async () => {
      const r = await p.eval(`(() => { const rail = ${FR}.document.querySelector('#rail'); const ini = rail.querySelector('.mark-in'); return { text: rail.textContent, z: ini && getComputedStyle(ini).zIndex, kids: [...rail.childNodes].filter(n => n.nodeType === 3).length }; })()`);
      return (!/null/.test(r.text) && r.kids === 0 && r.z === "1") || JSON.stringify(r);
    });
    await check("demo: opens on Overview with the first chapter marked", async () => {
      const r = await p.eval(`({ hash: ${FR}.location.hash, cur: document.querySelector('.chap[aria-current=step] .ch-t')?.textContent, n: document.querySelector('#chap-n').textContent })`);
      return (r.hash === "#/garden/home" && r.cur === "Overview" && r.n === "1 of 7") || JSON.stringify(r);
    });
    await check("demo: Ask AI fits on one line beside search", async () => {
      return await p.eval(`(() => {
        const doc = ${FR}.document, button = doc.querySelector("#ai-btn"), label = doc.createRange();
        label.selectNodeContents(button.lastChild);
        return label.getClientRects().length === 1 && button.getBoundingClientRect().left >= doc.querySelector("#q").getBoundingClientRect().right;
      })()`) || "wrapped label or overlap";
    });
    await check("demo: every write is refused with a read-only notice", async () => {
      const r = await p.eval(`(async () => {
        const w = ${FR}; const out = [];
        for (const [path, body] of [["/api/channel/general", { text: "hi" }], ["/api/todo/t1/done", { done: true }], ["/api/doc", { path: "a.md", text: "x" }], ["/api/sync", {}]]) {
          try { await w.api(path, body); out.push("accepted"); } catch (e) { out.push(/read-only demo/.test(e.message) ? "refused" : e.message); }
        }
        return { out, toast: w.document.querySelector('#toast').textContent };
      })()`);
      if (r.out.some(x => x !== "refused")) return JSON.stringify(r);
      return /read-only demo/.test(r.toast) || "no notice: " + r.toast;
    });
    await check("demo: edit and create routes go back to the overview", async () => {
      await p.eval(`${FR}.location.hash = '#/garden/newdoc'`);
      await waitFor(() => p.eval(`${FR}.location.hash === '#/garden/home'`), { timeout: 5000, msg: "stayed on " });
    });
    await check("demo: search works on the exported data", async () => {
      await p.eval(`${FR}.location.hash = '#/garden/search/seeds'`);
      return waitFor(() => p.eval(`${FR}.document.querySelectorAll('#main .results li').length > 0`), { timeout: 5000, msg: "no search results" }).then(() => true);
    });
    await check("demo: clipped search results omit orphaned heading and table separators", async () => {
      await p.eval(`${FR}.location.hash = '#/garden/search/beds'`);
      await waitFor(() => p.eval(`${FR}.document.querySelector('.excerpt mark')?.textContent.toLowerCase() === 'beds'`));
      const texts = await p.eval(`[...${FR}.document.querySelectorAll('.excerpt')].map(e => e.textContent)`);
      return texts.some(t => t.startsWith("…Planning")) && texts.some(t => t.includes("Garden plan —") && t.endsWith("basil…")) || JSON.stringify(texts);
    });
    await p.eval(`${FR}.location.hash = '#/garden/home'`);
    await sleep(600);

    const histBefore = await p.eval(`${FR}.history.length`);
    await check("tour: Play shows stop 1 of 7, the cursor, and uses no history", async () => {
      await p.eval("document.querySelector('#tour-start').click()");
      await waitFor(() => p.eval("document.querySelector('#tour-count').textContent === '1 of 7' && document.querySelector('#tour-cursor').classList.contains('on')"), { msg: "stop 1 not shown" });
      await p.eval("document.querySelector('#tour-next').click()");
      await waitFor(() => p.eval(`document.querySelector('#tour-count').textContent === '2 of 7'`));
      await waitFor(() => p.eval(`${FR}.location.hash === '#/garden/c/general'`), { timeout: 8000, msg: "did not reach #general" });
      // the caption names the view only once the target is on screen
      await waitFor(() => p.eval("/^Chat/.test(document.querySelector('#tour-cap').textContent)"), { timeout: 6000, msg: "no caption" });
      return (await p.eval(`${FR}.history.length`)) === histBefore || "history grew";
    });
    await check("tour: Pause drops a transition in flight, the button says Resume; Next stays paused", async () => {
      await p.eval("document.querySelector('#tour-next').click()");           // heading for the TODO
      await p.eval("document.querySelector('#tour-pause').click()");
      const at = await p.eval(`${FR}.location.hash`);
      await sleep(3500);
      const later = await p.eval(`${FR}.location.hash`);
      if (later !== at) return `moved from ${at} to ${later} after Pause`;
      if ((await p.eval("document.querySelector('#tour-pause').textContent")) !== "Resume") return "button does not say Resume";
      await p.eval("document.querySelector('#tour-next').click()");
      await sleep(600);
      return (await p.eval("document.querySelector('#tour-pause').textContent")) === "Resume" || "Next resumed the tour";
    });
    await check("tour: touching the app clears the cursor, ring and board at once", async () => {
      await p.eval("document.querySelector('#tour-pause').click()");   // Resume
      await waitFor(() => p.eval("document.querySelector('#tour-cursor').classList.contains('on')"), { timeout: 6000, msg: "no cursor" });
      await p.eval(`${FR}.document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
      const r = await p.eval("({ cur: document.querySelector('#tour-cursor').classList.contains('on'), ring: document.querySelector('#tour-ring').classList.contains('on'), paused: document.querySelector('#tour-pause').textContent })");
      return (!r.cur && !r.ring && r.paused === "Resume") || JSON.stringify(r);
    });
    await check("tour: Escape leaves no ring, cursor or board", async () => {
      await p.eval("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
      await sleep(1200);
      return (await p.eval("(() => !document.querySelector('#tour-ring').classList.contains('on') && !document.querySelector('#tour-cursor').classList.contains('on') && !document.querySelector('#tour-start').hidden)()")) || "overlay left behind";
    });
    await check("chapters: a chapter drives the app there, marks itself and starts no tour", async () => {
      await p.eval("document.querySelector('.chap[data-ch=\"2\"]').click()");
      await waitFor(() => p.eval(`${FR}.location.hash === '#/garden/todo'`), { timeout: 8000, msg: "did not reach the TODO" });
      await waitFor(() => p.eval("/^Tasks/.test(document.querySelector('#tour-cap').textContent)"), { timeout: 6000, msg: "no caption" });
      const r = await p.eval("({ cur: document.querySelector('.chap[data-ch=\"2\"]').getAttribute('aria-current'), n: document.querySelector('#chap-n').textContent, pauseHidden: document.querySelector('#tour-pause').hidden, startShown: !document.querySelector('#tour-start').hidden })");
      return (r.cur === "step" && r.n === "3 of 7" && r.pauseHidden && r.startShown) || JSON.stringify(r);
    });
    await check("chapters: the Board chapter shows the board; touching the app clears it", async () => {
      await p.eval("document.querySelector('.chap[data-ch=\"5\"]').click()");
      await waitFor(() => p.eval(`${FR}.document.querySelectorAll('#main .sb-sticky').length === 5`), { timeout: 10000, msg: "the app did not draw the board" });
      await waitFor(() => p.eval("document.querySelector('#tour-ring').classList.contains('on')"), { timeout: 6000, msg: "no ring on the open question" });
      await p.eval(`${FR}.document.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
      return (await p.eval("!document.querySelector('#tour-ring').classList.contains('on') && !document.querySelector('#tour-board')")) || "ring still shown after touching the app, or an old board overlay is back";
    });
    await check("tour: all seven chapters in order with a single count, under 30 s from Play to the end", async () => {
      await p.eval("document.querySelector('#tour-start').click()");
      const t0 = Date.now();
      const hashes = ["#/garden/home", "#/garden/c/general", "#/garden/todo", "#/garden/cal", "#/garden/doc/plan.md", "#/garden/board", "#/"];
      for (const [i, hash] of hashes.entries()) {
        await waitFor(() => p.eval(`document.querySelector("#tour-count").textContent === "${i+1} of 7" && document.querySelector("#tour-cap").textContent !== ""`), { timeout: 8000, msg: "no caption for " + hash });
        const r = await p.eval(`(() => {
          const q = s => document.querySelector(s), b = q(".chap[aria-current=step]");
          return { hash: ${FR}.location.hash, index: +b.dataset.ch, title: b.querySelector(".ch-t").textContent, text: b.querySelector(".ch-d").textContent,
            cap: q("#tour-cap").textContent, one: !q("#chap-n").offsetWidth && !!q("#tour-count").offsetWidth };
        })()`);
        if (r.hash !== hash || r.index !== i || !r.one || !r.cap.startsWith(r.title) || !r.cap.includes(r.text)) return JSON.stringify(r);
      }
      await waitFor(() => p.eval("!document.querySelector('#tour-start').hidden"), { timeout: 12000, msg: "tour did not end" });
      const dt = Date.now() - t0;
      return dt < 30000 || "took " + dt;
    });

    // ---- the page's own animations: each one reaches its end state once scrolled into view ----
    const to = sel => p.eval(`(() => { document.documentElement.style.scrollBehavior = "auto"; const el = document.querySelector(${JSON.stringify(sel)}); window.scrollTo({ top: el.getBoundingClientRect().top + scrollY - 140, behavior: "instant" }); el.scrollIntoView({ block: "nearest", inline: "center", behavior: "instant" }); })()`);
    const op = sel => p.eval(`+getComputedStyle(document.querySelector(${JSON.stringify(sel)})).opacity`);
    const endStates = async (label, reduced) => {
      await check(`${label}: hero ends on After, the window settles, the progress line and nav follow the scroll`, async () => {
        await waitFor(() => p.eval("document.querySelector('#stage').dataset.step === '4'"), { timeout: 16000, msg: "hero not at After" });
        if ((await p.eval("document.querySelector('#menu-cur').textContent")) !== "Menu") return "the menu label is not Menu at the top";
        await to("#faq");
        await waitFor(() => p.eval("document.querySelector('.window-wrap').classList.contains('settled')"), { timeout: 3000, msg: "window never settled" });
        const navNow = () => p.eval("document.querySelector('.topnav [aria-current=true]')?.dataset.nav");
        await waitFor(async () => (await navNow()) === "faq", { timeout: 3000, msg: "nav shows " + await navNow() });
        return (await p.eval("document.querySelector('#progress').style.transform")) !== "scaleX(0)" || "progress line did not move";
      });
      await check(`${label}: AI is optional: the question, then the answer, and the disclosure stays visible`, async () => {
        await to(".v-ai");
        await waitFor(async () => (await op(".v-ai .m-q")) === 1 && (await op(".v-ai .m-a")) === 1, { timeout: 6000, msg: "question or answer not shown" });
        const r = await p.eval("({ sent: /sends your question and what it reads/.test(document.querySelector('.ai-sent').textContent) && document.querySelector('.ai-sent').getBoundingClientRect().height > 0, more: document.querySelector('.ai-more').open, sum: document.querySelector('.ai-more summary').textContent })");
        const gap = await p.eval("document.querySelector('.ai-sent').getBoundingClientRect().top - document.querySelector('.ai-try a').getBoundingClientRect().bottom");
        return (gap >= 16 && r.sent && r.more === false && r.sum === "How AI access works") || JSON.stringify({gap, ...r});
      });
      await check(`${label}: Make it yours ends on Emerald, light; one short demo, then the visitor drives it`, async () => {
        await to(".v-yours");
        await waitFor(() => p.eval("(() => { const y = document.querySelector('.v-yours'); return y.classList.contains('play') && !y.classList.contains('dark') && y.dataset.preset === 'Emerald'; })()"), { timeout: 16000, msg: "did not end in the resting state" });
        return (await op(".v-yours .y-new")) === 1 || "# seeds hidden";
      });
      await check(`${label}: Make it yours: a theme tab recolours the mini window, Dark is its own control, nothing takes the choice back`, async () => {
        await to(".v-yours");
        await p.eval("document.querySelector('.y-tab[data-p=\"Ocean\"]').click()");
        await sleep(600);
        const r = await p.eval(`(() => { const y = document.querySelector('.v-yours'); return { side: getComputedStyle(y.querySelector('.y-side')).backgroundColor, name: y.querySelector('.y-pname').textContent, on: y.querySelector('.y-tab[data-p="Ocean"]').getAttribute('aria-pressed'), off: y.querySelector('.y-tab[data-p="Emerald"]').getAttribute('aria-pressed') }; })()`);
        if (r.side !== "rgb(15, 59, 87)" || r.name !== "Ocean, light" || r.on !== "true" || r.off !== "false") return JSON.stringify(r);
        await p.eval("document.querySelector('.y-m[data-m=\"dark\"]').click()");
        await sleep(500);
        const d = await p.eval(`(() => { const y = document.querySelector('.v-yours'); return { dark: y.classList.contains('dark'), main: getComputedStyle(y.querySelector('.y-main')).backgroundColor, name: y.querySelector('.y-pname').textContent, side: getComputedStyle(y.querySelector('.y-side')).backgroundColor }; })()`);
        if (!d.dark || d.main !== "rgb(18, 28, 23)" || d.name !== "Ocean, dark" || d.side !== "rgb(15, 59, 87)") return JSON.stringify(d);
        await sleep(2500);   // no automatic show may take the choice back
        const again = await p.eval("document.querySelector('.v-yours .y-pname').textContent");
        await p.eval("document.querySelector('.y-tab[data-p=\"Emerald\"]').click(); document.querySelector('.y-m[data-m=\"light\"]').click()");
        return again === "Ocean, dark" || "an automatic show overrode the click: " + again;
      });
      if (await p.eval("innerWidth > 760")) await check(`${label}: Host it yourself shows Synced, the phone allowed and refused, the badges`, async () => {
        await to(".v-git"); await to(".v-phone"); await sleep(300); await to(".v-pc");
        await to(".v-git"); await sleep(3500);
        if ((await op(".g-sync-b")) < .99 || (await op(".g-sync-a")) > .01) return "Synced not shown";
        await to(".v-phone"); await sleep(2800);
        if ((await op(".ph-allow .no")) !== 1 || (await op(".ph-allow .ok")) !== 1) return "phone list not shown";
        await to(".v-pc"); await sleep(2500);
        return ((await op(".pc-out")) === 1 && (await op(".pc-badges span:last-child")) === 1) || "pc output or badges missing";
      });
      await check(`${label}: requirements and license precede equal setup tabs with arrow key navigation`, async () => {
        await to("#how");
        const r = await p.eval(`(() => {
          const q = s => document.querySelector(s), box = s => q(s).getBoundingClientRect();
          const a = box("#tab-manual"), b = box("#tab-agent"), l = box(".license");
          return { before: box("#how .sec-lede").bottom <= l.top, separate: l.height >= 44 && l.bottom + 8 <= a.top && l.left === a.left,
            match: a.width === b.width && a.height === b.height && a.height >= 44 && a.top === b.top,
            manual: !q("#manual-setup").hidden && q("#ai-setup").hidden };
        })()`);
        if (!r.before || !r.separate || !r.match || !r.manual) return JSON.stringify(r);
        const arrow = key => p.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {key:'${key}', bubbles:true}))`);
        await p.eval("document.querySelector('#tab-manual').focus()");
        await arrow("ArrowRight");
        if (!await p.eval("document.activeElement.id === 'tab-agent' && document.querySelector('#manual-setup').hidden && document.querySelector('#copy-guide').offsetHeight >= 44")) return "agent setup not selected";
        await arrow("ArrowLeft");
        return await p.eval("document.activeElement.id === 'tab-manual' && document.querySelector('#ai-setup').hidden && document.querySelector('#steps').offsetHeight > 0") || "manual setup not restored";
      });
      await check(`${label}: Copy buttons and OS tabs`, async () => {
        await to("#steps");
        await p.eval("document.querySelector('#tab-win').click()");
        if ((await p.eval("getComputedStyle(document.querySelector('.os-win')).display")) === "none") return "Windows tab shows nothing";
        await p.eval("window.__c = null; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { window.__c = t; } }, configurable: true })");
        await p.eval("document.querySelector('#tab-mac').click(); document.querySelector('.os-mac .copy').click()");
        await sleep(400);
        if (!/Copied|Select and copy/.test(await p.eval("document.querySelector('.os-mac .copy').textContent"))) return "Copy did nothing";
        const c = await p.eval("window.__c");
        if (!c.startsWith("git clone https://github.com/hisham-abuella/Multaqa-app.git\ncd Multaqa-app\npython3 tools/setup.py init --name \"Our team\" --git-name \"Your Name\" --git-email \"you@example.com\"\npython3 server.py")) return "clipboard: " + JSON.stringify(c);
        const lab = await p.eval("document.querySelector('.os-mac .copy').getAttribute('aria-label')");
        return lab === "Copy macOS and Linux team setup commands" || "label " + lab;
      });
      await check(`${label}: the set-up timeline fills as you scroll past the steps`, async () => {
        await to("#how");
        await sleep(300);
        const top = await p.eval("+document.querySelector('#tl-fill').style.getPropertyValue('--f')");
        await p.eval("window.scrollTo({ top: document.querySelector('#steps').getBoundingClientRect().bottom + scrollY - innerHeight * .5, behavior: 'instant' })");
        await sleep(300);
        const end = await p.eval("+document.querySelector('#tl-fill').style.getPropertyValue('--f')");
        const reached = await p.eval("document.querySelectorAll('#steps > .step.reached, #steps > .opt.reached').length");
        return (top < .4 && end > .85 && reached >= 2) || JSON.stringify({ top, end, reached });
      });
      await check(`${label}: Copy AI setup guide copies the prompt and SETUP.md, the preview shows the same text, a refused clipboard shows a selectable box`, async () => {
        await p.eval("window.__copied = null; Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { window.__copied = t; } }, configurable: true })");
        await p.eval("document.querySelector('#tab-agent').click()");
        await to("#ai-setup");
        const w0 = await p.eval("Math.round(document.querySelector('#copy-guide').getBoundingClientRect().width)");
        await p.eval("document.querySelector('#copy-guide').click()");
        await waitFor(() => p.eval("!!window.__copied"), { timeout: 4000, msg: "nothing copied" });
        const t = await p.eval("window.__copied");
        if (!t.startsWith("Help me install and set up Multaqa on my computer. Follow this guide step by step")) return "starts with: " + t.slice(0, 60);
        if (!t.includes("\n# Set up Multaqa, step by step") || (t.match(/\n## /g) || []).length < 5) return "no SETUP.md headings";
        if (!/ask me before anything that needs my accounts \(GitHub, Tailscale\) or that changes system settings\.\n\n/.test(t)) return "prompt wording";
        await waitFor(() => p.eval("document.querySelector('#guide-status').textContent === 'Copied — paste into your coding agent'"), { timeout: 3000, msg: "no status line" });
        if ((await p.eval("Math.round(document.querySelector('#copy-guide').getBoundingClientRect().width)")) !== w0) return "the button changed size after copying";
        await p.eval("document.querySelector('#preview-guide').click()");
        await waitFor(() => p.eval("!document.querySelector('#guide-preview').hidden"), { timeout: 3000, msg: "no preview" });
        if ((await p.eval("document.querySelector('#guide-preview-text').textContent")) !== t) return "the preview is not what was copied";
        await p.eval("Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('refused'); } }, configurable: true }); document.querySelector('#copy-guide').click()");
        await waitFor(() => p.eval("!document.querySelector('#guide-fallback').hidden"), { timeout: 4000, msg: "no fallback box" });
        const f = await p.eval("(() => { const ta = document.querySelector('#guide-text'); return { ro: ta.readOnly, v: ta.value.startsWith('Help me install'), sel: ta.selectionEnd - ta.selectionStart > 1000, fs: getComputedStyle(ta).fontSize }; })()");
        await p.eval("Object.defineProperty(navigator, 'clipboard', { value: { writeText: async t => { window.__copied = t; } }, configurable: true }); document.querySelector('#guide-fallback').hidden = true");
        return (f.ro && f.v && f.sel && f.fs === "16px") || JSON.stringify(f);
      });
      await check(`${label}: no console errors`, () => p.errors.length === 0 || p.errors.join(" | "));
    };
    // ---- the full demo links ----
    await check("full demo: links in the window's title bar and in Set up, all new-tab and pointing at demo/", async () => {
      const r = await p.eval(`[...document.querySelectorAll('a[href="demo/"]')].map(a => ({ where: a.closest('.hero') ? 'hero' : a.closest('.window-bar') ? 'bar' : a.closest('.tour-side') ? 'chapters' : a.closest('.other-paths') ? 'paths' : '?', t: a.target, rel: a.rel, txt: a.textContent.trim() }))`);
      const got = r.map(x => x.where).sort().join();
      return (got === "bar,paths" && r.every(x => x.t === "_blank" && /noopener/.test(x.rel) && /full demo/i.test(x.txt))) || JSON.stringify(r);
    });
    // ---- the demo on its own: the board is drawn ----
    const standalone = async (w, h, label) => {
      await p.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 });
      for (const [slug, want] of [["garden", { stickies: 5, texts: ["Elm Street garden", "Beds", "Bed 1:", "Who waters in August?", "Rain barrel or a tap from the hall?"] }], ["books", { stickies: 3, texts: [] }]]) {
        await p.goto(`${site}demo/#/${slug}/board`);
        await check(`${label}: the ${slug} board is drawn (frames, stickies, texts from boards/${slug}.json), not a text dump`, async () => {
          const json = await (await fetch(`${site}demo/boards/${slug}.json`)).json();
          await waitFor(() => p.eval("!!document.querySelector('#main .sb-world')"), { timeout: 8000, msg: "no drawn board" });
          const r = await p.eval(`(() => { const m = document.querySelector('#main'); return { st: m.querySelectorAll('.sb-sticky').length, fr: m.querySelectorAll('.sb-frame').length, arrows: m.querySelectorAll('.sb-arrow').length, view: m.querySelector('.sb-view').textContent, md: !!m.querySelector('.doc.md') }; })()`);
          const sticky = json.elements.filter(e => e.type === "sticky").length, frames = json.elements.filter(e => e.type === "frame").length, arrows = json.elements.filter(e => e.type === "arrow").length;
          const missing = json.elements.filter(e => e.text && e.type !== "arrow").map(e => e.text.replace(/\*\*/g, "")).filter(t => !r.view.includes(t.replace(/\s+/g, " ").trim()) && !r.view.replace(/\s+/g, " ").includes(t.replace(/\s+/g, " ").trim()));
          return (r.st === sticky && r.st === want.stickies && r.fr === frames && r.arrows === arrows && !r.md && missing.length === 0) || JSON.stringify({ r, sticky, frames, arrows, missing });
        });
      }
      await p.goto(`${site}demo/#/garden/board`);
      await waitFor(() => p.eval("!!document.querySelector('#main .sb-world')"), { timeout: 8000, msg: "no drawn board" });
      await check(`${label}: the whole board is reachable and readable, the text version is there, and the board stays inside the page`, async () => {
        const r = await p.eval(`(() => { const v = document.querySelector('.sb-view').getBoundingClientRect(), t = document.querySelector('.sb-astext'), z = +document.querySelector('.sb-view').dataset.zoom; const st = [...document.querySelectorAll('.sb-sticky')].map(e => e.getBoundingClientRect()); return { z, vOk: v.width > 0 && v.height > 150 && v.right <= innerWidth + 1, text: !!t && /Board as text/.test(t.textContent) && t.textContent.includes("Who waters in August?"), fs: parseFloat(getComputedStyle(document.querySelector('.sb-sticky .sb-txt')).fontSize) * z, sw: document.documentElement.scrollWidth, st: st.length }; })()`);
        return (r.vOk && r.text && (w >= 500 || (r.z >= .85 && r.z <= 1)) && r.fs >= 9 && r.sw <= w + 1) || JSON.stringify(r);
      });
      await check(`${label}: the buttons zoom out, zoom in and fit; a drag pans`, async () => {
        const g = () => p.eval("({ z: +document.querySelector('.sb-view').dataset.zoom, t: document.querySelector('.sb-world').style.transform, label: document.querySelector('.sb-zoom').textContent })");
        const bh = await p.eval("Math.min(...[...document.querySelectorAll('.sb-btn')].map(b => b.getBoundingClientRect().height))");
        if (w < 500 && bh < 44) return "buttons are " + bh + " px";
        await p.eval("document.querySelector('.sb-fit').click()");
        const f = await g();
        if (w < 500 && !await p.eval(`(() => {
          const v = document.querySelector(".sb-view").getBoundingClientRect();
          return [...document.querySelectorAll(".sb-el")].every(e => {
            const r = e.getBoundingClientRect();
            return r.left >= v.left + 15 && r.right <= v.right - 15 && r.top >= v.top + 15 && r.bottom <= v.bottom - 15;
          });
        })()`)) return "Fit clipped content";
        await p.eval("document.querySelector('[aria-label=\"Zoom in\"]').click()");
        const zin = await g();
        await p.eval("document.querySelector('[aria-label=\"Zoom out\"]').click(); document.querySelector('[aria-label=\"Zoom out\"]').click()");
        const zout = await g();
        if (!(zin.z > f.z && zout.z < zin.z && zout.z < f.z && Math.abs(parseInt(zout.label) - zout.z * 100) <= 1)) return JSON.stringify({ f, zin, zout });
        await p.eval("document.querySelector('.sb-fit').click()");
        const before = await g();
        await p.eval(`(() => { const v = document.querySelector('.sb-view'), r = v.getBoundingClientRect(); const o = (t, x, y) => v.dispatchEvent(new PointerEvent(t, { bubbles: true, pointerId: 7, clientX: x, clientY: y })); o('pointerdown', r.left + 100, r.top + 100); o('pointermove', r.left + 160, r.top + 130); o('pointerup', r.left + 160, r.top + 130); })()`);
        const after = await g();
        await p.eval("document.querySelector('.sb-view').dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -200, clientX: 300, clientY: 300 }))");
        const wheel = await g();
        return (before.t !== after.t && wheel.z > after.z) || JSON.stringify({ before, after, wheel });
      });
      await check(`${label}: no console errors`, () => p.errors.length === 0 || p.errors.join(" | "));
      p.errors.length = 0;
    };
    await standalone(1440, 900, "demo 1440");
    await standalone(390, 844, "demo phone 390");
    await standalone(360, 740, "demo phone 360");
    await p.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await p.goto(site);
    await p.eval("window.scrollTo(0, 0)");
    await endStates("1440 animations", false);
    await p.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await p.goto(site);
    await endStates("390 animations", false);
    await check("chapter cue and fade follow overflow through 960px and disappear when the row fits", async () => {
      for (const width of [390, 600, 620, 760, 960]) {
        await p.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
        const state = await p.eval(`(async () => {
          const row = document.querySelector("#chapters"), cue = document.querySelector(".scroll-cue");
          const read = async () => {
            await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
            const overflow = row.scrollWidth > row.clientWidth;
            return { overflow, cue: !!cue.offsetWidth, fade: getComputedStyle(row).maskImage !== "none" };
          };
          const normal = await read(), label = row.querySelector(".ch-t"), old = label.textContent;
          try {
            label.textContent = old.repeat(12);
            const long = await read();
            row.scrollLeft = row.scrollWidth;
            await read();
            return { normal, long, end: row.matches(".more-left:not(.more-right)") };
          } finally { label.textContent = old; row.scrollLeft = 0; }
        })()`);
        const {normal, long, end} = state;
        if (normal.cue !== normal.overflow || normal.fade !== normal.overflow || (width === 960 && normal.overflow) ||
            !long.overflow || !long.cue || !long.fade || !end) return width + " " + JSON.stringify(state);
      }
    });
    // ---- phones: layout, nav, tap sizes ----
    const preview = async w => {
      await check(`phone ${w}: one full-demo link, one scrolling chapter row and a preview until Tap to explore`, async () => {
        await p.eval("document.querySelector('#demo').scrollIntoView({block:'center', behavior:'instant'})");
        await waitFor(() => p.eval(`${FR}.document.querySelector('#bottom')?.offsetHeight`), { msg: "no preview navigation" });
        const r = await p.eval(`(() => {
          const q = s => document.querySelector(s), c = q("#chapters"), chips = [...c.querySelectorAll(".chap")];
          const f = q("#wbody").getBoundingClientRect(), b = q("#explore").getBoundingClientRect();
          const nav = q("#demo").contentDocument.querySelector("#bottom").getBoundingClientRect();
          return { f: f.height, vh: innerHeight, scrolls: c.scrollWidth > c.clientWidth, rows: new Set(chips.map(b => b.offsetTop)).size,
            navGap: q("#demo").getBoundingClientRect().top + nav.top - b.bottom,
            cue: q(".scroll-cue").offsetWidth, pe: getComputedStyle(q("#demo")).pointerEvents, inert: q("#demo").inert,
            title: q(".window-title").textContent, links: document.querySelectorAll('#app a[href="demo/"]').length,
            expandH: q(".window-open").offsetHeight, expandTxt: q(".window-open").textContent.trim(),
            inBar: b.height >= 44 && b.bottom <= f.top && b.left >= 0 && b.right <= q(".window-open").getBoundingClientRect().left &&
              q("#explore").classList.contains("btn-gold") && q("#explore").textContent === "Tap to explore",
            chipH: Math.min(...chips.map(b => b.offsetHeight)), chipF: getComputedStyle(chips[0]).fontSize };
        })()`);
        if (!(r.f <= r.vh * .7 && r.scrolls && r.rows === 1 && r.cue && r.inBar && r.navGap > 0 && r.inert && r.pe === "none" && r.title === "Read-only demo" &&
          r.links === 1 && r.expandH >= 44 && /^Open the full demo ↗/.test(r.expandTxt) && r.chipH >= 44 && r.chipF === "14px")) return JSON.stringify(r);
        await p.eval("document.querySelector('#explore').focus(); document.querySelector('#explore').click()");
        if (!await p.eval("!document.querySelector('#demo').inert && getComputedStyle(document.querySelector('#demo')).pointerEvents === 'auto' && document.activeElement.textContent === 'Done' && document.activeElement.getBoundingClientRect().right <= document.querySelector('.window-open').getBoundingClientRect().left")) return "explore did not enable the app or covered the link";
        await p.eval("document.querySelector('#explore').click()");
        return await p.eval("document.querySelector('#demo').inert && document.querySelector('#explore').textContent === 'Tap to explore'") || "preview not restored";
      });
    };
    for (const width of [320, 430]) {
      await p.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: true });
      await p.goto(site);
      await preview(width);
    }
    const phone = async (w, h) => {
      await p.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: true });
      await p.goto(site);
      await sleep(600);
      await check(`phone ${w}: no horizontal page scroll`, async () => {
        const r = await p.eval(`(() => { const bad = []; for (const e of document.querySelectorAll("body *")) { const b = e.getBoundingClientRect(); if (b.width && (b.right > innerWidth + 1 || b.left < -1) && !e.closest(".host-grid, .chapters, .stage-box, .topnav ul, .term-body, iframe, .code, .skip") && !e.classList.contains("skip")) bad.push(e.tagName + "." + e.className); } return { sw: document.documentElement.scrollWidth, bad: bad.slice(0, 5) }; })()`);
        return (r.sw <= w && r.bad.length === 0) || JSON.stringify(r);
      });
      if (w === 390) await check("phone 390: page is under 5,000 px tall", async () => {
        await sleep(2500);
        const hgt = await p.eval("document.documentElement.scrollHeight");
        return hgt < 5000 || "height " + hgt;
      });
      await check(`phone ${w}: the whole hero, both buttons included, fits the first screen`, async () => {
        const r = await p.eval("(() => { const b = document.querySelector('.cta-row').getBoundingClientRect(); const ts = [...document.querySelectorAll('.cta-row .btn')].map(e => Math.round(e.getBoundingClientRect().height)); return { bottom: Math.round(b.bottom), vh: innerHeight, ts }; })()");
        return (r.bottom <= r.vh && r.ts.every(h => h >= 48)) || JSON.stringify(r);
      });
      await check(`phone ${w}: copy and actions precede the illustration and the fee tag clears the window`, async () => {
        const r = await p.eval(`(() => {
          const box = s => document.querySelector(s).getBoundingClientRect();
          return { copy: box(".hero-tail").bottom, stage: box("#stage").top, tag: box(".tag-after").bottom, app: box(".mini").top };
        })()`);
        return (r.copy <= r.stage && r.tag < r.app) || JSON.stringify(r);
      });
      await check(`phone ${w}: the Sections menu opens, lists every section, jumps, closes, and shows where you are`, async () => {
        const vis = sel => p.eval(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).display !== "none"`);
        if (await vis("#menu-sheet")) return "sheet open at the start";
        const bh = await p.eval("document.querySelector('#menu-btn').getBoundingClientRect().height");
        if (bh < 44) return "menu button " + bh;
        await p.eval("document.querySelector('#menu-btn').click()");
        if (!(await vis("#menu-sheet")) || (await p.eval("document.querySelector('#menu-btn').getAttribute('aria-expanded')")) !== "true") return "did not open";
        const n = await p.eval("[...document.querySelectorAll('#menu-sheet a')].filter(a => a.getBoundingClientRect().height >= 44 && a.getBoundingClientRect().right <= innerWidth).length");
        if (n < 8) return "only " + n + " reachable links";
        await p.eval("document.querySelector('#menu-sheet [data-nav=how]').click()");
        await sleep(1200);
        if (await vis("#menu-sheet")) return "did not close after a pick";
        const off = await p.eval("document.querySelector('#how').getBoundingClientRect().top");
        if (off < 40 || off > 120) return "the section heading ended at " + off + " (hidden under the nav or off screen)";
        const cur = await p.eval("document.querySelector('#menu-cur').textContent");
        await p.eval("document.querySelector('#menu-btn').click(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
        return (cur === "Set up" && !(await vis("#menu-sheet"))) || "label " + cur;
      });
      await check(`phone ${w}: buttons and links are at least 44 px tall`, async () => {
        const r = await p.eval(`(() => { const bad = []; for (const e of document.querySelectorAll(".ba button, .menu-btn, .y-tab, .copy, .methods button, .license, .chap, .tabs button, .btn, .get-opt, .guide-link, summary")) { const b = e.getBoundingClientRect(); if (b.width && b.height && b.height < 43.5 && getComputedStyle(e).visibility !== "hidden") bad.push(e.className + ":" + Math.round(b.height)); } return bad.slice(0, 8); })()`);
        return r.length === 0 || r.join(" ");
      });
      await preview(w);
      await check(`phone ${w}: playing hides the explore button, Escape restores focus, and the last chapter scrolls into view`, async () => {
        await p.eval("document.querySelector('#tour-start').focus(); document.querySelector('#tour-start').click()");
        if (!await p.eval("document.querySelector('#explore').hidden && document.activeElement.id === 'tour-pause'")) return "tour controls";
        await p.eval("document.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape'}))");
        if (!await p.eval("!document.querySelector('#explore').hidden && document.activeElement.id === 'tour-start'")) return "lost focus";
        await p.eval("document.querySelector('#chapters li:last-child button').click()");
        await waitFor(() => p.eval(`${FR}.location.hash === '#/' && document.querySelector('#tour-cap').textContent.startsWith('Projects')`));
        return await p.eval("document.querySelector('.chap[aria-current=step]').getBoundingClientRect().right <= document.querySelector('#chapters').getBoundingClientRect().right + 1") || "last chapter clipped";
      });
      await check(`phone ${w}: hosting has three compact numbered steps in a single column`, async () => {
        const r = await p.eval(`(() => {
          const grid = document.querySelector("#host-grid"), items = [...grid.querySelectorAll(".host-item")];
          const rects = items.map(e => e.getBoundingClientRect());
          return { n: items.length, stacked: rects.every((b,i) => b.height > 44 && b.height <= 170 && b.left >= 0 && b.right <= innerWidth && (!i || rects[i-1].bottom < b.top)),
            numbers: items.every(e => getComputedStyle(e, "::after").content === "counter(step)"),
            carousel: !!document.querySelector("#host-nav") || grid.scrollWidth > grid.clientWidth,
            compact: items.every(e => !e.querySelector(".vig").offsetWidth && e.querySelector("p").offsetHeight > 0) };
        })()`);
        return (r.n === 3 && r.stacked && r.numbers && !r.carousel && r.compact) || JSON.stringify(r);
      });
      await check(`phone ${w}: setup addresses stay on one line, with room around sections and steps`, async () => {
        const r = await p.eval(`(() => {
          const q = s => document.querySelector(s), opt = q("#opt");
          opt.open = true;
          const urls = [...document.querySelectorAll("#steps p code")].filter(c => c.textContent.startsWith("http://127.0.0.1:"));
          const fit = urls.every(c => c.getClientRects().length === 1 && c.getBoundingClientRect().right <= innerWidth - 16);
          opt.open = false;
          return { fit, n: urls.length, gap: parseFloat(getComputedStyle(q("#steps")).rowGap),
            padded: ["#host","#how","#faq"].every(s => { const cs = getComputedStyle(q(s)); return parseFloat(cs.paddingTop) >= 36 && parseFloat(cs.paddingBottom) >= 36; }) };
        })()`);
        return (r.fit && r.n === 2 && r.padded && r.gap >= 20) || JSON.stringify(r);
      });
      await check(`phone ${w}: the theme controls are 44 px with room between them`, async () => {
        const r = await p.eval(`(() => { const bs = [...document.querySelectorAll(".y-tab, .y-m")].map(b => b.getBoundingClientRect()); return { minH: Math.round(Math.min(...bs.map(b => b.height))), over: bs.some((a, i) => bs.some((b, j) => i < j && a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1)) }; })()`);
        return (r.minH >= 44 && !r.over) || JSON.stringify(r);
      });
    };
    await phone(390, 844);
    await phone(360, 740);
    await p.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    // ---- Ask AI in the demo (prepared answers), the website link, and the Desktop | Phone view ----
    const reqs = [];
    p.sock.addEventListener("message", ev => { const m = JSON.parse(String(ev.data)); if (m.method === "Network.requestWillBeSent") reqs.push(m.params.request.url); });
    await p.send("Network.enable");
    const mouse = async (type, x, y) => p.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
    const demoAI = async (w, h, label) => {
      await p.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 });
      await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });   // answers appear at once
      for (const slug of ["garden", "books"]) {
        await p.goto(site + `demo/?ai=1#/${slug}`);
        await waitFor(() => p.eval("document.body.classList.contains('ai-open') && document.querySelectorAll('.demo-presets .ai-chip').length === 6"), { msg: "panel did not open from ?ai=1 in " + slug });
        await check(`${label} ${slug}: the panel shows the demo note, six preset questions of 44 px on phones, and fits the screen`, async () => {
          const r = await p.eval(`(() => ({ note: document.querySelector('.demo-note').textContent, labels: [...document.querySelectorAll('.demo-presets .ai-chip')].map(b => b.textContent), hs: [...document.querySelectorAll('.demo-presets .ai-chip')].map(b => Math.round(b.getBoundingClientRect().height)),
            sw: document.documentElement.scrollWidth, name: S.project.name, sr: document.querySelector('#ai-sr').getAttribute('aria-live'), btn: !document.querySelector('#ai-btn').hidden }))()`);
          const note = "Sample answers · No AI service is connected";
          if (r.note !== note) return "note: " + r.note;
          if (!await p.eval(`(() => {
            const q = s => document.querySelector(s), buttons = [...document.querySelectorAll(".demo-presets button")];
            const gap = buttons[0].getBoundingClientRect().top - q(".ai-empty h3").getBoundingClientRect().bottom;
            return !q("#ai-in, #ai .send") && gap > 0 && gap < 96 && buttons.every(b => {
              const r = b.getBoundingClientRect();
              return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && b.scrollWidth <= b.clientWidth;
            });
          })()`)) return "hidden, clipped or detached questions";
          if (r.labels[0] !== "Catch me up" || r.labels[1] !== "What's still open?" || r.labels[2] !== "When is the next meeting?" || !/^Summarise the /.test(r.labels[3]) || r.labels[4] !== "What's on the whiteboard?" || r.labels[5] !== "Draft a post for #general") return JSON.stringify(r.labels);
          if (slug === "garden" && r.labels[3] !== "Summarise the Garden plan") return r.labels[3];
          if (w < 500 && r.hs.some(x => x < 44)) return "chips " + r.hs;
          return (r.sw <= w && r.sr === "polite" && r.btn) || JSON.stringify(r);
        });
        for (let i = 0; i < 6; i++) {
          reqs.length = 0;
          await p.eval(`document.querySelectorAll('.demo-presets .ai-chip')[${i}].click()`);
          await waitFor(() => p.eval("!document.querySelector('#ai.demo-busy') && document.querySelectorAll('#ai .ai-a').length > " + i), { msg: "no answer " + i });
          await check(`${label} ${slug}: preset ${i + 1} answers from the exported data, with no network request`, async () => {
            const r = await p.eval(`(() => {
              const D = STATIC.p[P], a = [...document.querySelectorAll('#ai .ai-a')].pop().innerText, today = localISO();
              const open = D.todo.filter(t => !t.done), ev = D.calendar.filter(e => (e.end || e.start) >= today).sort((x, y) => (x.start + (x.time || "")).localeCompare(y.start + (y.time || ""))), next = ev.find(e => e.time) || ev[0];
              const ch = D.state.channels.filter(c => c.name !== 'claude-log' && D.messages[c.name].length), last = D.messages[ch[0].name].at(-1);
              const doc = D.state.docs.filter(d => !/^readme/i.test(d.path)).find(d => /plan/i.test(d.title)) || D.state.docs.filter(d => !/^readme/i.test(d.path))[0];
              const board = (D.board.match(/: "([^"]+)"/) || [])[1].replace(/\\*\\*/g, '');
              return { a, open: open[0].text, next: next.title, chan: ch.map(c => c.name), last: last.text.replace(/^Re: [^\\n]*\\n\\n/, '').split(/\\s+/).slice(0, 4).join(' '), doc: doc.title, board, steps: [...document.querySelectorAll('#ai .ai-a')].pop().querySelectorAll('.ai-step').length, post: [...document.querySelectorAll('#ai .demo-post .btn')].map(b => b.disabled), why: document.querySelector('#demo-post-why')?.textContent || '' };
            })()`);
            const A = r.a;
            const want = [
              () => r.chan.every(c => A.includes("Read #" + c)) && A.indexOf("Read #" + r.chan[0]) < A.indexOf("Catch-up") && A.includes(r.last),
              () => A.includes(r.open) && /Waiting on a decision/.test(A),
              () => A.includes(r.next) && /Next meeting/.test(A) && /\d/.test(A),
              () => A.includes(r.doc) && A.includes("Read docs/"),
              () => A.includes(r.board) || /Still open on the board|The whiteboard/.test(A),
              () => /#general/.test(A) && A.includes("Read #general") && r.post.length === 1 && r.post[0] === true && r.why === "Read-only demo: in your own Multaqa, Claude would post this as 'Claude (your session)'.",
            ][i];
            if (r.steps < 1) return "no tool steps shown";
            if (reqs.length) return "network: " + reqs.join(", ");
            return want() || JSON.stringify({ i, A: A.slice(0, 300), ...r, a: undefined });
          });
        }
        await check(`${label} ${slug}: all answers keep the question list in place of free text`, async () => {
          return await p.eval(`!document.querySelector("#ai textarea, #ai .send") &&
            document.querySelectorAll(".demo-presets button:not([aria-disabled])").length === 6 &&
            document.querySelectorAll("#ai .ai-a").length === 6`) || "unexpected composer or missing questions";
        });
        await check(`${label} ${slug}: no console errors`, () => p.errors.length === 0 || p.errors.join(" | "));
        p.errors.length = 0;
      }
    };
    await demoAI(1440, 900, "Ask AI 1440");
    await demoAI(390, 844, "Ask AI 390");
    await demoAI(360, 740, "Ask AI 360");
    await p.send("Emulation.setEmulatedMedia", { features: [] });
    await p.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await check("Ask AI: tool steps come first, then the answer types out (normal motion)", async () => {
      await p.goto("about:blank");
      await p.goto(site + "demo/#/garden");
      await waitFor(() => p.eval("!document.querySelector('#ai-btn').hidden && !!document.querySelector('#side a')"), { msg: "no Ask AI button" });
      await p.eval("document.querySelector('#ai-btn').click()");
      await waitFor(() => p.eval("document.body.classList.contains('ai-open')"), { msg: "the button did not open the panel" });
      await p.eval("document.querySelectorAll('.demo-presets .ai-chip')[0].click()");
      await waitFor(() => p.eval("document.querySelectorAll('#ai .ai-step').length >= 1 && !document.querySelector('#ai .ai-text')"), { timeout: 3000, msg: "steps did not come first" });
      await waitFor(() => p.eval("document.querySelector('#ai .ai-text.typing')"), { timeout: 5000, msg: "no typing" });
      await waitFor(() => p.eval("!document.querySelector('#ai.demo-busy')"), { timeout: 15000, msg: "never finished" });
      return (await p.eval("document.querySelector('#ai-sr').textContent")).startsWith("Answer:") || "the answer was not announced";
    });
    await check("the website: \"Try Ask AI in the demo\" opens the demo with the panel open", async () => {
      await p.goto(site);
      const l = await p.eval("(() => { const a = document.querySelector('.ai-try a'); return { href: a.getAttribute('href'), t: a.target, text: a.textContent.trim() }; })()");
      if (!/^Try Ask AI in the demo/.test(l.text) || l.t !== "_blank") return JSON.stringify(l);
      await p.goto(site + l.href);
      await waitFor(() => p.eval("document.body.classList.contains('ai-open') && !!document.querySelector('.demo-presets')"), { msg: "panel not open" });
      return true;
    });
    await check("live mode is unchanged by the mock: no mock panel in a live page", async () => (await p.eval("typeof DEMO_AI !== 'undefined' && DEMO_AI === true")) || "not in the demo");

    // phone view on the website
    const phoneView = async () => {
      await p.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
      await p.goto(site);
      await p.eval("sessionStorage.clear()");
      await waitFor(() => p.eval(`!!(${FR}.document && ${FR}.document.querySelector('#main') && ${FR}.document.querySelector('#side a'))`), { msg: "demo app did not render" });
      await p.eval("document.querySelector('#app').scrollIntoView()");
      await check("Desktop | Phone toggle: 44 px, a group of two buttons, Desktop pressed first", async () => {
        const r = await p.eval("(() => ({ hs: [...document.querySelectorAll('#view-toggle button')].map(b => b.offsetHeight), d: document.querySelector('#view-desktop').getAttribute('aria-pressed'), role: document.querySelector('#view-toggle').getAttribute('role') }))()");
        return (r.hs.length === 2 && r.hs.every(h => h >= 44) && r.d === "true" && r.role === "group") || JSON.stringify(r);
      });
      await p.eval("document.querySelector('#view-phone').click()");
      await check("Phone view: the demo sits in a phone-sized frame and the app reports its phone layout; remembered; hint shown once", async () => {
        await sleep(700);
        const r = await p.eval(`(() => ({ w: Math.round(document.querySelector('#demo').getBoundingClientRect().width), h: Math.round(document.querySelector('#demo').getBoundingClientRect().height), iw: ${FR}.innerWidth, phone: ${FR}.matchMedia('(max-width: 760px)').matches, cls: document.querySelector('#wbody').classList.contains('phone-view'),
          mem: sessionStorage.getItem('multaqa-site-view'), hint: !document.querySelector('#phone-hint').hidden, ht: document.querySelector('#phone-hint').textContent, p: document.querySelector('#view-phone').getAttribute('aria-pressed'), vh: innerHeight }))()`);
        return (r.cls && r.iw === 390 && r.phone && r.w >= 400 && r.w <= 420 && r.h <= 830 && r.h <= r.vh && r.mem === "phone" && r.hint && /Drag right for the menu/.test(r.ht) && r.p === "true") || JSON.stringify(r);
      });
      await check("Phone view: a mouse drag opens the menu, a drag back closes it, a drag the other way opens Ask AI", async () => {
        await p.eval("document.querySelector('#demo').scrollIntoView({ block: 'center' })");
        await sleep(1200);   // the page scrolls smoothly
        const bx = await p.eval("(() => { const r = document.querySelector('#demo').getBoundingClientRect(); return { x: r.left + 12, y: r.top + 28 + 300 }; })()");
        const cls = () => p.eval(`${FR}.document.body.className`);
        const drag = async (from, to) => {
          await mouse("mouseMoved", bx.x + from, bx.y); await mouse("mousePressed", bx.x + from, bx.y);
          for (let k = 1; k <= 8; k++) await mouse("mouseMoved", bx.x + from + (to - from) * k / 8, bx.y + 1);
          await mouse("mouseReleased", bx.x + to, bx.y + 1); await sleep(600);
        };
        await drag(4, 220);
        if (!/nav-open/.test(await cls())) return "left-edge drag did not open the menu: " + await cls();
        await drag(340, 60);
        if (/nav-open/.test(await cls())) return "drag back did not close the menu";
        await drag(340, 60);
        if (!/ai-open/.test(await cls())) return "drag left did not open Ask AI: " + await cls();
        await drag(60, 340);
        return !/ai-open/.test(await cls()) || "drag right did not close Ask AI";
      });
      await check("Phone view: the hint goes away once the app is touched, and does not come back this visit", async () => {
        await p.eval("document.querySelector('#view-desktop').click()");
        await p.eval("document.querySelector('#view-phone').click()");
        return (await p.eval("document.querySelector('#phone-hint').hidden")) || "the hint came back";
      });
      await check("Phone view: the chapters still drive the app, and Desktop restores the full width", async () => {
        await p.eval("document.querySelector('.chap[data-ch=\"2\"]').click()");
        await waitFor(() => p.eval(`${FR}.location.hash === '#/garden/todo'`), { timeout: 8000, msg: "the Tasks chapter did not navigate" });
        await p.eval("document.querySelector('#view-desktop').click()");
        await sleep(300);
        const r = await p.eval(`({ w: Math.round(document.querySelector('#demo').getBoundingClientRect().width), body: Math.round(document.querySelector('#wbody').getBoundingClientRect().width), mem: sessionStorage.getItem('multaqa-site-view'), link: !!document.querySelector('.window-open[href="demo/"]') && document.querySelectorAll('#app a[href="demo/"]').length === 1 })`);
        return (r.w === r.body && r.mem === "desktop" && r.link) || JSON.stringify(r);
      });
    };
    await phoneView();
    await p.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await p.goto(site);
    await check("the Desktop | Phone toggle is hidden on a phone", async () => (await p.eval("getComputedStyle(document.querySelector('#view-toggle')).display")) === "none" || "visible");

    // reduced motion: everything shows its finished state at once
    await p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    for (const [w, h] of [[1440, 900], [390, 844]]) {
      await p.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: w < 500 });
      await p.goto(site);
      await check(`reduced motion at ${w}: finished states at once`, async () => {
        const r = await p.eval(`(() => { const q = s => document.querySelector(s); return {
          hero: q('#stage').dataset.step, ai: true, post: +getComputedStyle(q('.v-ai .m-a')).opacity,
          yours: q('.v-yours').classList.contains('play') && q('.y-tab[aria-pressed=true]').dataset.p === 'Emerald', git: +getComputedStyle(q('.g-sync-b')).opacity,
          phone: +getComputedStyle(q('.ph-allow .no')).opacity, pc: +getComputedStyle(q('.pc-out')).opacity, flat: getComputedStyle(q('.window-wrap')).transform === 'none',
          flip: q('#flip-w').textContent, mini: +getComputedStyle(q('.mini')).opacity, chaos: +getComputedStyle(q('.win')).opacity, caps: /^After/.test(q('#stage-cap').textContent), tl: q('#tl-fill').style.getPropertyValue('--f') }; })()`);
        return (r.hero === "4" && r.ai && r.post === 1 && r.yours && r.git === 1 && r.phone === 1 && r.pc === 1 && r.flat && r.flip === "One place. Yours." && r.mini === 1 && r.chaos === 0 && r.caps && +r.tl === 1) || JSON.stringify(r);
      });
    }
    await p.send("Emulation.setEmulatedMedia", { features: [] });
  } finally {
    for (const pr of procs) { try { process.kill(-pr.pid, "SIGKILL"); } catch { try { pr.kill("SIGKILL"); } catch { /* gone */ } } }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}
main().catch(e => { console.error(e); process.exit(1); });
