// DLQ browser IDE: editor with highlighting and live diagnostics, runs the
// engine (WebAssembly, embedded by tools/build-web.mjs) and shows the model,
// the goal's answers, or the models a search found.
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const src = $('src');
  const hl = $('hl');
  const gutter = $('gutter');
  const diagsEl = $('diags');
  const statusEl = $('status');
  const runBtn = $('run');
  const modeSel = $('mode');
  const LINE = 20; // must match --code-line
  const DRAFT_KEY = 'dlq.ide.draft';
  const TAB_KEY = 'dlq.ide.tab';
  const MODE_KEY = 'dlq.ide.mode';
  const GRAPH_KEY = 'dlq.ide.graph';

  let wasmBytes = null;
  let engine = null;
  let diags = [];
  let checkTimer = 0;
  let activeTab = readStore(TAB_KEY);
  let activeModel = 0;
  let dataFiles = []; // { name, bytes, report }

  function readStore(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }
  function writeStore(key, value) {
    try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
  }

  // ---- engine ----

  async function instantiate() {
    const { instance } = await WebAssembly.instantiate(wasmBytes, {});
    const X = instance.exports;
    for (const f of dataFiles) f.report = addData(X, f.name, f.bytes);
    return X;
  }

  function put(X, bytes) {
    const cap = Math.max(bytes.length, 1);
    const p = X.dlq_alloc(cap);
    new Uint8Array(X.memory.buffer, p, bytes.length).set(bytes);
    return [p, cap];
  }

  function out(X, n) {
    return JSON.parse(new TextDecoder().decode(new Uint8Array(X.memory.buffer, X.dlq_out_ptr(), n)));
  }

  function addData(X, name, bytes) {
    const [np, ncap] = put(X, new TextEncoder().encode(name));
    const [p, cap] = put(X, bytes);
    const n = X.dlq_data_add(np, new TextEncoder().encode(name).length, p, bytes.length);
    X.dlq_free(np, ncap);
    X.dlq_free(p, cap);
    return out(X, n);
  }

  function call(text, mode) {
    const X = engine;
    const enc = new TextEncoder().encode(text);
    const [p, cap] = put(X, enc);
    const steps = Math.max(0, parseInt($('maxSteps').value, 10) || 0);
    const n = X.dlq_run(p, enc.length, mode, steps);
    X.dlq_free(p, cap);
    return out(X, n);
  }

  // A trap leaves the instance unusable; start a fresh one.
  async function safeCall(text, mode) {
    try {
      return call(text, mode);
    } catch (e) {
      engine = await instantiate();
      throw e;
    }
  }

  // ---- editor ----

  const KEYWORDS = new Set(['declare', 'facts', 'rules', 'restrictions', 'goal', 'ext', 'counter', 'int', 'integer', 'real', 'date', 'string']);
  const BUILTINS = new Set(['lt', 'gt', 'le', 'ge', 'eq', 'ne', 'incorr_db', 'abs', 'min', 'max', 'mod', 'str', 'len', 'concat', 'count', 'sum', 'avg']);
  const TOKEN = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^'\n]|'')*'?|"(?:[^"\n]|"")*"?|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[\p{L}_][\p{L}\p{N}_]*|:-|\?-|[~[\]{}()]|[,;+\-*/^?]/gu;

  function tokenize(text) {
    const toks = [];
    for (const m of text.matchAll(TOKEN)) {
      const t = m[0];
      let cls;
      if (t.startsWith('//') || t.startsWith('/*')) cls = 'c';
      else if (t[0] === "'" || t[0] === '"') cls = 's';
      else if (/^\d/.test(t)) cls = 'n';
      else if (/^[\p{Lu}_]/u.test(t)) cls = 'v';
      else if (/^\p{L}/u.test(t)) {
        const low = t.toLowerCase();
        cls = KEYWORDS.has(low) ? 'k' : BUILTINS.has(low) ? 'b' : '';
      } else if (t === '[' || t === ']') cls = 'af';
      else if (t === '{' || t === '}') cls = 'ap';
      else if (t === '~') cls = 'neg';
      else if (t === ':-' || t === '?-') cls = 'op';
      else cls = '';
      if (cls) toks.push([m.index, m.index + t.length, cls]);
    }
    return toks;
  }

  function lineStarts(text) {
    const starts = [0];
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
    return starts;
  }

  // Diagnostics carry 1-based line/column (columns in characters).
  function offsetOf(starts, text, line, col) {
    const base = starts[Math.min(Math.max(line, 1), starts.length) - 1];
    return Math.min(base + Math.max(col, 1) - 1, text.length);
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  }

  const RANK = { error: 3, warning: 2, note: 1 };

  function render() {
    const text = src.value;
    const starts = lineStarts(text);
    const toks = tokenize(text);
    const marks = diags.map((d) => {
      const a = offsetOf(starts, text, d.line, d.col);
      const b = Math.max(offsetOf(starts, text, d.endLine, d.endCol), a + 1);
      return [a, Math.min(b, text.length), d.severity];
    });
    const cuts = new Set([0, text.length]);
    toks.forEach(([a, b]) => { cuts.add(a); cuts.add(b); });
    marks.forEach(([a, b]) => { cuts.add(a); cuts.add(b); });
    const points = [...cuts].sort((x, y) => x - y);
    let html = '';
    let ti = 0;
    for (let i = 0; i + 1 < points.length; i++) {
      const a = points[i];
      const b = points[i + 1];
      while (ti < toks.length && toks[ti][1] <= a) ti++;
      const tok = ti < toks.length && toks[ti][0] <= a ? toks[ti][2] : '';
      let sev = '';
      for (const [ma, mb, s] of marks) if (ma <= a && a < mb && (RANK[s] || 0) > (RANK[sev] || 0)) sev = s;
      const cls = [tok, sev && `sq-${sev}`].filter(Boolean).join(' ');
      const seg = esc(text.slice(a, b));
      html += cls ? `<span class="${cls}">${seg}</span>` : seg;
    }
    hl.innerHTML = html + '\n ';
    const marked = new Map();
    diags.forEach((d) => { if ((RANK[d.severity] || 0) > (RANK[marked.get(d.line)] || 0)) marked.set(d.line, d.severity); });
    let g = '';
    for (let i = 1; i <= starts.length; i++) {
      const s = marked.get(i);
      g += s ? `<div class="g-${s}">${i}</div>` : `<div>${i}</div>`;
    }
    gutter.innerHTML = g;
    syncScroll();
  }

  function syncScroll() {
    hl.scrollTop = src.scrollTop;
    hl.scrollLeft = src.scrollLeft;
    gutter.scrollTop = src.scrollTop;
  }

  function showDiags(list) {
    diags = list || [];
    diagsEl.replaceChildren(...diags.map((d) => {
      const li = document.createElement('li');
      li.className = `d-${d.severity}`;
      li.innerHTML = `<span class="loc">${d.line}:${d.col}</span><span class="sev">${d.severity}</span>${esc(d.message)}`;
      li.addEventListener('click', () => jumpTo(d));
      return li;
    }));
    diagsEl.hidden = diags.length === 0;
    render();
  }

  function jumpTo(d) {
    const text = src.value;
    const starts = lineStarts(text);
    const a = offsetOf(starts, text, d.line, d.col);
    const b = Math.max(offsetOf(starts, text, d.endLine, d.endCol), a);
    src.focus();
    src.setSelectionRange(a, b);
    src.scrollTop = Math.max(0, (d.line - 4) * LINE);
    syncScroll();
  }

  function modeCode() {
    return parseInt(modeSel.value, 10) || 0;
  }

  function check() {
    if (!engine) return;
    // Analyse in the selected mode (8: analyse only): search accepts what computation rejects.
    safeCall(src.value, modeCode() | 8).then((r) => {
      showDiags(r.diagnostics);
      // Keep the Data tab in step with the text, unless a cell is being edited
      // or a Data-tab edit has its own redraw pending.
      refreshOutline();
      if (leftView === 'data' && !dataRedrawPending && !document.activeElement?.closest?.('#dataView')) renderData();
    }, (e) => setStatus(`engine error: ${e.message}`, true));
  }

  // ---- results ----

  function setStatus(text, bad) {
    statusEl.textContent = text;
    statusEl.classList.toggle('bad', !!bad);
  }

  async function runProgram() {
    if (!engine) return;
    const t0 = performance.now();
    let r;
    try {
      r = await safeCall(src.value, modeCode() | 16);
    } catch (e) {
      setStatus(`engine error: ${e.message}`, true);
      return;
    }
    const ms = performance.now() - t0;
    showDiags(r.diagnostics);
    activeModel = 0;
    explained = null;
    showResult(r, ms);
  }

  function showResult(r, ms) {
    const summary = $('summary');
    const errors = r.diagnostics.filter((d) => d.severity === 'error').length;
    const modelsEl = $('models');
    lastResult = r;
    if (!r.ran) {
      summary.innerHTML = `<strong>Not run</strong>: ${errors} error(s) in the program.`;
      modelsEl.hidden = true;
      $('violations').hidden = true;
      $('tabs').replaceChildren();
      showTable(null);
      currentRels = [];
      setStatus(`${errors} error(s)`, true);
      refreshGraphs();
      return;
    }
    const strata = r.strata.map((s) => s.join(', ')).join(' → ');
    const stopped = r.stopped ? `<span class="stopped">${esc(r.stopped)}</span>` : '';
    let rels;
    let answers;
    if (r.search) {
      const s = r.search;
      if (activeModel >= r.models.length) activeModel = 0;
      summary.innerHTML = `<strong>${r.models.length}</strong> model(s)${s.complete ? '' : ' (search incomplete)'} · ${s.states} states · ${s.leaves} leaves`
        + ` · rejected: ${s.rejectedByRestrictions} by restrictions, ${s.rejectedByPersistence} by persistence · ${ms.toFixed(1)} ms`
        + ` · strata: <span class="strata">${esc(strata)}</span>${stopped}`;
      modelsEl.replaceChildren();
      if (r.models.length) {
        const label = document.createElement('span');
        label.className = 'label';
        label.textContent = 'Model';
        modelsEl.append(label, ...r.models.map((_, i) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = String(i + 1);
          b.className = i === activeModel ? 'active' : '';
          b.addEventListener('click', () => { activeModel = i; showResult(r, ms); });
          return b;
        }));
      }
      modelsEl.hidden = r.models.length === 0;
      const m = r.models[activeModel];
      rels = [...(m ? m.relations : []), ...r.relations];
      answers = m ? m.answers : [];
      setStatus(r.models.length ? `${r.models.length} model(s)` : 'no models', r.models.length === 0);
    } else {
      modelsEl.hidden = true;
      summary.innerHTML = `<strong>${r.steps}</strong> steps · <strong>${r.facts}</strong> facts · ${ms.toFixed(1)} ms`
        + ` · strata: <span class="strata">${esc(strata)}</span>${stopped}`;
      rels = [...r.relations.filter((x) => !x.ext), ...r.relations.filter((x) => x.ext)];
      answers = r.answers;
      setStatus(r.violations.length ? `${r.violations.length} violation(s)` : r.stopped ? 'stopped early' : 'done', r.violations.length > 0);
    }
    const v = $('violations');
    v.replaceChildren(...r.violations.map((msg) => {
      const li = document.createElement('li');
      li.textContent = `restriction violated: ${msg}`;
      return li;
    }));
    v.hidden = r.violations.length === 0;

    // Tabs in groups: the goal's answers, the derived relations, the input (ext) relations.
    const derived = rels.filter((x) => !x.ext);
    const input = rels.filter((x) => x.ext);
    const relItem = (rel) => ({
      key: rel.name,
      label: rel.name,
      count: rel.rows.length,
      cls: rel.ext ? 'ext' : '',
      title: rel.ext ? 'input facts (ext)' : 'derived; click a row to see how it was derived',
      table: rel,
    });
    const groups = [
      ['Answers', answers.map((a) => ({ key: a.goal, label: a.goal, count: a.rows.length, cls: 'answer', title: 'answers of the goal', table: { name: 'answers', columns: a.columns, rows: a.rows } }))],
      ['Derived', derived.map(relItem)],
      ['Input', input.map(relItem)],
    ].filter(([, list]) => list.length);
    const items = groups.flatMap(([, list]) => list);
    if (!items.some((x) => x.key === activeTab)) {
      // With nothing derived yet, show the input rather than an empty table.
      const nothingDerived = !answers.length && derived.every((x) => x.rows.length === 0);
      activeTab = (nothingDerived ? input[0]?.name : null) ?? items[0]?.key ?? null;
    }
    const tabNodes = [];
    for (const [label, list] of groups) {
      if (groups.length > 1) {
        const g = document.createElement('span');
        g.className = 'group';
        g.textContent = label;
        tabNodes.push(g);
      }
      for (const it of list) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `${it.cls} ${it.key === activeTab ? 'active' : ''}`;
        b.innerHTML = `${esc(it.label)}<span class="count">${it.count}</span>`;
        b.title = it.title;
        b.addEventListener('click', () => {
          activeTab = it.key;
          writeStore(TAB_KEY, activeTab);
          showResult(r, ms);
        });
        tabNodes.push(b);
      }
    }
    $('tabs').replaceChildren(...tabNodes);
    currentRels = rels;
    showTable(items.find((x) => x.key === activeTab)?.table);
    refreshGraphs();
  }

  const MAX_ROWS = 2000;

  let currentTable = null;

  function showTable(t) {
    const wrap = $('table');
    currentTable = t || null;
    $('tableBar').hidden = !t;
    if (!t) { wrap.replaceChildren(); return; }
    $('tableTitle').textContent = `${t.name ?? ''} · ${t.rows.length} row${t.rows.length === 1 ? '' : 's'}`;
    if (t.rows.length === 0) {
      wrap.innerHTML = '<div class="note">No facts.</div>';
      return;
    }
    const steps = t.steps;
    let html = '<table><thead><tr>';
    if (steps) html += '<th class="step" title="the step that derived the fact">step</th>';
    html += t.columns.map((c, k) => `<th${typeof t.rows[0][k] === 'number' ? ' class="num"' : ''}>${esc(c)}</th>`).join('') + '</tr></thead><tbody>';
    const n = Math.min(t.rows.length, MAX_ROWS);
    for (let i = 0; i < n; i++) {
      const why = t.from && t.from[i];
      html += why ? `<tr class="why" data-row="${i}" title="Why? Show how this fact was derived">` : '<tr>';
      if (steps) html += `<td class="step">${steps[i]}</td>`;
      for (const v of t.rows[i]) {
        html += typeof v === 'number' ? `<td class="num">${v}</td>` : v === null ? '<td>NaN</td>' : `<td>${esc(v)}</td>`;
      }
      html += '</tr>';
    }
    html += '</tbody></table>';
    if (t.rows.length > n) html += `<div class="note">Showing ${n} of ${t.rows.length} rows.</div>`;
    wrap.innerHTML = html;
    if (t.from) {
      wrap.querySelectorAll('tr.why').forEach((tr) => tr.addEventListener('click', () => explain(t.name, Number(tr.dataset.row))));
    }
  }

  // ---- graphs ----

  let lastResult = null;
  let currentRels = [];
  let explained = null; // a rendered derivation graph
  let activeGraph = readStore(GRAPH_KEY) || 'pdg';
  let view = 'model';

  function graphTitle(g) {
    if (g.kind.startsWith('vars:')) {
      const rule = lastResult?.rules.find((x) => x.label === g.kind.slice(5));
      return `Variables of ${g.kind.slice(5)}${rule ? `: ${rule.text.slice(0, 40)}${rule.text.length > 40 ? '…' : ''}` : ''}`;
    }
    return g.title;
  }

  function graphList() {
    const list = [...(lastResult?.graphs ?? [])];
    if (explained) list.push(explained);
    return list;
  }

  function refreshGraphs() {
    const sel = $('graphKind');
    const list = graphList();
    sel.replaceChildren(...list.map((g) => new Option(graphTitle(g), g.kind)));
    if (!list.some((g) => g.kind === activeGraph)) activeGraph = list[0]?.kind ?? null;
    if (activeGraph) sel.value = activeGraph;
    if (view === 'graph') showGraph();
  }

  function setView(v) {
    view = v;
    document.querySelectorAll('#views button').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
    $('modelView').hidden = v !== 'model';
    $('graphView').hidden = v !== 'graph';
    if (v === 'graph') showGraph();
  }

  function showGraph() {
    const wrap = $('graphWrap');
    const note = $('graphNote');
    const g = graphList().find((x) => x.kind === activeGraph);
    if (!g) {
      wrap.innerHTML = `<div class="note">${lastResult ? 'No graphs: the program has errors.' : 'Run the program to see its graphs.'}</div>`;
      note.textContent = '';
      return;
    }
    note.textContent = g.kind === 'derivation' ? 'Click a fact to explain it in turn.' : 'Click a node to go to its definition.';
    wrap.innerHTML = g.svg;
    wrap.querySelectorAll('.g-node').forEach((el) => el.addEventListener('click', () => nodeClicked(g, el.dataset.id)));
  }

  function nodeClicked(g, id) {
    if (g.kind === 'derivation') {
      const m = /^(.*)#(\d+)$/.exec(id || '');
      if (m && m[2] !== undefined && explained && id !== explained.target) explain(m[1], Number(m[2]));
      return;
    }
    const meta = g.nodes.find((x) => x.id === id);
    if (meta && meta.line) jumpTo({ line: meta.line, col: meta.col, endLine: meta.line, endCol: meta.col });
  }

  function factText(name, row) {
    return `${name}(${row.map((v) => (typeof v === 'string' ? `'${v}'` : v === null ? 'NaN' : v)).join(', ')})`;
  }

  const clean = (s) => String(s).replace(/[\t\r]/g, ' ').replace(/\n/g, '\\n');

  // The derivation tree of one fact, laid out by the engine (dlq_render).
  function explain(relName, row) {
    const byName = new Map(currentRels.map((x) => [x.name, x]));
    const target = `${relName}#${row}`;
    const lines = [];
    const seen = new Set();
    const queue = [[relName, row]];
    const LIMIT = 120;
    while (queue.length && seen.size < LIMIT) {
      const [name, i] = queue.shift();
      const key = `${name}#${i}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const rel = byName.get(name);
      if (!rel || !rel.rows[i]) continue;
      const f = rel.from?.[i];
      const agg = f && f.length === 1;
      const cls = `${rel.ext ? 'ext' : 'idb'}${agg ? ' agg' : ''}${key === target ? ' target' : ''}`;
      const title = rel.ext ? 'a given fact' : `derived at step ${rel.steps[i]}${f ? ` by R${f[0] + 1}${agg ? ' (an aggregate over its group)' : ''}` : ''}`;
      lines.push(['N', key, clean(factText(name, rel.rows[i]) + (agg ? '\n(aggregate)' : '')), 'b', cls, clean(title)].join('\t'));
      if (!f) continue;
      for (let j = 1; j + 1 < f.length; j += 2) {
        queue.push([f[j], f[j + 1]]);
      }
    }
    for (const line of [...lines]) {
      const key = line.split('\t')[1];
      const m = /^(.*)#(\d+)$/.exec(key);
      const f = byName.get(m[1])?.from?.[Number(m[2])];
      if (!f) continue;
      for (let j = 1; j + 1 < f.length; j += 2) {
        const src = `${f[j]}#${f[j + 1]}`;
        if (seen.has(src)) lines.push(['E', src, key, `R${f[0] + 1}`, 'pos'].join('\t'));
      }
    }
    const rel = byName.get(relName);
    const text = [['G', 'derivation', clean(`Why ${factText(relName, rel.rows[row])}`), 'U'].join('\t'), ...lines].join('\n');
    const enc = new TextEncoder().encode(text);
    const [p, cap] = put(engine, enc);
    const n = engine.dlq_render(p, enc.length);
    engine.dlq_free(p, cap);
    const g = out(engine, n);
    if (g.error) {
      setStatus(g.error, true);
      return;
    }
    g.title = `Why ${factText(relName, rel.rows[row])}${seen.size >= LIMIT ? ` (first ${LIMIT} facts)` : ''}`;
    g.target = target;
    explained = g;
    activeGraph = 'derivation';
    refreshGraphs();
    setView('graph');
  }

  function download(name, content, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

  // ---- tables as CSV, TSV and ZIP ----

  function csvOf(columns, rows) {
    const cell = (v) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    return [columns, ...rows].map((r) => r.map(cell).join(',')).join('\n') + '\n';
  }

  function tsvOf(columns, rows) {
    const cell = (v) => (v === null || v === undefined ? '' : String(v)).replace(/[\t\r\n]+/g, ' ');
    return [columns, ...rows].map((r) => r.map(cell).join('\t')).join('\n') + '\n';
  }

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // A ZIP archive of stored (uncompressed) files: [{name, data: Uint8Array}].
  function zipOf(files) {
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    for (const f of files) {
      const name = enc.encode(f.name);
      const crc = crc32(f.data);
      const size = f.data.length;
      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true);
      local.setUint16(4, 20, true);
      local.setUint16(6, 0x0800, true); // UTF-8 names
      local.setUint16(12, 0x21, true); // 1980-01-01
      local.setUint32(14, crc, true);
      local.setUint32(18, size, true);
      local.setUint32(22, size, true);
      local.setUint16(26, name.length, true);
      parts.push(new Uint8Array(local.buffer), name, f.data);
      const entry = new DataView(new ArrayBuffer(46));
      entry.setUint32(0, 0x02014b50, true);
      entry.setUint16(4, 20, true);
      entry.setUint16(6, 20, true);
      entry.setUint16(8, 0x0800, true);
      entry.setUint16(14, 0x21, true);
      entry.setUint32(16, crc, true);
      entry.setUint32(20, size, true);
      entry.setUint32(24, size, true);
      entry.setUint16(28, name.length, true);
      entry.setUint32(42, offset, true);
      central.push(new Uint8Array(entry.buffer), name);
      offset += 30 + name.length + size;
    }
    const centralSize = central.reduce((s, p) => s + p.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
  }

  $('copyTable').addEventListener('click', async () => {
    if (!currentTable) return;
    try {
      await navigator.clipboard.writeText(tsvOf(currentTable.columns, currentTable.rows));
      setStatus(`copied ${currentTable.rows.length} row(s) of ${currentTable.name}`);
    } catch {
      setStatus('the browser did not allow copying; use CSV instead', true);
    }
  });
  $('csvTable').addEventListener('click', () => {
    if (currentTable) download(`${currentTable.name || 'table'}.csv`, csvOf(currentTable.columns, currentTable.rows), 'text/csv');
  });

  function currentGraph() {
    return graphList().find((x) => x.kind === activeGraph);
  }

  document.querySelectorAll('#views button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
  $('graphKind').addEventListener('change', (e) => {
    activeGraph = e.target.value;
    writeStore(GRAPH_KEY, activeGraph);
    showGraph();
  });
  $('dlDot').addEventListener('click', () => {
    const g = currentGraph();
    if (g) download(`${g.kind.replace(':', '-')}.dot`, g.dot, 'text/vnd.graphviz');
  });
  $('dlSvg').addEventListener('click', () => {
    const g = currentGraph();
    if (!g) return;
    // the page styles the graph; the file gets the default colours
    const enc = new TextEncoder().encode(g.svg);
    const [p, cap] = put(engine, enc);
    const n = engine.dlq_standalone_svg(p, enc.length);
    engine.dlq_free(p, cap);
    const svg = new TextDecoder().decode(new Uint8Array(engine.memory.buffer, engine.dlq_out_ptr(), n));
    download(`${g.kind.replace(':', '-')}.svg`, svg, 'image/svg+xml');
  });

  // ---- data files and export ----

  function showData() {
    const list = $('dataList');
    list.replaceChildren(...dataFiles.map((f, i) => {
      const chip = document.createElement('span');
      const ok = f.report && f.report.ok;
      chip.className = ok ? 'chip' : 'chip bad';
      const tables = ok ? f.report.tables.map((t) => `${t.name} (${t.rows})`).join(', ') : (f.report?.message ?? 'not loaded');
      chip.title = tables;
      chip.textContent = f.label || f.name;
      const x = document.createElement('button');
      x.type = 'button';
      x.textContent = '×';
      x.title = `remove ${f.label || f.name}`;
      x.addEventListener('click', () => {
        dataFiles.splice(i, 1);
        engine.dlq_data_clear();
        for (const g of dataFiles) g.report = addData(engine, g.name, g.bytes);
        showData();
        refreshFileTables();
        if (leftView === 'data') renderData();
        runProgram();
      });
      chip.append(x);
      return chip;
    }));
  }

  $('dataBtn').addEventListener('click', () => $('dataFile').click());
  $('dataFile').addEventListener('change', async (e) => {
    for (const file of e.target.files) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const f = { name: file.name, bytes, report: null };
      if (engine) f.report = addData(engine, f.name, bytes);
      dataFiles.push(f);
    }
    e.target.value = '';
    showData();
    refreshFileTables();
    if (leftView === 'data') renderData();
    runProgram();
  });

  // ---- export menu ----

  const exportMenu = $('exportMenu');
  const exportBtn = $('exportBtn');
  function closeExportMenu() {
    exportMenu.hidden = true;
    exportBtn.setAttribute('aria-expanded', 'false');
  }
  exportBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    exportMenu.hidden = !exportMenu.hidden;
    exportBtn.setAttribute('aria-expanded', String(!exportMenu.hidden));
    exportMenu.querySelector('[data-export="csv"]').disabled = !currentTable;
    exportMenu.querySelector('[data-export="zip"]').disabled = !currentRels.length;
  });
  document.addEventListener('click', closeExportMenu);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeExportMenu(); });
  exportMenu.addEventListener('click', async (e) => {
    const kind = e.target.closest('button')?.dataset.export;
    if (!kind) return;
    closeExportMenu();
    if (kind === 'csv' && currentTable) {
      download(`${currentTable.name || 'table'}.csv`, csvOf(currentTable.columns, currentTable.rows), 'text/csv');
    } else if (kind === 'zip' && currentRels.length) {
      const enc = new TextEncoder();
      const files = currentRels.map((rel) => ({ name: `${rel.name}.csv`, data: enc.encode(csvOf(rel.columns, rel.rows)) }));
      download('dlq-model.zip', zipOf(files));
    } else if (kind === 'sql' && engine) {
      let r;
      try {
        r = await safeCall(src.value, modeCode() | 4);
      } catch (err) {
        setStatus(`engine error: ${err.message}`, true);
        return;
      }
      if (!r.sql) {
        setStatus('nothing to export: the program did not run', true);
        return;
      }
      download('dlq-model.sql', r.sql, 'application/sql');
    }
  });

  // ---- resizable panes ----

  const LEFT_KEY = 'dlq.ide.left';
  const split = $('split');
  const divider = $('divider');
  const savedLeft = readStore(LEFT_KEY);
  if (savedLeft) split.style.setProperty('--left', savedLeft);
  function setLeftWidth(px) {
    const rect = split.getBoundingClientRect();
    const x = Math.min(Math.max(px, 240), rect.width - 246);
    split.style.setProperty('--left', `${Math.round(x)}px`);
  }
  divider.addEventListener('pointerdown', (e) => {
    divider.setPointerCapture(e.pointerId);
    divider.classList.add('dragging');
    document.body.classList.add('resizing');
  });
  divider.addEventListener('pointermove', (e) => {
    if (divider.hasPointerCapture(e.pointerId)) setLeftWidth(e.clientX - split.getBoundingClientRect().left);
  });
  divider.addEventListener('pointerup', (e) => {
    divider.releasePointerCapture(e.pointerId);
    divider.classList.remove('dragging');
    document.body.classList.remove('resizing');
    writeStore(LEFT_KEY, split.style.getPropertyValue('--left'));
  });
  divider.addEventListener('dblclick', () => {
    split.style.removeProperty('--left');
    writeStore(LEFT_KEY, '');
  });
  divider.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const left = $('programView').closest('.pane').getBoundingClientRect().width;
    setLeftWidth(left + (e.key === 'ArrowLeft' ? -32 : 32));
    writeStore(LEFT_KEY, split.style.getPropertyValue('--left'));
  });

  // ---- the Data tab: the facts of each ext predicate as an editable table ----

  let leftView = 'program';
  let dataRedrawPending = false;
  let outline = null; // predicates, facts with positions, sections (dlq_outline)
  let fileTables = []; // tables loaded from files (dlq_data_list)

  function callText(fn, text) {
    const enc = new TextEncoder().encode(text);
    const [p, cap] = put(engine, enc);
    const n = engine[fn](p, enc.length);
    engine.dlq_free(p, cap);
    return out(engine, n);
  }

  function refreshOutline() {
    if (engine) outline = callText('dlq_outline', src.value);
  }

  function refreshFileTables() {
    if (engine) fileTables = out(engine, engine.dlq_data_list());
  }

  function setLeftView(v) {
    leftView = v;
    document.querySelectorAll('#leftViews button').forEach((b) => b.classList.toggle('active', b.dataset.left === v));
    $('programView').hidden = v !== 'program';
    $('dataView').hidden = v !== 'data';
    if (v === 'data') {
      refreshOutline();
      refreshFileTables();
      renderData();
    }
  }
  document.querySelectorAll('#leftViews button').forEach((b) => b.addEventListener('click', () => setLeftView(b.dataset.left)));

  const isNumeric = (type) => type === 'int' || type === 'counter' || type === 'real';

  // The DLQ literal for a cell typed into a column of `type`, or null if invalid.
  function literalFor(type, text) {
    const t = text.trim();
    if (type === 'int' || type === 'counter') return /^-?\d+$/.test(t) ? String(BigInt(t)) : null;
    if (type === 'real') return t !== '' && Number.isFinite(Number(t)) ? t : null;
    return `'${text.replace(/'/g, "''")}'`;
  }

  // Rewrites the program so that predicate `pred` has exactly `rows` (lists of
  // literals) as facts: removes its facts wherever they are, then writes the
  // rows at the end of the facts section (creating one if needed).
  function writeFacts(pred, rows) {
    let text = src.value;
    let starts = lineStarts(text);
    const spans = outline.facts
      .filter((f) => f.pred === pred)
      .map((f) => [offsetOf(starts, text, f.start[0], f.start[1]), offsetOf(starts, text, f.end[0], f.end[1])])
      .sort((x, y) => y[0] - x[0]);
    for (let [a, b] of spans) {
      const lineStart = text.lastIndexOf('\n', a - 1) + 1;
      let lineEnd = text.indexOf('\n', b);
      if (lineEnd < 0) lineEnd = text.length;
      if (!text.slice(lineStart, a).trim() && !text.slice(b, lineEnd).trim()) {
        a = lineStart; // the fact was alone on its line: remove the line
        b = Math.min(lineEnd + 1, text.length);
      } else {
        while (text[b] === ' ' || text[b] === '\t') b++;
      }
      text = text.slice(0, a) + text.slice(b);
    }
    if (rows.length) {
      const block = rows.map((r) => `    ${pred}(${r.join(', ')});`).join('\n');
      const o = callText('dlq_outline', text);
      starts = lineStarts(text);
      const facts = o.sections.find((s) => s.name === 'facts');
      const later = o.sections.find((s) => s.name !== 'declare' && s.name !== 'facts');
      if (facts) {
        const at = offsetOf(starts, text, facts.end[0], facts.end[1]);
        text = `${text.slice(0, at)}\n${block}${text.slice(at)}`;
      } else if (later) {
        const at = offsetOf(starts, text, later.start[0], later.start[1]);
        text = `${text.slice(0, at)}facts\n${block}\n\n${text.slice(at)}`;
      } else {
        text = `${text.replace(/\s*$/, '')}\n\nfacts\n${block}\n`;
      }
    }
    src.value = text;
    showLoadedExample();
    render();
    writeStore(DRAFT_KEY, src.value);
    refreshOutline();
    // Redraw once focus has moved on (Tab to the next cell keeps working);
    // until then nothing else may redraw the tables.
    dataRedrawPending = true;
    setTimeout(() => {
      dataRedrawPending = false;
      if (leftView === 'data') renderData();
    }, 0);
    check();
    runProgram();
  }

  // Rows of a loaded table in the predicate's column order (as the engine maps them).
  function fileRowsFor(p, t) {
    const names = p.fields.map((f) => f.name.toLowerCase());
    const byName = (cols) => {
      const lower = cols.map((c) => String(c).trim().toLowerCase());
      const map = names.map((n) => lower.indexOf(n));
      return map.every((i) => i >= 0) ? map : null;
    };
    let rows = t.rows;
    let map = null;
    if (t.columns) {
      map = byName(t.columns) || (t.columns.length === names.length ? names.map((_, i) => i) : null);
    } else {
      const header = rows.length && rows[0].length === names.length ? byName(rows[0]) : null;
      if (header) rows = rows.slice(1);
      map = header || names.map((_, i) => i);
    }
    return map ? rows.map((r) => map.map((i) => r[i])) : [];
  }

  function parsePasted(text) {
    const lines = text.replace(/\r/g, '').split('\n').filter((l) => l.trim());
    if (!lines.length) return [];
    const first = lines[0];
    const sep = ['\t', ';', ','].find((c) => first.includes(c)) || ',';
    return lines.map((line) => {
      const cells = [];
      let cell = '';
      let quoted = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quoted) {
          if (c === '"' && line[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
        } else if (c === '"' && !cell) quoted = true;
        else if (c === sep) { cells.push(cell); cell = ''; } else cell += c;
      }
      cells.push(cell);
      return cells;
    });
  }

  function renderData() {
    const wrap = $('dataWrap');
    if (!outline) {
      wrap.innerHTML = '<div class="dempty">The engine is loading…</div>';
      return;
    }
    const focus = document.activeElement?.closest?.('#dataWrap input') ? document.activeElement.dataset : null;
    const preds = outline.preds.filter((p) => p.ext || outline.facts.some((f) => f.pred === p.name));
    const known = new Set(outline.preds.map((p) => p.name.toLowerCase()));
    const stray = fileTables.filter((t) => !known.has(t.name.toLowerCase()));
    if (!preds.length) {
      wrap.innerHTML = '<div class="dempty">This program declares no <code>ext</code> predicates and has no facts. '
        + 'Declare one in the program, e.g. <code>arc(beg string, end_ string, len int) ext;</code>, and its table appears here.</div>';
      return;
    }
    wrap.replaceChildren(...preds.map(dataCard));
    if (stray.length) {
      const note = document.createElement('div');
      note.className = 'dempty';
      note.textContent = `Loaded but matching no predicate: ${stray.map((t) => `${t.name} (${t.source})`).join(', ')}.`;
      wrap.append(note);
    }
    if (focus && focus.pred) {
      const el = wrap.querySelector(`input[data-pred="${CSS.escape(focus.pred)}"][data-row="${focus.row}"][data-col="${focus.col}"]`);
      el?.focus();
      el?.select(); // as Tab does: typing replaces the value
    }
  }

  function dataCard(p) {
    const facts = outline.facts.filter((f) => f.pred === p.name);
    // Each row: the literals as written; the cells show the values.
    const rows = facts.map((f) => f.cells.map((c) => c.text));
    const shown = facts.map((f) => f.cells.map((c) => (c.value === null ? c.text : String(c.value))));
    const files = fileTables.filter((t) => t.name.toLowerCase() === p.name.toLowerCase());
    const fileRows = files.flatMap((t) => fileRowsFor(p, t).map((r) => ({ row: r, source: t.source })));
    // Rows the files hold for this predicate (a header row does not count).
    const fileTotal = files.reduce((s, t) => s + t.total - (t.rows.length - fileRowsFor(p, t).length), 0);

    const card = document.createElement('div');
    card.className = 'dcard';
    const head = document.createElement('div');
    head.className = 'dhead';
    head.innerHTML = `<h3>${esc(p.name)}</h3>${p.ext ? '<span class="badge" title="its facts come from outside the rules">ext</span>' : ''}`
      + `<span class="counts">${facts.length} in the program${fileTotal ? ` · ${fileTotal} from files` : ''}</span>`;
    const button = (label, title, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ghost small';
      b.textContent = label;
      b.title = title;
      b.addEventListener('click', onClick);
      head.append(b);
      return b;
    };
    const paste = document.createElement('div');
    paste.className = 'dpaste';
    paste.hidden = true;
    button('+ Row', 'Add a row to the program', () => {
      writeFacts(p.name, [...rows, p.fields.map((f) => literalFor(f.type, isNumeric(f.type) ? '0' : ''))]);
      setTimeout(() => {
        const ins = $('dataWrap').querySelectorAll(`input[data-pred="${CSS.escape(p.name)}"][data-col="0"]`);
        ins[ins.length - 1]?.focus();
        ins[ins.length - 1]?.select();
      }, 0);
    });
    button('Paste…', 'Paste rows from a spreadsheet or CSV', () => {
      paste.hidden = !paste.hidden;
      if (!paste.hidden) paste.querySelector('textarea').focus();
    });
    const picker = document.createElement('input');
    picker.type = 'file';
    picker.accept = '.csv,.tsv,.txt';
    picker.hidden = true;
    picker.addEventListener('change', async () => {
      const file = picker.files[0];
      if (!file) return;
      const bytes = new Uint8Array(await file.arrayBuffer());
      const name = `${p.name}.csv`; // the file's rows are this predicate's
      dataFiles.push({ name, label: `${file.name} → ${p.name}`, bytes, report: engine ? addData(engine, name, bytes) : null });
      showData();
      refreshFileTables();
      renderData();
      runProgram();
    });
    button('Load file…', `Load a CSV file as rows of ${p.name}`, () => picker.click());
    button('CSV', 'Download this table as CSV', () => {
      download(`${p.name}.csv`, csvOf(p.fields.map((f) => f.name), [...shown, ...fileRows.map((x) => x.row)]), 'text/csv');
    });
    head.append(picker);

    const table = document.createElement('table');
    table.className = 'dtable';
    table.innerHTML = `<thead><tr>${p.fields.map((f) => `<th>${esc(f.name)}<small>${esc(f.type)}</small></th>`).join('')}<th></th></tr></thead>`;
    const body = document.createElement('tbody');
    rows.forEach((row, i) => {
      const tr = document.createElement('tr');
      p.fields.forEach((f, c) => {
        const td = document.createElement('td');
        const input = document.createElement('input');
        input.value = shown[i][c];
        input.dataset.pred = p.name;
        input.dataset.row = String(i);
        input.dataset.col = String(c);
        input.setAttribute('aria-label', `${p.name} row ${i + 1} ${f.name}`);
        if (isNumeric(f.type)) input.classList.add('num');
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') input.blur();
          if (e.key === 'Escape') { input.value = shown[i][c]; input.classList.remove('bad'); input.blur(); }
        });
        input.addEventListener('change', () => {
          const lit = literalFor(f.type, input.value);
          if (lit === null) {
            input.classList.add('bad');
            setStatus(`${p.name}.${f.name} is ${f.type}: '${input.value}' is not one`, true);
            return;
          }
          input.classList.remove('bad');
          const next = rows.map((r) => r.slice());
          next[i][c] = lit;
          writeFacts(p.name, next);
        });
        td.append(input);
        tr.append(td);
      });
      const act = document.createElement('td');
      act.className = 'act';
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'del';
      del.textContent = '×';
      del.title = 'Delete this row from the program';
      del.addEventListener('click', () => writeFacts(p.name, rows.filter((_, k) => k !== i)));
      act.append(del);
      tr.append(act);
      body.append(tr);
    });
    const FILE_ROWS = 300;
    for (const { row, source } of fileRows.slice(0, FILE_ROWS)) {
      const tr = document.createElement('tr');
      tr.className = 'file';
      tr.title = `from ${source}`;
      tr.innerHTML = row.map((v) => `<td>${esc(v ?? '')}</td>`).join('') + `<td class="src">${esc(source)}</td>`;
      body.append(tr);
    }
    table.append(body);
    card.append(head, table);
    if (fileRows.length > FILE_ROWS || fileTotal > fileRows.length) {
      const more = document.createElement('div');
      more.className = 'dfoot';
      more.textContent = `Showing ${Math.min(FILE_ROWS, fileRows.length)} of ${fileTotal} rows from files.`;
      card.append(more);
    }
    if (!rows.length && !fileRows.length) {
      const none = document.createElement('div');
      none.className = 'dfoot';
      none.textContent = 'No facts yet: add a row, paste rows, or load a file.';
      card.append(none);
    }

    paste.innerHTML = '<textarea placeholder="One row per line; columns separated by tabs (as copied from a spreadsheet), commas or semicolons. A header row with the column names is skipped."></textarea>'
      + '<div class="dfoot"><button type="button" class="ghost small" data-act="add">Add rows</button><button type="button" class="ghost small" data-act="cancel">Cancel</button><span class="msg"></span></div>';
    paste.addEventListener('click', (e) => {
      const act = e.target.closest('button')?.dataset.act;
      if (act === 'cancel') paste.hidden = true;
      if (act !== 'add') return;
      const msg = paste.querySelector('.msg');
      let lines = parsePasted(paste.querySelector('textarea').value);
      if (lines.length && lines[0].map((x) => x.trim().toLowerCase()).join() === p.fields.map((f) => f.name.toLowerCase()).join()) lines = lines.slice(1);
      const added = [];
      for (const [n, cells] of lines.entries()) {
        if (cells.length !== p.fields.length) {
          msg.textContent = `line ${n + 1}: ${cells.length} column(s), ${p.name} has ${p.fields.length}`;
          return;
        }
        const lits = cells.map((v, c) => literalFor(p.fields[c].type, v));
        const bad = lits.indexOf(null);
        if (bad >= 0) {
          msg.textContent = `line ${n + 1}: '${cells[bad]}' is not ${p.fields[bad].type} (${p.fields[bad].name})`;
          return;
        }
        added.push(lits);
      }
      if (added.length) writeFacts(p.name, [...rows, ...added]);
    });
    card.append(paste);
    return card;
  }

  // ---- autocompletion ----

  const TYPES = [
    ['counter', 'numbers each derived fact'],
    ['int', 'integer'],
    ['real', 'floating point number'],
    ['date', 'date (kept as a string)'],
    ['string', 'text'],
    ['string[n]', 'text of at most n characters'],
  ];
  const COMPARISONS = [
    ['lt', 'lt(A, B): A < B'],
    ['gt', 'gt(A, B): A > B'],
    ['le', 'le(A, B): A ≤ B'],
    ['ge', 'ge(A, B): A ≥ B'],
    ['eq', 'eq(A, B): A = B; binds A when it is unbound'],
    ['ne', 'ne(A, B): A ≠ B'],
  ];
  const FUNCTIONS = [
    ['abs', 'abs(X)'],
    ['min', 'min(A, B); in a head, min(X) is an aggregate'],
    ['max', 'max(A, B); in a head, max(X) is an aggregate'],
    ['mod', 'mod(A, B)'],
    ['int', 'int(X): to an integer'],
    ['real', 'real(X): to a real'],
    ['str', 'str(X): to a string'],
    ['len', 'len(S): length of a string'],
    ['concat', 'concat(A, B, …)'],
    ['count', 'count() or count(X): aggregate, in a head'],
    ['sum', 'sum(X): aggregate, in a head'],
    ['avg', 'avg(X): aggregate, in a head'],
  ];
  const SECTIONS = ['declare', 'facts', 'rules', 'restrictions', 'goal'];
  const WORD_END = /[\p{L}_][\p{L}\p{N}_]*$/u;

  const popup = document.createElement('ul');
  popup.className = 'complete';
  popup.hidden = true;
  popup.setAttribute('role', 'listbox');
  src.parentElement.append(popup);
  let choices = [];
  let chosen = 0;
  let completing = null; // { start, pos }

  // Width of one character of the editor's font.
  const charWidth = (() => {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre;font:var(--code-size)/var(--code-line) var(--mono)';
    probe.textContent = 'M'.repeat(100);
    src.parentElement.append(probe);
    const w = probe.getBoundingClientRect().width / 100;
    probe.remove();
    return w || 8.4;
  })();

  function completionContext() {
    const pos = src.selectionStart;
    if (pos !== src.selectionEnd) return null;
    const text = src.value;
    const tok = tokenize(text).find(([a, b]) => a < pos && pos <= b);
    if (tok && (tok[2] === 'c' || tok[2] === 's')) return null; // no help inside comments and strings
    const before = text.slice(0, pos);
    const prefix = WORD_END.exec(before)?.[0] ?? '';
    const head = before.slice(0, pos - prefix.length);
    const sections = [...head.matchAll(/(?:^|\n)[ \t]*(declare|facts|rules|restrictions|goal)\b(?![ \t]*\()/gi)];
    const section = sections.length ? sections[sections.length - 1][1].toLowerCase() : '';
    return { pos, start: pos - prefix.length, prefix, head, section, text };
  }

  // Suggestions for the context; `typePosition` is true right after a field name.
  function suggestions(ctx) {
    const { prefix, head, section, text, pos } = ctx;
    const list = [];
    const add = (label, detail, insert, kind) => list.push({ label, detail, insert: insert ?? label, kind });
    const sinceItem = head.slice(head.lastIndexOf(';') + 1);
    if (section === 'declare') {
      if (/[(,]\s*[\p{L}_][\p{L}\p{N}_]*\s+$/u.test(sinceItem)) {
        TYPES.forEach(([t, d]) => add(t, d, t === 'string[n]' ? 'string[' : t, 'type'));
        return { list, typePosition: true };
      }
      if (/\)\s*$/.test(sinceItem)) {
        add('ext', 'its facts come from outside: a facts section or data files', 'ext', 'keyword');
        return { list, typePosition: false };
      }
      if (/[(,]\s*$/.test(sinceItem) || /[(,]\s*$/.test(head)) return { list: [], typePosition: false }; // a field name is being typed
    }
    if (/^[\p{Lu}_]/u.test(prefix)) {
      // the variables of the clause around the caret
      const end = text.indexOf(';', pos);
      const clause = sinceItem + text.slice(pos, end < 0 ? text.length : end);
      const seen = new Set();
      for (const m of clause.matchAll(/(?<![\p{L}\p{N}_'])[\p{Lu}_][\p{L}\p{N}_]*/gu)) {
        if (m[0] !== '_' && m[0] !== prefix) seen.add(m[0]);
      }
      [...seen].sort().forEach((v) => add(v, 'variable', v, 'var'));
      return { list, typePosition: false };
    }
    const atLineStart = /(^|\n)[ \t]*$/.test(head);
    if (atLineStart) SECTIONS.forEach((s) => add(s, 'section', s, 'section'));
    for (const p of outline?.preds ?? []) {
      add(p.name, `${p.name}(${p.fields.map((f) => `${f.name} ${f.type}`).join(', ')})${p.ext ? ' ext' : ''}`, `${p.name}(`, 'predicate');
    }
    if (section === 'restrictions') add('incorr_db', 'incorr_db(message) :- body; reports a violation', 'incorr_db(', 'restriction');
    if (section !== 'declare') {
      COMPARISONS.forEach(([n, d]) => add(n, d, `${n}(`, 'comparison'));
      FUNCTIONS.forEach(([n, d]) => add(n, d, `${n}(`, 'function'));
    }
    return { list, typePosition: false };
  }

  function closeCompletion() {
    popup.hidden = true;
    completing = null;
  }

  function updateCompletion(force) {
    const ctx = completionContext();
    if (!ctx) return closeCompletion();
    const { list, typePosition } = suggestions(ctx);
    const p = ctx.prefix.toLowerCase();
    const seen = new Set();
    choices = list
      .filter((c) => c.label.toLowerCase().startsWith(p) && c.label !== ctx.prefix)
      .filter((c) => !seen.has(c.label) && seen.add(c.label))
      .sort((a, b) => (a.label.startsWith(ctx.prefix) ? 0 : 1) - (b.label.startsWith(ctx.prefix) ? 0 : 1) || a.label.localeCompare(b.label));
    if (!choices.length || !(force || ctx.prefix.length >= 1 || typePosition)) return closeCompletion();
    completing = { start: ctx.start, pos: ctx.pos };
    chosen = 0;
    renderCompletion(ctx);
  }

  function renderCompletion(ctx) {
    popup.replaceChildren(...choices.map((c, i) => {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.className = i === chosen ? 'active' : '';
      li.innerHTML = `<span class="lbl">${esc(c.label)}</span><span class="kind">${esc(c.kind)}</span><span class="det">${esc(c.detail)}</span>`;
      li.addEventListener('mousedown', (e) => {
        e.preventDefault(); // keep the focus in the editor
        acceptCompletion(i);
      });
      return li;
    }));
    // Place the list under the caret (the editor's font is monospaced).
    const before = ctx.text.slice(0, ctx.start);
    const line = before.split('\n').length - 1;
    const col = before.length - before.lastIndexOf('\n') - 1;
    const style = getComputedStyle(src);
    const left = parseFloat(style.paddingLeft) + col * charWidth - src.scrollLeft;
    let top = parseFloat(style.paddingTop) + (line + 1) * LINE - src.scrollTop + 2;
    popup.hidden = false;
    const room = src.clientHeight - top;
    if (room < popup.offsetHeight && top - LINE - popup.offsetHeight > 0) top = top - LINE - popup.offsetHeight - 4;
    popup.style.left = `${Math.max(0, Math.min(left, src.clientWidth - popup.offsetWidth))}px`;
    popup.style.top = `${top}px`;
    popup.children[chosen]?.scrollIntoView({ block: 'nearest' });
  }

  function acceptCompletion(i) {
    const c = choices[i];
    if (!c || !completing) return;
    src.setRangeText(c.insert, completing.start, src.selectionStart, 'end');
    closeCompletion();
    src.dispatchEvent(new Event('input'));
    src.focus();
  }

  src.addEventListener('keydown', (e) => {
    if (e.key === ' ' && e.ctrlKey) {
      e.preventDefault();
      updateCompletion(true);
      return;
    }
    if (popup.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      chosen = (chosen + (e.key === 'ArrowDown' ? 1 : choices.length - 1)) % choices.length;
      [...popup.children].forEach((li, i) => li.classList.toggle('active', i === chosen));
      popup.children[chosen]?.scrollIntoView({ block: 'nearest' });
    } else if ((e.key === 'Enter' && !e.ctrlKey && !e.metaKey) || e.key === 'Tab') {
      e.preventDefault();
      e.stopImmediatePropagation(); // not a newline, not four spaces
      acceptCompletion(chosen);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeCompletion();
    }
  });
  src.addEventListener('input', (e) => {
    // Only typing opens the list; deleting updates it while it is open.
    if (e.inputType === 'insertText' || e.inputType === 'insertCompositionText') updateCompletion(false);
    else if (e.inputType?.startsWith('delete') && !popup.hidden) updateCompletion(false);
    else closeCompletion();
  });
  src.addEventListener('blur', closeCompletion);
  src.addEventListener('scroll', closeCompletion);
  src.addEventListener('click', closeCompletion);

  // ---- wiring ----

  function applyPragma(text) {
    const m = /\/\/\s*mode:\s*(compute|search|stable)/i.exec(text.slice(0, 400));
    if (!m) return;
    modeSel.value = { compute: '0', search: '2', stable: '3' }[m[1].toLowerCase()];
    writeStore(MODE_KEY, modeSel.value);
  }

  src.addEventListener('scroll', syncScroll);
  src.addEventListener('input', () => {
    render();
    writeStore(DRAFT_KEY, src.value);
    clearTimeout(checkTimer);
    checkTimer = setTimeout(check, 250);
  });
  src.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      runProgram();
    } else if (e.key === 'Tab' && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      src.setRangeText('    ', src.selectionStart, src.selectionEnd, 'end');
      src.dispatchEvent(new Event('input'));
    }
  });
  runBtn.addEventListener('click', runProgram);
  modeSel.addEventListener('change', () => {
    writeStore(MODE_KEY, modeSel.value);
    runProgram();
  });

  // The examples list shows which example is loaded. Once the text differs
  // from every example it shows "Edited program" -- a label, not a choice:
  // it cannot be selected and is hidden while an example is loaded unchanged.
  // Choosing an example (again) loads it.
  const examples = window.DLQ_EXAMPLES || [];
  const select = $('examples');
  const edited = new Option('Edited program', '');
  edited.disabled = true;
  select.append(edited, ...examples.map((ex, i) => new Option(`Example: ${ex.name}`, String(i))));
  function showLoadedExample() {
    const i = examples.findIndex((ex) => ex.source === src.value);
    edited.hidden = i >= 0;
    select.value = i >= 0 ? String(i) : '';
    select.title = i >= 0 ? 'Load an example program' : 'The program has been edited; choose an example to load it (your edits are replaced)';
  }
  select.addEventListener('change', () => {
    const ex = examples[Number(select.value)];
    if (!ex || select.value === '') {
      showLoadedExample();
      return;
    }
    src.value = ex.source;
    src.scrollTop = 0;
    modeSel.value = '0';
    applyPragma(ex.source);
    src.dispatchEvent(new Event('input'));
    runProgram();
  });
  src.addEventListener('input', showLoadedExample);

  async function init() {
    const saved = readStore(MODE_KEY);
    if (saved && [...modeSel.options].some((o) => o.value === saved)) modeSel.value = saved;
    src.value = readStore(DRAFT_KEY) ?? examples[0]?.source ?? '';
    showLoadedExample();
    render();
    runBtn.disabled = true;
    try {
      const b64 = window.DLQ_WASM_BASE64;
      if (!b64) throw new Error('web/dlq-wasm.js is missing: run node tools/build-web.mjs');
      const bin = atob(b64);
      wasmBytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) wasmBytes[i] = bin.charCodeAt(i);
      engine = await instantiate();
      runBtn.disabled = false;
      setStatus('ready — Ctrl+Enter runs');
      runProgram();
    } catch (e) {
      setStatus(e.message, true);
    }
  }

  init();
})();
