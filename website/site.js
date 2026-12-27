// Multaqa website: the hero's 4.2-second story, scroll-started vignettes, theme controls, tabs and copy buttons. No libraries.
"use strict";
document.documentElement.classList.add("js");   // runs in <head>: hidden start states apply before the first paint

const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const wait = ms => new Promise(r => setTimeout(r, ms));
const THRESHOLDS = [0, .1, .2, .3, .4, .45, .5, .6, .8, 1];
// seen enough? intersectionRatio is a share of the element; a tall element can never reach it, so it also counts
// when it fills as much of the screen as the share asks for.
const seen = (e, min) => e.isIntersecting && (e.intersectionRatio >= min || e.intersectionRect.height >= innerHeight * min);

document.addEventListener("DOMContentLoaded", () => {
  hero();
  vignettes();
  themeControls();
  pill();
  menu();
  scrollFx();
  tabs();
  copyButtons();
  guideButtons();
  hostCards();
  details();
  reduced.addEventListener("change", () => { if (reduced.matches) settleAll(); });
});

// ---------- hero: five chat apps and a price tag, struck through, pulled into the doorway; a populated window grows out of it ----------
// One run is 4.2 s on a clock that stands still while the stage is off screen:
//   0 - 1.5 s    the clutter: three windows at once, two more, two messages, the unread count climbs, the price tag
//   1.5 - 2.4 s  the turn: one gold stroke, the arch, everything pulled into it
//   2.4 - 3.1 s  the window, already full, grows out of the arch
//   3.1 - 4.2 s  the reply lands, a task is ticked, the tag settles on "No per-seat fees"
// data-step on the stage: 0 empty, 1 the clutter, 2 the turn, 3 the window grows and plays out, 4 rest (the same look as 3).
// Before = step 1 held still. After = 2, 3, 4 played in turn. Every click or restart bumps a token, so an older run stops.
const heroState = { token: 0, off: false, t: 0 };
const FLIP = "Which chat was that in?", FLIP_END = "One place. Yours.";
const UNREAD = ["3", "12", "47", "99+"], UNREAD_AT = [0, 400, 800, 1200];
const MARK = { turn: 1500, reveal: 2400, rest: 4200 };
const CAPTION = { before: "Before: five chat apps, and a fee for every member.", after: "After: one meeting place you own." };
function setHero(step, still) {
  const st = $("#stage");
  st.dataset.step = String(step);
  st.toggleAttribute("data-still", !!still);
  const after = step >= 2;
  $("#ba-before").setAttribute("aria-pressed", String(!after));
  $("#ba-after").setAttribute("aria-pressed", String(after));
  $("#stage-cap").textContent = after ? CAPTION.after : CAPTION.before;
}
// the hero's own clock: advances only while the stage is on screen
function tickClock() {
  let last = performance.now();
  setInterval(() => { const n = performance.now(); if (!heroState.off) heroState.t += n - last; last = n; }, 20);
}
async function until(ms, token) {   // resolves true when the clock has reached ms and this run is still the current one
  while (heroState.t < ms) { await wait(16); if (token !== heroState.token) return false; }
  return token === heroState.token;
}
function flipSet(text, final) {
  const w = $("#flip-w");
  w.classList.remove("in"); void w.offsetWidth;
  w.textContent = text;
  if (!reduced.matches) w.classList.add("in");
  $("#flip").classList.toggle("final", !!final);
}
function setUnread(k) {
  const el = $(".unread-n");
  if (el.textContent === UNREAD[k]) return;
  el.textContent = UNREAD[k];
  el.classList.remove("tick"); void el.offsetWidth; el.classList.add("tick");
}
async function playHero(token, from) {   // from: 0 (the whole story) or MARK.turn (after Before: just the turn)
  const live = () => token === heroState.token;
  heroState.t = from;
  if (from === 0) {
    setHero(1); setUnread(0); flipSet(FLIP);
    for (let k = 1; k < UNREAD.length; k++) { if (!await until(UNREAD_AT[k], token)) return; setUnread(k); }
  }
  if (!await until(MARK.turn, token)) return;
  setHero(2);
  if (!await until(MARK.reveal, token)) return;
  setHero(3); flipSet(FLIP_END, true);
  if (!await until(MARK.rest, token)) return;
  if (live()) setHero(4);
}
function heroTo(target) {   // "before", "after" or "replay"
  const token = ++heroState.token, st = $("#stage");
  if (reduced.matches) { setHero(target === "before" ? 1 : 4); setUnread(3); flipSet(target === "before" ? FLIP : FLIP_END, target !== "before"); return; }
  if (target === "before") { setHero(0); void st.offsetWidth; setHero(1, true); setUnread(3); flipSet(FLIP); return; }
  if (target === "after" && st.dataset.step === "1") { playHero(token, MARK.turn); return; }
  if (target === "after" && st.dataset.step === "4") return;
  setHero(0); void st.offsetWidth;   // replay (or After from a half-played run): the whole story again
  playHero(token, 0);
}
async function hero() {
  const st = $("#stage");
  if (!st) return;
  $("#ba-before").addEventListener("click", () => heroTo("before"));
  $("#ba-after").addEventListener("click", () => heroTo("after"));
  $("#replay").addEventListener("click", () => heroTo("replay"));
  if (reduced.matches) { setHero(4); return; }
  setHero(0);
  tickClock();
  // start when the stage is on screen; pause when it is not
  if ("IntersectionObserver" in window) {
    await new Promise(res => {
      const io = new IntersectionObserver(es => { if (es.some(e => seen(e, .45))) { io.disconnect(); res(); } }, { threshold: THRESHOLDS });
      io.observe(st);
    });
    new IntersectionObserver(([e]) => { heroState.off = !e.isIntersecting; st.classList.toggle("paused", heroState.off); }, { threshold: 0 }).observe(st);
  }
  if (st.dataset.step !== "0") return;   // a button was pressed while waiting
  playHero(++heroState.token, 0);
}

// ---------- vignettes: each plays once, when it scrolls into view ----------
const shows = new Map();   // element -> token of its running show
function vignettes() {
  const els = $$("[data-anim]");
  if (reduced.matches || !("IntersectionObserver" in window)) { els.forEach(settle); return; }
  const io = new IntersectionObserver(entries => {
    for (const e of entries) if (seen(e, .4)) { io.unobserve(e.target); start(e.target); }
  }, { threshold: THRESHOLDS });
  els.forEach(el => io.observe(el));
}
function start(el) {
  el.classList.add("play");
  const token = (shows.get(el) || 0) + 1;
  shows.set(el, token);
  if (el.classList.contains("v-yours")) themeShow(el, () => shows.get(el) === token && !reduced.matches);
}
function settle(el) {   // the resting state of a vignette; also what a change to "reduce motion" jumps to
  shows.set(el, (shows.get(el) || 0) + 1);   // stops its running show
  el.classList.add("play");
  if (el.classList.contains("v-yours")) { setPreset(el, "Emerald"); setMode(el, false); }
}
function settleAll() {
  heroState.token++; setHero(4); setUnread(3); flipSet(FLIP_END, true);
  $$("[data-anim]").forEach(settle);
}

// Make it yours: the app's own colour presets and light or dark. The visitor drives it; one short demo plays the first
// time it scrolls into view (Ocean, Plum, back to Emerald) and stops for good at the first touch or key.
const PRESETS = {
  Emerald: ["#124a33", "#1f7a54", "#c99a2e"], Ocean: ["#0f3b57", "#1c7aa8", "#f2b544"], Plum: ["#3f1d3a", "#8a3f7f", "#e8a33d"],
  Night: ["#1c2230", "#3b6fd8", "#e0a93b"],
};
function setPreset(el, name) {
  const [side, act, acc] = PRESETS[name];
  el.style.setProperty("--side", side); el.style.setProperty("--act", act); el.style.setProperty("--acc", acc);
  $$(".y-tab", el).forEach(b => b.setAttribute("aria-pressed", String(b.dataset.p === name)));
  el.dataset.preset = name;
}
function setMode(el, dark) {
  el.classList.toggle("dark", dark);
  $$(".y-m", el).forEach(b => b.setAttribute("aria-pressed", String((b.dataset.m === "dark") === dark)));
}
const themeSay = el => { $(".y-pname", el).textContent = `${el.dataset.preset || "Emerald"}, ${el.classList.contains("dark") ? "dark" : "light"}`; };
async function themeShow(el, live) {
  for (const name of ["Ocean", "Plum", "Emerald"]) { await wait(name === "Ocean" ? 900 : 1100); if (!live()) return; setPreset(el, name); }
}
function themeControls() {
  const el = $(".v-yours");
  if (!el) return;
  const mine = () => shows.set(el, (shows.get(el) || 0) + 1);   // a touch or a key ends the demo for good
  el.addEventListener("pointerdown", mine); el.addEventListener("keydown", mine);
  $$(".y-tab", el).forEach(b => b.addEventListener("click", () => { mine(); el.classList.add("play"); setPreset(el, b.dataset.p); themeSay(el); }));
  $$(".y-m", el).forEach(b => b.addEventListener("click", () => { mine(); setMode(el, b.dataset.m === "dark"); themeSay(el); }));
  setPreset(el, "Emerald"); setMode(el, false);
}

// ---------- the floating pill: shown while the hero is on screen; starts the tour ----------
function pill() {
  const p = $("#pill"), hero = $(".hero");
  if (!p) return;
  p.addEventListener("click", () => {
    const w = $(".app-layout");
    w.scrollIntoView({ behavior: reduced.matches ? "auto" : "smooth", block: "start" });
    window.MultaqaTour?.start({ fromPill: true });
  });
  if (!("IntersectionObserver" in window)) return;
  // shown while the hero is on screen and the app section is not yet (it has its own tour buttons)
  let heroOn = true, appOn = false;
  const set = () => {
    // never hide it from under the keyboard: while it has focus it stays
    const away = (!heroOn || appOn) && document.activeElement !== p;
    p.classList.toggle("away", away);
    p.tabIndex = away ? -1 : 0;
    p.setAttribute("aria-hidden", String(away));
  };
  p.addEventListener("focus", set); p.addEventListener("blur", set);
  new IntersectionObserver(([e]) => { heroOn = e.isIntersecting; set(); }, { threshold: 0.12 }).observe(hero);
  new IntersectionObserver(([e]) => { appOn = e.isIntersecting; set(); }, { rootMargin: "0px 0px -90px 0px" }).observe($("#app"));
}

// ---------- phone menu: a "Menu" button opens a sheet; once you scroll it shows where you are ----------
function menu() {
  const nav = $(".topnav"), btn = $("#menu-btn"), sheet = $("#menu-sheet");
  if (!btn) return;
  const set = open => { nav.classList.toggle("open", open); btn.setAttribute("aria-expanded", String(open)); };
  const isOpen = () => nav.classList.contains("open");
  btn.addEventListener("click", () => set(!isOpen()));
  sheet.addEventListener("click", e => { if (e.target.closest("a")) set(false); });
  document.addEventListener("keydown", e => { if (e.key === "Escape" && isOpen()) { set(false); btn.focus(); } });
  document.addEventListener("click", e => { if (isOpen() && !nav.contains(e.target)) set(false); });
  nav.addEventListener("focusout", e => { if (isOpen() && e.relatedTarget && !nav.contains(e.relatedTarget)) set(false); });   // keyboard focus left the whole menu
  matchMedia("(min-width: 761px)").addEventListener("change", () => set(false));
}
// small things that depend on the screen: the optional set-up steps start closed on a phone
function details() {
  if (!matchMedia("(max-width: 760px)").matches) return;
  for (const d of $$(".opt")) d.removeAttribute("open");
}

// ---------- command tabs: macOS/Linux and Windows PowerShell ----------
function tabs() {
  const list = $(".tabs"), panel = $("#steps");
  if (!list) return;
  const btns = $$("[role=tab]", list);
  const pick = (b, focus) => {
    btns.forEach(x => { const on = x === b; x.setAttribute("aria-selected", String(on)); x.tabIndex = on ? 0 : -1; });
    panel.dataset.os = b.dataset.os;
    panel.setAttribute("aria-labelledby", b.id);
    if (focus) b.focus();
  };
  btns.forEach(b => b.addEventListener("click", () => pick(b)));
  list.addEventListener("keydown", e => {
    const i = btns.indexOf(document.activeElement);
    if (i < 0) return;
    const to = e.key === "ArrowRight" ? (i + 1) % btns.length : e.key === "ArrowLeft" ? (i - 1 + btns.length) % btns.length
      : e.key === "Home" ? 0 : e.key === "End" ? btns.length - 1 : -1;
    if (to >= 0) { e.preventDefault(); pick(btns[to], true); }
  });
  if (/win/i.test(navigator.userAgentData?.platform || navigator.platform || "")) pick(btns[1]);
}

// The command Copy buttons: the visible word changes; #copy-status says it aloud.
function say(msg) { const st = $("#copy-status"); if (st) { st.textContent = ""; setTimeout(() => { st.textContent = msg; }, 30); } }
function copyButtons() {
  for (const b of $$(".copy")) {
    b.setAttribute("aria-label", `Copy ${b.dataset.osn} ${b.dataset.what} commands`);
    const code = $("code", b.parentElement), idle = b.textContent;
    const flash = word => { b.textContent = word; clearTimeout(b.t); b.t = setTimeout(() => { b.textContent = idle; }, 2200); };
    b.addEventListener("click", async () => {
      const t = code.textContent;   // the raw commands, one per line
      let ok = false;
      try { await navigator.clipboard.writeText(t); ok = true; }
      catch { try { const r = document.createRange(); r.selectNodeContents(code); const s = getSelection(); s.removeAllRanges(); s.addRange(r); ok = !!document.execCommand("copy"); } catch { ok = false; } }
      say(ok ? "Copied" : "Couldn't copy. The commands are selected: press Ctrl+C or Cmd+C.");
      flash(ok ? "Copied" : "Select and copy");
    });
  }
}
// "Copy AI setup guide": fetches SETUP.md from this site and copies a short request plus the guide. The preview shows
// the very same text (one loadGuide() result), and copying runs nothing and sends nothing to an AI.
const GUIDE_PROMPT = "Help me install and set up Multaqa on my computer. Follow this guide step by step, check each step worked, and ask me before anything that needs my accounts (GitHub, Tailscale) or that changes system settings.\n\n";
let guideText = null;
async function loadGuide() {
  if (guideText) return guideText;
  const r = await fetch("SETUP.md", { cache: "no-cache" });
  if (!r.ok) throw new Error("SETUP.md " + r.status);
  guideText = GUIDE_PROMPT + await r.text();
  return guideText;
}
function guideButtons() {
  const btn = $("#copy-guide"), prev = $("#preview-guide"), status = $("#guide-status");
  if (!btn) return;
  let st = 0;
  const setStatus = msg => { status.textContent = msg; clearTimeout(st); if (msg) st = setTimeout(() => { status.textContent = ""; }, 7000); };
  btn.addEventListener("click", async () => {
    let t;
    try { t = await loadGuide(); } catch { setStatus("Couldn't load the setup guide. Use SETUP.md on GitHub instead."); return; }
    let ok = false;
    try { await navigator.clipboard.writeText(t); ok = true; }
    catch {   // the clipboard was refused: show the text, selected, in a read-only box
      const box = $("#guide-fallback"), ta = $("#guide-text");
      ta.value = t; box.hidden = false;
      box.scrollIntoView({ block: "center", behavior: reduced.matches ? "auto" : "smooth" });
      ta.focus({ preventScroll: true }); ta.select();
    }
    setStatus(ok ? "Copied — paste into your coding agent" : "Couldn't copy. The guide is selected below: press Cmd+C or Ctrl+C.");
  });
  prev.addEventListener("click", async () => {
    const box = $("#guide-preview"), open = box.hidden;
    if (open) {
      try { $("#guide-preview-text").textContent = await loadGuide(); } catch { setStatus("Couldn't load the setup guide."); return; }
    }
    box.hidden = !open;
    prev.setAttribute("aria-expanded", String(open));
    prev.textContent = open ? "Hide the preview" : "Preview exactly what gets copied";
  });
}

// ---------- Host it yourself: on a phone the three cards swipe sideways (arrows and a counter); on a desktop the pointer lights the edge ----------
function hostCards() {
  const g = $("#host-grid");
  if (!g) return;
  const items = $$(".host-item", g), prev = $("#host-prev"), next = $("#host-next"), count = $("#host-count"), live = $("#host-live");
  const NAMES = ["on your own computer", "your Git repository", "your phone over Tailscale"];
  let shown = -1, byUser = false;
  const index = () => {   // all reads first
    const mid = g.scrollLeft + g.clientWidth / 2;
    let best = 0, d = Infinity;
    items.forEach((it, i) => { const m = it.offsetLeft + it.offsetWidth / 2, x = Math.abs(m - mid); if (x < d) { d = x; best = i; } });
    return best;
  };
  const show = () => {
    const i = index();
    if (i === shown) return;
    shown = i;
    count.textContent = `${i + 1} of ${items.length}`;
    prev.disabled = i === 0; next.disabled = i === items.length - 1;
    if (byUser) live.textContent = `Hosting option ${i + 1} of ${items.length}, ${NAMES[i]}.`;
  };
  const go = i => {
    byUser = true;
    const it = items[Math.max(0, Math.min(items.length - 1, i))];
    g.scrollTo({ left: it.offsetLeft - (g.clientWidth - it.offsetWidth) / 2, behavior: reduced.matches ? "auto" : "smooth" });
  };
  g.addEventListener("scroll", () => requestAnimationFrame(show), { passive: true });
  g.addEventListener("touchstart", () => { byUser = true; }, { passive: true });
  prev.addEventListener("click", () => go(index() - 1));
  next.addEventListener("click", () => go(index() + 1));
  show();
  // the soft edge light that follows a mouse over the cards: the card's box is read once on entering, writes are batched
  for (const it of items) {
    let r = null, raf = 0, ex = 0, ey = 0;
    it.addEventListener("pointerenter", e => { if (e.pointerType === "mouse") r = it.getBoundingClientRect(); });
    it.addEventListener("pointermove", e => {
      if (e.pointerType !== "mouse" || !r) return;
      ex = e.clientX; ey = e.clientY;
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; it.style.setProperty("--mx", (ex - r.left) + "px"); it.style.setProperty("--my", (ey - r.top) + "px"); });
    });
  }
}

// ---------- scroll: the progress line, the current section in the nav, and the app window settling into place ----------
// Reads first, then writes; the nav is only touched when the current section changes. The one scroll moment: the window
// starts a little small and tilted back as it enters, and is flat and full size once it has risen to the upper part of the
// screen. It settles once and stays (the tour measures positions in it), and at once when the tour or the pill is used.
// With reduced motion, or without script, it is simply flat.
function scrollFx() {
  const bar = $("#progress"), links = $$(".topnav [data-nav]"), win = $(".window-wrap"), nav = $("#topnav");
  const marks = [["top", "#top"], ["app", "#app"], ["yours", "#yours"], ["host", "#host"], ["ai", "#ai"], ["how", "#how"], ["faq", "#faq"]]
    .map(([k, id]) => [k, $(id)]).filter(m => m[1]);
  const tilts = matchMedia("(hover: hover) and (pointer: fine) and (min-width: 961px)");   // the tilt is for a mouse on a wide screen only
  const menuCur = $("#menu-cur"), menuBtn = $("#menu-btn"), tl = $("#steps"), fill = $("#tl-fill");
  const stops = tl ? $$(":scope > .step, :scope > .opt", tl) : [];
  if (tl) tl.classList.add("tl-js");
  let settled = reduced.matches || !win || !tilts.matches, ticking = false, curKey = null, navH = 56;
  const settleWin = () => { settled = true; win.classList.add("settled"); win.style.removeProperty("--p"); };
  const measure = () => { navH = nav.getBoundingClientRect().height; };
  const setCurrent = key => {
    curKey = key;
    for (const a of links) {
      if (a.dataset.nav === key) {
        a.setAttribute("aria-current", "true");
        if (menuCur && a.closest("ul")) {
          const top = key === "top";
          menuCur.textContent = top ? "Menu" : a.textContent;
          menuBtn.setAttribute("aria-label", top ? "Menu" : "Menu. You are at: " + a.textContent);
        }
      } else a.removeAttribute("aria-current");
    }
  };
  const frame = () => {
    ticking = false;
    // ---- reads ----
    const root = document.documentElement, max = root.scrollHeight - innerHeight, y = scrollY, line = innerHeight * .62;
    const tops = marks.map(([, el]) => el.getBoundingClientRect().top);
    const tlr = tl ? tl.getBoundingClientRect() : null;
    const stopTops = tl ? stops.map(s => s.getBoundingClientRect().top) : [];
    const wtop = settled ? 0 : win.getBoundingClientRect().top;
    // ---- writes ----
    bar.style.transform = `scaleX(${max > 0 ? Math.min(1, y / max).toFixed(4) : 0})`;
    let cur = marks[0][0];
    marks.forEach(([k], i) => { if (tops[i] <= navH + 100) cur = k; });
    if (max > 0 && y >= max - 4) cur = marks[marks.length - 1][0];   // the last section can be too short to reach the top
    if (cur !== curKey) setCurrent(cur);
    if (tl) {   // the line fills as the steps scroll past the middle of the screen; each dot lights as the line reaches it
      const f = reduced.matches ? 1 : Math.max(0, Math.min(1, (line - tlr.top) / tlr.height));
      fill.style.setProperty("--f", f.toFixed(3));
      stops.forEach((st, i) => st.classList.toggle("reached", reduced.matches || stopTops[i] < line));
    }
    if (!settled) {
      const p = Math.max(0, Math.min(1, (innerHeight - wtop) / (innerHeight * .6)));
      win.style.setProperty("--p", p.toFixed(3));
      if (p >= 1) settleWin();
    }
  };
  const tick = () => { if (!ticking) { ticking = true; requestAnimationFrame(frame); } };
  addEventListener("scroll", tick, { passive: true });
  addEventListener("resize", () => { measure(); tick(); });
  if (!settled) {
    for (const el of [$("#pill"), $("#tour-controls")]) el?.addEventListener("click", settleWin, true);
    reduced.addEventListener("change", () => { if (reduced.matches) settleWin(); });
  } else win?.classList.add("settled");
  measure();
  frame();
}
