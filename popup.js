// the toolbar popup: what the extension is doing now. Clicking a macro opens the editor on it.
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ago = t => { if (!t) return ''; const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m ago`; };
const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
// log lines start with a UTC time ("2026-12-07 15:18:33 …"): shown in local time like the runs
const localLine = l => { const d = new Date(l.slice(0, 19).replace(' ', 'T') + 'Z'); return isNaN(d) ? l : clock(d) + l.slice(19); };
const api = async (path, body) => {
  const r = await chrome.runtime.sendMessage({ api: { method: body === undefined ? 'GET' : 'POST', path, body } });
  if (!r || r.status !== 200) throw new Error((r && r.json && r.json.error) || 'no answer from the extension');
  return r.json;
};

// open the editor (reusing an open one); with a macro id, on that macro
async function openEditor(macroId) {
  const base = chrome.runtime.getURL('app.html');
  const url = base + (macroId ? `?m=${encodeURIComponent(macroId)}` : '') + '#macros';
  const [t] = await chrome.tabs.query({ url: base + '*' });
  if (t) { await chrome.tabs.update(t.id, macroId ? { active: true, url } : { active: true }); await chrome.windows.update(t.windowId, { focused: true }); }
  else await chrome.tabs.create({ url });
  window.close();
}
$('open').onclick = () => openEditor();
$('stop').onclick = async () => { if (!confirm('Stop every loop and run?')) return; try { const r = await api('stop', {}); $('sum').textContent = r.msg || 'stopped'; render(); } catch (e) { $('sum').textContent = e.message; } };
document.body.addEventListener('click', e => { const r = e.target.closest('[data-macro]'); if (r) openEditor(r.dataset.macro); });

async function render() {
  let S, L;
  try { [S, L] = await Promise.all([api('state'), api('activity')]); }
  catch (e) { $('loops').innerHTML = `<div class="bad">${esc(e.message)}</div>`; return; }
  const byName = new Map(S.macros.map(m => [m.name, m.id]));
  const W = S.watchers || [], busy = Object.entries(S.busy || {}).filter(([, b]) => b.kind === 'run');
  $('sum').textContent = W.length || busy.length ? [W.length && `${W.length} looping`, busy.length && `${busy.length} running`].filter(Boolean).join(' · ') : 'idle';
  $('loops').innerHTML = W.length ? W.map(w => `<div class="row" data-macro="${esc(w.macroId)}" title="open this macro in the editor">
      <div><span class="name">${esc(w.macro || '(deleted macro)')}</span> <span class="dim">on ${esc(w.profile)}</span></div>
      <div class="state">${esc(w.state || '')}</div>
      <div class="dim">fired <b class="ok">${w.fired}</b>${w.failed ? ` · <span class="bad">${w.failed} failed</span>` : ''}${w.lastFired ? ` · last ${ago(w.lastFired)}` : ''}${w.lastScan ? ` · scanned ${ago(w.lastScan)}` : ''}</div></div>`).join('')
    : '<div class="empty">No loop running. Open a macro with a Scan step and press ⟳ Start loop.</div>';
  const runs = (S.runs || []).slice(0, 12);
  $('runs').innerHTML = runs.length ? runs.map(r => {
    const scan = (r.steps || []).find(s => s.type === 'scan');
    const fail = (r.steps || []).find(s => !s.ok);
    const what = r.ok ? (scan ? scan.detail : `${(r.steps || []).length} steps`) : (r.error || (fail && fail.detail) || 'failed');
    const id = byName.get(r.macro);
    return `<div class="row runline" ${id ? `data-macro="${esc(id)}" title="open this macro in the editor"` : ''}>
      <span class="t">${clock(r.started)}</span><span class="${r.ok ? 'ok' : 'bad'}">${r.ok ? '✓' : '✗'}</span>
      <span class="d"><b>${esc(r.macro)}</b> <span class="dim">${esc(what)}</span></span></div>`;
  }).join('') : '<div class="empty">No runs yet.</div>';
  // oldest at the top, newest at the bottom (it reads like a story); stays scrolled to the end
  const A = (L.activity || []).slice(-80), box = $('log');
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 30;
  const html = A.length ? A.map(a => `<div class="ev ${esc(a.kind)}"><span class="t">${clock(a.t)}</span><span class="x">${esc(a.text)}</span></div>`).join('')
    : '<div class="empty">Nothing yet. Start a loop or run a macro and every step shows up here.</div>';
  if (box._html !== html) { box.innerHTML = html; box._html = html; if (atEnd || !box._init) box.scrollTop = box.scrollHeight; box._init = true; }
}
render();
setInterval(render, 2000);
