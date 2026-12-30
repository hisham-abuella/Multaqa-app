"use strict";
// Sheets: the formulas and the grid. Shares app.js's helpers (h, icon, api, frame, toast, ...).
// Formulas are read by the small parser below, never run as code, and reach nothing outside the sheet.

const SHEET_ROWS = 2000, SHEET_COLS = 52;
const colName = c => (c > 26 ? String.fromCharCode(64 + Math.floor((c - 1) / 26)) : "") + String.fromCharCode(65 + (c - 1) % 26);
const colNum = s => [...s.toUpperCase()].reduce((n, x) => n * 26 + x.charCodeAt(0) - 64, 0);
const cellKey = (r, c) => r * 64 + c;
const cellName = (r, c) => colName(c) + r;
const parseCell = s => { const m = /^([A-Z]{1,2})([1-9]\d{0,3})$/.exec(s); return { r: +m[2], c: colNum(m[1]) }; };

// ---------- formulas ----------
class SheetError { constructor(code) { this.code = code; } }
const bad = code => new SheetError(code);
const ERROR_HELP = {
  "#DIV/0!": "Divided by zero or by an empty cell.", "#VALUE!": "A text where a number is needed.", "#NAME?": "There is no function with this name.",
  "#REF!": "This formula uses a cell that was deleted or is outside the sheet.", "#CYCLE!": "This formula depends on itself.", "#N/A": "Nothing was found.",
  "#LIMIT!": "Too much to work out in one sheet.", "#ERROR!": "This formula can't be read. Check the brackets and commas.",
};
// Arabic digits and separators count as Western ones.
const western = s => s.replace(/[٠-٩]/g, d => d.charCodeAt(0) - 0x660).replace(/[۰-۹]/g, d => d.charCodeAt(0) - 0x6F0)
  .replace(/٫/g, ".").replace(/٬/g, ",").replace(/[،؛]/g, ",");

function sheetTokens(src) {
  const text = western(src), out = [];
  const re = /\s+|"(?:[^"]|"")*"|\$?[A-Za-z]{1,2}:\$?[A-Za-z]{1,2}(?![A-Za-z0-9_(.$:])|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|\$?[A-Za-z]{1,2}\$?[1-9]\d{0,3}(?![A-Za-z0-9_(.])|[A-Za-z][A-Za-z0-9_.]*|#REF!|<>|<=|>=|[-+*/^&=<>%(),;:]/y;
  while (re.lastIndex < text.length) {
    const at = re.lastIndex, m = re.exec(text);
    if (!m) return null;
    const s = m[0], raw = src.slice(at, at + s.length);
    if (/^\s/.test(s)) out.push({ t: "ws", raw });
    else if (s[0] === '"') out.push({ t: "str", raw, v: raw.slice(1, -1).replace(/""/g, '"') });
    else if (/^[\d.]/.test(s)) out.push({ t: "num", raw, v: +s });
    else if (s === "#REF!") out.push({ t: "err", raw });
    else if (/^\$?[A-Za-z]+:/.test(s)) {   // whole columns, C:C
      const p = /^(\$?)([A-Za-z]+):(\$?)([A-Za-z]+)$/.exec(s);
      out.push({ t: "cols", raw, f1: p[1], c1: colNum(p[2]), f2: p[3], c2: colNum(p[4]) });
    } else if (/^\$?[A-Za-z]{1,2}\$?[1-9]\d{0,3}$/.test(s)) {
      const p = /^(\$?)([A-Za-z]+)(\$?)(\d+)$/.exec(s);
      out.push({ t: "ref", raw, c: colNum(p[2]), r: +p[4], fc: p[1], fr: p[3] });
    } else if (/^[A-Za-z]/.test(s)) out.push({ t: "name", raw, v: s.toUpperCase() });
    else out.push({ t: s === ";" ? "," : s, raw });
  }
  return out;
}

// A copied formula points at cells the same distance away; $ keeps a row or column fixed.
function shiftRefs(formula, dr, dc) {
  const toks = formula[0] === "=" && (dr || dc) ? sheetTokens(formula.slice(1)) : null;
  if (!toks) return formula;
  return "=" + toks.map(t => {
    if (t.t === "cols") {
      const a = t.f1 ? t.c1 : t.c1 + dc, b = t.f2 ? t.c2 : t.c2 + dc;
      return Math.min(a, b) < 1 || Math.max(a, b) > SHEET_COLS ? "#REF!" : t.f1 + colName(a) + ":" + t.f2 + colName(b);
    }
    if (t.t !== "ref") return t.raw;
    const r = t.fr ? t.r : t.r + dr, c = t.fc ? t.c : t.c + dc;
    return r < 1 || c < 1 || r > SHEET_ROWS || c > SHEET_COLS ? "#REF!" : t.fc + colName(c) + t.fr + r;
  }).join("");
}

function parseFormula(src) {
  const toks = sheetTokens(src);
  if (!toks) return null;
  const ts = toks.filter(t => t.t !== "ws");
  let i = 0, depth = 0;
  const is = (...x) => ts[i] && x.includes(ts[i].t);
  const need = x => { if (!is(x)) throw 0; i++; };
  const level = (ops, next) => () => {
    let a = next();
    while (is(...ops)) { const op = ts[i++].t; a = { t: "op", op, a, b: next() }; }
    return a;
  };
  function atom() {
    const t = ts[i++];
    if (!t) throw 0;
    if (t.t === "num" || t.t === "str") return { t: "lit", v: t.v };
    if (t.t === "err") return { t: "lit", v: bad("#REF!") };
    if (t.t === "cols") return Math.max(t.c1, t.c2) > SHEET_COLS ? { t: "lit", v: bad("#REF!") } : { t: "range", r1: 1, r2: SHEET_ROWS, c1: Math.min(t.c1, t.c2), c2: Math.max(t.c1, t.c2) };
    if (t.t === "ref") {
      if (t.c > SHEET_COLS || t.r > SHEET_ROWS) return { t: "lit", v: bad("#REF!") };
      if (!is(":")) return { t: "ref", r: t.r, c: t.c };
      i++;
      const e = ts[i++];
      if (e?.t !== "ref" || e.c > SHEET_COLS || e.r > SHEET_ROWS) throw 0;
      return { t: "range", r1: Math.min(t.r, e.r), r2: Math.max(t.r, e.r), c1: Math.min(t.c, e.c), c2: Math.max(t.c, e.c) };
    }
    if (t.t === "(") { const a = expr(); need(")"); return a; }
    if (t.t !== "name") throw 0;
    if (!is("(")) {
      if (t.v === "TRUE" || t.v === "FALSE") return { t: "lit", v: t.v === "TRUE" };
      return { t: "lit", v: bad("#NAME?") };
    }
    i++;
    const args = [];
    if (!is(")")) do args.push(is(",", ")") ? { t: "lit", v: null } : expr()); while (is(",") && ++i);
    need(")");
    return { t: "fn", name: t.v, args };
  }
  const postfix = () => { let a = atom(); while (is("%")) { i++; a = { t: "op", op: "/", a, b: { t: "lit", v: 100 } }; } return a; };
  function unary() {
    if (!is("-", "+")) return postfix();
    if (++depth > 60) throw 0;
    const op = ts[i++].t, a = unary();
    depth--;
    return op === "+" ? a : { t: "neg", a };
  }
  const compare = level(["=", "<>", "<", ">", "<=", ">="], level(["&"], level(["+", "-"], level(["*", "/"], level(["^"], unary)))));
  function expr() {
    if (++depth > 60) throw 0;
    const a = compare();
    depth--;
    return a;
  }
  try {
    const a = expr();
    return i === ts.length ? a : null;
  } catch { return null; }
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const dayNumber = s => { const t = ISO_DAY.test(s) ? Date.parse(s + "T00:00:00Z") : NaN; return Number.isNaN(t) ? null : t / 864e5; };
const NUMBER = /^([-+]?)([$€£]?)(\d{1,3}(?:,\d{3})+|\d+)?(\.\d+)?(e[-+]?\d+)?(%?)$/i;
function toNumber(s) {   // "1,200", "$5", "12%", "٣٤" and "1e3" are numbers; "12 kg" isn't
  if (typeof s !== "string" || s.length > 40) return null;
  const m = NUMBER.exec(western(s.trim()));
  if (!m || (!m[3] && !m[4])) return null;
  const n = parseFloat(m[1] + (m[3] || "0").replace(/,/g, "") + (m[4] || "") + (m[5] || ""));
  return Number.isFinite(n) ? (m[6] ? n / 100 : n) : null;
}
function literal(raw) {
  if (raw == null || raw === "") return null;
  if (raw[0] === "'") return raw.slice(1);   // a leading ' means: text, whatever it looks like
  const n = toNumber(raw);
  if (n !== null) return n;
  const up = raw.length < 6 ? raw.toUpperCase() : "";
  return up === "TRUE" ? true : up === "FALSE" ? false : raw;
}

// All values of a sheet, worked out in dependency order (no deep recursion, however long a chain of formulas is).
function calculate(cells) {   // Map(cellKey -> raw text) -> get(r, c) -> number | text | boolean | null | SheetError
  const done = new Map(), trees = new Map();
  let budget = 2e7;
  for (const [k, raw] of cells) {
    if (raw[0] === "=" && raw.length > 1) trees.set(k, parseFormula(raw.slice(1)) || { t: "lit", v: bad("#ERROR!") });
    else done.set(k, literal(raw));
  }
  const spend = n => { if ((budget -= n) < 0) throw bad("#LIMIT!"); };
  const get = k => done.has(k) ? done.get(k) : null;
  function eachIn(g, fn) {   // filled cells of a range
    const area = (g.r2 - g.r1 + 1) * (g.c2 - g.c1 + 1);
    if (area > cells.size) {
      spend(cells.size);
      for (const k of cells.keys()) { const r = k >> 6, c = k & 63; if (r >= g.r1 && r <= g.r2 && c >= g.c1 && c <= g.c2) fn(k, r, c); }
    } else {
      spend(area);
      for (let r = g.r1; r <= g.r2; r++) for (let c = g.c1; c <= g.c2; c++) if (cells.has(cellKey(r, c))) fn(cellKey(r, c), r, c);
    }
  }
  const isRange = a => a?.t === "ref" || a?.t === "range";
  const asRange = a => { if (a?.t === "ref") return { t: "range", r1: a.r, r2: a.r, c1: a.c, c2: a.c }; if (a?.t !== "range") throw bad("#VALUE!"); return a; };
  const alongside = (a, b) => {   // the second range of a SUMIF starts where it says and is as big as the first
    a = asRange(a); b = asRange(b);
    return { t: "range", r1: b.r1, c1: b.c1, r2: Math.min(SHEET_ROWS, b.r1 + a.r2 - a.r1), c2: Math.min(SHEET_COLS, b.c1 + a.c2 - a.c1) };
  };
  function needs(tree) {
    const out = [], todo = [tree];
    while (todo.length) {
      const n = todo.pop();
      if (n.t === "ref") { const k = cellKey(n.r, n.c); if (trees.has(k)) out.push(k); }
      else if (n.t === "range") eachIn(n, k => { if (trees.has(k)) out.push(k); });
      else if (n.t === "fn") {
        todo.push(...n.args);
        if (/^(SUM|AVERAGE)IF$/.test(n.name) && isRange(n.args[0]) && isRange(n.args[2])) todo.push(alongside(n.args[0], n.args[2]));
      }
      else { if (n.a) todo.push(n.a); if (n.b) todo.push(n.b); }
    }
    return out;
  }
  const ok = v => { if (v instanceof SheetError) throw v; return v; };
  const num = v => {
    ok(v);
    if (v == null) return 0;
    if (typeof v === "boolean") return +v;
    const n = typeof v === "number" ? v : toNumber(v) ?? dayNumber(v);
    if (n === null) throw bad("#VALUE!");
    return n;
  };
  const text = v => { ok(v); if (typeof v === "string") spend(1 + v.length / 20); return v == null ? "" : typeof v === "boolean" ? String(v).toUpperCase() : typeof v === "number" ? plainNumber(v) : v; };
  const truth = v => typeof ok(v) === "string" ? (() => { throw bad("#VALUE!"); })() : !!v;
  const finite = n => { if (!Number.isFinite(n)) throw bad("#VALUE!"); return n; };
  const short = s => { if (s.length > 5000) throw bad("#LIMIT!"); return s; };
  function order(a, b) {
    if (a == null) a = typeof b === "string" ? "" : 0;
    if (b == null) b = typeof a === "string" ? "" : 0;
    if (typeof a !== typeof b) return typeof a === "number" ? -1 : typeof b === "number" ? 1 : typeof a === "string" ? -1 : 1;
    if (typeof a === "string") { spend((a.length + b.length) / 20); a = a.toLowerCase(); b = b.toLowerCase(); }
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const holds = (op, d) => op === "=" ? !d : op === "<>" ? !!d : op === "<" ? d < 0 : op === ">" ? d > 0 : op === "<=" ? d <= 0 : d >= 0;
  function values(args) {   // the numbers among the arguments; text inside a range is skipped, as in other spreadsheets
    const out = [];
    for (const a of args) {
      if (a.t === "range" || a.t === "ref") eachIn(a.t === "ref" ? { r1: a.r, r2: a.r, c1: a.c, c2: a.c } : a, k => { const v = ok(get(k)); if (typeof v === "number") out.push(v); });
      else out.push(num(run(a)));
    }
    return out;
  }
  function days(args) {   // the dates among the arguments, as day numbers
    const out = [], take = v => { const n = typeof v === "string" ? dayNumber(v) : null; if (n !== null) out.push(n); };
    for (const a of args) if (isRange(a)) eachIn(asRange(a), k => take(get(k)));
    return out;
  }
  function edge(args, pickOne) {   // MIN and MAX; of dates, when there are only dates
    const all = values(args), dates = all.length ? [] : days(args);
    if (dates.length) return new Date(dates.reduce(pickOne) * 864e5).toISOString().slice(0, 10);
    return all.length ? all.reduce(pickOne) : 0;
  }
  function truths(args) {   // empty cells and texts in a range are skipped
    const out = [];
    for (const a of args) if (a.t === "range") eachIn(a, k => { const v = ok(get(k)); if (v != null && typeof v !== "string") out.push(!!v); }); else out.push(truth(run(a)));
    if (!out.length) throw bad("#VALUE!");
    return out;
  }
  function like(s, want) {   // * is any text, ? any one letter; walks along both, never a built pattern
    spend(1 + s.length * want.length / 50);
    let i = 0, j = 0, star = -1, from = 0;
    while (i < s.length) {
      if (want[j] === "*") { star = j++; from = i; }
      else if (j < want.length && (want[j] === "?" || want[j] === s[i])) { i++; j++; }
      else if (star >= 0) { j = star + 1; i = ++from; }
      else return false;
    }
    while (want[j] === "*") j++;
    return j === want.length;
  }
  function matcher(v, plain) {   // a condition: "Sam", ">5", "<>x", "Sam*"; plain: exactly this value
    ok(v);
    const m = !plain && typeof v === "string" && /^(<>|<=|>=|<|>|=)([^]*)$/.exec(v), op = m ? m[1] : "=", want = m ? literal(m[2]) : typeof v === "string" ? literal(v) : v;
    const wild = !plain && typeof want === "string" && /[*?]/.test(want) && (op === "=" || op === "<>") ? want.toLowerCase() : null;
    return x => {
      if (x === "") x = null;
      if (x == null || want == null) return op === "=" ? x == null && want == null : op === "<>" && (x == null) !== (want == null);
      if (x instanceof SheetError) return false;
      if (wild !== null) return (typeof x === "string" && like(x.toLowerCase(), wild)) === (op === "=");
      return typeof x === typeof want ? holds(op, order(x, want)) : op === "<>";
    };
  }
  function pick(args) {   // SUMIF(range, condition, [other range])
    const g = asRange(args[0]), test = matcher(run(args[1])), to = args[2] ? alongside(g, args[2]) : g, out = [];
    eachIn(to, (k, r, c) => {
      const v = get(k);
      if (typeof v !== "number" && !(v instanceof SheetError)) return;
      if (test(get(cellKey(r - to.r1 + g.r1, c - to.c1 + g.c1)))) out.push(ok(v));
    });
    return out;
  }
  const sum = xs => xs.reduce((a, b) => a + b, 0);
  const mean = xs => { if (!xs.length) throw bad("#DIV/0!"); return sum(xs) / xs.length; };
  const FN = {
    SUM: a => sum(values(a)), AVERAGE: a => mean(values(a)), COUNT: a => values(a).length + days(a).length,
    MIN: a => edge(a, (x, y) => Math.min(x, y)), MAX: a => edge(a, (x, y) => Math.max(x, y)),
    MEDIAN: a => { const x = values(a).sort((p, q) => p - q), m = x.length >> 1; if (!x.length) throw bad("#N/A"); return x.length % 2 ? x[m] : (x[m - 1] + x[m]) / 2; },
    COUNTA: a => { let n = 0; for (const x of a) if (x.t === "range") eachIn(x, () => n++); else if (run(x) != null) n++; return n; },
    SUMIF: a => sum(pick(a)), AVERAGEIF: a => mean(pick(a)),
    COUNTIF: a => { const test = matcher(run(a[1])); let n = 0; const g = asRange(a[0]);
      let empty = (g.r2 - g.r1 + 1) * (g.c2 - g.c1 + 1);
      eachIn(g, k => { empty--; if (test(get(k))) n++; });
      return test(null) ? n + empty : n; },
    IF: a => truth(run(a[0])) ? run(a[1]) : a[2] ? run(a[2]) : false,
    IFERROR: a => { try { return ok(run(a[0])); } catch (e) { if (e instanceof SheetError) return a[1] ? run(a[1]) : null; throw e; } },
    AND: a => truths(a).every(Boolean), OR: a => truths(a).some(Boolean), NOT: a => !truth(run(a[0])),
    ROUND: a => { const p = 10 ** Math.max(-12, Math.min(12, Math.trunc(a[1] ? num(run(a[1])) : 0))), n = num(run(a[0])); return Math.sign(n) * Math.round(+(Math.abs(n) * p).toPrecision(15)) / p; },
    ABS: a => Math.abs(num(run(a[0]))), SQRT: a => finite(Math.sqrt(num(run(a[0])))), POWER: a => finite(num(run(a[0])) ** num(run(a[1]))),
    MOD: a => { const n = num(run(a[0])), d = num(run(a[1])); if (!d) throw bad("#DIV/0!"); return n - d * Math.floor(n / d); },
    VLOOKUP: a => {   // always an exact match
      const want = matcher(run(a[0]), true), g = asRange(a[1]), c = g.c1 + Math.trunc(num(run(a[2]))) - 1;
      if (c < g.c1 || c > g.c2) throw bad("#REF!");
      spend(g.r2 - g.r1 + 1);
      for (let r = g.r1; r <= g.r2; r++) if (cells.has(cellKey(r, g.c1)) && want(get(cellKey(r, g.c1)))) return get(cellKey(r, c));
      throw bad("#N/A");
    },
    TODAY: () => localISO(), LEN: a => [...text(run(a[0]))].length,
    UPPER: a => text(run(a[0])).toUpperCase(), LOWER: a => text(run(a[0])).toLowerCase(), TRIM: a => text(run(a[0])).trim().replace(/\s+/g, " "),
    CONCAT: a => { let s = ""; for (const x of a) if (x.t === "range") eachIn(x, k => { s = short(s + text(get(k))); }); else s = short(s + text(run(x))); return s; },
  };
  const ARGS = { IF: [2, 3], IFERROR: [1, 2], NOT: [1, 1], ROUND: [1, 2], ABS: [1, 1], SQRT: [1, 1], POWER: [2, 2], MOD: [2, 2], VLOOKUP: [3, 4], TODAY: [0, 0],
    LEN: [1, 1], UPPER: [1, 1], LOWER: [1, 1], TRIM: [1, 1], SUMIF: [2, 3], AVERAGEIF: [2, 3], COUNTIF: [2, 2] };
  function run(n) {
    if (n.t === "lit") return n.v;
    if (n.t === "ref") return get(cellKey(n.r, n.c));
    if (n.t === "range") throw bad("#VALUE!");
    if (n.t === "neg") return -num(run(n.a));
    if (n.t === "fn") {
      if (!Object.hasOwn(FN, n.name)) throw bad("#NAME?");
      const [lo, hi] = ARGS[n.name] || [1, 255];
      if (n.args.length < lo || n.args.length > hi) throw bad("#ERROR!");
      const v = FN[n.name](n.args);
      return typeof v === "number" ? Number.isFinite(v) ? v : 0 : v;   // MIN and MAX of nothing are 0
    }
    const a = ok(run(n.a)), b = ok(run(n.b)), op = n.op;
    if (op === "&") return short(text(a) + text(b));
    if (!"+-*/^".includes(op)) return holds(op, order(a, b));
    const x = num(a), y = num(b);
    const da = typeof a === "string" && dayNumber(a) !== null, db = typeof b === "string" && dayNumber(b) !== null;
    if ((op === "+" && da !== db) || (op === "-" && da && !db)) {   // a day plus or minus some days is a day
      const d = new Date(Math.round(op === "+" ? x + y : x - y) * 864e5);
      if (Number.isNaN(+d) || d.getUTCFullYear() < 0 || d.getUTCFullYear() > 9999) throw bad("#VALUE!");
      return d.toISOString().slice(0, 10);
    }
    if (op === "/" && !y) throw bad("#DIV/0!");
    return finite(op === "+" ? x + y : op === "-" ? x - y : op === "*" ? x * y : op === "/" ? x / y : x ** y);
  }
  const caught = fn => { try { return fn(); } catch (e) { return e instanceof SheetError ? e : bad(e instanceof RangeError ? "#LIMIT!" : "#ERROR!"); } };
  const open = new Set();
  for (const start of trees.keys()) {
    const stack = done.has(start) ? [] : [{ k: start }];
    while (stack.length) {
      const f = stack[stack.length - 1];
      if (!f.deps) {
        open.add(f.k);
        const d = caught(() => needs(trees.get(f.k)));
        if (d instanceof SheetError) { done.set(f.k, d); open.delete(f.k); stack.pop(); continue; }
        f.deps = d; f.i = 0;
      }
      while (f.i < f.deps.length && done.has(f.deps[f.i])) f.i++;
      if (f.i < f.deps.length) {
        const k = f.deps[f.i];
        if (open.has(k)) done.set(k, bad("#CYCLE!"));   // closes the circle; the cells on it read this error
        else stack.push({ k });
        continue;
      }
      if (!done.has(f.k)) done.set(f.k, caught(() => run(trees.get(f.k))));
      open.delete(f.k);
      stack.pop();
    }
  }
  return (r, c) => get(cellKey(r, c));
}

const plainNumber = n => String(+n.toPrecision(15));
const MONEY = { usd: "USD", eur: "EUR", egp: "EGP", sar: "SAR" };
function showValue(v, raw, nf) {
  if (v == null) return "";
  if (v instanceof SheetError) return v.code;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v !== "number") return v;
  if (nf === "int") return v.toLocaleString("en", { maximumFractionDigits: 0 });
  if (nf === "num") return v.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (nf === "pct") return v.toLocaleString("en", { style: "percent", maximumFractionDigits: 2 });
  if (MONEY[nf]) return v.toLocaleString("en", { style: "currency", currency: MONEY[nf] });
  return raw[0] === "=" ? plainNumber(v) : raw;   // typed numbers look as typed
}

// ---------- tables as text: the clipboard (tabs) and CSV files ----------
function parseTable(text, sep) {
  text = text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
  if (!sep) {
    const first = text.slice(0, 5000).replace(/"[^"]*"/g, "").split("\n")[0];
    sep = ["\t", ",", ";"].map(s => [first.split(s).length, s]).sort((a, b) => b[0] - a[0])[0][1];
  }
  const rows = [[]];
  let cell = "", quoted = false, start = true;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
    } else if (ch === '"' && start) { quoted = true; start = false; }
    else if (ch === sep || ch === "\n") {
      rows[rows.length - 1].push(cell); cell = ""; start = true;
      if (ch === "\n") rows.push([]);
    } else { cell += ch; start = false; }
  }
  rows[rows.length - 1].push(cell);
  if (rows.length > 1 && rows[rows.length - 1].join("") === "") rows.pop();   // the last line break
  return rows;
}
const quoteCell = (s, sep) => s.includes(sep) || /["\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
// Excel and others run a text starting with = + - or @ as a formula: a ' in front keeps it a text.
const csvSafe = s => /^[=+\-@\t\r]/.test(s) && toNumber(s) === null ? "'" + s : s;

// ---------- a sheet's data: what is saved, what isn't yet, undo ----------
const sheetStates = new Map();   // "project/name" -> state; kept while edits are unsaved, even after leaving the page
let sheetView = null;            // the sheet on screen
window.addEventListener("beforeunload", e => {
  if ([...sheetStates.values()].some(s => s.unsaved()) || sheetView?.typing()) { e.preventDefault(); e.returnValue = ""; }
});
for (const type of ["copy", "cut", "paste"]) document.addEventListener(type, e => sheetView?.clipboard(e));
const sameStyle = (a, b) => ["b", "i", "bg", "al", "nf"].every(k => (a[k] || "") === (b[k] || ""));

function sheetState(proj, name) {
  const id = proj + "/" + name;
  if (sheetStates.has(id)) return sheetStates.get(id);
  // waiting: typed, not sent. sending: sent, no answer yet (sent again as it is after a lost connection). busy: a change to the whole sheet.
  let waiting = new Map(), sending = null, running = false, busy = null, turn = 0, timer = null, value = null, saving = Promise.resolve();
  const st = {
    proj, name, cells: new Map(), styles: new Map(), widths: {}, title: "", layout: 0, freeze: 0, undo: [], redo: [], error: "", lost: null,
    changed: () => {},
    raw: (r, c) => st.cells.get(cellKey(r, c)) || "",
    style: (r, c) => st.styles.get(cellKey(r, c)) || {},
    value: (r, c) => (value ||= calculate(st.cells))(r, c),
    show: (r, c) => showValue(st.value(r, c), st.raw(r, c), st.style(r, c).nf),
    unsaved: () => waiting.size > 0 || !!sending,
    used() {
      let r = 0, c = 0;
      for (const k of st.cells.keys()) { r = Math.max(r, k >> 6); c = Math.max(c, k & 63); }
      return { r, c };
    },
    load(d) {
      if (st.layout !== d.layout) {   // cells have moved: old steps and unsent edits no longer say where they belong
        st.undo = []; st.redo = [];
        if (waiting.size) lose("Rows or columns were added or removed meanwhile, so these edits were not saved.", listed([...waiting]), false);
        waiting = new Map();
        if (st.lost) st.lost.again = false;
      }
      Object.assign(st, { title: d.title, widths: d.widths, layout: d.layout, freeze: d.freeze });
      const flat = rows => new Map(Object.entries(rows).flatMap(([r, cols]) => Object.entries(cols).map(([c, v]) => [cellKey(+r, colNum(c)), v])));
      st.cells = flat(d.cells); st.styles = flat(d.styles);
      for (const [k, p] of waiting) put(k, p);
      value = null;
      st.changed();
    },
    // changes: [{r, c, v?, s?}]
    set(changes, step = "do") {
      const back = [];
      for (const { r, c, ...ch } of changes) {
        const k = cellKey(r, c), old = { v: st.raw(r, c), s: st.style(r, c) };
        if ("v" in ch && ch.v === old.v) delete ch.v;
        if ("s" in ch && sameStyle(ch.s, old.s)) delete ch.s;
        if (!("v" in ch) && !("s" in ch)) continue;
        const p = waiting.get(k) || { was: {} };
        for (const f of ["v", "s"]) if (f in ch) { if (!(f in p)) p.was[f] = old[f]; p[f] = ch[f]; }
        waiting.set(k, p);
        put(k, ch);
        back.push({ r, c, ...("v" in ch ? { v: old.v } : {}), ...("s" in ch ? { s: old.s } : {}) });
      }
      if (!back.length) return;
      remember(back, step);
      value = null;
      st.changed();
      clearTimeout(timer); timer = setTimeout(st.save, 700);
    },
    // All cells or none, in one request: a sort must not mix one person's rows with another's correction.
    async whole(changes, step = "do") {
      const back = [], send = [];
      await settled();
      for (const { r, c, ...ch } of changes) {
        const old = { v: st.raw(r, c), s: st.style(r, c) }, x = { was: {} }, y = { r, c };
        if ("v" in ch && ch.v !== old.v) { x.v = ch.v; x.was.v = y.v = old.v; }
        if ("s" in ch && !sameStyle(ch.s, old.s)) { x.s = ch.s; x.was.s = y.s = old.s; }
        if ("v" in x || "s" in x) { send.push({ cell: cellName(r, c), ...x }); back.push(y); }
      }
      if (!send.length) return;
      const d = await st.change("/api/sheet", { layout: st.layout, changes: send, whole: true });
      if (d.conflicts.length) throw new Error("Someone changed these cells at the same moment. Nothing was moved. Try again.");
      back.whole = true;
      remember(back, step);
      st.changed();
    },
    save() {   // one request at a time; what is typed meanwhile goes in the next one
      clearTimeout(timer);
      if (busy) return busy.catch(() => {}).then(() => st.save());
      if (running) return saving.then(() => st.unsaved() && !st.error ? st.save() : undefined);
      if (!st.unsaved()) return saving;
      running = true;
      return saving = send().finally(() => { running = false; });
    },
    async pull() {
      if (st.unsaved() || busy) return;
      const now = turn, d = await api("/api/sheet?name=" + encodeURIComponent(name), undefined, proj);
      if (!st.unsaved() && !busy && now === turn) st.load(d);   // an answer from before a save is old
    },
    async change(path, body) {   // rows, columns, widths, name: after the cells typed so far are safe
      await settled();
      turn++;
      let d;
      try { d = await (busy = api(path, { name, ...body }, proj)); } finally { busy = null; turn++; }
      st.load(d);
      return d;
    },
  };
  function put(k, p) {
    if ("v" in p) p.v ? st.cells.set(k, p.v) : st.cells.delete(k);
    if ("s" in p) Object.keys(p.s).length ? st.styles.set(k, p.s) : st.styles.delete(k);
  }
  async function settled() {
    while (busy) await busy.catch(() => {});
    await st.save();
    if (st.unsaved()) throw new Error("Your last edits aren't saved yet. Try again in a moment.");
  }
  function remember(back, step) {
    if (step === "undo") st.redo.push(back);
    else { st.undo.push(back); if (step === "do") st.redo = []; if (st.undo.length > 100) st.undo.shift(); }
  }
  function lose(text, mine, again) {   // never drop what someone typed: show it until they decide
    const all = new Map([...(st.lost?.mine || []), ...mine].map(x => [cellKey(x.r, x.c), x]));
    st.lost = { text, mine: [...all.values()], again: again && (st.lost?.again ?? true) };
    if (sheetView?.st !== st) toast(`Some edits in the sheet “${st.title}” weren't saved. Open it to see them.`, true);
  }
  st.lose = lose;
  const listed = list => list.map(([k, p]) => ({ r: k >> 6, c: k & 63, ...("v" in p ? { v: p.v } : {}), ...("s" in p ? { s: p.s } : {}) }));
  async function send() {
    if (!sending) {
      sending = new Map([...waiting].slice(0, 2000));
      for (const k of sending.keys()) waiting.delete(k);
    }
    const batch = [...sending];
    turn++;
    st.changed();
    try {
      const d = await api("/api/sheet", { name, layout: st.layout, changes: batch.map(([k, p]) => ({ cell: cellName(k >> 6, k & 63), ...p })) }, proj);
      const hit = new Set(d.conflicts), lost = k => hit.has(cellName(k >> 6, k & 63));
      sending = null; st.error = ""; turn++;
      if (hit.size) {
        lose("Someone else changed " + (hit.size === 1 ? "this cell" : "these cells") + " first. Their version is kept.", listed(batch.filter(([k]) => lost(k))), true);
        for (const list of ["undo", "redo"]) st[list] = st[list].map(s => Object.assign(s.filter(x => !lost(cellKey(x.r, x.c))), { whole: s.whole })).filter(s => s.length);   // Undo must not wipe theirs
      }
      st.load(d);
    } catch (e) {
      if (e instanceof TypeError || e.status >= 500) {   // no connection, or the computer is busy: keep everything and send it again
        st.error = e.message || "No connection";
        st.changed();
        timer = setTimeout(st.save, 5000);
        return;
      }
      // Refused: the saved sheet is right. Show what was typed so it can be copied or put back.
      const mine = listed([...new Map([...batch, ...waiting])]);
      waiting = new Map(); sending = null; st.error = ""; turn++;
      lose(e.message, mine, false);
      try { st.load(await api("/api/sheet?name=" + encodeURIComponent(name), undefined, proj)); } catch { st.changed(); }
    }
    if (waiting.size) return send();
    if (sheetView?.st !== st && !st.lost) sheetStates.delete(id);
  }
  sheetStates.set(id, st);
  return st;
}

// ---------- the page ----------
const FUNCTIONS = [
  ["SUM", "Add up", "=SUM(B2:B9)"], ["AVERAGE", "Average", "=AVERAGE(B2:B9)"], ["COUNT", "How many numbers", "=COUNT(B2:B9)"], ["COUNTA", "How many filled cells", "=COUNTA(A2:A9)"],
  ["MIN", "Smallest", "=MIN(B2:B9)"], ["MAX", "Largest", "=MAX(B2:B9)"], ["IF", "One of two answers", '=IF(B2>10,"Yes","No")'],
  ["SUMIF", "Add up only matching rows", '=SUMIF(A2:A9,"Sam",B2:B9)'], ["COUNTIF", "Count matching cells", '=COUNTIF(A2:A9,"Sam")'],
  ["VLOOKUP", "Find a row, read a column", "=VLOOKUP(A2,D2:F9,3)"], ["ROUND", "Round", "=ROUND(B2,1)"], ["TODAY", "Today's date", "=TODAY()"],
];
const FILLS = [["", "None"], ["yellow", "Yellow"], ["green", "Green"], ["blue", "Blue"], ["pink", "Pink"], ["orange", "Orange"], ["gray", "Gray"]];
const FORMATS = [["", "As typed"], ["int", "1,235"], ["num", "1,234.50"], ["pct", "12.5%"], ["usd", "$ dollars"], ["eur", "€ euros"], ["egp", "EGP pounds"], ["sar", "SAR riyals"]];
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const keyHint = k => isMac ? "⌘" + k : "Ctrl+" + k;

function sheetMenu(label, ic, fill, cls = "") {   // a toolbar button with a small menu
  const pop = h("div", { class: "sh-menu", popover: "auto", id: "sh-menu-" + label.toLowerCase().replace(/\W+/g, "-"), "aria-label": label });
  const btn = h("button", { type: "button", class: "tb " + cls, title: label, "aria-label": label, popovertarget: pop.id }, icon(ic), h("span", { class: "sh-tb-text" }, label));
  pop.addEventListener("beforetoggle", e => {
    if (e.newState !== "open") return;
    pop.replaceChildren(...fill().map(x => x === null ? h("hr") : h("button", { type: "button", class: x.cls || null, "aria-pressed": x.on == null ? null : String(x.on),
      onclick: () => { pop.hidePopover(); x.run(); } }, x.label, x.note ? h("small", { dir: "ltr" }, x.note) : null)));
    const r = btn.getBoundingClientRect();
    pop.style.setProperty("left", Math.max(8, Math.min(r.left, innerWidth - 268)) + "px");
    pop.style.setProperty("top", r.bottom + 4 + "px");
  });
  pop.addEventListener("toggle", e => { if (e.newState === "open") pop.querySelector("button")?.focus(); });
  pop.addEventListener("keydown", e => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const all = [...pop.querySelectorAll("button")], i = all.indexOf(document.activeElement);
    all[(i + (e.key === "ArrowDown" ? 1 : -1) + all.length) % all.length].focus();
  });
  return [btn, pop];
}

function ask(title, text, yes) {   // a yes or no question
  return new Promise(done => {
    const d = h("dialog", { class: "sh-ask", "aria-labelledby": "sh-ask-title", onclose: () => { d.remove(); done(d.returnValue === "yes"); } },
      h("h2", { id: "sh-ask-title" }, title), h("p", {}, text),
      h("div", { class: "form-actions" }, h("button", { type: "button", class: "btn primary", onclick: () => d.close("yes") }, yes),
        h("button", { type: "button", class: "btn", autofocus: true, onclick: () => d.close() }, "Cancel")));
    document.body.append(d);
    d.showModal();
  });
}

async function viewSheet(name) {
  const current = viewGuard(), proj = P, id = proj + "/" + name;
  if (sheetView?.id === id && sheetView.el.isConnected) {   // already on screen: take in changes, keep the place
    await sheetView.st.pull();
    return;
  }
  const st = sheetState(proj, name);
  try { await st.pull(); } catch (e) { if (!st.unsaved()) sheetStates.delete(id); throw e; }
  if (!current()) return;

  const canEdit = LIVE;
  let sel = { r: 1, c: 1, r2: 1, c2: 1 };   // r, c: the current cell; r2, c2: the other corner
  let edit = null;       // {r, c, bar} while typing
  let clip = null;       // the last copy made here, so formulas and formats come along
  let rh = 28, hh = 28, xs = [0], cols = 26, shown = "";
  const HEAD = 44;
  const box = () => ({ r1: Math.min(sel.r, sel.r2), r2: Math.max(sel.r, sel.r2), c1: Math.min(sel.c, sel.c2), c2: Math.max(sel.c, sel.c2) });
  const cellsIn = b => { const out = []; for (let r = b.r1; r <= b.r2; r++) for (let c = b.c1; c <= b.c2; c++) out.push({ r, c }); return out; };
  // The filled part of a selection: a whole column is 2,000 cells, its data maybe ten.
  const filled = (b, map = st.cells) => [...map.keys()].map(k => ({ r: k >> 6, c: k & 63 })).filter(x => x.r >= b.r1 && x.r <= b.r2 && x.c >= b.c1 && x.c <= b.c2);
  const width = c => st.widths[colName(c)] || 110;
  const clampR = r => Math.max(1, Math.min(SHEET_ROWS, r)), clampC = c => Math.max(1, Math.min(SHEET_COLS, c));

  // --- the parts of the page ---
  const nameBox = h("input", { class: "sh-name", "aria-label": "Go to cell", spellcheck: "false", autocomplete: "off", dir: "ltr" });
  const bar = h("textarea", { class: "sh-bar", rows: 1, "aria-label": "Cell contents", dir: "auto", spellcheck: "false", readonly: !canEdit, placeholder: canEdit ? "Text, a number or =formula" : null });
  const openLink = h("a", { class: "btn sh-link", target: "_blank", rel: "noopener noreferrer", hidden: true }, "Open link");
  const head = h("div", { class: "sh-head" }), rows = h("div", { class: "sh-rows" });
  const cellBox = h("textarea", { class: "sh-edit", rows: 1, "aria-label": "Edit cell", dir: "auto", spellcheck: "false", hidden: true });
  const handle = h("span", { class: "sh-handle", "aria-hidden": "true", hidden: true });
  const body = h("div", { class: "sh-body" }, rows, handle, cellBox);
  const grid = h("div", { class: "sh-grid", role: "grid", tabindex: "0", dir: "ltr", "aria-label": "Sheet", "aria-rowcount": SHEET_ROWS + 1, "aria-multiselectable": "true", "aria-readonly": canEdit ? null : "true",
    "aria-describedby": "sh-help" }, head, body);
  const stats = h("div", { class: "sh-stats", role: "status" });
  const status = h("span", { class: "ed-status", role: "status" });
  const problem = h("div", { class: "sh-problem", role: "alert", hidden: true });

  // --- drawing: only the rows on screen exist ---
  function measure() {
    rh = phoneWidth() ? 40 : 28; hh = rh * (st.freeze ? 2 : 1);
    cols = Math.min(SHEET_COLS, Math.max(26, st.used().c + 3, Math.max(sel.c, sel.c2) + 1));
    xs = [HEAD];
    for (let c = 1; c <= cols; c++) xs[c] = xs[c - 1] + width(c);
    grid.style.setProperty("--rh", rh + "px");
    grid.style.setProperty("--w", xs[cols] + "px");
    body.style.setProperty("height", rh * (SHEET_ROWS - st.freeze) + "px");
    grid.setAttribute("aria-colcount", cols + 1);
  }
  function drawRow(r, y) {
    const el = h("div", { class: "sh-row", role: "row", "aria-rowindex": r + 1, style: { top: y + "px" } },
      h("div", { class: "sh-rh", role: "rowheader", "data-row": r }, r));
    for (let c = 1; c <= cols; c++) {
      const v = st.value(r, c), s = st.style(r, c), text = st.show(r, c), err = v instanceof SheetError;
      el.append(h("div", { id: "cell-" + cellName(r, c), role: "gridcell", "aria-colindex": c + 1, "data-r": r, "data-c": c, dir: "auto",
        class: "sh-c" + (typeof v === "number" ? " n" : "") + (s.b ? " b" : "") + (s.i ? " i" : "") + (s.bg ? " bg-" + s.bg : "") + (s.al ? " al-" + s.al : "") + (err ? " err" : ""),
        title: err ? ERROR_HELP[v.code] || null : null, style: { width: width(c) + "px" } }, text));
    }
    return el;
  }
  function draw(force) {
    const first = Math.max(0, Math.floor(grid.scrollTop / rh) - 6), n = Math.ceil((grid.clientHeight || 600) / rh) + 12;
    const now = first + ":" + n;
    if (!force && now === shown) return;
    shown = now;
    const out = [];
    for (let i = first; i < Math.min(first + n, SHEET_ROWS - st.freeze); i++) out.push(drawRow(i + 1 + st.freeze, i * rh));
    rows.replaceChildren(...out);
    if (force) {
      const letters = h("div", { class: "sh-row sh-letters", role: "row", "aria-rowindex": 1 }, h("div", { class: "sh-rh sh-corner", role: "columnheader", "aria-label": "Select everything", "data-all": "1" }));
      for (let c = 1; c <= cols; c++) letters.append(h("div", { class: "sh-ch", role: "columnheader", "data-col": c, "aria-colindex": c + 1, style: { width: width(c) + "px" } }, colName(c),
        canEdit ? h("i", { class: "sh-grip", "data-grip": c, title: "Drag to change the width" }) : null));
      head.replaceChildren(letters, ...(st.freeze ? [drawRow(1, rh)] : []));
      head.style.setProperty("height", hh + "px");
    }
    mark();
  }
  function mark() {
    const b = box(), one = b.r1 === b.r2 && b.c1 === b.c2;
    for (const el of grid.querySelectorAll(".sh-c")) {
      const r = +el.dataset.r, c = +el.dataset.c, on = r >= b.r1 && r <= b.r2 && c >= b.c1 && c <= b.c2;
      el.classList.toggle("sel", on && !one);
      el.classList.toggle("cur", r === sel.r && c === sel.c);
      el.setAttribute("aria-selected", String(on));
    }
    for (const el of grid.querySelectorAll("[data-row]")) el.classList.toggle("on", +el.dataset.row >= b.r1 && +el.dataset.row <= b.r2);
    for (const el of grid.querySelectorAll("[data-col]")) el.classList.toggle("on", +el.dataset.col >= b.c1 && +el.dataset.col <= b.c2);
    grid.setAttribute("aria-activedescendant", "cell-" + cellName(sel.r, sel.c));
    handle.hidden = !canEdit || !!edit || b.r2 <= st.freeze || b.r2 === SHEET_ROWS || b.c2 > cols;
    handle.style.setProperty("left", xs[Math.min(b.c2, cols)] + "px");
    handle.style.setProperty("top", (b.r2 - st.freeze) * rh + "px");
    if (document.activeElement !== nameBox) nameBox.value = one ? cellName(sel.r, sel.c) : cellName(b.r1, b.c1) + ":" + cellName(b.r2, b.c2);
    const raw = st.raw(sel.r, sel.c), s = st.style(sel.r, sel.c);
    if (!edit) bar.value = raw;
    const url = /^https?:\/\/\S+$/.test(raw) ? raw : "";
    openLink.hidden = !url;
    if (url) openLink.href = url; else openLink.removeAttribute("href");
    for (const [key, el] of Object.entries(toggles)) el.setAttribute("aria-pressed", String(key.length === 1 ? !!s[key] : s.al === key[2]));
    undoBtn.disabled = !st.undo.length; redoBtn.disabled = !st.redo.length;
    let n = 0, count = 0, total = 0;
    if (!one) for (const x of filled(b)) { const v = st.value(x.r, x.c); if (v != null) count++; if (typeof v === "number") { n++; total += v; } }
    stats.textContent = n > 1 ? `Sum ${showSum(total)} · Average ${showSum(total / n)} · Count ${count}` : count > 1 ? `Count ${count}` : "";
    status.textContent = !canEdit ? "" : st.error ? "Not saved. Trying again…" : st.unsaved() ? "Saving…" : "Saved";
    status.classList.toggle("err", !!st.error);
  }
  const showSum = n => (+n.toPrecision(12)).toLocaleString("en", { maximumFractionDigits: 6 });
  function redraw() {
    if (sheetView?.st !== st) return;
    measure(); draw(true); placeEditor();
    $("#main h1").textContent = st.title;
    const lost = st.lost;
    problem.hidden = !lost;
    if (lost) {
      const typed = lost.mine.filter(x => "v" in x);
      problem.replaceChildren(h("div", {}, lost.text, typed.length ? " Yours: " : null, typed.slice(0, 4).map((x, i) => [i ? ", " : "", cellName(x.r, x.c), " ", h("bdi", {}, x.v ? "“" + x.v.slice(0, 60) + "”" : "(empty)")]).flat(),
        typed.length > 4 ? ` and ${typed.length - 4} more` : null), h("div", { class: "btn-row" },
        lost.again ? h("button", { type: "button", class: "btn", onclick: () => { st.lost = null; st.set(lost.mine); redraw(); } }, "Use mine") : null,
        typed.length ? h("button", { type: "button", class: "btn", onclick: () => navigator.clipboard.writeText(typed.map(x => cellName(x.r, x.c) + "\t" + quoteCell(x.v, "\t")).join("\n")).then(() => toast("Copied."), () => toast("Couldn't copy.", true)) }, "Copy mine") : null,
        h("button", { type: "button", class: "btn", onclick: () => { st.lost = null; redraw(); grid.focus(); } }, lost.again ? "Keep theirs" : "Dismiss")));
    }
  }

  // --- moving around ---
  function reveal(r, c) {
    if (c > cols) { measure(); draw(true); }
    const x = xs[c - 1], y = (r - 1 - st.freeze) * rh, view = { w: grid.clientWidth - 16, h: grid.clientHeight - 16 };   // room for the corner handle beside the scroll bars
    if (x - HEAD < grid.scrollLeft) grid.scrollLeft = x - HEAD;
    else if (x + width(c) > grid.scrollLeft + view.w) grid.scrollLeft = Math.min(x - HEAD, x + width(c) - view.w);
    if (r > st.freeze) {
      if (y < grid.scrollTop) grid.scrollTop = y;
      else if (y + rh + hh > grid.scrollTop + view.h) grid.scrollTop = y + rh + hh - view.h;
    }
    draw();
  }
  function go(r, c, extend) {
    r = clampR(r); c = clampC(c);
    if (extend) sel = { ...sel, r2: r, c2: c }; else sel = { r, c, r2: r, c2: c };
    reveal(r, c); mark();
  }
  const move = (dr, dc, extend) => extend ? go(sel.r2 + dr, sel.c2 + dc, true) : go(sel.r + dr, sel.c + dc);
  function jump(dr, dc, extend) {   // to the edge of the data, like other spreadsheets
    let { r, c } = extend ? { r: sel.r2, c: sel.c2 } : sel;
    const inside = () => r + dr >= 1 && r + dr <= SHEET_ROWS && c + dc >= 1 && c + dc <= SHEET_COLS, next = () => !!st.raw(r + dr, c + dc);
    const run = !!st.raw(r, c) && inside() && next();
    if (run) while (inside() && next()) { r += dr; c += dc; }
    else do { r += dr; c += dc; } while (r > 1 - (dr < 0 ? 0 : 1) && inside() && !st.raw(r, c));
    go(r, c, extend);
  }

  // --- typing in a cell ---
  const editor = () => edit?.bar ? bar : cellBox;
  function placeEditor() {
    if (!edit) return;
    const frozen = edit.r <= st.freeze, home = frozen ? head : body;
    if (cellBox.parentNode !== home) { const had = document.activeElement === cellBox; home.append(cellBox); if (had) cellBox.focus(); }
    cellBox.style.setProperty("left", xs[edit.c - 1] + "px");
    cellBox.style.setProperty("top", (frozen ? rh : (edit.r - 1 - st.freeze) * rh) + "px");
    cellBox.style.setProperty("min-width", width(edit.c) + 1 + "px");
    const lines = cellBox.value.split("\n");
    cellBox.style.setProperty("width", Math.min(420, 24 + 8.5 * Math.max(...lines.map(l => l.length))) + "px");
    cellBox.style.setProperty("height", Math.max(rh + 1, 10 + 20 * Math.min(8, lines.length)) + "px");
  }
  function begin(text, inBar) {
    if (edit) return true;
    if (!canEdit) { toast(READ_ONLY); return false; }
    if (needName()) return false;
    sel = { r: sel.r, c: sel.c, r2: sel.r, c2: sel.c };
    edit = { r: sel.r, c: sel.c, bar: inBar, was: st.raw(sel.r, sel.c), layout: st.layout };
    cellBox.value = bar.value = text ?? st.raw(sel.r, sel.c);
    cellBox.hidden = false;
    reveal(sel.r, sel.c); placeEditor(); mark();
    if (!inBar) { cellBox.focus({ preventScroll: true }); cellBox.setSelectionRange(cellBox.value.length, cellBox.value.length); }
    return true;
  }
  function finish(keep) {
    if (!edit) return;
    const { r, c, was, layout } = edit, v = editor().value.slice(0, 5000), long = editor().value.length > 5000;
    edit = null; pointing = null;
    cellBox.hidden = true;
    if (keep && long) toast("A cell can have up to 5,000 characters. The rest was left out.", true);
    if (keep && v !== was) {   // someone may have changed the sheet while this was typed
      const now = st.raw(r, c);
      if (layout !== st.layout) st.lose("Rows or columns were added or removed while you typed, so this was not saved.", [{ r, c, v }], false);
      else if (now !== was && now !== v) st.lose("Someone else changed this cell first. Their version is kept.", [{ r, c, v }], true);
      else st.set([{ r, c, v }]);
      if (st.lost) redraw();
    }
    mark();
  }
  for (const el of [cellBox, bar]) {
    el.addEventListener("input", () => {
      if (!edit) { const v = bar.value; if (!begin(v, true)) { bar.value = st.raw(sel.r, sel.c); return; } }
      pointing = null;
      (el === bar ? cellBox : bar).value = el.value;
      placeEditor();
    });
    el.addEventListener("keydown", e => {
      if (e.isComposing) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); grid.focus({ preventScroll: true }); }
      else if (e.key === "Enter" && (e.altKey || e.ctrlKey || e.metaKey)) { e.preventDefault(); if (edit || begin(null, el === bar)) { el.setRangeText("\n", el.selectionStart, el.selectionEnd, "end"); el.dispatchEvent(new Event("input")); } }
      else if (e.key === "Enter" || (e.key === "Tab" && edit)) {
        e.preventDefault(); finish(true); grid.focus({ preventScroll: true });
        e.key === "Enter" ? move(e.shiftKey ? -1 : 1, 0) : move(0, e.shiftKey ? -1 : 1);
      } else if (edit?.quick && e.key.startsWith("Arrow") && !e.shiftKey && el.value[0] !== "=") {   // typed straight over a cell: arrows move on
        e.preventDefault(); finish(true); grid.focus({ preventScroll: true });
        move(e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0, e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0);
      }
    });
    el.addEventListener("blur", () => setTimeout(() => {
      if (edit && document.activeElement !== cellBox && document.activeElement !== bar && document.hasFocus()) finish(true);
    }));
  }
  bar.addEventListener("focus", () => { if (canEdit && !edit) begin(null, true) || grid.focus(); else if (edit) edit.bar = true; });
  cellBox.addEventListener("focus", () => { if (edit) edit.bar = false; });

  // While writing a formula, clicking a cell puts its name in.
  let pointing = null;
  const wantsCell = () => { const el = editor(), before = edit && el.value.slice(0, el.selectionStart); return before && before[0] === "=" && (pointing || /[=(,;:+\-*/^&<>]\s*$/.test(before)); };
  function point(r, c, extend) {
    const el = editor();
    pointing = extend && pointing ? { ...pointing, r2: r, c2: c } : { r, c, r2: r, c2: c, at: pointing ? pointing.at : el.selectionStart, end: pointing ? pointing.end : el.selectionEnd };
    const p = pointing, a = cellName(Math.min(p.r, p.r2), Math.min(p.c, p.c2)), b = cellName(Math.max(p.r, p.r2), Math.max(p.c, p.c2)), text = a === b ? a : a + ":" + b;
    el.setRangeText(text, p.at, p.end, "end");
    p.end = p.at + text.length;
    (el === bar ? cellBox : bar).value = el.value;
    placeEditor();
  }

  // --- mouse and touch ---
  const under = e => { const el = document.elementFromPoint(e.clientX, e.clientY)?.closest?.(".sh-c, [data-row], [data-col]"); return el && grid.contains(el) ? { r: +(el.dataset.r || el.dataset.row || 0), c: +(el.dataset.c || el.dataset.col || 0) } : null; };
  function drag(e, onMove, onEnd) {
    const mv = ev => {
      if (ev.pointerId !== e.pointerId) return;
      const g = grid.getBoundingClientRect();
      if (ev.clientY > g.bottom - 24) grid.scrollTop += rh; else if (ev.clientY < g.top + hh + 8) grid.scrollTop -= rh;
      if (ev.clientX > g.right - 24) grid.scrollLeft += 40; else if (ev.clientX < g.left + HEAD + 8) grid.scrollLeft -= 40;
      onMove(ev);
    };
    const end = ev => { if (ev.pointerId !== e.pointerId) return; removeEventListener("pointermove", mv); removeEventListener("pointerup", end); removeEventListener("pointercancel", end); onEnd?.(ev); };
    addEventListener("pointermove", mv); addEventListener("pointerup", end); addEventListener("pointercancel", end);
  }
  function press(e) {
    const t = e.target;
    if (t.dataset.all) { finish(true); sel = { r: 1, c: 1, r2: SHEET_ROWS, c2: cols }; mark(); return null; }
    if (t.dataset.row || t.dataset.col) {
      finish(true);
      const r = +t.dataset.row, c = +t.dataset.col, line = p => r ? { r2: p, c2: SHEET_COLS } : { r2: SHEET_ROWS, c2: p };
      sel = e.shiftKey ? { ...sel, ...line(r || c) } : { r: r || 1, c: c || 1, ...line(r || c) };
      mark();
      return at => { if (r ? at.r : at.c) { sel = { ...sel, ...line(r ? at.r : at.c) }; mark(); } };
    }
    const cell = t.closest(".sh-c");
    if (!cell) return null;
    const r = +cell.dataset.r, c = +cell.dataset.c;
    if (edit && wantsCell()) { point(r, c, e.shiftKey); return at => at.r && at.c && point(at.r, at.c, true); }
    const again = !edit && r === sel.r && c === sel.c && sel.r2 === r && sel.c2 === c;
    finish(true);
    go(r, c, e.shiftKey);
    if (e.pointerType === "touch" || e.type === "click") { if (again) begin(); return null; }
    return at => at.r && at.c && go(at.r, at.c, true);
  }
  let touched = false;
  grid.addEventListener("pointerdown", e => {
    touched = e.pointerType !== "mouse";
    if (e.button || e.target === cellBox) return;
    if (e.target === handle) {
      e.preventDefault();
      const from = box();
      let to = null;
      drag(e, ev => {
        const at = under(ev);
        if (!at?.r || !at.c) return;
        if (touched) { sel = { r: from.r1, c: from.c1, r2: at.r, c2: at.c }; mark(); return; }   // on a phone the handle picks more cells
        const down = at.r - from.r2, right = at.c - from.c2;
        to = down <= 0 && right <= 0 ? null : down >= right ? { ...from, r2: at.r } : { ...from, c2: at.c };
        sel = to ? { r: from.r1, c: from.c1, r2: to.r2, c2: to.c2 } : { r: from.r1, c: from.c1, r2: from.r2, c2: from.c2 };
        mark();
      }, () => { if (to) fill(from, to); });
      return;
    }
    if (e.target.dataset.grip) {
      e.preventDefault();
      const c = +e.target.dataset.grip, x = e.clientX, w = width(c);
      let now = w;
      drag(e, ev => { now = Math.max(40, Math.min(600, Math.round(w + ev.clientX - x))); st.widths = { ...st.widths, [colName(c)]: now }; measure(); draw(true); }, () => { if (now !== w) resize(c, now); });
      return;
    }
    if (touched) return;   // a finger may be scrolling: wait for the tap
    e.preventDefault();
    if (!(edit && wantsCell())) grid.focus({ preventScroll: true });
    const onMove = press(e);
    if (onMove) drag(e, ev => { const at = under(ev); if (at) onMove(at); });
  });
  grid.addEventListener("click", e => { if (touched && e.target !== handle && e.target !== cellBox && !e.target.dataset.grip) press(e); });
  grid.addEventListener("dblclick", e => {
    if (e.target.dataset.grip) { const c = +e.target.dataset.grip; resize(c, fitWidth(c)); }
    else if (e.target.closest(".sh-c") && !edit) begin();
  });
  grid.addEventListener("scroll", () => draw(), { passive: true });

  // --- changing cells ---
  const editable = () => { if (!canEdit) { toast(READ_ONLY); return false; } return !needName(); };
  const together = (list, how) => st.whole(list, how).catch(e => { toast(e.message, true); st.pull().catch(() => {}); });
  const step = which => { const list = st[which].pop(); if (!list) return; const at = list[0]; list.whole ? together(list, which) : st.set(list, which); go(at.r, at.c); };
  function clear() { if (editable()) st.set(filled(box()).map(x => ({ ...x, v: "" }))); }
  function restyle(change) {   // whole rows and columns: only down to the last filled row
    if (!editable()) return;
    const b = box(), u = st.used();
    if (b.r2 === SHEET_ROWS) b.r2 = Math.max(b.r1, u.r);
    if (b.c2 >= cols) b.c2 = Math.max(b.c1, u.c);
    const list = cellsIn(b).map(x => {
      const s = { ...st.style(x.r, x.c), ...change };
      for (const k of Object.keys(s)) if (!s[k]) delete s[k];
      return { ...x, s };
    });
    if (list.length > 20000) return toast("Pick fewer cells to format at once.", true);
    st.set(list);
  }
  const toggle = k => restyle({ [k]: st.style(sel.r, sel.c)[k] ? 0 : 1 });
  const align = a => restyle({ al: st.style(sel.r, sel.c).al === a ? "" : a });
  function fill(from, to) {
    if (!editable()) return;
    const down = to.r2 > from.r2, out = [];
    const size = down ? from.r2 - from.r1 + 1 : from.c2 - from.c1 + 1, lines = down ? [from.c1, from.c2] : [from.r1, from.r2];
    for (let line = lines[0]; line <= lines[1]; line++) {
      const at = i => down ? { r: from.r1 + i, c: line } : { r: line, c: from.c1 + i };
      const src = Array.from({ length: size }, (_, i) => at(i)), nums = src.map(x => toNumber(st.raw(x.r, x.c)));
      const gap = size > 1 && nums.every(n => n !== null && Math.abs(n) < 1e15) ? nums[1] - nums[0] : null;
      const series = gap !== null && nums.every((n, i) => !i || Math.abs(n - nums[i - 1] - gap) < 1e-9);   // 1, 2 goes on as 3, 4
      for (let i = size; i < (down ? to.r2 - from.r1 : to.c2 - from.c1) + 1; i++) {
        const x = at(i), y = src[i % size];
        out.push({ ...x, v: series ? plainNumber(nums[0] + gap * i) : shiftRefs(st.raw(y.r, y.c), x.r - y.r, x.c - y.c), s: { ...st.style(y.r, y.c) } });
      }
    }
    st.set(out);
  }
  function fillDown() { const b = box(); if (b.r2 > b.r1) fill({ ...b, r2: b.r1 }, { ...b, r2: b.r2 === SHEET_ROWS ? Math.max(b.r1, st.used().r) : b.r2 }); else toast("Pick the cell to copy and the ones below it first."); }
  function sort(dir) {
    if (!editable()) return;
    let b = box();
    const u = st.used(), first = st.freeze ? 2 : 1;
    if (b.r1 === b.r2 || b.r2 === SHEET_ROWS) b = { r1: first, r2: u.r, c1: 1, c2: u.c };   // the whole table, unless a block is picked
    if (b.r2 <= b.r1 || !(sel.c >= b.c1 && sel.c <= b.c2)) return toast("Pick a cell in the column to sort by.");
    const list = [];
    for (let r = b.r1; r <= b.r2; r++) list.push({ r, v: st.value(r, sel.c) });
    const kind = v => v == null ? 3 : v instanceof SheetError ? 2 : typeof v === "number" ? 0 : 1;
    list.sort((x, y) => {   // empty cells last, both ways
      const a = kind(x.v), z = kind(y.v);
      if (a === 3 || z === 3) return a - z;
      return dir * (a !== z ? a - z : a === 0 ? x.v - y.v : a === 1 ? String(x.v).localeCompare(String(y.v), undefined, { numeric: true, sensitivity: "base" }) : 0);
    });
    const out = [];
    list.forEach((x, i) => { for (let c = b.c1; c <= b.c2; c++) out.push({ r: b.r1 + i, c, v: shiftRefs(st.raw(x.r, c), b.r1 + i - x.r, 0), s: st.style(x.r, c) }); });
    together(out);
  }
  function autoSum(fn) {
    let r = sel.r - 1;
    while (r > 0 && typeof st.value(r, sel.c) === "number") r--;
    const text = "=" + fn + "(" + (r < sel.r - 1 && /^(SUM|AVERAGE|COUNT|MIN|MAX)$/.test(fn) ? cellName(r + 1, sel.c) + ":" + cellName(sel.r - 1, sel.c) + ")" : fn === "TODAY" ? ")" : "");
    if (begin(text)) editor().focus();
  }
  async function shape(op, axis, side) {
    if (!editable()) return;
    finish(true);
    const b = box(), from = axis === "row" ? b.r1 : b.c1, to = axis === "row" ? b.r2 : b.c2, count = to - from + 1;
    const layout = st.layout;   // before the question: the rows may move while it is open
    if (count > 200) return toast(`Pick up to 200 ${axis === "row" ? "rows" : "columns"} at a time.`, true);
    const lines = axis === "row" ? { r1: from, r2: to, c1: 1, c2: SHEET_COLS } : { r1: 1, r2: SHEET_ROWS, c1: from, c2: to };
    const n = op === "delete" ? filled(lines).length : 0, label = x => axis === "row" ? x : colName(x);
    if (n && !await ask(`Delete ${axis === "row" ? "row" : "column"}${count > 1 ? "s" : ""} ${label(from)}${count > 1 ? " to " + label(to) : ""}?`,
      `${n} filled ${n === 1 ? "cell goes" : "cells go"} with ${count > 1 ? "them" : "it"}. Undo doesn't bring them back; the old version stays in the Git history.`, "Delete")) return;
    try {
      await st.change("/api/sheet/shape", { op, axis, at: side === "after" ? to + 1 : from, count, layout });
      if (op === "insert") axis === "row" ? go(side === "after" ? to + 1 : from, sel.c) : go(sel.r, side === "after" ? to + 1 : from);
      else go(Math.min(sel.r, from === b.r1 ? b.r1 : sel.r), b.c1);
    } catch (e) { toast(e.message, true); st.pull().catch(() => {}); }
    grid.focus({ preventScroll: true });
  }
  async function setup(change) {
    if (!editable()) { redraw(); return; }
    try { await st.change("/api/sheet/setup", change); } catch (e) { toast(e.message, true); st.pull().catch(() => {}); return; }
    if (change.title && sheetView?.st === st && await reloadState()) { drawNav(); updateBadges(st.title); }
  }
  const resize = (c, w) => setup({ widths: { [colName(c)]: Math.max(40, Math.min(600, w)) } });
  function fitWidth(c) {
    const pen = document.createElement("canvas").getContext("2d");
    pen.font = getComputedStyle(grid).font;
    return Math.ceil(Math.max(40, ...filled({ r1: 1, r2: SHEET_ROWS, c1: c, c2: c }).map(x => pen.measureText(st.show(x.r, x.c)).width + 20)));
  }

  // --- copy and paste ---
  function copyText() {
    const b = box(), u = st.used();
    b.r2 = Math.max(b.r1, Math.min(b.r2, b.r2 === SHEET_ROWS ? u.r : b.r2)); b.c2 = Math.max(b.c1, Math.min(b.c2, b.c2 >= cols ? u.c : b.c2));
    const out = [];
    for (let r = b.r1; r <= b.r2; r++) { const line = []; for (let c = b.c1; c <= b.c2; c++) line.push(quoteCell(st.show(r, c), "\t")); out.push(line.join("\t")); }
    clip = { text: out.join("\n"), b, cells: cellsIn(b).map(x => ({ dr: x.r - b.r1, dc: x.c - b.c1, v: st.raw(x.r, x.c), s: st.style(x.r, x.c) })), cut: false };
    return clip.text;
  }
  const inGrid = () => document.activeElement === grid;
  function clipboard(e) {
    if (!inGrid()) return;
    e.preventDefault();
    if (e.type === "paste") return paste(e.clipboardData.getData("text/plain"));
    if (e.type === "cut" && !editable()) return;
    e.clipboardData.setData("text/plain", copyText());
    if (e.type === "cut") { clip.cut = true; st.set(cellsIn(clip.b).map(x => ({ ...x, v: "", s: {} }))); }
  }
  function paste(text) {
    if ((!text && clip?.text !== "") || !editable()) return;
    const b = box(), own = clip && clip.text === text.replace(/\r\n?/g, "\n") ? clip : null;
    let block;   // [{dr, dc, v, s?}]
    if (own) block = own.cells;
    else block = parseTable(text, "\t").flatMap((line, dr) => line.map((v, dc) => ({ dr, dc, v: v.slice(0, 5000) })));
    const hgt = Math.max(...block.map(x => x.dr)) + 1, wid = Math.max(...block.map(x => x.dc)) + 1;
    // A selection that is a multiple of the copied block is filled with copies of it.
    const times = (have, size, whole) => !whole && have % size === 0 ? have / size : 1;
    const tr = times(b.r2 - b.r1 + 1, hgt, b.r2 === SHEET_ROWS), tc = times(b.c2 - b.c1 + 1, wid, b.c2 >= SHEET_COLS), out = [];
    if (block.length * tr * tc > 40000) return toast("That's too much to paste at once. Import it as a CSV file into a new sheet.", true);
    let cutOff = false;
    for (let i = 0; i < tr; i++) for (let j = 0; j < tc; j++) for (const x of block) {
      const r = b.r1 + i * hgt + x.dr, c = b.c1 + j * wid + x.dc;
      if (r > SHEET_ROWS || c > SHEET_COLS) { cutOff = true; continue; }
      out.push({ r, c, v: own && !own.cut ? shiftRefs(x.v, r - own.b.r1 - x.dr, c - own.b.c1 - x.dc) : x.v, ...(own ? { s: { ...x.s } } : {}) });
    }
    st.set(out);
    sel = { r: b.r1, c: b.c1, r2: clampR(b.r1 + hgt * tr - 1), c2: clampC(b.c1 + wid * tc - 1) };
    redraw();
    if (cutOff) toast("Part of it didn't fit in the sheet and was left out.", true);
  }

  // --- keys ---
  grid.addEventListener("keydown", e => {
    if (e.target !== grid || e.isComposing) return;
    const mod = e.metaKey || e.ctrlKey, k = e.key, by = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[k];
    const did = fn => { e.preventDefault(); fn(); };
    if (by) return did(() => mod ? jump(...by, e.shiftKey) : move(...by, e.shiftKey));
    if (mod) {
      const lower = k.toLowerCase();
      if (lower === "z") did(() => canEdit && step(e.shiftKey ? "redo" : "undo"));
      else if (lower === "y") did(() => canEdit && step("redo"));
      else if (lower === "b") did(() => toggle("b"));
      else if (lower === "i") did(() => toggle("i"));
      else if (lower === "d") did(fillDown);
      else if (lower === "a") did(() => { const u = st.used(); sel = { r: 1, c: 1, r2: Math.max(1, u.r), c2: Math.max(1, u.c) }; mark(); });
      else if (k === "Home") did(() => go(1, 1));
      else if (k === "End") did(() => { const u = st.used(); go(u.r, u.c); });
      return;
    }
    if (k === "Tab") did(() => move(0, e.shiftKey ? -1 : 1));
    else if (k === "Enter" || k === "F2") did(() => begin());
    else if (k === "Backspace" || k === "Delete") did(clear);
    else if (k === "Home") did(() => go(sel.r, 1, e.shiftKey));
    else if (k === "End") did(() => go(sel.r, Math.max(1, st.used().c), e.shiftKey));
    else if (k === "PageDown" || k === "PageUp") did(() => move((k === "PageDown" ? 1 : -1) * Math.max(1, Math.floor((grid.clientHeight - hh) / rh) - 1), 0, e.shiftKey));
    else if (k === "Escape") did(() => { e.stopPropagation(); go(sel.r, sel.c); toolbar.querySelector("button:not(:disabled)")?.focus(); });   // the way out for keyboard users
    else if ((k.length === 1 || k === "Process" || k === "Dead") && !e.altKey | /[^\x00-\x7f]/.test(k)) { if (!begin("")) e.preventDefault(); else edit.quick = true; }   // the key itself lands in the open cell
  });
  nameBox.addEventListener("keydown", e => {
    if (e.key === "Escape") { grid.focus(); return; }
    if (e.key !== "Enter") return;
    e.preventDefault();
    const m = /^\s*([A-Z]{1,2})([1-9]\d{0,3})(?:\s*:\s*([A-Z]{1,2})([1-9]\d{0,3}))?\s*$/i.exec(western(nameBox.value));
    if (!m || colNum(m[1]) > SHEET_COLS || +m[2] > SHEET_ROWS) return toast(`Type a cell from A1 to ${cellName(SHEET_ROWS, SHEET_COLS)}, or a range like A1:C9.`, true);
    grid.focus({ preventScroll: true });
    go(+m[2], colNum(m[1]));
    if (m[3]) { sel.r2 = clampR(+m[4]); sel.c2 = clampC(colNum(m[3])); mark(); }
  });
  nameBox.addEventListener("focus", () => nameBox.select());

  // --- toolbar ---
  const act = (ic, label, run) => h("button", { type: "button", class: "tb", title: label, "aria-label": label, onclick: () => { run(); if (!edit) grid.focus({ preventScroll: true }); } }, icon(ic));
  const undoBtn = act("undo", `Undo (${keyHint("Z")})`, () => step("undo")), redoBtn = act("redo", "Redo", () => step("redo"));
  const toggles = { b: act("bold", `Bold (${keyHint("B")})`, () => toggle("b")), i: act("italic", `Italic (${keyHint("I")})`, () => toggle("i")),
    all: act("alignLeft", "Align left", () => align("l")), alc: act("alignCenter", "Align center", () => align("c")), alr: act("alignRight", "Align right", () => align("r")) };
  const after = run => () => { run(); if (!edit) grid.focus({ preventScroll: true }); };
  const cur = () => st.style(sel.r, sel.c);
  const plural = (n, one) => n === 1 ? "1 " + one : n + " " + one + "s";
  const toolbar = h("div", { class: "sh-tools", role: "toolbar", "aria-label": "Sheet tools" },
    undoBtn, redoBtn, h("span", { class: "sh-gap" }), toggles.b, toggles.i,
    sheetMenu("Fill color", "palette", () => FILLS.map(([v, label]) => ({ label, cls: "sh-fill bg-" + (v || "none"), on: (cur().bg || "") === v, run: after(() => restyle({ bg: v })) }))),
    toggles.all, toggles.alc, toggles.alr,
    sheetMenu("Number format", "number", () => FORMATS.map(([v, label]) => ({ label, on: (cur().nf || "") === v, run: after(() => restyle({ nf: v })) }))),
    h("span", { class: "sh-gap" }),
    sheetMenu("Functions", "sigma", () => FUNCTIONS.map(([fn, label, eg]) => ({ label, note: eg, run: () => autoSum(fn) })), "text"),
    sheetMenu("Sort", "sort", () => [{ label: `Column ${colName(sel.c)}, A to Z`, note: "small to large", run: after(() => sort(1)) }, { label: `Column ${colName(sel.c)}, Z to A`, note: "large to small", run: after(() => sort(-1)) }], "text"),
    sheetMenu("Rows and columns", "table", () => {
      const b = box(), nr = b.r2 - b.r1 + 1, nc = b.c2 - b.c1 + 1, wholeR = nr > 200, wholeC = b.c2 >= SHEET_COLS;
      return [
        ...(wholeR ? [] : [{ label: `Insert ${plural(nr, "row")} above`, run: () => shape("insert", "row") }, { label: `Insert ${plural(nr, "row")} below`, run: () => shape("insert", "row", "after") }, { label: `Delete ${plural(nr, "row")}`, run: () => shape("delete", "row") }]),
        ...(wholeC ? [] : [{ label: `Insert ${plural(nc, "column")} left`, run: () => shape("insert", "col") }, { label: `Insert ${plural(nc, "column")} right`, run: () => shape("insert", "col", "after") }, { label: `Delete ${plural(nc, "column")}`, run: () => shape("delete", "col") }]),
        null, { label: "Fill down", note: keyHint("D"), run: after(fillDown) },
        { label: "Wider column", run: after(() => resize(sel.c, width(sel.c) + 40)) }, { label: "Narrower column", run: after(() => resize(sel.c, width(sel.c) - 40)) },
        { label: "Fit column to text", run: after(() => resize(sel.c, fitWidth(sel.c))) },
        { label: "Keep the first row in view", on: !!st.freeze, run: after(() => setup({ freeze: !st.freeze })) }];
    }, "text"));

  function download() {
    const u = st.used(), out = [];
    for (let r = 1; r <= u.r; r++) { const line = []; for (let c = 1; c <= u.c; c++) line.push('"' + csvSafe(st.show(r, c)).replace(/"/g, '""') + '"'); out.push(line.join(",")); }
    const url = URL.createObjectURL(new Blob(["\ufeff" + out.join("\r\n") + "\r\n"], { type: "text/csv;charset=utf-8" }));   // the mark makes Excel read Arabic right
    h("a", { href: url, download: name + ".csv" }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  const options = h("div", { id: "doc-options", popover: "auto" }, h("bdi", {}, "sheets/" + name + ".json"),
    h("button", { class: "btn", onclick: () => { options.hidePopover(); download(); } }, "Download as CSV"),
    canEdit ? h("button", { class: "btn write", onclick: () => { options.hidePopover(); rename(); } }, "Rename") : null);
  function rename() {
    const inp = countText(h("input", { value: st.title, "aria-label": "New name" }), 60), close = () => { form.remove(); grid.focus(); };
    const form = h("form", { class: "edit-bar sh-rename", onsubmit: async e => { e.preventDefault(); const title = inp.value.trim(); if (title) { close(); await setup({ title }); } } },
      h("span", {}, "New name"), inp, h("button", { class: "btn primary" }, "Rename"), h("button", { type: "button", class: "btn", onclick: close }, "Cancel"));
    $(".sh-rename")?.remove();
    el.prepend(form); inp.focus(); inp.select();
  }

  const el = h("div", { class: "sheet" }, canEdit ? toolbar : null, problem, h("div", { class: "sh-line" }, nameBox, bar, openLink), grid, stats,
    h("p", { id: "sh-help", class: "sr-only" }, "Arrow keys move. Enter edits. Escape leaves the sheet for the toolbar."));
  sheetView = { id, st, el, clipboard, typing: () => el.isConnected && !!edit && editor().value !== edit.was, leave() { finish(true); st.save(); st.changed = () => {}; sheetView = null; if (!st.unsaved() && !st.lost) sheetStates.delete(id); } };
  frame(st.title, "", el, h("span", { class: "btn-row" }, status, h("button", { class: "btn", popovertarget: "doc-options", "aria-label": "Sheet options" }, icon("more")), options));
  updateBadges(st.title);
  st.changed = redraw;
  if (canEdit && toolbar.lastElementChild) overflowCue(toolbar);
  redraw();
  new ResizeObserver(() => { if (el.isConnected) { measure(); draw(true); placeEditor(); } }).observe(grid);
  const row = +new URLSearchParams(location.search).get("row");
  if (row) go(row, 1);
  if (!phoneWidth()) grid.focus({ preventScroll: true });
}

function viewNewSheet() {
  const current = viewGuard(), proj = P;
  const file = h("input", { type: "file", accept: ".csv,.tsv,.txt,text/csv", name: "file" });
  const title = countText(h("input", { name: "title", required: true, placeholder: "e.g. Budget" }), 60);
  file.addEventListener("change", () => { if (file.files[0] && !title.value) title.value = file.files[0].name.replace(/\.\w+$/, "").slice(0, 60); });
  const f = h("form", { class: "form-card", onsubmit: async e => {
    e.preventDefault(); if (needName()) return;
    const go = f.querySelector(".primary");
    go.disabled = true;
    try {
      let rows;
      if (file.files[0]) {
        if (file.files[0].size > 3e6) throw new Error("This file is too big. The limit is 3 MB.");
        let text;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(await file.files[0].arrayBuffer()); }
        catch { throw new Error("Couldn't read this file. In Excel or Google Sheets, save it as CSV (UTF-8) and try again."); }
        if (text.includes("\0")) throw new Error("This isn't a CSV file. In Excel or Google Sheets, save it as CSV (UTF-8) and try again.");
        rows = parseTable(text);
      }
      const s = await api("/api/sheets", { title: title.value, rows }, proj);
      if (!current() || !(await reloadState())) return;
      location.hash = R("sheet/" + s.name);
    } catch (err) { toast(err.message, true); }
    finally { go.disabled = false; }
  } },
    h("label", {}, "Name", title),
    h("label", {}, "Start from a CSV file (optional)", file),
    h("p", { class: "muted" }, "Excel and Google Sheets can save a table as CSV. Formats and formulas don't come along, only the values."),
    h("div", { class: "form-actions" }, h("button", { class: "btn primary" }, "Create sheet"), h("a", { class: "btn", href: R("home") }, "Cancel")));
  frame("New sheet in " + S.project.name, "", scroll(page("narrow", f)));
  title.focus();
}
