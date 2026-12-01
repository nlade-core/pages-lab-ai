// Pipeline Studio v0 — see PIPELINE.md.
// Everything that touches the platform db goes through `store`. Connector calls go through `call()`.
"use strict";

const SHEETS = "Google Sheets", DOCS = "Claude Docs";
const PREVIEW_ROWS = 5, CLAUDE_BATCH = 20, MAX_EVENTS = 300, MAX_DECISIONS = 500;
const $ = id => document.getElementById(id);

let mcp = null, sample = null, db = null, user = null, me = null;

// ---------- tiny DOM helper (values always become text nodes) ----------
function h(tag, attrs = {}, ...kids){
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)){
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
function status(msg, err = false){ const s = $("status"); s.textContent = msg; s.classList.toggle("err", err); }
const uid = () => Math.random().toString(36).slice(2, 10);
const clone = o => JSON.parse(JSON.stringify(o));
function hash(str){ let x = 5381; for (let i = 0; i < str.length; i++) x = ((x << 5) + x + str.charCodeAt(i)) | 0; return (x >>> 0).toString(36); }
const list = s => String(s || "").split(",").map(x => x.trim()).filter(Boolean);

// ---------- store seam ----------
const store = {
  async get(path){ const s = await db.doc(path).get(); return s.exists ? s.data() : null; },
  set(path, data){ return db.doc(path).set(data); },
  update(path, data){ return db.doc(path).update(data); },
  del(path){ return db.doc(path).delete(); },
  watch(coll, next, err, q){ let r = db.collection(coll); if (q) r = q(r); return r.onSnapshot(next, err); },
};
// One write at a time per document, coalesced.
const writeQ = new Map();
function queueWrite(path, getData, delay = 600){
  const w = writeQ.get(path) || {timer: null, chain: Promise.resolve()};
  clearTimeout(w.timer);
  w.timer = setTimeout(() => { w.chain = w.chain.then(() => store.set(path, getData())).catch(e => status(explainDb(e), true)); }, delay);
  writeQ.set(path, w);
}

// ---------- error copy, branched by code ----------
function explain(e, server = SHEETS){
  const c = e && e.code;
  switch (c){
    case "needs_reauth": return `${server} needs reconnecting. Reconnect it in claude.ai Settings → Connectors.`;
    case "server_not_connected": return `${server} isn't connected. Add it in claude.ai Settings → Connectors.`;
    case "selection_required": return `You have more than one ${server} connector. Choose one when claude.ai asks.`;
    case "not_in_manifest": return `${server} isn't allowed for this page. Allow it from the page's Permissions menu.`;
    case "approval_required": return `${server} needs your approval for this page. claude.ai asks when the page is open there.`;
    case "blocked_by_policy": return `Your organization blocks this ${server} tool.`;
    case "server_unavailable": return `${server} didn't answer in time. Try again in a moment.`;
    case "server_not_found": return `${server} no longer exists upstream. Re-add the connector.`;
    case "tool_error": return `${server} refused the request: ${(e.message || "no detail").slice(0, 300)}`;
    case "cancelled": return "Stopped.";
    case "not_granted": case "capability_disabled": case "capability_removed": return "Connectors aren't available in this view. Open the page on claude.ai or in the Claude app.";
    case "rate_limited": return "Too many connector calls. Wait a few seconds.";
    default: return (e && e.message) ? `${server}: ${e.message}` : `${server} failed without a reason.`;
  }
}
function explainSample(e){
  switch (e && e.code){
    case "not_granted": case "sampling_disabled": case "not_declared": case "capability_disabled": case "capability_removed": return "Claude isn't available to this page for you. The Claude step can't run here.";
    case "rate_limited": return e.reason === "usage_limit" ? "You've reached your Claude usage limit. Try later." : "Too many Claude calls at once. Wait, then run again.";
    case "invalid_json": return "Claude's answer wasn't valid JSON. Run again, or shorten the instruction.";
    case "refused": return "Claude declined these rows. Change the instruction or the rows sent.";
    case "prompt_too_large": return "Too much text for one Claude call. Send fewer text columns.";
    case "session_expired": return "Sign in to claude.ai again.";
    case "cancelled": return "Stopped.";
    default: return "Claude call failed: " + ((e && e.message) || "no detail");
  }
}
function explainDb(e){
  switch (e && e.code){
    case "quota_exceeded": return "The page's storage is full. Delete old runs.";
    case "invalid_argument": return "You can't save here (read-only access), or the record was too large.";
    case "resource_exhausted": return "Saving too fast. Wait a moment.";
    case "revoked": return "Access to this page's data was withdrawn.";
    default: return "Couldn't save: " + ((e && e.message) || "storage unavailable");
  }
}

async function call(server, tool, input, opts){
  if (!mcp) throw {code: "not_granted", message: "no mcp"};
  const r = await mcp.callTool(server, tool, input, opts);
  return r.payload;
}
const unwrap = p => (p && typeof p === "object" && p.content && !Array.isArray(p.content) && typeof p.content === "object") ? p.content : p;
const quoteTab = t => "'" + String(t).replace(/'/g, "''") + "'";
function colLetter(n){ let s = ""; n++; while (n > 0){ const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }

// ---------- step catalogue ----------
const KINDS = {
  sheet:     {group: "source",    label: "Sheet range",        defaults: {spreadsheetId: "", range: "Sheet1!A1:Z500"}},
  csv:       {group: "source",    label: "CSV upload",         defaults: {}},
  filter:    {group: "transform", label: "Filter",             defaults: {column: "", op: "equals", value: ""}},
  map:       {group: "transform", label: "Rename / keep",      defaults: {renames: "", keep: ""}},
  dedupe:    {group: "transform", label: "Dedupe",             defaults: {columns: ""}},
  claude:    {group: "claude",    label: "Claude classify",    defaults: {instruction: "Classify each row.", labels: "", textColumns: "", outColumn: "Category", tier: "quick"}},
  review:    {group: "review",    label: "Review",             defaults: {threshold: 0.85}},
  sinkSheet: {group: "sink",      label: "Write to Sheet",     defaults: {spreadsheetId: "", tab: "", columns: ""}},
  sinkDoc:   {group: "sink",      label: "Claude Doc summary", defaults: {title: ""}},
};
const OPS = ["equals", "not equals", "contains", "not contains", "is empty", "is not empty"];

// ---------- state ----------
let pipelines = new Map();     // id -> doc
let runsList = [];             // [{id, ...doc}]
let cur = null;                // {id, def, rev, example}
let run = null;                // live run, see newRun()
let viewRun = null;            // a stored run being looked at
const csvCache = {};           // stepId -> {name, text}
const nameCache = {};
let runCtl = null;

function newRun(){
  return {id: "r-" + Date.now().toString(36) + "-" + uid().slice(0, 4), pipelineId: cur.id, pipelineName: cur.def.name || "Untitled",
    startedAt: Date.now(), by: me, status: "running", steps: {}, out: {}, source: null, decisions: {}, events: [], writes: []};
}
function runDoc(r){
  return {pipelineId: r.pipelineId, pipelineName: r.pipelineName, startedAt: r.startedAt, by: r.by, status: r.status,
    steps: r.steps, source: r.source, writes: r.writes,
    decisions: Object.fromEntries(Object.entries(r.decisions).slice(0, MAX_DECISIONS).map(([k, d]) => [k, {label: d.label, confidence: d.confidence, decision: d.decision, by: d.by || null, at: d.at || null, edited: !!d.edited}])),
    events: r.events.slice(-MAX_EVENTS)};
}
function saveRun(){ if (run && db) queueWrite("runs/" + run.id, () => runDoc(run)); }
function ev(actor, op, detail){
  const e = {at: Date.now(), actor, by: actor === "person" ? me : null, op, detail: String(detail || "").slice(0, 300)};
  if (run){ run.events.push(e); saveRun(); }
  renderLog();
}

// ---------- names ----------
async function resolveNames(ids){
  if (!user) return;
  const want = [...new Set(ids.filter(id => id && !(id in nameCache)))];
  if (!want.length) return;
  try { const ps = await user.profiles(want); for (const id of want) nameCache[id] = (ps && ps[id] && ps[id].name) || ""; renderLog(); renderRuns(); } catch {}
}
function who(id){ if (!id) return "Someone"; if (id === me) return "You"; return nameCache[id] || "Someone"; }

// ---------- table helpers ----------
function table(columns, rows){ return {columns, rows}; }
function uniqueHeaders(hdr){
  const seen = {};
  return hdr.map((x, i) => { let n = String(x ?? "").trim() || `Column ${i + 1}`; if (seen[n]){ seen[n]++; n += ` (${seen[n]})`; } else seen[n] = 1; return n; });
}
function fromValues(values){
  const [hdr = [], ...body] = values || [];
  const columns = uniqueHeaders(hdr);
  const rows = body.filter(r => r && r.some(c => String(c ?? "").trim() !== "")).map(r => Object.fromEntries(columns.map((c, i) => [c, r[i] == null ? "" : String(r[i])])));
  return table(columns, rows);
}
function parseCSV(text){
  const out = []; let row = [], f = "", q = false;
  for (let i = 0; i < text.length; i++){
    const c = text[i];
    if (q){ if (c === '"'){ if (text[i + 1] === '"'){ f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ","){ row.push(f); f = ""; }
    else if (c === "\n" || c === "\r"){ if (c === "\r" && text[i + 1] === "\n") i++; row.push(f); out.push(row); row = []; f = ""; }
    else f += c;
  }
  if (f !== "" || row.length){ row.push(f); out.push(row); }
  return out;
}
function keyed(t){
  const kc = (cur.def.keyColumn || "").trim();
  t.rows.forEach((r, i) => { Object.defineProperty(r, "_key", {value: (kc && r[kc]) ? String(r[kc]) : `row-${i + 2}`, enumerable: false, writable: true}); });
  return t;
}
function copyRows(t){ return table([...t.columns], t.rows.map(r => { const n = {...r}; Object.defineProperty(n, "_key", {value: r._key, enumerable: false, writable: true}); return n; })); }

// ---------- step runners: (step, input, ctx) -> {table, errors[], notes[]} ----------
const RUN = {
  async sheet(s){
    const c = s.config;
    if (!c.spreadsheetId) return {errors: ["Set the spreadsheet ID (the long part of the Sheet URL)."]};
    if (!c.range) return {errors: ["Set a range, e.g. Tickets!A1:G500."]};
    let p;
    try { p = unwrap(await call(SHEETS, "get_values", {spreadsheetId: c.spreadsheetId.trim(), range: c.range.trim()})); }
    catch (e){ return {errors: [explain(e, SHEETS)], fatal: true}; }
    const values = (p && p.values) || [];
    if (!values.length) return {errors: ["That range is empty."]};
    run.source = {spreadsheetId: c.spreadsheetId.trim(), range: c.range.trim(), hash: hash(JSON.stringify(values)), readAt: Date.now()};
    const t = keyed(fromValues(values));
    return {table: t, notes: [`Read ${p.range || c.range}.`]};
  },
  async csv(s){
    const f = csvCache[s.id];
    if (!f) return {errors: ["Choose a CSV file in this step first."]};
    run.source = {csv: f.name, hash: hash(f.text), readAt: Date.now()};
    return {table: keyed(fromValues(parseCSV(f.text))), notes: [`Parsed ${f.name}. CSV files stay in this browser and are never saved.`]};
  },
  async filter(s, t){
    const c = s.config;
    if (!c.column) return {errors: ["Pick a column to filter on."]};
    if (!t.columns.includes(c.column)) return {errors: [`No column named "${c.column}".`]};
    const v = String(c.value ?? "").toLowerCase();
    const test = x => { x = String(x ?? "").toLowerCase(); switch (c.op){
      case "equals": return x === v; case "not equals": return x !== v; case "contains": return x.includes(v);
      case "not contains": return !x.includes(v); case "is empty": return x.trim() === ""; case "is not empty": return x.trim() !== ""; default: return true; } };
    const o = copyRows(t); o.rows = o.rows.filter(r => test(r[c.column]));
    return {table: o, notes: [`Kept rows where ${c.column} ${c.op}${/empty/.test(c.op) ? "" : ` "${c.value}"`}.`]};
  },
  async map(s, t){
    const errors = [], o = copyRows(t);
    const pairs = String(s.config.renames || "").split("\n").map(l => l.split(/->|→/).map(x => x.trim())).filter(p => p.length === 2 && p[0] && p[1]);
    for (const [from, to] of pairs){
      if (!o.columns.includes(from)){ errors.push(`No column named "${from}" to rename.`); continue; }
      o.columns = o.columns.map(c => c === from ? to : c);
      o.rows.forEach(r => { r[to] = r[from]; if (to !== from) delete r[from]; });
    }
    const keep = list(s.config.keep);
    if (keep.length){
      const miss = keep.filter(k => !o.columns.includes(k)); if (miss.length) errors.push("Not found, skipped: " + miss.join(", "));
      o.columns = keep.filter(k => o.columns.includes(k));
      o.rows.forEach(r => { for (const k of Object.keys(r)) if (!o.columns.includes(k)) delete r[k]; });
    }
    return {table: o, errors};
  },
  async dedupe(s, t){
    const cols = list(s.config.columns).length ? list(s.config.columns) : t.columns;
    const miss = cols.filter(c => !t.columns.includes(c)); if (miss.length) return {errors: ["No column named: " + miss.join(", ")]};
    const seen = new Set(), o = copyRows(t), dropped = [];
    o.rows = o.rows.filter(r => { const k = cols.map(c => String(r[c] ?? "").trim().toLowerCase()).join("\u0001"); if (seen.has(k)){ dropped.push(r._key); return false; } seen.add(k); return true; });
    return {table: o, notes: [dropped.length ? `Dropped ${dropped.length} duplicate${dropped.length > 1 ? "s" : ""} on ${cols.join(", ")}: ${dropped.join(", ")}.` : `No duplicates on ${cols.join(", ")}.`]};
  },
  async claude(s, t, ctx){
    const c = s.config, labels = list(c.labels);
    if (!sample) return {errors: ["Claude isn't available in this view."], fatal: true};
    if (!labels.length) return {errors: ["List the allowed labels, comma-separated."]};
    const out = c.outColumn || "Category";
    const textCols = list(c.textColumns).length ? list(c.textColumns) : t.columns;
    const miss = textCols.filter(x => !t.columns.includes(x)); if (miss.length) return {errors: ["No column named: " + miss.join(", ")]};
    const o = copyRows(t);
    for (const col of [out, "Reason", "Confidence"]) if (!o.columns.includes(col)) o.columns.push(col);
    const errors = []; let done = 0;
    for (let i = 0; i < o.rows.length; i += CLAUDE_BATCH){
      if (ctx.signal.aborted) throw {code: "cancelled"};
      const chunk = o.rows.slice(i, i + CLAUDE_BATCH);
      const payload = chunk.map(r => ({key: r._key, ...Object.fromEntries(textCols.map(k => [k, String(r[k] ?? "").slice(0, 1500)]))}));
      const prompt = `${c.instruction}\n\nAllowed labels (use exactly one, spelled exactly): ${labels.join(", ")}\n\n` +
        `For each row reply with an object {"key": the row's key, "label": one allowed label, "reason": one short sentence citing the row, "confidence": a number 0-1 for how sure you are}. ` +
        `Use low confidence when the row is vague or fits several labels. Reply with only a JSON array, one object per row, same order.\n\nRows:\n${JSON.stringify(payload)}`;
      setStepState(s.id, {progress: `Claude: rows ${i + 1}–${i + chunk.length} of ${o.rows.length}`});
      let ans;
      try { ans = await sample.json(prompt, {modelTier: c.tier || "quick", signal: ctx.signal}); }
      catch (e){ if (e && e.code === "cancelled") throw e; errors.push(explainSample(e)); chunk.forEach(r => { r[out] = ""; r.Reason = "Not classified: Claude call failed."; r.Confidence = 0; }); if (["not_granted","sampling_disabled","rate_limited"].includes(e && e.code)) break; continue; }
      const byKey = new Map((Array.isArray(ans) ? ans : []).filter(a => a && typeof a === "object").map(a => [String(a.key), a]));
      for (const r of chunk){
        const a = byKey.get(r._key);
        if (!a){ r[out] = ""; r.Reason = "Claude returned nothing for this row."; r.Confidence = 0; errors.push(`${r._key}: no answer`); continue; }
        const lab = labels.find(l => l.toLowerCase() === String(a.label || "").trim().toLowerCase());
        let conf = Number(a.confidence); conf = Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0;
        if (!lab){ errors.push(`${r._key}: label "${String(a.label).slice(0, 40)}" isn't allowed`); conf = 0; }
        r[out] = lab || ""; r.Reason = String(a.reason || "").slice(0, 400); r.Confidence = Math.round(conf * 100) / 100;
        done++;
      }
    }
    ev("claude", "proposed", `${done} of ${o.rows.length} rows labelled (${c.tier || "quick"} tier)`);
    return {table: o, errors, notes: [`Added ${out}, Reason and Confidence. Nothing is written until review.`], meta: {outColumn: out, labels}};
  },
  async review(s, t, ctx){
    const cl = ctx.lastClaude;
    if (!cl) return {errors: ["Put a Claude step before the review step."]};
    const thr = Number(s.config.threshold) || 0.85;
    run.decisions = {};
    for (const r of t.rows) run.decisions[r._key] = {label: r[cl.outColumn] || "", confidence: Number(r.Confidence) || 0, reason: r.Reason || "", decision: "pending"};
    const high = t.rows.filter(r => (Number(r.Confidence) || 0) >= thr && r[cl.outColumn]).length;
    return {table: t, review: true, notes: [`${high} at or above ${thr}, ${t.rows.length - high} queued for a closer look.`]};
  },
  async sinkSheet(){ return {sink: true}; },
  async sinkDoc(){ return {sink: true}; },
};

// ---------- run ----------
function setStepState(id, patch){ if (!run) return; run.steps[id] = {...(run.steps[id] || {}), ...patch}; renderStepState(id); }

async function runPipeline(){
  if (!cur) return;
  const steps = cur.def.steps;
  if (!steps.length || KINDS[steps[0].type].group !== "source") return status("Start the pipeline with a source step (Sheet range or CSV).", true);
  viewRun = null;
  run = newRun(); runCtl = new AbortController();
  $("run").disabled = true; $("stop").hidden = false;
  ev("person", "run started", `${cur.def.name || "Untitled"} (${steps.length} steps)`);
  status("Running…");
  let t = null, lastClaude = null, halted = false;
  for (const s of steps){
    if (halted){ setStepState(s.id, {state: "skipped"}); continue; }
    const kind = KINDS[s.type];
    if (kind.group === "source" && t){ setStepState(s.id, {state: "error", errors: ["Only the first step can be a source in v0."]}); halted = true; continue; }
    const t0 = performance.now();
    setStepState(s.id, {state: "running", in: t ? t.rows.length : null, errors: [], notes: []});
    try {
      const r = await RUN[s.type](s, t, {signal: runCtl.signal, lastClaude});
      const ms = Math.round(performance.now() - t0);
      if (r.sink){ setStepState(s.id, {state: "waiting", in: t ? t.rows.length : 0, ms}); continue; }
      const errs = r.errors || [];
      if (!r.table){ setStepState(s.id, {state: "error", errors: errs, ms}); ev("page", "step failed", `${kind.label}: ${errs[0] || "no output"}`); halted = true; continue; }
      run.out[s.id] = r.table; if (r.meta && s.type === "claude") lastClaude = r.meta;
      setStepState(s.id, {state: errs.length ? "warn" : "done", out: r.table.rows.length, errors: errs.slice(0, 20), notes: r.notes || [], ms, review: !!r.review});
      ev("page", "step done", `${kind.label}: ${t ? t.rows.length : "—"} → ${r.table.rows.length} rows${errs.length ? `, ${errs.length} error${errs.length > 1 ? "s" : ""}` : ""}`);
      t = r.table;
      if (r.review){ run.reviewStep = s.id; run.reviewMeta = {...lastClaude, threshold: Number(s.config.threshold) || 0.85}; }
    } catch (e){
      const msg = e && e.code === "cancelled" ? "Stopped." : (e && e.code ? explain(e) : String(e && e.message || e));
      setStepState(s.id, {state: "error", errors: [msg]}); halted = true;
      ev("person", e && e.code === "cancelled" ? "stopped" : "step failed", `${kind.label}: ${msg}`);
    }
  }
  run.status = halted ? "halted" : (run.reviewStep ? "in review" : "done");
  saveRun();
  $("run").disabled = false; $("stop").hidden = true; runCtl = null;
  status(halted ? "Run halted. Fix the step marked in red and run again." : run.reviewStep ? "Review the proposed rows, then use a write step." : "Run finished.", halted);
  renderRail();
}

// ---------- review ----------
function decide(key, decision, label){
  const d = run && run.decisions[key]; if (!d) return;
  const prev = d.decision;
  if (label !== undefined && label !== d.label){ ev("person", "relabelled", `${key}: ${d.label || "—"} → ${label}`); d.label = label; d.edited = true; }
  if (decision && decision !== prev){ d.decision = decision; ev("person", decision, `${key}${d.label ? " as " + d.label : ""}`); }
  d.by = me; d.at = Date.now();
  saveRun(); renderRail();
}
function batchAccept(){
  if (!run || !run.reviewMeta) return;
  const thr = run.reviewMeta.threshold; let n = 0;
  for (const [k, d] of Object.entries(run.decisions)) if (d.decision === "pending" && d.label && d.confidence >= thr){ d.decision = "accepted"; d.by = me; d.at = Date.now(); n++; }
  ev("person", "batch accepted", `${n} rows at or above ${thr}`);
  saveRun(); renderRail();
}
function acceptedTable(){
  const t = run && run.out[run.reviewStep]; if (!t) return null;
  const col = run.reviewMeta.outColumn;
  const o = copyRows(t);
  o.rows = o.rows.filter(r => run.decisions[r._key] && run.decisions[r._key].decision === "accepted");
  o.rows.forEach(r => { r[col] = run.decisions[r._key].label; });
  return o;
}
function reviewCounts(){
  const c = {accepted: 0, rejected: 0, pending: 0};
  if (run) for (const d of Object.values(run.decisions)) c[d.decision]++;
  return c;
}

// ---------- sinks (only on a person's click) ----------
async function writeSheet(s){
  const st = run.steps[s.id] || {};
  if (st.busy) return;
  const acc = acceptedTable();
  if (!acc || !acc.rows.length) return setStepState(s.id, {errors: ["Accept at least one row first."]});
  const c = s.config;
  const sid = (c.spreadsheetId || (run.source && run.source.spreadsheetId) || "").trim();
  if (!sid) return setStepState(s.id, {errors: ["Set the spreadsheet ID to write to."]});
  const tab = (c.tab || "").trim() || `Pipeline ${new Date().toISOString().slice(0, 10)}`;
  const cols = list(c.columns).length ? list(c.columns).filter(x => acc.columns.includes(x)) : acc.columns;
  setStepState(s.id, {busy: true, errors: [], notes: [], state: "running", progress: "Checking the source hasn't changed…"});
  try {
    // 1. before-write re-read: has the source changed since this run read it?
    if (run.source && run.source.spreadsheetId){
      const p = unwrap(await call(SHEETS, "get_values", {spreadsheetId: run.source.spreadsheetId, range: run.source.range}, {cache: false}));
      if (hash(JSON.stringify((p && p.values) || [])) !== run.source.hash){
        ev("page", "write refused", `source ${run.source.range} changed since the run read it`);
        return setStepState(s.id, {busy: false, state: "error", errors: ["The source range changed after this run read it. Nothing was written. Run the pipeline again, then review."]});
      }
    }
    // 2. target tab must be new or empty
    setStepState(s.id, {progress: "Checking the target tab…"});
    const meta = unwrap(await call(SHEETS, "get_spreadsheet", {spreadsheetId: sid, fields: ["sheets.properties.title"]}, {cache: false}));
    const titles = ((meta && meta.sheets) || []).map(x => x.properties && x.properties.title);
    if (titles.includes(tab)){
      const p = unwrap(await call(SHEETS, "get_values", {spreadsheetId: sid, range: `${quoteTab(tab)}!A1:Z2`}, {cache: false}));
      if (p && p.values && p.values.length){
        ev("page", "write refused", `tab "${tab}" already holds data`);
        return setStepState(s.id, {busy: false, state: "error", errors: [`Tab "${tab}" already holds data. Nothing was written. Pick a new tab name.`]});
      }
    } else {
      setStepState(s.id, {progress: `Adding tab "${tab}"…`});
      await call(SHEETS, "update_spreadsheet", {spreadsheetId: sid, requests: [{addSheet: {properties: {title: tab}}}]});
      ev("person", "created tab", `"${tab}"`);
    }
    // 3. write header + accepted rows
    const values = [cols, ...acc.rows.map(r => cols.map(k => { const v = r[k]; return typeof v === "number" ? v : String(v ?? ""); }))];
    const range = `${quoteTab(tab)}!A1:${colLetter(cols.length - 1)}${values.length}`;
    setStepState(s.id, {progress: `Writing ${acc.rows.length} rows…`});
    await call(SHEETS, "update_values", {spreadsheetId: sid, range, values});
    ev("person", "wrote to Sheet", `${acc.rows.length} accepted rows to "${tab}"`);
    // 4. read back
    const back = unwrap(await call(SHEETS, "get_values", {spreadsheetId: sid, range}, {cache: false}));
    const n = ((back && back.values) || []).length - 1;
    const ok = n === acc.rows.length;
    run.writes.push({kind: "sheet", tab, rows: acc.rows.length, verified: ok, at: Date.now(), by: me});
    ev("page", ok ? "verified" : "verify mismatch", `read back ${n} rows from "${tab}"`);
    setStepState(s.id, {busy: false, state: ok ? "done" : "warn", out: acc.rows.length, notes: [`Wrote ${acc.rows.length} rows to "${tab}" and read ${n} back.`], errors: ok ? [] : ["Row count read back doesn't match. Check the tab."]});
  } catch (e){
    const amb = e && (e.code === "server_unavailable" || e.code === "upstream_error");
    ev("page", "write failed", explain(e));
    setStepState(s.id, {busy: false, state: "error", errors: [explain(e) + (amb ? " The write may have happened. Check the tab before trying again." : "")]});
  }
  saveRun();
}

async function writeDoc(s){
  const st = run.steps[s.id] || {}; if (st.busy) return;
  const acc = acceptedTable();
  if (!acc || !acc.rows.length) return setStepState(s.id, {errors: ["Accept at least one row first."]});
  const col = run.reviewMeta.outColumn;
  let name = (s.config.title || `${run.pipelineName} — run summary`).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim().slice(0, 200) || "Pipeline summary";
  const counts = {}; acc.rows.forEach(r => counts[r[col]] = (counts[r[col]] || 0) + 1);
  const rc = reviewCounts();
  const esc = x => String(x ?? "").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
  let md = `# ${esc(name)}\n\nRun started ${new Date(run.startedAt).toLocaleString()}. ${rc.accepted} rows accepted, ${rc.rejected} rejected, ${rc.pending} left pending.\n\n## Counts by ${esc(col)}\n\n| ${esc(col)} | Rows |\n|---|---|\n` +
    Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `| ${esc(k)} | ${v} |`).join("\n") + `\n\n## Accepted rows\n\n| Key | ${esc(col)} | Confidence | Reason |\n|---|---|---|---|\n`;
  const enc = new TextEncoder(); let shown = 0;
  for (const r of acc.rows){
    const line = `| ${esc(r._key)} | ${esc(r[col])} | ${r.Confidence} | ${esc(r.Reason)} |\n`;
    if (enc.encode(md + line).length > 30000) break; md += line; shown++;
  }
  if (shown < acc.rows.length) md += `\n${acc.rows.length - shown} more rows not shown (size limit).\n`;
  setStepState(s.id, {busy: true, state: "running", errors: [], progress: "Creating the Doc…"});
  try {
    const p = await call(DOCS, "batch", {container: {kind: "project", create: {name, doc: {markdown: md}}}, batch: []});
    const url = p && typeof p.url === "string" && p.url.startsWith("https://") ? p.url : null;
    run.writes.push({kind: "doc", name, at: Date.now(), by: me, url});
    ev("person", "created Doc", name);
    setStepState(s.id, {busy: false, state: "done", out: shown, notes: ["Created the Doc."], link: url});
  } catch (e){
    let msg;
    if (e && e.code === "approval_required") msg = "Creating a Doc needs your approval. claude.ai asks when the page is open there.";
    else if (e && e.code === "tool_error" && e.result && e.result.structuredContent && e.result.structuredContent.created === false) msg = "No Doc was created: " + e.result.structuredContent.reason;
    else if (e && ["tool_error", "server_unavailable", "upstream_error"].includes(e.code)) msg = "The Doc may or may not exist. Check Claude Docs before trying again.";
    else msg = explain(e, DOCS);
    ev("page", "Doc failed", msg);
    setStepState(s.id, {busy: false, state: "error", errors: [msg]});
  }
  saveRun();
}

// ---------- rendering ----------
function previewTable(t, opts = {}){
  if (!t || !t.rows.length) return h("p", {class: "empty"}, "No rows.");
  const added = new Set(opts.added || []);
  const rows = t.rows.slice(0, opts.limit || PREVIEW_ROWS);
  return h("div", {class: "tablebox"}, h("table", {},
    h("thead", {}, h("tr", {}, t.columns.map(c => h("th", {class: added.has(c) ? "added" : ""}, c)))),
    h("tbody", {}, rows.map(r => h("tr", {}, t.columns.map(c => h("td", {class: added.has(c) ? "added" : ""}, String(r[c] ?? "").slice(0, 240))))))));
}
function stateLabel(st){
  if (!st || !st.state) return h("span", {class: "pill"}, "not run");
  const m = {running: ["run", "running"], done: ["ok", "done"], warn: ["warn", "done with errors"], error: ["bad", "error"], skipped: ["", "skipped"], waiting: ["warn", "waiting for you"]}[st.state] || ["", st.state];
  return h("span", {class: "pill " + m[0]}, m[1]);
}
function field(s, key, label, opts = {}){
  const v = s.config[key] ?? "";
  const on = e => { s.config[key] = opts.number ? Number(e.target.value) : e.target.value; markDirty(); };
  let input;
  if (opts.select) input = h("select", {id: `f-${s.id}-${key}`, onchange: on}, opts.select.map(o => h("option", {value: o, selected: o === v}, o)));
  else if (opts.textarea) input = h("textarea", {id: `f-${s.id}-${key}`, class: opts.mono ? "mono" : "", placeholder: opts.placeholder || "", oninput: on}, String(v));
  else input = h("input", {id: `f-${s.id}-${key}`, class: opts.mono ? "mono" : "", type: opts.number ? "number" : "text", step: opts.step, min: opts.min, max: opts.max, placeholder: opts.placeholder || "", value: String(v), oninput: on});
  if (opts.list){ input.setAttribute("list", "cols-" + s.id); }
  return h("label", {class: opts.wide ? "wide" : ""}, label, input);
}
function inputColumns(idx){
  if (!run) return [];
  for (let i = idx - 1; i >= 0; i--){ const t = run.out[cur.def.steps[i].id]; if (t) return t.columns; }
  return [];
}
function configFor(s, idx){
  const cols = inputColumns(idx);
  const dl = h("datalist", {id: "cols-" + s.id}, cols.map(c => h("option", {value: c})));
  switch (s.type){
    case "sheet": return [field(s, "spreadsheetId", "Spreadsheet ID", {mono: true, placeholder: "from the Sheet URL"}), field(s, "range", "Range (header row first)", {mono: true, placeholder: "Tickets!A1:G500"})];
    case "csv": return [h("label", {class: "wide"}, "CSV file (header row first, stays in this browser)",
      h("input", {type: "file", id: "f-" + s.id + "-file", accept: ".csv,text/csv", onchange: async e => { const f = e.target.files[0]; if (!f) return; csvCache[s.id] = {name: f.name, text: await f.text()}; status(`Loaded ${f.name}. Press Run pipeline.`); }})),
      csvCache[s.id] ? h("p", {class: "hint"}, "Loaded: " + csvCache[s.id].name) : null];
    case "filter": return [dl, field(s, "column", "Column", {list: true, mono: true}), field(s, "op", "Keep rows where", {select: OPS}), field(s, "value", "Value", {})];
    case "map": return [dl, field(s, "renames", "Renames, one per line: Old -> New", {textarea: true, mono: true, placeholder: "Message -> Body"}), field(s, "keep", "Keep only these columns (comma list, blank = all)", {mono: true, list: true})];
    case "dedupe": return [dl, field(s, "columns", "Duplicate when these columns match (blank = all)", {mono: true, list: true})];
    case "claude": return [dl, field(s, "instruction", "Instruction", {textarea: true, wide: true}), field(s, "labels", "Allowed labels (comma list)", {}), field(s, "textColumns", "Columns Claude reads (blank = all)", {mono: true, list: true}),
      field(s, "outColumn", "Output column", {mono: true}), field(s, "tier", "Model", {select: ["quick", "default", "complex"]})];
    case "review": return [field(s, "threshold", "Batch-accept threshold (0–1)", {number: true, step: "0.05", min: "0", max: "1"})];
    case "sinkSheet": return [field(s, "spreadsheetId", "Spreadsheet ID (blank = the source Sheet)", {mono: true}), field(s, "tab", "New tab name", {placeholder: "Pipeline " + new Date().toISOString().slice(0, 10)}), field(s, "columns", "Columns to write (blank = all)", {mono: true})];
    case "sinkDoc": return [field(s, "title", "Doc title", {placeholder: "Run summary"})];
  }
  return [];
}

function reviewBlock(s){
  const t = run && run.out[s.id]; if (!t || !run.reviewMeta) return null;
  const {outColumn: col, labels, threshold: thr} = run.reviewMeta;
  const c = reviewCounts();
  const pend = Object.values(run.decisions).filter(d => d.decision === "pending" && d.label && d.confidence >= thr).length;
  const rowsOf = high => t.rows.filter(r => { const d = run.decisions[r._key]; const hi = d.label && d.confidence >= thr; return high ? hi : !hi; });
  const mk = rows => h("div", {class: "tablebox"}, h("table", {},
    h("thead", {}, h("tr", {}, h("th", {}, "Key"), h("th", {class: "added"}, "+ " + col), h("th", {class: "added"}, "+ Confidence"), h("th", {class: "added"}, "+ Reason"),
      t.columns.filter(x => ![col, "Reason", "Confidence"].includes(x)).slice(0, 4).map(x => h("th", {}, x)), h("th", {}, "Decision"))),
    h("tbody", {}, rows.map(r => {
      const d = run.decisions[r._key];
      return h("tr", {class: d.decision},
        h("td", {class: "mono"}, r._key),
        h("td", {class: "added lbl"}, h("select", {"aria-label": "Label for " + r._key, id: "lbl-" + r._key, onchange: e => decide(r._key, null, e.target.value)},
          (d.label ? [] : [h("option", {value: "", selected: true}, "—")]).concat(labels.map(l => h("option", {value: l, selected: l === d.label}, l))))),
        h("td", {class: "added"}, h("span", {class: "conf" + (d.confidence < thr ? " low" : "")}, h("i", {}, h("b", {style: `width:${Math.round(d.confidence * 100)}%`})), d.confidence.toFixed(2))),
        h("td", {class: "added"}, d.reason),
        t.columns.filter(x => ![col, "Reason", "Confidence"].includes(x)).slice(0, 4).map(x => h("td", {}, String(r[x] ?? "").slice(0, 160))),
        h("td", {}, h("div", {class: "decide"},
          h("button", {class: "acc" + (d.decision === "accepted" ? " on" : ""), disabled: !d.label, onclick: () => decide(r._key, "accepted")}, "Accept"),
          h("button", {class: "rej" + (d.decision === "rejected" ? " on" : ""), onclick: () => decide(r._key, "rejected")}, "Reject"),
          d.decision !== "pending" ? h("button", {class: "ghost", onclick: () => decide(r._key, "pending")}, "Undo") : null)));
    }))));
  const hi = rowsOf(true), lo = rowsOf(false);
  return h("div", {style: "display:flex;flex-direction:column;gap:8px"},
    h("div", {class: "review-sum"}, h("span", {class: "pill ok"}, `${c.accepted} accepted`), h("span", {class: "pill bad"}, `${c.rejected} rejected`), h("span", {class: "pill warn"}, `${c.pending} pending`),
      h("button", {class: "primary", disabled: !pend, onclick: batchAccept}, `Accept all ${pend} at ≥ ${thr}`)),
    h("h3", {}, `Ready: confidence ≥ ${thr} (${hi.length})`), hi.length ? mk(hi) : h("p", {class: "empty"}, "None."),
    h("h3", {}, `Queued: low confidence or no label (${lo.length})`), lo.length ? mk(lo) : h("p", {class: "empty"}, "None. Every row cleared the threshold."));
}

function sinkBlock(s){
  if (!run || !run.reviewStep) return h("p", {class: "hint"}, "Writes only accepted rows from a review step. Run the pipeline first.");
  const st = run.steps[s.id] || {}, c = reviewCounts();
  const label = s.type === "sinkSheet" ? `Write ${c.accepted} accepted row${c.accepted === 1 ? "" : "s"} to Sheet` : `Create Doc from ${c.accepted} accepted row${c.accepted === 1 ? "" : "s"}`;
  return h("div", {class: "foot"},
    h("button", {class: "primary", disabled: !c.accepted || st.busy, onclick: () => s.type === "sinkSheet" ? writeSheet(s) : writeDoc(s)}, label),
    c.pending ? h("span", {class: "hint"}, `${c.pending} pending and ${c.rejected} rejected rows won't be written.`) : null,
    st.link ? h("a", {href: st.link, target: "_blank", rel: "noopener"}, "Open the Doc") : null);
}

function stepCard(s, idx){
  const kind = KINDS[s.type], st = run ? (run.steps[s.id] || {}) : {};
  const t = run && run.out[s.id];
  const prevCols = idx ? inputColumns(idx) : [];
  const added = t ? t.columns.filter(c => !prevCols.includes(c)) : [];
  const steps = cur.def.steps;
  const body = [
    h("div", {class: "card-head"},
      h("span", {class: "kind"}, kind.group), h("span", {class: "title"}, kind.label),
      h("span", {class: "counts", id: "cnt-" + s.id}, countText(st)),
      stateLabel(st),
      h("button", {class: "ghost", title: "Move up", "aria-label": "Move step up", disabled: idx === 0, onclick: () => moveStep(idx, -1)}, "↑"),
      h("button", {class: "ghost", title: "Move down", "aria-label": "Move step down", disabled: idx === steps.length - 1, onclick: () => moveStep(idx, 1)}, "↓"),
      h("button", {class: "ghost danger", title: "Remove step", "aria-label": "Remove step", onclick: () => removeStep(idx)}, "✕")),
    h("div", {class: "cfg"}, configFor(s, idx)),
    st.progress && st.state === "running" ? h("p", {class: "hint", id: "prog-" + s.id}, st.progress) : null,
    st.errors && st.errors.length ? h("ul", {class: "errors"}, st.errors.map(e => h("li", {}, e))) : null,
    st.notes && st.notes.length ? h("ul", {class: "notes"}, st.notes.map(n => h("li", {}, n))) : null,
  ];
  if (s.type === "review" && t) body.push(reviewBlock(s));
  else if (kind.group === "sink") body.push(sinkBlock(s));
  else if (t){
    body.push(h("details", {open: idx === 0 || added.length > 0 || s.type === "claude"}, h("summary", {}, `First ${Math.min(PREVIEW_ROWS, t.rows.length)} of ${t.rows.length} rows${added.length ? " · new columns highlighted" : ""}`), previewTable(t, {added})));
  }
  return h("div", {class: "step k-" + kind.group, id: "step-" + s.id},
    h("div", {class: "node"}, h("span", {class: "num"}, String(idx + 1)), h("span", {class: "wire"})),
    h("div", {class: "card"}, body));
}
function countText(st){
  if (!st || st.in == null && st.out == null) return "";
  return `${st.in == null ? "—" : st.in} in → ${st.out == null ? "—" : st.out} out${st.ms != null ? ` · ${st.ms < 1000 ? st.ms + " ms" : (st.ms / 1000).toFixed(1) + " s"}` : ""}`;
}
function renderStepState(id){
  // cheap update while running; full re-render otherwise
  const st = run.steps[id] || {};
  if (st.state === "running"){
    const cnt = $("cnt-" + id); if (cnt) cnt.textContent = countText(st);
    const p = $("prog-" + id); if (p){ p.textContent = st.progress || ""; return; }
  }
  renderRail();
}
function renderRail(){
  const rail = $("rail");
  const y = window.scrollY;
  if (!cur){ rail.replaceChildren(h("p", {class: "empty"}, "No pipeline loaded yet. Pick one on the right, or start a new one.")); return; }
  if (!cur.def.steps.length) rail.replaceChildren(h("p", {class: "empty"}, "No steps yet. Add a source below: a Sheet range or a CSV file."));
  else rail.replaceChildren(...cur.def.steps.map(stepCard));
  window.scrollTo(0, y);
  $("exbanner").hidden = !cur.example;
}
function renderPipelines(){
  const ul = $("plist");
  if (!pipelines.size) return ul.replaceChildren(h("li", {class: "empty"}, "No saved pipelines. Press New to start one."));
  ul.replaceChildren(...[...pipelines.entries()].sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0)).map(([id, p]) =>
    h("li", {}, h("button", {class: cur && cur.id === id ? "cur" : "", onclick: () => openPipeline(id)},
      h("span", {}, p.name || "Untitled", p.example ? h("span", {class: "pill", style: "margin-left:6px"}, "example") : null),
      h("span", {class: "meta"}, `${(p.steps || []).length} steps`)))));
}
function renderRuns(){
  const ul = $("rlist");
  const rs = runsList.filter(r => !cur || r.pipelineId === cur.id).slice(0, 15);
  if (!rs.length) return ul.replaceChildren(h("li", {class: "empty"}, "No runs of this pipeline yet."));
  ul.replaceChildren(...rs.map(r => {
    const d = Object.values(r.decisions || {}), acc = d.filter(x => x.decision === "accepted").length;
    return h("li", {}, h("button", {class: (viewRun && viewRun.id === r.id) || (run && run.id === r.id && !viewRun) ? "cur" : "", onclick: () => { viewRun = run && r.id === run.id ? null : r; renderLog(); renderRuns(); }},
      h("span", {}, new Date(r.startedAt).toLocaleString([], {month: "short", day: "numeric", hour: "2-digit", minute: "2-digit"}), " · ", who(r.by)),
      h("span", {class: "meta"}, `${r.status}${d.length ? ` · ${acc}/${d.length} ok` : ""}${(r.writes || []).length ? " · wrote" : ""}`)));
  }));
  resolveNames(rs.map(r => r.by));
}
function renderLog(){
  const src = viewRun || run;
  const evs = src ? [...(src.events || [])].reverse() : [];
  $("logn").textContent = evs.length;
  if (!evs.length) return $("log").replaceChildren(h("li", {class: "empty"}, "Who did what appears here: you, Claude, or the page."));
  $("log").replaceChildren(...evs.map(e => h("li", {},
    h("time", {}, new Date(e.at).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit", second: "2-digit"})),
    h("span", {}, h("span", {class: "who " + e.actor}, e.actor === "person" ? who(e.by) : e.actor === "claude" ? "Claude" : "Page"), " ", e.op, e.detail ? ": " : "", e.detail))));
  resolveNames(evs.map(e => e.by));
}

// ---------- pipeline editing ----------
let dirty = false;
function markDirty(){ dirty = true; $("save").textContent = "Save*"; }
function moveStep(i, d){ const s = cur.def.steps; [s[i], s[i + d]] = [s[i + d], s[i]]; markDirty(); renderRail(); }
function removeStep(i){ cur.def.steps.splice(i, 1); markDirty(); renderRail(); }
function addStep(type){
  if (!cur) newPipeline();
  cur.def.steps.push({id: "s" + uid().slice(0, 6), type, config: clone(KINDS[type].defaults)});
  markDirty(); renderRail();
  const last = cur.def.steps[cur.def.steps.length - 1]; const el = $("step-" + last.id); if (el) el.scrollIntoView({block: "nearest"});
}
function openPipeline(id){
  const p = pipelines.get(id); if (!p) return;
  if (run && run.status === "running") return status("Stop the current run before switching pipelines.", true);
  cur = {id, def: {name: p.name || "", keyColumn: p.keyColumn || "", steps: clone(p.steps || [])}, rev: p.rev || 0, example: !!p.example};
  run = null; viewRun = null; dirty = false; $("save").textContent = "Save";
  $("pname").value = cur.def.name; $("keycol").value = cur.def.keyColumn;
  status(p.example ? "Example loaded. Press Run pipeline." : "Loaded.");
  renderRail(); renderPipelines(); renderRuns(); renderLog();
}
function newPipeline(){
  cur = {id: "p-" + uid(), def: {name: "Untitled pipeline", keyColumn: "", steps: []}, rev: 0, example: false};
  run = null; viewRun = null; markDirty();
  $("pname").value = cur.def.name; $("keycol").value = "";
  renderRail(); renderPipelines(); renderRuns(); renderLog();
}
function duplicate(){
  if (!cur) return;
  cur = {id: "p-" + uid(), def: {...clone(cur.def), name: (cur.def.name || "Untitled") + " (copy)"}, rev: 0, example: false};
  $("pname").value = cur.def.name; markDirty(); renderRail(); renderPipelines();
  status("Copy made. Save to keep it.");
}
async function savePipeline(){
  if (!cur) return;
  if (!db) return status("Saving isn't available in this view.", true);
  $("save").disabled = true;
  try {
    const path = "pipelines/" + cur.id;
    const existing = await store.get(path);
    if (existing && (existing.rev || 0) !== cur.rev){
      status(`${who(existing.updatedBy)} saved this pipeline after you opened it. Nothing was saved. Use Duplicate to keep your version, or reopen it to see theirs.`, true);
      resolveNames([existing.updatedBy]);
      return;
    }
    const history = ((existing && existing.history) || []).concat({at: Date.now(), by: me, op: existing ? "saved" : "created"}).slice(-30);
    const doc = {name: cur.def.name || "Untitled pipeline", keyColumn: cur.def.keyColumn || "", steps: cur.def.steps, example: cur.example, rev: cur.rev + 1, updatedAt: Date.now(), updatedBy: me, history};
    await store.set(path, doc);
    cur.rev = doc.rev; dirty = false; $("save").textContent = "Save";
    status("Saved.");
  } catch (e){ status(explainDb(e), true); }
  finally { $("save").disabled = false; }
}

// ---------- boot ----------
$("pname").addEventListener("input", e => { if (!cur) newPipeline(); cur.def.name = e.target.value; markDirty(); });
$("keycol").addEventListener("input", e => { if (!cur) newPipeline(); cur.def.keyColumn = e.target.value.trim(); markDirty(); });
$("save").addEventListener("click", savePipeline);
$("run").addEventListener("click", runPipeline);
$("stop").addEventListener("click", () => runCtl && runCtl.abort());
$("newp").addEventListener("click", newPipeline);
$("dupp").addEventListener("click", duplicate);
document.querySelectorAll("[data-add]").forEach(b => b.addEventListener("click", () => addStep(b.dataset.add)));

(async () => {
  if (!window.claude || !window.claude.use){ $("caps").textContent = "Open this page on claude.ai or in the Claude app to connect sources."; status("Not running inside Claude: connectors, Claude and saving are off.", true); return; }
  [mcp, sample, db, user] = await Promise.all(["mcp", "sample", "db", "user"].map(n => claude.use(n).catch(() => null)));
  if (user) try { me = await user.id(); } catch {}
  const parts = [mcp ? "Sheets & Docs" : "no connectors", sample ? "Claude" : "no Claude", db ? "saving" : "no saving"];
  $("caps").textContent = "Available: " + parts.join(" · ");
  if (!db){ status("Saving isn't available here, so saved pipelines can't load. You can still build and run one.", !mcp); newPipeline(); return; }
  let loaded = false;
  const timer = setTimeout(() => { if (!loaded) status("Saved pipelines can't be reached yet. You can still build one with New.", true); }, 10000);
  store.watch("pipelines", snap => {
    pipelines = new Map(snap.docs.map(d => [d.id, d.data()]));
    if (!snap.metadata.fromCache){ loaded = true; clearTimeout(timer); }
    renderPipelines();
    if (!cur && pipelines.size){ const ex = [...pipelines.entries()].find(([, p]) => p.example); openPipeline((ex || [...pipelines.entries()][0])[0]); }
    else if (!cur && loaded) status("No saved pipelines yet. Press New, then add a source step.");
  }, e => { clearTimeout(timer); status(explainDb(e), true); });
  store.watch("runs", snap => {
    runsList = snap.docs.map(d => ({id: d.id, ...d.data()}));
    renderRuns();
  }, () => {}, r => r.orderBy("startedAt", "desc").limit(60));
})();
