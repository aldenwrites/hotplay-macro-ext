// the shell: Macros / Logs (hotplay-macro's own pages) and Settings
const $ = id => document.getElementById(id);
const TEST_PAGE = 'https://aldenwrites.github.io/hotplay-macro-ext/testpage.html?n=1';
const api = async (path, body) => {
  const r = await chrome.runtime.sendMessage({ api: { method: body === undefined ? 'GET' : 'POST', path, body } });
  if (!r || r.status !== 200) throw new Error((r && r.json && r.json.error) || 'no answer');
  return r.json;
};
const show = tab => {
  for (const b of document.querySelectorAll('nav [data-tab]')) b.classList.toggle('on', b.dataset.tab === tab);
  $('macros').hidden = tab !== 'macros'; $('logs').hidden = tab !== 'logs';
  $('settings').classList.toggle('on', tab === 'settings');
  if (tab === 'logs') try { $('logs').contentWindow.load(); } catch {}
  history.replaceState(null, '', '#' + tab);
};
for (const b of document.querySelectorAll('nav [data-tab]')) b.onclick = () => show(b.dataset.tab);
const msg = (t, bad) => { $('msg').textContent = t; $('msg').className = bad ? 'bad' : 'ok'; };

async function loadSettings() {
  const s = await api('settings');
  $('pname').value = s.profile_name; $('maxp').value = s.max_parallel;
  $('who').textContent = `profile: ${s.profile_name}`;
}
$('saveSet').onclick = async () => {
  try { await api('settings', { profile_name: $('pname').value, max_parallel: +$('maxp').value }); msg('saved'); loadSettings(); $('macros').contentWindow.location.reload(); }
  catch (e) { msg(e.message, true); }
};
$('exp').onclick = async () => {
  const j = await api('export');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(j, null, 1)], { type: 'application/json' }));
  a.download = 'macros.json'; a.click();
};
$('imp').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  try { const j = JSON.parse(await f.text()); const r = await api('import', { macros: j.macros || (Array.isArray(j) ? j : []) }); msg(r.msg); }
  catch (er) { msg(er.message, true); }
  e.target.value = '';
};
$('tp').href = $('tp').textContent = TEST_PAGE;
// from the toolbar popup: app.html?m=<macro id> opens the editor on that macro
const openM = new URLSearchParams(location.search).get('m');
if (openM) $('macros').src = 'ui.html?m=' + encodeURIComponent(openM);
loadSettings().catch(e => msg(e.message, true));
show((location.hash || '#macros').slice(1).replace(/[^a-z]/g, '') || 'macros');
