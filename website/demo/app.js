// Multaqa page. Plain JavaScript, no libraries.
// Live mode: talks to server.py. Read-only mode (GitHub Pages): reads data.json, built by tools/build-site.py.
"use strict";

const $ = (s, el = document) => el.querySelector(s);
// Live (can write) on this computer, or on its own Tailscale address from a phone; read-only anywhere else.
// A static export (tools/build-website.py marks its index.html with <meta name="multaqa-static">) is always
// read-only, even when previewed on 127.0.0.1. Only that mark does it: the live app has no such mark, and no
// query string can switch it to read-only.
const FORCED_STATIC = !!document.querySelector('meta[name="multaqa-static"]');
const LIVE = !FORCED_STATIC && (["127.0.0.1", "localhost"].includes(location.hostname) || location.hostname.endsWith(".ts.net"));
// Ask AI in the website's read-only demo is a mock: prepared answers built from the demo's own data, no AI. It exists
// only in a static export (the same mark) and never in the live app.
// A view-only copy of one project for other people (tools/share-copy.py): docs, sheets and whiteboards, nothing else.
const COPY = FORCED_STATIC && $('meta[name="multaqa-static"]').content === "view-only copy";
const DEMO_AI = FORCED_STATIC && !COPY;
const aiOn = () => DEMO_AI || !!(S && S.ai && LIVE);   // is there an Ask AI button at all
// Browser storage: keys start with "multaqa-". Older copies of this app used another prefix; on load the old
// values are copied to the new keys (never over a newer value) and the old keys are removed.
const LEGACY = null;
function migrateStorage() {
  if (!LEGACY) return;   // no older copies to migrate (the public build)
  try {
    for (const k of ["seen2", "folded", "project", "theme", "me"]) {
      const old = LEGACY.prefix + k, cur = "multaqa-" + k, v = localStorage.getItem(old);
      if (v === null) continue;
      if (localStorage.getItem(cur) === null) localStorage.setItem(cur, v);
      localStorage.removeItem(old);
    }
  } catch { /* storage blocked: nothing to move */ }
}
migrateStorage();
let S = null;          // state of the current project: project, projects, channels, docs, links, history, board, version, git
let P = "";            // current project slug
let STATIC = null;     // data.json in read-only mode
let editing = false;   // don't redraw under someone typing

// ---------- small helpers ----------
function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
const lineIcon = path => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const ICON = {   // small line icons, drawn here (nothing loaded from outside)
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8"/></svg>',
  check: lineIcon("M5 12.5l4.5 4.5L19 7.5"),
  again: lineIcon("M4 12a8 8 0 0 1 13.7-5.6L20 8.6M20 4v4.6h-4.6M20 12a8 8 0 0 1-13.7 5.6L4 15.4M4 20v-4.6h4.6"),
  plus: lineIcon("M12 5v14M5 12h14"),
  up: lineIcon("M12 19V5M6 11l6-6 6 6"),
  stop: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" class="fill"/></svg>',
  edit: lineIcon("M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4zM13.5 6.5l4 4"),
  close: lineIcon("M6 6l12 12M18 6L6 18"),
  down: lineIcon("M12 5v14M6 13l6 6 6-6"),
  alert: lineIcon("M12 3 2 21h20L12 3zm0 6v5m0 3v.2"),
  menu: lineIcon("M4 6h16M4 12h16M4 18h16"),
  palette: lineIcon("M12 3a9 9 0 1 0 0 18c3 0 1-3 1-4.5S14 14 16 14h2a3 3 0 0 0 3-3c0-4-4-8-9-8ZM7 12h.5M10 8h.5M15 8h.5"),
  theme: lineIcon("M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18Zm0 0v18M16 5v14M19 7v10"),
  spark: lineIcon("M10 4c1 6 2 7 8 8-6 1-7 2-8 9-1-7-2-8-8-9 6-1 7-2 8-8ZM19 2v6m-3-3h6"),
  home: lineIcon("M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10"),
  tasks: lineIcon("M4 6l2 2 4-5M13 6h7M4 13l2 2 4-5M13 13h7M5 20h15"),
  cal: lineIcon("M4 5h16v16H4zM8 3v4m8-4v4M4 10h16M8 14h1m3 0h1m3 0h1M8 17h1m3 0h1"),
  board: lineIcon("M3 4h18v14H3zM8 21l2-3m6 3-2-3M7 8h4v5H7zm8 1h2m-2 4h2"),
  hash: lineIcon("M10 3 6 21M18 3l-4 18M4 9h17M3 15h17"),
  doc: lineIcon("M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h6"),
  files: lineIcon("M3 5h7l2 3h9v12H3zM3 11h18"),
  external: lineIcon("M14 4h6v6m0-6L10 14m0-9H4v15h15v-6"),
  right: lineIcon("M9 6l6 6-6 6"),
  left: lineIcon("M15 6l-6 6 6 6"),
  expand: lineIcon("M6 9l6 6 6-6"),
  more: lineIcon("M5 11a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm7 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2Zm7 0a1 1 0 1 0 0 2 1 1 0 0 0 0-2Z"),
  attach: lineIcon("M20 11l-9 9a5 5 0 0 1-7-7l10-10a3.5 3.5 0 0 1 5 5L9 18a2 2 0 0 1-3-3l9-9"),
  smile: lineIcon("M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18ZM8.5 10h.5m6 0h.5M8 14q4 5 8 0"),
  bold: lineIcon("M7 4h6a4 4 0 1 1 0 8H7zM7 12h7a4 4 0 0 1 0 8H7z"),
  italic: lineIcon("M10 4h9M5 20h9M15 4 9 20"),
  strike: lineIcon("M17 7c-1-5-12-4-10 2M4 12h16M7 17c2 5 13 3 10-2"),
  code: lineIcon("M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16"),
  block: lineIcon("M9 3Q6 3 6 6v3q0 3-3 3 3 0 3 3v3q0 3 3 3M15 3q3 0 3 3v3q0 3 3 3-3 0-3 3v3q0 3-3 3"),
  link: lineIcon("M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l2-2"),
  list: lineIcon("M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11"),
  number: lineIcon("M3 5l2-1v6m-2 5a2 2 0 1 1 4 1l-4 4h4M11 6h10m-10 6h10m-10 6h10"),
  quote: lineIcon("M4 6h6v6q0 5-6 6l3-6H4zM14 6h6v6q0 5-6 6l3-6h-3z"),
  table: lineIcon("M3 4h18v16H3zM3 9h18M3 15h18M10 9v11"),
  divider: lineIcon("M3 12h18"),
  undo: lineIcon("M8 5 4 9l4 4M4 9h10a5 5 0 0 1 0 10H9"),
  redo: lineIcon("M16 5l4 4-4 4M20 9H10a5 5 0 0 0 0 10h5"),
  alignLeft: lineIcon("M4 6h16M4 11h10M4 16h16M4 21h8"),
  alignCenter: lineIcon("M4 6h16M7 11h10M4 16h16M8 21h8"),
  alignRight: lineIcon("M4 6h16M10 11h10M4 16h16M12 21h8"),
  sigma: lineIcon("M18 7V4H6l7 8-7 8h12v-3"),
  sort: lineIcon("M7 4v16m0 0-3-3m3 3 3-3M13 6h8M13 12h6M13 18h4"),
  sheet: lineIcon("M4 4h16v16H4zM4 9h16M4 14.5h16M9.5 9v11"),
  H1: lineIcon("M4 5v14m8-14v14M4 12h8M16 12l3-2v10"),
  H2: lineIcon("M4 5v14m8-14v14M4 12h8M15 13a3 3 0 1 1 6 1l-6 6h6"),
  H3: lineIcon("M4 5v14m8-14v14M4 12h8M15 10h6l-4 4a3 3 0 1 1-1 5"),
};
const icon = name => h("span", { class: "ic", "aria-hidden": "true", html: ICON[name] });

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v;           // only ever given md()/inline()/hl() output, which escape first
    else if (k === "style" && typeof v === "object") for (const [p, x] of Object.entries(v)) el.style.setProperty(p, x);   // allowed by the CSP; a style="" attribute is not
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k.nodeType ? k : String(k));
  return el;
}
// An edit sends only what changed, plus the revision it started from: a teammate's change to another field is kept,
// and an edit made on an out-of-date copy is refused instead of overwriting.
function changedOnly(form, item) {
  const out = { base: item.rev };
  for (const [k, v] of Object.entries(form)) if (String(item[k] ?? "") !== String(v)) out[k] = v;
  return out;
}
// maxlength can silently clip pasted text and counts emoji twice. Leave it editable and count code points.
function countText(input, limit) {
  if (!input.dir) input.dir = "auto";
  const update = () => {
    const field = input.closest(".project-form label");
    const box = field || input.closest("form, .addc, .box, .ai-box, .ws");
    if (!box) return;
    let hint = $(".text-limit", box);
    if (!hint) { hint = h("small", { class: "text-limit", dir: "ltr" }); box.append(hint); }
    const value = input.value.trim();
    const n = [...(input.tagName === "INPUT" && (input.name || input.id === "me") ? value.replace(/\s+/g, " ") : value)].length;
    input.setCustomValidity(n > limit ? `Use up to ${limit} characters.` : "");
    hint.classList.toggle("over", n > limit);
    const label = input.id === "me" ? "Name" : input.labels?.[0]?.firstChild?.textContent || input.getAttribute("aria-label") || input.name;
    hint.hidden = !!field && n < limit * .9;
    hint.textContent = (field ? "" : `${label} · `) + `${n}/${limit}` +
      (n > limit ? " · Shorten this text" : "");
  };
  input.addEventListener("focus", update);
  input.addEventListener("input", update);
  return input;
}
function toast(msg, error) {   // errors and long notes stay long enough to read; tap to close
  const t = $("#toast"); t.textContent = msg; t.classList.add("show"); t.classList.toggle("err", !!error || /couldn|failed|error|can't|conflict/i.test(msg));
  t.setAttribute("role", t.classList.contains("err") ? "alert" : "status");
  const ms = t.classList.contains("err") ? 9000 : Math.max(3800, String(msg).length * 55);
  t.onclick = () => t.classList.remove("show");
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove("show"), ms);
}
const phoneWidth = () => matchMedia("(max-width: 760px)").matches;
const coarse = matchMedia("(pointer: coarse)");   // touch screen: Return makes a new line
function me() { return ($("#me").value || "").trim(); }
function needName() {
  if (me() && [...me().replace(/\s+/g, " ")].length <= 60) return false;
  const phone = matchMedia("(max-width: 760px)").matches;
  if (phone) { document.body.classList.add("nav-open"); $("#menu").setAttribute("aria-expanded", "true"); }
  toast(me() ? "Use up to 60 characters for your name." : phone ? "Type your name in the box at the top first." : "Add your name at the top of the sidebar first.");
  setTimeout(() => $("#me").focus(), phone ? 250 : 0);
  return true;
}
const phoneMark = m => m.via_phone ? h("small", { class: "muted" }, " via phone") : null;
const isAI = by => /claude|codex|gemini|\bai\b|gpt/i.test(by);
const R = (view, slug = P) => `#/${slug}/${view}`;          // link inside a project
const RQ = (q, view, slug = P) => `?${q}#/${slug}/${view}`;  // link that also jumps to an item

function fileUrl(name) {
  return LIVE ? `/api/file?p=${encodeURIComponent(P)}&name=${encodeURIComponent(name)}` : `files/${encodeURIComponent(P)}/${encodeURIComponent(name)}`;
}
const GLOBAL = ["/api/projects", "/api/version", "/api/sync"];
const READ_ONLY = COPY ? "This is a view-only copy: nothing can be changed here." : "This is a read-only demo: nothing can be changed here. Run Multaqa on your computer to try that.";
let lastContact;
async function api(path, body, project = P) {
  if (!LIVE) {
    if (body !== undefined) { toast(READ_ONLY); throw new Error(READ_ONLY); }   // never a fake success
    return staticApi(path, project);
  }
  if (project && !GLOBAL.some(g => path.startsWith(g)) && !/[?&]p=/.test(path)) path += (path.includes("?") ? "&" : "?") + "p=" + encodeURIComponent(project);   // no project yet: no p
  const opt = body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" },   // the name goes in the body: headers can't carry Arabic
    body: JSON.stringify({ by: me(), ...body }),
  };
  const banner = $("#disconnected");
  let r;
  const poll = path === "/api/version" ? new AbortController() : null;
  const timer = poll && setTimeout(() => poll.abort(), 10000);
  try {
    r = await fetch(path, poll ? { signal: poll.signal } : opt);
    lastContact = new Date();
    banner.hidden = true;
  } catch (e) {
    banner.textContent = "Lost connection to the computer." + (lastContact ? " Last contact at " + lastContact.toLocaleTimeString() + "." : "");
    banner.hidden = false;
    throw e;
  } finally { clearTimeout(timer); }
  const ct = r.headers.get("Content-Type") || "";
  const data = ct.includes("json") ? await r.json() : await r.text();
  if (!r.ok && data.saved && data.committed === false) {
    // Reconcile the saved response just like a normal save. Keep the warning through redraws and toasts.
    const warning = $("#save-warning");
    $("span", warning).textContent = "Saved on the computer. Git failed. Don’t submit again. Check Git, then Sync.";
    warning.hidden = false;
    $("button", warning).onclick = () => { warning.hidden = true; };
    return data.result;
  }
  if (!r.ok) throw Object.assign(new Error(data.error || r.statusText), { status: r.status });
  return data;
}
function staticApi(path, project) {
  const u = new URL(path, location.href), q = u.searchParams, p = u.pathname.replace(/^.*\/api\//, "/api/");
  if (p === "/api/projects") return STATIC.projects;
  if (p === "/api/home" && STATIC.home) return STATIC.home;   // older copies have no home cards: the page falls back
  const D = STATIC.p[project] || STATIC.p[(STATIC.projects[0] || {}).slug] || { state: {}, messages: {}, docs: {}, history: {}, todo: [], calendar: [] };
  if (p === "/api/state") return { ...D.state, projects: STATIC.projects };
  if (p.startsWith("/api/channel/")) return D.messages[decodeURIComponent(p.split("/").pop())] || [];
  if (p === "/api/doc") return D.docs[q.get("path")] || { text: "This doc isn't in the read-only copy." };
  if (p === "/api/sheet") { const s = D.sheets?.[q.get("name")]; if (!s) throw new Error("This sheet isn't in the read-only copy."); return s; }
  if (p === "/api/history") return { name: q.get("name"), text: D.history[q.get("name")] || "" };
  if (p === "/api/todo") return D.todo;
  if (p === "/api/calendar") return D.calendar;
  if (p === "/api/file") return fetch(fileUrl(q.get("name"))).then(r => r.text());
  if (p === "/api/search") return staticSearch(q.get("q") || "", +q.get("n") || 30, q.get("p") === "*");
  throw new Error("This is a read-only copy.");
}

// <aging>
// The demo's dates are relative to the day it was built (data.json says which). At load, every date and timestamp
// moves by the days since, so the demo always looks current. Whole-string values only: "2026-12-24", "2026-12-24 10:16"
// and message keys ("2026-12-24 10:16|Sam|1"); prose in docs is left alone.
function shiftDates(node, days) {
  if (!days) return node;
  const re = /^(\d{4})-(\d{2})-(\d{2})((?: \d{2}:\d{2})?(?:\|.*)?)$/;
  const walk = v => {
    if (typeof v === "string") {
      const m = re.exec(v);
      if (!m) return v;
      const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + days));
      return d.toISOString().slice(0, 10) + m[4];
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v)) o[k] = walk(v[k]); return o; }
    return v;
  };
  return walk(node);
}
function daysSince(built, today) {
  return Math.round((Date.parse(today + "T12:00:00Z") - Date.parse(built + "T12:00:00Z")) / 864e5);
}
// </aging>

// <search>
// Local search over the exported data: messages, TODO, docs, calendar and the whiteboards' text (Arabic marks ignored).
const replyHeader = /^Re: (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) - (.{1,200}?)(?: #\d{1,4})?\n+/;
function plainPreview(text) {
  text = text.replace(replyHeader, "");
  if (text.length > 20000) return text.replace(/\s+/g, " ").trim();
  return text.split(/\r?\n/).map(line => {
    const heading = /^…?#{1,6}\s/.test(line.trim());
    line = line.trim().replace(/\s+/g, " ").replace(/^(…?)(?:#{1,6} |> ?)/, "$1").replace(/ #+$/, "");
    if (line.includes("|") && /^…?[|:\s-]+$/.test(line)) return "";
    const row = /^…?\||\|$/.test(line);   // table rows are told apart, not run together
    return line.replace(/^(…?)\| ?/, "$1").replace(/ ?\|$/, "").replace(/ ?\| ?/g, " · ") + (heading ? " —" : row ? ";" : "");
  }).join(" ").replace(/[*`]/g, "").replace(/\s+/g, " ").trim().replace(/(?: —|;)$/, "");
}
const foldText = s => String(s || "").normalize("NFKD").replace(/[\u064B-\u065F\u0670\u0640\u06D6-\u06ED]/g, "").replace(/ٱ/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").toLowerCase();
function staticSearch(query, limit, all) {
  const words = foldText(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const hits = [];
  for (const slug of all ? Object.keys(STATIC.p) : [STATIC.p[P] ? P : Object.keys(STATIC.p)[0]]) {
    const D = STATIC.p[slug];
    const look = (kind, where, text, at = "", extra = {}) => {
      const t = foldText(text);
      if (!words.every(w => t.includes(w))) return;
      let index = t.indexOf(words[0]);
      if (t.length !== text.length) {
        let offset = 0, folded = 0;
        for (const ch of text) {
          folded += foldText(ch).length;
          if (folded > index) break;
          offset += ch.length;
        }
        index = offset;
      }
      const lo = Math.max(0, index - 90), hi = lo + 260;
      let before = text.slice(lo, index), after = text.slice(index, hi);
      if (lo && /\S/.test(text[lo - 1])) before = before.replace(/^\S+(?=\s)/, "");
      if (hi < text.length && /\S/.test(text[hi])) after = after.replace(/\s\S+$/, "");
      const snippet = before + after;
      hits.push({ kind, where, at, project: slug, snippet: (lo ? "…" : "") + snippet.trim() + (hi < text.length ? "…" : ""), ...extra });
    };
    for (const [ch, msgs] of Object.entries(D.messages)) for (const m of msgs) look("message", `#${ch} key ${m.key}`, `${m.by}:\n${m.text.replace(replyHeader, "")}`, m.at, { id: m.id, channel: ch });
    for (const t of D.todo) look("todo", t.id, [t.text, t.who, t.group, ...(t.comments || []).map(c => c.text)].join(" "));
    for (const [path, d] of Object.entries(D.docs)) look("doc", path, d.text, "", { title: D.state.docs?.find(x => x.path === path)?.title || path });
    for (const [name, s] of Object.entries(D.sheets || {})) {
      look("sheet", name, s.title, "", { sheet: name, title: s.title });
      for (const [r, cols] of Object.entries(s.cells)) look("sheet", `${name} row ${r}`, Object.values(cols).join(" · "), "", { sheet: name, title: s.title, row: +r });
    }
    for (const e of D.calendar) look("event", e.id, [e.title, e.who, e.where, e.notes].join(" "), e.start);
    let board = D.state.boards?.[0]?.name || slug;
    for (const line of String(D.board || "").split("\n")) {
      if (!line.trim()) continue;
      board = line.match(/^# Board '([^']+)'/)?.[1] || board;
      const id = line.match(/^(?:## Frame |- )(\S+) /)?.[1];
      look("whiteboard", `${board} line`, line.replace(/^[#>*\-\s]+/, ""), "", { board, id });
    }
  }
  hits.sort((a, b) => (b.at || "").localeCompare(a.at || ""));
  return hits.slice(0, limit);
}
// </search>

// ---------- Markdown (escapes everything first; only our own tags come out) ----------
function fmt(s) {   // bold and italic on already-escaped text
  return s.replace(/~~([^~]+)~~/g, "<del>$1</del>").replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, "$1<i>$2</i>");
}
function inline(src) {
  if (src.length > 20000) return esc(src);
  // One pass over the raw text: code, [text](url) and bare URLs are each emitted once, never re-scanned.
  const re = /`([^`]+)`|!\[([^\[\]]{0,300})\]\(file:([A-Za-z0-9._-]{1,120})\)|\[([^\[\]]{1,500})\]\(([^()\[\]\s"'<>]{1,2000})\)|(https?:\/\/[^\s<>"'`)]+)/g;
  let out = "", last = 0, m;
  const link = (url, text) => {
    if (/^file:[A-Za-z0-9._-]+$/.test(url)) return `<a href="${esc(R("file/" + url.slice(5)))}" class="filelink">${ICON.doc} ${text}</a>`;
    if (!/^(https?:\/\/|#|[\w./-]+$)/.test(url) || url.startsWith("//")) return text;
    const ext = /^https?:/.test(url);
    return `<a href="${esc(url)}"${ext ? ' target="_blank" rel="noopener noreferrer"' : ""}>${text}</a>`;
  };
  while ((m = re.exec(src))) {
    out += fmt(esc(src.slice(last, m.index)));
    if (m[1] != null) out += `<code>${esc(m[1])}</code>`;
    else if (m[3] != null) out += `<a href="${esc(R("file/" + m[3]))}" class="imglink"><img src="${esc(fileUrl(m[3]))}" alt="${esc(m[2])}" loading="lazy"></a>`;
    else if (m[4] != null) out += link(m[5], fmt(esc(m[4])));
    else out += link(m[6], esc(m[6]));
    last = re.lastIndex;
  }
  return out + fmt(esc(src.slice(last)));
}
function md(src) {
  src = String(src || "");
  if (src.length > 400000) return '<pre dir="auto">' + esc(src) + '</pre>';
  const lines = src.replace(/\r/g, "").split("\n");
  if (lines.length > 20000) return '<pre dir="auto">' + esc(src) + '</pre>';
  const normal = i => i < lines.length && lines[i].length <= 20000;
  const rule = line => /^([-*_])\1{2,}$/.test(line.replace(/\s+/g, ""));
  const out = []; let i = 0, start = 0;
  out.push = html => Array.prototype.push.call(out, html.replace(/^<(\w+)/, `<$1 data-l="${start}"`));
  while (i < lines.length) {
    const l = lines[i]; start = i;
    if (!normal(i)) { out.push("<p>" + esc(l) + "</p>"); i++; continue; }
    if (rule(l)) { out.push("<hr>"); i++; continue; }
    if (/^```/.test(l)) {
      const buf = []; i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++; out.push(`<pre><code>${esc(buf.join("\n"))}</code></pre>`); continue;
    }
    let m;
    if ((m = l.match(/^(#{1,6})\s+(.*)/))) { out.push(`<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`); i++; continue; }
    if (/^\s*\|.*\|\s*$/.test(l) && normal(i + 1) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const row = r => r.trim().replace(/^\||\|$/g, "").split("|").map(c => c.trim());
      const head = row(l); i += 2; const body = [];
      while (normal(i) && /^\s*\|.*\|\s*$/.test(lines[i])) body.push(row(lines[i++]));
      out.push("<table><tr>" + head.map(c => `<th>${inline(c)}</th>`).join("") + "</tr>" +
        body.map(r => "<tr>" + r.map(c => `<td>${inline(c)}</td>`).join("") + "</tr>").join("") + "</table>");
      continue;
    }
    if (/^\s*([-*]|\d+\.)\s+/.test(l)) {
      const ordered = /^\s*\d+\./.test(l), items = [];
      while (normal(i) && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) {
        let t = lines[i].replace(/^\s*([-*]|\d+\.)\s+/, ""); i++;
        while (normal(i) && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*]|\d+\.)\s+/.test(lines[i])) t += " " + lines[i++].trim();
        t = t.replace(/^\[ \]\s*/, "☐ ").replace(/^\[x\]\s*/i, "☑ ");
        items.push(`<li>${inline(t)}</li>`);
      }
      out.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`); continue;
    }
    if (/^>\s?/.test(l)) {
      const buf = [];
      while (normal(i) && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ""));
      out.push(`<blockquote>${inline(buf.join(" "))}</blockquote>`); continue;
    }
    if (!l.trim()) { i++; continue; }
    const buf = [];
    while (normal(i) && lines[i].trim() && !/^(#{1,6}\s|```|>|\s*([-*]|\d+\.)\s)/.test(lines[i]) &&
           !rule(lines[i]) &&
           !/^\s*\|.*\|\s*$/.test(lines[i])) buf.push(lines[i++]);
    if (!buf.length) { buf.push(lines[i++]); }
    out.push(`<p>${buf.map(inline).join("<br>")}</p>`);
  }
  // every block follows its own text: an Arabic list has its bullets on the right, an English one on the left
  return out.map(b => {   // mostly-Arabic blocks get lang="ar" (line height, screen readers)
    const t = b.replace(/<[^>]*>/g, ""), ar = (t.match(/[\u0600-\u06ff]/g) || []).length, la = (t.match(/[A-Za-z]/g) || []).length;
    return ar > la ? b.replace(/^<(\w+)/, '<$1 lang="ar"') : b;
  }).join("\n").replace(/<(p|li|ul|ol|blockquote|h[1-6]|td|th)(?=[\s>])/g, '<$1 dir="auto"');
}



// ---------- unread (per browser, per project) ----------
const seen = JSON.parse(localStorage.getItem("multaqa-seen2") || "{}");
const seenKey = (ch, slug = P) => slug + "/" + ch;
function updateBadges(vname) {
  const unreadAll = totalUnread();
  document.title = (unreadAll ? `(${unreadAll}) ` : "") + [vname, S.project?.name, "Multaqa"].filter(Boolean).join(" – ");
  if (navigator.setAppBadge) (unreadAll ? navigator.setAppBadge(unreadAll) : navigator.clearAppBadge?.())?.catch?.(() => {});   // home-screen app icon
}
const totalUnread = () => (S.channels || []).reduce((n, c) => n + unread(c), 0);
function markSeen(ch, count) { seen[seenKey(ch)] = count; localStorage.setItem("multaqa-seen2", JSON.stringify(seen)); }
function unread(c, slug = P) { return Math.max(0, (c.count || 0) - (seen[seenKey(c.name, slug)] ?? 0)); }

// ---------- dates ----------
function day(at) { return at.slice(0, 10); }
function localISO(d = new Date()) {   // YYYY-MM-DD in the viewer's own time zone, like the timestamps
  return new Date(d.getTime() - d.getTimezoneOffset() * 6e4).toISOString().slice(0, 10);
}
function dayLabel(d) {
  const t = localISO(), y = localISO(new Date(Date.now() - 864e5));
  if (d === t) return "Today";
  if (d === y) return "Yesterday";
  return new Date(d + "T12:00:00").toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
}
function time(at) {
  const [hh, mm] = at.slice(11, 16).split(":").map(Number);
  return `${(hh % 12) || 12}:${String(mm).padStart(2, "0")} ${hh < 12 ? "AM" : "PM"}`;
}
function minutes(at) { return Date.parse(at.replace(" ", "T")) / 6e4; }
const dt = d => new Date(d + "T12:00:00");
const cap = s => s ? s[0].toUpperCase() + s.slice(1) : s;
const stamp = at => day(at) === localISO() ? time(at) : day(at) === addDays(localISO(), -1) ? "Yesterday"
  : dt(day(at)).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const shortDate = d => dt(d).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });

// ---------- routing: #/<project>/<view> ----------
function parseHash() {
  const raw = decodeURIComponent(location.hash.replace(/^#\/?/, ""));
  if (!raw) return { slug: "", view: "projects" };   // the home page: pick a project
  if (raw.startsWith("search-all/")) return { slug: "", view: raw };
  if (raw === "spaces" || raw === "spaces/join") return { slug: "", view: raw };
  if (raw === "new-project") return { slug: P, view: "new-project" };
  const i = raw.indexOf("/");
  const slug = i < 0 ? raw : raw.slice(0, i), view = i < 0 ? "" : raw.slice(i + 1);
  return { slug, view: view || "home" };
}

// ---------- project marks: an eight-point star, the brand's shape ----------
function mark(project, size = "") {
  if (project.logo) {
    const src = LIVE ? `/api/logo?p=${encodeURIComponent(project.slug)}` : `logos/${encodeURIComponent(project.slug)}.png`;
    return h("span", { class: "mark logo " + size, "aria-hidden": "true" }, h("img", { src, alt: "", loading: "lazy" }));
  }
  // the project's own "initial" (project.json, up to two characters), else the first letter of its name
  const ini = project.initial || Array.from(project.name || project.slug || "?")[0].toUpperCase();
  const ar = /[\u0600-\u06FF]/.test(ini);   // Arabic script gets its own font
  return h("span", { class: "mark " + size, "aria-hidden": "true" }, h("span", { class: "mark-in" + (ar ? " ar" : "") }, ini));
}

function drawRail() {
  const rail = $("#rail"), home = atHome(), adding = parseHash().view === "new-project";
  rail.replaceChildren(...[h("a", { class: "proj home" + (home && !adding ? " on" : ""), href: "#/", title: "All projects", "aria-label": "Home: all projects",
    "aria-current": home && !adding ? "page" : null }, h("span", { class: "mark logo", "aria-hidden": "true" }, h("img", { src: "icons/icon-192.png", alt: "" })),
    h("span", { class: "proj-name" }, "Home"))].slice(COPY ? 1 : 0),
  ...S.projects.map(p => h("a", {
    class: "proj" + (p.slug === P && !home ? " on" : ""), href: R("home", p.slug), title: p.name + (p.description ? "\n" + p.description : ""),
    "aria-label": "Project " + p.name, "aria-current": p.slug === P && !home ? "page" : null,
  }, mark(p), h("span", { class: "proj-name" }, p.name))),
  ...(LIVE ? [h("a", { class: "proj add write" + (adding ? " on" : ""), "aria-current": adding ? "page" : null, href: "#/new-project", title: "New project", "aria-label": "New project" },
    h("span", { class: "mark plus", "aria-hidden": "true" }, icon("plus")), h("span", { class: "proj-name" }, "New"))] : []));   // (not null: replaceChildren(null) draws the word "null")
}

const folded = JSON.parse(localStorage.getItem("multaqa-folded") || "{}");
function navItem(view, ic, label, opts = {}) {
  const cur = parseHash().view;
  return h("a", {
    href: opts.ext ? view : R(view), class: "item" + (cur === view ? " on" : "") + (opts.unread ? " unread" : ""),
    target: opts.ext ? "_blank" : null, rel: opts.ext ? "noopener noreferrer" : null, title: opts.title || label,
    "aria-current": cur === view ? "page" : null,
  }, icon(ic), h("span", { class: "lbl" }, label),
    opts.badge ? h("span", { class: "badge", "aria-label": opts.badge + " unread" }, opts.badge) : null);
}
const navPlus = (title, view) => h("button", { class: "plus write", title, "aria-label": title, onclick: () => location.hash = R(view) }, icon("plus"));

function appendChannels(nav) {
  for (const c of S.channels) {
    const n = unread(c);
    nav.append(navItem("c/" + c.name, "hash", c.name, { unread: n > 0, badge: n || null, title: c.topic }));
  }
}
function appendDocs(nav) {
  if (LIVE) nav.append(navItem("guide", "spark", "AI guide", { title: "CLAUDE.md: what the AI reads first in this project" }));
  let last = null;
  for (const d of S.docs) {
    const folder = d.path.includes("/") ? d.path.replace(/\/[^/]+$/, "") : "";
    if (folder !== last && folder) nav.append(h("div", { class: "folder" }, folder));
    last = folder;
    nav.append(navItem("doc/" + d.path, "doc", d.title, { title: "docs/" + d.path }));
  }
  if (!S.docs.length) nav.append(h("div", { class: "empty" }, "No docs yet"));
}
function appendSheets(nav) {
  for (const s of S.sheets || []) nav.append(navItem("sheet/" + s.name, "sheet", s.title));
}
function appendBoards(nav) {
  for (const b of S.boards || []) nav.append(navItem(b.name === P ? "board" : "board/" + b.name, "board", b.title));
}
function appendLinks(nav) {
  for (const l of S.links.filter(l => /^https?:\/\//.test(l.url || ""))) nav.append(navItem(l.url, "external", l.title, { ext: true, title: l.note || l.url }));
}

function switchTheme() {
  const dark = document.documentElement.classList.toggle("dark");
  localStorage.setItem("multaqa-theme", dark ? "dark" : "light");
  applyColors(savedColors());
}

function phoneMenu(trigger) {
  const channels = trigger.id === "channels";
  const sheet = h("dialog", { class: "phone-menu", "aria-labelledby": "menu-title",
    onclose: () => { sheet.remove(); checkRead(); },
    onclick: e => { if (e.target.closest("a") || (e.target === sheet && e.clientY < sheet.getBoundingClientRect().top)) sheet.close(); }
  }, dialogClose(() => sheet.close()), h("h2", { id: "menu-title", autofocus: true, tabindex: "-1" }, channels ? "Channels" : "More"));
  if (channels) {
    appendChannels(sheet);
    if (LIVE) sheet.append(navItem("new-channel", "plus", "New channel"));
  } else {
    const group = (title, append, create) => {
      const list = h("details", {}, h("summary", {}, icon("right"), title));
      append(list);
      if (LIVE && create) list.append(navItem(create[0], "plus", create[1]));
      if (list.children.length === 1) list.append(h("p", { class: "muted" }, "None yet"));
      sheet.append(list);
    };
    if (!atHome()) {
      if (!COPY) sheet.append(navItem("cal", "cal", "Calendar"));
      group("Docs", appendDocs, ["newdoc", "New doc"]);
      group("Sheets", appendSheets, ["new-sheet", "New sheet"]);
      group("Whiteboards", appendBoards, ["new-board", "New whiteboard"]);
      if (!COPY) { sheet.append(navItem("files", "files", "Files")); group("Links", appendLinks); }
    }
    sheet.append(h("h3", {}, "Appearance"),
      h("button", { type: "button", "aria-haspopup": "dialog", onclick: colorMenu }, icon("palette"), "Colors"),
      h("button", { type: "button", class: "theme-toggle", onclick: switchTheme }, icon("theme"), "Switch light or dark mode"));
    if (LIVE) {
      sheet.append(h("h3", {}, "Settings"));
      if (!atHome()) sheet.append(h("button", { type: "button", onclick: e => { sheet.close(); setNav(true, e.detail === 0); } }, "Your name and sync"));
      sheet.append(h("a", { href: "#/spaces" }, "Manage spaces"));
    }
  }
  document.body.append(sheet);
  trigger.focus({ preventScroll: true });
  sheet.showModal();
}

function drawNav() {
  $("#ws-name").textContent = S.project.name;
  $("#ws-desc").textContent = S.project.description || "";
  const view = parseHash().view;
  $("#bottom").hidden = /^(edit\/|guide$|newdoc$|sheet\/)/.test(view);
  $("#overview").href = R("home");
  $("#tasks").href = R("todo");
  const current = view === "home" ? "overview" : view === "todo" ? "tasks" : /^(c\/|new-channel)/.test(view) ? "channels" : /^search(-all)?\//.test(view) ? "" : "more";
  for (const el of $("#bottom").children) {
    if (el.id === current) el.setAttribute("aria-current", "page");
    else el.removeAttribute("aria-current");
  }
  const badge = $("#channels .badge");
  const total = totalUnread();
  badge.hidden = !total;
  badge.textContent = total || "";
  badge.setAttribute("aria-label", total + " unread");
  const nav = $("#nav"); nav.replaceChildren();
  const sec = (key, title, plus) => {
    nav.append(h("div", { class: "sec" },
      h("button", { class: "caret", "aria-expanded": String(!folded[key]), onclick: () => { folded[key] = !folded[key]; localStorage.setItem("multaqa-folded", JSON.stringify(folded)); drawNav(); } },
        icon(folded[key] ? "right" : "expand"), title), plus || null));
    return !folded[key];
  };
  if (COPY) {   // only what was copied
    $("#channels").hidden = $("#tasks").hidden = true;
    $("#overview").textContent = "Start";
    for (const [key, title, list, append] of [["boards", "Whiteboards", S.boards, appendBoards], ["docs", "Docs", S.docs, appendDocs], ["sheets", "Sheets", S.sheets, appendSheets]])
      if (list.length && sec(key, title)) append(nav);
    return;
  }
  nav.append(navItem("home", "home", "Overview"), navItem("todo", "tasks", "Tasks"), navItem("cal", "cal", "Calendar"));
  if (sec("boards", "Whiteboards", navPlus("New whiteboard", "new-board")))
    appendBoards(nav);
  if (sec("ch", "Channels", navPlus("New channel", "new-channel"))) appendChannels(nav);
  if (sec("docs", "Docs", navPlus("New doc", "newdoc"))) appendDocs(nav);
  if (sec("sheets", "Sheets", navPlus("New sheet", "new-sheet"))) appendSheets(nav);
  const files = S.files || [];
  nav.append(h("div", { class: "sec files-nav" }, navItem("files", "files", `Files (${files.length})`),
    LIVE ? h("button", { class: "plus write", title: "Upload a file", "aria-label": "Upload a file", onclick: () => pickFiles(null) }, icon("plus")) : null));
  if (files.length && sec("files", "Recent files")) {
    for (const f of files.slice(0, 5)) nav.append(navItem("file/" + f.name, "doc", f.name.replace(/^\d{8}-\d{4}-/, ""), { title: f.name }));
  }
  if (S.history.length && sec("hist", "Saved Claude chats"))
    for (const n of S.history) nav.append(navItem("history/" + n, "spark", n.replace(/\.md$/, "").replace(/^\d{4}-\d{2}-\d{2}-/, "").replace(/-/g, " "), { title: n }));
  if (S.links.length && sec("links", "Links")) appendLinks(nav);

  const g = S.git || {};
  const local = !g.unavailable && !g.remote;
  const status = g.unavailable ? "Git status unavailable" : local ? "Local only" : gitWords(g.branch);
  $("#gitline").replaceChildren(...(LIVE ? [...(S.project.space_name ? [h("bdi", {}, S.project.space_name), " · "] : []), status,
    g.dirty ? " · Local changes pending" : "", ...(local ? [" ", h("a", { href: "#/spaces" }, "Manage spaces")] : [])] : ["Read-only copy"]));
  $("#gitline").title = g.branch || "";
}

function loadError(message, retry = render) {
  return h("p", { class: "load-error", role: "alert" }, message, " ",
    h("button", { type: "button", class: "btn", onclick: retry }, "Retry"));
}
function failedView(error) {
  const notice = loadError(error.message || "Couldn't load this page.");
  // Leave typed fields in place on a failed refresh so Retry can restore them.
  if ($("#main form, #main textarea")) {
    $("#main > .load-error")?.remove();
    $("#main").prepend(notice);
  } else frame("Couldn't load this", "", scroll(page("", notice)));
}
function loadingView(title) {
  if ($("#main").childElementCount) return;
  const rows = h("div", { class: "loading", role: "status" });
  frame(title, "", scroll(page("", rows)));
  setTimeout(() => {
    if (rows.isConnected) rows.append("Loading…", h("i"), h("i"), h("i"));
  }, 200);
}
function frame(title, topic, body, tools, footer) {
  $("#main").replaceChildren(
    h("div", { class: "head" }, h("h1", { dir: "auto" }, title), topic ? h("div", { dir: "auto", class: "topic", title: topic }, topic) : null,
      tools ? h("div", { class: "tools" }, tools) : null),
    body, ...(footer ? [footer] : []));
}
const scroll = (...kids) => h("div", { class: "scroll" }, ...kids);
const page = (cls, ...kids) => h("div", { class: "page " + cls }, ...kids);

// What someone is typing survives a redraw: fields are matched by their label, and only refilled if empty.
const fieldKey = (el, k) => `${el.tagName}:${el.name || el.getAttribute("aria-label") || el.placeholder || el.id || ""}:${k}`;
function typedFields() {
  const out = {}, seen = {};
  for (const el of $("#main").querySelectorAll("input:not([type=checkbox]):not([type=radio]):not([type=file]):not([type=hidden]), textarea")) {
    if (el.closest("#composer, .editor, .sheet, .addc, .edit-form")) continue;   // these have their own project-specific drafts
    const base = fieldKey(el, ""); const k = fieldKey(el, seen[base] = (seen[base] || 0) + 1);
    if (el.value && el.value !== el.defaultValue) out[k] = el.value;
  }
  return out;
}
function refill(saved) {
  const seen = {};
  for (const el of $("#main").querySelectorAll("input, textarea")) {
    if (el.closest("#composer, .editor, .sheet, .addc, .edit-form")) continue;   // these have their own project-specific drafts
    const base = fieldKey(el, ""); const k = fieldKey(el, seen[base] = (seen[base] || 0) + 1);
    if (saved[k] != null && (!el.value || el.value === el.defaultValue)) { el.value = saved[k]; el.dispatchEvent(new Event("input")); }
  }
}
let shownView = "", pendingRender = false;
const typingNow = () => { const a = document.activeElement; return !!a && a.closest?.("#main") && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== "checkbox"; };

function emptyState(projects) {
  return { project: { name: "", description: "" }, projects, channels: [], files: [], docs: [], links: [], history: [], boards: [], version: "", git: {} };
}
// The state of the current project. With no project yet (a new, empty data folder) there is nothing to load.
async function loadState(project = P) {
  if (!project) {
    const ps = await api("/api/projects");
    if (!ps.length) return emptyState(ps);
    project = ps[0].slug;
  }
  return api("/api/state", undefined, project);
}

// A hash may change again before either the project or the view finishes loading.
let renderId = 0;
function viewGuard() {
  const id = renderId, hash = location.hash;
  return () => id === renderId && hash === location.hash;
}
async function reloadState() {
  const current = viewGuard(), state = await loadState();
  if (!current()) return false;
  S = state; P = state.project.slug || "";
  return true;
}

async function render() {
  if (boardHolds > 0) return;
  pendingRender = false;
  const same = location.hash === shownView;
  // Keep the actual form (including its asynchronously loaded destination) until navigation or success.
  if (same && $("#main form.create-space, #main select[name=space]")) return;
  const keep = same ? typedFields() : {};
  renderId++;
  const current = viewGuard(), { slug } = parseHash();
  if (slug && slug !== P) {
    try {
      if (!S.projects.some(p => p.slug === slug)) {
        const projects = await api("/api/projects");
        if (!current()) return;
        if (!projects.some(p => p.slug === slug)) throw new Error("No such project.");
      }
      const state = await loadState(slug);
      if (!current()) return;
      if (state.project.slug !== slug) throw new Error("Couldn't open this project.");
      S = state; P = slug;
      localStorage.setItem("multaqa-project", P);
    } catch (err) {
      if (!current()) return;
      const target = location.hash;
      history.replaceState(null, "", location.pathname + (P ? R("home") : "#/"));
      const fallback = location.hash;
      await render();
      if (location.hash === fallback) $("#main").prepend(loadError(err.message, () => location.hash = target));
      return;
    }
  }
  if (!same) {
    sheetView?.leave();
    if ($("#ai-sr")) $("#ai-sr").textContent = "";
    editing = false; replyTo = showThread = null;
    $("#main").replaceChildren();
  }
  if (document.body.classList.contains("ai-open")) drawAI();
  await renderView(current);
  if (!current()) return;
  shownView = location.hash;
  if (Object.keys(keep).length) refill(keep);
}

const atHome = () => { const v = parseHash().view; return v === "projects" || v === "new-project" || v === "spaces" || v === "spaces/join" || v.startsWith("search-all/"); };
// where a view-only copy opens: its README, else its first doc, sheet or whiteboard
const copyStart = () => S.docs.length ? "doc/" + (S.docs.find(d => d.path === "README.md") || S.docs[0]).path
  : S.sheets.length ? "sheet/" + S.sheets[0].name : S.boards.length ? (S.boards[0].name === P ? "board" : "board/" + S.boards[0].name) : "";
async function renderView(current) {
  const { view } = parseHash();
  const home = atHome();
  if (COPY && (home || /^(home|todo|cal|files|guide)$|^(c|file|history)\//.test(view)) && copyStart()) { location.replace(location.pathname + R(copyStart())); return; }
  if (!P && !home) { location.hash = "#/"; return; }
  document.body.classList.toggle("at-home", home);
  if (!/^board(\/|$)/.test(view) || !LIVE || home) document.body.classList.remove("board-full");   // viewBoard turns it on when a board is shown
  $("#q").setAttribute("aria-label", home ? "Search all projects" : "Search this project");
  $("#q").placeholder = matchMedia("(max-width: 760px)").matches ? "Search" : home ? "Search all projects" : "Search this project";
  $("#ai-btn").hidden = home || !aiOn();   // the AI works inside one project
  if (home && !LIVE && (view.startsWith("spaces") || view === "new-project")) { toast(READ_ONLY); location.replace(location.pathname + location.search + "#/"); return; }
  if (home) {
    if (document.body.classList.contains("ai-open")) toggleAI();
    drawRail();
    document.title = "Multaqa";
    if (view === "new-project") return viewNewProject();
    loadingView(view === "projects" ? "Projects" : view.startsWith("spaces") ? "Spaces" : "Search");
    try { return view === "projects" ? await viewProjects() : view.startsWith("spaces") ? await viewSpaces(view === "spaces/join") : await viewSearch(view.slice(11), true); }
    catch (e) { if (current()) failedView(e); return; }
  }
  const VIEW = { home: "Overview", todo: "Tasks", cal: "Calendar", files: "Files", board: "Whiteboard", guide: "AI guide", newdoc: "New doc", "new-sheet": "New sheet" };
  const vname = VIEW[view] || (view.startsWith("c/") ? "#" + view.slice(2) : view.startsWith("doc/") || view.startsWith("edit/") ? (S.docs.find(d => d.path === view.replace(/^(doc|edit)\//, ""))?.title || "Doc")
    : view.startsWith("sheet/") ? (S.sheets || []).find(s => s.name === view.slice(6))?.title || "Sheet"
    : view.startsWith("search/") ? "Search" : view.startsWith("board/") ? "Whiteboard" : "");
  updateBadges(vname);
  if (!LIVE && /^(new-channel|new-board|new-sheet|newdoc|guide|edit\/)/.test(view)) {   // read-only: no create or edit pages
    toast(READ_ONLY);
    location.replace(location.pathname + location.search + R("home"));
    return;
  }
  drawRail(); drawNav();
  loadingView(vname || "Loading…");
  try {
    if (view === "home") return await viewHome();
    if (view === "new-channel") return viewNewChannel();
    if (view.startsWith("c/")) return await viewChannel(view.slice(2));
    if (view === "todo") return await viewTodo();
    if (view === "cal") return await viewCal();
    if (view === "board") return viewBoard(P);
    if (view.startsWith("board/")) return viewBoard(view.slice(6));
    if (view === "new-board") return viewNewBoard();
    if (view === "newdoc") return await viewEdit(null);
    if (view === "guide") return await viewEdit("@guide");
    if (view.startsWith("doc/")) return await viewDoc(view.slice(4));
    if (view === "new-sheet") return viewNewSheet();
    if (view.startsWith("sheet/")) return await viewSheet(view.slice(6));
    if (view.startsWith("edit/")) return await viewEdit(view.slice(5));
    if (view.startsWith("history/")) return await viewHistory(view.slice(8));
    if (view.startsWith("file/")) return await viewFile(view.slice(5));
    if (view === "files") return viewFiles();
    if (view.startsWith("search/")) return await viewSearch(view.slice(7));
    frame("Not found", "", scroll(page("", h("p", { class: "muted" }, "There's nothing at this address. Pick something in the sidebar."))));
  } catch (e) { if (current()) failedView(e); }
}

// ---------- overview ----------
async function viewHome() {
  const current = viewGuard();
  const channels = S.channels;
  const conversations = Promise.allSettled(channels.map(c => api("/api/channel/" + encodeURIComponent(c.name))));
  const [todo, evs] = await Promise.all([api("/api/todo"), api("/api/calendar")]);
  if (!current()) return;
  const today = localISO();
  const done = todo.filter(t => t.done).length, pct = todo.length ? Math.round(100 * done / todo.length) : 0;
  const who = me().toLowerCase();
  const open = todo.filter(t => !t.done);
  const mine = open.filter(t => who && (t.who || "").toLowerCase().includes(who));
  const decide = open.filter(t => t.group === "Decide");
  const now = new Date(), mins = now.getHours() * 60 + now.getMinutes();
  const upcoming = evs.filter(e => evLast(e) > today || (evLast(e) === today &&
    (!e.time || e.start < today || hm(e.time) + (e.duration || 60) > mins)))
    .sort((a, b) => a.start.localeCompare(b.start) || hm(a.time) - hm(b.time));
  const next = upcoming[0];
  const todays = upcoming.filter(e => e !== next && e.start <= today);
  const eventLink = e => RQ("event=" + encodeURIComponent(e.id), "cal");
  const eventTime = e => e.time ? clock(hm(e.time)) : "All day";
  const daysTo = d => Math.round((Date.parse(d + "T12:00:00") - Date.parse(today + "T12:00:00")) / 864e5);
  const hour = new Date().getHours();
  const hello = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const rowLink = (href, text, extra) => h("li", {}, h("a", { dir: "auto", href, html: inline(text) }), extra || null);
  const panel = (cls, title, ...kids) => h("section", { class: "panel " + cls }, h("h2", {}, title), ...kids);

  const meter = h("div", { class: "meter", role: "img", "aria-label": `${done} of ${todo.length} done` }, h("i"));
  meter.firstChild.style.width = pct + "%";

  const hero = h("section", { class: "hero" },
    h("p", { class: "hello" }, hello, me() ? [", ", h("bdi", {}, me())] : null),
    next ? h("a", { class: "event-link", href: eventLink(next) },
      h("span", { class: "when" }, daysTo(next.start) <= 0 ? "Today" : daysTo(next.start) === 1 ? "Tomorrow" : shortDate(next.start),
        " · ", eventTime(next)),
      h("h2", { dir: "auto", class: "next" }, evName(next)),
      next.where || next.who ? h("div", { class: "event-meta" }, next.where ? h("bdi", {}, next.where) : null,
        next.where && next.who ? " · " : "", next.who ? h("bdi", {}, next.who) : null) : null)
      : h("h2", { dir: "auto", class: "next" }, S.project.description || S.project.name),
    h("div", { class: "hero-meta" }, meter, h("span", {}, `${done} of ${todo.length} tasks done`),
      h("a", { href: R("todo") }, "See tasks")));

  const personal = (me() ? mine : open).slice(0, 7);
  const grid = h("div", { class: "overview" },
    hero,
    h("div", { class: "summary" },
      panel("p-mine", personal.length ? (me() ? "Yours to do" : "Open tasks") : me() ? "No open tasks for you" : "No open tasks",
        personal.length ? h("ul", { class: "rows" }, personal.map(t => rowLink(RQ("t=" + t.id, "todo"), t.text, t.ref ? h("bdi", { class: "chip ref" }, t.ref) : null))) : null),
      panel("p-decide", decide.length ? "Waiting on a decision" : "No pending decisions",
        decide.length ? h("ul", { class: "rows" }, decide.map(t => rowLink(RQ("t=" + t.id, "todo"), t.text))) : null),
      todays.length ? panel("p-today", h("a", { href: R("cal") }, "Also today"),
        h("ul", { class: "rows" }, todays.map(e => rowLink(eventLink(e), evName(e), h("span", {}, eventTime(e))))))
        : h("div", { class: "p-today muted" }, next?.start <= today ? "Nothing else today" : "Nothing scheduled today",
          " ", h("a", { href: R("cal") }, "See the calendar"))),
    panel("p-feed", "Latest in channels", h("span", { class: "muted", role: "status" }, "Loading…")));
  frame(S.project.name, "Overview", scroll(page("wide", grid)));
  const results = await conversations;
  if (!current()) return;
  const recent = [], failed = results.filter(r => r.status === "rejected").length;
  results.forEach((r, k) => {
    if (r.status === "fulfilled") for (const m of r.value.slice(-4)) recent.push({ ...m, ch: channels[k].name });
  });
  recent.sort((a, b) => b.at.localeCompare(a.at));
  $(".p-feed", grid).replaceWith(panel("p-feed", recent.length || failed ? "Latest in channels" : "No messages yet",
      failed ? loadError(failed === channels.length ? "Couldn't load conversations." : "Some conversations couldn't load.") : null,
      recent.length ? h("ul", { class: "feed" }, recent.slice(0, 6).map(m => h("li", {}, h("a", { href: RQ("m=" + m.id, "c/" + m.ch) },
        h("div", { class: "feed-meta" }, h("span", {}, h("b", {}, h("bdi", {}, m.by)), phoneMark(m), " ", h("bdi", {}, "#" + m.ch)),
          h("time", { datetime: m.at.replace(" ", "T"), title: dayLabel(day(m.at)) + ", " + time(m.at) }, stamp(m.at))),
        h("div", { dir: "auto", class: "one" }, plainPreview(m.text).slice(0, 160)))))) : null));
}

// ---------- home: pick a project ----------
async function viewProjects() {
  const current = viewGuard();
  const cards = !LIVE && !STATIC.home ? STATIC.projects.map(p => ({ ...p, channels: [] })) : await api("/api/home");
  if (!current()) return;
  const spaces = LIVE ? await api("/api/spaces") : [];
  if (!current()) return;
  if (!cards.length && LIVE) return viewNewProject(spaces);
  const today = localISO();
  const when = d => d === today ? "Today" : shortDate(d);
  const name = me();
  const card = c => {
      const un = c.channels.reduce((n, ch) => n + unread(ch, c.slug), 0);
      const host = c.site ? c.site.url.replace(/^https?:\/\//, "").replace(/\/$/, "") : "";
      return h("li", { class: "home-item" }, h("a", { class: "home-card", href: R("home", c.slug) },
        h("div", { class: "hc-head" }, mark(c, "big"),
          h("div", {}, h("h2", { dir: "auto" }, c.name), c.description ? h("p", { dir: "auto", class: "hc-desc", title: c.description }, c.description) : null),
          un ? h("span", { class: "badge", "aria-label": `${un} unread` }, un) : null),
        c.error ? h("p", { role: "alert" }, c.error) : h("dl", { class: "hc-facts" },
          h("div", { class: "hc-open" }, h("dt", {}, c.open_todo === 1 ? "Open task" : "Open tasks"), h("dd", {}, c.open_todo ?? "–")),
          h("div", { class: "hc-next" }, h("dt", {}, "Next"), h("dd", {}, c.next_event ?
            [when(c.next_event.start), h("bdi", {}, c.next_event.title.replace(/^(Milestone|Planned):\s*/i, ""))] : "None planned"))),
        c.error ? null : c.latest ? h("p", { class: "hc-latest" }, h("b", {}, h("bdi", {}, c.latest.by)), phoneMark(c.latest), " in ", h("bdi", {}, "#" + c.latest.channel), ", " + stamp(c.latest.at) + ": ", h("bdi", {}, c.latest.text))
          : h("p", { class: "hc-latest muted" }, "No messages yet.")),
        c.site ? h("a", { class: "hc-site", href: c.site.url, target: "_blank", rel: "noopener noreferrer", title: `Open ${c.name}'s live site in a new tab` },
          icon("external"), " ", host) : null);
  };
  const newCard = () => LIVE ? h("li", {}, h("a", { class: "home-card new write", href: "#/new-project" },
      h("span", { class: "mark plus big", "aria-hidden": "true" }, icon("plus")),
      h("h2", {}, "New project"), h("p", { class: "hc-desc" }, "Its own channels, tasks, calendar, docs and whiteboard."))) : null;
  let body;
  if (spaces.length > 1) {   // one section per space, saying who can see it
    body = h("div", { class: "spaces-home" }, ...spaces.map((sp, i) => {
      const mine = cards.filter(c => (c.space || spaces[0].id) === sp.id);
      return h("section", { class: "space-sec", "aria-label": sp.name },
        h("div", { class: "space-head" }, h("h2", { dir: "auto" }, sp.name), spaceWho(sp)),
        h("ul", { class: "home-grid", role: "list" }, ...mine.map(card), i === 0 ? newCard() : null));
    }));
  } else {
    body = h("div", {}, h("ul", { class: "home-grid", role: "list" }, ...cards.map(card), newCard()));
  }
  if (LIVE) {
    const actions = joinLink();
    $("a", actions).after(h("a", { class: "space-more", href: "#/spaces" }, "Spaces and who can see them"));
    body.prepend(actions);
  }
  frame("Projects", name ? `Welcome back, ${name.split(" ")[0]}. Pick a project to open.` : "Pick a project to open.", scroll(page("wide", body)));
}

// The first project and later projects share the same fields and validation.
function viewNewProject(spaces) {
  const first = !!spaces;
  const f = h("form", { class: "form-card project-form" + (first ? " first-project" : ""), onsubmit: async e => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(f));
    if (!data.space) { toast("Choose a space first."); return; }
    const who = String(data.who ?? me()).trim();
    if (!who) { toast("Type your name first."); return; }
    $("#me").value = who; localStorage.setItem("multaqa-me", who);
    delete data.who;
    const btn = $(".form-actions button", f); btn.disabled = true;
    try {
      const pr = await api("/api/projects", data);
      if (!f.isConnected) return;
      toast(`Created ${pr.name}`); location.hash = R("home", pr.slug);
    } catch (err) { toast(err.message); btn.disabled = false; }
  } },
    first || !me() || [...me()].length > 60 ? h("label", {}, "Your name", countText(h("input", { name: "who", dir: "auto", required: true, value: me(), placeholder: "e.g. Amira" }), 60)) : null,
    h("label", {}, "Project name", countText(h("input", { name: "name", dir: "auto", required: true, placeholder: "e.g. Community Garden" }), 60)),
    h("label", {}, "Description (optional)", countText(h("input", { name: "description", dir: "auto", placeholder: "One sentence" }), 200)),
    spacePicker(),
    h("details", {}, h("summary", {}, icon("right"), "Choose a project ID (optional)"),
      h("label", {}, "Project ID", countText(h("input", { name: "slug", pattern: "[a-z0-9][a-z0-9\\-]*", placeholder: "garden" }), 40),
        h("small", {}, "Use lowercase letters, digits and hyphens. Leave blank to use the project name."))),
    h("div", { class: "form-actions" }, h("button", { class: "btn primary", disabled: true, title: "Loading the spaces…" }, "Create project"),
      first ? null : h("a", { class: "btn", href: "#/" }, "Cancel")),
    h("p", { class: "muted" }, "A new project starts with #general and #claude-log, a task list, calendar, docs and its own whiteboard."));
  frame(first ? "No projects yet" : "New project", first ? "Create the first one to start." : "",
    scroll(page("narrow", first ? h("div", {}, joinLink(), f) : f)));
  (me() ? f.elements.name : f.elements.who).focus();
  fillSpaces(f, spaces);
}

// Who can see a space: "Only on this computer", or its GitHub members (and invites still open).
function spaceWho(sp) {
  if (sp.local_only) return h("span", { class: "space-tag local" }, "Only on this computer");
  const who = sp.members === null ? "Members: open GitHub to see" :
    sp.members?.length ? "Members: " + sp.members.join(", ") : "Only you";
  return h("span", { class: "space-tag" }, who + (sp.invited?.length ? ` · invited: ${sp.invited.join(", ")}` : ""));
}

// ---------- spaces: where projects live, and who can see them ----------
const onPhone = location.hostname.endsWith(".ts.net");
function joinLink() {
  return h("p", { class: "join-link" }, h("a", { class: "btn", href: "#/spaces/join" }, "Join your team's repo"),
    onPhone ? " Open Multaqa on the computer that runs it to join." : null);
}

async function viewSpaces(joining) {
  const current = viewGuard();
  const spaces = await api("/api/spaces");
  if (!current()) return;
  const rows = h("ul", { class: "space-list", role: "list" }, ...spaces.map(sp => h("li", { class: "space-row" },
    h("div", { class: "space-head" }, h("h2", { dir: "auto" }, sp.name), spaceWho(sp)),
    h("p", {}, "Phone access · ", h("bdi", {}, sp.phone_access || "Check on the host computer")),
    h("p", { class: "muted" }, sp.projects.length ? ["Projects · ", ...sp.projects.flatMap((id, i) =>
      [i ? ", " : "", S.projects.some(p => p.slug === id && p.space === sp.id) ? h("a", { href: R("home", id) }, id) : id])] : "No projects yet."),
    sp.github ? h("p", {}, h("a", { href: sp.github + "/settings/access", target: "_blank", rel: "noopener noreferrer" }, "Manage GitHub access")) :
      sp.local_only ? h("p", { class: "muted" }, "Sync doesn't back up this space. Keep a backup.") : null)));
  const form = onPhone ? null : spaceForm(joining);
  frame("Spaces", "Each project lives in one space.", scroll(page("narrow",
    h("div", {}, joinLink(), joining ? form : rows, joining ? rows : form))));
  if (joining && form) form.elements.url.focus();
}

function spaceForm(joining) {
  const url = countText(h("input", { name: "url", dir: "ltr", placeholder: "github.com/team/repo" }), 240);
  const address = h("label", {}, "Private GitHub repo link", url,
    h("small", {}, "Accept the invite and sign in to GitHub for Git on this computer. Set your Git name and email before saving changes."));
  const submit = h("button", { class: "btn primary" });
  const status = h("p", { role: "status", dir: "auto" });
  const error = h("p", { role: "alert", dir: "auto" });
  const f = h("form", { class: "form-card create-space", onsubmit: async e => {
    e.preventDefault();
    if (submit.disabled) return;
    const data = Object.fromEntries(new FormData(f));
    if (f.elements.who) {
      const who = data.who.trim();
      if (!who) { error.textContent = "Enter your name."; return; }
      $("#me").value = who; localStorage.setItem("multaqa-me", who);
      delete data.who;
    }
    if (!data.name.trim()) { error.textContent = "Enter a space name."; return; }
    error.textContent = "";
    status.textContent = data.kind === "clone" ? "Checking access and cloning the repo. This can take a few minutes…" : "Creating your space…";
    for (const el of f.elements) el.disabled = true;
    try {
      const sp = await api("/api/spaces", data);
      if (!f.isConnected) return;
      status.textContent = `Added ${sp.name}. Loading projects…`;
      toast(`Added ${sp.name}`);
      try {
        if (!(await reloadState()) || !f.isConnected) return;
        if (joining) location.hash = "#/spaces";
        else { f.remove(); await render(); }
      } catch { error.textContent = "Space added. Reload the page to see its projects."; }
    } catch (err) {
      for (const el of f.elements) el.disabled = false;
      selectKind();
      status.textContent = "";
      error.textContent = err.message;
    }
  } },
    h("h2", {}, "Add a space"),
    h("fieldset", { class: "space-kinds" }, h("legend", {}, "Where it lives"),
      ...[["github", "Create a private GitHub repo"], ["clone", "Join your team's repo"], ["local", "Only on this computer"]].map(([v, t]) =>
        h("label", { class: "radio" }, h("input", { type: "radio", name: "kind", value: v, checked: v === (joining ? "clone" : "github") }), t))),
    address,
    h("label", {}, "Space name", countText(h("input", { name: "name", dir: "auto", required: true, placeholder: "e.g. School team" }), 60)),
    me() ? null : h("label", {}, "Your name", countText(h("input", { name: "who", dir: "auto", required: true, placeholder: "e.g. Amira" }), 60)),
    h("small", {}, "Only the owner can open a new space by phone. Without an owner login, phone access stays off."),
    h("div", { class: "form-actions" }, submit, h("a", { class: "btn", href: "#/" }, "Back to projects")), status, error);
  function selectKind() {
    const kind = f.elements.kind.value;
    address.hidden = url.disabled = kind !== "clone";
    url.required = kind === "clone";
    submit.textContent = { clone: "Join repository", github: "Create private repository", local: "Add space" }[kind];
  }
  f.addEventListener("change", e => { if (e.target.name === "kind") selectKind(); });
  f.addEventListener("paste", e => {
    const link = e.clipboardData?.getData("text/plain").trim();
    if (!link || !/^(?:(?:https:\/\/(?:[\w.-]+@)?|ssh:\/\/git@)?github\.com(?::22)?\/|git@github\.com:)/i.test(link)) return;
    e.preventDefault();
    f.elements.kind.value = "clone"; selectKind();
    url.value = link; url.dispatchEvent(new Event("input")); url.focus();
  });
  selectKind();
  return f;
}

// ---------- new project / channel ----------
// The space choice of a new project: hidden while there is only one space. fillSpaces(form) loads the spaces into it
// and enables the form's submit button (the project can't be placed safely before the spaces are known).
function spacePicker() {
  return h("label", { class: "space-pick", hidden: true }, "Space (who can see it)", h("select", { name: "space", required: true }),
    h("small", {}, h("a", { href: "#/spaces" }, "Add a space"), " for a project only some people (or only you) should see."));
}
function fillSpaces(f, spaces) {
  (spaces?.length ? Promise.resolve(spaces) : api("/api/spaces")).then(sps => {
    if (!f.isConnected) return;
    if (!sps.length) throw new Error("No space");
    const sel = f.querySelector("select[name=space]");
    for (const sp of sps) {
      const who = sp.local_only ? "only on this computer" : sp.members?.length ? sp.members.join(", ") : sp.members === null ? "GitHub members" : "only you";
      sel.append(h("option", { value: sp.id }, `${sp.name} (${who})`));
    }
    sel.closest("label").hidden = sps.length < 2;
    const destination = h("small", { role: "status" });
    $(".form-actions", f).before(destination);
    const showDestination = () => {
      const sp = sps[sel.selectedIndex];
      destination.replaceChildren("Create in ", h("bdi", {}, sp.name), sp.local_only ? " · Local only" : "");
    };
    sel.addEventListener("change", showDestination);
    showDestination();
    const b = f.querySelector(".form-actions .btn.primary"); b.disabled = false; b.removeAttribute("title");
  }).catch(() => {
    const error = loadError("Couldn't load spaces.", () => { error.remove(); fillSpaces(f); });
    $(".form-actions", f).before(error);
  });
}
function viewNewChannel() {
  const current = viewGuard(), proj = P;
  const f = h("form", { class: "form-card", onsubmit: async e => {
    e.preventDefault(); if (needName()) return;
    try { const c = await api("/api/channels", Object.fromEntries(new FormData(e.target)), proj); if (!current() || !(await reloadState())) return; location.hash = R("c/" + c.name); }
    catch (err) { toast(err.message); }
  } },
    h("label", {}, "Name", h("div", { class: "prefix" }, h("span", {}, "#"), countText(h("input", { name: "name", required: true, pattern: "[a-z0-9][a-z0-9\\-]*", placeholder: "design" }), 40))),
    h("label", {}, "Topic", countText(h("input", { name: "topic", placeholder: "What this channel is for" }), 200)),
    h("div", { class: "form-actions" }, h("button", { class: "btn primary" }, "Create channel"), h("a", { class: "btn", href: R("home") }, "Cancel")));
  frame("New channel in " + S.project.name, "", scroll(page("narrow", f)));
  f.querySelector("input").focus();
}

// ---------- channel ----------
let replyTo = null, showThread = null;
const checkRead = () => $("#main .scroll")?.checkRead?.();
document.addEventListener("visibilitychange", checkRead);
async function viewChannel(name) {
  const current = viewGuard(), proj = P;
  const c = S.channels.find(x => x.name === name);
  if (!c) return frame("No such channel", "", scroll(page("", h("p", { class: "muted" }, "Pick a channel in the sidebar."))));
  const msgs = await api("/api/channel/" + encodeURIComponent(name));
  if (!current()) return;
  const seenBefore = seen[seenKey(name)];   // new since the last visit (none marked on a first visit)
  c.count = msgs.length;
  drawNav(); updateBadges("#" + name);
  const params = new URLSearchParams(location.search);
  const hit = params.has("key") ? msgs.find(m => m.key === params.get("key"))?.id?.toString() : params.get("m");

  const list = scroll();
  // replies sit under their top message, one level deep, in time order; a reply whose top message is gone stays in place
  const byKey = new Map(msgs.map(m => [m.key, m]));
  const kids = new Map();
  for (const m of msgs) if (m.thread && byKey.has(m.thread)) (kids.get(m.thread) || kids.set(m.thread, []).get(m.thread)).push(m);
  const order = [];
  for (const m of msgs) if (!(m.thread && byKey.has(m.thread))) order.push(m, ...(kids.get(m.key) || []));
  let prev = null, prevTop = null;
  for (const m of order) {
    const isReply = !!(m.thread && byKey.has(m.thread));
    if (!isReply && (!prevTop || day(prevTop.at) !== day(m.at))) list.append(h("div", { class: "divider", role: "separator" }, h("span", {}, dayLabel(day(m.at)))));
    const cont = !isReply && prev && prev === prevTop && prev.by === m.by && prev.via_phone === m.via_phone && day(prev.at) === day(m.at) && minutes(m.at) - minutes(prev.at) < 6;
    let text = m.text, quote = null;
    const re = text.match(replyHeader);
    if (re) {
      text = text.slice(re[0].length);
      if (!isReply) {   // its message is gone or out of view: say what it answered
        const orig = m.reply_to && byKey.get(m.reply_to);
        quote = h("a", { class: "quote", href: orig ? RQ("m=" + orig.id, "c/" + name) : null },
          h("b", {}, h("bdi", {}, re[2])), " ", orig ? orig.text.replace(/\s+/g, " ").slice(0, 90) : time(re[1]));
      }
    }
    const isNew = seenBefore !== undefined && m.id >= seenBefore;
    list.append(h("article", { class: "msg" + (isReply ? " reply" : "") + (isNew ? " new" : "") + (cont ? " cont" : "") + (isAI(m.by) ? " ai" : "") + (String(m.id) === hit ? " hit" : ""),
                               id: "m" + m.id, "data-key": m.key },
      h("div", { class: "gutter" }),
      h("div", { class: "body" },
        cont ? null : h("header", { class: "meta" }, h("bdi", { class: "who" }, m.by), phoneMark(m), isAI(m.by) ? h("span", { class: "app" }, "AI") : null,
          h("time", { class: "time", datetime: m.at.replace(" ", "T"), title: m.at }, isReply && day(m.at) !== day(byKey.get(m.thread).at) ? `${dayLabel(day(m.at))} ${time(m.at)}` : time(m.at))),
        quote, h("div", { class: "md", html: md(text) }), reactionRow(name, m)),
      h("button", { class: "msg-more", type: "button", "aria-label": "More message actions", "aria-expanded": "false",
        "aria-controls": "actions-" + m.id }, icon("more")),
      h("div", { class: "actions", id: "actions-" + m.id, role: "group", "aria-label": "Message actions" },
        cont ? h("time", { class: "time", datetime: m.at.replace(" ", "T") }, time(m.at), phoneMark(m)) : null,
        h("button", { class: "write", onclick: () => react(proj, name, m, "👍"), title: "Like", "aria-label": "Like" }, "👍"),
        h("button", { class: "write", onclick: e => emojiPicker(e.currentTarget, em => react(proj, name, m, em)), title: "Add a reaction", "aria-label": "Add a reaction" }, icon("smile")),
        isReply ? null : h("button", { class: "write", onclick: () => { replyTo = m; drawComposer(); } }, "Reply"),
        h("button", { onclick: () => navigator.clipboard?.writeText(text).then(() => toast("Copied")) }, "Copy"))));
    prev = m;
    if (!isReply) prevTop = m;   // day dividers and grouping follow the top messages, not the replies under them
  }
  if (!msgs.length) list.append(h("div", { class: "intro empty-art" }, h("img", { src: "icons/empty-channel.jpg", alt: "" }),
    h("p", { class: "muted" }, LIVE ? "No messages yet. Start the conversation below." : "No messages yet.")));
  const old = $("#main .scroll"), same = old && old.dataset.chan === name;
  const wasBottom = !same || old.scrollHeight - old.scrollTop - old.clientHeight < 80, top = same ? old.scrollTop : 0;
  list.dataset.chan = name;
  const nextUnread = () => document.getElementById("m" + (seen[seenKey(name, proj)] || 0));
  const jump = h("button", { class: "btn jump-new", type: "button", hidden: true,
    onclick: () => nextUnread()?.scrollIntoView({ block: "center" }) }, "New messages");
  frame("#" + name, c.topic, list, jump, composerFor(name));
  const firstNew = !same && !hit ? list.querySelector(".msg.new") : null;
  if (hit) { showThread = null; document.getElementById("m" + hit)?.scrollIntoView({ block: "center" }); }
  else if (!same && !showThread && firstNew && firstNew !== list.querySelector(".msg:last-of-type")) {
    firstNew.scrollIntoView({ block: "center" });   // a new reply to an older message: show it, not just the bottom
  }
  else if (showThread) { const k = showThread; showThread = null;   // just replied: show the reply under its message
    [...list.querySelectorAll(".msg")].filter(e => e.dataset.key === k || byKey.get(e.dataset.key)?.thread === k).pop()?.scrollIntoView({ block: "nearest" }); }
  else list.scrollTop = wasBottom ? list.scrollHeight : top;   // reading older messages: stay there
  if (hit) history.replaceState(null, "", location.pathname + location.hash);

  // Replies can sit far above the bottom. Advance in posting order only through messages in view.
  const reached = () => {
    if (!current() || !list.isConnected || document.hidden || !list.clientHeight) return;
    if (phoneWidth() && (document.body.matches(".ai-open, .nav-open") || $(".phone-menu[open]"))) return;
    const before = seen[seenKey(name)];
    let count = Math.min(before || 0, msgs.length);
    const bounds = list.getBoundingClientRect();
    // On a first visit the channel opens at the latest message. A search link can open anywhere.
    if (before == null && !hit && list.scrollHeight - list.scrollTop - list.clientHeight < 2) count = msgs.length;
    while (count < msgs.length) {
      const rect = document.getElementById("m" + count).getBoundingClientRect();
      if (rect.bottom <= bounds.top || rect.top >= bounds.bottom || Math.min(rect.bottom, bounds.bottom) - Math.max(rect.top, bounds.top) < Math.min(24, rect.height)) break;
      count++;
    }
    jump.hidden = count >= msgs.length;
    if (count !== before) { markSeen(name, count); drawNav(); updateBadges("#" + name); }
  };
  list.addEventListener("scroll", reached, { passive: true });
  list.checkRead = reached;
  reached();
}

function reactionRow(channel, m) {
  const proj = P;
  const r = m.reactions || {};
  const keys = Object.keys(r);
  if (!keys.length) return null;
  const mine = me();
  return h("div", { class: "reacts" }, keys.map(e => h("button", {
    type: "button", class: "react" + (r[e].includes(mine) ? " mine" : ""), disabled: !LIVE,
    title: r[e].join(", "), "aria-label": `${e} from ${r[e].join(", ")}`, "aria-pressed": String(r[e].includes(mine)),
    onclick: () => react(proj, channel, m, e, !r[e].includes(mine)),
  }, e, h("span", {}, String(r[e].length)))));
}
async function react(proj, channel, m, emoji, on = true) {
  const current = viewGuard();
  if (proj !== P || needName()) return;
  try { await api("/api/react", { channel, key: m.key, emoji, on }, proj); if (!current()) return; editing = false; await refresh(true); }
  catch (e) { toast(e.message); }
}

function composerFor(name) {
  const wrap = h("div", { class: "composer write", id: "composer" });
  wrap.dataset.channel = name;
  wrap.dataset.project = P;
  drawComposer(wrap);
  return wrap;
}
function drawComposer(wrap = $("#composer")) {
  if (!wrap) return;
  const name = wrap.dataset.channel, proj = wrap.dataset.project;
  const old = wrap.querySelector("textarea");
  const ta = h("textarea", { rows: 1, placeholder: `Message #${name}`, "aria-label": `Message #${name}`, dir: "auto" });
  countText(ta, 20000);
  const warning = S.channels.find(c => c.name === name)?.warning;
  const dk = `multaqa-msg:${proj}:${name}`;   // an unsent message is kept on this device, per channel
  let edits = 0;
  ta.addEventListener("input", () => {
    edits++;
    if (ta.value) localStorage.setItem(dk, ta.value); else localStorage.removeItem(dk);
  });
  ta.value = old ? old.value : (localStorage.getItem(dk) || "");
  const send = h("button", { class: "send", type: "button", title: "Send (Enter)", "aria-label": "Send" }, "Send");
  const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(240, ta.scrollHeight) + "px"; send.disabled = !!doSend.busy || !ta.value.trim(); };
  const wrapSel = (a, b = a) => {
    const s = ta.selectionStart, e = ta.selectionEnd, v = ta.value;
    ta.value = v.slice(0, s) + a + v.slice(s, e) + b + v.slice(e);
    ta.focus(); ta.selectionStart = s + a.length; ta.selectionEnd = e + a.length; ta.dispatchEvent(new Event("input"));
  };
  const doSend = async () => {
    if (needName()) return;
    let text = ta.value.trim();
    if (!text || !ta.reportValidity()) return;
    if (replyTo && !replyTo.key) text = `Re: ${replyTo.at} - ${replyTo.by}\n\n` + text;   // the server adds it when given reply_to
    if (replyTo?.key) showThread = replyTo.thread || replyTo.key;
    send.disabled = true;
    if (doSend.busy) return; doSend.busy = true;   // a second Enter while sending doesn't post twice
    const sent = ta.value, revision = edits, reply = replyTo;
    try {
      await api("/api/channel/" + encodeURIComponent(name), reply?.key ? { text, reply_to: reply.key } : { text }, proj);
      if (edits === revision && localStorage.getItem(dk) === sent) localStorage.removeItem(dk);
      if (!ta.isConnected) return;
      if (edits === revision && ta.value === sent) ta.value = "";
      if (replyTo === reply) replyTo = null;
      await refresh(true);
    } catch (e) { toast(e.message); if (ta.isConnected) showThread = null; }
    finally { doSend.busy = false; grow(); }
  };
  ta.addEventListener("input", grow);
  ta.addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !coarse.matches) { e.preventDefault(); doSend(); } });
  const addIns = ins => {
    // The composer may have been redrawn or closed while the file uploaded.
    const box = $("#composer");
    const target = box?.dataset.project === proj && box.dataset.channel === name ? $("textarea", box) : null;
    const v = target ? target.value : localStorage.getItem(dk) || "";
    const next = v + (v && !v.endsWith("\n") ? "\n" : "") + ins;
    if (target) { target.value = next; target.dispatchEvent(new Event("input")); }
    else localStorage.setItem(dk, next);
  };
  ta.addEventListener("paste", e => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); uploadAll(fs, addIns, proj); } });
  wrap.ondragover = e => { e.preventDefault(); wrap.classList.add("drop"); };
  wrap.ondragleave = () => wrap.classList.remove("drop");
  wrap.ondrop = e => { e.preventDefault(); wrap.classList.remove("drop"); uploadAll([...e.dataTransfer.files], addIns, proj); };
  send.addEventListener("click", doSend);
  const b = (label, title, fn) => h("button", { type: "button", title, "aria-label": title, onclick: fn }, label);
  wrap.replaceChildren(h("div", { class: "box" },
    replyTo ? h("div", { class: "reply-to" }, h("span", {}, "Replying to ", h("b", {}, h("bdi", {}, replyTo.by))),
      h("button", { type: "button", onclick: () => { replyTo = null; drawComposer(); }, "aria-label": "Cancel reply" }, "Cancel")) : null,
    warning ? h("div", { class: "small", role: "status" }, warning) : null,
    ta,
    h("div", { class: "send-row" },
      h("div", { class: "fmt" }, b(icon("attach"), "Attach a file", () => pickFiles(ins => { addIns(ins); ta.focus(); }, proj)),
        b(icon("smile"), "Emoji", e => emojiPicker(e.currentTarget, em => wrapSel(em, ""))),
        b(icon("bold"), "Bold", () => wrapSel("**")), b(icon("italic"), "Italic", () => wrapSel("*")),
        b(icon("code"), "Code", () => wrapSel("`")), b(icon("link"), "Link", () => wrapSel("[", "](https://)")),
        b(icon("list"), "Bulleted list", () => wrapSel("\n- ", ""))),
      h("span", { class: "hint" }, "Shift+Enter for a new line"), send)));
  overflowCue($(".fmt", wrap));
  grow();
  if (replyTo) ta.focus();
}

// ---------- files: upload, view ----------
async function uploadOne(file, proj) {
  if (file.size > 15 * 1024 * 1024) throw new Error(`${file.name} is over 15 MB.`);
  const data = await new Promise((ok, bad) => {
    const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1] || ""); r.onerror = () => bad(new Error("Couldn't read " + file.name)); r.readAsDataURL(file);
  });
  return api("/api/upload", { name: file.name, data }, proj);
}
async function uploadAll(files, onInsert, proj = P) {
  if (!files.length || needName()) return;
  if (onInsert && !confirm(`Upload to ${proj} Files now? Everyone on this project can see the files before you send. Removing a link leaves the file there.`)) return;
  for (const f of files) {
    try {
      toast("Uploading " + f.name + "…");
      const r = await uploadOne(f, proj);
      // Keep a plain non-Latin name in the message, with the safe ASCII name as its link target.
      const label = /^[\p{L}\p{M}\p{N} ._-]+$/u.test(f.name) && /[^\x00-\x7f]/.test(f.name) ? f.name : r.name.replace(/^\d{8}-\d{4}-/, "");
      const link = (r.kind === "image" ? "!" : "") + `[${label}](file:${r.name})`;
      if (onInsert) onInsert(link);
      toast(onInsert ? "Attached " + label : "Uploaded. Link: " + link);
    } catch (e) { toast(e.message); }
  }
  if (P === proj && await reloadState()) {
    drawNav();
    if (parseHash().view === "files") viewFiles();
  }
}
function pickFiles(onInsert, proj = P) {
  const inp = h("input", { type: "file", multiple: true, accept: ".png,.jpg,.jpeg,.gif,.webp,.pdf,.md,.html,.htm,.txt,.csv" });
  inp.addEventListener("change", () => uploadAll([...inp.files], onInsert, proj));
  inp.click();
}
async function viewFile(name) {
  const current = viewGuard();
  const f = (S.files || []).find(x => x.name === name);
  if (!f) return frame("File not found", "", scroll(page("", h("p", { class: "muted" }, "It may have been renamed. See Files in the sidebar."))));
  const url = fileUrl(name), label = name.replace(/^\d{8}-\d{4}-/, "");
  const size = f.size > 1e6 ? (f.size / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(f.size / 1e3)) + " KB";
  const tools = h("span", { class: "btn-row" },
    h("button", { class: "btn write", onclick: () => navigator.clipboard?.writeText(f.kind === "image" ? `![${label}](file:${name})` : `[${label}](file:${name})`).then(() => toast("Copied. Paste it into a message.")) }, "Copy link for a message"),
    h("a", { class: "btn", href: url + (f.kind === "html" && !LIVE ? ".txt" : ""), download: label }, "Download"));
  let body;
  if (f.kind === "image") body = scroll(page("wide", h("img", { class: "viewer-img", src: url, alt: label })));
  else if (f.kind === "pdf") body = h("iframe", { class: "viewer-frame", src: url, title: label });
  else if (f.kind === "html" && LIVE) body = h("iframe", { class: "viewer-frame", src: url, title: label, sandbox: "", referrerpolicy: "no-referrer" });
  else if (f.kind === "html") {   // read-only copy: published as text, shown in a frame with every permission off
    const fr = h("iframe", { class: "viewer-frame", title: label, sandbox: "", referrerpolicy: "no-referrer" });
    fr.srcdoc = await (await fetch(url + ".txt")).text();
    body = fr;
  }
  else {
    const text = await (await fetch(url)).text();
    body = scroll(page("", f.kind === "md" ? h("article", { class: "doc md", html: md(text) }) : h("pre", { class: "plain-text" }, text)));
  }
  if (!current()) return;
  frame(label, `${{ image: "Image", pdf: "PDF", html: "Web page (shown safely: no scripts)", md: "Markdown", text: "Text" }[f.kind]}, ${size}`, body, tools);
}
function viewFiles() {
  const files = S.files || [];
  const list = h("ul", { class: "results" }, files.map(f => h("li", {}, h("a", { href: R("file/" + f.name) },
    h("div", { class: "r-meta" }, h("span", { class: "chip" }, f.kind), h("span", {}, f.name.slice(0, 8).replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3"))),
    h("div", {}, f.name.replace(/^\d{8}-\d{4}-/, ""))))));
  frame("Files", files.length ? `${files.length} in ${S.project.name}` : "",
    scroll(page("", files.length ? list : h("p", { class: "muted" }, LIVE ? "No files yet. Upload a file here or attach one to a message." : "No files yet."))),
    LIVE ? h("button", { class: "btn", onclick: () => pickFiles(null) }, "Upload file") : null);
}

// ---------- emoji ----------
const EMOJI = ("😀 😄 😊 🙂 😉 😍 🤩 😎 🤔 😅 😂 🥲 😢 😮 😴 🙏 👍 👎 👏 🙌 💪 👀 ✅ ❌ ⚠️ ❓ ❗ 💡 🔥 ⭐ 🌙 ☀️ 🎉 🎯 🚀 📌 📎 📝 📅 📊 🔧 🐛 🧪 🔒 📱 💻 🖥️ 🎧 🎤 📖 🕌 🤲 ❤️ 💚 💛 🤝 ☕ 🍰").split(" ");
function emojiPicker(anchor, onPick) {
  document.querySelector(".emoji-pop")?.remove();
  const pop = h("div", { class: "emoji-pop", role: "dialog", "aria-label": "Pick an emoji" },
    ...EMOJI.map(e => h("button", { type: "button", "aria-label": e, onclick: () => { onPick(e); pop.remove(); } }, e)));
  document.body.append(pop);
  const r = anchor.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8)) + "px";
  const top = (window.visualViewport?.offsetTop || 0) + 8;
  const bottom = top + (window.visualViewport?.height || innerHeight) - 16 - pop.offsetHeight;
  const above = r.top - pop.offsetHeight - 6;
  pop.style.top = Math.max(top, Math.min(bottom, above < top ? r.bottom + 6 : above)) + "px";
  const close = e => { if (!pop.contains(e.target) && e.target !== anchor) { pop.remove(); document.removeEventListener("pointerdown", close); } };
  setTimeout(() => document.addEventListener("pointerdown", close), 0);
  pop.addEventListener("keydown", e => { if (e.key === "Escape") { pop.remove(); anchor.focus(); } });
  pop.querySelector("button").focus();
}

// Inline edits keep their original revision, even when a refresh brings a newer one.
const inlineEdits = new Map();
const editKey = (view, id) => P + "/" + view + "/" + id;
function trackEdit(form, view, item) {
  editing = true;
  const proj = P, key = editKey(view, item.id);
  const draft = inlineEdits.get(key) || { item, values: {} };
  inlineEdits.set(key, draft);
  for (const [name, value] of Object.entries(draft.values)) form.elements.namedItem(name).value = value;
  const remember = () => {
    draft.values = {};
    for (const el of form.querySelectorAll("input")) if (el.value !== el.defaultValue) draft.values[el.name] = el.value;
  };
  form.addEventListener("input", remember, true);
  form.addEventListener("submit", async e => {
    e.preventDefault();
    if (draft.saving || needName()) return;
    $(".edit-error", form)?.remove();
    remember();
    const sent = draft.values, data = Object.fromEntries(new FormData(form));
    if (data.duration) data.duration = Number(data.duration);
    const todo = view === "todo";
    draft.saving = true;
    try {
      const saved = await api(`/api/${todo ? "todo" : "calendar"}/${encodeURIComponent(item.id)}/edit`, changedOnly(data, item), proj);
      if (inlineEdits.get(key) !== draft) return;
      if (draft.values === sent) inlineEdits.delete(key);
      else {
        // Keep edits made during the request, even if a field was changed back to its original value.
        for (const name of Object.keys(sent)) if (!(name in draft.values)) draft.values[name] = item[name] ?? "";
        draft.item = saved;
      }
      if (P !== proj || parseHash().view !== view) return;
      editing = false; await refresh(true); toast(todo ? "Task changed" : "Event changed");
    } catch (err) {
      if (form.isConnected && form.closest("dialog[open]")) {
        const error = h("div", { class: "edit-error", role: "alert", dir: "auto" }, err.message);
        form.append(error);
        error.scrollIntoView({ block: "nearest" });
      } else toast(err.message, true);
    } finally { draft.saving = false; }
  });
  $(".cancel-edit", form).onclick = () => {
    remember();
    if (Object.keys(draft.values).length && !confirm("Discard your changes?")) return;
    inlineEdits.delete(key); editing = false; render();
  };
}
window.addEventListener("beforeunload", e => {
  if ([...inlineEdits.values()].some(d => Object.keys(d.values).length)) { e.preventDefault(); e.returnValue = ""; }
});

// ---------- TODO ----------
let todoFilter = "open", openComments = new Set();
const commentDrafts = new Map(), postingComments = new Set();
async function viewTodo() {
  const current = viewGuard(), proj = P;
  const items = await api("/api/todo");
  if (!current()) return;
  const hit = (location.search.match(/[?&]t=(t\d+)/) || [])[1];
  const who = me().toLowerCase();
  const matches = t => todoFilter === "all" || (todoFilter === "open" && !t.done) || (todoFilter === "done" && t.done) ||
    (todoFilter === "mine" && !t.done && who && (t.who || "").toLowerCase().includes(who));
  const target = hit && items.find(t => t.id === hit);
  if (target) {
    if (!matches(target)) todoFilter = "all";
    openComments.add(proj + "/" + hit);
    history.replaceState(null, "", location.pathname + location.hash);
  }
  const shown = items.filter(matches);
  const groups = Object.create(null);
  for (const t of shown) (groups[t.group || t.day || "Other"] ||= []).push(t);
  const done = items.filter(t => t.done).length;

  const tabs = h("div", { class: "tabs", role: "group", "aria-label": "Show" },
    ...[["open", "Open", items.length - done], ["mine", "Mine", null], ["done", "Done", done], ["all", "All", items.length]].map(([f, label, n]) =>
      h("button", { type: "button", "aria-pressed": String(f === todoFilter), class: f === todoFilter ? "on" : "", onclick: () => { todoFilter = f; render(); } },
        label, n != null ? h("span", { class: "n" }, n) : null)));

  const addForm = h("form", { class: "quick-add write", onsubmit: async e => {
    e.preventDefault(); if (needName()) return;
    try { await api("/api/todo", Object.fromEntries(new FormData(e.target)), proj); if (!current()) return; e.target.reset(); await refresh(true); } catch (err) { toast(err.message); }
  } },
    countText(h("input", { name: "text", placeholder: "Add a task", required: true, "aria-label": "New task" }), 300),
    countText(h("input", { name: "who", placeholder: "Who", size: 9, "aria-label": "Who" }), 120), countText(h("input", { name: "group", placeholder: "Group or day", size: 12, "aria-label": "Group or day" }), 120),
    h("button", { class: "btn primary" }, "Add task"));

  const row = t => {
    const cs = t.comments || [];
    const key = proj + "/" + t.id;
    const open = openComments.has(key) || t.id === hit;
    const input = countText(h("input", { placeholder: "Write a comment", "aria-label": "Comment", onfocus: () => editing = true, onblur: () => editing = false }), 5000);
    input.value = commentDrafts.get(key) || "";
    input.addEventListener("input", () => input.value ? commentDrafts.set(key, input.value) : commentDrafts.delete(key));
    const addC = async () => {
      const text = input.value;
      if (needName() || !text.trim() || !input.reportValidity() || postingComments.has(key)) return;
      postingComments.add(key);
      commentDrafts.set(key, text);
      try {
        await api(`/api/todo/${encodeURIComponent(t.id)}/comment`, { text }, proj);
        if (commentDrafts.get(key) === text) {
          commentDrafts.delete(key);
          const field = P === proj && $(".addc input", document.getElementById(t.id) || input);
          if (field && field.value === text) field.value = "";
        }
        if (current()) { editing = false; await refresh(true); }
      } catch (e) { toast(e.message); }
      finally { postingComments.delete(key); }
    };
    input.addEventListener("keydown", e => { if (e.key === "Enter") addC(); });
    const toggle = () => { openComments.has(key) ? openComments.delete(key) : openComments.add(key); render(); };
    return h("li", { class: "task" + (t.done ? " done" : "") + (open ? " open" : "") + (t.id === hit ? " hit" : ""), id: t.id },
      h("div", { class: "task-row" },
        h("input", { type: "checkbox", class: "check", checked: t.done, disabled: !LIVE, "aria-label": "Done: " + t.text.replace(/\*/g, ""),
          onchange: async e => {
            if (needName()) { e.target.checked = !e.target.checked; return; }
            const tick = e.target;
            tick.disabled = true;
            try { await api(`/api/todo/${encodeURIComponent(t.id)}/done`, { done: tick.checked }, proj); }
            catch (err) { tick.checked = t.done; toast(err.message, true); return; }
            finally { tick.disabled = false; }
            if (current()) await refresh(true).catch(err => toast(err.message, true));
          } }),
        h("button", { dir: "auto", class: "task-text", onclick: toggle, "aria-expanded": String(open) }, h("span", { html: inline(t.text) })),
        h("span", { class: "task-meta" },
          t.ref ? h("bdi", { class: "chip ref" }, t.ref) : null,
          t.who ? h("bdi", { class: "who" }, t.who) : null,
          h("button", { class: "ccount" + (cs.length ? "" : " zero"), onclick: toggle, "aria-expanded": String(open), "aria-label": cs.length ? `${cs.length} comments` : "Comment" }, cs.length ? `${cs.length} ${cs.length === 1 ? "comment" : "comments"}` : "Comment"))),
      open ? h("div", { class: "thread" },
        cs.map(c => h("div", { class: "comment" }, h("div", { class: "c-meta" }, h("b", {}, h("bdi", {}, c.by)), h("span", {}, dayLabel(day(c.at)) + ", " + time(c.at))),
          h("div", { class: "md", html: md(c.text) }))),
        cs.length ? null : h("p", { class: "muted" }, "No comments yet."),
        h("div", { class: "addc write" }, input, h("button", { class: "btn", onclick: addC }, "Comment"),
          h("button", { class: "btn", onclick: ev => editTodo(ev.currentTarget.closest(".thread"), t) }, "Edit task"))) : null);
  };
  const empty = todoFilter === "done" ? "No completed tasks yet."
    : todoFilter === "mine" ? (me() ? "No open tasks assigned to you." : "Add your name in the sidebar to see your tasks.")
    : items.length ? "All tasks are done." : LIVE ? "No tasks yet. Add the first one above." : "No tasks yet.";
  const progress = `${done} of ${items.length} done`;
  const fill = h("i");
  fill.style.width = (items.length ? 100 * done / items.length : 0) + "%";
  const body = scroll(page("", h("div", { class: "todo-head" }, tabs,
      h("div", { class: "todo-progress" }, h("div", { class: "meter wide", role: "img", "aria-label": progress }, fill),
        h("span", { "aria-hidden": "true" }, progress))),
    addForm,
    ...Object.entries(groups).map(([g, ts]) => h("section", { class: "task-group" }, h("h2", {}, g, h("span", { class: "n" }, ts.length)), h("ul", { class: "tasks" }, ts.map(row)))),
    shown.length ? null : h("div", { class: "empty-art" }, h("img", { src: "icons/empty-todo.jpg", alt: "" }),
      h("p", { class: "muted" }, empty))));
  frame("Tasks", "", body);
  for (const t of shown) {
    const draft = inlineEdits.get(editKey("todo", t.id)), box = draft && $(".thread", document.getElementById(t.id));
    if (box) editTodo(box, draft.item);
  }
  if (hit) $("#" + hit)?.scrollIntoView({ block: "center" });
}

function editTodo(box, t) {
  const f = h("form", { class: "quick-add edit-form" },
    countText(h("input", { name: "text", value: t.text, required: true, "aria-label": "Task" }), 300),
    countText(h("input", { name: "who", value: t.who || "", placeholder: "Who", size: 12, "aria-label": "Who" }), 120),
    countText(h("input", { name: "group", value: t.group || "", placeholder: "Group or day", size: 12, "aria-label": "Group or day" }), 120),
    countText(h("input", { name: "ref", value: t.ref || "", placeholder: "Ref", size: 6, "aria-label": "Reference" }), 120),
    h("button", { class: "btn primary" }, "Save"), h("button", { type: "button", class: "btn cancel-edit" }, "Cancel"),
    h("p", { class: "muted small" }, "The old values are kept in a comment."));
  trackEdit(f, "todo", t);
  box.replaceChildren(f);
  f.querySelector("[name=text]").focus();
}

// ---------- calendar (timeline) ----------
// ---------- calendar: Month, Week and Agenda views  ----------
const CAL = { view: localStorage.getItem("multaqa-cal-view") || "", at: null, pick: null, adding: false };
const calView = () => CAL.view || "month";
const addDays = (d, n) => { const x = dt(d); x.setDate(x.getDate() + n); return localISO(x); };
const weekStart = d => addDays(d, -((dt(d).getDay() + 6) % 7));   // weeks start on Monday
const monthStart = d => d.slice(0, 8) + "01";
const evLast = e => (e.end && e.end > e.start ? e.end : e.start);
const evKind = e => /milestone/i.test(e.title) ? "ms" : e.time ? "mt" : "ad";
const evName = e => cap(e.title.replace(/^Milestone:\s*/i, ""));
const hm = t => { const [a, b] = (t || "0:0").split(":").map(Number); return a * 60 + (b || 0); };
const clock = mins => new Date(2000, 0, 1, Math.floor(mins / 60), mins % 60).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
function calByDay(evs, from, to) {
  const m = {};
  for (const e of evs) for (let d = e.start < from ? from : e.start, n = 0; d <= evLast(e) && d <= to && n < 400; d = addDays(d, 1), n++) (m[d] ||= []).push(e);
  for (const k in m) m[k].sort((a, b) => (a.time ? 1 : 0) - (b.time ? 1 : 0) || hm(a.time) - hm(b.time) || a.title.localeCompare(b.title));
  return m;
}

async function viewCal() {
  const current = viewGuard(), proj = P;
  const evs = await api("/api/calendar");
  if (!current()) return;
  const today = localISO();
  const eventId = new URLSearchParams(location.search).get("event");
  const match = eventId && evs.find(e => e.id === eventId);
  if (match) CAL.at = CAL.pick = match.start;
  CAL.at ||= today; CAL.pick ||= today;
  const view = calView();
  const form = h("form", { class: "quick-add write cal-add", hidden: view !== "agenda" && !CAL.adding, onsubmit: async e => {
    e.preventDefault(); if (needName()) return;
    try { await api("/api/calendar", Object.fromEntries(new FormData(e.target)), proj); if (!current()) return; CAL.adding = false; e.target.reset(); await refresh(true); toast("Event added"); } catch (err) { toast(err.message); }
  } },
    h("label", { class: "dl" }, "From", h("input", { name: "start", type: "date", required: true, value: CAL.pick })), h("label", { class: "dl" }, "To (optional)", h("input", { name: "end", type: "date" })),
    h("input", { name: "time", type: "time", title: "Time, for a meeting (optional)", "aria-label": "Time" }),
    countText(h("input", { name: "title", placeholder: "What's happening", required: true, "aria-label": "What" }), 200), countText(h("input", { name: "who", placeholder: "Who", size: 10, "aria-label": "Who" }), 120),
    countText(h("input", { name: "where", placeholder: "Where or call link", size: 14, "aria-label": "Where" }), 300),
    h("button", { class: "btn primary" }, "Add event"),
    view !== "agenda" ? h("button", { type: "button", class: "btn", onclick: () => { CAL.adding = false; form.hidden = true; } }, "Cancel") : null);
  const newOn = d => { CAL.pick = d; CAL.adding = true; form.hidden = false; form.start.value = d; form.title.focus(); };

  // event details, opened from Month or Week
  const closeSheet = () => {
    const cancel = $(".cancel-edit", sheet);
    if (cancel) cancel.click(); else sheet.close();
  };
  const sheet = h("dialog", { class: "cal-sheet", oncancel: e => { e.preventDefault(); closeSheet(); }, onclick: e => { if (e.target === sheet) closeSheet(); } });
  const focusEvent = id => {
    const opener = [...grid.querySelectorAll("button[data-event]")].find(b => b.dataset.event === id);
    (opener || $(".cal-pick", grid))?.focus();
  };
  const openEv = e => {
    const when = (e.end && e.end > e.start ? `${shortDate(e.start)} – ${shortDate(e.end)}` : shortDate(e.start)) + (e.time ? `, ${clock(hm(e.time))}–${clock(hm(e.time) + (e.duration || 60))}` : "");
    const card = h("div", { class: "cal-card " + evKind(e) },
      h("div", { class: "cal-card-top" }, h("span", { class: "cal-swatch" }), h("h2", { dir: "auto", tabindex: "-1", autofocus: true, html: inline(evName(e)) }),
        dialogClose(closeSheet)),
      h("p", { class: "cal-when" }, when),
      e.who ? h("p", {}, h("b", {}, "Who "), h("bdi", {}, e.who)) : null,
      e.where ? h("p", {}, h("b", {}, "Where "), h("bdi", { html: inline(e.where) })) : null,
      e.notes ? h("p", { class: "muted", dir: "auto", html: inline(e.notes) }) : null,
      e.changed ? h("p", { class: "muted small" }, "Changed " + e.changed) : null,
      h("div", { class: "cal-card-actions" }, h("button", { class: "btn primary write", onclick: () => {
        if (needName()) sheet.close();   // the name field is outside this modal
        else editEvent(card, e);
      } }, "Edit")));
    sheet.setAttribute("aria-label", evName(e));
    sheet.dataset.event = e.id;
    sheet.replaceChildren(card);
    if (document.activeElement.dataset.event !== e.id) focusEvent(e.id);
    sheet.showModal();
  };
  const chip = (e, d) => h("button", { type: "button", "data-event": e.id, class: "cal-ev " + evKind(e) + (e.start < d ? " cont" : "") + (evLast(e) > d ? " more" : ""),
    title: evName(e) + (e.time ? " · " + clock(hm(e.time)) : ""), onclick: ev => { ev.stopPropagation(); openEv(e); } },
    e.time && e.start === d ? h("span", { class: "t" }, clock(hm(e.time))) : null, h("span", { dir: "auto", class: "n", html: inline(evName(e)) }));

  // the bar: ‹ Today ›, the period, the views, New event
  const step = dir => {
    const a = CAL.at;
    CAL.at = view === "week" ? addDays(a, 7 * dir) : (() => { const x = dt(monthStart(a)); x.setMonth(x.getMonth() + dir); return localISO(x); })();
    CAL.pick = view === "week" ? weekStart(CAL.at) : monthStart(CAL.at);   // the chosen day follows into the period shown
    if (CAL.at.slice(0, 7) === today.slice(0, 7) && view === "month") CAL.pick = today;
    render();
  };
  const phone = phoneWidth(), month = phone ? "short" : "long";
  const title = view === "week"
    ? (() => { const a = dt(weekStart(CAL.at)), b = dt(addDays(weekStart(CAL.at), 6));
        return a.getMonth() === b.getMonth() ? a.toLocaleDateString(undefined, { month, year: "numeric" })
          : `${a.toLocaleDateString(undefined, { month: "short" })} – ${b.toLocaleDateString(undefined, { month: "short", year: "numeric" })}`; })()
    : view === "month" ? dt(CAL.at).toLocaleDateString(undefined, { month, year: "numeric" }) : "Everything ahead";
  const setView = v => { CAL.view = v; localStorage.setItem("multaqa-cal-view", v); render(); };
  const nav = view !== "agenda" ? h("div", { class: "cal-nav" },
      h("button", { class: "icon-btn", "aria-label": view === "week" ? "Previous week" : "Previous month", onclick: () => step(-1) }, icon("left")),
      h("button", { class: "btn", onclick: () => { CAL.at = CAL.pick = today; render(); } }, "Today"),
      h("button", { class: "icon-btn", "aria-label": view === "week" ? "Next week" : "Next month", onclick: () => step(1) }, icon("right"))) : null;
  const bar = h("div", { class: "cal-bar" },
    phone ? null : h("h2", { class: "cal-title" }, title), phone ? null : nav,
    h("div", { class: "seg", role: "tablist", "aria-label": "Calendar view" }, ...[["month", "Month"], ["week", "Week"], ["agenda", "Agenda"]].map(([v, l]) =>
      h("button", { role: "tab", "aria-selected": String(v === view), class: v === view ? "on" : "", onclick: () => setView(v) }, l))),
    view !== "agenda" ? h("button", { class: "btn primary write cal-new", onclick: () => newOn(CAL.pick || today) }, "+ New event") : null);

  let grid;
  if (view === "month") {
    const start = monthStart(CAL.at), first = weekStart(start), m = start.slice(0, 7);
    const end = dt(start);
    end.setMonth(end.getMonth() + 1, 0);   // final day of this month
    const last = addDays(weekStart(localISO(end)), 6);
    const by = calByDay(evs, first, last), max = phone ? 0 : 3;
    const cells = [];
    const tabDay = CAL.pick >= first && CAL.pick <= last ? CAL.pick : CAL.at;
    const moveTo = cell => {
      if (!cell) return;
      $(".cal-cell[tabindex='0']", grid).tabIndex = -1;
      cell.tabIndex = 0;
      cell.focus();
    };
    for (let d = first, i = 0; d <= last; d = addDays(d, 1), i++) {
      const list = by[d] || [];
      cells.push(h("div", { class: "cal-cell" + (d.slice(0, 7) !== m ? " out" : "") + (d === today ? " today" : "") + (d === CAL.pick ? " cal-pick" : "") + (d < today ? " past" : ""),
        role: "gridcell", tabindex: d === tabDay ? "0" : "-1", "aria-label": shortDate(d) + (list.length ? `, ${list.length} event${list.length > 1 ? "s" : ""}` : ""),
        "aria-selected": String(d === CAL.pick),
        onkeydown: ev => {
          if (ev.target !== ev.currentTarget) return;   // let event buttons handle their own keys
          const right = getComputedStyle(grid).direction === "rtl" ? -1 : 1;
          const delta = { ArrowRight: right, ArrowLeft: -right, ArrowDown: 7, ArrowUp: -7 }[ev.key];
          if (delta) moveTo(cells[i + delta]);
          else if (ev.key === "Enter" || ev.key === " ") ev.currentTarget.click();
          else return;
          ev.preventDefault();
        },
        onclick: ev => {
          moveTo(ev.currentTarget);
          const old = $(".cal-pick", grid);
          old?.classList.remove("cal-pick");
          old?.setAttribute("aria-selected", "false");
          CAL.pick = d;
          ev.currentTarget.classList.add("cal-pick");
          ev.currentTarget.setAttribute("aria-selected", "true");
          if (phone) $(".cal-daylist", grid).replaceWith(dayList());
        },
        ondblclick: () => newOn(d) },
        h("span", { class: "cal-num" }, String(dt(d).getDate())),
        phone ? (list.length ? h("span", { class: "cal-dots" }, ...list.slice(0, 3).map(e => h("i", { class: evKind(e) }))) : null)
          : h("div", { class: "cal-evs" }, ...list.slice(0, max).map(e => chip(e, d)),
            list.length > max ? h("button", { type: "button", class: "cal-more", onclick: ev => { ev.stopPropagation(); CAL.at = CAL.pick = d; setView("week"); } }, `+${list.length - max} more`) : null)));
    }
    const heads = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((w, i) => h("div", { class: "cal-wd" }, phone ? w[0] : dt(addDays(first, i)).toLocaleDateString(undefined, { weekday: "short" })));
    const dayList = () => h("div", { class: "cal-daylist" },
      h("h3", {}, shortDate(CAL.pick) + (CAL.pick === today ? " · Today" : "")),
      (by[CAL.pick] || []).length ? h("div", { class: "cal-list" }, ...(by[CAL.pick] || []).map(e => chip(e, CAL.pick)))
        : h("p", { class: "muted" }, "Nothing this day. ", h("button", { class: "linkish write", onclick: () => newOn(CAL.pick) }, "Add an event")));
    grid = h("div", { class: "cal-month" + (phone ? " compact" : "") }, h("div", { class: "cal-grid", role: "grid", "aria-label": title }, ...heads, ...cells), phone ? dayList() : null);
  } else if (view === "week" && phoneWidth()) {   // a phone is too narrow for 7 columns: the week as a list of days
    const first = weekStart(CAL.at), days = [...Array(7)].map((_, i) => addDays(first, i)), by = calByDay(evs, first, days[6]);
    grid = h("div", { class: "cal-weeklist" }, ...days.map(d => h("section", { class: "cal-wl-day" + (d === today ? " today" : "") + (d < today ? " past" : "") },
      h("h3", {}, h("span", { class: "cal-num" }, String(dt(d).getDate())), dt(d).toLocaleDateString(undefined, { weekday: "long" }), d === today ? h("span", { class: "tl-today" }, "Today") : null),
      (by[d] || []).length ? h("div", { class: "cal-list" }, ...by[d].map(e => chip(e, d)))
        : h("button", { class: "linkish muted write cal-wl-add", onclick: () => newOn(d) }, "Nothing planned · Add"))));
  } else if (view === "week") {
    const first = weekStart(CAL.at), days = [...Array(7)].map((_, i) => addDays(first, i)), by = calByDay(evs, first, days[6]);
    const timed = days.map(d => (by[d] || []).filter(e => e.time && e.start === d));
    const allday = days.map(d => (by[d] || []).filter(e => !(e.time && e.start === d)));
    let h0 = 8, h1 = 20;
    for (const col of timed) for (const e of col) { h0 = Math.min(h0, Math.floor(hm(e.time) / 60)); h1 = Math.max(h1, Math.ceil((hm(e.time) + (e.duration || 60)) / 60)); }
    const HOUR = phoneWidth() ? 52 : 56, top = mins => (mins - h0 * 60) / 60 * HOUR, nowM = hm(new Date().toTimeString().slice(0, 5));
    const col = (d, list) => {
      // side by side when they overlap
      const lanes = [], placed = list.map(e => { const a = hm(e.time), b = a + (e.duration || 60); let k = lanes.findIndex(end => end <= a); if (k < 0) { k = lanes.length; lanes.push(b); } else lanes[k] = b; return { e, a, b, k }; });
      const n = Math.max(1, lanes.length);
      return h("div", { class: "cal-col" + (d === today ? " today" : ""), ondblclick: ev => { if (ev.target.classList.contains("cal-col")) newOn(d); } },
        ...placed.map(({ e, a, b, k }) => h("button", { type: "button", "data-event": e.id, class: "cal-block " + evKind(e), onclick: () => openEv(e),
          style: { top: `${top(a)}px`, height: `${Math.max(24, top(b) - top(a) - 2)}px`, left: `calc(${k * 100 / n}% + 2px)`, width: `calc(${100 / n}% - 4px)` } },
          h("span", { dir: "auto", class: "n", html: inline(evName(e)) }), h("span", { class: "t" }, `${clock(a)} – ${clock(b)}`))),
        d === today && nowM >= h0 * 60 && nowM <= h1 * 60 ? h("div", { class: "cal-now", style: { top: `${top(nowM)}px` } }) : null);
    };
    grid = h("div", { class: "cal-week" },
      h("div", { class: "cal-wkhead" }, h("div", {}), ...days.map(d => h("button", { type: "button", class: "cal-wkday" + (d === today ? " today" : ""), onclick: () => newOn(d) },
        h("span", {}, dt(d).toLocaleDateString(undefined, { weekday: "short" })), h("b", {}, String(dt(d).getDate()))))),
      allday.some(l => l.length) ? h("div", { class: "cal-allday" }, h("div", { class: "cal-hl" }, "all day"), ...days.map((d, i) => h("div", { class: "cal-adcell" }, ...allday[i].map(e => chip(e, d))))) : null,
      h("div", { class: "cal-hours", style: { "--hour": `${HOUR}px` } },
        h("div", { class: "cal-hl-col" }, ...[...Array(h1 - h0)].map((_, i) => h("div", { class: "cal-hl", style: { height: `${HOUR}px` } }, new Date(2000, 0, 1, h0 + i).toLocaleTimeString(undefined, { hour: "numeric" })))),
        ...days.map((d, i) => col(d, timed[i]))));
  } else {
    const days = {};
    for (const e of evs) (days[e.start] ||= []).push(e);
    const keys = Object.keys(days).sort();
    grid = keys.length ? h("ol", { class: "timeline" }, ...keys.map(d => h("li", { class: "tl" + (d === today ? " now" : "") + (d < today ? " past" : "") },
      h("div", { class: "tl-date" }, h("span", { class: "tl-day" }, String(dt(d).getDate())),
        h("span", { class: "tl-sub" }, dt(d).toLocaleDateString(undefined, { weekday: "short", month: "short" })), d === today ? h("span", { class: "tl-today" }, "Today") : null),
      h("div", { class: "tl-events" }, days[d].map(e => h("div", { "data-event": e.id, class: "ev" + (/milestone/i.test(e.title) ? " milestone" : "") },
        h("div", { dir: "auto", class: "ev-title", html: inline(evName(e)) }),
        h("div", { class: "ev-meta" }, /milestone/i.test(e.title) ? h("span", { class: "chip ref" }, "Milestone") : null,
          e.time ? h("span", { class: "chip" }, `${clock(hm(e.time))}, ${e.duration || 60} min`) : null,
          e.end ? h("span", {}, "Until " + shortDate(e.end)) : null, e.who ? h("bdi", {}, e.who) : null,
          e.where ? h("bdi", { html: inline(e.where) }) : null,
          h("button", { class: "linkish write", onclick: ev => editEvent(ev.currentTarget.closest(".ev"), e) }, "Edit")),
        e.notes ? h("div", { class: "muted", dir: "auto", html: inline(e.notes) }) : null,
        e.changed ? h("div", { class: "muted small" }, "Changed " + e.changed) : null))))))
      : h("p", { class: "muted pad" }, "No events yet. Add the first one above.");
  }
  // A refresh after Save or Cancel replaces the opening button too.
  const previous = $(".cal-sheet[open]")?.dataset.event;
  const body = scroll(page("cal-page", bar, form, grid), sheet);
  const download = h("a", { class: "btn", href: LIVE ? `/api/calendar.ics?p=${encodeURIComponent(P)}` : `${P}.ics`, download: `${P}.ics` }, "Export .ics");
  if (phone) {
    const options = h("div", { id: "cal-options", popover: "auto" }, download);
    frame([h("span", { class: "sr-only" }, "Calendar "), h("span", { class: "cal-title" }, title)], "", body,
      [nav, h("button", { class: "btn", popovertarget: options.id, "aria-label": "Calendar options" }, icon("more")), options]);
  } else frame("Calendar", "", body, download);
  if (previous) focusEvent(previous);
  sheet.addEventListener("keydown", e => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeSheet(); } });
  for (const row of grid.querySelectorAll(".ev[data-event]")) {
    const draft = inlineEdits.get(editKey("cal", row.dataset.event));
    if (draft) editEvent(row, draft.item);
  }
  if ($(".edit-form", grid)) return;
  if (view !== "agenda") {
    const draft = evs.map(e => inlineEdits.get(editKey("cal", e.id))).find(Boolean);
    if (draft) { openEv(draft.item); editEvent($(".cal-card", sheet), draft.item); return; }
  }
  if (match) {
    history.replaceState(null, "", location.pathname + location.hash);
    openEv(match); return;
  }
  if (location.search) return;
  requestAnimationFrame(() => {
    if (view === "agenda") { const now = $("#main .tl.now") || [...document.querySelectorAll("#main .tl:not(.past)")][0]; now?.scrollIntoView({ block: "start" }); }
    if (view === "week") { const hrs = $("#main .cal-hours"), sc = $("#main .scroll"); if (hrs && sc) sc.scrollTop = Math.max(0, hrs.offsetTop - 8); }
  });
}

function editEvent(box, e) {
  const f = h("form", { class: "quick-add edit-form" },
    h("label", { class: "dl" }, "From", h("input", { name: "start", type: "date", value: e.start, required: true })),
    h("label", { class: "dl" }, "To", h("input", { name: "end", type: "date", value: e.end || "" })),
    h("input", { name: "time", type: "time", value: e.time || "", "aria-label": "Time" }),
    h("input", { name: "duration", type: "number", min: 5, max: 600, step: 5, value: e.duration || "", placeholder: "min", size: 4, "aria-label": "Minutes" }),
    countText(h("input", { name: "title", value: e.title, required: true, "aria-label": "What" }), 200),
    countText(h("input", { name: "who", value: e.who || "", placeholder: "Who", "aria-label": "Who" }), 120),
    countText(h("input", { name: "where", value: e.where || "", placeholder: "Where or call link", "aria-label": "Where" }), 300),
    countText(h("input", { name: "notes", value: e.notes || "", placeholder: "Notes", "aria-label": "Notes" }), 2000),
    h("button", { class: "btn primary" }, "Save"), h("button", { type: "button", class: "btn cancel-edit" }, "Cancel"));
  trackEdit(f, "cal", e);
  box.replaceChildren(f);
  f.querySelector("[name=title]").focus();
}

// ---------- whiteboard ----------
// The board frame says when it is ready, answers "flushed" after saving, and asks to close on Escape.
const boardReady = new WeakSet();
const boardWaits = new Map();
window.addEventListener("message", e => {
  const fr = $("#main iframe.boardframe");
  if (!fr || e.source !== fr.contentWindow || !e.data) return;
  const want = (() => { try { return new URL(fr.src).origin; } catch { return ""; } })();
  if (e.origin !== want) return;
  if (e.data.type === "multaqa:ready") boardReady.add(e.source);
  else if (e.data.type === "multaqa:flushed") { if (e.data.ok) boardForce($(".board-exit"), false); boardWaits.get(e.data.id)?.(!!e.data.ok); boardWaits.delete(e.data.id); }
  else if (e.data.type === "multaqa:escape") $(".board-exit")?.click();
});
function boardFlush(win, origin, ms = 12000) {
  return new Promise(res => {
    const id = Math.random().toString(36).slice(2);
    const t = setTimeout(() => { boardWaits.delete(id); res(false); }, ms);
    boardWaits.set(id, ok => { clearTimeout(t); res(ok); });
    win.postMessage({ type: "multaqa:flush", id }, origin);
  });
}
// Leaving the board by any other way than Close (browser Back, a link, a typed address): same handshake.
// Returns true when the route may change; false when the board kept the person here (and said why).
let boardHolds = 0;   // handlers waiting on a board flush; rendering waits while any is
async function boardLeaveOk() {
  const fr = $("#main iframe.boardframe");
  if (!fr || fr.dataset.leaving || !fr.contentWindow || !boardReady.has(fr.contentWindow)) return true;
  const { slug, view } = parseHash();
  const nm = slug && slug !== P ? null : view === "board" ? P : view.startsWith("board/") ? view.slice(6) : null;
  if (nm !== null && boardUrl(nm) === fr.getAttribute("src")) return true;   // same board: nothing is leaving
  const btn = $(".board-exit");
  if (btn?.dataset.force) { boardForce(btn, false); return true; }   // "Close anyway" is for the very next attempt
  const ok = await boardFlush(fr.contentWindow, new URL(fr.src).origin);
  if (ok) { boardForce(btn, false); return true; }
  boardForce(btn, true);
  toast("The whiteboard hasn't saved your last change yet. Check the connection and try again, or close anyway.", true);
  return false;
}
function boardForce(btn, on) {
  if (!btn) return;
  if (on) { btn.dataset.force = "1"; btn.lastChild.textContent = " Close anyway"; }
  else if (btn.dataset.force) { delete btn.dataset.force; btn.lastChild.textContent = " Close"; }
}
function boardUrl(name) {
  const base = location.hostname.endsWith(".ts.net") ? S.board_base_ts : S.board_base;
  const item = new URLSearchParams(location.search).get("item");
  return base ? `${base}/?b=${encodeURIComponent(name)}` + (item ? "&item=" + encodeURIComponent(item) : "") : "";
}
function viewBoard(name) {
  const b = (S.boards || []).find(x => x.name === name);
  if (!b) return frame("No such whiteboard", "", scroll(page("", h("p", { class: "muted" }, "Pick a whiteboard in the sidebar."))));
  const url = LIVE ? boardUrl(name) : "";
  document.body.classList.toggle("board-full", !!url);   // the whiteboard takes the whole screen
  const shown = $("#main iframe.boardframe");
  if (url && shown && shown.getAttribute("src") === url) return;   // a refresh must not reload the board (it would drop what's being typed)
  if (url) {
    // Full screen: only a thin bar with a clear way out, then the board.
    const leave = () => { const f = $("#main iframe.boardframe"); if (f) f.dataset.leaving = "1"; if (viewBoard.came) history.back(); else location.hash = R("home"); };
    // Close: the board finishes any edit and confirms everything reached the server before it goes away.
    const exit = async () => {
      const btn = $(".board-exit"), fr = $("#main iframe.boardframe");
      if (btn?.dataset.force) { boardForce(btn, false); return leave(); }
      if (!fr?.contentWindow || !boardReady.has(fr.contentWindow)) return leave();
      btn.disabled = true; btn.lastChild.textContent = " Saving…";
      const ok = await boardFlush(fr.contentWindow, new URL(url).origin);
      if (ok) return leave();
      btn.disabled = false; boardForce(btn, true);
      toast("The whiteboard hasn't saved your last change yet. Check the connection and try again, or close anyway.", true);
    };
    $("#main").replaceChildren(
      h("div", { class: "board-bar" },
        h("button", { type: "button", class: "board-exit", onclick: exit, title: "Close the whiteboard (Esc)" },
          icon("close"), document.createTextNode(" Close")),
        h("h1", { class: "board-title" }, h("bdi", {}, b.title), h("span", { class: "board-proj" }, " · ", h("bdi", {}, S.project.name))),
        h("a", { class: "board-tab", href: url, target: "_blank", rel: "noopener", title: "Open the whiteboard in its own tab" }, "Open in a new tab")),
      h("iframe", { class: "boardframe", src: url, title: "Whiteboard: " + b.title, allow: "fullscreen" }));
  } else if (!LIVE && STATIC) {
    staticBoard(b);   // the read-only copy has no whiteboard server: draw the board from boards/<name>.json
  } else {
    frame(b.title, LIVE ? (location.hostname.endsWith(".ts.net") ? "The whiteboard isn't shared over Tailscale yet: see the README." : "The whiteboard isn't running. Start the app without --no-board.") : "Read-only copy: the boards as text",
      scroll(page("", h("div", { class: "doc md", html: md(STATIC ? (STATIC.p[P] || {}).board || "" : "") }))));
  }
}
// Read-only copy only: the board drawn from its JSON as plain DOM + SVG, with drag to pan, wheel / pinch / buttons to
// zoom and Fit. Nothing is editable. When the JSON is missing it falls back to the board as text.
const SB_PAL = { // name: [fill, line] (the same colours as the whiteboard)
  ink: ["#ffffff", "#1e1e1e"], yellow: ["#fff3a3", "#b08800"], orange: ["#ffd8a8", "#e8590c"], pink: ["#ffc9de", "#d6336c"],
  green: ["#c3f0c8", "#2f9e44"], blue: ["#c5e3ff", "#1971c2"], purple: ["#e0d4ff", "#7048e8"], gray: ["#e9ecef", "#868e96"],
};
function sbRich(el, text) {   // **bold** and `code` only; everything else stays plain text
  for (const part of String(text || "").split(/(\*\*[^*]+\*\*|`[^`]+`)/)) {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) el.append(h("b", {}, part.slice(2, -2)));
    else if (part.startsWith("`") && part.endsWith("`") && part.length > 2) el.append(h("code", {}, part.slice(1, -1)));
    else if (part) el.append(part);
  }
}
function staticBoard(b) {
  const asText = () => frame(b.title, "Read-only copy: the boards as text",
    scroll(page("", h("div", { class: "doc md", html: md((STATIC.p[P] || {}).board || "") }))));
  const view = h("div", { class: "sb-view", tabindex: "0", role: "group", "aria-label": "Whiteboard " + b.title + ", drawn read-only. Drag to move, scroll or pinch to zoom, plus and minus keys zoom, 0 fits." },
    h("p", { class: "sb-load muted" }, "Drawing the board…"));
  const pane = h("div", { class: "sb" }, view);
  frame(b.title, COPY ? "View only" : "Read-only demo", pane);
  const url = "boards/" + encodeURIComponent(b.name) + ".json";
  fetch(url, { cache: "no-store" }).then(r => r.ok ? r.json() : Promise.reject(new Error(r.status))).then(data => {
    if (!view.isConnected) return;   // the person went elsewhere meanwhile
    const placed = new Set((data.elements || []).filter(e => e && typeof e.x === "number" && e.type !== "arrow").map(e => e.id));
    // an arrow has a place of its own (x, y to x2, y2) or joins two items by id
    const els = (data.elements || []).filter(e => e && (e.type !== "arrow" ? placed.has(e.id)
      : (placed.has(e.from) || typeof e.x === "number") && (placed.has(e.to) || typeof e.x2 === "number")));
    if (!els.length) throw new Error("empty");
    drawStaticBoard(pane, view, b, els);
  }).catch(() => { if (view.isConnected) asText(); });
}
function drawStaticBoard(pane, view, b, els) {
  const NS = "http://www.w3.org/2000/svg";
  const world = h("div", { class: "sb-world" });
  const lines = document.createElementNS(NS, "svg");
  lines.setAttribute("class", "sb-lines");
  lines.innerHTML = '<defs><marker id="sb-head" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path class="sb-head" d="M0 0 L10 5 L0 10 z"/></marker></defs>';
  const byId = new Map(els.map(e => [e.id, e]));
  const nodes = new Map();
  const order = { frame: 0, rect: 1, ellipse: 1, diamond: 1, text: 2, sticky: 3 };
  const fill = c => (SB_PAL[c] || SB_PAL.ink)[0], line = c => (SB_PAL[c] || SB_PAL.ink)[1];
  world.append(lines);
  view.replaceChildren(world);   // attached first: the boxes are measured below
  for (const e of [...els].sort((a, c) => (order[a.type] ?? 4) - (order[c.type] ?? 4))) {
    if (e.type === "arrow" || e.type === "pen") continue;
    const c = e.color || (e.type === "sticky" ? "yellow" : e.type === "frame" ? "none" : "ink");
    const d = h("div", { class: "sb-el sb-" + e.type + (e.color ? " " + e.color : "") });
    d.style.left = e.x + "px"; d.style.top = e.y + "px"; d.style.width = (e.w || 200) + "px";
    if (e.type !== "text") d.style.minHeight = (e.h || 100) + "px";
    if (e.type === "frame") {
      d.style.height = (e.h || 400) + "px";
      if (c !== "none") d.style.background = fill(c) + "66";
      d.append(h("div", { dir: "auto", class: "sb-ftitle" }, e.text || ""));
    } else {
      if (e.type === "sticky" || e.type === "rect" || e.type === "ellipse") d.style.background = fill(c);
      if (e.type === "text" && c !== "ink") d.style.color = line(c);
      if (e.type === "sticky") d.style.setProperty("--rot", (((e.id || "").split("").reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 997, 7) / 997 - .5) * 2.4).toFixed(2) + "deg");
      const t = h("div", { dir: "auto", class: "sb-txt" });
      t.style.fontSize = (e.fontSize || (e.type === "text" ? 20 : 16)) + "px";
      if (e.align) t.style.textAlign = e.align;
      sbRich(t, e.text);
      d.append(t);
    }
    world.append(d); nodes.set(e.id, d);
  }
  const rect = e => { const n = nodes.get(e.id); return n ? { x: e.x, y: e.y, w: n.offsetWidth, h: n.offsetHeight } : null; };
  const edge = (r, from, to) => {   // where the line from the box's centre toward `to` leaves the box
    const cx = r.x + r.w / 2, cy = r.y + r.h / 2, dx = to.x - cx, dy = to.y - cy;
    if (!dx && !dy) return { x: cx, y: cy };
    const t = Math.min(dx ? r.w / 2 / Math.abs(dx) : Infinity, dy ? r.h / 2 / Math.abs(dy) : Infinity);
    return { x: cx + dx * t, y: cy + dy * t };
  };
  const center = r => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
  for (const e of els) {
    if (e.type === "arrow") {
      const fe = byId.get(e.from), te = byId.get(e.to), fr = fe && rect(fe), tr = te && rect(te);
      let a = fr ? center(fr) : { x: e.x, y: e.y }, z = tr ? center(tr) : { x: e.x2 ?? e.x, y: e.y2 ?? e.y };
      const a2 = fr ? edge(fr, a, z) : a, z2 = tr ? edge(tr, z, a) : z;
      const ln = document.createElementNS(NS, "line");
      for (const [k, v] of Object.entries({ x1: a2.x, y1: a2.y, x2: z2.x, y2: z2.y, "marker-end": "url(#sb-head)" })) ln.setAttribute(k, v);
      ln.setAttribute("class", "sb-arrow"); lines.append(ln);
    } else if (e.type === "pen" && Array.isArray(e.points) && e.points.length > 1) {
      const p = document.createElementNS(NS, "polyline");
      p.setAttribute("points", e.points.map((v, i) => (i % 2 ? e.y : e.x) + v).join(" ")   /* x, y, x, y… */);
      p.setAttribute("class", "sb-pen"); lines.append(p);
    }
  }
  // the board's extent, in board units (frame titles sit above their frames)
  const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const e of els) {
    if (e.type === "arrow" && (typeof e.x !== "number" || typeof e.x2 !== "number")) continue;   // it ends at items, which count already
    const r = nodes.has(e.id) ? rect(e) : { x: Math.min(e.x, e.x2 ?? e.x), y: Math.min(e.y, e.y2 ?? e.y), w: Math.abs((e.x2 ?? e.x) - e.x), h: Math.abs((e.y2 ?? e.y) - e.y) };
    box.x0 = Math.min(box.x0, r.x); box.y0 = Math.min(box.y0, r.y - (e.type === "frame" ? 34 : 0));
    box.x1 = Math.max(box.x1, r.x + r.w); box.y1 = Math.max(box.y1, r.y + r.h);
  }
  const bw = Math.max(1, box.x1 - box.x0), bh = Math.max(1, box.y1 - box.y0);
  lines.setAttribute("width", "1"); lines.setAttribute("height", "1");   // the SVG overflows (visible) in board units
  const label = h("span", { class: "sb-zoom", "aria-live": "polite" }, "100%");
  let vw = 0, vh = 0, k = 1, tx = 0, ty = 0;
  const MIN = .1, MAX = 3;
  const apply = () => {
    world.style.transform = `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${k.toFixed(4)})`;
    label.textContent = Math.round(k * 100) + "%";
    view.dataset.zoom = k.toFixed(3);
  };
  const zoomAt = (nk, px, py) => {   // keep the board point under (px, py) where it is
    nk = Math.min(MAX, Math.max(MIN, nk));
    tx = px - (px - tx) * (nk / k); ty = py - (py - ty) * (nk / k); k = nk; apply();
  };
  const size = () => { vw = view.clientWidth; vh = view.clientHeight; };
  const fit = () => {
    size(); const m = phoneWidth() ? 16 : 40;
    const top = phoneWidth() ? hint.offsetHeight + 8 : 0, bottom = phoneWidth() ? ctl.offsetHeight + 8 : 0;
    const height = Math.max(2 * m + 1, vh - top - bottom);
    k = Math.min((vw - m * 2) / bw, (height - m * 2) / bh, 1.25);
    tx = (vw - bw * k) / 2 - box.x0 * k; ty = top + (height - bh * k) / 2 - box.y0 * k; apply();
  };
  const start = () => {   // on a phone the whole board is too small to read: begin at a readable size, top left
    fit();
    const item = new URLSearchParams(location.search).get("item");
    if (nodes.has(item)) {
      const r = rect(byId.get(item));
      k = Math.min(1.25, (vw - 32) / r.w, (vh - 64) / r.h);
      tx = vw / 2 - center(r).x * k; ty = vh / 2 - center(r).y * k;
      nodes.get(item).classList.add("hit"); apply(); return;
    }
    if (phoneWidth() && flat.length) {
      const first = flat[0], r = rect(first);
      k = Math.max(.85, Math.min(1, (vw - 32) / (r.w || 1)));
      tx = 16 - r.x * k; ty = hint.offsetHeight + 24 - (r.y - (first.type === "frame" ? 34 : 0)) * k;
      apply();
    }
  };
  const btn = (t, name, fn) => h("button", { type: "button", class: "sb-btn", "aria-label": name, title: name, onclick: fn }, t);
  const ctl = h("div", { class: "sb-ctl", role: "group", "aria-label": "Zoom" },
    btn("−", "Zoom out", () => { size(); zoomAt(k / 1.25, vw / 2, vh / 2); }), label,
    btn("+", "Zoom in", () => { size(); zoomAt(k * 1.25, vw / 2, vh / 2); }),
    h("button", { type: "button", class: "sb-btn sb-fit", onclick: fit, title: "Fit the whole board" }, "Fit"));
  const hint = h("p", { class: "sb-hint" }, (COPY ? "View only" : "Read-only demo") + ". Drag to move, scroll or pinch to zoom.");
  view.append(ctl, hint);
  // as text, for screen readers and anyone who prefers it: every note in reading order
  const flat = els.filter(e => e.text && nodes.has(e.id)).sort((a, c) => (a.y - c.y) || (a.x - c.x));
  pane.append(h("details", { class: "sb-astext" }, h("summary", {}, "Board as text"),
    h("ul", {}, flat.map(e => { const li = h("li", { dir: "auto" }); if (e.type === "frame") li.append(h("b", {}, e.text)); else sbRich(li, e.text); return li; }))));
  // pan and pinch, with pointer events
  const ptrs = new Map();
  let pinch = null;
  view.addEventListener("pointerdown", e => {
    if (e.target.closest(".sb-ctl, .sb-hint")) return;
    try { view.setPointerCapture?.(e.pointerId); } catch { /* a pointer that is already gone */ } ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 2) { const [p, q] = [...ptrs.values()]; pinch = { d: Math.hypot(p.x - q.x, p.y - q.y) || 1, k }; }
    view.classList.add("panning");
  });
  view.addEventListener("pointermove", e => {
    const p = ptrs.get(e.pointerId); if (!p) return;
    const dx = e.clientX - p.x, dy = e.clientY - p.y; p.x = e.clientX; p.y = e.clientY;
    if (ptrs.size >= 2 && pinch) {
      const [a, c] = [...ptrs.values()], r = view.getBoundingClientRect();
      zoomAt(pinch.k * (Math.hypot(a.x - c.x, a.y - c.y) / pinch.d), (a.x + c.x) / 2 - r.left, (a.y + c.y) / 2 - r.top);
    } else { tx += dx; ty += dy; apply(); }
  });
  const up = e => { ptrs.delete(e.pointerId); pinch = null; if (!ptrs.size) view.classList.remove("panning"); };
  view.addEventListener("pointerup", up); view.addEventListener("pointercancel", up);
  view.addEventListener("wheel", e => {
    e.preventDefault(); const r = view.getBoundingClientRect();
    if (e.ctrlKey || Math.abs(e.deltaY) >= Math.abs(e.deltaX)) zoomAt(k * Math.exp(-e.deltaY * (e.ctrlKey ? .01 : .0015)), e.clientX - r.left, e.clientY - r.top);
    else { tx -= e.deltaX; apply(); }
  }, { passive: false });
  view.addEventListener("keydown", e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    size(); const step = 60, key = e.key;
    if (key === "+" || key === "=") zoomAt(k * 1.25, vw / 2, vh / 2);
    else if (key === "-" || key === "_") zoomAt(k / 1.25, vw / 2, vh / 2);
    else if (key === "0") fit();
    else if (key === "ArrowLeft") { tx += step; apply(); } else if (key === "ArrowRight") { tx -= step; apply(); }
    else if (key === "ArrowUp") { ty += step; apply(); } else if (key === "ArrowDown") { ty -= step; apply(); }
    else return;
    e.preventDefault();
  });
  if ("ResizeObserver" in window) {   // keep the board centred when the window changes size (before the person has moved it)
    let first = true, touched = false;
    view.addEventListener("pointerdown", () => { touched = true; }, { once: true });
    new ResizeObserver(() => { if (first) { first = false; start(); } else if (!touched) start(); }).observe(view);
  } else start();
}
function viewNewBoard() {
  const current = viewGuard(), proj = P;
  const f = h("form", { class: "form-card", onsubmit: async e => {
    e.preventDefault(); if (needName()) return;
    try { const b = await api("/api/boards", Object.fromEntries(new FormData(e.target)), proj); if (!current() || !(await reloadState())) return; location.hash = R("board/" + b.name); }
    catch (err) { toast(err.message); }
  } },
    h("label", {}, "Name", countText(h("input", { name: "title", required: true, placeholder: "e.g. Garden layout" }), 60)),
    h("div", { class: "form-actions" }, h("button", { class: "btn primary" }, "Create whiteboard"), h("a", { class: "btn", href: R("home") }, "Cancel")));
  frame("New whiteboard in " + S.project.name, "", scroll(page("narrow", f)));
  f.querySelector("input").focus();
}

// ---------- docs ----------
function docOptions(path, canMove = false) {
  const panel = h("div", { id: "doc-options", popover: "auto" }, h("bdi", {}, "docs/" + path),
    canMove ? h("button", { class: "btn write", onclick: () => { panel.hidePopover(); moveDoc(path); } }, "Move or rename") : null);
  return [h("button", { class: "btn", popovertarget: panel.id, "aria-label": "Document details" }, icon("more")), panel];
}
async function viewDoc(path) {
  const current = viewGuard();
  const d = await api("/api/doc?path=" + encodeURIComponent(path));
  if (!current()) return;
  const tools = h("span", { class: "btn-row" },
    h("button", { class: "btn write", onclick: () => location.hash = R("edit/" + path) }, "Edit"), docOptions(path, true));
  frame(S.docs.find(x => x.path === path)?.title || path, "",
    scroll(page("", h("div", { class: "edit-bar", id: "movebar" }), h("article", { class: "doc md", html: md(d.text) }))), tools);
}
function moveDoc(path) {
  const current = viewGuard(), proj = P;
  const inp = h("input", { value: path, size: 40, "aria-label": "New path" });
  $("#movebar").replaceChildren(h("span", {}, "New path in docs/"), inp,
    h("button", { class: "btn primary", onclick: async () => {
      try { await api("/api/doc/move", { from: path, to: inp.value.trim() }, proj); if (!current() || !(await reloadState())) return; location.hash = R("doc/" + inp.value.trim()); }
      catch (e) { toast(e.message); }
    } }, "Move"), h("button", { class: "btn", onclick: render }, "Cancel"));
  inp.focus();
}
// ---------- doc editor: Markdown on one side, the page on the other ----------
const MDTOOLS = [
  ["H1", "Heading 1", t => line(t, "# ")], ["H2", "Heading 2", t => line(t, "## ")], ["H3", "Heading 3", t => line(t, "### ")], null,
  ["bold", "Bold (⌘B)", t => wrap(t, "**", "**", "bold")], ["italic", "Italic (⌘I)", t => wrap(t, "*", "*", "italic")],
  ["strike", "Strikethrough", t => wrap(t, "~~", "~~", "text")], ["code", "Code", t => wrap(t, "`", "`", "code")], null,
  ["list", "Bullet list", t => line(t, "- ")], ["number", "Numbered list", t => line(t, "1. ")], ["tasks", "Checklist", t => line(t, "- [ ] ")],
  ["quote", "Quote", t => line(t, "> ")], null,
  ["link", "Link (⌘K)", t => wrap(t, "[", "](https://)", "link text")], ["table", "Table", t => insert(t, "\n| Column | Column |\n| --- | --- |\n| | |\n")],
  ["block", "Code block", t => wrap(t, "\n```\n", "\n```\n", "code")], ["divider", "Divider", t => insert(t, "\n---\n")],
];
function insert(ta, text, selFrom, selTo) {   // keeps the browser's undo (⌘Z) working
  ta.focus();
  if (!document.execCommand("insertText", false, text)) ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, "end");
  if (selFrom != null) ta.setSelectionRange(selFrom, selTo);
  ta.dispatchEvent(new Event("input"));
}
function wrap(ta, a, b, placeholder) {
  const s = ta.selectionStart, e = ta.selectionEnd, sel = ta.value.slice(s, e) || placeholder;
  insert(ta, a + sel + b, s + a.length, s + a.length + sel.length);
}
function line(ta, prefix) {   // toggle a prefix on every selected line
  const v = ta.value, s = v.lastIndexOf("\n", ta.selectionStart - 1) + 1;
  let e = v.indexOf("\n", ta.selectionEnd); if (e < 0) e = v.length;
  const lines = v.slice(s, e).split("\n");
  const strip = l => l.replace(/^(#{1,6} |[-*] \[[ x]\] |[-*] |\d+\. |> )/, "");
  const on = lines.every(l => l.startsWith(prefix));
  const out = lines.map((l, k) => on ? l.slice(prefix.length) : (prefix === "1. " ? `${k + 1}. ` : prefix) + strip(l)).join("\n");
  ta.setSelectionRange(s, e); insert(ta, out, s, s + out.length);
}
function continueList(ta, e) {   // Enter inside a list starts the next item; on an empty item it ends the list
  const v = ta.value, s = v.lastIndexOf("\n", ta.selectionStart - 1) + 1, cur = v.slice(s, ta.selectionStart);
  const m = cur.match(/^(\s*)([-*] \[[ x]\] |[-*] |(\d+)\. |> )/);
  if (!m || ta.selectionStart !== ta.selectionEnd) return;
  e.preventDefault();
  if (cur.trim() === m[2].trim()) { ta.setSelectionRange(s, ta.selectionStart); insert(ta, ""); return; }
  const next = m[3] ? `${+m[3] + 1}. ` : m[2].replace("[x]", "[ ]");
  insert(ta, "\n" + m[1] + next);
}

async function viewEdit(path) {
  const current = viewGuard(), proj = P;
  const G = path === "@guide";   // the project's CLAUDE.md
  const key = `multaqa-draft:${proj}:${path || "new"}`;
  const load = () => api(G ? "/api/guide" : "/api/doc?path=" + encodeURIComponent(path), undefined, proj);
  const d = path ? await load() : { text: "# New doc\n\n", mtime: null };
  if (!current()) return;
  if (G && !d.text) d.text = "# " + (S.project?.name || "") + ": notes for AIs\n\n";
  editing = true;
  let base = d.mtime, savedText = d.text, theirs = null, beforePeek = "";
  const pathIn = h("input", { value: path || "notes/new-doc.md", size: 30, disabled: !!path, "aria-label": "Path in docs/" });
  const ta = h("textarea", { class: "md-src", spellcheck: "true", "aria-label": "Markdown", dir: "auto" });
  // a draft remembers which saved version it started from, so an old draft never quietly replaces newer text
  let draft = null, stale = false;
  try { const raw = localStorage.getItem(key); draft = raw && (raw.startsWith("{") ? JSON.parse(raw) : { text: raw, base: null }); } catch { draft = null; }
  if (draft && draft.text !== d.text) { ta.value = draft.text; stale = path && String(draft.base) !== String(d.mtime); }
  else { draft = null; ta.value = d.text; }
  // The saved revision is used only for an explicit replacement. Keep the draft's original
  // base on disk until that save succeeds, even after choosing Keep mine.
  let draftBase = stale ? draft.base : base;
  const preview = h("article", { class: "doc md md-preview", "aria-label": "Preview" });
  const saveState = h("span", { role: "status" }), wordCount = h("span");
  const status = h("span", { class: "ed-status" }, saveState, wordCount);
  const backup = `multaqa-replaced:${proj}:${path}`;
  const restore = h("button", { class: "btn", hidden: !path || localStorage.getItem(backup) === null, onclick: () => {
    const mine = localStorage.getItem(backup);
    if (mine === null || saving || (dirty() && !confirm("Replace your draft with your saved copy?"))) return;
    ta.value = mine; stale = true; draftBase = null; upd();
    toast("Your version is back. Check it, then press Save.");
  } }, "Restore my version");
  const retry = h("button", { class: "btn", hidden: true, onclick: () => save(false) }, "Retry");
  const banner = h("div", { class: "ed-banner", hidden: true });
  const dirty = () => ta.value !== savedText;
  const words = () => (ta.value.match(/\S+/g) || []).length;
  let saving = false, failed = false, autoT = 0;
  const auto = () => path && !stale && localStorage.getItem("multaqa-autosave") !== "off";
  const showStatus = () => {
    retry.hidden = !failed || !dirty() || saving || stale;
    const label = saving ? "Saving…" : !dirty() ? "Saved" : stale ? "Older draft: autosave paused"
      : failed ? "Save failed · kept on this device" : autoT ? "Kept on this device · saving soon" : "Unsaved changes (kept on this device)";
    if (saveState.textContent !== label) saveState.textContent = label;
    wordCount.textContent = ` · ${words()} words`;
    status.classList.toggle("warn", dirty() && (failed || !auto()) && !saving);
  };
  let raf = 0;
  const upd = (e) => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => { preview.innerHTML = md(beforePeek ? theirs.text : ta.value); showStatus(); });
    if (dirty()) localStorage.setItem(key, JSON.stringify({ text: ta.value, base: draftBase })); else localStorage.removeItem(key);
    clearTimeout(autoT); autoT = 0;
    if (e && auto() && dirty()) autoT = setTimeout(() => save(true), 1500);   // only after real typing
  };
  ta.addEventListener("input", upd); upd();
  if (draft) {   // the most important message in the editor: a banner, not a toast
    banner.replaceChildren(h("span", {}, stale
      ? "Your unsaved draft from last time is back, but someone changed this doc since. Autosave is paused: check it, then Save (⌘S) to use your draft."
      : "Your unsaved draft from last time is back."),
      h("button", { class: "btn", onclick: () => { ta.value = d.text; savedText = d.text; draftBase = base; stale = false; localStorage.removeItem(key); banner.hidden = true; upd(); } }, "Throw the draft away"),
      h("button", { class: "btn", onclick: () => { banner.hidden = true; } }, "Keep it"));
    banner.hidden = false;
  }

  // scroll the preview to the block that sits at the top of the text
  const lineH = () => parseFloat(getComputedStyle(ta).lineHeight) || 22;
  ta.addEventListener("scroll", () => {
    if (!grid.classList.contains("split")) return;
    const top = Math.floor(ta.scrollTop / lineH());
    const blocks = [...preview.querySelectorAll("[data-l]")];
    const b = blocks.filter(x => +x.dataset.l <= top).pop();
    if (b) preview.parentElement.scrollTop = b.offsetTop - preview.offsetTop - 8;
  });

  const save = async (quiet) => {
    if (P !== proj || !document.body.contains(ta)) { clearTimeout(autoT); return false; }   // editor closed or project changed
    if (quiet === true ? !dirty() || saving || !auto() : needName()) return false;
    if (saving || (stale && quiet === undefined)) return false;   // Ask AI cannot approve replacing a newer doc
    const p = path || pathIn.value.trim(), sent = ta.value;
    clearTimeout(autoT); autoT = 0; saving = true; showStatus();
    try {
      const stored = localStorage.getItem(key);
      const r = await api(G ? "/api/guide" : "/api/doc", { ...(G ? {} : { path: p }), text: sent, base_mtime: base }, proj);
      failed = false; draftBase = base = r.mtime; stale = false; savedText = r.text;
      if (ta.value === sent) {
        ta.value = r.text;
        if (localStorage.getItem(key) === stored) localStorage.removeItem(key);
      } else if (ta.isConnected) upd();   // the rest goes in the next save
      if (!current() || !ta.isConnected) return true;
      saving = false; banner.hidden = true; showStatus(); if (quiet !== true) toast("Saved");
      if (dirty() && auto()) { clearTimeout(autoT); autoT = setTimeout(() => save(true), 1500); }
      if (!path && await reloadState() && current()) { editing = false; location.hash = R("edit/" + p, proj); }
      return true;
    } catch (e) {
      saving = false; failed = true; showStatus();
      if (/changed this doc/.test(e.message)) { await checkRemote(true); } else toast(quiet === true ? "Autosave failed: " + e.message + " Your text is kept on this device." : e.message);
      return false;
    }
  };
  edState.flush = () => { if (editing && auto() && dirty()) { clearTimeout(autoT); save(true); } };
  edState.save = save; edState.path = path; edState.dirty = dirty;
  ta.addEventListener("keydown", e => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key === "s") { e.preventDefault(); save(e); }
    else if (mod && e.key === "b") { e.preventDefault(); wrap(ta, "**", "**", "bold"); }
    else if (mod && e.key === "i") { e.preventDefault(); wrap(ta, "*", "*", "italic"); }
    else if (mod && e.key === "k") { e.preventDefault(); e.stopPropagation(); wrap(ta, "[", "](https://)", "link text"); }
    else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) continueList(ta, e);
    else if (e.key === "Tab" && /^\s*([-*]|\d+\.) /.test(ta.value.slice(ta.value.lastIndexOf("\n", ta.selectionStart - 1) + 1))) {
      e.preventDefault(); const s0 = ta.value.lastIndexOf("\n", ta.selectionStart - 1) + 1, pos = ta.selectionStart;
      ta.setSelectionRange(s0, s0);
      if (e.shiftKey) { if (ta.value.startsWith("  ", s0)) { ta.setSelectionRange(s0, s0 + 2); insert(ta, ""); ta.setSelectionRange(pos - 2, pos - 2); } else ta.setSelectionRange(pos, pos); }
      else { insert(ta, "  "); ta.setSelectionRange(pos + 2, pos + 2); }
    }
  });

  // someone (or the AI) changed the doc while it's open
  async function checkRemote(force) {
    if (!path || !document.body.contains(ta)) return;
    const r = await load().catch(() => null);
    if (!ta.isConnected || !r || saving || r.mtime === base || r.mtime === theirs?.mtime) return;
    if (!dirty() && !force) {
      const at = ta.selectionStart; ta.value = r.text; savedText = r.text; draftBase = base = r.mtime; ta.setSelectionRange(at, at); upd();
      toast("Updated with the latest changes"); flash(preview); return;
    }
    theirs = r; stale = true; clearTimeout(autoT); showStatus();   // no autosave until they choose
    const backToMine = () => {
      if (beforePeek) setMode(beforePeek, false);
      beforePeek = ""; preview.classList.remove("theirs"); preview.innerHTML = md(ta.value);
    };
    backToMine();
    const peekBtn = h("button", { class: "btn", onclick: () => {
      if (beforePeek) { backToMine(); peekBtn.textContent = "See their version"; return; }
      beforePeek = modes.find(m => grid.classList.contains(m));
      preview.innerHTML = md(theirs.text); preview.classList.add("theirs");
      peekBtn.textContent = "Back to mine";
      setMode(phoneWidth() || beforePeek === "preview" ? "preview" : "split", false);
    } }, "See their version");
    banner.replaceChildren(h("span", {}, "Someone changed this doc while you were editing. Autosave is paused until you choose."), peekBtn,
      h("button", { class: "btn", onclick: () => {
        const mine = ta.value;
        localStorage.setItem(backup, mine); restore.hidden = false; failed = false;
        backToMine(); ta.value = theirs.text; savedText = theirs.text; draftBase = base = theirs.mtime; stale = false; banner.hidden = true; upd(); flash(preview);
        toast("Now showing their version. Yours is kept on this device.");
        navigator.clipboard?.writeText(mine).then(() => {
          if (current()) toast("Your version was copied and kept on this device.");
        }).catch(() => {});
      } }, "Use theirs"),
      h("button", { class: "btn", onclick: () => {
        base = theirs.mtime; banner.hidden = true; backToMine();
        stale = true; showStatus();
        toast("Keeping yours. Autosave stays paused: press Save (⌘S) to replace their version.");
      } }, "Keep mine"));
    banner.hidden = false;
  }
  edState.check = checkRemote;
  const poll = setInterval(() => document.body.contains(ta) ? checkRemote(false) : clearInterval(poll), 4000);

  const modes = ["write", "split", "preview"];
  const grid = h("div", { class: "ed-grid split" }, h("div", { class: "ed-pane src" }, ta), h("div", { class: "ed-pane out" }, preview));
  const setMode = (m, remember = true) => {
    if (phoneWidth() && m === "split") m = "write";
    modes.forEach(x => grid.classList.toggle(x, x === m));
    seg.querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.m === m)));
    if (remember) localStorage.setItem("multaqa-edmode", m);
  };
  const seg = h("div", { class: "seg", role: "group", "aria-label": "View" },
    ["Write", "Split", "Preview"].map((t, k) => h("button", { type: "button", "data-m": modes[k], onclick: () => setMode(modes[k]) }, t)));
  setMode(localStorage.getItem("multaqa-edmode") || "split", false);
  const bar = h("div", { class: "ed-bar" },
    h("div", { class: "ed-toolbar", role: "toolbar", "aria-label": "Formatting" },
      MDTOOLS.map(t => t ? h("button", { type: "button", class: "tb", title: t[1], "aria-label": t[1], onmousedown: e => e.preventDefault(), onclick: () => t[2](ta) }, icon(t[0])) : h("span", { class: "tb-sep" }))),
    path ? h("label", { class: "autosave", title: "Save to Multaqa 1.5 s after you stop typing. Your text is always kept on this device too." },
      h("input", { type: "checkbox", checked: auto(), onchange: e => { localStorage.setItem("multaqa-autosave", e.target.checked ? "on" : "off"); upd(); } }), "Autosave") : "",
    seg);
  const cancel = async () => {
    if (dirty() && auto()) { clearTimeout(autoT); if (!(await save(true)) && dirty() && !confirmLeave()) return; }   // autosave on: save, then close
    else if (dirty() && !confirm("Close and throw away your unsaved changes? They aren't saved anywhere.")) return;
    clearTimeout(autoT);
    if (!current()) return;
    editing = false; localStorage.removeItem(key); location.hash = G ? R("home") : path ? R("doc/" + path) : R("home");
  };
  frame(G ? "AI guide" : path ? (S.docs.find(x => x.path === path)?.title || path) : "New doc",
    G ? "CLAUDE.md: what every AI reads first in this project. Keep it short." : path ? "" : "Write in Markdown",
    h("div", { class: "editor" },
      path ? null : h("div", { class: "edit-bar" }, h("span", {}, "docs/"), pathIn, h("span", { class: "muted" }, "Use / for folders, like plan/week-1.md")),
      bar, banner, h("div", { class: "ed-recovery" }, retry, restore), grid),
    h("span", { class: "btn-row" }, status, path && !G ? docOptions(path) : null, S.ai && LIVE ? h("button", { class: "btn ai-mini", onclick: () => openAI("") }, icon("spark"), "Ask AI") : null,
      h("button", { class: "btn", onclick: cancel }, path ? "Close" : "Cancel"), h("button", { class: "btn primary", onclick: save }, "Save")));
  const tools = $(".ed-toolbar", bar);
  overflowCue(tools);
  ta.focus(); ta.setSelectionRange(0, 0);
}
const edState = {};
// A row of buttons that scrolls sideways on a phone fades at its end while more are hidden.
function overflowCue(row) {
  const cue = () => {
    // Measure the buttons without the extra space reserved for the arrow.
    const last = row.lastElementChild;
    row.classList.toggle("overflow", phoneWidth() && last.offsetLeft + last.offsetWidth > row.clientWidth);
    row.classList.toggle("at-end", row.scrollLeft + row.clientWidth >= row.scrollWidth - 1);
  };
  row.addEventListener("scroll", cue);
  new ResizeObserver(cue).observe(row);
  cue();
}
document.addEventListener("visibilitychange", () => { if (document.hidden) edState.flush?.(); });
addEventListener("pagehide", () => edState.flush?.());
function confirmLeave() { return window.confirm("You have unsaved changes. Leave without saving?"); }
function flash(el) { el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash"); }
window.addEventListener("beforeunload", e => { if (editing && edState.dirty && edState.dirty()) { e.preventDefault(); e.returnValue = ""; } });

async function viewHistory(name) {
  const current = viewGuard();
  const d = await api("/api/history?name=" + encodeURIComponent(name));
  if (!current()) return;
  frame("Chat with Claude", name.replace(/\.md$/, ""), scroll(page("", h("article", { class: "doc md", html: md(d.text) }))));
}

// ---------- search ----------
function hl(text, q, ranges) {
  // Search snippets are short. Keep a plain, escaped excerpt for oversized legacy input.
  if (text.length > 2000 || q.length > 2000 || ranges?.length > 4000) return esc(text.slice(0, 260)) + "…";
  const chars = [...text];
  if (!ranges) {   // static export or text changed by preview cleanup
    const offsets = chars.flatMap((ch, i) => foldText(ch).split("").map(() => i));
    offsets.push(chars.length);
    const folded = foldText(text);
    ranges = [];
    for (const word of new Set(foldText(q).split(/\s+/).filter(Boolean))) {
      for (let i = folded.indexOf(word); i >= 0; i = folded.indexOf(word, i + word.length)) {
        ranges.push([offsets[i], Math.max(offsets[i] + 1, offsets[i + word.length])]);
      }
    }
    ranges.sort((a, b) => a[0] - b[0]);
  }
  const [start, end] = ranges[0] || [0, 0];
  if (start < 0 || start > end || end > chars.length) return esc(text);
  let lo = Math.max(0, start - 48);
  while (lo && lo < start && chars[lo - 1] !== " ") lo++;
  if (lo === start) while (lo && chars[lo - 1] !== " ") lo--;
  while (chars[lo] === " ") lo++;
  let hi = Math.min(chars.length, Math.max(lo + 150, end));
  while (hi < chars.length && hi > end && chars[hi] !== " ") hi--;
  if (hi === end) while (hi < chars.length && chars[hi] !== " ") hi++;
  while (chars[hi - 1] === " ") hi--;
  let out = lo ? "…" : "", pos = lo;
  for (const [start, end] of ranges) {
    if (start >= hi) break;
    if (end <= pos) continue;
    out += esc(chars.slice(pos, start).join("")) + "<mark>" + esc(chars.slice(Math.max(pos, start), end).join("")) + "</mark>";
    pos = end;
  }
  out += esc(chars.slice(pos, hi).join("")) + (chars.length > Math.max(pos, hi) ? "…" : "");
  // A clipped heading or table cell can leave its separator beside the ellipsis.
  return out.replace(/^… ?[—·] /, "…").replace(/ [—·] ?…$/, "…");
}
async function viewSearch(q, all) {
  const current = viewGuard();
  if (shownView !== location.hash) $("#q").value = q;
  q = q.trim();
  const scope = all ? "all projects" : S.project.name;
  frame("Search", `Searching ${scope}…`, scroll(page("", h("p", { class: "muted pad" }, h("span", { class: "shimmer" }, "Searching…")))));
  // one request: the server searches messages, TODO, docs, calendar and whiteboards (Arabic marks ignored)
  const retry = h("button", { class: "btn", onclick: render }, "Retry");
  let response;
  try { response = q ? await api(`/api/search?q=${encodeURIComponent(q)}&n=61` + (all ? "&p=*&details=1" : "")) : []; }
  catch (e) {
    if (current()) frame("Search", scope, scroll(page("", h("p", { role: "alert" }, "Search failed. ", e.message, " ", retry))));
    return;
  }
  const hits = response.hits || response;
  if (!current()) return;
  const where = x => {
    if (all) {   // links into the hit's own project
      const w = whereIn(x, x.project);
      return { ...w, project: S.projects.find(p => p.slug === x.project)?.name || x.project };
    }
    return whereIn(x);
  };
  const whereIn = (x, project = P) => {
    const ch = (x.where.match(/^#([^ ]+)/) || [])[1];
    if (x.kind === "message") {
      const channel = x.channel || ch, key = x.key || x.where.split(" key ").slice(1).join(" key ");
      const target = key ? "key=" + encodeURIComponent(key) : "m=" + x.id;
      return { kind: "#" + channel, href: RQ(target, "c/" + channel, project) };
    }
    if (x.kind === "todo") return { kind: "Tasks", href: RQ("t=" + encodeURIComponent(x.id || x.where), "todo", project) };
    if (x.kind === "doc") return { kind: "Doc", title: x.title || x.path || x.where, href: R("doc/" + (x.path || x.where), project) };
    if (x.kind === "sheet") return { kind: "Sheet", title: x.title, href: x.row ? RQ("row=" + x.row, "sheet/" + x.sheet, project) : R("sheet/" + x.sheet, project) };
    if (x.kind === "event") return { kind: "Calendar", href: RQ("event=" + encodeURIComponent(x.id || x.where), "cal", project) };
    const b = x.board || x.where.split(" ")[0], item = x.id || x.where.split(" item ")[1];
    const view = b === project ? "board" : "board/" + b;
    return { kind: "Whiteboard", href: item ? RQ("item=" + encodeURIComponent(item), view, project) : R(view, project) };
  };
  const found = hits.slice(0, 60).map(x => {
    const text = plainPreview(x.snippet);
    return { ...where(x), by: x.at ? dayLabel(day(x.at)) : "", text, ranges: text === x.snippet ? x.ranges : null };
  });
  const body = scroll(page("",
    response.partial ? h("p", { role: "alert" }, "Couldn't read some projects. ", retry) : null,
    hits.length > 60 ? h("p", { role: "status" }, "Showing the first 60 results. Add more words to narrow your search.") : null,
    found.length ? h("ul", { class: "results" }, found.map(f => h("li", {}, h("a", { href: f.href },
      h("div", { class: "r-meta" }, h("span", { class: "chip" }, f.project ? [h("bdi", {}, f.project), " · "] : null, h("bdi", {}, f.kind)), f.title ? h("bdi", {}, f.title) : null, h("span", {}, f.by)),
      h("div", { class: "excerpt", dir: "auto", html: hl(f.text, q, f.ranges) })))))
    : response.partial ? null : h("p", { class: "muted pad" }, q ? `Nothing in ${scope} matches “${q}”.` : "Type in the search box at the top and press Enter.")));
  frame("Search", `${found.length} ${found.length === 1 ? "result" : "results"} for “${q}” in ${scope}`, body);
}

// ---------- colors: presets or your own, saved in this browser ----------
const PRESETS = [
  { name: "Emerald", side: "#124a33", action: "#1f7a54", accent: "#c99a2e" },
  { name: "Night", side: "#1c2230", action: "#3b6fd8", accent: "#e0a93b" },
  { name: "Plum", side: "#3f1d3a", action: "#8a3f7f", accent: "#e8a33d" },
  { name: "Ocean", side: "#0f3b57", action: "#1c7aa8", accent: "#f2b544" },
  { name: "Clay", side: "#5a2e22", action: "#a44d2f", accent: "#d9a441" },
  { name: "Slate", side: "#2f3a40", action: "#3e7c74", accent: "#c7a052" },
  { name: "Rose", side: "#6b2737", action: "#b0405a", accent: "#e7b04c" },
  { name: "Light", side: "#e9e4d6", action: "#1f7a54", accent: "#c99a2e" },
];
function lum(hex) {   // relative luminance, to keep sidebar text readable on any colour
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4);
  return .2126 * r + .7152 * g + .0722 * b;
}
const HEX = /^#[0-9a-f]{6}$/i;
// Keep the chosen hue, moving toward black or white only as far as contrast requires.
const onColor = hex => lum(hex) > .179 ? "#000000" : "#ffffff";
function mix(a, b, amount) {
  const channel = (hex, i) => parseInt(hex.slice(i, i + 2), 16);
  return "#" + [1, 3, 5].map(i => Math.round(channel(a, i) * (1 - amount) + channel(b, i) * amount)
    .toString(16).padStart(2, "0")).join("");
}
function readable(hex, background) {
  const bg = lum(background) + .05, end = onColor(background);
  for (let i = 0; i < 20; i++) {
    const color = mix(hex, end, i / 20), fg = lum(color) + .05;
    if (Math.max(bg / fg, fg / bg) >= 4.5) return color;
  }
  return end;
}
function applyColors(c) {
  const root = document.documentElement, st = root.style;
  const names = ["--action-fill", "--on-action", "--deep", "--deeper", "--emerald", "--gold", "--goldtext", "--gold-soft",
    "--on-gold", "--side-accent", "--side-ink", "--side-mute", "--side-hover"];
  names.forEach(n => st.removeProperty(n));
  document.body.classList.remove("light-side");
  if (!c || !HEX.test(c.side) || !HEX.test(c.action) || !HEX.test(c.accent)) return;
  const dark = root.classList.contains("dark"), light = lum(c.side) > .179;
  const token = name => getComputedStyle(root).getPropertyValue(name).trim();
  const paper = token("--paper"), soft = mix(paper, c.accent, .14);
  const link = dark && c.action === PRESETS[0].action ? token("--emerald") : readable(c.action, token("--hover"));
  const accent = dark && c.accent === PRESETS[0].accent ? token("--goldtext") : readable(c.accent, soft);
  const rail = mix(c.side, "#000000", light && lum(c.side) < .23 ? 0 : light ? .04 : .28);
  const sideBase = light ? rail : c.side;
  st.setProperty("--deep", c.side);
  st.setProperty("--deeper", rail);
  st.setProperty("--emerald", link);
  st.setProperty("--action-fill", c.action);
  st.setProperty("--on-action", onColor(c.action));
  st.setProperty("--gold", c.accent);
  st.setProperty("--on-gold", onColor(c.accent));
  st.setProperty("--goldtext", accent);
  st.setProperty("--gold-soft", soft);
  st.setProperty("--side-accent", readable(c.accent, sideBase));
  st.setProperty("--side-ink", readable(light ? "#1d2a24" : "#e9f0eb", sideBase));
  st.setProperty("--side-mute", readable(light ? "#4f5d56" : "#a7c1b1", sideBase));
  if (light) {
    document.body.classList.add("light-side");
    st.setProperty("--side-hover", "rgba(0,0,0,.06)");
  }
}
const SHAPES = [["star", "Star"], ["circle", "Circle"], ["rounded", "Rounded"], ["square", "Square"]];
function savedShape() { const s = localStorage.getItem("multaqa-shape"); return SHAPES.some(x => x[0] === s) ? s : "star"; }
function applyShape() { for (const [k] of SHAPES) document.body.classList.toggle("shape-" + k, savedShape() === k); }
applyShape();
function savedColors() {
  try {
    const c = JSON.parse(localStorage.getItem("multaqa-colors") || "null");
    if (c && LEGACY && c.name === LEGACY.theme) c.name = "Emerald";   // a saved choice under the old name still selects it
    return c;
  } catch { return null; }
}
function dialogClose(close) {
  return h("button", { type: "button", class: "icon-btn dialog-close", "aria-label": "Close", onclick: close, html: ICON.close });
}
function colorMenu(event) {
  const trigger = event?.currentTarget || $("#colors");
  const old = document.querySelector(".color-pop");
  if (old) { old.close(); return; }
  trigger.focus({ preventScroll: true });
  const cur = savedColors() || PRESETS[0];
  const pickers = {};
  const set = c => { localStorage.setItem("multaqa-colors", JSON.stringify(c)); applyColors(c); for (const k in pickers) pickers[k].value = c[k];
    pop.querySelectorAll(".swatch").forEach(b => b.classList.toggle("on", b.dataset.name === c.name)); };
  const pick = (key, label) => {
    const inp = h("input", { type: "color", value: cur[key], "aria-label": label });
    inp.addEventListener("input", () => { const c = { ...(savedColors() || PRESETS[0]), [key]: inp.value, name: "Custom" }; set(c); });
    pickers[key] = inp;
    return h("label", { class: "pick" }, label, inp);
  };
  const pop = h("dialog", { class: "color-pop", "aria-label": "Colors", onclose: () => { pop.remove(); trigger.focus(); } },
    dialogClose(() => pop.close()),
    h("h2", { tabindex: "-1", autofocus: true }, "Colors"),
    h("div", { class: "swatches" }, PRESETS.map(p => {
      const sw = h("i"); sw.style.background = `linear-gradient(135deg, ${p.side} 0 55%, ${p.action} 55% 80%, ${p.accent} 80%)`;
      return h("button", { type: "button", class: "swatch" + (cur.name === p.name ? " on" : ""), "data-name": p.name, onclick: () => set({ ...p }) }, sw, p.name);
    })),
    h("h3", {}, "Project buttons"),
    h("div", { class: "shapes" }, SHAPES.map(([key, label]) => h("button", {
      type: "button", class: "shape-btn" + (savedShape() === key ? " on" : ""), "data-shape": key, "aria-pressed": String(savedShape() === key),
      onclick: e => { localStorage.setItem("multaqa-shape", key); applyShape();
        pop.querySelectorAll(".shape-btn").forEach(b => { b.classList.toggle("on", b === e.currentTarget); b.setAttribute("aria-pressed", String(b === e.currentTarget)); }); },
    }, h("span", { class: "mark shape-" + key }), label))),
    h("h3", {}, "Your own"),
    pick("side", "Sidebar and top bar"), pick("action", "Buttons and links"), pick("accent", "Highlights and badges"),
    h("div", { class: "row-end" }, h("small", {}, "Saved in this browser only"),
      h("button", { type: "button", class: "btn", onclick: () => { localStorage.removeItem("multaqa-colors"); localStorage.removeItem("multaqa-shape"); applyColors(null); applyShape(); pop.close(); } }, "Reset")));
  document.body.append(pop);
  pop.addEventListener("click", e => {
    const r = pop.getBoundingClientRect();
    if (e.target === pop && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) pop.close();
  });
  // Escape dismisses only the top dialog when Colors is opened from More.
  pop.addEventListener("keydown", e => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); pop.close(); }
  });
  pop.showModal();
}

// ---------- refresh ----------
async function refresh(force) {
  if (location.hash !== shownView || boardHolds) return;
  const current = viewGuard();
  if (LIVE && !force) {
    const v = await api("/api/version").catch(() => null);
    if (!current() || !v || v.version === S.version || $(".cal-sheet[open], .phone-menu[open]")) return;
  }
  if (!(await reloadState()) || !current()) return;
  if (sheetView?.el.isConnected) {   // cells update in place, even while someone types in another one
    drawNav(); drawRail();
    await sheetView.st.pull().catch(() => {});
    return;
  }
  if (editingDoc() || (!force && (editing || typingNow()))) {
    drawNav(); drawRail();
    if (parseHash().view.startsWith("c/")) updateBadges("#" + parseHash().view.slice(2));
    pendingRender = !editingDoc(); return;
  }
  await render();
}

async function init() {
  for (const [id, name] of Object.entries({ menu: "menu", colors: "palette", theme: "theme", "ai-btn": "spark",
    overview: "home", channels: "hash", tasks: "tasks", more: "more" })) $("#" + id).prepend(icon(name));
  const theme = localStorage.getItem("multaqa-theme");
  if (theme === "dark" || (!theme && matchMedia("(prefers-color-scheme: dark)").matches)) document.documentElement.classList.add("dark");
  applyColors(savedColors());
  const setNav = window.setNav = (open, keyboard = false) => {
    if (open && atHome()) return;
    const was = document.body.classList.contains("nav-open");
    document.body.classList.toggle("nav-open", open); $("#menu").setAttribute("aria-expanded", String(open));
    if (open && !was) setTimeout(() => (keyboard ? $("#side .on") || $("#side a, #side button") : $("#side"))?.focus({ preventScroll: true }), 50);
    if (!open && was) checkRead();
    if (!open && was && document.activeElement?.closest("#side, #rail")) $("#menu").focus();
  };
  document.addEventListener("keydown", e => {
    if (e.key !== "Escape" || e.target.closest("dialog")) return;
    if (document.body.classList.contains("nav-open")) setNav(false);
    else if (document.body.classList.contains("board-full")) $(".board-exit")?.click();
  });
  $(".skip").addEventListener("click", e => { e.preventDefault(); $("#main").focus(); });
  $("#menu").addEventListener("click", e => setNav(!document.body.classList.contains("nav-open"), e.detail === 0));   // detail 0: a key, not a tap
  $("#scrim").addEventListener("click", () => setNav(false));
  window.addEventListener("hashchange", () => setNav(false));
  for (const id of ["channels", "more", "home-more"]) {
    const trigger = $("#" + id);
    trigger.addEventListener("click", () => phoneMenu(trigger));
  }
  window.addEventListener("hashchange", () => $(".phone-menu")?.close());
  $("#colors").addEventListener("click", colorMenu);
  $("#theme").addEventListener("click", switchTheme);
  if (!LIVE) {
    document.body.classList.add("ro");
    $("#mode").textContent = COPY ? "View only" : "Read-only";
    $("#me").closest("label").style.display = "none";
    $("#syncbox").style.display = "none";
    STATIC = await (await fetch("data.json", { cache: "no-store" })).json();
    if (STATIC.built) STATIC = shiftDates(STATIC, daysSince(STATIC.built, localISO()));
  }
  const projects = await api("/api/projects");
  const fromHash = parseHash().slug;
  const initial = projects.some(p => p.slug === fromHash) ? fromHash
    : projects.some(p => p.slug === localStorage.getItem("multaqa-project")) ? localStorage.getItem("multaqa-project") : (projects[0] || { slug: "" }).slug;
  if (fromHash && !projects.some(p => p.slug === fromHash) && !["new-project", "spaces"].includes(parseHash().view)) history.replaceState(null, "", location.pathname + location.search + "#/");   // unknown project: home

  try {
    S = initial ? await loadState(initial) : emptyState(projects);
    P = initial;
  } catch (err) {
    if (!err.message.startsWith("Couldn't read")) throw err;
    S = emptyState(projects);
    P = "";
  }
  countText($("#me"), 60).value = localStorage.getItem("multaqa-me") || "";
  $("#me").addEventListener("change", () => { if ($("#me").reportValidity()) { localStorage.setItem("multaqa-me", me()); render(); } });
  $("#q").addEventListener("keydown", e => { if (e.key === "Enter") location.hash = atHome() ? "#/search-all/" + encodeURIComponent($("#q").value) : R("search/" + encodeURIComponent($("#q").value)); });
  document.addEventListener("keydown", e => {
    if (e.target.closest("dialog")) return;
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); $("#q").focus(); $("#q").select(); }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j" && aiOn()) { e.preventDefault(); toggleAI(); }
  });
  $("#ai-btn").addEventListener("click", toggleAI);
  $("#sync").addEventListener("click", async () => {
    const b = $("#sync"); b.disabled = true; b.textContent = "Syncing…";
    try { await syncNow(); }
    finally { b.disabled = false; b.textContent = "Sync spaces"; }
  });
  let restoringHash = false;
  window.addEventListener("hashchange", async e => {
    if (restoringHash) { restoringHash = false; return; }
    if ($("#main iframe.boardframe")) {
      const started = location.hash;
      boardHolds++;   // keep the board on screen (no re-render) until it has saved
      let ok = true;
      try { ok = await boardLeaveOk(); } finally { boardHolds--; }
      if (location.hash !== started) return;   // the person moved on meanwhile (Back): the newer change handles it
      if (!ok) {
        const back = (e.oldURL || "").split("#")[1] ? "#" + e.oldURL.split("#")[1] : "#/";
        if (location.hash !== back) { restoringHash = true; location.hash = back; }
        return;
      }
    }
    viewBoard.came = !!(e.oldURL && e.oldURL.includes("#/"));   // came from another page of Multaqa: Close goes back to it
    edState.flush?.();   // leaving the editor by any link: send the pending autosave first
    if (location.search) history.replaceState(null, "", location.pathname + location.hash);
    render();
  });
  $("#ai-btn").hidden = atHome() || !aiOn();
  if (LIVE) { drawAbout(); setInterval(drawAbout, 60 * 1000); }
  await render();
  if (LIVE) setInterval(() => refresh(false).catch(() => {}), 4000);
  if (LIVE || DEMO_AI) phoneGestures();
  if (DEMO_AI && new URLSearchParams(location.search).get("ai") === "1" && !atHome()) openAI("");   // the website's "Try Ask AI" link
  if (window.visualViewport) {   // the app always fills exactly the part of the screen above the phone keyboard
    let raf = 0, lastH = 0, shift = 0, width = innerWidth, fullHeight = innerHeight;
    const root = document.documentElement.style;
    const apply = () => {
      raf = 0;
      const zoomed = visualViewport.scale > 1.01;   // pinch zoom: leave the page alone so it can be panned
      const hgt = Math.round(zoomed ? innerHeight : visualViewport.height);
      // iOS pushes the page up for the keyboard. Measure where the app really is and line its top up with
      // the top of what's visible (works however Safari moved it, also for a box inside the whiteboard).
      const want = zoomed ? 0 : visualViewport.offsetTop;
      const next = zoomed ? 0 : Math.round(shift + want - document.body.getBoundingClientRect().top);
      if (next !== shift) { shift = next; root.setProperty("--vvtop", shift + "px"); }
      if (hgt !== lastH) {
        // lists that were showing their newest line keep showing it while the keyboard slides
        const pinned = [...document.querySelectorAll("#main .scroll, .ai-log")].filter(el => el.scrollHeight - el.scrollTop - el.clientHeight < 48);
        if (width !== innerWidth || !document.activeElement.matches("input, textarea, [contenteditable]") && !document.body.classList.contains("keyboard")) {
          width = innerWidth; fullHeight = innerHeight;
        }
        fullHeight = Math.max(fullHeight, hgt);
        document.body.classList.toggle("keyboard", !zoomed && fullHeight - hgt > 120);
        root.setProperty("--vvh", hgt + "px");
        lastH = hgt;
        for (const el of pinned) el.scrollTop = el.scrollHeight;
      }
    };
    const vv = () => { if (!raf) raf = requestAnimationFrame(apply); };
    visualViewport.addEventListener("resize", vv);
    visualViewport.addEventListener("scroll", vv);
    window.addEventListener("scroll", vv, { passive: true });
    // the keyboard slides for about a third of a second and Safari doesn't always report the end: check again
    const settle = () => [0, 120, 320, 600].forEach(ms => setTimeout(vv, ms));
    document.addEventListener("focusin", settle); document.addEventListener("focusout", settle);
    apply();
  }
  document.addEventListener("focusout", () => setTimeout(() => { if (pendingRender && !typingNow() && !editingDoc()) render(); }, 400));
}
const editingDoc = () => editing && /^(edit\/|newdoc|guide)/.test(parseHash().view);
init().catch(e => {   // e.g. the Mac is asleep, or Tailscale is off on this phone
  $("#main").replaceChildren(h("div", { class: "page pad" },
    h("h1", {}, "Can't reach Multaqa"),
    h("p", {}, "The computer that runs Multaqa didn't answer. Check that it's awake and that Tailscale is on, on this device and on that computer."),
    h("p", { class: "muted" }, String(e.message || e)),
    h("button", { type: "button", class: "btn primary", onclick: () => location.reload() }, "Retry")));
});

// ---------- Ask AI: a side panel that runs Claude on this computer with Multaqa's tools only ----------
const aiProjects = new Map();
function aiState(proj = P) {
  if (!aiProjects.has(proj)) aiProjects.set(proj, { text: "", busy: false, ctl: null, pending: [] });
  return aiProjects.get(proj);
}
const aiKey = () => `multaqa-ai:${P}`;
function aiConv() {
  let c; try { c = JSON.parse(localStorage.getItem(aiKey())) || { items: [] }; } catch { c = { items: [] }; }
  if (!aiState().busy) for (const it of c.items) for (const s of it.parts || it.steps || []) if ((s.k === "s" || !s.k) && (s.state || "run") === "run") s.state = "stop";
  return c;
}
function aiSave(c) { c.items = c.items.slice(-40); localStorage.setItem(aiKey(), JSON.stringify(c)); }
function aiPage() {
  const { view } = parseHash();
  if (view === "guide") return "the project's AI guide, CLAUDE.md (read_project_guide / update_project_guide; it is open in their editor)";
  if (view.startsWith("edit/")) return `the doc with path "${view.slice(5)}" (give the doc tools this path; it is open in their editor)`;
  if (view.startsWith("doc/")) return `the doc with path "${view.slice(4)}" (give the doc tools this path)`;
  if (view.startsWith("sheet/")) return `the sheet named "${view.slice(6)}" (give the sheet tools this name)`;
  if (view.startsWith("c/")) return `the channel #${view.slice(2)}`;
  if (view.startsWith("board/")) return `the whiteboard ${view.slice(6)}`;
  if (view === "board") return `the main whiteboard`;
  return { todo: "the task list", cal: "the calendar", files: "the files", home: "the project overview" }[view] || "";
}
function aiHere() {
  const { view } = parseHash();
  const doc = view.match(/^(?:edit|doc)\/(.+)/);
  if (doc) return { label: (S.docs.find(x => x.path === doc[1])?.title || doc[1]), kind: "doc" };
  if (view === "guide") return { label: "AI guide", kind: "doc" };
  if (view.startsWith("c/")) return { label: "#" + view.slice(2), kind: "channel" };
  if (view.startsWith("board")) return { label: "Whiteboard", kind: "board" };
  return { label: S.project?.name || "", kind: view === "todo" ? "todo" : view === "cal" ? "cal" : "project" };
}
const AI_SUGGEST = {
  doc: ["Fix spelling and grammar", "Make it shorter and clearer", "Add a short summary at the top", "Turn the next steps into a checklist"],
  channel: ["Summarise this channel", "What was decided here?", "Draft a reply to the last message"],
  board: ["Describe what's on this board", "Add a sticky for each open task"],
  todo: ["What's most urgent?", "What's on my plate?", "Which items have no owner?"],
  cal: ["What's coming up this week?", "Schedule a 30-minute call tomorrow at 4"],
  project: ["Catch me up on this project", "What's on my plate?", "What needs a decision?"],
};
function stepText(name, i = {}) {
  const ch = i.channel ? " #" + i.channel : "", doc = i.path ? " docs/" + i.path : "";
  const map = {
    list_projects: "Looking at the projects", search: `Searching for “${i.query || ""}”`, read_project_guide: "Reading the project guide",
    update_project_guide: "Updating the project guide (CLAUDE.md)", catch_up: "Catching up on the project", list_channels: "Looking at the channels",
    read_channel: "Reading" + ch, post_message: "Posting in" + ch, react: `Reacting ${i.emoji || ""}`, create_channel: "Creating #" + (i.name || ""),
    list_todo: "Looking at the task list", add_todo: "Adding a task", edit_todo: "Changing task " + (i.id || ""),
    comment_todo: "Commenting on " + (i.id || ""), set_todo_done: "Updating " + (i.id || ""),
    list_events: "Looking at the calendar", schedule_meeting: "Scheduling " + (i.title || "a meeting"), add_event: "Adding " + (i.title || "an event"),
    edit_event: "Changing an event", list_docs: "Looking at the docs", read_doc: "Reading" + doc, create_doc: "Writing a new doc" + doc,
    append_to_doc: "Adding to" + doc, edit_doc: "Editing" + doc, rewrite_doc: "Rewriting" + doc,
    list_sheets: "Looking at the sheets", read_sheet: "Reading the sheet " + (i.name || ""), create_sheet: "Creating a sheet", edit_sheet: "Changing the sheet " + (i.name || ""),
    list_whiteboards: "Looking at the whiteboards", read_whiteboard: "Looking at the whiteboard", create_whiteboard: "Creating a whiteboard",
    add_to_whiteboard: "Adding to the whiteboard", edit_whiteboard_item: "Changing a whiteboard item", create_project: "Creating a project",
    sync: "Syncing with GitHub",
  };
  return map[name] || name.replace(/_/g, " ");
}

function aiPanel() {
  let el = $("#ai");
  if (el) return el;
  el = h("aside", { id: "ai", "aria-label": "Ask AI", tabindex: "-1" });
  el.addEventListener("keydown", e => { if (e.key === "Escape") closeAI(); });
  // Keep announcements outside the panel contents replaced while the answer streams.
  $("#body").append(el, h("p", { id: "ai-sr", class: "sr-only", role: "status", "aria-live": "polite" }));
  return el;
}
function openAI(prefill) {
  if (!LIVE && !DEMO_AI) { toast(READ_ONLY); return; }
  if (atHome() || document.body.classList.contains("board-full")) return;   // the AI works inside a project page
  const fresh = !$("#ai");
  if (fresh) { drawAI(); void aiPanel().offsetWidth; }   // drawn off screen first, so it slides in instead of popping up
  document.body.classList.add("ai-open");
  $("#ai-btn")?.setAttribute("aria-expanded", "true");
  if (!fresh) drawAI();
  const inp = $("#ai-in");
  if (!inp) { $("#ai").focus({ preventScroll: true }); return; }
  if (prefill) { inp.value = prefill; inp.dispatchEvent(new Event("input")); }
  if (!coarse.matches) inp.focus();
  else if (prefill) setTimeout(() => inp.focus({ preventScroll: true }), 340);   // after the slide, so the keyboard doesn't fight it
  else $("#ai")?.focus({ preventScroll: true });
}
function closeAI() { document.body.classList.remove("ai-open"); checkRead(); $("#ai-btn")?.setAttribute("aria-expanded", "false"); $("#ai-btn")?.focus(); }
function toggleAI() { document.body.classList.contains("ai-open") ? closeAI() : openAI(""); }

// An answer is a list of parts in the order they happened: text (growing as it is written) and steps.
const AI_WRITES = /^(post_message|react|create_channel|add_todo|edit_todo|comment_todo|set_todo_done|schedule_meeting|add_event|edit_event|create_doc|append_to_doc|edit_doc|rewrite_doc|create_whiteboard|add_to_whiteboard|edit_whiteboard_item)$/;
const iconBtn = (name, label, onclick, cls = "", extra = {}) =>
  h("button", { type: "button", class: "ai-ib " + cls, title: label, "aria-label": label, onclick, html: ICON[name], ...extra });
const aiModel = () => localStorage.getItem("multaqa-ai-model") === "opus" ? "opus" : "sonnet";

function stepLink(name, i = {}, proj = P) {
  if (i.path) return { href: R("doc/" + i.path, proj), label: "docs/" + i.path };
  if (i.channel) return { href: R("c/" + i.channel, proj), label: "#" + i.channel };
  if (/todo/.test(name)) return { href: R("todo", proj), label: "Tasks" + (i.id ? " " + i.id : "") };
  if (/event|meeting/.test(name)) return { href: R("cal", proj), label: "Calendar" };
  if (/whiteboard/.test(name)) return { href: i.board ? R("board/" + i.board, proj) : R("board", proj), label: "Whiteboard" };
  return null;
}
function aiParts(it) {   // older saved answers kept steps and texts apart
  if (it.parts) return it.parts;
  return [...(it.steps || []).map(s => ({ k: "s", ...s })), ...(it.texts || []).map(t => ({ k: "t", text: t }))];
}
function aiMsg(it, live, last, prev) {
  const proj = P;
  if (it.role === "user") return h("div", { class: "ai-u" },
    it.images?.length ? h("div", { class: "ai-imgs" }, it.images.map(n => h("a", { href: fileUrl(n), target: "_blank", rel: "noopener", title: "Open full size" },
      h("img", { src: fileUrl(n), alt: "Attached picture", loading: "lazy" })))) : null,
    it.text ? h("div", { class: "ai-bubble", dir: "auto" }, it.text) : null);
  const parts = aiParts(it), out = [];
  const stepLi = s => h("li", { class: "ai-step " + (s.state || "run"), title: s.state === "stop" ? "Stopped: this step may still have finished" : s.error || "" },
    h("span", { class: "dot", "aria-hidden": "true" }),
    s.href && s.state === "ok" && s.write ? h("a", { href: s.href }, s.text) : h("span", {}, s.text),
    s.error ? h("small", {}, s.error) : s.state === "stop" ? h("small", {}, "stopped; may have finished") : null);
  for (let k = 0; k < parts.length; k++) {
    if (parts[k].k === "t") {
      const lastPart = k === parts.length - 1;
      out.push(h("div", { class: "md ai-text" + (live && lastPart ? " typing" : ""), html: md(parts[k].text) }));
      continue;
    }
    const run = [];
    while (k < parts.length && parts[k].k === "s") run.push(parts[k++]);
    k--;
    const ol = h("ol", { class: "ai-steps", "aria-label": "What the AI did" }, run.map(stepLi));
    const bad = run.some(s => s.state !== "ok");
    out.push(!live && run.length > 2 && !bad
      ? h("details", { class: "ai-fold" }, h("summary", {}, icon("right"), `${run.length} steps: ${run.slice(0, 3).map(s => s.text).join(", ")}${run.length > 3 ? "…" : ""}`), ol)
      : ol);
  }
  // what changed, with links, once the run is over
  const changed = [], seen = new Set();
  for (const s of parts) if (s.k === "s" && s.write && s.state === "ok" && s.href && !seen.has(s.href + s.label)) { seen.add(s.href + s.label); changed.push(s); }
  const text = parts.filter(x => x.k === "t").map(x => x.text).join("\n\n");
  const actions = !live && (text || it.error) ? h("div", { class: "ai-acts" },
    text ? iconBtn("copy", "Copy", e => {
      const b = e.currentTarget;
      navigator.clipboard?.writeText(text).then(() => { b.innerHTML = ICON.check; b.title = "Copied"; setTimeout(() => { b.innerHTML = ICON.copy; b.title = "Copy"; }, 1500); });
    }) : null,
    last && prev ? iconBtn("again", it.error ? "Try again" : "Ask again", () => aiSend(prev.text, prev.images || [], proj)) : null,
    it.seconds ? h("span", { class: "ai-time", title: "Time for this answer" }, `${it.seconds} s`) : null) : null;
  return h("div", { class: "ai-a" + (live ? " live" : "") },
    ...out,
    it.error ? h("p", { class: "ai-err" }, it.error) : null,
    live && !parts.length ? h("p", { class: "ai-think" }, h("span", { class: "shimmer" }, "Thinking…")) : null,
    !live && changed.length ? h("p", { class: "ai-changed" }, `Changed ${changed.length === 1 ? "1 thing" : changed.length + " things"}: `,
      ...changed.flatMap((s, n) => [n ? ", " : "", h("a", { href: s.href }, s.label)])) : null,
    actions);
}

function drawAI() {
  if (DEMO_AI) return drawDemoAI();
  const el = aiPanel(), c = aiConv(), here = aiHere(), proj = P, AI = aiState();
  // keep what they're typing, focus and reading position across redraws while an answer streams in
  const old = $("#ai-in"), oldLog = el.querySelector(".ai-log");
  const keep = old && old.dataset.project === P ? { v: old.value, focus: document.activeElement === old, a: old.selectionStart, b: old.selectionEnd } : null;
  const pinned = !oldLog || oldLog.scrollHeight - oldLog.scrollTop - oldLog.clientHeight < 80;
  const top = oldLog?.scrollTop || 0;
  const log = h("div", { class: "ai-log", role: "region", tabindex: "0", "aria-label": "Conversation with the AI" });
  if (!c.items.length) {
    log.append(h("div", { class: "ai-empty" },
      h("img", { class: "ai-art", src: "icons/ai-welcome.jpg", alt: "", "aria-hidden": "true" }),
      h("h3", {}, "Ask about anything here"),
      h("p", {}, "I can read and update this project. I'll show each step and save changes in Git."),
      h("div", { class: "ai-chips" }, (AI_SUGGEST[here.kind] || AI_SUGGEST.project).map(t =>
        h("button", { type: "button", class: "ai-chip", onclick: () => openAI(t) }, t)))));
  } else c.items.forEach((it, k) => log.append(aiMsg(it, AI.busy && k === c.items.length - 1, k === c.items.length - 1, c.items[k - 1])));
  const inp = h("textarea", { id: "ai-in", "data-project": P, rows: 1, placeholder: AI.busy ? "Working…" : "Ask or tell the AI what to change", "aria-label": "Message to the AI", dir: "auto",
    title: coarse.matches ? "" : "Enter sends · Shift+Enter makes a new line" });
  inp.addEventListener("input", () => { inp.style.height = "auto"; inp.style.height = Math.min(160, inp.scrollHeight) + "px"; });
  countText(inp, 4000);
  inp.addEventListener("input", () => AI.text = inp.value);
  inp.value = keep ? keep.v : AI.text;
  inp.addEventListener("keydown", e => {
    // on a phone Return is a new line (Send is the button); on a computer Enter sends
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !coarse.matches) { e.preventDefault(); aiSend(inp.value, null, proj); }
    if (e.key === "ArrowUp" && !inp.value) {   // bring back the last question
      const lastQ = [...c.items].reverse().find(x => x.role === "user" && x.text);
      if (lastQ) { e.preventDefault(); inp.value = lastQ.text; inp.dispatchEvent(new Event("input")); }
    }
  });
  inp.addEventListener("paste", e => { const f = [...(e.clipboardData?.files || [])].filter(x => x.type.startsWith("image/")); if (f.length) { e.preventDefault(); aiAttach(f, proj); } });
  const thumbs = h("div", { class: "ai-pending" }, AI.pending.map((pic, k) => h("span", { class: "thumb" },
    h("img", { src: pic.preview, alt: pic.file.name }), h("button", { type: "button", disabled: AI.uploading,
      "aria-label": pic.name ? "Remove from message only" : "Remove picture", onclick: () => { AI.pending.splice(k, 1); drawAI(); } }, icon("close")))));
  const model = h("select", { class: "ai-model", "aria-label": "AI model", title: "Sonnet answers fast; Opus thinks harder (slower)", disabled: AI.busy || AI.uploading,
    onchange: e => localStorage.setItem("multaqa-ai-model", e.target.value) },
    h("option", { value: "sonnet" }, "Sonnet · fast"), h("option", { value: "opus" }, "Opus · best"));
  model.value = aiModel();
  const box = h("div", { class: "ai-box" + (AI.busy ? " busy" : "") }, thumbs,
    AI.pending.length ? h("small", { role: "status" }, AI.uploading ? "Uploading…" : AI.pending.some(pic => pic.name)
      ? "Uploaded pictures stay in Files if removed here." : "Send shares pictures in this project’s Files.") : null, inp,
    h("div", { class: "ai-box-row" },
      iconBtn("plus", "Attach a picture", () => {
        const f = h("input", { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp", multiple: true });
        f.addEventListener("change", () => aiAttach([...f.files], proj)); f.click();
      }, "round", { disabled: AI.busy || AI.uploading }),
      model,
      h("bdi", { class: "ai-hint destination", title: S.project.name }, S.project.name),
      AI.busy ? iconBtn("stop", "Stop", () => AI.ctl?.abort(), "send stop")
        : iconBtn("up", "Send", () => aiSend(inp.value, null, proj), "send", { disabled: AI.uploading })));
  box.addEventListener("dragover", e => { e.preventDefault(); box.classList.add("drop"); });
  box.addEventListener("dragleave", () => box.classList.remove("drop"));
  box.addEventListener("drop", e => { e.preventDefault(); box.classList.remove("drop"); aiAttach([...e.dataTransfer.files].filter(x => x.type.startsWith("image/")), proj); });
  const latest = h("button", { type: "button", class: "ai-latest", hidden: true, "aria-label": "Go to the latest", title: "Latest", html: ICON.down,
    onclick: () => { log.scrollTo({ top: log.scrollHeight, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" }); } });
  el.replaceChildren(
    h("div", { class: "ai-head" },
      h("div", { class: "ai-title" }, icon("spark"), "Ask AI"),
      h("span", { class: "ai-here", title: "The AI knows you're looking at this" }, here.label),
      h("div", { class: "ai-pill" },
        iconBtn("edit", "New chat (this one is cleared)", () => { if (c.items.length && !confirm("Start a new chat? This conversation will be cleared.")) return; localStorage.removeItem(aiKey()); AI.pending = []; drawAI(); }, "", { disabled: AI.busy || AI.uploading }),
        iconBtn("close", "Close", closeAI))),
    h("div", { class: "ai-logwrap" }, log, latest),
    ...(AI.busy ? [h("div", { class: "ai-status" }, h("span", { class: "shimmer" }, "Working"), h("span", { id: "ai-elapsed" }, ""))] : []),
    box,
    ...(c.items.length ? [] : [h("p", { class: "ai-foot" }, "Runs Claude on the computer hosting Multaqa. What it writes is signed as Claude and kept in Git.")]));
  log.scrollTop = !c.items.length ? 0 : pinned ? log.scrollHeight : top;
  latest.hidden = pinned || !c.items.length;
  log.addEventListener("scroll", () => { latest.hidden = !c.items.length || log.scrollHeight - log.scrollTop - log.clientHeight < 80; });
  if (keep || inp.value) inp.dispatchEvent(new Event("input"));
  if (keep?.focus) { inp.focus(); inp.setSelectionRange(keep.a, keep.b); }
}

async function aiAttach(files, proj = P) {
  if (proj !== P) return;
  const imgs = files.filter(f => f.type.startsWith("image/"));
  if (imgs.length < files.length) toast("Only pictures can go to the AI (png, jpg, gif, webp).");
  if (!imgs.length || needName()) return;
  const AI = aiState(proj), room = 4 - AI.pending.length;
  if (imgs.length > room) toast(room ? `Up to 4 pictures per message: the first ${room} are added.` : "Up to 4 pictures per message.");
  for (const f of imgs.slice(0, room)) {
    if (f.size > 5e6) { toast(f.name + " is over 5 MB"); continue; }
    if (!/\.(png|jpe?g|gif|webp)$/i.test(f.name)) { toast("Use PNG, JPG, GIF or WebP."); continue; }
    const reader = new FileReader(), pic = { file: f };
    AI.pending.push(pic);
    reader.onload = () => { pic.preview = reader.result; if (P === proj) drawAI(); };
    reader.onerror = () => { toast("Couldn’t preview " + f.name); };
    reader.readAsDataURL(f);
  }
  drawAI();
}

async function aiSend(text, again, proj = P) {
  if (P !== proj || parseHash().slug !== proj) return;
  if (!LIVE) { toast(READ_ONLY); return; }
  text = String(text || "").trim();
  if ([...text].length > 4000) { toast("Use up to 4,000 characters.", true); return; }
  const AI = aiState(proj);
  if (AI.busy || AI.uploading || (!text && !(again || AI.pending).length) || needName()) return;
  const pictures = again ? [] : AI.pending.slice();
  if (editingDoc() && edState.dirty?.() && edState.save) {   // let the AI see what's in the editor
    if (!(await edState.save())) { toast("Your doc couldn't be saved, so the message wasn't sent. Check the note above the editor.", true); return; }
    toast("Saved your doc first, so the AI sees your latest text");
  }
  if (P !== proj || parseHash().slug !== proj) return;
  if (AI.busy || AI.uploading || pictures.some(pic => !AI.pending.includes(pic))) return;
  if (pictures.length) {
    AI.uploading = true; drawAI();
    try {
      for (const pic of pictures) {
        if (!pic.name) pic.name = (await uploadOne(pic.file, proj)).name;
      }
    } catch (e) { toast("Message not sent. " + e.message, true); return; }
    finally { AI.uploading = false; if (P === proj) drawAI(); }
    if (P !== proj || parseHash().slug !== proj) return;
    AI.pending = AI.pending.filter(pic => !pictures.includes(pic));
  }
  const key = aiKey(), c = aiConv(), images = again || pictures.map(pic => pic.name);
  c.items.push({ role: "user", text, images });
  const it = { role: "ai", parts: [] };
  let open = null;   // the text part being written
  c.items.push(it); aiSave(c);
  const inBox = $("#ai-in");
  if (!again && inBox?.dataset.project === proj && inBox.value.trim() === text) AI.text = inBox.value = "";
  AI.busy = true; AI.ctl = new AbortController(); drawAI();
  $("#ai-sr").textContent = "The AI is working.";
  const lg = $("#ai .ai-log"); if (lg) lg.scrollTop = lg.scrollHeight;   // their own question: go to the bottom
  let changed = false;
  let rt = 0;
  const redraw = now => {   // at most every 120 ms while words stream in
    c.items = c.items.slice(-40); localStorage.setItem(key, JSON.stringify(c));
    if (P !== proj) return;
    if (now) { clearTimeout(rt); rt = 0; drawAI(); } else if (!rt) rt = setTimeout(() => { rt = 0; if (P === proj) drawAI(); }, 120);
  };
  const t0 = Date.now();
  const tick = setInterval(() => { const e = $("#ai-elapsed"); if (P === proj && e) e.textContent = ` · ${Math.round((Date.now() - t0) / 1000)} s`; }, 1000);
  try {
    const r = await fetch(`/api/ask?p=${encodeURIComponent(proj)}`, {
      method: "POST", signal: AI.ctl.signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ by: me(), message: text || "(see the picture)", images, page: aiPage(), page_path: (parseHash().view.match(/^(?:edit|doc)\/(.+)/) || [])[1] || null, session: c.session || null, model: aiModel() }),
    });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "The AI couldn't start.");
    const rd = r.body.getReader(), dec = new TextDecoder(); let buf = "";
    for (;;) {
      const { value, done } = await rd.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        let e; try { e = JSON.parse(line); } catch { continue; }
        if (e.t === "start") c.session = e.session;
        else if (e.t === "delta") { if (!open) { open = { k: "t", text: "" }; it.parts.push(open); } open.text += e.text; }
        else if (e.t === "text") { if (open) { open.text = e.text; open = null; } else it.parts.push({ k: "t", text: e.text }); }
        else if (e.t === "tool") {
          open = null;
          const ln = stepLink(e.name, e.input || {}, proj);
          it.parts.push({ k: "s", id: e.id, text: stepText(e.name, e.input), state: "run", write: AI_WRITES.test(e.name), href: ln?.href, label: ln?.label });
        }
        else if (e.t === "tool_done") { const st = it.parts.find(x => x.k === "s" && x.id === e.id); if (st) { st.state = e.ok ? "ok" : "bad"; st.error = e.error || ""; } }
        else if (e.t === "done") { changed = e.changed; it.seconds = e.seconds; }
        else if (e.t === "error") it.error = e.text;
        redraw(e.t !== "delta");
      }
    }
  } catch (e) {
    it.error = e.name === "AbortError" ? (it.parts.some(x => x.k === "t") ? "Stopped. What came so far is above." : "Stopped.")
      : e instanceof TypeError ? "The connection dropped. If it was a change, check the page before trying again." : e.message;
  }
  clearInterval(tick);
  it.parts.forEach(st => { if (st.k === "s" && st.state === "run") st.state = "stop"; });   // may have finished on the server
  AI.busy = false; AI.ctl = null;
  if (P === proj) $("#ai-sr").textContent = it.error ? "The AI stopped. " + it.error : "The AI answered.";
  redraw(true);
  if (changed && P === proj && await reloadState()) {
    drawNav();
    if (editingDoc() && edState.check) edState.check(false); else if (!editing) render();
  }
}

// ---------- Ask AI in the website demo: prepared answers, no AI ----------
// Only in the read-only demo (DEMO_AI). Each preset question is answered from the demo's own data (data.json, already moved
// to today's dates), so the answers follow whichever project is open and never go stale. Nothing is sent anywhere.
const DAI = { busy: false, run: 0, conv: {} };   // conv: the questions asked so far, per project, in memory only
const daiNote = "Sample answers · No AI service is connected";
const daiData = () => STATIC.p[P] || STATIC.p[Object.keys(STATIC.p)[0]];
const daiClean = t => String(t || "").replace(/^Re: [^\n]*\n\n/, "").replace(/\s+/g, " ").trim();
const daiCut = (t, n = 150) => t.length > n ? t.slice(0, n - 1).replace(/\s+\S*$/, "") + "…" : t;
const daiLong = d => dt(d).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" });
const daiRel = d => { const n = daysSince(localISO(), d); return n <= 0 ? "today" : n === 1 ? "tomorrow" : `in ${n} days`; };
const daiPlural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const daiChannels = D => (D.state.channels || []).filter(c => c.name !== "claude-log" && (D.messages[c.name] || []).length);
function daiEvents(D) {   // from now on, soonest first
  const now = localISO() + " " + new Date().toTimeString().slice(0, 5);
  return (D.calendar || []).filter(e => (e.end || e.start) >= localISO() && !(e.time && e.start + " " + e.time < now && !e.end))
    .sort((a, b) => (a.start + (a.time || "")).localeCompare(b.start + (b.time || "")));
}
const daiWhen = e => daiLong(e.start) + (e.time ? " at " + time(e.start + " " + e.time) : "");
const daiOpenTodo = D => (D.todo || []).filter(t => !t.done);
const daiIsDecision = t => /decid|decision|waiting/i.test(t.group || "");
function daiDocPick(D) {   // the doc to summarise: a plan if there is one, else the first that is not the README
  const docs = D.state.docs || [], others = docs.filter(d => !/^readme\.md$/i.test(d.path));
  return others.find(d => /plan/i.test(d.title + d.path)) || others[0] || docs[0] || null;
}
function daiBoard(src) {   // the board's text in data.json: frames with their notes, then everything outside a frame
  const frames = [], loose = []; let cur = null, zone = "";
  for (const ln of String(src || "").split("\n")) {
    let m;
    if ((m = ln.match(/^## Frame (\S+) "(.*)" at /))) { cur = { title: m[2], notes: [] }; frames.push(cur); zone = "frame"; continue; }
    if (/^## Not in a frame/.test(ln)) { zone = "loose"; continue; }
    if (/^## /.test(ln)) { zone = ""; continue; }
    if ((m = ln.match(/^- (\S+) (\S+?)(?: (\w+))? at \([^)]*\): "(.*)"$/)) && zone) {
      const n = { type: m[2], text: m[4].replace(/\\"/g, '"') };
      if (zone === "frame") cur.notes.push(n); else loose.push(n);
    }
  }
  return { frames, loose };
}

function daiCatchUp(D) {
  const steps = [], out = [`**Catch-up on ${S.project?.name || P}**`];
  for (const c of daiChannels(D)) {
    const ms = D.messages[c.name]; steps.push("Read #" + c.name);
    out.push("", `**#${c.name}**: ${daiPlural(ms.length, "message")}, the latest on ${shortDate(day(ms[ms.length - 1].at))}`);
    for (const m of ms.slice(-3)) {
      const reply = (m.text.match(/^Re: [^\n]{1,32}? - ([^\n]{1,200})\n/) || [])[1];
      out.push(`- **${m.by}**, ${shortDate(day(m.at))}${reply ? ` (replying to ${reply})` : ""}: ${daiCut(daiClean(m.text))}`);
    }
    const qi = ms.map((m, k) => /\?/.test(m.text) ? k : -1).filter(k => k >= 0).pop();   // a question nobody else answered
    if (qi !== undefined && ms.slice(qi + 1).every(m => m.by === ms[qi].by)) {
      const line = daiClean(ms[qi].text);
      const q = (line.slice(0, line.indexOf("?")).split(/[.!]/).pop() + "?").trim();
      out.push(`Open question: ${daiCut(q, 120)} (${ms[qi].by})`);
    }
  }
  if (!steps.length) out.push("", "Nothing has been posted yet.");
  return { steps, md: out.join("\n") };
}
function daiOpen(D) {
  const open = daiOpenTodo(D), done = (D.todo || []).length - open.length, today = localISO();
  const item = t => `- ${t.text} (${t.who || "no owner yet"}${t.day ? `, due ${shortDate(t.day)}${t.day < today ? ", overdue" : ""}` : ""})`;
  const out = [`**${open.length} open, ${done} done in ${S.project?.name || P}**`];
  const wait = open.filter(daiIsDecision), rest = open.filter(t => !daiIsDecision(t)), groups = new Map();
  for (const t of rest) groups.set(t.group || "", [...(groups.get(t.group || "") || []), t]);
  for (const [g, list] of groups) out.push("", ...(g || groups.size > 1 ? [`**${g || "Other"}**`] : []), ...list.map(item));
  out.push("", "**Waiting on a decision**", ...(wait.length ? wait.map(item) : ["- Nothing is waiting on a decision."]));
  const by = {}; for (const t of open) by[t.who || "no owner yet"] = (by[t.who || "no owner yet"] || 0) + 1;
  out.push("", "**Who has what:** " + Object.entries(by).map(([w, n]) => `${w} ${n}`).join(", "));
  return { steps: ["Read Tasks"], md: out.join("\n") };
}
function daiNext(D) {
  const evs = daiEvents(D), next = evs.find(e => e.time) || evs[0];
  if (!next) return { steps: ["Read Calendar"], md: "Nothing is scheduled yet." };
  const out = [`**Next meeting: ${next.title}**`, "", `${daiWhen(next)} (${daiRel(next.start)})${next.duration ? `, ${next.duration} min` : ""}`];
  if (next.where) out.push("", `Where: ${next.where}`);
  if (next.who) out.push("", `Who: ${next.who}`);
  if (next.notes) out.push("", `Note: ${next.notes}`);
  const after = evs.filter(e => e !== next).slice(0, 3);
  if (after.length) out.push("", "**After that**", ...after.map(e => `- ${e.title}, ${daiWhen(e)}`));
  return { steps: ["Read Calendar"], md: out.join("\n") };
}
function daiDoc(D) {
  const d = daiDocPick(D);
  if (!d) return { steps: ["Looked at the docs"], md: "There are no docs in this project yet." };
  const text = (D.docs[d.path] || {}).text || "", intro = [], secs = []; let cur = null, table = null;
  for (const raw of text.replace(/\r/g, "").split("\n")) {
    const ln = raw.trim(); let m;
    if ((m = ln.match(/^(#{1,6})\s+(.*)/))) { table = null; if (m[1].length > 1) { cur = { h: m[2], lines: [] }; secs.push(cur); } continue; }
    if (!ln) { table = null; continue; }
    const put = s => (cur ? cur.lines : intro).push(s);
    if (/^\|.*\|$/.test(ln)) {
      const cells = ln.replace(/^\||\|$/g, "").split("|").map(c => c.trim());
      if (/^[\s:|-]+$/.test(cells.join(""))) continue;
      if (!table) { table = cells; continue; }
      put(`- ${/^\d+$/.test(cells[0]) ? table[0] + " " : ""}${cells[0]}: ${cells.slice(1).join(", ")}`);
    } else put(/^([-*]|\d+\.)\s/.test(ln) ? "- " + ln.replace(/^([-*]|\d+\.)\s+/, "") : ln);
  }
  const para = intro.filter(l => !l.startsWith("- ")), bullets = intro.filter(l => l.startsWith("- "));
  const out = [`**${d.title}** (docs/${d.path})`, ...(para.length ? ["", para.slice(0, 2).join(" ")] : []), ...(bullets.length ? ["", ...bullets.slice(0, 5)] : [])];
  for (const s of secs.slice(0, 5)) out.push("", `**${s.h}**`, ...s.lines.slice(0, 4).map(l => l.startsWith("- ") ? l : "- " + l));
  return { steps: ["Read docs/" + d.path], md: out.join("\n") };
}
function daiBoardAnswer(D) {
  const b = daiBoard(D.board), title = b.loose.find(n => n.type === "text"), stickies = b.loose.filter(n => n.type !== "text");
  const count = b.frames.reduce((n, f) => n + f.notes.length, 0) + b.loose.length;
  const out = [`**The whiteboard**: ${daiPlural(count, "note")}${b.frames.length ? ` in ${daiPlural(b.frames.length, "frame")} and around them` : ""}${title ? `, titled “${title.text}”` : ""}`];
  for (const f of b.frames) out.push("", `**${f.title}** (${daiPlural(f.notes.length, "note")})`, ...f.notes.map(n => "- " + n.text));
  if (stickies.length) out.push("", "**Still open on the board**", ...stickies.map(n => "- " + n.text));
  if (!count) out.push("", "The board is empty.");
  return { steps: ["Looked at the whiteboard"], md: out.join("\n") };
}
function daiDraft(D, ch) {
  const evs = daiEvents(D), next = evs.find(e => e.time) || evs[0], open = daiOpenTodo(D), wait = open.filter(daiIsDecision)[0];
  const lines = [`Hi all, a quick update on ${S.project?.name || P}.`];
  if (next) lines.push(`Next up: ${next.title}, ${daiWhen(next)}${next.where ? ` at ${next.where}` : ""}.`);
  lines.push(`${daiPlural(open.length, "task")} ${open.length === 1 ? "is" : "are"} still open.`);
  if (wait) lines.push(`Still to decide: ${wait.text}`);
  lines.push("Can everyone say here if they can make it?");
  return { steps: ["Read #" + ch, "Read Tasks", "Read Calendar"], md: `Here is a draft for **#${ch}**, written from the open tasks and the calendar:`, draft: lines.join("\n") };
}
function daiPresets(D) {
  const d = daiDocPick(D), ch = (D.state.channels || []).some(c => c.name === "general") ? "general" : (daiChannels(D)[0] || {}).name || "general";
  return [
    { label: "Catch me up", run: () => daiCatchUp(D) },
    { label: "What's still open?", run: () => daiOpen(D) },
    { label: "When is the next meeting?", run: () => daiNext(D) },
    { label: d ? `Summarise the ${d.title}` : "Summarise a doc", run: () => daiDoc(D) },
    { label: "What's on the whiteboard?", run: () => daiBoardAnswer(D) },
    { label: `Draft a post for #${ch}`, run: () => daiDraft(D, ch) },
  ];
}

function daiAnswerEl(it) {   // the finished answer for one question
  const steps = it.steps.map(s => h("li", { class: "ai-step ok" }, h("span", { class: "dot", "aria-hidden": "true" }), h("span", {}, s)));
  const draft = it.draft ? h("div", { class: "demo-draft" },
    h("p", { class: "demo-draft-text", lang: "en" }, it.draft),
    h("div", { class: "demo-post" },
      h("button", { type: "button", class: "btn primary", disabled: true, "aria-describedby": "demo-post-why" }, "Post"),
      h("p", { id: "demo-post-why", class: "demo-post-why" }, "Read-only demo: in your own Multaqa, Claude would post this as 'Claude (your session)'."))) : null;
  return h("div", { class: "ai-a" },
    steps.length ? h("ol", { class: "ai-steps", "aria-label": "What the demo looked at" }, steps) : null,
    h("div", { class: "md ai-text", html: md(it.md) }), draft);
}
const daiUser = it => h("div", { class: "ai-u" }, h("div", { class: "ai-bubble", dir: "auto" }, it.q));

async function daiAsk(label, build) {
  if (DAI.busy) return;
  const log = $("#ai .ai-log"); if (!log) return;
  const my = ++DAI.run, it = { q: label, ...build() }, wait = ms => new Promise(r => setTimeout(r, ms));
  (DAI.conv[P] = DAI.conv[P] || []).push(it);
  DAI.busy = true; $("#ai")?.classList.add("demo-busy");
  document.querySelectorAll("#ai .demo-presets .ai-chip").forEach(b => b.setAttribute("aria-disabled", "true"));
  log.querySelector(".ai-empty")?.remove();
  const choices = $(".demo-choices", log);
  choices.before(daiUser(it));
  log.focus({ preventScroll: true });
  const fast = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const wrap = h("div", { class: "ai-a live" }), ol = h("ol", { class: "ai-steps", "aria-label": "What the demo looked at" }), text = h("div", { class: "md ai-text typing", "aria-hidden": "true" });
  choices.before(wrap); wrap.append(ol);
  // Follow the answer without scrolling past it to the next set of questions.
  const toEnd = () => { log.scrollTop = log.scrollHeight - choices.offsetHeight - log.clientHeight; };
  toEnd();
  if (!fast) {
    if (!it.steps.length) wrap.append(h("p", { class: "ai-think" }, h("span", { class: "shimmer" }, "Thinking…")));
    await wait(350); if (my !== DAI.run) return;
    for (const s of it.steps) {
      const li = h("li", { class: "ai-step run" }, h("span", { class: "dot", "aria-hidden": "true" }), h("span", {}, s));
      ol.append(li); toEnd();
      await wait(420); if (my !== DAI.run) return;
      li.className = "ai-step ok";
    }
    wrap.querySelector(".ai-think")?.remove();
    wrap.append(text);
    for (let n = 0; n < it.md.length; n += 5) {
      text.innerHTML = md(it.md.slice(0, n + 5)); toEnd();
      await wait(14); if (my !== DAI.run) return;
    }
  }
  wrap.replaceWith(daiAnswerEl(it)); toEnd();
  DAI.busy = false; $("#ai")?.classList.remove("demo-busy");
  document.querySelectorAll("#ai .demo-presets .ai-chip").forEach(b => b.removeAttribute("aria-disabled"));
  const sr = $("#ai-sr"); if (sr) sr.textContent = "Answer: " + it.md.replace(/[*_`#]/g, "") + (it.draft ? " Draft: " + it.draft : "");
}
function drawDemoAI() {
  DAI.run++; DAI.busy = false;   // a redraw ends any answer being typed (it is kept in full)
  const el = aiPanel(), D = daiData(), conv = DAI.conv[P] || [], here = aiHere();
  el.classList.remove("demo-busy");
  const log = h("div", { class: "ai-log demo-log", role: "region", "aria-label": "Conversation with the demo assistant", tabindex: "0" });
  if (!conv.length) log.append(h("div", { class: "ai-empty" },
    h("img", { class: "ai-art", src: "icons/ai-welcome.jpg", alt: "", "aria-hidden": "true" }),
    h("h3", {}, "Ask about this project")));
  for (const it of conv) log.append(daiUser(it), daiAnswerEl(it));
  const chips = daiPresets(D).map(p => h("button", { type: "button", class: "ai-chip", onclick: () => daiAsk(p.label, p.run) }, p.label));
  log.append(h("div", { class: "demo-choices" },
    h("p", { class: "demo-note", role: "note" }, daiNote),
    h("div", { class: "demo-presets", role: "group", "aria-label": "Questions to try" }, chips)));
  el.replaceChildren(
    h("div", { class: "ai-head" },
      h("div", { class: "ai-title" }, icon("spark"), "Ask AI"),
      h("span", { class: "ai-here" }, here.label),
      h("div", { class: "ai-pill" }, iconBtn("close", "Close", closeAI))),
    h("div", { class: "ai-logwrap" }, log));
  if (conv.length) log.scrollTop = log.scrollHeight;
}

// ---------- version and "Update to latest" ----------
function gitWords(branch) {   // "main...origin/main [ahead 3]" in plain words
  const ahead = +(String(branch).match(/ahead (\d+)/) || [0, 0])[1], behind = +(String(branch).match(/behind (\d+)/) || [0, 0])[1];
  if (!String(branch).includes("...") || branch.includes("[gone]")) return "Check the GitHub connection";
  if (!ahead && !behind) return "No pending commits";
  return [ahead ? `${ahead} change${ahead > 1 ? "s" : ""} not on GitHub yet` : "", behind ? `${behind} new on GitHub` : ""].filter(Boolean).join(" · ") + " (Sync sends and gets them)";
}
function showSync(result) {
  const panel = $("#sync-result");
  const summary = (result.ok ? "Sync complete" : "Sync failed") + (result.at ? " · " + result.at : "");
  panel.hidden = false;
  panel.classList.toggle("failed", !result.ok);
  $("summary", panel).replaceChildren(...(result.ok ? [] : [icon("alert"), " "]), summary);
  const details = $("div", panel);
  if (result.spaces) {
    details.replaceChildren(...result.spaces.map(sp => h("p", {},
      h("bdi", {}, sp.name), sp.ok ? " · " : " · Sync failed · ", sp.message,
      sp.checkpoint ? h("small", {}, "Local save · " + sp.checkpoint) : null,
      sp.push ? h("small", {}, "Last push · " + sp.push) : null)));
  } else details.textContent = result.message;
}
async function syncNow() {
  let result;
  try { result = await api("/api/sync", {}); }
  catch (e) { result = { ok: false, message: e.message + " Check the connection to the computer and try again." }; }
  showSync(result);
  const brief = result.message.length > 180 ? "Open Sync details in the sidebar." : result.message;
  toast(result.ok ? brief : "Sync failed. " + brief, !result.ok);
  try { await refresh(true); }
  catch (e) { toast("Could not refresh. " + e.message, true); }
}
async function drawAbout() {
  const a = await api("/api/about").catch(() => null);
  if (!a) return;
  const el = $("#about");
  const btn = h("button", { type: "button", class: "update" + (a.app_updates ? " has" : ""), onclick: () => updateApp(btn) },
    a.app_updates ? `Update available (${a.app_updates})` : "Update to latest");
  if (a.last_sync || a.sync) showSync(a.last_sync || a.sync);
  else $("#sync-result").hidden = true;
  el.replaceChildren(h("span", { title: `Running since ${a.started}` }, ["Multaqa", a.date, a.commit].filter(Boolean).join(" · ")),
    a.can_update ? btn : h("span", { class: "upd-note", title: "Updates are applied on the computer that runs Multaqa" }, a.app_updates ? "Update waiting" : ""));
}
async function updateApp(btn) {
  if (editing && edState.dirty?.()) { toast("Save your doc first."); return; }
  if (!confirm("Download the newest Multaqa from GitHub and restart it? Everyone using it sees a short pause.")) return;
  btn.disabled = true; btn.textContent = "Updating…";
  try {
    const before = (await api("/api/about")).commit;
    const r = await api("/api/update", {});
    if (!r.restarting) { toast(r.ok ? "Multaqa is up to date." : r.message); btn.disabled = false; drawAbout(); return; }
    toast("New version downloaded. Restarting…");
    for (let i = 0; i < 40; i++) {   // wait for the restarted app, then load the new page
      await new Promise(res => setTimeout(res, 1000));
      const a = await fetch("/api/about", { cache: "no-store" }).then(x => x.ok ? x.json() : null).catch(() => null);
      if (a && a.commit !== before) { location.reload(); return; }
    }
    toast("The app didn't come back. Start it again on the computer.");
  } catch (e) { toast(e.message); btn.disabled = false; btn.textContent = "Update to latest"; }
}

// ---------- phone: pull down to get the latest, swipe for the menu and Ask AI ----------
// Keep the tap shortcut and the explicit button in sync. Links and reactions handle their own taps.
function messageActions(msg, open) {
  msg.classList.toggle("tapped", open);
  $(".msg-more", msg).setAttribute("aria-expanded", String(open));
  if (open) $(".actions", msg).scrollIntoView({ block: "nearest" });
}
document.addEventListener("click", e => {
  if (!phoneWidth() && !coarse.matches) return;
  const msg = e.target.closest(".msg");
  for (const other of document.querySelectorAll(".msg.tapped")) {
    if (other !== msg && !e.target.closest(".emoji-pop")) messageActions(other, false);
  }
  if (!msg || e.target.closest("a, button:not(.msg-more), input, textarea, .actions")) return;
  messageActions(msg, !msg.classList.contains("tapped"));
});
document.addEventListener("keydown", e => {
  if (e.key !== "Escape") return;
  const msg = e.target.closest(".msg");
  if (msg && $(".msg-more", msg).offsetWidth) {
    messageActions(msg, false);
    $(".msg-more", msg).focus();
  }
});

function phoneGestures() {
  // In the website demo the same gestures also work with a mouse drag (so they can be tried on a computer), and
  // pull-to-refresh is left out there (nothing to refresh). Touch behaviour in the live app is unchanged.
  const phone = () => matchMedia("(max-width: 760px)").matches && (coarse.matches || DEMO_AI);
  const ptr = h("div", { class: "ptr", "aria-hidden": "true" }, h("span", { class: "ptr-dot" }), h("span", { class: "ptr-txt" }, "Pull to get the latest"));
  document.body.append(ptr);
  let x0 = 0, y0 = 0, t0 = 0, mode = "", pull = 0, scroller = null;
  const noSwipe = el => el.closest("dialog, input, textarea, select, iframe, pre, table, .fmt, .ed-toolbar, .tabs, .chips, .timeline, .ai-box, [contenteditable]");
  const begin = (x, y, target, ts) => {
    x0 = x; y0 = y; pull = 0; t0 = ts;
    scroller = target.closest("#main .scroll");
    mode = noSwipe(target) ? "" : "?";
  };
  const moved = (x, y) => {
    if (!mode) return;
    const dx = x - x0, dy = y - y0;
    if (mode === "?") {
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return;
      mode = Math.abs(dx) > Math.abs(dy) * 1.5 ? "x"
        : dy > 0 && !DEMO_AI && scroller && scroller.scrollTop <= 0 && !document.body.classList.contains("nav-open") && !document.body.classList.contains("ai-open") ? "pull" : "";
    }
    if (mode === "x") {
      const open = document.body.classList.contains("ai-open"), w = window.innerWidth;
      const can = open ? dx > 0 : dx < 0 && !document.body.classList.contains("nav-open") && aiOn() && !atHome() && !document.body.classList.contains("board-full");
      const ai = can ? (open || $("#ai") ? aiPanel() : (drawAI(), aiPanel())) : null;
      if (ai) {
        ai.classList.add("dragging");
        ai.style.transform = `translate3d(${open ? Math.max(0, dx) : Math.max(0, w + dx)}px,0,0)`;
      }
    }
    if (mode === "pull") {
      ptr.classList.add("on");
      pull = Math.min(110, Math.max(0, dy * 0.5));
      ptr.style.transform = `translate(-50%, ${pull - 48}px)`;
      ptr.classList.toggle("ready", pull >= 64);
      ptr.querySelector(".ptr-txt").textContent = pull >= 64 ? "Let go to get the latest" : "Pull to get the latest";
    }
  };
  const clearPull = () => { ptr.classList.remove("ready", "busy", "on"); ptr.style.transform = ""; };
  const cancelled = () => { clearPull(); const p = $("#ai"); if (p) { p.classList.remove("dragging"); p.style.transform = ""; } mode = ""; };
  const ended = async (x, y, ts) => {
    const dx = x - x0, dy = y - y0;
    const panel = $("#ai"), dragged = panel?.classList.contains("dragging");
    if (dragged) {   // let go: finish the slide from where the finger left it
      const open = document.body.classList.contains("ai-open"), fast = Math.abs(dx) / Math.max(1, ts - t0) > 0.5;
      const go = Math.abs(dx) > window.innerWidth * 0.3 || fast;
      panel.classList.remove("dragging"); panel.style.transform = "";
      if (open && go) closeAI(); else if (!open && go) openAI("");
    } else if (mode === "x" && Math.abs(dx) > 70 && Math.abs(dy) < 60) {
      const nav = document.body.classList.contains("nav-open"), ai = document.body.classList.contains("ai-open");
      if (dx > 0) { if (ai) closeAI(); else if (!nav) setNav(true); }            // finger moves right: menu from the left
      else { if (nav) setNav(false); else if (!ai && aiOn()) openAI(""); }       // finger moves left: Ask AI from the right
    }
    if (mode === "pull") {
      if (pull >= 64) {
        ptr.classList.add("busy"); ptr.querySelector(".ptr-txt").textContent = "Getting the latest…";
        ptr.style.transform = "translate(-50%, 16px)";
        try { await syncNow(); }
        finally { clearPull(); }
      } else clearPull();
    }
    mode = "";
  };
  document.addEventListener("touchstart", e => {
    if (!phone() || e.touches.length !== 1) { mode = ""; return; }
    const t = e.touches[0];
    begin(t.clientX, t.clientY, e.target, e.timeStamp);
    follow(e.target);
  }, { passive: true });
  const onMove = e => { if (mode) moved(e.touches[0].clientX, e.touches[0].clientY); };
  const onEnd = e => { const t = e.changedTouches[0]; return ended(t.clientX, t.clientY, e.timeStamp); };
  document.addEventListener("touchmove", onMove, { passive: true });
  document.addEventListener("touchcancel", cancelled);
  document.addEventListener("touchend", onEnd);
  // A refresh can redraw the page while a finger is down. The touch keeps going to the element it started on, which is
  // then outside the page, so its events no longer reach the document: listen on that element until the finger lifts.
  let unfollow = () => {};
  function follow(el) {
    unfollow();
    const stop = new AbortController(), opt = { passive: true, signal: stop.signal };
    const gone = fn => e => { if (!el.isConnected) fn(e); };
    unfollow = () => stop.abort();
    el.addEventListener("touchmove", gone(onMove), opt);
    el.addEventListener("touchcancel", gone(cancelled), opt);
    el.addEventListener("touchend", gone(onEnd), opt);
  }
  if (DEMO_AI) {   // the same gestures with a mouse (a touch screen keeps using the touch events above)
    let down = false, dragged = false;
    document.addEventListener("pointerdown", e => {
      if (e.pointerType !== "mouse" || e.button !== 0 || !phone()) { down = false; return; }
      down = true; dragged = false;
      begin(e.clientX, e.clientY, e.target, e.timeStamp);
    });
    document.addEventListener("pointermove", e => {
      if (!down || e.pointerType !== "mouse") return;
      if (Math.abs(e.clientX - x0) > 12 || Math.abs(e.clientY - y0) > 12) dragged = true;
      moved(e.clientX, e.clientY);
    });
    const up = e => { if (!down || e.pointerType !== "mouse") return; down = false; ended(e.clientX, e.clientY, e.timeStamp); };
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", () => { if (down) { down = false; cancelled(); } });
    document.addEventListener("dragstart", e => { if (down) e.preventDefault(); });   // a link or picture is not dragged away
    document.addEventListener("selectstart", e => { if (down && dragged) e.preventDefault(); });   // dragging is not selecting
    document.addEventListener("click", e => { if (dragged) { dragged = false; e.preventDefault(); e.stopPropagation(); } }, true);   // a drag that ends on a link is not a click
  }
}
