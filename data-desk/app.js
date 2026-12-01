// Data Desk v0 — see README.md.
// Flow: drop CSVs -> profile (plain JS) -> question -> Claude answers with page tools -> report to a Claude Doc.
// Every value from a file, from Claude or from the store is set as text, never markup.
"use strict";

const DOCS = "Claude Docs";
const CHUNK_ROWS = 1000, CHUNK_MAX_BYTES = 240 * 1024, DOC_MAX_BYTES = 31500;
const BLANKS = new Set(["", "na", "n/a", "null", "none", "nan", "-", "--", "?"]);
const $ = id => document.getElementById(id);

let sample = null, db = null, mcp = null;
let datasets = [];          // {id, name, cols[], rows[][], prof, sent}
let joins = [];             // join candidates
let answers = [];           // in-page Claude answers
let feed = [];              // analyses docs from the store
const picked = new Set();   // report selection ids
let askCtl = null, lastMarkdown = "";

// ---------- DOM helper (values always become text nodes) ----------
function h(tag, attrs = {}, ...kids){
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})){
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else if (k === "checked") el.checked = !!v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
function status(id, msg, err = false){ const s = $(id); s.textContent = msg || ""; s.classList.toggle("err", !!err); }
const rid = () => Math.random().toString(36).slice(2, 7);
const slug = s => String(s).toLowerCase().replace(/\.[a-z]+$/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "data";
const fmt = n => n == null || Number.isNaN(n) ? "—" : Math.abs(n) >= 1e6 || (Math.abs(n) < 0.01 && n !== 0) ? n.toPrecision(3) : (Math.round(n * 100) / 100).toLocaleString("en-GB");
const pct = x => (x * 100 < 1 && x > 0) ? "<1%" : Math.round(x * 100) + "%";
const bytes = s => new TextEncoder().encode(s).length;
function setStep(name){
  const order = ["data", "understand", "question", "analyse", "report"];
  const n = order.indexOf(name);
  for (const li of $("steps").children) li.classList.toggle("on", order.indexOf(li.dataset.step) <= n);
}

// ---------- error copy, branched by code ----------
function explainSample(e){
  switch (e && e.code){
    case "not_granted": case "sampling_disabled": case "not_declared": case "capability_disabled": case "capability_removed":
      return "Claude isn't available to this page for you, so questions can't be answered here. The profile still works.";
    case "tools_unavailable": return "This view can't run page tools, so Claude can't compute answers here. Open the page on claude.ai or in the Claude app.";
    case "rate_limited": return e.reason === "usage_limit" ? "You've reached your Claude usage limit. Try again later." : "Too many Claude calls at once. Wait a moment, then ask again.";
    case "invalid_json": return "Claude's reply wasn't in the expected format. Try again.";
    case "refused": return "Claude declined this question. Rephrase it.";
    case "prompt_too_large": return "The profile is too large to send. Drop some files or columns and try again.";
    case "empty_completion": return "Claude returned nothing. Ask a narrower question.";
    case "session_expired": return "Sign in to claude.ai again.";
    case "cancelled": return "Stopped.";
    default: return "Claude call failed: " + ((e && e.message) || "no detail") + ". Try again.";
  }
}
const SAMPLE_OFF = new Set(["not_granted", "sampling_disabled", "not_declared", "capability_disabled", "capability_removed", "tools_unavailable"]);
function explainDb(e){
  switch (e && e.code){
    case "quota_exceeded": return "The page's storage is full (" + ((e && e.message) || "cap reached") + "). Delete old datasets first.";
    case "invalid_argument": return "You can't save to this page (read-only access), or a chunk was too large.";
    case "resource_exhausted": return "Saving too fast. Wait a few seconds and try again.";
    case "revoked": return "Access to this page's data was withdrawn.";
    case "not_granted": case "capability_disabled": case "capability_removed": return "Storage isn't available in this view.";
    default: return "Couldn't reach the page's storage: " + ((e && e.message) || "unavailable") + ".";
  }
}
function explainDocs(e){
  const c = e && e.code;
  const sc = e && e.result && e.result.structuredContent;
  if (c === "tool_error" && sc && sc.created === false) return "No document was created. Reason: " + String(sc.reason || "unknown") + ".";
  switch (c){
    case "approval_required": return "Creating the document needs your approval. claude.ai asks when the page is open there. Press Create again to be asked.";
    case "needs_reauth": return "Claude Docs needs reconnecting. Reconnect it in claude.ai Settings → Connectors.";
    case "server_not_connected": return "Claude Docs isn't connected. Add it in claude.ai Settings → Connectors.";
    case "selection_required": return "You have more than one Claude Docs connector. Choose one when claude.ai asks.";
    case "not_in_manifest": return "Claude Docs isn't allowed for this page. Allow it from the page's Permissions menu.";
    case "blocked_by_policy": return "Your organization blocks creating Claude Docs from pages.";
    case "self_only": return "The report broke a Claude Docs limit (title or size). Pick fewer analyses.";
    case "not_granted": case "capability_disabled": case "capability_removed": return "Connectors aren't available in this view. Open the page on claude.ai or in the Claude app.";
    case "cancelled": return "Stopped. The document may still have been created; check Claude Docs.";
    case "tool_error": case "server_unavailable": case "upstream_error": default:
      return "Claude Docs didn't confirm. The document may exist anyway; check Claude Docs before pressing Create again.";
  }
}

// ---------- CSV parsing ----------
function detectDelimiter(text){
  const line = text.slice(0, 4000).split(/\r?\n/)[0] || "";
  let best = ",", bestN = -1;
  for (const d of [",", ";", "\t", "|"]){
    let n = 0, q = false;
    for (const ch of line){ if (ch === '"') q = !q; else if (!q && ch === d) n++; }
    if (n > bestN){ best = d; bestN = n; }
  }
  return best;
}
function parseCSV(text){
  text = text.replace(/^﻿/, "");
  const d = detectDelimiter(text), out = [];
  let row = [], f = "", q = false;
  for (let i = 0; i < text.length; i++){
    const c = text[i];
    if (q){
      if (c === '"'){ if (text[i + 1] === '"'){ f += '"'; i++; } else q = false; }
      else f += c;
    } else if (c === '"' && f === "") q = true;
    else if (c === d){ row.push(f); f = ""; }
    else if (c === "\n" || c === "\r"){
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(f); f = ""; out.push(row); row = [];
    } else f += c;
  }
  if (f !== "" || row.length){ row.push(f); out.push(row); }
  while (out.length && out[out.length - 1].every(x => x.trim() === "")) out.pop();
  if (!out.length) throw new Error("the file is empty");
  const seen = new Map();
  const cols = out[0].map((c, i) => {
    let n = c.trim() || "column_" + (i + 1);
    const k = n.toLowerCase();
    if (seen.has(k)){ seen.set(k, seen.get(k) + 1); n += "_" + seen.get(k); } else seen.set(k, 1);
    return n;
  });
  let ragged = 0;
  const rows = [];
  for (let r = 1; r < out.length; r++){
    const raw = out[r];
    if (raw.length === 1 && raw[0].trim() === "") continue;
    if (raw.length !== cols.length) ragged++;
    const x = raw.slice(0, cols.length);
    while (x.length < cols.length) x.push("");
    rows.push(x);
  }
  return {cols, rows, ragged, delimiter: d};
}

// ---------- typed values ----------
const isBlank = v => BLANKS.has(String(v).trim().toLowerCase());
function toNum(v){
  let s = String(v).trim().replace(/^[£$€]/, "").replace(/%$/, "");
  if (/^[-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?([eE][-+]?\d+)?$/.test(s) || /^[-+]?\.\d+$/.test(s)) return Number(s.replace(/,/g, ""));
  return NaN;
}
function toDate(v){
  const s = String(v).trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(s);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);  // read as day/month/year
  if (m && +m[2] <= 12 && +m[1] <= 31) return Date.UTC(+m[3], +m[2] - 1, +m[1]);
  return NaN;
}
const BOOLS = new Set(["true", "false", "yes", "no", "y", "n", "t", "f"]);
const isoDay = t => new Date(t).toISOString().slice(0, 10);

// ---------- profiling (no Claude) ----------
function quantile(sorted, p){ if (!sorted.length) return NaN; const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i); return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo); }
function profileColumn(rows, ci, name){
  const n = rows.length, vals = [];
  let blanks = 0;
  for (const r of rows){ const v = r[ci]; if (isBlank(v)) blanks++; else vals.push(String(v).trim()); }
  const counts = new Map();
  for (const v of vals) counts.set(v, (counts.get(v) || 0) + 1);
  const nb = vals.length;
  let numOK = 0, intOK = 0, dateOK = 0, boolOK = 0;
  const nums = [], dates = [];
  for (const v of vals){
    const x = toNum(v); if (!Number.isNaN(x)){ numOK++; nums.push(x); if (Number.isInteger(x)) intOK++; }
    const t = toDate(v); if (!Number.isNaN(t)){ dateOK++; dates.push(t); }
    if (BOOLS.has(v.toLowerCase())) boolOK++;
  }
  let type = "empty", share = 0;
  if (nb){
    if (boolOK / nb >= 0.95){ type = "boolean"; share = boolOK / nb; }
    else if (dateOK / nb >= 0.95 && dateOK >= numOK){ type = "date"; share = dateOK / nb; }
    else if (numOK / nb >= 0.95){ type = intOK === numOK ? "integer" : "number"; share = numOK / nb; }
    else { type = "text"; share = 1; }
  }
  const mixed = type === "text" && nb >= 10 && Math.max(numOK, dateOK) / nb >= 0.6 ? Math.max(numOK, dateOK) / nb : 0;
  const p = {name, type, blanks, blankShare: n ? blanks / n : 0, distinct: counts.size, nonBlank: nb, mixed, typedShare: share};
  p.top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([value, count]) => ({value, count}));
  if (type === "integer" || type === "number"){
    const s = nums.slice().sort((a, b) => a - b);
    const q1 = quantile(s, 0.25), q3 = quantile(s, 0.75), iqr = q3 - q1;
    const lo = q1 - 1.5 * iqr, hi = q3 + 1.5 * iqr;
    const out = iqr > 0 ? nums.filter(x => x < lo || x > hi) : [];
    Object.assign(p, {min: s[0], max: s[s.length - 1], mean: nums.reduce((a, b) => a + b, 0) / nums.length, median: quantile(s, 0.5), q1, q3,
      outliers: {count: out.length, low: lo, high: hi, examples: [...new Set(out)].sort((a, b) => Math.abs(b) - Math.abs(a)).slice(0, 3)}});
    p.hist = histogram(nums, s[0], s[s.length - 1]);
  } else if (type === "date"){
    const s = dates.slice().sort((a, b) => a - b);
    p.min = s[0]; p.max = s[s.length - 1];
    p.hist = histogram(dates, p.min, p.max);
  }
  return p;
}
function histogram(xs, min, max, bins = 12){
  if (!(max > min)) return {min, max, counts: [xs.length]};
  const counts = new Array(bins).fill(0), w = (max - min) / bins;
  for (const x of xs) counts[Math.min(bins - 1, Math.floor((x - min) / w))]++;
  return {min, max, counts};
}
function profileDataset(ds){
  const cols = ds.cols.map((c, i) => profileColumn(ds.rows, i, c));
  const n = ds.rows.length;
  // duplicate rows
  const seen = new Map(); let dupes = 0; const dupExamples = [];
  ds.rows.forEach((r, i) => { const k = r.join("\u0001"); if (seen.has(k)){ dupes++; if (dupExamples.length < 3) dupExamples.push([seen.get(k) + 2, i + 2]); } else seen.set(k, i); });
  // likely key: fully filled and unique (or unique once exact duplicate rows go); prefer id-like names
  const idLike = c => /(^|_|\b)(id|key|code|ref|no|number)(\b|_|$)/i.test(c.name);
  const pickKey = list => list.find(idLike) || list[0] || null;
  let key = pickKey(cols.filter(c => n > 0 && c.blanks === 0 && c.distinct === n)), keyAfterDedupe = false;
  if (!key && dupes){ key = pickKey(cols.filter(c => c.blanks === 0 && c.distinct === n - dupes)); keyAfterDedupe = !!key; }
  return {rows: n, cols, key: key && key.name, keyAfterDedupe, dupes, dupExamples, ragged: ds.ragged};
}
function qualityFlags(ds){
  const p = ds.prof, f = [];
  if (!p.rows) f.push({lvl: "bad", text: "No data rows under the header."});
  if (p.key && p.keyAfterDedupe) f.push({lvl: "warn", text: `Likely key column: ${p.key}, unique only once the exact duplicate rows are removed.`});
  else if (p.key) f.push({lvl: "ok", text: `Likely key column: ${p.key} (filled and unique on every row).`});
  else f.push({lvl: "warn", text: "No column is filled and unique on every row, so there's no obvious key."});
  if (p.dupes) f.push({lvl: "warn", text: `${p.dupes} exact duplicate row${p.dupes > 1 ? "s" : ""} (e.g. file lines ${p.dupExamples.map(x => x.join(" and ")).join("; ")}).`});
  if (p.ragged) f.push({lvl: "warn", text: `${p.ragged} row${p.ragged > 1 ? "s have" : " has"} a different number of fields from the header; padded or cut to fit.`});
  for (const c of p.cols){
    if (c.type === "empty") f.push({lvl: "bad", text: `${c.name} is empty on every row.`});
    else if (c.blankShare >= 0.2) f.push({lvl: "warn", text: `${c.name} is blank on ${pct(c.blankShare)} of rows.`});
    if (c.mixed) f.push({lvl: "warn", text: `${c.name} looks mostly numeric or date (${pct(c.mixed)}) but has text mixed in, so it's treated as text.`});
    if (c.outliers && c.outliers.count) f.push({lvl: "warn", text: `${c.name}: ${c.outliers.count} value${c.outliers.count > 1 ? "s" : ""} outside 1.5×IQR (${fmt(c.outliers.low)} to ${fmt(c.outliers.high)}), e.g. ${c.outliers.examples.map(fmt).join(", ")}.`});
  }
  return f;
}
function findJoins(){
  const res = [];
  for (let i = 0; i < datasets.length; i++) for (let j = i + 1; j < datasets.length; j++){
    const A = datasets[i], B = datasets[j];
    for (const [ai, a] of A.prof.cols.entries()) for (const [bi, b] of B.prof.cols.entries()){
      if (a.distinct < 2 || b.distinct < 2 || a.type === "number" || b.type === "number" || a.type === "boolean" || b.type === "boolean") continue;
      const sameName = a.name.toLowerCase() === b.name.toLowerCase();
      if (!sameName && a.type !== b.type) continue;
      const setB = new Set(B.rows.map(r => r[bi].trim()).filter(v => !isBlank(v)));
      const setA = new Set(A.rows.map(r => r[ai].trim()).filter(v => !isBlank(v)));
      const aMatch = A.rows.filter(r => setB.has(r[ai].trim())).length;
      const bMatch = B.rows.filter(r => setA.has(r[bi].trim())).length;
      const share = Math.max(A.rows.length ? aMatch / A.rows.length : 0, B.rows.length ? bMatch / B.rows.length : 0);
      if (share >= 0.3 || (sameName && aMatch)) res.push({left: A.name, leftCol: a.name, right: B.name, rightCol: b.name, aMatch, aRows: A.rows.length, bMatch, bRows: B.rows.length, share, sameName});
    }
  }
  return res.sort((x, y) => (y.sameName - x.sameName) || (y.share - x.share)).slice(0, 6);
}

// ---------- loading ----------
async function loadFiles(files){
  const list = [...files].filter(f => /\.(csv|tsv|txt)$/i.test(f.name) || /csv|text/.test(f.type));
  if (!list.length){ status("loadStatus", "Those weren't CSV files. Drop .csv or .tsv files.", true); return; }
  status("loadStatus", "Reading " + list.length + " file" + (list.length > 1 ? "s" : "") + "…");
  const out = [];
  for (const f of list){
    if (f.size > 60 * 1024 * 1024){ status("loadStatus", f.name + " is over 60 MB; this page works in memory, so split it first.", true); return; }
    try { out.push({name: f.name, text: await f.text()}); }
    catch (e){ status("loadStatus", "Couldn't read " + f.name + ".", true); return; }
  }
  ingest(out);
}
function ingest(files){
  const next = [];
  for (const f of files){
    try {
      const p = parseCSV(f.text);
      const ds = {id: slug(f.name) + "-" + rid(), name: f.name, cols: p.cols, rows: p.rows, ragged: p.ragged, delimiter: p.delimiter, sent: false};
      ds.prof = profileDataset(ds);
      next.push(ds);
    } catch (e){ status("loadStatus", "Couldn't parse " + f.name + ": " + e.message + ".", true); return; }
  }
  datasets = next; joins = findJoins(); answers = []; picked.clear();
  status("loadStatus", "");
  $("landing").hidden = true;
  for (const id of ["understand", "question", "analyse", "report"]) $(id).hidden = false;
  setStep("question");
  const intent = $("intent").value.trim();
  $("ask").value = intent;
  renderProfiles(); renderJoins(); renderAnswers(); renderShare(); renderFeed(); renderPicks();
  suggestQuestions();
}

// ---------- synthetic example (generated, no real data) ----------
function exampleFiles(){
  let s = 20261125;
  const rnd = () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const pick = a => a[Math.floor(rnd() * a.length)];
  const regions = ["North", "South", "East", "West", "Scotland"], segs = ["Retail", "Wholesale", "Online"];
  const cust = [["customer_id", "segment", "region", "signup_date"]];
  for (let i = 1; i <= 40; i++) cust.push(["C" + String(i).padStart(3, "0"), pick(segs), pick(regions), `2025-${String(1 + Math.floor(rnd() * 12)).padStart(2, "0")}-${String(1 + Math.floor(rnd() * 28)).padStart(2, "0")}`]);
  const prods = [["Widget A", 12.5], ["Widget B", 18], ["Gadget", 42], ["Service plan", 120]];
  const ord = [["order_id", "order_date", "customer_id", "product", "quantity", "unit_price", "revenue", "discount_pct", "returned"]];
  for (let i = 1; i <= 160; i++){
    const [p, price] = pick(prods);
    const q = i === 77 ? 500 : 1 + Math.floor(rnd() * 8);
    const cid = rnd() < 0.04 ? "C099" : "C" + String(1 + Math.floor(rnd() * 40)).padStart(3, "0");
    const disc = rnd() < 0.15 ? "" : String(pick([0, 0, 5, 10, 15]));
    ord.push(["O-" + (1000 + i), `2026-${String(1 + Math.floor(rnd() * 10)).padStart(2, "0")}-${String(1 + Math.floor(rnd() * 28)).padStart(2, "0")}`, cid, p, String(q), price.toFixed(2), (q * price * (1 - (+disc || 0) / 100)).toFixed(2), disc, rnd() < 0.08 ? "yes" : "no"]);
  }
  ord.push(ord[12].slice(), ord[40].slice()); // two exact duplicates
  const csv = rows => rows.map(r => r.map(v => /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v).join(",")).join("\n");
  return [{name: "example-orders.csv", text: csv(ord)}, {name: "example-customers.csv", text: csv(cust)}];
}

// ---------- profile rendering ----------
function histEl(hg, isDate){
  const max = Math.max(...hg.counts, 1), w = (hg.max - hg.min) / hg.counts.length;
  const lab = x => isDate ? isoDay(x) : fmt(x);
  return h("div", {class: "hist", role: "img", "aria-label": "Distribution from " + lab(hg.min) + " to " + lab(hg.max)},
    hg.counts.map((c, i) => { const b = h("i", {title: `${lab(hg.min + i * w)} to ${lab(hg.min + (i + 1) * w)}: ${c} rows`}); b.style.height = Math.max(4, (c / max) * 100) + "%"; if (!c) b.style.opacity = ".25"; return b; }));
}
function topsEl(c){
  const max = c.top.length ? c.top[0].count : 1;
  return h("div", {class: "tops"}, c.top.map(t => {
    const bar = h("em"); bar.style.width = Math.max(4, (t.count / max) * 100) + "%";
    return h("div", {}, h("span", {title: t.value}, t.value), h("span", {}, bar), h("small", {}, t.count));
  }));
}
function rangeText(c){
  if (c.type === "integer" || c.type === "number") return `${fmt(c.min)} – ${fmt(c.max)}\nmedian ${fmt(c.median)}, mean ${fmt(c.mean)}`;
  if (c.type === "date") return `${isoDay(c.min)} – ${isoDay(c.max)}`;
  return "";
}
function renderProfiles(){
  const root = $("profiles"); root.replaceChildren();
  for (const ds of datasets){
    const p = ds.prof;
    const table = h("table", {},
      h("thead", {}, h("tr", {}, ["Column", "Type", "Blank", "Distinct", "Range", "Shape / top values"].map(t => h("th", {}, t)))),
      h("tbody", {}, p.cols.map(c => h("tr", {},
        h("td", {class: "colname"}, c.name),
        h("td", {}, h("span", {class: "type" + (c.name === p.key ? " key" : "")}, c.name === p.key ? c.type + " · key" : c.type)),
        h("td", {class: "num"}, pct(c.blankShare)),
        h("td", {class: "num"}, c.distinct.toLocaleString("en-GB")),
        h("td", {class: "small", style: "white-space:pre-line;min-width:130px"}, rangeText(c)),
        h("td", {}, c.hist ? histEl(c.hist, c.type === "date") : c.top.length ? topsEl(c) : h("span", {class: "muted"}, "—"))))));
    root.append(h("div", {class: "panel", style: "margin-bottom:12px"},
      h("div", {class: "row spread"}, h("h3", {}, ds.name), h("span", {class: "mono muted"}, "delimiter " + JSON.stringify(ds.delimiter || ","))),
      h("div", {class: "facts"},
        h("div", {class: "fact"}, h("b", {}, p.rows.toLocaleString("en-GB")), h("span", {}, "rows")),
        h("div", {class: "fact"}, h("b", {}, p.cols.length), h("span", {}, "columns")),
        h("div", {class: "fact"}, h("b", {}, p.dupes), h("span", {}, "duplicate rows")),
        h("div", {class: "fact"}, h("b", {}, p.key || "none"), h("span", {}, "likely key"))),
      h("ul", {class: "flags"}, qualityFlags(ds).map(f => h("li", {class: f.lvl}, f.text))),
      h("div", {class: "scroll"}, table)));
  }
}
function renderJoins(){
  const root = $("joins"); root.replaceChildren();
  if (datasets.length < 2) return;
  root.append(h("div", {class: "panel"}, h("h3", {}, "How the files connect"),
    joins.length ? h("div", {class: "scroll"}, h("table", {},
      h("thead", {}, h("tr", {}, ["Left column", "Right column", "Left rows matched", "Right rows matched"].map(t => h("th", {}, t)))),
      h("tbody", {}, joins.map(j => h("tr", {},
        h("td", {class: "colname"}, j.left + " · " + j.leftCol),
        h("td", {class: "colname"}, j.right + " · " + j.rightCol),
        h("td", {class: "num"}, `${j.aMatch} / ${j.aRows} (${pct(j.aRows ? j.aMatch / j.aRows : 0)})`),
        h("td", {class: "num"}, `${j.bMatch} / ${j.bRows} (${pct(j.bRows ? j.bMatch / j.bRows : 0)})`))))))
      : h("p", {class: "empty"}, "No column in one file shares enough values with a column in another to join on.")));
}

// ---------- compact profile for Claude (no raw rows; top values only) ----------
function profileForClaude(){
  return {
    datasets: datasets.map(ds => ({name: ds.name, rows: ds.prof.rows, key: ds.prof.key, duplicate_rows: ds.prof.dupes,
      columns: ds.prof.cols.map(c => {
        const o = {name: c.name, type: c.type, blank: pct(c.blankShare), distinct: c.distinct};
        if (c.min != null) Object.assign(o, c.type === "date" ? {min: isoDay(c.min), max: isoDay(c.max)} : {min: c.min, max: c.max, median: c.median});
        if (c.type === "text" || c.type === "boolean") o.top = c.top.slice(0, c.distinct <= 5 ? 5 : 3).map(t => `${t.value.slice(0, 40)} (${t.count})`);
        if (c.outliers && c.outliers.count) o.outliers = c.outliers.count;
        return o;
      })})),
    joins: joins.map(j => `${j.left}.${j.leftCol} = ${j.right}.${j.rightCol} (${j.aMatch}/${j.aRows} left rows match)`),
  };
}

// ---------- suggested questions (quick tier, profile only) ----------
async function suggestQuestions(){
  const root = $("suggest");
  if (!sample){ root.replaceChildren(h("span", {class: "muted small"}, "Claude isn't available here, so no suggestions. You can still read the profile.")); return; }
  root.replaceChildren(h("span", {class: "muted small"}, "Thinking of questions…"));
  try {
    const qs = await sample.json(
      "You help a non-technical business owner explore CSV files. From this profile (no raw rows), suggest 4 specific questions " +
      "a person would want answered that can be computed with filters, group-bys and top-N over these columns. Mention real column names. " +
      'Reply with only a JSON array of 4 strings, e.g. ["Which product has the highest total revenue?"].\n\nPROFILE:\n' + JSON.stringify(profileForClaude()),
      {modelTier: "quick"});
    const list = (Array.isArray(qs) ? qs : []).map(String).filter(Boolean).slice(0, 5);
    root.replaceChildren(...(list.length ? list.map(q => h("button", {class: "chip", onclick: () => { $("ask").value = q; ask(); }}, q)) : [h("span", {class: "muted small"}, "No suggestions came back.")]));
  } catch (e){
    root.replaceChildren(h("span", {class: "muted small"}, explainSample(e)));
    if (e && e.code === "invalid_json") root.append(h("button", {class: "link", onclick: suggestQuestions}, "Try again"));
  }
}

// ---------- page tools over in-memory rows ----------
function findDs(name){
  const n = String(name || "").toLowerCase();
  const ds = datasets.find(d => d.name.toLowerCase() === n) || datasets.find(d => d.name.toLowerCase().replace(/\.[a-z]+$/, "") === n) || (datasets.length === 1 ? datasets[0] : null);
  if (!ds) throw new Error(`Unknown dataset "${name}". Use one of: ${datasets.map(d => d.name).join(", ")}`);
  return ds;
}
// Build a view: {cols, rows, types}. Optional join adds the right file's columns as "<right column>" (or "right.<col>" on a clash), first match only.
function view(input){
  const ds = findDs(input.dataset);
  let cols = ds.cols.slice(), rows = ds.rows, types = ds.prof.cols.map(c => c.type);
  const j = input.join;
  if (j && j.dataset){
    const R = findDs(j.dataset);
    const lc = colIdx(cols, j.left_on), rc = colIdx(R.cols, j.right_on);
    const idx = new Map();
    R.rows.forEach(r => { const k = r[rc].trim(); if (!idx.has(k)) idx.set(k, r); });
    const extra = R.cols.map(c => cols.some(x => x.toLowerCase() === c.toLowerCase()) ? "right." + c : c);
    const blank = R.cols.map(() => "");
    rows = rows.map(r => r.concat(idx.get(r[lc].trim()) || blank));
    cols = cols.concat(extra); types = types.concat(R.prof.cols.map(c => c.type));
  }
  if (Array.isArray(input.where) && input.where.length){
    const conds = input.where.map(w => ({i: colIdx(cols, w.column), op: String(w.op || "=").toLowerCase(), value: w.value}));
    rows = rows.filter(r => conds.every(c => test(r[c.i], c.op, c.value, types[c.i])));
  }
  return {ds, cols, rows, types};
}
function colIdx(cols, name){
  const n = String(name || "").toLowerCase(), i = cols.findIndex(c => c.toLowerCase() === n);
  if (i < 0) throw new Error(`Unknown column "${name}". Columns: ${cols.join(", ")}`);
  return i;
}
function cmpVal(v, type){ if (type === "date") return toDate(v); if (type === "integer" || type === "number") return toNum(v); return NaN; }
function test(v, op, target, type){
  if (op === "is_blank" || op === "empty") return isBlank(v);
  if (op === "not_blank" || op === "not_empty") return !isBlank(v);
  const s = String(v).trim(), sl = s.toLowerCase();
  if (op === "in") return (Array.isArray(target) ? target : [target]).map(x => String(x).toLowerCase()).includes(sl);
  if (op === "contains") return sl.includes(String(target).toLowerCase());
  const a = cmpVal(s, type), b = type === "date" ? toDate(target) : toNum(target);
  const numeric = !Number.isNaN(a) && !Number.isNaN(b);
  const c = numeric ? a - b : sl.localeCompare(String(target).toLowerCase());
  switch (op){
    case "=": case "==": return numeric ? c === 0 : sl === String(target).toLowerCase();
    case "!=": return numeric ? c !== 0 : sl !== String(target).toLowerCase();
    case ">": return c > 0; case ">=": return c >= 0; case "<": return c < 0; case "<=": return c <= 0;
    default: throw new Error(`Unknown op "${op}". Use = != > >= < <= contains in is_blank not_blank`);
  }
}
const asObj = (cols, r, keep) => Object.fromEntries((keep || cols.map((_, i) => i)).map(i => [cols[i], r[i]]));
function aggregate(vals, agg){
  if (agg === "count") return vals.length;
  if (agg === "distinct") return new Set(vals.filter(v => !isBlank(v))).size;
  const xs = vals.map(toNum).filter(x => !Number.isNaN(x));
  if (!xs.length) return null;
  switch (agg){
    case "sum": return round(xs.reduce((a, b) => a + b, 0));
    case "mean": return round(xs.reduce((a, b) => a + b, 0) / xs.length);
    case "median": return round(quantile(xs.slice().sort((a, b) => a - b), 0.5));
    case "min": return Math.min(...xs);
    case "max": return Math.max(...xs);
    default: throw new Error(`Unknown agg "${agg}". Use count sum mean median min max distinct`);
  }
}
const round = x => Math.round(x * 1e4) / 1e4;
const WHERE = {type: "array", description: "Optional row filters, all must hold.", items: {type: "object", properties: {column: {type: "string"}, op: {type: "string", enum: ["=", "!=", ">", ">=", "<", "<=", "contains", "in", "is_blank", "not_blank"]}, value: {}}, required: ["column", "op"]}};
const JOIN = {type: "object", description: "Optional: attach the first matching row of another file.", properties: {dataset: {type: "string"}, left_on: {type: "string"}, right_on: {type: "string"}}, required: ["dataset", "left_on", "right_on"]};
const TOOLS = [
  {name: "describe", description: "Summary statistics for one column (type, blanks, distinct, min, max, mean, median, top values), after optional filters. Returns an object.",
    inputSchema: {type: "object", properties: {dataset: {type: "string"}, column: {type: "string"}, where: WHERE, join: JOIN}, required: ["dataset", "column"]},
    run(i){ const v = view(i), ci = colIdx(v.cols, i.column); const p = profileColumn(v.rows, ci, v.cols[ci]);
      const o = {rows: v.rows.length, column: p.name, type: p.type, blank: p.blanks, distinct: p.distinct};
      if (p.min != null) Object.assign(o, p.type === "date" ? {min: isoDay(p.min), max: isoDay(p.max)} : {min: p.min, max: p.max, mean: round(p.mean), median: round(p.median), sum: round(v.rows.map(r => toNum(r[ci])).filter(x => !Number.isNaN(x)).reduce((a, b) => a + b, 0))});
      o.top = p.top; return o; }},
  {name: "group_by", description: "Group rows by one or more columns and aggregate (count, sum, mean, median, min, max, distinct) a column. Returns up to `limit` groups sorted by value. Use join to group by a column from another file.",
    inputSchema: {type: "object", properties: {dataset: {type: "string"}, by: {type: "array", items: {type: "string"}}, agg: {type: "string", enum: ["count", "sum", "mean", "median", "min", "max", "distinct"]}, column: {type: "string", description: "Column to aggregate; not needed for count."}, where: WHERE, join: JOIN, sort: {type: "string", enum: ["desc", "asc"]}, limit: {type: "integer"}}, required: ["dataset", "by", "agg"]},
    run(i){ const v = view(i), by = (Array.isArray(i.by) ? i.by : [i.by]).map(c => colIdx(v.cols, c)); const agg = String(i.agg || "count");
      const vi = agg === "count" ? -1 : colIdx(v.cols, i.column);
      const groups = new Map();
      for (const r of v.rows){ const k = JSON.stringify(by.map(b => r[b].trim())); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(vi < 0 ? "" : r[vi]); }
      let out = [...groups.entries()].map(([k, vals]) => { const key = JSON.parse(k); const o = {}; by.forEach((b, j) => { o[v.cols[b]] = key[j]; }); o[agg === "count" ? "count" : `${agg}(${v.cols[vi]})`] = aggregate(vals, agg); o.rows = vals.length; return o; });
      const vk = agg === "count" ? "count" : `${agg}(${v.cols[vi]})`, dir = i.sort === "asc" ? 1 : -1;
      out.sort((a, b) => ((a[vk] ?? -Infinity) - (b[vk] ?? -Infinity)) * dir);
      const lim = Math.min(Math.max(1, +i.limit || 25), 50);
      return {rows_in: v.rows.length, groups: out.length, shown: Math.min(lim, out.length), table: out.slice(0, lim)}; }},
  {name: "filter", description: "Count the rows matching filters and return the first few (max 20) with chosen columns.",
    inputSchema: {type: "object", properties: {dataset: {type: "string"}, where: WHERE, join: JOIN, columns: {type: "array", items: {type: "string"}}, limit: {type: "integer"}}, required: ["dataset"]},
    run(i){ const v = view(i), keep = Array.isArray(i.columns) && i.columns.length ? i.columns.map(c => colIdx(v.cols, c)) : null;
      const lim = Math.min(Math.max(1, +i.limit || 10), 20);
      return {total: findDs(i.dataset).rows.length, matched: v.rows.length, shown: Math.min(lim, v.rows.length), table: v.rows.slice(0, lim).map(r => asObj(v.cols, r, keep))}; }},
  {name: "top_n", description: "The n rows with the highest (or lowest) value in a column, after optional filters. Returns the rows with chosen columns.",
    inputSchema: {type: "object", properties: {dataset: {type: "string"}, column: {type: "string"}, n: {type: "integer"}, order: {type: "string", enum: ["desc", "asc"]}, where: WHERE, join: JOIN, columns: {type: "array", items: {type: "string"}}}, required: ["dataset", "column"]},
    run(i){ const v = view(i), ci = colIdx(v.cols, i.column), t = v.types[ci], dir = i.order === "asc" ? 1 : -1;
      const keep = Array.isArray(i.columns) && i.columns.length ? [...new Set([ci, ...i.columns.map(c => colIdx(v.cols, c))])] : null;
      const key = r => { const x = cmpVal(r[ci], t); return Number.isNaN(x) ? null : x; };
      const rows = v.rows.filter(r => key(r) != null).sort((a, b) => (key(a) - key(b)) * dir);
      const n = Math.min(Math.max(1, +i.n || 5), 25);
      return {matched: v.rows.length, ranked: rows.length, table: rows.slice(0, n).map(r => asObj(v.cols, r, keep))}; }},
];

// ---------- ask Claude ----------
async function ask(){
  const q = $("ask").value.trim();
  if (!q){ status("askStatus", "Type a question first.", true); return; }
  if (!sample){ status("askStatus", "Claude isn't available to this page here. Open it on claude.ai or in the Claude app.", true); return; }
  askCtl && askCtl.abort();
  askCtl = new AbortController();
  const a = {id: "p" + rid(), question: q, text: "", ops: [], state: "thinking", at: new Date().toISOString()};
  answers.unshift(a); renderAnswers(); setStep("analyse");
  $("askBtn").disabled = true; $("stopBtn").hidden = false; status("askStatus", "Thinking… (first call asks you to allow Claude)");
  const tools = TOOLS.map(t => ({name: t.name, description: t.description, inputSchema: t.inputSchema,
    execute: input => {
      const op = {n: a.ops.length + 1, tool: t.name, input};
      try { op.output = t.run(input || {}); }
      catch (e){ op.error = e.message; a.ops.push(op); renderAnswer(a); throw e; }
      a.ops.push(op); renderAnswer(a); status("askStatus", `Ran ${a.ops.length} operation${a.ops.length > 1 ? "s" : ""}…`);
      return op.output;
    }}));
  const prompt =
    "You answer questions about the CSV files loaded in this page. You see only a profile; the rows stay in the page. " +
    "Compute every number you state by calling the tools (describe, group_by, filter, top_n); never estimate or invent figures. " +
    "Operations are numbered in the order you call them, starting at 1. After the tools, answer in plain English for a business owner, " +
    "at most 150 words, no Markdown tables, and cite the operation behind each figure like [op 2]. Say plainly if the data can't answer it, " +
    "and mention any data-quality issue from the profile that affects the answer.\n\nPROFILE:\n" + JSON.stringify(profileForClaude()) + "\n\nQUESTION:\n" + q;
  try {
    const r = await sample(prompt, {tools, signal: askCtl.signal, onText: ({text}) => { a.text = text; a.state = "writing"; renderAnswer(a); }});
    a.text = r.text.replace(/\s*\bnull\s*$/, ""); a.state = r.truncated ? "truncated" : "done"; status("askStatus", "");
    picked.add(a.id);
  } catch (e){
    a.text = e.text || ""; a.state = e.code === "cancelled" ? "stopped" : "failed"; a.error = explainSample(e);
    status("askStatus", explainSample(e), e.code !== "cancelled");
    if (SAMPLE_OFF.has(e.code)){ sample = null; $("askBtn").disabled = true; }
  } finally {
    if (sample) $("askBtn").disabled = false;
    $("stopBtn").hidden = true; renderAnswer(a); renderPicks();
  }
}

function tableEl(rows){
  if (!Array.isArray(rows) || !rows.length) return h("p", {class: "muted small"}, "No rows.");
  const cols = [...new Set(rows.flatMap(r => Object.keys(r || {})))];
  return h("div", {class: "scroll"}, h("table", {}, h("thead", {}, h("tr", {}, cols.map(c => h("th", {}, c)))),
    h("tbody", {}, rows.map(r => h("tr", {}, cols.map(c => { const v = r[c]; return h("td", {class: typeof v === "number" ? "num" : ""}, v == null ? "" : typeof v === "object" ? JSON.stringify(v) : v); }))))));
}
function opEl(op){
  const out = op.output || {};
  const facts = Object.entries(out).filter(([k, v]) => k !== "table" && k !== "top" && (typeof v !== "object" || v === null));
  return h("div", {class: "op"},
    h("div", {class: "row"}, h("span", {class: "badge"}, "op " + op.n), h("b", {class: "mono"}, op.tool)),
    h("pre", {}, JSON.stringify(op.input, null, 1)),
    op.error ? h("p", {class: "small", style: "color:var(--bad)"}, "Error: " + op.error) : null,
    facts.length ? h("p", {class: "small mono"}, facts.map(([k, v]) => `${k}: ${v}`).join(" · ")) : null,
    out.table ? tableEl(out.table) : out.top ? tableEl(out.top) : null);
}
const cards = new Map();
function renderAnswer(a){
  const card = cards.get(a.id); if (!card) return renderAnswers();
  const label = {thinking: "Thinking…", writing: "Writing…", done: "", truncated: "Cut short. Ask for less at a time.", stopped: "Stopped.", failed: a.error || "Failed."}[a.state];
  card.replaceChildren(
    h("p", {class: "q"}, a.question),
    a.text ? h("p", {class: "txt"}, a.text) : null,
    label ? h("p", {class: "small " + (a.state === "failed" ? "" : "muted"), style: a.state === "failed" ? "color:var(--bad)" : ""}, label) : null,
    a.ops.length ? h("details", {open: a.state !== "done" ? true : false}, h("summary", {}, `${a.ops.length} operation${a.ops.length > 1 ? "s" : ""} and the numbers they returned`), a.ops.map(opEl)) : null);
}
function renderAnswers(){
  const root = $("answers"); root.replaceChildren(); cards.clear();
  if (!answers.length){ root.append(h("p", {class: "empty"}, "Ask a question above. Each answer lists the operations it ran and the numbers it used.")); return; }
  for (const a of answers){ const c = h("div", {class: "answer"}); cards.set(a.id, c); root.append(c); renderAnswer(a); }
}

// ---------- Claude Code channel: datasets/<id>/chunks + analyses feed ----------
function renderShare(){
  const root = $("share"); root.replaceChildren();
  if (!db){ root.append(h("p", {class: "empty"}, "The page's store isn't available in this view, so Claude Code can't be reached from here.")); return; }
  for (const ds of datasets){
    root.append(h("div", {class: "row spread", style: "padding:6px 0;border-bottom:1px solid var(--line)"},
      h("div", {}, h("b", {}, ds.name), " ", h("span", {class: "muted small"}, ds.sent ? "in store as " : "not sent"), ds.sent ? h("span", {class: "mono"}, ds.id) : null),
      ds.sent ? h("button", {onclick: () => copy(`Data Desk dataset ${ds.id}: read datasets/${ds.id} and its chunks, analyse with pandas, write the result to analyses/<id>.`)}, "Copy note for Claude Code")
        : h("button", {onclick: e => sendDataset(ds, e.currentTarget)}, "Send to Claude Code")));
  }
}
async function copy(text){
  try { await navigator.clipboard.writeText(text); status("shareStatus", "Copied. Paste it into a Claude Code session."); }
  catch { status("shareStatus", "Couldn't copy. The note is: " + text); }
}
async function sendDataset(ds, btn){
  btn.disabled = true;
  const meta = {name: ds.name, columns: ds.cols, types: ds.prof.cols.map(c => c.type), rowCount: ds.rows.length, key: ds.prof.key, duplicateRows: ds.prof.dupes, createdAt: new Date().toISOString(), chunkCount: 0, complete: false};
  try {
    await db.doc(`datasets/${ds.id}`).set(meta);
    let i = 0, n = 0;
    while (i < ds.rows.length){
      let size = CHUNK_ROWS, body;
      for (;;){ body = {i: n, start: i, rows: ds.rows.slice(i, i + size)}; if (bytes(JSON.stringify(body)) <= CHUNK_MAX_BYTES || size <= 10) break; size = Math.floor(size / 2); }
      await db.doc(`datasets/${ds.id}/chunks/${String(n).padStart(5, "0")}`).set(body);
      i += body.rows.length; n++;
      status("shareStatus", `Sending ${ds.name}: ${i.toLocaleString("en-GB")} of ${ds.rows.length.toLocaleString("en-GB")} rows…`);
    }
    await db.doc(`datasets/${ds.id}`).update({chunkCount: n, complete: true});
    ds.sent = true; status("shareStatus", `${ds.name} is in the store as ${ds.id} (${n} chunk${n === 1 ? "" : "s"}).`);
  } catch (e){ status("shareStatus", explainDb(e), true); btn.disabled = false; }
  renderShare();
}
let feedTimer = null, unsubFeed = null;
function watchFeed(){
  if (!db || unsubFeed) return;
  feedTimer = setTimeout(() => status("shareStatus", "The analyses feed can't be reached yet. It will appear when the store answers."), 10000);
  unsubFeed = db.collection("analyses").orderBy("at", "desc").limit(50).onSnapshot(snap => {
    if (!snap.metadata.fromCache){ clearTimeout(feedTimer); if (/can't be reached/.test($("shareStatus").textContent)) status("shareStatus", ""); }
    feed = snap.docs.map(d => ({id: d.id, ...d.data()}));
    renderFeed(); renderPicks();
  }, e => { clearTimeout(feedTimer); status("shareStatus", explainDb(e), true); unsubFeed = null; });
}
function feedTable(t){
  if (!t || !Array.isArray(t.columns) || !Array.isArray(t.rows)) return null;
  return tableEl(t.rows.slice(0, 50).map(r => Object.fromEntries(t.columns.map((c, i) => [String(c), Array.isArray(r) ? r[i] : r && r[c]]))));
}
function renderFeed(){
  const root = $("feed"); if (!root) return; root.replaceChildren();
  if (!db) return;
  if (!feed.length){ root.append(h("p", {class: "empty"}, "No analyses from Claude Code yet. Send a file above, then ask a Claude Code session to analyse it.")); return; }
  for (const a of feed){
    root.append(h("div", {class: "answer"},
      h("div", {class: "row spread"}, h("h3", {}, String(a.title || a.id)), h("span", {class: "row"}, h("span", {class: "badge cc"}, String(a.by || "unknown")), h("span", {class: "mono muted"}, String(a.at || "").replace("T", " ").slice(0, 16)))),
      a.question ? h("p", {class: "q"}, String(a.question)) : null,
      a.dataset ? h("p", {class: "small muted"}, "Dataset: " + String(a.dataset)) : null,
      a.method ? h("p", {class: "txt"}, String(a.method)) : null,
      feedTable(a.table),
      a.code ? h("details", {}, h("summary", {}, "Code"), h("pre", {}, String(a.code))) : null,
      a.chart ? h("p", {class: "small muted"}, "Includes a chart spec; charts aren't drawn in v0.") : null));
  }
}

// ---------- report ----------
function renderPicks(){
  const root = $("picks"); root.replaceChildren();
  const items = [...answers.filter(a => a.state === "done" || a.state === "truncated").map(a => ({id: a.id, label: a.question, src: "page"})),
                 ...feed.map(a => ({id: a.id, label: String(a.title || a.id), src: String(a.by || "store")}))];
  if (!items.length){ root.append(h("p", {class: "empty"}, "No analyses yet. The report would hold the profile and data-quality caveats only.")); return; }
  for (const it of items){
    const id = "pick-" + it.id;
    root.append(h("label", {class: "pick", for: id},
      h("input", {type: "checkbox", id, checked: picked.has(it.id), onchange: e => { e.target.checked ? picked.add(it.id) : picked.delete(it.id); $("createBtn").disabled = true; }}),
      h("span", {}, it.label, " ", h("span", {class: "badge"}, it.src))));
  }
}
const mdEsc = s => String(s ?? "").replace(/([\\`*_\[\]<>#|$~^])/g, "\\$1").replace(/\r?\n/g, " ");
function mdTable(rows, cols, max){
  if (!rows.length || !cols.length) return "";
  const shown = rows.slice(0, max);
  return "\n| " + cols.map(mdEsc).join(" | ") + " |\n|" + cols.map(() => " --- ").join("|") + "|\n" +
    shown.map(r => "| " + cols.map(c => mdEsc(typeof r[c] === "object" && r[c] !== null ? JSON.stringify(r[c]) : r[c])).join(" | ") + " |").join("\n") +
    (rows.length > max ? `\n\n_${rows.length - max} more rows not shown._` : "") + "\n";
}
function buildMarkdown(maxRows){
  const L = [];
  L.push(`Prepared ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC with Data Desk. Figures come from operations run over the files listed below.`, "");
  L.push("## Data", "");
  for (const ds of datasets) L.push(`- **${mdEsc(ds.name)}**: ${ds.prof.rows} rows, ${ds.prof.cols.length} columns, likely key ${ds.prof.key ? mdEsc(ds.prof.key) : "none"}`);
  if (joins.length) L.push("", "Joins found: " + joins.slice(0, 3).map(j => `${mdEsc(j.left)} · ${mdEsc(j.leftCol)} = ${mdEsc(j.right)} · ${mdEsc(j.rightCol)} (${j.aMatch} of ${j.aRows} rows match)`).join("; ") + ".");
  L.push("", "## Data-quality caveats", "");
  for (const ds of datasets){ const f = qualityFlags(ds).filter(x => x.lvl !== "ok"); L.push(`**${mdEsc(ds.name)}**`, ""); L.push(...(f.length ? f.map(x => "- " + mdEsc(x.text)) : ["- No issues found by the profile."]), ""); }
  L.push("## Findings", "");
  let any = false;
  for (const a of answers) if (picked.has(a.id) && (a.state === "done" || a.state === "truncated")){
    any = true;
    L.push(`### ${mdEsc(a.question)}`, "", mdEsc(a.text), "", "_Operations run in the page:_", "");
    for (const op of a.ops) L.push(`${op.n}. ${op.tool} ${mdEsc(JSON.stringify(op.input))}${op.error ? " (error: " + mdEsc(op.error) + ")" : ""}`);
    const last = [...a.ops].reverse().find(o => o.output && Array.isArray(o.output.table) && o.output.table.length);
    if (last && maxRows) L.push(`\nResult of op ${last.n}:`, mdTable(last.output.table, [...new Set(last.output.table.flatMap(Object.keys))], maxRows));
    L.push("");
  }
  for (const a of feed) if (picked.has(a.id)){
    any = true;
    L.push(`### ${mdEsc(a.title || a.id)}`, "");
    if (a.question) L.push(`Question: ${mdEsc(a.question)}`, "");
    if (a.method) L.push(mdEsc(a.method), "");
    L.push(`_Analysed by ${mdEsc(a.by || "unknown")}${a.at ? " at " + mdEsc(String(a.at).slice(0, 16)) : ""}._`);
    const t = a.table;
    if (maxRows && t && Array.isArray(t.columns) && Array.isArray(t.rows)) L.push(mdTable(t.rows.map(r => Object.fromEntries(t.columns.map((c, i) => [String(c), Array.isArray(r) ? r[i] : r && r[c]]))), t.columns.map(String), maxRows));
    L.push("");
  }
  if (!any) L.push("No analyses were selected.");
  return L.join("\n");
}
function reportTitle(){
  const names = datasets.map(d => d.name.replace(/\.[a-z]+$/i, "")).join(", ");
  return ("Data Desk report: " + names).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").slice(0, 190);
}
function preview(){
  let md = "";
  for (const max of [30, 10, 3, 0]){ md = buildMarkdown(max); if (bytes(md) <= DOC_MAX_BYTES) break; }
  if (bytes(md) > DOC_MAX_BYTES){ status("reportStatus", "The report is over the 32 KB Claude Docs limit even without tables. Pick fewer analyses.", true); $("createBtn").disabled = true; return; }
  lastMarkdown = md;
  $("reportPreview").textContent = "# " + reportTitle() + "\n\n" + md; $("reportPreview").hidden = false;
  $("createBtn").disabled = !mcp;
  status("reportStatus", mcp ? `Preview ready (${(bytes(md) / 1024).toFixed(1)} KB). Press Create to make the Claude Doc.` : "Connectors aren't available in this view, so the Doc can't be created here. The preview is still yours to copy.", !mcp);
  setStep("report");
}
async function createDoc(){
  if (!lastMarkdown || !mcp) return;
  const btn = $("createBtn"); btn.disabled = true; status("reportStatus", "Creating the Claude Doc… (claude.ai may ask you to allow it)");
  try {
    const r = await mcp.callTool(DOCS, "batch", {container: {kind: "project", create: {name: reportTitle(), doc: {markdown: lastMarkdown}}}, batch: []});
    let p = r && r.payload; if (p && p.content && typeof p.content === "object" && !Array.isArray(p.content)) p = p.content;
    const url = p && typeof p.url === "string" && p.url.startsWith("https://") ? p.url : null;
    const s = $("reportStatus"); s.classList.remove("err");
    s.replaceChildren(document.createTextNode("Created. "), url ? h("a", {href: url, target: "_blank", rel: "noopener"}, "Open the report") : document.createTextNode("Find it in Claude Docs."));
  } catch (e){ status("reportStatus", explainDocs(e), true); btn.disabled = false; }
}

// ---------- wiring ----------
function wire(){
  const drop = $("drop"), file = $("file");
  drop.addEventListener("click", () => file.click());
  drop.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " "){ e.preventDefault(); file.click(); } });
  file.addEventListener("change", () => { if (file.files.length) loadFiles(file.files); file.value = ""; });
  for (const ev of ["dragenter", "dragover"]) drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add("over"); });
  for (const ev of ["dragleave", "drop"]) drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove("over"); });
  drop.addEventListener("drop", e => { if (e.dataTransfer && e.dataTransfer.files.length) loadFiles(e.dataTransfer.files); });
  $("example").addEventListener("click", () => ingest(exampleFiles()));
  $("reset").addEventListener("click", () => { askCtl && askCtl.abort(); datasets = []; answers = []; picked.clear(); lastMarkdown = ""; for (const id of ["understand", "question", "analyse", "report"]) $(id).hidden = true; $("landing").hidden = false; $("reportPreview").hidden = true; $("createBtn").disabled = true; status("reportStatus", ""); setStep("data"); });
  $("askBtn").addEventListener("click", ask);
  $("ask").addEventListener("keydown", e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) ask(); });
  $("stopBtn").addEventListener("click", () => askCtl && askCtl.abort());
  $("previewBtn").addEventListener("click", preview);
  $("createBtn").addEventListener("click", createDoc);
}
async function boot(){
  wire();
  const C = window.claude;
  if (!C || typeof C.use !== "function") return;   // opened outside a Claude viewer: profile-only
  const [s, d, m] = await Promise.all(["sample", "db", "mcp"].map(n => C.use(n).catch(() => null)));
  sample = s; db = d; mcp = m;
  if (datasets.length){ renderShare(); if (!$("suggest").children.length || /isn't available/.test($("suggest").textContent)) suggestQuestions(); }
  watchFeed(); renderFeed(); renderPicks();
}
boot();
