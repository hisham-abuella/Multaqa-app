'use strict';
// Local whiteboard client. Model: els (id -> element) and order (back to front).
// Every change is sent to the server as ops; the server tells everyone else (SSE) and they reload.

const CID = Math.random().toString(36).slice(2, 10);
const BOARD = new URLSearchParams(location.search).get('b') || '';   // which board this page shows
const BQ = BOARD ? '?b=' + encodeURIComponent(BOARD) : '';
const PAL = { // name: [fill, line]
  ink: ['#ffffff', '#1e1e1e'], yellow: ['#fff3a3', '#b08800'], orange: ['#ffd8a8', '#e8590c'],
  pink: ['#ffc9de', '#d6336c'], green: ['#c3f0c8', '#2f9e44'], blue: ['#c5e3ff', '#1971c2'],
  purple: ['#e0d4ff', '#7048e8'], gray: ['#e9ecef', '#868e96'],
};
const DEFCOLOR = { sticky: 'yellow', rect: 'ink', ellipse: 'ink', diamond: 'ink', text: 'ink', arrow: 'ink', pen: 'ink', frame: 'none' };
const DEFSIZE = { sticky: [180, 180], rect: [200, 100], ellipse: [180, 110], diamond: [180, 120], text: [300, 40], frame: [640, 440] };
const DEFFONT = { sticky: 16, rect: 16, ellipse: 16, diamond: 16, text: 20 };
const BOXY = ['sticky', 'rect', 'ellipse', 'diamond', 'text', 'frame'];

const $ = (s) => document.querySelector(s);
const compact = matchMedia('(max-width: 760px)');
const stage = $('#stage'), world = $('#world'), framesL = $('#frames'), elsL = $('#els');
const svg = $('#lines'), overlay = $('#overlay'), marquee = $('#marquee');

let els = new Map(), order = [], version = 0;
let view = { x: 80, y: 90, z: 1 };
let tool = 'select', sel = new Set(), drag = null, editing = null, pending = false;
let curColor = null, curSize = null, space = false;
let measured = {}, flashIds = new Set(), rendering = false;
const undoStack = [], redoStack = [];

// ---------- helpers ----------
const r1 = (v) => Math.round(v * 10) / 10;
const fill = (c) => c === 'none' ? 'transparent' : PAL[c] ? PAL[c][0] : c;
const line = (c) => PAL[c] ? PAL[c][1] : (c === 'none' ? PAL.ink[1] : c);
const esc = (s) => String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
const rich = (s) => s.length > 20000 ? esc(s) : esc(s).replace(/`([^`\n]+)`/g, '<code>$1</code>')
  .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/\*([^*\n]+)\*/g, '<i>$1</i>');
const newId = () => 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const clone = (o) => JSON.parse(JSON.stringify(o));
function seed(id) { let h = 0; for (const c of id) h = (h * 31 + c.charCodeAt(0)) | 0; return ((h >>> 0) % 1000) / 1000; }

function box(el) {
  if (el.type === 'arrow') {
    const [a, b] = ends(el);
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
  }
  if (el.type === 'pen') {
    const p = el.points || [0, 0]; let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < p.length; i += 2) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); }
    return { x: el.x + x0, y: el.y + y0, w: x1 - x0, h: y1 - y0 };
  }
  const m = measured[el.id];
  return { x: el.x, y: el.y, w: m ? m.w : el.w, h: m ? m.h : el.h };
}
const center = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

function edge(el, c, toward) {
  const b = box(el), dx = toward.x - c.x, dy = toward.y - c.y;
  if (!dx && !dy) return c;
  let t;
  if (el.type === 'ellipse') t = 1 / Math.sqrt((dx * dx) / ((b.w / 2) ** 2) + (dy * dy) / ((b.h / 2) ** 2));
  else if (el.type === 'diamond') t = 1 / (Math.abs(dx) / (b.w / 2) + Math.abs(dy) / (b.h / 2));
  else t = Math.min(dx ? (b.w / 2) / Math.abs(dx) : Infinity, dy ? (b.h / 2) / Math.abs(dy) : Infinity);
  t += 8 / Math.hypot(dx, dy);
  return { x: c.x + dx * t, y: c.y + dy * t };
}

function ends(el) {
  let fe = el.from && els.get(el.from), te = el.to && els.get(el.to);
  if (fe && fe.type === 'arrow') fe = null; // arrows join shapes, never other arrows
  if (te && te.type === 'arrow') te = null;
  const a = fe ? center(box(fe)) : { x: el.x || 0, y: el.y || 0 };
  const b = te ? center(box(te)) : { x: el.x2 || 0, y: el.y2 || 0 };
  return [fe ? edge(fe, a, b) : a, te ? edge(te, b, a) : b];
}

function contained(frame) {
  const f = box(frame), out = [];
  for (const id of order) {
    const el = els.get(id);
    if (!el || id === frame.id || (el.type === 'arrow' && (el.from || el.to))) continue;
    const c = center(box(el));
    if (c.x >= f.x && c.x <= f.x + f.w && c.y >= f.y && c.y <= f.y + f.h) out.push(id);
  }
  return out;
}

// ---------- rendering ----------
function keyboardItem(node, el) {
  node.tabIndex = 0;
  node.setAttribute('role', 'group');
  node.setAttribute('aria-label', [el.type, el.text || el.label].filter(Boolean).join(' '));
}
stage.addEventListener('focusin', e => {
  const id = e.target.dataset.id, el = els.get(id);
  if (!el || rendering || editing || $('#conflict')) return;
  sel = new Set([id]);
  for (const line of svg.children) line.classList.toggle('sel', line.dataset.id === id);
  const r = e.target.getBoundingClientRect();
  if (r.right < 0 || r.left > innerWidth || r.bottom < 64 || r.top > innerHeight - 64) {
    const c = center(box(el));
    view.x = innerWidth / 2 - c.x * view.z; view.y = innerHeight / 2 - c.y * view.z;
    applyView(); saveView();
  }
  renderOverlay(); updateToolbar();
});

function makeDiv(el) {
  const d = document.createElement('div');
  d.className = 'el t-' + el.type + (el.dash ? ' dash' : '') + (flashIds.has(el.id) ? ' flash' : '');
  d.dataset.id = el.id; keyboardItem(d, el);
  d.style.left = el.x + 'px'; d.style.top = el.y + 'px'; d.style.width = el.w + 'px';
  const c = el.color || DEFCOLOR[el.type];
  if (['ellipse', 'diamond', 'frame'].includes(el.type)) d.style.height = el.h + 'px';
  else if (el.type !== 'text') d.style.minHeight = el.h + 'px';
  if (el.type === 'sticky') { d.style.background = fill(c); d.style.setProperty('--rot', ((seed(el.id) - 0.5) * 2.4).toFixed(2) + 'deg'); }
  if (el.type === 'rect' || el.type === 'ellipse') d.style.background = fill(c);
  if (el.type === 'diamond') {
    d.innerHTML = `<svg viewBox="0 0 100 100" preserveAspectRatio="none"><polygon points="50,1 99,50 50,99 1,50" fill="${esc(fill(c))}" stroke="#1e1e1e" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" ${el.dash ? 'stroke-dasharray="8 6"' : ''}/></svg>`;
  }
  if (el.type === 'frame') {
    if (c !== 'none') d.style.background = fill(c) + '66';
    const t = document.createElement('div'); t.className = 'ftitle'; t.dir = 'auto'; t.textContent = el.text || '';
    d.appendChild(t);
  } else {
    if (el.type === 'text') d.style.color = line(c);
    const t = document.createElement('div'); t.className = 'txt'; t.dir = 'auto';
    t.style.fontSize = (el.fontSize || DEFFONT[el.type]) + 'px';
    t.style.textAlign = el.align || (el.type === 'text' ? 'start' : 'center');
    t.innerHTML = rich(el.text || '');
    d.appendChild(t);
  }
  if (el.by === 'claude') { const b = document.createElement('span'); b.className = 'by'; b.textContent = 'Claude'; d.appendChild(b); }
  return d;
}

function render() {
  const focused = document.activeElement.dataset?.id;
  rendering = true;
  framesL.textContent = ''; elsL.textContent = '';
  const ff = document.createDocumentFragment(), ef = document.createDocumentFragment();
  for (const id of order) {
    const el = els.get(id);
    if (!el || el.type === 'arrow' || el.type === 'pen') continue;
    (el.type === 'frame' ? ff : ef).appendChild(makeDiv(el));
  }
  framesL.appendChild(ff); elsL.appendChild(ef);
  measured = {};
  for (const d of [...framesL.children, ...elsL.children]) measured[d.dataset.id] = { w: d.offsetWidth, h: d.offsetHeight };
  renderLines(); renderOverlay(); updateToolbar();
  if (editing) { // a re-render dropped the editor; put it back
    const ed = editing; editing = null; ed.counter.remove(); ed.sheet?.remove(); startEdit(ed.id, ed);
  }
  if (focused && !editing) world.querySelector(`[data-id="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  rendering = false;
}

function penD(el) {
  const p = el.points || [], X = (i) => r1(el.x + p[i]), Y = (i) => r1(el.y + p[i + 1]);
  if (p.length < 2) return '';
  let d = `M${X(0)} ${Y(0)}`;
  if (p.length === 2) return d + 'l0.1 0';
  for (let i = 2; i < p.length - 2; i += 2) d += `Q${X(i)} ${Y(i)} ${r1((X(i) + X(i + 2)) / 2)} ${r1((Y(i) + Y(i + 2)) / 2)}`;
  return d + `L${X(p.length - 2)} ${Y(p.length - 2)}`;
}

function arrowSvg(el, extraClass = '') {
  const [a, b] = ends(el), col = esc(line(el.color || 'ink'));
  const ang = Math.atan2(b.y - a.y, b.x - a.x), L = 14, sp = 0.45;
  const h1 = [r1(b.x - L * Math.cos(ang - sp)), r1(b.y - L * Math.sin(ang - sp))];
  const h2 = [r1(b.x - L * Math.cos(ang + sp)), r1(b.y - L * Math.sin(ang + sp))];
  const ax = r1(a.x), ay = r1(a.y), bx = r1(b.x), by = r1(b.y);
  let s = `<g class="ln ${extraClass}" data-id="${esc(el.id)}"><path class="hit" d="M${ax} ${ay}L${bx} ${by}"/>` +
    `<path class="vis" stroke="${col}" ${el.dash ? 'stroke-dasharray="8 8"' : ''} d="M${ax} ${ay}L${bx} ${by}"/>` +
    `<path class="vis" stroke="${col}" d="M${h1[0]} ${h1[1]}L${bx} ${by}L${h2[0]} ${h2[1]}"/>`;
  if (el.label && !(editing && editing.id === el.id)) s += `<text x="${r1((ax + bx) / 2)}" y="${r1((ay + by) / 2)}">${esc(el.label)}</text>`;
  return s + '</g>';
}

function renderLines() {
  let s = '';
  for (const id of order) {
    const el = els.get(id);
    if (!el) continue;
    const cls = (sel.has(id) ? 'sel ' : '') + (flashIds.has(id) ? 'claude' : '');
    if (el.type === 'arrow') s += arrowSvg(el, cls);
    else if (el.type === 'pen') {
      const d = penD(el);
      s += `<g class="ln ${cls}" data-id="${esc(id)}"><path class="hit" d="${d}"/><path class="vis" stroke="${esc(line(el.color || 'ink'))}" stroke-width="${el.w || 2.5}" d="${d}"/></g>`;
    }
  }
  if (drag && drag.preview) s += drag.preview;
  svg.innerHTML = s;
  for (const node of svg.children) {
    const el = els.get(node.dataset.id);
    if (el) keyboardItem(node, el);
  }
}

function renderOverlay() {
  let s = '';
  const pad = 5 / view.z;
  for (const id of sel) {
    const el = els.get(id);
    if (!el || el.type === 'arrow') continue;
    const b = box(el);
    s += `<div class="selbox" style="left:${b.x - pad}px;top:${b.y - pad}px;width:${b.w + 2 * pad}px;height:${b.h + 2 * pad}px;border-width:${1.5 / view.z}px"></div>`;
  }
  if (sel.size === 1) {
    const el = els.get([...sel][0]);
    if (el && BOXY.includes(el.type)) {
      const b = box(el), hs = (matchMedia('(any-pointer: coarse)').matches ? 44 : 10) / view.z;
      s += `<div class="handle" data-handle="1" style="left:${b.x + b.w + pad - hs / 2}px;top:${b.y + b.h + pad - hs / 2}px;width:${hs}px;height:${hs}px;border-width:${1.5 / view.z}px"></div>`;
    }
  }
  overlay.innerHTML = s;
  placeDel();
}

// A Delete button above the selection's top-right corner (screen coordinates), for touch screens.
const delBtn = $('#selbar'), editBtn = $('#seledit');   // floats above the selection
function placeDel() {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const id of sel) {
    const el = els.get(id); if (!el) continue;
    const b = box(el);
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  if (x0 === Infinity || editing || (drag && drag.kind !== 'marquee')) { delBtn.hidden = true; return; }
  delBtn.hidden = false;
  const one = sel.size === 1 ? els.get([...sel][0]) : null;
  editBtn.hidden = !one || one.type === 'pen';   // text can be edited on one item at a time
  const w = delBtn.offsetWidth, h = delBtn.offsetHeight, top = $('#toolbar').getBoundingClientRect().bottom + 4;
  const bottom = compact.matches ? $('#styles').getBoundingClientRect().top - 4 : innerHeight - 60;
  let left = view.x + x1 * view.z - w, y = view.y + y0 * view.z - h - 10;
  if (y < top) y = view.y + y1 * view.z + 10;   // no room above: below it
  left = Math.max(6, Math.min(innerWidth - w - 6, left));
  y = Math.max(top, Math.min(y, bottom - h));
  delBtn.style.left = left + 'px'; delBtn.style.top = y + 'px';
}

function applyView() {
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.z})`;
  const step = 22 * view.z;
  const spacing = Math.min(32, step * Math.ceil(18 / step));
  stage.style.backgroundSize = `${spacing}px ${spacing}px`;
  stage.style.backgroundPosition = `${view.x}px ${view.y}px`;
  $('#zlabel').textContent = Math.round(view.z * 100) + '%';
  if (sel.size) placeDel();
}
let viewTimer, viewKey;
function storeView() {
  if (viewTimer) localStorage.setItem(viewKey, JSON.stringify(view));
  viewTimer = null;
}
function saveView() {
  clearTimeout(viewTimer);
  if (viewKey) viewTimer = setTimeout(storeView, 300);
}
window.addEventListener('pagehide', storeView);
function restoreView(name) {
  clearTimeout(viewTimer); viewTimer = null;
  viewKey = 'wb-view:' + encodeURIComponent(name);
  try {
    const v = JSON.parse(localStorage.getItem(viewKey));
    if (v && [v.x, v.y, v.z].every(Number.isFinite) && v.z > 0 && v.z <= 4) {
      view = v; applyView(); return;
    }
  } catch (_) {}
  if (!compact.matches || !order.length) return fit();
  // Start at a real object, even if the leftmost and topmost objects are far apart.
  const boxes = order.map(id => els.get(id)).filter(el => BOXY.includes(el.type));
  const first = boxes.filter(el => el.text).sort((a, b) => a.y - b.y || a.x - b.x)[0] || boxes[0] || els.get(order[0]);
  const b = box(first), z = Math.max(.85, Math.min(1, (innerWidth - 32) / (b.w || 1)));
  view = { z, x: 16 - b.x * z, y: $('#toolbar').getBoundingClientRect().bottom + 16 - (b.y - (first.type === 'frame' ? 34 : 0)) * z };
  applyView();
  $('#gesture-hint').hidden = !!localStorage.getItem('wb-gestures');
}

function divOf(id) { return world.querySelector(`.el[data-id="${CSS.escape(id)}"]`); }

// ---------- model changes ----------
function applyOps(ops) {
  for (const op of ops) {
    if (op.op === 'add') { const el = clone(op.element); els.set(el.id, el); if (!order.includes(el.id)) order.push(el.id); }
    else if (op.op === 'update') {
      const el = els.get(op.id); if (!el) continue;
      for (const [k, v] of Object.entries(op.set)) { if (v === null) delete el[k]; else el[k] = v; }
    } else if (op.op === 'delete') {
      const gone = new Set([op.id]);
      for (const [k, e] of els) if (e.type === 'arrow' && (e.from === op.id || e.to === op.id)) gone.add(k);
      for (const g of gone) { els.delete(g); sel.delete(g); }
      order = order.filter((o) => !gone.has(o));
    } else if (op.op === 'front' || op.op === 'back') {
      order = order.filter((o) => o !== op.id);
      if (op.op === 'front') order.push(op.id); else order.unshift(op.id);
    }
  }
}

// Writes go out one at a time. While any is in flight, no board snapshot is applied (it could lack
// our optimistic edits); a reload asked for meanwhile runs once they have all settled.
// Failed batches stay atomic on retry. History changes only after the server accepts a batch.
let sendChain = Promise.resolve(), inflight = 0, writeGen = 0, unsaved = [];
let lastStatus = ['connecting…', false];

// Each open tab owns its copy. Only offer recovery after the server has allowed this board.
// Never replay an old tab's work silently: a lost response may already have reached the board.
const sending = new Set(), refused = [], recovered = [];
let storageKey = '', storageFailed = false;
const batchText = ops => ops.flatMap(o => [o.set?.text, o.set?.label, o.element?.text, o.element?.label]).filter(Boolean).join('\n');
const draftText = () => editing && editing.value !== editing.before ? editing.value : undefined;
function remember() {
  if (!storageKey) return;
  const batches = [...unsaved, ...sending].map(b => b.ops);
  const texts = [...refused.map(b => batchText(b.ops)), draftText()].filter(Boolean);
  try {
    if (batches.length || texts.length) localStorage.setItem(storageKey, JSON.stringify({ batches, texts }));
    else localStorage.removeItem(storageKey);
    storageFailed = false;
  } catch { storageFailed = true; paintStatus(); }
}
function recoverBoard(name) {
  if (storageKey) return;
  const prefix = 'wb-pending:' + encodeURIComponent(name) + ':';
  storageKey = prefix + CID;
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith(prefix) || key === storageKey) continue;
    try {
      const raw = localStorage.getItem(key), { batches, texts } = JSON.parse(raw);
      if (Array.isArray(batches) && batches.every(b => Array.isArray(b) && b.length) && Array.isArray(texts))
        recovered.push({ key, raw, batches, texts });
    } catch { /* leave unreadable copies alone */ }
  }
  reviewChanges();
}
function reviewChanges() {
  if ($('#conflict')) return;
  const saved = recovered[0];
  if (saved) {
    const { key, raw, batches, texts } = saved;
    const finish = retry => {
      recovered.shift();
      if (localStorage.getItem(key) === raw) {
        if (retry) for (const ops of batches) send(ops);
        if (retry && texts.length) {
          saved.batches = [];
          saved.raw = JSON.stringify({ batches: [], texts });
          localStorage.setItem(key, saved.raw); recovered.unshift(saved);
        } else if (!retry || !storageFailed) localStorage.removeItem(key);
      } else toast('Another tab changed this copy.');
      reviewChanges();
    };
    const text = [...batches.map(batchText), ...texts].filter(Boolean).join('\n');
    showBatchConflict('Unsaved changes on this device.', batches.length ? 'Check the board before retrying.' : '',
      text, () => finish(false), batches.length ? () => finish(true) : null);
    return;
  }
  if (!refused.length) return;
  const { ops, action, error, conflict, element } = refused[0];
  const done = () => { refused.shift(); remember(); reviewChanges(); };
  const op = ops[0], fields = Object.keys(op.set || {});
  if (conflict && !action && ops.length === 1 && fields.length === 1 && ['text', 'label'].includes(fields[0]))
    showConflict(op, element, done);
  else showBatchConflict((action || 'Edit') + ' failed. Nothing in this change was saved.', error, batchText(ops), done);
}
window.addEventListener('beforeunload', e => {
  if (inflight || unsaved.length || refused.length || recovered.length || draftText() !== undefined) {
    e.preventDefault(); e.returnValue = '';
  }
});

// Combine overlapping offline edits before sending, even if the first failure arrived after the
// second edit was queued. Keep the first expectation for each field and the last intended value.
function combineUpdates(ops) {
  if (!ops.every(o => o.op === 'update')) return ops;
  const merged = new Map();
  function merge(o) {
    const prev = merged.get(o.id);
    merged.set(o.id, prev ? { ...o, set: { ...prev.set, ...o.set }, expect: { ...o.expect, ...prev.expect } } : o);
  }
  unsaved = unsaved.filter(batch => {
    if (!batch.ops.every(o => o.op === 'update')) return true;
    if (!batch.ops.some(o => ops.some(n => n.id === o.id && Object.keys(n.set).some(k => k in o.set)))) return true;
    batch.ops.forEach(merge);
    return false;
  });
  ops.forEach(merge);
  return [...merged.values()];
}

function paintStatus() {
  const s = $('#status'); if (!s) return;
  s.disabled = !unsaved.length;
  if (storageFailed) { s.textContent = 'Local backup failed · keep open'; s.className = 'bad'; return; }
  if (refused.length || recovered.length) { s.textContent = 'Not saved · review'; s.className = 'bad'; return; }
  if (unsaved.length) { s.textContent = 'Not saved · Retry'; s.className = 'bad'; return; }
  s.textContent = lastStatus[0]; s.className = lastStatus[1] ? 'bad' : (lastStatus[0] === 'live' ? 'live' : '');
}
function send(ops, history = null) {
  const batch = { ops };
  if (!history) { sending.add(batch); remember(); }
  inflight++;
  sendChain = sendChain.then(async () => {
    if (!history) { batch.ops = ops = combineUpdates(ops); remember(); }
    try {
      const body = JSON.stringify({ ops });
      const r = await fetch('/api/batch' + BQ, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Client': CID, 'X-By': 'person' },
        body, keepalive: body.length < 60000,
      });
      const j = await r.json().catch(() => ({}));
      if (r.status >= 500) throw new Error(j.error || r.status);
      if (!r.ok) {
        pending = true;
        if (!j.conflict) toast("Couldn't save: " + (j.error || r.status));
        refused.push({ ops, action: history?.action, error: j.error || String(r.status), conflict: j.conflict, element: j.element });
        reviewChanges();
        return;
      }
      if (j.version !== version + 1) pending = true;
      version = Math.max(version, j.version);
      if (history) {
        history.to.push(history.from.pop());
        if (editing || drag || inflight > 1) pending = true;
        else { applyOps(ops); render(); }
      } else if (ops[0].op === 'update' || ops[0].op === 'add' || ops[0].op === 'delete') {
        undoStack.push({ ops, inverse: inverseOps(ops) });
        if (undoStack.length > 200) undoStack.shift();
        redoStack.length = 0;
      }
    } catch (err) {
      if (history) {
        pending = true;
        toast(history.action + ' failed. Try again when connected.');
        return;
      }
      unsaved.push({ ops });
      toast('Not saved: ' + err.message + ' (tap to retry)', true);
    } finally {
      sending.delete(batch); remember();
      inflight--; writeGen++;
      paintStatus();
      if (!inflight && pending) reload();
    }
  });
}

function retryUnsaved() {
  if (inflight) { settled().then(retryUnsaved); return; }
  const list = unsaved; unsaved = [];
  for (const batch of list) send(batch.ops);
}
$('#toast').addEventListener('click', () => { if (unsaved.length) retryUnsaved(); });
$('#status').addEventListener('click', () => { if (unsaved.length) retryUnsaved(); });

function inverseOps(ops) {
  if (ops[0].op === 'update') return ops.map(o => ({ op: 'update', id: o.id, set: o.expect, expect: o.set }));
  if (ops[0].op === 'add') return deletions(ops.map(o => o.element));
  return ops.map(o => ({ op: 'add', element: o.expect, expect: null })).reverse();
}

function commit(ops) {
  if (!ops.length) return;
  applyOps(ops);
  render();
  send(ops);
}

async function replay(from, to, action) {
  if (inflight) await settled();
  if (unsaved.length) { toast('Retry unsaved changes first.'); return; }
  if ($('#conflict') || inflight || !from.length) return;
  const entry = from[from.length - 1], ops = action === 'Undo' ? entry.inverse : entry.ops;
  send(ops, { from, to, action });
}
function undo() { return replay(undoStack, redoStack, 'Undo'); }
function redo() { return replay(redoStack, undoStack, 'Redo'); }

function updateFields(changes, expect) {
  const ops = [];
  for (const [id, set] of changes) {
    const el = els.get(id); if (!el) continue;
    const before = {};
    for (const k of Object.keys(set)) before[k] = el[k] ?? null;
    ops.push({ op: 'update', id, set, expect: expect || before });
  }
  commit(ops);
}

function showBatchConflict(message, reason, text, done, retry) {
  $('#conflict')?.remove();
  const box = document.createElement('div'), ok = document.createElement('button');
  box.id = 'conflict'; box.setAttribute('role', 'alertdialog');
  box.textContent = message + ' ' + reason;
  if (text) {
    const copy = document.createElement('textarea');
    copy.dir = 'auto'; copy.readOnly = true; copy.value = text;
    copy.setAttribute('aria-label', 'Unsaved text');
    box.append('Copy any text you want to keep before discarding.', copy);
  }
  if (retry) {
    const button = document.createElement('button');
    button.textContent = 'Retry'; button.className = 'done';
    button.onclick = () => { box.remove(); retry(); reload(); };
    box.append(button);
  }
  ok.textContent = text || retry ? 'Discard' : 'Show latest'; ok.className = 'cancel';
  ok.onclick = () => { box.remove(); done(); reload(); };
  box.append(ok); document.body.append(box); ok.focus();
}

// Someone else changed (or deleted) the text while it was being edited here: show both, let the person choose.
function showConflict(op, theirs, done) {
  const field = Object.keys(op.set)[0], mine = op.set[field] || '';
  document.querySelector('#conflict')?.remove();
  const box = document.createElement('div'); box.id = 'conflict'; box.setAttribute('role', 'alertdialog'); box.setAttribute('aria-label', 'Edited by someone else');
  const p = (cls, text) => { const d = document.createElement('div'); d.className = cls; d.dir = 'auto'; d.textContent = text; return d; };
  const b = (label, cls, fn, close = true) => {
    const x = document.createElement('button'); x.type = 'button'; x.className = cls; x.textContent = label;
    x.addEventListener('click', () => { if (close) { box.remove(); done(); } fn(); });
    return x;
  };
  const row = document.createElement('div'); row.className = 'row';
  box.append(p('h', theirs ? 'Someone changed this while you were editing' : 'Someone deleted this while you were editing'));
  if (theirs) box.append(p('lbl', 'Their version'), p('txt', theirs[field] || '(empty)'));
  box.append(p('lbl', 'Yours'), p('txt mine', mine || '(empty)'));
  if (theirs) row.append(b('Use theirs', 'cancel', () => reload()), b('Keep mine', 'done', () => { reload().then(() => updateFields([[op.id, { [field]: mine || null }]], { [field]: theirs[field] ?? null })); }));   // expect = the version shown as theirs: a further change raises a new conflict
  else row.append(b('Discard', 'cancel', () => reload()), b('Copy mine', 'cancel', async () => {
    try { await navigator.clipboard.writeText(mine); toast('Copied'); }
    catch { toast('Could not copy. Select your text above.'); }
  }, false),
    b('Add it as a new note', 'done', () => { const el = { type: 'sticky', x: (innerWidth / 2 - view.x) / view.z, y: (innerHeight / 2 - view.y) / view.z, w: 200, h: 140, text: mine, id: newId() }; addEls([el]); }));
  box.append(row);
  document.body.appendChild(box);
  box.querySelector('.done').focus();
}

function addEls(list) {
  commit(list.map(element => ({ op: 'add', element, expect: null })));
}

// Delete arrows first, so undo can restore their endpoints before restoring the arrows.
function deletions(list) {
  return list.slice().sort((a, b) => (b.type === 'arrow') - (a.type === 'arrow'))
    .map(el => ({ op: 'delete', id: el.id, expect: el }));
}

function deleteIds(ids) {
  const gone = new Set(ids);
  for (const [k, e] of els) if (e.type === 'arrow' && (gone.has(e.from) || gone.has(e.to))) gone.add(k);
  const list = order.filter((id) => gone.has(id)).map((id) => clone(els.get(id)));
  commit(deletions(list));
}

function mk(type, x, y, w, h) {
  const el = { id: newId(), type, x: r1(x), y: r1(y) };
  if (w !== undefined) { el.w = r1(w); el.h = r1(h); }
  if (curColor) el.color = curColor;
  if (curSize && type !== 'frame' && type !== 'arrow' && type !== 'pen') el.fontSize = curSize;
  return el;
}

// ---------- server sync ----------
// One reload at a time; never while drawing, editing or writing. A snapshot fetched while one of our
// writes went out, or older than the newest version we have, is dropped and fetched again.
function trimNewlines(text) {
  let end = text.length;
  while (end && text[end - 1] === "\n") end--;
  return text.slice(0, end);
}

let reloading = false, staleTries = 0, readError = "";
const busy = () => !!(drag || editing || inflight);
async function reload() {
  if (busy() || reloading) { pending = true; return; }
  pending = false; reloading = true;
  const gen = writeGen;
  try {
    const r = await fetch('/api/board' + BQ, { cache: 'no-store' });
    const j = await r.json();
    readError = r.ok ? "" : j.error || "";
    if (!r.ok) throw new Error(j.error || r.status);
    if (busy() || gen !== writeGen) { pending = true; return true; }
    // Older than what we already have: drop it once; if it is still older, the server really went
    // back (a Sync loaded the file again) and its state wins.
    if (j.version < version && staleTries < 1) { staleTries++; pending = true; return true; }
    staleTries = 0;
    els = new Map(j.elements.map((e) => [e.id, e]));
    order = j.elements.map((e) => e.id);
    version = j.version;
    for (const batch of unsaved) applyOps(batch.ops);
    for (const id of [...sel]) if (!els.has(id)) sel.delete(id);
    recoverBoard(j.board);
    document.title = j.board + ' · Whiteboard';
    render();
    if (!viewKey) restoreView(j.board);
    paintStatus();
    retryUnsaved();
    return true;
  } catch (err) { status(readError || 'offline', true); return false; }
  finally {
    reloading = false;
    if (pending && !busy()) reload();   // asked again while this one ran
  }
}

function connect() {
  const es = new EventSource('/api/events' + BQ);
  es.onopen = () => status('live');
  es.onerror = () => status(readError || 'offline, retrying…', true);
  es.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.hello) { if (m.version !== version) reload(); return; }
    if (m.client === CID) {   // our own write: its reply sets the version, unless we somehow fell behind
      if (!inflight && m.version > version) reload();
      return;
    }
    if (m.by === 'claude') {
      for (const id of m.ids || []) flashIds.add(id);
      setTimeout(() => { for (const id of m.ids || []) flashIds.delete(id); }, 2700);
      toast('Claude updated the board');
    }
    reload();
  };
}

function status(text, bad) { lastStatus = [text, bad]; paintStatus(); }
let toastTimer;
function toast(text, tappable) {
  const t = $('#toast'); t.textContent = text; t.classList.add('show'); t.classList.toggle('retry', tappable);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), tappable ? 8000 : 2200);
}

// ---------- text editing ----------
function startEdit(id, opts = {}) {
  if (editing && finishEdit() === false) return;
  const el = els.get(id); if (!el || el.type === 'pen') return;
  let node;
  const field = el.type === 'arrow' ? 'label' : 'text';
  if (el.type === 'arrow') {
    const [a, b] = ends(el);
    node = document.createElement('div'); node.className = 'labeledit';
    node.style.left = (a.x + b.x) / 2 + 'px'; node.style.top = (a.y + b.y) / 2 + 'px';
    overlay.appendChild(node);
  } else {
    const d = divOf(id); if (!d) return;
    node = d.querySelector(el.type === 'frame' ? '.ftitle' : '.txt');
  }
  node.textContent = 'value' in opts ? opts.value : (el[field] || '');
  editing = { id, node, field, before: 'before' in opts ? opts.before : (el[field] || ''), isNew: !!opts.isNew };
  node.dir = 'auto';
  const ed = editing;
  ed.value = node.textContent;
  ed.limit = field === 'label' ? 300 : 4000;
  ed.counter = document.createElement('div'); ed.counter.className = 'edit-limit';
  ed.count = value => {
    const n = [...trimNewlines(value)].length;
    ed.counter.textContent = n + '/' + ed.limit + (n > ed.limit ? ' · Shorten this text to save' : ' characters');
    ed.counter.classList.toggle('over', n > ed.limit);
    return n <= ed.limit;
  };
  ed.count(node.textContent);
  if (matchMedia('(pointer: coarse)').matches) return editInSheet(el, node);
  document.body.append(ed.counter);
  node.contentEditable = 'plaintext-only';
  if (node.contentEditable !== 'plaintext-only') node.contentEditable = 'true';
  node.classList.add('editing');
  delBtn.hidden = true;
  node.focus();
  const range = document.createRange(); range.selectNodeContents(node);
  const s = getSelection(); s.removeAllRanges(); s.addRange(range);
  node.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape' || (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey || el.type === 'frame' || el.type === 'arrow'))) { ev.preventDefault(); finishEdit(); }
  });
  node.addEventListener('blur', () => { if (!rendering && editing && editing.node === node) finishEdit(); });
  node.addEventListener('input', () => { if (editing === ed) ed.count(ed.value = node.innerText); remember(); });
}

// Phones: edit in a box at the top of the screen, in readable 17px text. Editing on the canvas made the phone
// zoom in on tiny text and push the page up for the keyboard; a box that is already above the keyboard doesn't.
function editInSheet(el, node) {
  const ed = editing;
  const ta = document.createElement('textarea');
  ta.value = node.textContent; ta.rows = el.type === 'frame' || el.type === 'arrow' ? 1 : 4;
  ta.setAttribute('aria-label', el.type === 'frame' ? 'Frame title' : el.type === 'arrow' ? 'Arrow label' : 'Text');
  ta.dir = 'auto'; ta.enterKeyHint = el.type === 'frame' || el.type === 'arrow' ? 'done' : 'enter';
  const btn = (label, cls, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = cls; b.textContent = label;
    b.addEventListener('pointerdown', (e) => e.preventDefault());   // keep the keyboard up until the tap lands
    b.addEventListener('click', fn); return b; };
  const sheet = document.createElement('div'); sheet.id = 'txtsheet'; sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-label', 'Edit text');
  const row = document.createElement('div'); row.className = 'row';
  row.append(btn('Cancel', 'cancel', () => cancelEdit()), btn('Done', 'done', () => finishEdit()));
  sheet.append(ta, ed.counter, row);
  document.body.appendChild(sheet);
  ed.sheet = sheet; ed.ta = ta;
  node.classList.add('editing');
  delBtn.hidden = true;
  ta.addEventListener('input', () => { ed.value = ta.value; ed.count(ta.value); remember(); if (node.isConnected) node.textContent = ta.value; });   // the canvas shows it as you type
  ta.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape') { ev.preventDefault(); cancelEdit(); }
    else if (ev.key === 'Enter' && (el.type === 'frame' || el.type === 'arrow')) { ev.preventDefault(); finishEdit(); }
  });
  ta.focus({ preventScroll: true });
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

// Cancel: put the text back; a note made just now and never saved disappears without a trace (no undo step).
function cancelEdit() {
  const ed = editing; if (!ed) return;
  if (ed.isNew) {
    editing = null; ed.counter.remove(); remember();
    if (ed.sheet) { ed.ta.blur(); ed.sheet.remove(); }
    els.delete(ed.id); order = order.filter((o) => o !== ed.id); sel.delete(ed.id);
    render();
    if (pending) reload();
    return;
  }
  if (ed.ta) ed.ta.value = ed.before; else ed.node.innerText = ed.before;
  finishEdit();
}

function finishEdit() {
  const ed = editing; if (!ed) return;
  const v = trimNewlines(ed.ta ? ed.ta.value : ed.node.innerText);
  if (v !== ed.before && !ed.count(v)) {
    (ed.ta || ed.node).focus();
    return false;
  }
  editing = null; ed.counter.remove(); remember();
  if (ed.sheet) { ed.ta.blur(); ed.sheet.remove(); ed.node.classList.remove('editing'); }
  ed.node.contentEditable = 'false';
  if (ed.node.classList.contains('labeledit')) ed.node.remove();
  const el = els.get(ed.id);
  if (!el) { render(); return; }
  if (ed.isNew) {
    els.delete(ed.id); order = order.filter((o) => o !== ed.id);
    if (el.type === 'text' && !v.trim()) { sel.delete(ed.id); render(); }
    else { el[ed.field] = v; addEls([el]); sel = new Set([el.id]); render(); }
  } else if (v !== ed.before) {
    el[ed.field] = ed.before;
    updateFields([[ed.id, { [ed.field]: v || null }]], { [ed.field]: ed.before || null });
  } else render();
  getSelection().removeAllRanges();
  if (pending) reload();
}

// ---------- pointer input ----------
function toWorld(e) { return { x: (e.clientX - view.x) / view.z, y: (e.clientY - view.y) / view.z }; }
function hitAt(e) { const t = e.target.closest && e.target.closest('[data-id]'); return t ? els.get(t.dataset.id) : null; }

function setTool(t) {
  tool = t;
  stage.className = 't-' + t;
  if (t !== 'select') { sel.clear(); renderLines(); renderOverlay(); }
  updateToolbar();
}

// Touch: one finger draws or moves as usual; two fingers pan and pinch-zoom. These run first (capture).
const touches = new Map();
let pinch = null;
function pinchState() {
  const [a, b] = [...touches.values()];
  return { mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2, d: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
}
stage.addEventListener('pointerdown', (e) => {
  if (e.pointerType !== 'touch') return;
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (touches.size === 2) {
    if (drag) { drag = null; stage.classList.remove('panning'); reload(); }   // drop the half-made one-finger stroke or move
    const s0 = pinchState();
    pinch = { ...s0, vx: view.x, vy: view.y, z: view.z };
    e.stopImmediatePropagation(); e.preventDefault();
  } else if (touches.size > 2) { e.stopImmediatePropagation(); }
}, { capture: true });
stage.addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'touch' || !touches.has(e.pointerId)) return;
  touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (!pinch || touches.size < 2) return;
  e.stopImmediatePropagation(); e.preventDefault();
  const now = pinchState();
  const z = Math.min(4, Math.max(Math.min(0.1, pinch.z), pinch.z * now.d / pinch.d));
  const wx = (pinch.mx - pinch.vx) / pinch.z, wy = (pinch.my - pinch.vy) / pinch.z;   // world point under the start midpoint
  view.z = z; view.x = now.mx - wx * z; view.y = now.my - wy * z;
  applyView(); renderOverlay();
}, { capture: true });
function touchEnd(e) {
  if (e.pointerType !== 'touch') return;
  touches.delete(e.pointerId);
  if (pinch) {
    e.stopImmediatePropagation();
    if (touches.size < 2) { pinch = null; touches.clear(); saveView(); }
  }
}
stage.addEventListener('pointerup', touchEnd, { capture: true });
stage.addEventListener('pointercancel', touchEnd, { capture: true });

stage.addEventListener('pointerdown', (e) => {
  if (editing && e.target.closest('.editing')) return;
  e.preventDefault(); // keeps focus in a text being edited, and no text selection while dragging
  if (editing && finishEdit() === false) return;
  stage.focus({ preventScroll: true });   // canvas shortcuts belong here again after using a toolbar button
  const p = toWorld(e);
  if (e.button === 1 || space || tool === 'hand') {
    drag = { kind: 'pan', sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y };
    stage.setPointerCapture(e.pointerId); stage.classList.add('panning'); return;
  }
  if (e.button !== 0) return;
  stage.setPointerCapture(e.pointerId);
  const hit = hitAt(e);
  if (tool === 'select') {
    if (e.target.dataset && e.target.dataset.handle) {
      const el = els.get([...sel][0]), b = box(el);
      drag = { kind: 'resize', id: el.id, p0: p, w0: b.w, h0: b.h, before: { w: el.w, h: el.h } };
      return;
    }
    if (hit) {
      if (e.shiftKey) { if (sel.has(hit.id)) sel.delete(hit.id); else sel.add(hit.id); }
      else if (!sel.has(hit.id)) sel = new Set([hit.id]);
      const ids = new Set(sel);
      for (const id of sel) { const el = els.get(id); if (el && el.type === 'frame') contained(el).forEach((c) => ids.add(c)); }
      const orig = {};
      for (const id of ids) {
        const el = els.get(id);
        if (!el || (el.type === 'arrow' && (el.from || el.to))) continue;
        orig[id] = { x: el.x, y: el.y, x2: el.x2, y2: el.y2 };
      }
      drag = { kind: 'move', p0: p, orig, moved: false, hitId: hit.id };
    } else {
      if (!e.shiftKey) sel.clear();
      drag = { kind: 'marquee', p0: p, s0: { x: e.clientX, y: e.clientY }, base: new Set(sel) };
    }
    renderLines(); renderOverlay(); updateToolbar();
    return;
  }
  if (tool === 'sticky' || tool === 'text') {
    const [w, h] = DEFSIZE[tool];
    const el = tool === 'sticky' ? mk('sticky', p.x - w / 2, p.y - h / 2, w, h) : mk('text', p.x, p.y - 14, w, h);
    els.set(el.id, el); order.push(el.id); sel = new Set([el.id]);
    setTool('select'); sel = new Set([el.id]);
    render(); startEdit(el.id, { isNew: true });
    try { stage.releasePointerCapture(e.pointerId); } catch (_) {}
    return;
  }
  if (['rect', 'ellipse', 'diamond', 'frame'].includes(tool)) {
    const el = mk(tool, p.x, p.y, 1, 1);
    els.set(el.id, el); order.push(el.id);
    drag = { kind: 'create', id: el.id, p0: p };
    render(); return;
  }
  if (tool === 'arrow') {
    const from = hit && hit.type !== 'arrow' && hit.type !== 'pen' ? hit : null;
    drag = { kind: 'arrow', from: from && from.id, p0: p, p };
    return;
  }
  if (tool === 'pen') {
    const el = mk('pen', p.x, p.y); el.points = [0, 0]; el.w = 2.5;
    els.set(el.id, el); order.push(el.id);
    drag = { kind: 'pen', id: el.id, last: p };
    renderLines();
  }
});

stage.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const p = toWorld(e);
  if (drag.kind === 'pan') {
    view.x = drag.vx + e.clientX - drag.sx; view.y = drag.vy + e.clientY - drag.sy; applyView(); return;
  }
  if (drag.kind === 'move') {
    const dx = p.x - drag.p0.x, dy = p.y - drag.p0.y;
    if (!drag.moved && Math.hypot(dx, dy) * view.z < (e.pointerType === 'touch' ? 10 : 3)) return;   // a finger wobbles
    drag.moved = true;
    for (const [id, o] of Object.entries(drag.orig)) {
      const el = els.get(id); if (!el) continue;
      el.x = r1(o.x + dx); el.y = r1(o.y + dy);
      if (o.x2 !== undefined) { el.x2 = r1(o.x2 + dx); el.y2 = r1(o.y2 + dy); }
      const d = divOf(id); if (d) { d.style.left = el.x + 'px'; d.style.top = el.y + 'px'; }
    }
    renderLines(); renderOverlay(); return;
  }
  if (drag.kind === 'marquee') {
    const x = Math.min(e.clientX, drag.s0.x), y = Math.min(e.clientY, drag.s0.y);
    Object.assign(marquee.style, { display: 'block', left: x + 'px', top: y + 'px', width: Math.abs(e.clientX - drag.s0.x) + 'px', height: Math.abs(e.clientY - drag.s0.y) + 'px' });
    const r = { x: Math.min(p.x, drag.p0.x), y: Math.min(p.y, drag.p0.y), w: Math.abs(p.x - drag.p0.x), h: Math.abs(p.y - drag.p0.y) };
    sel = new Set(drag.base);
    for (const id of order) {
      const el = els.get(id); if (!el) continue;
      const b = box(el);
      if (b.x >= r.x && b.y >= r.y && b.x + b.w <= r.x + r.w && b.y + b.h <= r.y + r.h) sel.add(id);
    }
    renderLines(); renderOverlay(); return;
  }
  if (drag.kind === 'resize') {
    const el = els.get(drag.id); if (!el) return;
    el.w = r1(Math.max(40, drag.w0 + p.x - drag.p0.x));
    if (el.type !== 'text') el.h = r1(Math.max(30, drag.h0 + p.y - drag.p0.y));
    render(); return;
  }
  if (drag.kind === 'create') {
    const el = els.get(drag.id);
    el.x = r1(Math.min(p.x, drag.p0.x)); el.y = r1(Math.min(p.y, drag.p0.y));
    el.w = r1(Math.abs(p.x - drag.p0.x)); el.h = r1(Math.abs(p.y - drag.p0.y));
    render(); return;
  }
  if (drag.kind === 'arrow') {
    drag.p = p;
    const under = document.elementFromPoint(e.clientX, e.clientY);
    const t = under && under.closest('.el[data-id]');
    const te = t && els.get(t.dataset.id);
    drag.to = te && te.id !== drag.from ? te.id : null;
    const tmp = { id: '_tmp', type: 'arrow', color: curColor || 'ink' };
    if (drag.from) tmp.from = drag.from; else { tmp.x = drag.p0.x; tmp.y = drag.p0.y; }
    if (drag.to) tmp.to = drag.to; else { tmp.x2 = p.x; tmp.y2 = p.y; }
    drag.preview = arrowSvg(tmp);
    renderLines(); return;
  }
  if (drag.kind === 'pen') {
    if (Math.hypot(p.x - drag.last.x, p.y - drag.last.y) * view.z < 2) return;
    const el = els.get(drag.id);
    el.points.push(r1(p.x - el.x), r1(p.y - el.y)); drag.last = p;
    renderLines();
  }
});

function endDrag(e) {
  if (!drag) return;
  const d = drag; drag = null;
  stage.classList.remove('panning');
  if (d.kind === 'pan') saveView();
  if (d.kind === 'move' && d.moved) {
    const ops = [];
    for (const [id, o] of Object.entries(d.orig)) {
      const el = els.get(id); if (!el) continue;
      const set = { x: el.x, y: el.y }, before = { x: o.x, y: o.y };
      if (o.x2 !== undefined) { set.x2 = el.x2; set.y2 = el.y2; before.x2 = o.x2; before.y2 = o.y2; }
      ops.push({ op: 'update', id, set, expect: before });
    }
    commit(ops);
  }
  if (d.kind === 'marquee') marquee.style.display = 'none';
  if (d.kind === 'resize') {
    const el = els.get(d.id);
    if (el) {
      const set = { w: el.w };
      if (el.type !== 'text') set.h = el.h;
      Object.assign(el, d.before);
      updateFields([[d.id, set]]);
    }
  }
  if (d.kind === 'create') {
    const el = els.get(d.id);
    els.delete(d.id); order = order.filter((o) => o !== d.id);
    if (el.w < 8 && el.h < 8) { const [w, h] = DEFSIZE[el.type]; el.w = w; el.h = h; el.x = r1(d.p0.x - w / 2); el.y = r1(d.p0.y - h / 2); }
    addEls([el]); setTool('select'); sel = new Set([el.id]); render();
    startEdit(el.id);
  }
  if (d.kind === 'arrow') {
    const el = mk('arrow');
    delete el.x; delete el.y;
    if (d.from) el.from = d.from; else { el.x = r1(d.p0.x); el.y = r1(d.p0.y); }
    if (d.to) el.to = d.to; else { el.x2 = r1(d.p.x); el.y2 = r1(d.p.y); }
    const long = Math.hypot(d.p.x - d.p0.x, d.p.y - d.p0.y) > 12;
    if ((d.to || long) && !(d.from && d.from === d.to)) { addEls([el]); setTool('select'); sel = new Set([el.id]); }
    render();
  }
  if (d.kind === 'pen') {
    const el = els.get(d.id);
    els.delete(d.id); order = order.filter((o) => o !== d.id);
    addEls([el]);
  }
  // Touch screens: two taps on the same item within 350 ms edit its text (like a double-click).
  if (d.kind === 'move' && !d.moved && d.hitId && e && e.type === 'pointerup' && e.pointerType === 'touch') {
    const now = performance.now();
    if (lastTap && lastTap.id === d.hitId && now - lastTap.t < 450) {
      lastTap = null; tapEditAt = now;
      sel = new Set([d.hitId]); render(); startEdit(d.hitId);
    } else lastTap = { id: d.hitId, t: now };
  } else if (d.kind !== 'pan') lastTap = null;
  placeDel();
  if (pending) reload();
}
let lastTap = null, tapEditAt = 0;
stage.addEventListener('pointerup', endDrag);
stage.addEventListener('pointercancel', endDrag);

stage.addEventListener('dblclick', (e) => {
  if (performance.now() - tapEditAt < 600) return;   // a double-tap already opened the editor
  const hit = hitAt(e);
  if (hit) { sel = new Set([hit.id]); render(); startEdit(hit.id); return; }
  if (tool === 'select') {
    const p = toWorld(e), [w, h] = DEFSIZE.text;
    const el = mk('text', p.x, p.y - 14, w, h);
    els.set(el.id, el); order.push(el.id); sel = new Set([el.id]);
    render(); startEdit(el.id, { isNew: true });
  }
});

stage.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.01));
  else { view.x -= e.deltaX; view.y -= e.deltaY; applyView(); saveView(); }
}, { passive: false });

function zoomAt(sx, sy, f) {
  const z = Math.min(4, Math.max(Math.min(0.1, view.z), view.z * f));
  const wx = (sx - view.x) / view.z, wy = (sy - view.y) / view.z;
  view.z = z; view.x = sx - wx * z; view.y = sy - wy * z;
  applyView(); renderOverlay(); saveView();
}

function fit(ids = order) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const id of ids) {
    const el = els.get(id); if (!el) continue;
    const b = box(el); const top = el.type === 'frame' ? 34 : 0;
    x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y - top); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h);
  }
  if (x0 === Infinity) { view = { x: 80, y: 90, z: 1 }; applyView(); return; }
  const phone = compact.matches, W = innerWidth, pad = phone ? 16 : 60;
  const top = phone ? $('#toolbar').getBoundingClientRect().bottom : 60;
  if (sel.size) placeDel();
  const bottom = phone ? $(delBtn.hidden ? '#corner' : '#styles').getBoundingClientRect().top : innerHeight - 10;
  const H = Math.max(2 * pad + 1, bottom - top);
  const z = Math.min(1.5, (W - 2 * pad) / (x1 - x0 || 1), (H - 2 * pad) / (y1 - y0 || 1));
  view = { z, x: (W - (x1 - x0) * z) / 2 - x0 * z, y: top + (H - (y1 - y0) * z) / 2 - y0 * z };
  $('#gesture-hint').hidden = true;
  applyView(); renderOverlay(); saveView();
}

// ---------- keyboard ----------
window.addEventListener('keydown', (e) => {
  if ($('#conflict') || editing || e.target.isContentEditable ||
      e.target.closest?.('button, input, textarea, select, a, [role="button"], [role="dialog"]')) return;
  const k = e.key.toLowerCase(), mod = e.metaKey || e.ctrlKey;
  if (e.key === ' ') { space = true; stage.classList.add('panning'); e.preventDefault(); return; }
  if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
  if (mod && k === 'y') { e.preventDefault(); redo(); return; }
  if (mod && k === 'a') { e.preventDefault(); sel = new Set(order); renderLines(); renderOverlay(); return; }
  if (mod && k === 'd') { e.preventDefault(); duplicate(); return; }
  if (k === 'delete' || k === 'backspace') { if (sel.size) { e.preventDefault(); deleteIds([...sel]); } return; }
  if (k === 'escape') {
    if ($('.tool-group:popover-open')) return;
    const idle = !sel.size && tool === 'select' && $('#help').hidden;
    sel.clear(); setTool('select'); $('#help').hidden = true;
    if (idle && window.parent !== window) window.parent.postMessage({ type: 'multaqa:escape' }, '*');   // nothing left to dismiss: Multaqa closes the board
    return;
  }
  if (k === 'enter' && sel.size === 1) { e.preventDefault(); startEdit([...sel][0]); return; }
  if (mod) return;
  if (k === ']' || k === '[') {
    const ops = [...sel].map((id) => ({ op: k === ']' ? 'front' : 'back', id }));
    if (ops.length) { applyOps(ops); render(); send(ops); }
    return;
  }
  if (k === '1') return fit();
  if (k === '0') { zoomAt(innerWidth / 2, innerHeight / 2, 1 / view.z); return; }
  if (k === '+' || k === '=') return zoomAt(innerWidth / 2, innerHeight / 2, 1.2);
  if (k === '-') return zoomAt(innerWidth / 2, innerHeight / 2, 1 / 1.2);
  const map = { v: 'select', h: 'hand', s: 'sticky', r: 'rect', o: 'ellipse', d: 'diamond', t: 'text', a: 'arrow', p: 'pen', f: 'frame' };
  if (map[k]) setTool(map[k]);
});
window.addEventListener('keyup', (e) => { if (e.key === ' ') { space = false; stage.classList.remove('panning'); } });

function duplicate() {
  const ids = [...sel].filter((id) => { const el = els.get(id); return el && !(el.type === 'arrow' && (el.from || el.to)); });
  const list = ids.map((id) => {
    const el = clone(els.get(id)); el.id = newId(); delete el.by;
    el.x = r1((el.x || 0) + 24); el.y = r1((el.y || 0) + 24);
    if (el.x2 !== undefined) { el.x2 = r1(el.x2 + 24); el.y2 = r1(el.y2 + 24); }
    return el;
  });
  if (list.length) { addEls(list); sel = new Set(list.map((l) => l.id)); render(); }
}

// ---------- toolbar ----------
function compactTools() {
  for (const group of document.querySelectorAll('.tool-group')) group.toggleAttribute('popover', compact.matches);
  for (const btn of [$('#font'), $('#helpbtn')]) {
    if (compact.matches) $('#extras').append(btn);
    else $('#status').before(btn);
  }
  placeDel();
}
compact.addEventListener('change', compactTools);
compactTools();
new ResizeObserver(() => {
  document.documentElement.style.setProperty('--corner-height', $('#corner').offsetHeight + 'px');
  placeDel();
}).observe($('#corner'));
$('#gesture-hint').onclick = () => {
  $('#gesture-hint').hidden = true;
  localStorage.setItem('wb-gestures', '1');
  stage.focus();
};
stage.addEventListener('pointerdown', () => { $('#gesture-hint').hidden = true; });

function updateToolbar() {
  const mark = (b, on) => { b.classList.toggle('on', on); b.setAttribute('aria-pressed', on ? 'true' : 'false'); };
  document.querySelectorAll('#toolbar [data-tool]').forEach((b) => mark(b, b.dataset.tool === tool));
  for (const btn of document.querySelectorAll('#toolbar .compact')) {
    btn.classList.toggle('on', !!btn.popoverTargetElement?.querySelector('[data-tool].on'));
  }
  const one = sel.size ? els.get([...sel][sel.size - 1]) : null;
  const shown = one ? (one.color || DEFCOLOR[one.type]) : curColor;
  document.querySelectorAll('#swatches button').forEach((b) => mark(b, b.dataset.color === shown));
  const size = one ? (one.fontSize || DEFFONT[one.type]) : curSize;
  document.querySelectorAll('#sizes button').forEach((b) => mark(b, +b.dataset.size === size));
}

(function buildSwatches() {
  const box = $('#swatches');
  for (const name of [...Object.keys(PAL), 'none']) {
    const b = document.createElement('button');
    b.dataset.color = name; b.title = name === 'none' ? 'No fill' : name; b.setAttribute('aria-label', b.title);
    const i = document.createElement('i');
    if (name === 'none') i.className = 'none'; else i.style.background = name === 'ink' ? PAL.ink[1] : PAL[name][0];
    b.appendChild(i); box.appendChild(b);
  }
})();

$('#toolbar').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.tool) setTool(b.dataset.tool);
  b.closest('.tool-group[popover]')?.hidePopover();
  if (b.dataset.color) {
    curColor = b.dataset.color;
    if (sel.size) updateFields([...sel].map((id) => [id, { color: curColor }]));
    else updateToolbar();
  }
  if (b.dataset.size) {
    curSize = +b.dataset.size;
    const ids = [...sel].filter((id) => { const el = els.get(id); return el && DEFFONT[el.type]; });
    if (ids.length) updateFields(ids.map((id) => [id, { fontSize: curSize }]));
    else updateToolbar();
  }
});
$('#zin').onclick = () => zoomAt(innerWidth / 2, innerHeight / 2, 1.2);
$('#zout').onclick = () => zoomAt(innerWidth / 2, innerHeight / 2, 1 / 1.2);
$('#zlabel').onclick = () => zoomAt(innerWidth / 2, innerHeight / 2, 1 / view.z);
$('#fit').onclick = () => fit();
$('#seldel').onclick = () => { if (sel.size) deleteIds([...sel]); };
// A real tap on a button: the phone's keyboard opens reliably (a double tap on the board may not on iPhone).
editBtn.onclick = () => { if (sel.size === 1) startEdit([...sel][0]); };
$('#undo').onclick = undo;
$('#redo').onclick = redo;
$('#font').onclick = () => { $('#font').setAttribute('aria-pressed', document.body.classList.toggle('plain')); localStorage.setItem('wb-plain', document.body.classList.contains('plain') ? '1' : ''); render(); };
$('#helpbtn').onclick = () => {
  $('#help').hidden = !$('#help').hidden;
  if (!$('#help').hidden) $('#helpclose').focus({ preventScroll: true });
};
$('#helpclose').onclick = () => {
  $('#help').hidden = true;
  $(compact.matches ? '[popovertarget="extras"]' : '#helpbtn').focus();
};
$('#help').onkeydown = e => { if (e.key === 'Escape') $('#helpclose').click(); };

// ---------- start ----------
stage.tabIndex = -1;
if (localStorage.getItem('wb-plain')) document.body.classList.add('plain');
$('#font').setAttribute('aria-pressed', document.body.classList.contains('plain'));
applyView();
setTool('select');
reload().then((ok) => {
  const item = new URLSearchParams(location.search).get('item');
  if (ok && els.has(item)) { sel = new Set([item]); fit(sel); updateToolbar(); }
  connect();
});

// ---------- Multaqa's Close button: finish the edit and wait until everything is saved ----------
async function settled() {
  let c;
  do { c = sendChain; await c; } while (c !== sendChain);
}
window.addEventListener('message', async (e) => {
  if (e.source !== window.parent || !e.data || e.data.type !== 'multaqa:flush') return;
  if (editing) finishEdit();
  try { await settled(); } catch { /* a failed save is in `unsaved` */ }
  if (unsaved.length) { retryUnsaved(); try { await settled(); } catch {} }   // one more try before saying no
  const ok = !editing && !unsaved.length && !refused.length && !recovered.length && !document.querySelector('#conflict');
  e.source.postMessage({ type: 'multaqa:flushed', id: e.data.id, ok }, e.origin);
});
if (window.parent !== window) window.parent.postMessage({ type: 'multaqa:ready' }, '*');
