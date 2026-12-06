// The editor and Logs pages are hotplay-macro's own pages. They call `/api/...` on a web server;
// here the "server" is this extension's service worker, so fetch('/api/…') becomes a message to it
// and its answer becomes a normal Response (JSON, or an image with its headers).
(() => {
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input.url;
    if (!String(url).startsWith('/api/')) return realFetch(input, init);
    const u = new URL(url, 'https://x');
    let body;
    if (init.body) { try { body = JSON.parse(init.body); } catch { body = {}; } }
    let r;
    try { r = await chrome.runtime.sendMessage({ api: { method: init.method || 'GET', path: u.pathname.slice(5), search: u.search, body } }); }
    catch (e) { r = { status: 503, json: { error: `the extension did not answer: ${e.message}` } }; }
    if (!r) r = { status: 503, json: { error: 'the extension did not answer' } };
    if (r.b64) {
      const bin = atob(r.b64), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Response(bytes, { status: r.status, headers: r.headers || {} });
    }
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status, headers: { 'content-type': 'application/json', ...(r.headers || {}) } });
  };
  // "what the page looked like when it failed" links point at /api/runshot/<id>: open the picture
  document.addEventListener('click', async e => {
    const a = e.target.closest && e.target.closest('a[href^="/api/runshot/"]');
    if (!a) return;
    e.preventDefault();
    const r = await fetch(a.getAttribute('href'));
    if (!r.ok) { alert('no screenshot kept for this run'); return; }
    window.open(URL.createObjectURL(await r.blob()), '_blank');
  }, true);
})();
