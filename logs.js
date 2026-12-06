// Logs: every macro run and loop round on every host, aggregated per macro, per macro × profile and
// per error (normalised, so one problem on many profiles is one line). Each host counts its own
// runs.jsonl; this page's host merges them (GET /api/logs). Click a row for the runs behind it.
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = t => { if (!t) return '—'; const s = Math.round((Date.now() - t) / 1000); return s < 60 ? s + 's ago' : s < 3600 ? Math.floor(s / 60) + 'm ago' : s < 86400 ? Math.floor(s / 3600) + 'h ago' : new Date(t).toLocaleDateString() + ' ' + new Date(t).toLocaleTimeString().slice(0, 5); };
const dur = ms => ms < 60000 ? (ms / 1000).toFixed(1) + 's' : Math.floor(ms / 60000) + 'm ' + Math.round(ms % 60000 / 1000) + 's';
const pct = (ok, n) => n ? Math.round(100 * ok / n) : 0;
const rateCell = (ok, n) => { const p = pct(ok, n); return `<span class="rate ${p >= 95 ? 'ok' : p >= 70 ? 'warn' : 'bad'}">${n ? p + '%' : '—'}</span><span class="meter"><i style="width:${p}%"></i></span>`; };
let D = null, sort = { e: ['count', -1], m: ['failed', -1], p: ['failed', -1] }, sel = null;

async function api(p) {
  const r = await fetch('/api/' + p);
  if (r.status === 401) { (window.top || window).location.reload(); throw new Error('login required'); }
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || r.statusText); return j;
}
async function load() {
  $('info').textContent = 'loading…';
  try { D = await api(`logs?hours=${$('hours').value}&play=${$('fPlay').checked ? 1 : 0}`); render(); }
  catch (e) { $('info').textContent = e.message; }
}
function filtered() {
  const m = $('fMacro').value, h = $('fHost').value, pf = $('fProf').value.trim().toLowerCase();
  const pairs = D.pairs.filter(a => (!m || a.macro === m) && (!h || a.host === h) && (!pf || a.profile.toLowerCase().includes(pf)));
  const okPair = a => !$('fFail').checked || a.failed > 0;
  const errors = D.errors.filter(g => (!m || g.macro === m) && (!h || Object.keys(g.profiles).some(p => p.startsWith(h + ':'))) && (!pf || Object.keys(g.profiles).some(p => p.toLowerCase().includes(pf))));
  return { pairs: pairs.filter(okPair), allPairs: pairs, errors };
}
function sortBy(list, [k, dir]) { return list.sort((a, b) => { const x = a[k], y = b[k]; return (typeof x === 'string' ? x.localeCompare(y) : (x || 0) - (y || 0)) * dir; }); }
function render() {
  // filter lists
  const macros = [...new Set(D.pairs.map(a => a.macro))].sort();
  const keepM = $('fMacro').value; $('fMacro').innerHTML = '<option value="">all macros</option>' + macros.map(m => `<option ${m === keepM ? 'selected' : ''}>${esc(m)}</option>`).join('');
  const keepH = $('fHost').value; $('fHost').innerHTML = '<option value="">all hosts</option>' + D.hosts.map(h => `<option value="${esc(h.name)}" ${h.name === keepH ? 'selected' : ''}>${esc(h.name)}${h.ok ? '' : ' ✗'}</option>`).join('');
  const down = D.hosts.filter(h => !h.ok);
  $('info').innerHTML = `updated ${new Date().toLocaleTimeString()}${down.length ? ` · <span class="bad">not answering: ${down.map(h => esc(h.name)).join(', ')}</span>` : ''}`;
  const { pairs, allPairs, errors } = filtered();

  // cards
  const runs = allPairs.reduce((s, a) => s + a.runs, 0), ok = allPairs.reduce((s, a) => s + a.ok, 0), fail = runs - ok, fires = allPairs.reduce((s, a) => s + a.fires, 0);
  const badProfiles = new Set(allPairs.filter(a => a.failed).map(a => a.profile)).size;
  $('cards').innerHTML = [['Runs', runs], ['Success', runs ? pct(ok, runs) + '%' : '—', runs && pct(ok, runs) < 90 ? 'bad' : 'ok'], ['Failed', fail, fail ? 'bad' : ''], ['Loop fires', fires], ['Profiles with failures', badProfiles, badProfiles ? 'warn' : ''], ['Error kinds', errors.length]]
    .map(([k, v, c]) => `<div class="card"><div class="k">${k}</div><div class="v ${c || ''}">${v}</div></div>`).join('');

  // chart (hourly, whole window, all macros)
  const H = +$('hours').value, end = Math.floor(Date.now() / 3600000) * 3600000, start = end - (Math.min(H, 168) - 1) * 3600000;
  const by = new Map(D.hourly.map(b => [b.t, b])); const max = Math.max(1, ...D.hourly.map(b => b.ok + b.failed));
  const bars = []; for (let t = start; t <= end; t += 3600000) { const b = by.get(t) || { ok: 0, failed: 0 }; bars.push(`<div title="${new Date(t).toLocaleString()} · ${b.ok} ok · ${b.failed} failed"><span class="o" style="height:${b.ok / max * 64}px"></span><span class="f" style="height:${b.failed / max * 64}px"></span></div>`); }
  $('chart').innerHTML = bars.join(''); $('chartAxis').innerHTML = `<span>${new Date(start).toLocaleString().slice(0, -3)}</span><span>now</span>`;

  // errors grouped
  sortBy(errors, sort.e);
  $('errs').innerHTML = errors.map((g, i) => { const ps = Object.entries(g.profiles).sort((a, b) => b[1] - a[1]);
    return `<tr class="row ${sel && sel.kind === 'e' && sel.i === i ? 'sel' : ''}" data-e="${i}"><td class="num bad">${g.count}</td><td>${esc(g.macro)}</td><td class="err">${esc(g.key)}</td><td class="chips">${ps.slice(0, 8).map(([p, n]) => `<span>${esc(p)}${n > 1 ? ' ×' + n : ''}</span>`).join('')}${ps.length > 8 ? `<span>+${ps.length - 8} more</span>` : ''}</td><td class="num dim">${ago(g.last)}</td></tr>`; }).join('') || '<tr><td colspan="5" class="empty">no failures in this window 🎉</td></tr>';
  $('errs')._list = errors;

  // per macro
  const mm = new Map();
  for (const a of allPairs) { const m = mm.get(a.macro) || { macro: a.macro, runs: 0, ok: 0, failed: 0, fires: 0, profiles: 0, last: 0 }; m.runs += a.runs; m.ok += a.ok; m.failed += a.failed; m.fires += a.fires; m.profiles++; m.last = Math.max(m.last, a.last); mm.set(a.macro, m); }
  const ml = [...mm.values()].map(m => ({ ...m, rate: m.runs ? m.ok / m.runs : 1, top: errors.filter(g => g.macro === m.macro).sort((a, b) => b.count - a.count)[0] }));
  sortBy(ml, sort.m);
  $('macros').innerHTML = ml.map(m => `<tr class="row" data-m="${esc(m.macro)}"><td>${esc(m.macro)}</td><td class="num">${m.runs}</td><td class="num">${rateCell(m.ok, m.runs)}</td><td class="num ${m.failed ? 'bad' : 'dim'}">${m.failed}</td><td class="num">${m.fires || '—'}</td><td class="num">${m.profiles}</td><td class="err">${m.top ? `${esc(m.top.key)} <span class="dim">×${m.top.count}</span>` : '<span class="dim">—</span>'}</td><td class="num dim">${ago(m.last)}</td></tr>`).join('') || '<tr><td colspan="8" class="empty">no runs in this window</td></tr>';

  // per macro × profile
  const pl = pairs.map(a => ({ ...a, rate: a.runs ? a.ok / a.runs : 1 }));
  sortBy(pl, sort.p);
  $('pairs').innerHTML = pl.map((a, i) => { const st = Object.entries(a.steps).sort((x, y) => y[1] - x[1]);
    return `<tr class="row ${sel && sel.kind === 'p' && sel.key === a.macro + '|' + a.profile ? 'sel' : ''}" data-p="${i}"><td>${esc(a.macro)}</td><td>${esc(a.profile)}</td><td class="num">${a.runs}</td><td class="num">${rateCell(a.ok, a.runs)}</td><td class="num ${a.failed ? 'bad' : 'dim'}">${a.failed}</td><td class="dim">${st.length ? st.slice(0, 3).map(([s, n]) => `step ${s} ×${n}`).join(', ') : '—'}</td><td class="err">${a.failed ? esc(a.lastError).slice(0, 160) : '<span class="dim">—</span>'}</td><td class="num dim">${ago(a.last)}</td></tr>`; }).join('') || '<tr><td colspan="8" class="empty">nothing matches</td></tr>';
  $('pairs')._list = pl;
}

// sorting
document.querySelectorAll('th[data-s]').forEach(th => th.onclick = () => {
  const t = th.closest('table').querySelector('tbody').id === 'errs' ? 'e' : th.dataset.t;
  const k = th.dataset.s; sort[t] = [k, sort[t][0] === k ? -sort[t][1] : (['macro', 'profile', 'key'].includes(k) ? 1 : -1)]; render();
});
// drill-down
async function openRuns(title, qs) {
  const d = $('detail'); d.hidden = false;
  d.innerHTML = `<div class="bar"><b style="flex:1">${title}</b><button id="close">Close</button></div><div class="dim">loading runs…</div>`;
  $('close').onclick = () => { d.hidden = true; sel = null; render(); };
  try {
    const { runs } = await api(`logs-runs?hours=${$('hours').value}&play=${$('fPlay').checked ? 1 : 0}&limit=40&${qs}`);
    d.innerHTML = `<div class="bar"><b style="flex:1">${title}</b><button id="close">Close</button></div><div class="dim">${runs.length} most recent run(s)</div>` + runs.map(r => `
      <div class="run"><div><span class="${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓ ok' : '✗ failed'}</span> · ${esc(r.profile)} · ${esc(r.macro)}${r.watch ? ' <span class="dim">(loop)</span>' : ''} · <span class="dim">${new Date(r.started).toLocaleString()} · ${dur(r.ms || 0)}</span></div>
      ${r.ok ? '' : `<div class="err">${esc(r.error)}</div>`}
      <div style="margin-top:4px">${(r.steps || []).map(s => `<div class="step"><span class="${s.ok ? 'ok' : 'bad'}">${s.ok ? '✓' : '✗'}</span> ${s.i}. <b>${esc(s.type)}</b> — ${esc(s.detail)} <span class="dim">(${dur(s.ms || 0)})</span></div>`).join('')}</div>
      ${r.shot ? `<div style="margin-top:4px"><a href="/api/runshot/${encodeURIComponent(r.id)}" target="_blank" style="color:var(--acc)">what the page looked like when it failed</a></div>` : ''}</div>`).join('');
    $('close').onclick = () => { d.hidden = true; sel = null; render(); };
  } catch (e) { d.querySelector('.dim').textContent = e.message; }
}
$('errs').onclick = e => { const tr = e.target.closest('tr[data-e]'); if (!tr) return; const g = $('errs')._list[+tr.dataset.e]; sel = { kind: 'e', i: +tr.dataset.e }; render();
  openRuns(`${esc(g.macro)} · <span class="err">${esc(g.key)}</span>`, new URLSearchParams({ macro: g.macro, error: g.key }).toString()); };
$('pairs').onclick = e => { const tr = e.target.closest('tr[data-p]'); if (!tr) return; const a = $('pairs')._list[+tr.dataset.p]; sel = { kind: 'p', key: a.macro + '|' + a.profile }; render();
  openRuns(`${esc(a.macro)} on ${esc(a.profile)}`, new URLSearchParams({ macro: a.macro, profile: a.profile }).toString()); };
$('macros').onclick = e => { const tr = e.target.closest('tr[data-m]'); if (!tr) return; $('fMacro').value = tr.dataset.m; render(); };
for (const id of ['fMacro', 'fHost', 'fFail']) $(id).onchange = render;
$('fProf').oninput = () => D && render();
$('hours').onchange = load; $('fPlay').onchange = load; $('refresh').onclick = load;
load(); setInterval(() => { if (!document.hidden) load(); }, 20000);
