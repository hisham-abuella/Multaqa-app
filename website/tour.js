// Multaqa website: the guided tour and the chapter list. They drive the real app (read-only copy in demo/, same
// origin) inside the window: an animated cursor "clicks" the sidebar, the app changes view, and a hand-drawn ring
// marks the small thing the caption talks about. The tour follows the same seven chapters as the buttons.
// Play / Pause / Resume, Next and Stop work with mouse and keyboard;
// Escape stops; touching the app clears the cursor and ring and pauses; leaving the screen pauses.
//
// Every step runs under a "generation" number. Pause, Stop, Next, a chapter click and a new start all bump it, and
// every await below checks it before touching the page, so an old step can never draw, navigate or fetch after it
// was cancelled.
"use strict";
(() => {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const $ = s => document.querySelector(s);
  const STEP_MS = 4000;                       // one tour stop, from the moment it starts to the moment the next one does
  const RING_MAX_W = 420, RING_MAX_H = 260;   // bigger things are pointed at with the cursor only

  // The seven chapters. sel: the small thing to point at (text: only the text inside it); prep: put the app in the state the chapter expects
  const CH = [
    { hash: "#/garden/home", sel: () => q("#main .hero .when"), text: true },
    { hash: "#/garden/c/general", sel: () => q("#main article.msg.reply .meta"), text: true },
    { hash: "#/garden/todo", prep: () => clickIf("#main .tabs button", /^Open/), sel: () => [...doc().querySelectorAll("#main .task-group")].find(g => /^Decide/.test(g.textContent.trim()))?.querySelector("h2"), text: true },
    { hash: "#/garden/cal", prep: () => clickIf("#main .seg button", /^Month$/), sel: () => q("#main .cal-ev") },
    { hash: "#/garden/doc/plan.md", sel: () => q("#main .md h1, #main .md h2"), text: true },
    { hash: "#/garden/board", sel: boardNote },
    { hash: "#/", sel: () => q("#main .home-card h2"), text: true },
  ];
  // the board's open question; in a small window it starts out of view, so show the whole board once
  function boardNote() {
    const n = q("#main .sb-sticky.yellow"), v = n && n.closest(".sb-view");
    if (n && v && !inView(n) && !v.dataset.fitted) { v.dataset.fitted = "1"; q("#main .sb-fit")?.click(); }
    return n;
  }

  const ui = {};
  // mode: "idle", "tour" (the timed tour) or "manual" (a chapter was picked: it drives the app there and waits)
  let mode = "idle", ci = 0, gen = 0, timer = 0, paused = false, resizeT = 0, visible = true;
  const hooked = new WeakSet();

  function doc() { try { return ui.frame.contentDocument; } catch { return null; } }
  function win() { return ui.frame.contentWindow; }
  function q(sel) { try { return doc().querySelector(sel); } catch { return null; } }
  // resolves true when the step is still current after the wait
  const sleep = (ms, my) => new Promise(r => setTimeout(() => r(my === gen), reduced.matches ? Math.min(ms, 150) : ms));
  const nap = ms => new Promise(r => setTimeout(r, ms));

  // really on screen in the app: has a size, is not hidden, and is what you'd hit at its centre (not scrolled out, not under another pane)
  function inView(el) {
    try {
      if (!el || !el.isConnected) return false;
      const r = el.getBoundingClientRect(), w = win();
      if (r.width <= 0 || r.height <= 0) return false;
      if (w.getComputedStyle(el).visibility === "hidden") return false;
      const cx = Math.min(Math.max(r.left + r.width / 2, 1), w.innerWidth - 1), cy = Math.min(Math.max(r.top + Math.min(r.height / 2, 12), 1), w.innerHeight - 1);
      if (r.right < 0 || r.bottom < 0 || r.left > w.innerWidth || r.top > w.innerHeight) return false;
      const hit = doc().elementFromPoint(cx, cy);
      return !!hit && (el.contains(hit) || hit.contains(el));
    } catch { return false; }
  }
  function clickIf(sel, re) {   // reset a remembered choice: press the button the step expects, unless it is already on
    const b = [...doc().querySelectorAll(sel)].find(x => re.test(x.textContent.trim()));
    if (b && b.getAttribute("aria-pressed") !== "true" && b.getAttribute("aria-selected") !== "true") { b.click(); return true; }
    return false;
  }

  // the app has really drawn a page: the sidebar has links, and the main area is neither empty, loading, nor an error
  function rendered() {
    const d = doc();
    if (!d) return false;
    const main = d.querySelector("#main");
    if (!main || !d.querySelector("#side a, #rail a")) return false;
    const t = main.textContent.trim();
    return t.length > 20 && !/^(Loading|Couldn't load this|Something went wrong)/.test(t.slice(0, 40));
  }
  async function ready(my) {
    for (let n = 0; n < 100; n++) {
      if (my !== gen) return false;
      if (rendered()) return true;
      await nap(100);
    }
    return false;
  }

  // positions inside the window body (the iframe is not scaled, so app pixels are page pixels)
  function boxOf(el, text) {   // works for elements in the app (inside the iframe) and in the tour layer
    let r;
    if (text) { const g = el.ownerDocument.createRange(); g.selectNodeContents(el); r = g.getBoundingClientRect(); }   // only where the words are
    else r = el.getBoundingClientRect();
    const b = ui.body.getBoundingClientRect();
    const f = el.ownerDocument === document ? { left: 0, top: 0 } : ui.frame.getBoundingClientRect();
    return { x: r.left + f.left - b.left, y: r.top + f.top - b.top, w: r.width, h: r.height };
  }
  function moveCursor(x, y) {
    ui.cursor.classList.add("on");
    ui.cursor.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }
  async function click(my) {
    ui.cursor.classList.remove("click"); void ui.cursor.offsetWidth; ui.cursor.classList.add("click");
    return sleep(320, my);
  }
  function hideRing() { ui.ring.classList.remove("on"); }
  function ring(r) {   // a loose, hand-drawn loop around r that overshoots where it started
    const pad = Math.max(8, Math.min(18, r.h * .5));
    const bw = ui.body.clientWidth, bh = ui.body.clientHeight;
    const x = Math.max(4, r.x - pad), y = Math.max(4, r.y - pad);
    const w = Math.max(24, Math.min(bw - 8 - x, r.w + pad * 2)), h = Math.max(20, Math.min(bh - 8 - y, r.h + pad * 2));
    const s = ui.ring;
    s.style.left = x + "px"; s.style.top = y + "px"; s.style.width = w + "px"; s.style.height = h + "px";
    s.setAttribute("viewBox", `0 0 ${w} ${h}`);
    const p = (fx, fy) => `${(fx * w).toFixed(1)} ${(fy * h).toFixed(1)}`;
    const d = `M ${p(.62, .03)} C ${p(.34, -.04)} ${p(.02, .1)} ${p(.01, .48)} C ${p(0, .92)} ${p(.36, 1.02)} ${p(.62, .98)}`
      + ` C ${p(.94, .94)} ${p(1.01, .62)} ${p(.98, .34)} C ${p(.95, .08)} ${p(.7, -.01)} ${p(.4, .06)}`;
    for (const path of s.querySelectorAll("path")) { path.setAttribute("d", d); path.setAttribute("pathLength", "1"); }
    s.classList.remove("on"); void s.getBoundingClientRect(); s.classList.add("on");
  }

  // bring the target into the app's own scroll area (scrollIntoView would scroll this page too)
  function centre(el) {
    for (let p = el.parentElement; p && p !== doc().body; p = p.parentElement) {
      const oy = win().getComputedStyle(p).overflowY;
      if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) {
        const pr = p.getBoundingClientRect(), tr = el.getBoundingClientRect();
        p.scrollTop += (tr.top - pr.top) - Math.max(16, (pr.height - tr.height) / 2);
        return;
      }
    }
  }

  // put the cursor on a target and, when it is small, ring it
  function point(target, s) {
    const r = boxOf(target, s.text);
    moveCursor(Math.min(r.x + r.w - 6, r.x + Math.min(r.w * .6, 220)), r.y + Math.min(r.h - 2, Math.max(10, r.h * .6)));
    return r;
  }
  const ringable = r => r.w > 0 && r.h > 0 && r.w < RING_MAX_W && r.h < RING_MAX_H;

  // Desktop | Phone: the same live demo, either full width or in a phone-sized frame (the app draws its phone layout below
  // 760 px). The choice is kept for this visit (sessionStorage, which may be blocked). Real phones never see the toggle.
  const wide = matchMedia("(min-width: 761px)");
  let phoneHintTimer = 0;
  function remembered() { try { return sessionStorage.getItem("multaqa-site-view") === "phone"; } catch { return false; } }
  function dismissHint() { clearTimeout(phoneHintTimer); if (ui.hint) ui.hint.hidden = true; }
  function setView(phone, save) {
    const on = phone && wide.matches;
    ui.body.classList.toggle("phone-view", on);
    ui.vDesktop.setAttribute("aria-pressed", String(!on));
    ui.vPhone.setAttribute("aria-pressed", String(on));
    if (save) { try { sessionStorage.setItem("multaqa-site-view", phone ? "phone" : "desktop"); } catch { /* blocked: not remembered */ } }
    if (!on) dismissHint();
    else if (save && ui.hint) {   // the gestures hint: once per visit
      let told = false;
      try { told = sessionStorage.getItem("multaqa-site-hint") === "1"; sessionStorage.setItem("multaqa-site-hint", "1"); } catch { /* blocked: shown each time */ }
      if (!told) { ui.hint.hidden = false; clearTimeout(phoneHintTimer); phoneHintTimer = setTimeout(dismissHint, 9000); }
    }
    if (save) { hideRing(); setTimeout(refreshGeometry, 400); }
  }

  function chapterEdges() {
    const row = ui.chapters;
    row.classList.toggle("more-left", row.scrollLeft > 0);
    row.classList.toggle("more-right", row.scrollLeft + row.clientWidth < row.scrollWidth - 1);
  }
  function syncChapters() {
    [...ui.chapters.querySelectorAll(".chap")].forEach((b, k) => { if (k === ci) b.setAttribute("aria-current", "step"); else b.removeAttribute("aria-current"); });
    const current = ui.chapters.querySelector('[aria-current="step"]');
    if (current && ui.chapters.scrollWidth > ui.chapters.clientWidth) {
      const row = ui.chapters.getBoundingClientRect(), b = current.getBoundingClientRect();
      if (b.left < row.left || b.right > row.right) ui.chapters.scrollLeft += b.left - row.left - (row.width - b.width) / 2;
    }
    ui.chapN.textContent = `${ci + 1} of ${CH.length}`;
  }
  function setCap(text) { ui.bar.hidden = !text; ui.cap.textContent = text || ""; }
  function clearOverlay() { hideRing(); ui.cursor.classList.remove("on"); }

  // go to chapter n: cursor to the sidebar link, click, point at the thing; the caption appears once it is there.
  // In the tour, the next stop is scheduled so that stops start STEP_MS apart.
  async function go(n) {
    const my = ++gen, t0 = performance.now();
    clearTimeout(timer);
    ci = n;
    ui.fail.hidden = true;
    syncChapters(); syncButtons();
    hideRing();
    ui.cap.textContent = "";
    if (!(await ready(my))) { if (my === gen) fail(); return; }
    const s = CH[ci];
    if (win().location.hash !== s.hash) {
      const link = [...doc().querySelectorAll("#side a, #rail a")].find(a => a.getAttribute("href") === s.hash && inView(a));
      if (link) {
        const r = boxOf(link);
        moveCursor(r.x + Math.min(40, r.w / 2), r.y + r.h / 2);
        if (!await sleep(560, my)) return;
        if (!await click(my)) return;
      } else ui.cursor.classList.remove("on");
      const loc = win().location;
      loc.replace(loc.href.split("#")[0] + s.hash);
      if (!await sleep(350, my)) return;
    }
    if (s.prep) { try { if (s.prep()) { if (!await sleep(250, my)) return; } } catch { /* the chapter still tries */ } }
    let target = null;
    for (let tries = 0; tries < 12 && !target; tries++) {   // the page may still be drawing
      const t = s.sel(); if (t && (centre(t), inView(t))) target = t;
      if (my !== gen) return;
      if (!target) await nap(200);
    }
    if (my !== gen) return;
    if (target) {
      await nap(60); if (my !== gen) return;
      const r = point(target, s);
      if (!await sleep(450, my)) return;
      if (ringable(r)) ring(boxOf(target, s.text)); else hideRing();
    }
    const button = ui.chapters.querySelector('[aria-current="step"]');
    setCap(button.querySelector(".ch-t").textContent + " — " + button.querySelector(".ch-d").textContent);
    if (mode === "tour" && !paused) schedule(my, Math.max(400, STEP_MS - (performance.now() - t0)));
  }
  function schedule(my, ms) {
    clearTimeout(timer);
    timer = setTimeout(() => { if (my === gen) next(); }, ms);
  }
  function fail() {   // the app never drew a page: say so, and offer another try
    mode = "idle"; paused = false;
    clearOverlay();
    ui.fail.hidden = false;
    syncButtons();
    setCap("The demo didn't load. Try again, or open the full demo.");
  }

  function syncButtons() {
    const running = mode === "tour";
    ui.start.hidden = running;
    ui.explore.hidden = running || !ui.fail.hidden;
    ui.pause.hidden = ui.next.hidden = ui.skip.hidden = !running;
    ui.pause.textContent = paused ? "Resume" : "Pause";
    ui.chapN.parentElement.hidden = running;
    ui.next.textContent = ci === CH.length - 1 ? "Finish" : "Next";
    ui.count.textContent = running ? ui.chapN.textContent : "";
  }
  function reveal() {   // the whole window on screen, with the least scrolling
    // Keep room below the phone preview for the caption.
    const target = wide.matches ? ui.body : ui.side;
    target.scrollIntoView({ block: wide.matches ? "nearest" : "start", behavior: reduced.matches ? "instant" : "smooth" });
  }
  function exploring(on) {   // phones: the app only takes touches after "Tap to explore"
    ui.frame.inert = !wide.matches && !on;
    ui.wrap.classList.toggle("exploring", on);
    ui.explore.setAttribute("aria-pressed", String(on));
    ui.explore.textContent = on ? "Done" : "Tap to explore";
  }
  function start() {
    if (mode === "tour") return;
    if (ui.frame.getAttribute("loading") === "lazy") ui.frame.removeAttribute("loading");
    const from = document.activeElement;   // Play disappears: keep the keyboard on the tour's buttons
    exploring(false);
    mode = "tour"; paused = false;
    reveal();
    go(0);
    if (from === ui.start) ui.pause.focus({ preventScroll: true });
  }
  function chapter(n) {   // a chapter button: drive the app there and stay there (no tour, no timer)
    if (ui.frame.getAttribute("loading") === "lazy") ui.frame.removeAttribute("loading");
    reveal();
    mode = "manual"; paused = false;
    go(n);
  }
  function pause(on = !paused) {
    if (mode !== "tour") return;
    paused = on;
    if (on) { gen++; clearTimeout(timer); }   // whatever was in flight is dropped
    syncButtons();
    if (!on) go(ci);   // resume deliberately: the current stop again, then on
  }
  function next() {
    if (mode !== "tour") return;
    if (ci < CH.length - 1) go(ci + 1); else stop(true);
  }
  function stop(finished) {
    if (mode !== "tour") return;
    const hadFocus = ui.side.contains(document.activeElement) || document.activeElement === document.body;
    gen++; clearTimeout(timer);
    mode = "idle"; paused = false;
    clearOverlay();
    ui.fail.hidden = true;
    syncButtons();
    setCap(finished ? "Tour complete. Pick a chapter or play again." : "Tour stopped. Pick a chapter or play again.");
    if (hadFocus) ui.start.focus({ preventScroll: true });
  }

  // touching the app yourself clears the cursor and ring at once and pauses the tour; Escape inside the app stops it
  function hookFrame() {
    const d = doc();
    if (!d || hooked.has(d)) return;
    hooked.add(d);
    const touched = () => { dismissHint(); clearOverlay(); if (mode === "tour" && !paused) pause(true); };
    d.addEventListener("pointerdown", touched, true);
    d.addEventListener("keydown", e => {
      if (e.key === "Escape" && mode === "tour") stop(false);
      else if (e.key === "Escape" && !wide.matches && !e.defaultPrevented) { exploring(false); ui.explore.focus(); }
      else touched();
    });
  }
  // the page changed size: put the ring and the board back on their targets (whatever the tour is doing)
  function refreshGeometry() {
    if (!ui.ring.classList.contains("on")) return;
    const t = CH[ci].sel();
    if (t && inView(t)) { const r = boxOf(t, CH[ci].text); if (ringable(r)) ring(r); }
  }

  document.addEventListener("DOMContentLoaded", () => {
    Object.assign(ui, {
      frame: $("#demo"), body: $("#wbody"), cursor: $("#tour-cursor"), ring: $("#tour-ring"), fail: $("#tour-fail"),
      cap: $("#tour-cap"), bar: $("#tour-bar"), count: $("#tour-count"), side: $("#tour-controls"), chapters: $("#chapters"), chapN: $("#chap-n"),
      vDesktop: $("#view-desktop"), vPhone: $("#view-phone"), hint: $("#phone-hint"),
      start: $("#tour-start"), pause: $("#tour-pause"), next: $("#tour-next"), skip: $("#tour-skip"), explore: $("#explore"), wrap: $(".window-wrap"),
    });
    if (!ui.frame) return;
    syncButtons();
    ui.start.addEventListener("click", () => start());
    ui.pause.addEventListener("click", () => pause());
    ui.next.addEventListener("click", next);
    ui.skip.addEventListener("click", () => stop(false));
    ui.explore.addEventListener("click", () => {
      const on = !ui.wrap.classList.contains("exploring");
      if (on) { gen++; clearOverlay(); setCap(""); }
      exploring(on);
    });
    $("#tour-retry").addEventListener("click", () => {
      ui.fail.hidden = true;
      try { win().location.reload(); } catch { ui.frame.src = ui.frame.src; }
      start();
      ui.pause.focus({ preventScroll: true });
    });
    const chapterSize = new ResizeObserver(chapterEdges);
    chapterSize.observe(ui.chapters);
    for (const item of ui.chapters.children) chapterSize.observe(item);
    ui.chapters.addEventListener("scroll", chapterEdges);
    ui.chapters.addEventListener("click", e => { const b = e.target.closest(".chap"); if (b) chapter(+b.dataset.ch); });
    document.addEventListener("keydown", e => { if (e.key === "Escape" && mode === "tour") stop(false); });
    ui.vDesktop.addEventListener("click", () => setView(false, true));
    ui.vPhone.addEventListener("click", () => setView(true, true));
    function resizeView() { setView(remembered(), false); exploring(false); syncChapters(); }
    resizeView();
    wide.addEventListener("change", resizeView);
    ui.frame.addEventListener("load", hookFrame);
    hookFrame();   // the frame may have finished loading before this ran
    // the tour waits while its window is off screen
    if ("IntersectionObserver" in window) new IntersectionObserver(([e]) => {
      const was = visible; visible = e.isIntersecting;
      if (was && !visible && mode === "tour" && !paused) pause(true);
    }, { threshold: 0 }).observe(ui.body);
    addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(refreshGeometry, 150); });
  });

  window.MultaqaTour = { start, stop: () => stop(false), pause, chapter };
})();
