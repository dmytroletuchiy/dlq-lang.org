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
    safeCall(src.value, modeCode() | 8).then((r) => showDiags(r.diagnostics), (e) => setStatus(`engine error: ${e.message}`, true));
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
      $('table').replaceChildren();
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

    const items = [
      ...answers.map((a) => ({ key: a.goal, label: a.goal, count: a.rows.length, cls: 'answer', title: 'answers of the goal', table: { columns: a.columns, rows: a.rows } })),
      ...rels.map((rel) => ({ key: rel.name, label: rel.name, count: rel.rows.length, cls: rel.ext ? 'ext' : '', title: rel.ext ? 'ext (given facts)' : 'derived; click a row to see how it was derived', table: rel })),
    ];
    if (!items.some((x) => x.key === activeTab)) activeTab = items[0]?.key ?? null;
    $('tabs').replaceChildren(...items.map((it) => {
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
      return b;
    }));
    currentRels = rels;
    showTable(items.find((x) => x.key === activeTab)?.table);
    refreshGraphs();
  }

  const MAX_ROWS = 2000;

  function showTable(t) {
    const wrap = $('table');
    if (!t) { wrap.replaceChildren(); return; }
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

  function download(name, text, type) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }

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
      chip.textContent = f.name;
      const x = document.createElement('button');
      x.type = 'button';
      x.textContent = '×';
      x.title = `remove ${f.name}`;
      x.addEventListener('click', () => {
        dataFiles.splice(i, 1);
        engine.dlq_data_clear();
        for (const g of dataFiles) g.report = addData(engine, g.name, g.bytes);
        showData();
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
    runProgram();
  });

  $('exportSql').addEventListener('click', async () => {
    if (!engine) return;
    let r;
    try {
      r = await safeCall(src.value, modeCode() | 4);
    } catch (e) {
      setStatus(`engine error: ${e.message}`, true);
      return;
    }
    if (!r.sql) {
      setStatus('nothing to export: the program did not run', true);
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([r.sql], { type: 'application/sql' }));
    a.download = 'dlq-model.sql';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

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

  const examples = window.DLQ_EXAMPLES || [];
  const select = $('examples');
  select.append(new Option('Examples…', ''), ...examples.map((ex, i) => new Option(ex.name, String(i))));
  select.addEventListener('change', () => {
    const ex = examples[Number(select.value)];
    select.value = '';
    if (!ex) return;
    src.value = ex.source;
    src.scrollTop = 0;
    modeSel.value = '0';
    applyPragma(ex.source);
    src.dispatchEvent(new Event('input'));
    runProgram();
  });

  async function init() {
    const saved = readStore(MODE_KEY);
    if (saved && [...modeSel.options].some((o) => o.value === saved)) modeSel.value = saved;
    src.value = readStore(DRAFT_KEY) ?? examples[0]?.source ?? '';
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
