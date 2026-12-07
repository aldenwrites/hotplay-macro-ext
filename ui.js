const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = t => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? s + 's ago' : s < 3600 ? Math.floor(s / 60) + 'm ago' : new Date(t).toLocaleString(); };
const dur = ms => ms < 60000 ? (ms / 1000).toFixed(1) + 's' : Math.floor(ms / 60000) + 'm ' + Math.round(ms % 60000 / 1000) + 's';

let view = 'prime', S = null, mode = 'click', viewport = null, shotBusy = false, selected = new Set(), openRun = null;
let M = { id: null, name: '', steps: [] }, dirty = false, hl = -1, results = {};

async function api(p, body) {
  const r = await fetch('/api/' + p, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-macro': '1' }, body: JSON.stringify(body) });
  if (r.status === 401 && p !== 'login') { showLogin(); throw new Error('login required'); }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
function toast(msg, bad) { const t = $('#toast'); t.textContent = msg; t.className = bad ? 'bad' : ''; t.style.display = 'block'; clearTimeout(t._h); t._h = setTimeout(() => t.style.display = 'none', bad ? 6000 : 3000); }
function showLogin() { $('#app').hidden = true; $('#login').hidden = false; $('#pin').focus(); }

$('#loginForm').onsubmit = async e => {
  e.preventDefault();
  try { await api('login', { pin: $('#pin').value }); $('#login').hidden = true; start(); } catch (er) { $('#loginErr').textContent = er.message; }
};
$('#logout').onclick = async () => { await api('logout', {}).catch(() => {}); showLogin(); };

// ---- state ------------------------------------------------------------------
let openFromUrl = new URLSearchParams(location.search).get('m');
async function poll() {
  try {
    S = await api('state'); renderState();
    // opened from the toolbar popup on one macro (app.html?m=<id>): show it once
    if (openFromUrl && S.macros.some(m => m.id === openFromUrl)) { openMacro(openFromUrl); $('#macroSel').value = openFromUrl; }
    openFromUrl = null;
  } catch {}
}
function prof() { return $('#prof').value; }
function renderState() {
  // signed-out profiles are not listed at all (the server leaves them out)
  const sel = $('#prof'), names = S.profiles.map(p => p.name + p.account).join(',');
  if (sel._names !== names) {
    const keep = sel.value || localStorage.getItem('hm-prof');
    sel.innerHTML = S.profiles.map(p => `<option value="${esc(p.name)}">${esc(p.name)}${p.account ? ' · ' + esc(p.account.replace(/@.*/, '')) : ''}</option>`).join('');
    sel._names = names;
    if (keep && S.profiles.some(p => p.name === keep)) sel.value = keep;
    if (!selected.size) S.profiles.forEach(p => selected.add(p.name));
    for (const n of [...selected]) if (!S.profiles.some(p => p.name === n)) selected.delete(n);
    if (sel.value !== keep) { $('#tabs').innerHTML = ''; }
    loadShot();
  }
  $('#hiddenInfo').textContent = S.signedOut.length ? `${S.signedOut.length} signed-out profile${S.signedOut.length === 1 ? '' : 's'} hidden (${S.signedOut.join(', ')})` : '';
  const p = S.profiles.find(p => p.name === prof()) || {};
  $('#profInfo').innerHTML = p.up ? `${p.tabs} tab${p.tabs === 1 ? '' : 's'} · ${esc(p.title).slice(0, 70)}` : '<span class="bad">browser not reachable</span>';
  const busy = Object.entries(S.busy).filter(([, b]) => b.kind === 'run');
  const W = S.watchers || [];
  // fleet: which hosts answer, and a select button per host
  const H = S.hosts || [];
  $('#hosts').innerHTML = H.length ? H.map(h => `<span title="${esc(h.ok ? h.profiles + ' profiles' : h.error || 'down')}" style="color:var(${h.ok ? '--ok' : '--bad'})">${esc(h.name)}${h.ok ? '' : ' ✗'}</span>`).join(' ') + ' ·' : '';
  const hb = H.map(h => `<button data-selhost="${esc(h.name)}" ${h.ok ? '' : 'disabled'} title="select only ${esc(h.name)}'s profiles">${esc(h.name)}</button>`).join('');
  if ($('#selHosts')._last !== hb) { $('#selHosts').innerHTML = hb; $('#selHosts')._last = hb; }
  $('#running').innerHTML = busy.length || S.queue.length || W.length ? [busy.length ? `<span class="warn">${busy.length} running</span>` : '', S.queue.length ? `${S.queue.length} queued` : '', W.length ? `<span style="color:var(--acc)">${W.length} watching</span>` : ''].filter(Boolean).join(' · ') : 'idle';
  const b = S.busy[prof()];
  $('#viewBusy').hidden = !b || b.kind !== 'run';
  if (b && b.kind === 'run') $('#viewBusy').textContent = `running "${b.macro}" · step ${b.step + 1}`;

  // macros list
  const ms = $('#macroSel'), keep = M.id;
  const opts = '<option value="">— pick a macro —</option>' + S.macros.map(m => `<option value="${m.id}">${esc(m.name)} (${m.steps.length})${m.schedule && m.schedule.enabled ? ' ⟳' : ''}</option>`).join('');
  if (ms._last !== opts) { ms.innerHTML = opts; ms._last = opts; ms.value = keep || ''; }
  // profiles to run on
  const html = S.profiles.map(p => {
    const bb = S.busy[p.name];
    return `<label title="${esc((p.account ? p.account + ' · ' : '') + p.title)}"><input type="checkbox" value="${esc(p.name)}" ${selected.has(p.name) ? 'checked' : ''} ${p.up ? '' : 'disabled'}> ${esc(p.name)}${p.account ? ` <span class="dim">${esc(p.account.replace(/@.*/, '').slice(0, 14))}</span>` : ''} ${!p.up ? '<span class="bad">down</span>' : bb && bb.kind === 'run' ? '<span class="warn">running</span>' : W.some(w => w.profile === p.name) ? '<span style="color:var(--acc)">watching</span>' : ''}</label>`;
  }).join('');
  if ($('#profs')._last !== html) { $('#profs').innerHTML = html; $('#profs')._last = html; }
  $('#selCount').textContent = `${selected.size} selected`;
  const m = S.macros.find(x => x.id === M.id);
  const scanMacro = M.steps.some(st => st.type === 'scan');
  $('#runNow').textContent = scanMacro ? '⟳ Start loop' : 'Run once now';
  $('#runNow').title = scanMacro ? 'runs 24/7 on each selected profile until you press Stop: waits for the Scan trigger, runs the steps after it, then waits again. It remembers what it already fired on (the same video/ad, a button still showing), also across restarts, and restarts itself after an error.' : '';
  renderWatches(W);
  const sc = m && m.schedule;
  const mine = W.filter(w => w.macroId === M.id);
  if (scanMacro) { $('#schedInfo').innerHTML = mine.length ? `<span style="color:var(--acc)">looping now</span> on ${mine.map(w => `<b>${esc(w.profile)}</b> (${esc(w.state)} · fired ${w.fired}×${w.failed ? `, <span class="bad">${w.failed} failed</span>` : ''}${w.lastFired ? `, last ${ago(w.lastFired)}` : ''})`).join(', ')} — press Stop in the Watching table to end it` : 'not looping anywhere: tick profiles and press ⟳ Start loop'; renderRuns(); return; }
  $('#schedInfo').innerHTML = sc && sc.enabled ? `<span class="ok">repeating</span> every ${sc.every_min} min on ${sc.profiles.length} profile(s): ${esc(sc.profiles.join(', '))}` : m ? 'not repeating' : '';
  renderRuns();
}

function renderWatches(W) {
  $('#watchBox').hidden = !W.length;
  const rows = W.map(w => `<tr><td>${esc(w.profile)}</td><td>${esc(w.macro || '?')}</td><td>${esc(w.state)}${w.why && /scanning/.test(w.state) ? ` <span class="dim">(${esc(w.why)})</span>` : ''}</td><td>${w.fired}${w.failed ? ` <span class="bad">(${w.failed} failed)</span>` : ''}${w.restarts ? ` <span class="warn" title="restarted itself after an error">↻${w.restarts}</span>` : ''}</td><td>${w.lastFired ? ago(w.lastFired) : '—'}</td><td><button data-stopw="${esc(w.profile)}" class="danger" title="stop everything on this profile">Stop</button></td></tr>`).join('');
  if ($('#watches')._last !== rows) { $('#watches').innerHTML = rows; $('#watches')._last = rows; }
}
$('#watches').onclick = async e => { const b = e.target.closest('[data-stopw]'); if (!b) return; try { const r = await api('stop', { profile: b.dataset.stopw }); toast(r.msg); poll(); } catch (er) { toast(er.message, true); } };

function renderRuns() {
  const rows = S.runs.slice(0, 60).map(r => {
    const res = r.ok ? '<span class="ok">ok</span>' : `<span class="bad">${esc(r.error || 'failed')}</span>`;
    let h = `<tr class="r" data-id="${r.id}"><td>${ago(r.started)}</td><td>${esc(r.profile)}</td><td>${esc(r.macro)}${r.watch ? ' <span style="color:var(--acc)" title="started by its Scan step">(scan)</span>' : ''}</td><td>${res}</td><td>${dur(r.ms)}</td><td class="dim">${esc(r.by)}</td></tr>`;
    if (openRun === r.id) h += `<tr class="detail"><td colspan="6">${r.steps.map(s => `<div><span class="${s.ok ? 'ok' : 'bad'}">${s.ok ? '✓' : '✗'}</span> ${s.i}. <b>${s.type}</b> — ${esc(s.detail)} <span class="dim">(${dur(s.ms)})</span></div>`).join('')}${r.shot ? `<div style="margin-top:6px"><a href="/api/runshot/${r.id}" target="_blank" style="color:var(--acc)">what the page looked like when it failed</a></div>` : ''}</td></tr>`;
    return h;
  }).join('');
  if ($('#runs')._last !== rows) { $('#runs').innerHTML = rows || '<tr><td colspan="6" class="dim">no runs yet</td></tr>'; $('#runs')._last = rows; }
}
$('#runs').onclick = e => { const tr = e.target.closest('tr.r'); if (!tr) return; openRun = openRun === tr.dataset.id ? null : tr.dataset.id; $('#runs')._last = null; renderRuns(); };

// ---- live view --------------------------------------------------------------
async function loadShot() {
  if (shotBusy || !prof()) return;
  shotBusy = true;
  try {
    const r = await fetch(`/api/shot/${encodeURIComponent(prof())}?where=${view}&t=${Date.now()}`);
    if (r.status === 401) return showLogin();
    if (!r.ok) {
      const msg = (await r.json().catch(() => ({}))).error || r.statusText;
      if (/^NEWEST/.test(msg)) { $('#viewEmpty').hidden = false; $('#viewEmpty').textContent = 'No NEWEST tab is open. Record a click on PRIME that opens one, or add a "New tab" step.'; $('#shot').style.visibility = 'hidden'; loadTabs(); return; }
      throw new Error(msg);
    }
    $('#viewEmpty').hidden = true; $('#shot').style.visibility = '';
    const vp = (r.headers.get('x-viewport') || '').split('x').map(Number);
    viewport = { w: vp[0], h: vp[1] };
    const blob = await r.blob();
    const img = $('#shot'), old = img.src;
    img.src = URL.createObjectURL(blob);
    if (old) URL.revokeObjectURL(old);
    loadTabs();
  } catch (e) { toast('screenshot: ' + e.message, true); }
  finally { shotBusy = false; }
}
async function loadTabs() {
  try {
    const { tabs } = await api(`tabs/${encodeURIComponent(prof())}`);
    $('#tabs').innerHTML = tabs.map(t => `<span class="chip ${t.role}" data-role="${t.role}" title="${esc(t.url)}">${t.role !== 'other' ? `<span class="tag">${t.role.toUpperCase()}</span>` : ''}${esc(t.title || t.url)}</span>`).join('');
  } catch {}
}
$('#tabs').onclick = e => { const c = e.target.closest('.chip'); if (c && c.dataset.role !== 'other') setView(c.dataset.role); };
function setView(v) {
  view = v;
  $$('[data-view]').forEach(b => b.classList.toggle('on', b.dataset.view === v));
  $('#viewNote').textContent = v === 'newest' ? 'steps you record now act on NEWEST' : 'steps you record now act on PRIME';
  drawMarks(); loadShot();
}
$$('[data-view]').forEach(b => b.onclick = () => setView(b.dataset.view));
$('#shot').onload = drawMarks;
window.addEventListener('resize', drawMarks);
$('#refresh').onclick = loadShot;
$('#prof').onchange = () => { localStorage.setItem('hm-prof', prof()); $('#tabs').innerHTML = ''; setView('prime'); };
$$('[data-mode]').forEach(b => b.onclick = () => { mode = b.dataset.mode; $$('[data-mode]').forEach(x => x.classList.toggle('on', x === b)); setInspect(); });

// ---- Button / Scan mode: a box follows the element under the mouse -------------
// The server lists every element under the point, innermost first (a play button, the controls bar
// around it, the player…). The box shows the default one; the mouse wheel steps inner/outer.
const insp = { busy: false, want: null, list: null, idx: 0, at: null, key: '' };
let lastShotAt = 0;
const inspecting = () => mode === 'button' || mode === 'scan';
function setInspect() { $('#view').classList.toggle('inspect', inspecting()); if (!inspecting()) hideBox(); }
function hideBox() { $('#hoverBox').hidden = true; insp.list = null; insp.at = null; }
function showBox(el, cls = '', note = '') {
  const img = $('#shot'), hb = $('#hoverBox');
  if (!el || !viewport || !img.naturalWidth) { $('#hoverBox').hidden = true; return; }
  const k = img.clientWidth / viewport.w, [x, y, w, h] = el.box;
  Object.assign(hb.style, { left: x * k + 'px', top: y * k + 'px', width: Math.max(4, w * k) + 'px', height: Math.max(4, h * k) + 'px' });
  hb.className = 'hoverbox' + (el.clickable ? '' : ' weak') + (cls ? ' ' + cls : '') + (y * k < 18 ? ' below' : '');
  hb.firstChild.textContent = el.label + (note ? '  ' + note : '');
  hb.hidden = false;
}
function showCurrent() {
  if (!insp.list || !insp.list.length) { $('#hoverBox').hidden = true; return; }
  const n = insp.list.length, el = insp.list[insp.idx];
  showBox(el, '', `${insp.idx + 1}/${n}${n > 1 ? ' · wheel: ↓ inner ↑ outer' : ''}${el.clickable ? '' : ' · not a button'}`);
}
async function inspectAt(x, y) {
  insp.want = [x, y];
  if (insp.busy) return;                      // the newest position is asked for when this one returns
  insp.busy = true;
  try {
    while (insp.want) {
      const [qx, qy] = insp.want; insp.want = null;
      const r = await api(`inspect/${encodeURIComponent(prof())}`, { x: qx, y: qy, where: view });
      if (!inspecting()) break;
      const el = r.el;
      if (!el || !el.list || !el.list.length) { insp.list = null; insp.at = [qx, qy]; $('#hoverBox').hidden = true; continue; }
      // same stack as before (the mouse moved within it): keep the level the user stepped to
      const key = el.list.map(e => e.label).join('|');
      if (key !== insp.key || insp.idx >= el.list.length) insp.idx = el.def;
      insp.key = key; insp.list = el.list; insp.at = [qx, qy];
      showCurrent();
    }
    // the hover changed the page (YouTube shows its controls under a mouse): fetch a fresh picture
    if (inspecting() && Date.now() - lastShotAt > 1200) setTimeout(loadShot, 250);
  } catch { $('#hoverBox').hidden = true; }
  finally { insp.busy = false; }
}
$('#shot').addEventListener('mousemove', e => {
  if (!inspecting() || !viewport) return;
  const r = e.currentTarget.getBoundingClientRect();
  const x = Math.round((e.clientX - r.left) / r.width * viewport.w), y = Math.round((e.clientY - r.top) / r.height * viewport.h);
  if (insp.at && Math.abs(insp.at[0] - x) < 3 && Math.abs(insp.at[1] - y) < 3) return;
  inspectAt(x, y);
});
$('#shot').addEventListener('wheel', e => {
  if (!inspecting() || !insp.list || insp.list.length < 2) return;
  e.preventDefault();
  insp.idx = Math.max(0, Math.min(insp.list.length - 1, insp.idx + (e.deltaY < 0 ? 1 : -1)));
  showCurrent();
}, { passive: false });
$('#shot').addEventListener('mouseleave', () => { $('#hoverBox').hidden = true; insp.at = null; });
window.addEventListener('resize', () => insp.list && showCurrent());
// a fresh picture: the page may have moved, so ask again where the mouse is
$('#shot').addEventListener('load', () => { lastShotAt = Date.now(); if (inspecting() && insp.at && !$('#hoverBox').hidden) { const a = insp.at; insp.at = null; inspectAt(a[0], a[1]); } });

$('#shot').onclick = async e => {
  if (!viewport) return;
  const img = e.currentTarget, r = img.getBoundingClientRect();
  const x = Math.round((e.clientX - r.left) / r.width * viewport.w), y = Math.round((e.clientY - r.top) / r.height * viewport.h);
  if (mode === 'button' || mode === 'scan') {
    if (mode === 'scan' && M.steps.some(s => s.type === 'scan')) return toast('this macro already has a Scan step (one per macro)', true);
    let r;
    const cur = insp.list && insp.at && insp.list[insp.idx];
    const inBox = cur && x >= cur.box[0] - 2 && y >= cur.box[1] - 2 && x <= cur.box[0] + cur.box[2] + 2 && y <= cur.box[1] + cur.box[3] + 2;
    const at = inBox ? { x: insp.at[0], y: insp.at[1], idx: insp.idx } : { x, y };
    try { r = await api(`pick/${encodeURIComponent(prof())}`, { ...at, where: view }); } catch (er) { return toast(er.message, true); }
    if (r.box) { showBox({ box: r.box, clickable: true, label: '✓ ' + btnName(r.target) }, 'picked'); setTimeout(showCurrent, 900); }
    const t = r.target;
    if (!t.text && !t.label && !t.id && !t.href && !t.cls.length) return toast('nothing there identifies a button (no words, id, link or class) — use a point Click instead', true);
    if (mode === 'scan') {
      // the scan starts everything below it, so it goes first
      M.steps.unshift({ type: 'scan', target: t, x, y, where: view, every: 1, rearm: 'gone', cooldown: 5 }); results = {};
      M.viewport ||= viewport; setDirty(); renderSteps();
      toast(`scan: ${btnName(t)} — added as step 1; the steps below it run each time it appears`);
      if ($('#live').checked) await tryStep(0);
      return;
    }
    M.steps.push({ type: 'button', target: t, x, y, timeout: 10, where: view }); M.viewport ||= viewport; setDirty(); renderSteps();
    toast(`button: ${btnName(t)}`);
    if ($('#live').checked) await tryStep(M.steps.length - 1);
    return;
  }
  const step = { ...(mode === 'click' ? { type: 'click', x, y } : mode === 'double' ? { type: 'click', x, y, double: true } : mode === 'move' ? { type: 'move', x, y } : { type: 'scroll', x, y, dy: mode === 'down' ? 600 : -600 }), where: view };
  M.steps.push(step); M.viewport ||= viewport; setDirty(); renderSteps();
  if ($('#live').checked) await tryStep(M.steps.length - 1);
};

function drawMarks() {
  const img = $('#shot');
  if (!viewport || !img.naturalWidth) return;
  const k = img.clientWidth / viewport.w;
  $('#marks').innerHTML = M.steps.map((s, i) => ['click', 'button', 'scan', 'move', 'scroll'].includes(s.type) && s.x !== undefined && (s.where || 'prime') === view
    ? `<div class="mark ${s.type} ${i === hl ? 'hl' : ''}" style="left:${s.x * k}px;top:${s.y * k}px">${i + 1}</div>` : '').join('');
}

// ---- steps ------------------------------------------------------------------
function setDirty(v = true) { dirty = v; $('#dirty').textContent = v ? 'unsaved changes' : ''; }
// the recorded button and how a run finds it (Button and Scan steps)
function targetFields(s, i) {
  return `<span class="btnfp" title="${esc(JSON.stringify(s.target))}">${esc(btnName(s.target))}</span>
      <select data-i="${i}" data-k="match" title="how a run finds this button">
        <option value="words" ${s.match !== 'any' && s.match !== 'selector' ? 'selected' : ''}>same words</option>
        <option value="any" ${s.match === 'any' ? 'selected' : ''} ${s.target.rel ? '' : 'disabled'}>any words · same place</option>
        <option value="selector" ${s.match === 'selector' ? 'selected' : ''}>CSS / XPath selector</option></select>
      ${s.match === 'selector'
        ? `<input data-i="${i}" data-k="target.sel" value="${esc(s.target.sel || '')}" style="width:320px;font-family:ui-monospace,monospace;font-size:12px" placeholder="#movie_player .ytp-ad-button   or   //div[@id='ad']/a[1]" title="a CSS selector, or an XPath when it starts with / or ( — the element must match it; its words and position do not count. If several match, the visible one nearest the recorded spot is used."> <span class="dim" id="selc-${i}"></span>`
        : s.match === 'any'
        ? `<span class="dim" title="same kind of element (tag, classes) near the same spot ${s.target.rel && s.target.rel.in ? 'inside #' + esc(s.target.rel.in) : 'in the window'}; the words can be anything">at ${Math.round(s.target.rel.fx * 100)}%,${Math.round(s.target.rel.fy * 100)}% of ${s.target.rel.in ? '#' + esc(s.target.rel.in) : 'the window'}</span>`
        : `<span class="dim">words</span> <input data-i="${i}" data-k="target.words" value="${esc(s.target.words && s.target.words.length ? s.target.words.map(w => `"${w}"`).join(',') : (s.target.text || s.target.label || ''))}" style="width:220px" placeholder='"Ask Bid","Learn Us"' title='the button&#39;s words; part of the words is enough. Several accepted: "Ask Bid","Learn Us","Shop now" (any one matches)'>`}`;
}
function fields(s, i) {
  const n = (k, w = 64, step = 1) => `<input type="number" data-i="${i}" data-k="${k}" value="${s[k] ?? ''}" step="${step}" style="width:${w}px">`;
  switch (s.type) {
    case 'click': return `x ${n('x')} y ${n('y')} <label class="dim"><input type="checkbox" data-i="${i}" data-k="double" ${s.double ? 'checked' : ''}> double</label>`;
    case 'move': return `x ${n('x')} y ${n('y')}`;
    case 'scan': {
      const kind = s.kind === 'ad' || s.kind === 'video' ? s.kind : 'button';
      const sel = `<span class="dim">fire on</span> <select data-i="${i}" data-k="kind" title="what starts the steps below"><option value="button" ${kind === 'button' ? 'selected' : ''} ${s.target ? '' : 'disabled'}>this button</option><option value="ad" ${kind === 'ad' ? 'selected' : ''}>a new ad</option><option value="video" ${kind === 'video' ? 'selected' : ''}>a new video</option></select>`;
      if (kind !== 'button') return `${sel} <span class="dim">· look every</span>${n('every', 50, .5)}s <span class="dim">· at least</span>${n('cooldown', 50)}s <span class="dim">between runs</span>`;
      return `${sel} ${targetFields(s, i)}
      <span class="dim">look every</span>${n('every', 50, .5)}s <span class="dim">· fire again</span>
      <select data-i="${i}" data-k="rearm" title="after the steps below ran, when may it fire again?"><option value="gone" ${s.rearm !== 'cooldown' ? 'selected' : ''}>after it disappears and comes back</option><option value="cooldown" ${s.rearm === 'cooldown' ? 'selected' : ''}>even if it stays</option></select>
      <span class="dim">+ wait ≥</span>${n('cooldown', 50)}s`;
    }
    case 'button': return `${targetFields(s, i)}
      <span class="dim">wait ≤</span>${n('timeout', 50)}s <label class="dim"><input type="checkbox" data-i="${i}" data-k="double" ${s.double ? 'checked' : ''}> double</label>
      ${i > 0 && M.steps[i - 1].type === 'button' ? `<label class="${s.or ? 'orl' : 'dim'}" title="an alternative to the button step above: a run clicks the first one it finds, in order, and never both"><input type="checkbox" data-i="${i}" data-k="or" ${s.or ? 'checked' : ''}> or (if the one above is not there)</label>` : ''}`;
    case 'scroll': return `at ${n('x')},${n('y')} by ${n('dy', 74, 100)} px <span class="dim">(− = up)</span>`;
    case 'wait': return `${n('sec', 64, .5)} to ${n('to', 64, .5)} s <span class="dim">(random between)</span>`;
    case 'newtab': return `<input class="url" data-i="${i}" data-k="url" value="${esc(s.url || '')}" placeholder="https://…"> <span class="dim">→ becomes NEWEST</span>`;
    case 'goto': return `<input class="url" data-i="${i}" data-k="url" value="${esc(s.url || '')}" placeholder="https://…">`;
    case 'key': return `<select data-i="${i}" data-k="key">${['Escape', 'Enter', 'Space', 'PageDown', 'PageUp'].map(k => `<option ${s.key === k ? 'selected' : ''}>${k}</option>`).join('')}</select>`;
    case 'close': return '<span class="dim">close the tab (PRIME is never closed)</span>';
    case 'back': return '<span class="dim">browser back button</span>';
  }
  return '';
}
const btnName = t => `${t.tag}${t.id ? '#' + t.id : ''}${t.words && t.words.length ? ' ' + t.words.map(w => `"${w}"`).join(' or ').slice(0, 80) : (t.text || t.label) ? ` "${(t.text || t.label).slice(0, 40)}"` : ''}`;
// "Ask Bid","Learn Us" -> ['Ask Bid', 'Learn Us']; no quotes -> the whole value is one entry
const parseWords = v => { v = String(v || '').trim(); if (!v) return []; return v.includes('"') ? [...v.matchAll(/"([^"]*)"/g)].map(m => m[1].trim()).filter(Boolean) : [v]; };
const LABEL = { scan: 'SCAN', button: 'button', click: 'click', move: 'hover', scroll: 'scroll', wait: 'wait', goto: 'open link', newtab: 'new tab', close: 'close tab', back: 'back', key: 'key' };
const TAB_STEPS = ['scan', 'click', 'button', 'move', 'scroll', 'goto', 'back', 'close', 'key'];
const whereSel = (s, i) => s.type === 'wait'
  ? `<select class="where ${s.where || 'stay'}" data-i="${i}" data-k="where" title="which tab to show while waiting: stay = wherever the macro is now (after a click that opened a tab, that new tab)"><option value="" ${!s.where ? 'selected' : ''}>stay</option><option value="prime" ${s.where === 'prime' ? 'selected' : ''}>PRIME</option><option value="newest" ${s.where === 'newest' ? 'selected' : ''}>NEWEST</option></select>`
  : TAB_STEPS.includes(s.type)
  ? `<select class="where ${s.where || 'prime'}" data-i="${i}" data-k="where" title="which tab this step acts on"><option value="prime" ${(s.where || 'prime') === 'prime' ? 'selected' : ''}>PRIME</option><option value="newest" ${s.where === 'newest' ? 'selected' : ''}>NEWEST</option></select>`
  : `<span style="width:76px;display:inline-block"></span>`;
// how many elements a selector step matches on the profile shown (debounced)
const selTimers = {};
function selCount(i) {
  clearTimeout(selTimers[i]);
  selTimers[i] = setTimeout(async () => {
    const st = M.steps[i], out = document.getElementById('selc-' + i);
    if (!st || !out || !prof()) return;
    try {
      const r = await api(`selcount/${encodeURIComponent(prof())}`, { sel: (st.target && st.target.sel) || '', where: st.where || 'prime' });
      out.textContent = r.error ? '✗ ' + r.error : `${r.n} match${r.n === 1 ? '' : 'es'} here${r.n ? ` (${r.visible} visible)` : ''}`;
      out.style.color = r.error || !r.visible ? 'var(--bad)' : r.visible > 1 ? 'var(--warn)' : 'var(--ok)';
      out.title = r.visible > 1 ? 'several visible: a run uses the one nearest the recorded spot' : '';
    } catch (e) { out.textContent = e.message; }
  }, 400);
}
function renderSteps() {
  $('#steps').innerHTML = M.steps.map((s, i) => {
    const r = results[i];
    return `<li data-i="${i}"><span class="n">${i + 1}</span>${whereSel(s, i)}<span class="t">${s.type === 'click' && s.double ? 'dbl-click' : s.type === 'button' && s.or && i > 0 && M.steps[i - 1].type === 'button' ? 'OR button' : LABEL[s.type]}</span><span class="f">${fields(s, i)}</span>
      <button data-act="try" data-i="${i}" title="do this step now on the profile shown">▶</button><button data-act="up" data-i="${i}">↑</button><button data-act="down" data-i="${i}">↓</button><button data-act="del" data-i="${i}" class="danger">✕</button>
      ${r ? `<div class="res ${r.ok ? 'ok' : 'bad'}">${esc(r.text)}</div>` : ''}${s.type === 'scan' ? `<div class="scanNote">${i > 0 ? `↑ steps 1–${i} run once when watching starts · ` : ''}↓ ${i + 1 < M.steps.length ? `steps ${i + 2}–${M.steps.length} run` : 'add the steps that should run'} each time ${s.kind === 'ad' ? 'a new ad starts' : s.kind === 'video' ? 'a new video starts' : 'this button appears'}, then it watches again</div>` : ''}</li>`;
  }).join('') || '<li class="dim">No steps yet. Click the picture on the left, or use the + buttons.</li>';
  drawMarks();
  M.steps.forEach((st, i) => { if ((st.type === 'button' || st.type === 'scan') && st.match === 'selector') selCount(i); });
}
$('#steps').oninput = e => {
  const el = e.target, i = +el.dataset.i, k = el.dataset.k; if (k === undefined) return;
  const s = M.steps[i];
  if (el.type === 'checkbox') { if (el.checked) s[k] = true; else delete s[k]; }
  else if (el.type === 'number') { if (el.value === '') delete s[k]; else s[k] = +el.value; }
  else if (k === 'target.sel') { s.target.sel = el.value; selCount(i); }
  else if (k === 'target.words') { const w = parseWords(el.value); if (w.length) s.target.words = w; else delete s.target.words; }
  else if (k === 'where' && !el.value) delete s.where;
  else s[k] = el.value;
  setDirty(); if (k === 'where' || k === 'match' || k === 'or' || k === 'kind') renderSteps(); else drawMarks();
};
$('#steps').onclick = async e => {
  const b = e.target.closest('button'); if (!b) return;
  const i = +b.dataset.i;
  if (b.dataset.act === 'del') { M.steps.splice(i, 1); results = {}; }
  if (b.dataset.act === 'up' && i > 0) { [M.steps[i - 1], M.steps[i]] = [M.steps[i], M.steps[i - 1]]; results = {}; }
  if (b.dataset.act === 'down' && i < M.steps.length - 1) { [M.steps[i + 1], M.steps[i]] = [M.steps[i], M.steps[i + 1]]; results = {}; }
  if (b.dataset.act === 'try') return tryStep(i);
  setDirty(); renderSteps();
};
$('#steps').onmouseover = e => { const li = e.target.closest('li[data-i]'); const v = li ? +li.dataset.i : -1; if (v !== hl) { hl = v; drawMarks(); } };
$('#steps').onmouseleave = () => { hl = -1; drawMarks(); };

$$('[data-add]').forEach(b => b.onclick = () => {
  const a = b.dataset.add;
  if (a.startsWith('scan-')) {
    if (M.steps.some(st => st.type === 'scan')) return toast('this macro already has a Scan step (one per macro) — change what it fires on in its row', true);
    M.steps.unshift({ type: 'scan', kind: a.slice(5), where: 'prime', every: 1, cooldown: 0 }); results = {};
    setDirty(); renderSteps(); return toast(`scan: added as step 1 — the steps below run each time a new ${a.slice(5)} starts`);
  }
  const s = a === 'wait' ? { type: 'wait', sec: 2, to: 4 } : a === 'goto' ? { type: 'goto', url: 'https://', where: view } : a === 'newtab' ? { type: 'newtab', url: 'https://example.com/' }
    : a === 'key' ? { type: 'key', key: 'Escape', where: view } : a === 'close' ? { type: 'close', where: 'newest' } : { type: a, where: view };
  M.steps.push(s); setDirty(); renderSteps();
  $('#steps').scrollTop = 1e9;
});

async function tryStep(i) {
  results[i] = { ok: true, text: 'running…' }; renderSteps();
  try {
    // ▶ on a button with "or" buttons below it tries the whole group, like a run
    let step = M.steps[i];
    if (step.type === 'button' && !(step.or && i > 0 && M.steps[i - 1].type === 'button')) {
      const alts = []; for (let j = i + 1; M.steps[j] && M.steps[j].type === 'button' && M.steps[j].or; j++) alts.push(M.steps[j]);
      if (alts.length) step = { ...step, alts };
    }
    const r = await api(`step/${encodeURIComponent(prof())}`, { step });
    results[i] = { ok: true, text: '✓ ' + r.detail };
    // the view follows the tab the next step most likely wants
    const st = M.steps[i];
    if (/opened a new tab/.test(r.detail) && view !== 'newest') { setView('newest'); toast('the click opened a new tab — now showing NEWEST'); }
    else if (st.type === 'close' && view !== 'prime') setView('prime');
    else if (st.type === 'newtab' && view !== 'newest') setView('newest');
    else if (st.where && st.where !== view) setView(st.where);
  } catch (e) { results[i] = { ok: false, text: '✗ ' + e.message }; }
  renderSteps();
  setTimeout(loadShot, 400);
}
// ▶ Play here: the steps (unsaved ones too) run on the profile shown exactly like a run — OR groups as
// one click, the run follows a tab a click opens, the picture shows the run's tab. (Playing them one
// by one from here clicked an OR button as a second step, and the picture pulled tabs back and forth.)
// Unlike a run it leaves the tabs open and stays where it ended, so recording can go on from there.
$('#tryAll').onclick = async () => {
  if (!M.steps.length) return;
  $('#tryAll').disabled = true;
  results = {}; renderSteps();
  try {
    const r = await api(`play/${encodeURIComponent(prof())}`, { steps: M.steps, name: $('#mName').value || 'unsaved macro' });
    if (r.scanNote) toast(r.scanNote);
    $('#tryInfo').textContent = 'playing…';
    let run = null, shown = -1;
    for (let t = 0; t < 7200 && !run; t++) {
      await new Promise(res => setTimeout(res, 800));
      S = await api('state'); renderState();
      run = S.runs.find(x => x.playId === r.playId) || null;
      const b = S.busy[prof()];
      if (!run && b && b.step !== shown) {
        shown = b.step;
        $('#tryInfo').textContent = `playing · step ${Math.min(b.step + 1, M.steps.length)} of ${M.steps.length}`;
        results[b.step] = { ok: true, text: 'running…' }; renderSteps();
      }
    }
    if (!run) throw new Error('lost track of the play — see Runs');
    results = {};
    for (const st of run.steps) results[st.i - 1] = { ok: st.ok, text: (st.ok ? '✓ ' : '✗ ') + st.detail };
    $('#tryInfo').textContent = run.ok ? `played in ${dur(run.ms)}` : `stopped — ${run.error}`;
    // show the tab the play ended on
    const last = run.steps[run.steps.length - 1];
    if (last && /^NEWEST/.test(last.detail)) setView('newest'); else if (last && /^PRIME/.test(last.detail)) setView('prime');
  } catch (e) { toast(e.message, true); $('#tryInfo').textContent = ''; }
  finally { $('#tryAll').disabled = false; renderSteps(); loadShot(); }
};

// ---- macros -----------------------------------------------------------------
function openMacro(id) {
  const m = S && S.macros.find(x => x.id === id);
  M = m ? JSON.parse(JSON.stringify(m)) : { id: null, name: '', steps: [] };
  $('#mName').value = M.name; results = {}; setDirty(false); renderSteps();
  if (m && m.schedule) { $('#every').value = m.schedule.every_min; }
  renderState();
}
$('#macroSel').onchange = e => { if (dirty && !confirm('Discard unsaved changes?')) { e.target.value = M.id || ''; return; } openMacro(e.target.value); };
$('#newMacro').onclick = () => { if (dirty && !confirm('Discard unsaved changes?')) return; openMacro(null); $('#macroSel').value = ''; $('#mName').focus(); };
$('#mName').oninput = () => { M.name = $('#mName').value; setDirty(); };
$('#save').onclick = async () => {
  try {
    const r = await api('macros', { id: M.id, name: $('#mName').value, steps: M.steps, viewport: M.viewport });
    M.id = r.macro.id; setDirty(false); await poll(); $('#macroSel').value = M.id; toast('saved');
  } catch (e) { toast(e.message, true); }
};
// ---- export / import ----------------------------------------------------------
// The file format is hotplay-macro's macros.json ({"macros":[…]}). One exported macro is the same
// shape with one entry, so every file imports here and in the CDP version alike.
function download(name, obj) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 1)], { type: 'application/json' }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}
const fileName = s => (String(s || 'macro').replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'macro') + '.json';
$('#expOne').onclick = () => {
  if (!M || !M.steps.length) return toast('nothing to export: open or record a macro first', true);
  if (dirty) toast('exported with the unsaved changes');
  download(fileName(M.name || $('#mName').value), { macros: [{ id: M.id, name: M.name || $('#mName').value || 'macro', steps: M.steps, viewport: M.viewport || null }] });
};
$('#expAll').onclick = async () => {
  try { const j = await api('export'); if (!j.macros.length) return toast('no saved macros yet', true); download('macros.json', j); toast(`${j.macros.length} macro(s) exported`); }
  catch (e) { toast(e.message, true); }
};
$('#impBtn').onclick = () => { if (dirty && !confirm('Discard unsaved changes?')) return; $('#impFile').click(); };
$('#impFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const j = JSON.parse(await f.text());
    const list = Array.isArray(j) ? j : Array.isArray(j.macros) ? j.macros : (j && Array.isArray(j.steps)) ? [j] : null;
    if (!list || !list.length) throw new Error('no macros in this file');
    const before = new Set(S.macros.map(m => m.id));
    const r = await api('import', { macros: list });
    await poll();
    const fresh = S.macros.find(m => !before.has(m.id)) || S.macros.find(m => list.some(x => x.id === m.id));
    if (fresh) { openMacro(fresh.id); $('#macroSel').value = fresh.id; }
    toast(r.msg + (list.some(x => before.has(x.id)) ? ' (same id = replaced)' : ''));
  } catch (er) { toast('import failed: ' + er.message, true); }
};
$('#delMacro').onclick = async () => {
  if (!M.id || !confirm(`Delete "${M.name}"?`)) return;
  await api(`macros/${M.id}/delete`, {}); openMacro(null); poll();
};

// ---- running ----------------------------------------------------------------
$('#profs').onchange = e => { const c = e.target; if (c.checked) selected.add(c.value); else selected.delete(c.value); $('#selCount').textContent = `${selected.size} selected`; };
$('#selHosts').onclick = e => { const b = e.target.closest('[data-selhost]'); if (!b) return; selected.clear(); S.profiles.filter(p => p.up && p.host === b.dataset.selhost).forEach(p => selected.add(p.name)); $('#profs')._last = null; renderState(); };
$('#selAll').onclick = () => { S.profiles.filter(p => p.up).forEach(p => selected.add(p.name)); $('#profs')._last = null; renderState(); };
$('#selNone').onclick = () => { selected.clear(); $('#profs')._last = null; renderState(); };
async function needSaved() { if (!M.id) throw new Error('save the macro first'); if (dirty) await $('#save').onclick(); }
$('#runNow').onclick = async () => {
  try { await needSaved(); const r = await api(`macros/${M.id}/run`, { profiles: [...selected] }); toast(r.msg); poll(); } catch (e) { toast(e.message, true); }
};
$('#schedOn').onclick = async () => {
  try { await needSaved(); await api(`macros/${M.id}/schedule`, { enabled: true, every_min: +$('#every').value, profiles: [...selected] }); toast('repeating'); poll(); } catch (e) { toast(e.message, true); }
};
$('#schedOff').onclick = async () => {
  try { if (!M.id) return; await api(`macros/${M.id}/schedule`, { enabled: false, every_min: +$('#every').value || 10, profiles: [...selected] }); toast('stopped repeating'); poll(); } catch (e) { toast(e.message, true); }
};
$('#stopAll').onclick = async () => { const r = await api('stop', {}); toast(r.msg); poll(); };

// ---- start ------------------------------------------------------------------
let started = false;
async function start() {
  try { S = await api('state'); } catch { return; }
  $('#app').hidden = false;
  renderState(); renderSteps();
  if (started) return; started = true;
  setInterval(poll, 2000);
  setInterval(() => { if ($('#auto').checked && !document.hidden) loadShot(); }, 3000);
}
start();
window.onbeforeunload = () => dirty ? true : undefined;
