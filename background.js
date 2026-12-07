// hotplay-macro (extension) — the background service worker.
//
// The same macro engine as hotplay-macro (the CDP program), running inside the browser:
//
//   hotplay-macro (CDP)                       this extension
//   ─────────────────────────────────────     ──────────────────────────────────────────────
//   WebSocket to the --remote-debugging-port  chrome.debugger (attach per tab, same protocol 1.3)
//   Input.dispatchMouseEvent (isTrusted)      the same command through chrome.debugger
//   Runtime.evaluate (page code)              the same command, the same page code
//   Target.* (tabs)                           chrome.tabs (see ExtCDP below)
//   macros.json / runs.jsonl / shots/         chrome.storage.local
//   watchers.json (loops 24/7)                chrome.storage.local + restored when the worker starts
//   HTTP server + PIN + fleet                 the editor is an extension page; one browser = one profile
//
// Everything from `isWatch` to `cleanStep`, and the App methods marked "(ported)", is hotplay-macro's
// code with only the file/network calls replaced. Keep it that way: the point is a fair comparison.

const now = () => Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const fmtAge = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${s % 60 ? ' ' + (s % 60) + 's' : ''}` : `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}m`; };
const hex = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
const LOG = [];
const log = (...a) => {
  const line = [new Date().toISOString().replace('T', ' ').slice(0, 19), ...a].join(' ');
  console.log(line); LOG.push(line); if (LOG.length > 500) LOG.shift();
};
// What the popup shows: one plain sentence per thing that happened (scanning, ad found, starting the
// macro, each step, finished, why an ad was not clicked). kind: info | start | ok | bad | warn.
const ACT = [];
let actTimer = null;
const act = (text, kind = 'info') => {
  ACT.push({ t: Date.now(), text, kind }); if (ACT.length > 400) ACT.splice(0, ACT.length - 400);
  log('·', text);
  clearTimeout(actTimer); actTimer = setTimeout(() => chrome.storage.session.set({ act: ACT }).catch(() => {}), 800);
};
chrome.storage.session.get('act').then(r => { if (Array.isArray(r.act) && r.act.length) { const mine = ACT.splice(0); ACT.push(...r.act.slice(-400), ...mine); } }).catch(() => {});
const tabName = w => w === 'newest' ? 'the new tab' : 'the YouTube tab';
const secs = (a, b) => b !== undefined && b !== null && +b !== +a ? `${a}–${b} s` : `${a} s`;
function describeStep(s) {
  const T = s.target || {};
  const btn = String(T.text || (T.label || '').replace(/ This link opens in new tab$/, '') || T.sel || T.tag || 'button').replace(/\s+/g, ' ').slice(0, 40);
  switch (s.type) {
    case 'scan': return s.kind === 'ad' ? 'scan for a new ad' : s.kind === 'video' ? 'scan for a new video' : `scan for the "${btn}" button`;
    case 'move': return `move the mouse to ${s.x},${s.y} on ${tabName(s.where)}`;
    case 'click': return `${s.double ? 'double-click' : 'click'} at ${s.x},${s.y} on ${tabName(s.where)}`;
    case 'button': return `click the "${btn}" button${s.alts && s.alts.length ? ` (or ${s.alts.length} other${s.alts.length > 1 ? 's' : ''})` : ''} on ${tabName(s.where)}`;
    case 'wait': return `wait ${secs(+s.sec || 1, s.to)}${s.where ? ` on ${tabName(s.where)}` : ''}`;
    case 'scroll': return `scroll ${+s.dy < 0 ? 'up' : 'down'} ${Math.abs(+s.dy)} px on ${tabName(s.where)}`;
    case 'close': return `close ${tabName(s.where)}`;
    case 'newtab': return `open a new tab${s.url ? ` (${s.url})` : ''}`;
    case 'goto': return `open ${s.url} on ${tabName(s.where)}`;
    case 'back': return `go back on ${tabName(s.where)}`;
    case 'key': return `press ${s.key} on ${tabName(s.where)}`;
    default: return s.type;
  }
}
// a step's result without the "PRIME www.youtube.com:" prefix
const stepResult = d => String(d || '').replace(/^(PRIME|NEWEST)\s+\S+:\s*/, '').replace(/\s+/g, ' ').slice(0, 140);

function withTimeout(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(`${what} timed out after ${ms / 1000}s`)), ms); })]).finally(() => clearTimeout(t));
}

// ---------------------------------------------------------------------------
// ExtCDP: the DevTools client the Driver talks to, answered with extension APIs.
// The Driver sends exactly what it sends to a real DevTools port; this class maps:
//   Target.getTargets / setDiscoverTargets / createTarget / closeTarget / activateTarget → chrome.tabs
//   Target.attachToTarget → chrome.debugger.attach({tabId}) ; the "session id" is the tab id
//   anything with a session id (Input.*, Runtime.*, Page.*) → chrome.debugger.sendCommand({tabId}, …)
//   tab opened / closed, debugger detached → the same events (Target.targetCreated …)
// A target id is the tab id as a string.
// ---------------------------------------------------------------------------
const tabInfo = t => ({ targetId: String(t.id), type: 'page', url: t.url || t.pendingUrl || '', title: t.title || '', pinned: !!t.pinned, windowId: t.windowId });

class ExtCDP {
  constructor() {
    this.closed = false; this.handlers = new Set(); this.attached = new Set();
    this.onCreated = t => this.emit({ method: 'Target.targetCreated', params: { targetInfo: tabInfo(t) } });
    this.onRemoved = id => { this.attached.delete(id); this.emit({ method: 'Target.targetDestroyed', params: { targetId: String(id) } }); };
    this.onDetach = (src, reason) => {
      if (src.tabId == null || !this.attached.has(src.tabId)) return;
      this.attached.delete(src.tabId);
      this.emit({ method: 'Target.detachedFromTarget', params: { sessionId: String(src.tabId), reason } });
    };
    chrome.tabs.onCreated.addListener(this.onCreated);
    chrome.tabs.onRemoved.addListener(this.onRemoved);
    chrome.debugger.onDetach.addListener(this.onDetach);
  }
  static async connect() { return new ExtCDP(); }
  emit(m) { for (const h of this.handlers) { try { h(m); } catch {} } }
  on(h) { this.handlers.add(h); }

  async attach(tabId) {
    if (this.attached.has(tabId)) return;
    try { await chrome.debugger.attach({ tabId }, '1.3'); }
    catch (e) { if (!/already attached/i.test(e.message)) throw new Error(`cannot drive this tab: ${e.message}`); }
    this.attached.add(tabId);
  }

  send(method, params = {}, sessionId, timeout = 10_000) {
    if (this.closed) return Promise.reject(new Error('DevTools connection closed'));
    let t;
    return Promise.race([
      this._send(method, params, sessionId),
      new Promise((_, no) => { t = setTimeout(() => no(new Error(`${method} timed out`)), timeout); }),
    ]).finally(() => clearTimeout(t));
  }

  async _send(method, params, sessionId) {
    switch (method) {
      case 'Target.getTargets': return { targetInfos: (await chrome.tabs.query({})).map(tabInfo) };
      case 'Target.setDiscoverTargets': return {};
      case 'Target.attachToTarget': { const tabId = +params.targetId; await this.attach(tabId); return { sessionId: String(tabId) }; }
      case 'Target.activateTarget': {
        const tab = await chrome.tabs.update(+params.targetId, { active: true });
        await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
        return {};
      }
      case 'Target.createTarget': { const tab = await chrome.tabs.create({ url: params.url, active: true }); return { targetId: String(tab.id) }; }
      case 'Target.closeTarget': await chrome.tabs.remove(+params.targetId); return { success: true };
    }
    if (!sessionId) throw new Error(`${method}: not available to an extension`);
    const tabId = +sessionId;
    await this.attach(tabId);
    return (await chrome.debugger.sendCommand({ tabId }, method, params)) || {};
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    chrome.tabs.onCreated.removeListener(this.onCreated);
    chrome.tabs.onRemoved.removeListener(this.onRemoved);
    chrome.debugger.onDetach.removeListener(this.onDetach);
    for (const tabId of this.attached) chrome.debugger.detach({ tabId }).catch(() => {});
    this.attached.clear();
  }
}

// ---------------------------------------------------------------------------
// hotplay-macro's page code, Driver and step rules (ported unchanged)
// ---------------------------------------------------------------------------
const isWatch = u => /^https:\/\/(www\.|m\.)?youtube\.com\/(watch|shorts|live)/.test(u || '');
const isInternal = u => /^(chrome|chrome-extension|devtools|chrome-untrusted):/.test(u || '');
const WHERE = ['prime', 'newest'];

// ---- buttons: a click that targets a component, not a point ------------------
// Recording reads what is under the point: the clickable element around it (a, button, role=button…)
// and what identifies it — tag, its words, aria-label, id, stable classes, link. A run looks for that
// element again on the page as it is now, so it works on another screen size, after a layout shift,
// or when the button shows up late. Ids/classes with long digit runs are dropped (generated, unstable).
const PAGE_CLICKABLE = `a,button,[role=button],[role=link],[role=menuitem],[role=tab],[role=checkbox],[role=option],input,select,textarea,label,summary,[onclick],[tabindex]`;
const PAGE_FP = `(e) => {
  const norm = s => String(s || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
  const cls = (typeof e.className === 'string' ? e.className.trim().split(/\\s+/) : []).filter(c => c && !/\\d{3,}/.test(c) && !/^(is-|has-)?(active|hover|hovered|focus|focused|selected|pressed)$/i.test(c)).slice(0, 6);
  // words: own text, else own aria-label/title, else one from an icon inside or a wrapper just around it
  const lab = x => x && (x.getAttribute('aria-label') || x.getAttribute('title'));
  let label = lab(e) || lab(e.querySelector('[aria-label],[title]'));
  for (let p = e.parentElement, k = 0; !label && p && k < 3; p = p.parentElement, k++) label = lab(p);
  // an id shared by several elements (YouTube puts id="button" on many) identifies nothing
  const id = e.id && !/\\d{3,}/.test(e.id) && document.querySelectorAll('#' + CSS.escape(e.id)).length === 1 ? e.id : '';
  return { tag: e.tagName.toLowerCase(), text: norm(e.innerText || e.value), label: norm(label), id, cls, href: (e.getAttribute('href') || '').slice(0, 300), role: e.getAttribute('role') || '' };
}`;
// A CSS selector for an element made of its structure (tag, stable classes, a few attributes), never
// its words and never ids/classes with numbers in them (YouTube's "ad-button:7" changes per ad).
// It climbs to the nearest stable id (e.g. #movie_player); :nth-of-type only as a last resort.
const PAGE_CSSFOR = `(e) => {
  const generic = ['active', 'hover', 'focus', 'selected', 'pressed', 'style-scope'];
  const good = c => c && c.length < 40 && !/[0-9]{3,}/.test(c) && !generic.includes(c.toLowerCase());
  const n = q => { try { return document.querySelectorAll(q).length; } catch { return 0; } };
  const part = el => {
    if (el.id && !/[0-9]/.test(el.id) && n('#' + CSS.escape(el.id)) === 1) return '#' + CSS.escape(el.id);
    let q = el.tagName.toLowerCase();
    const cls = typeof el.className === 'string' ? el.className.trim().split(/ +/).filter(good).slice(0, 3) : [];
    q += cls.map(c => '.' + CSS.escape(c)).join('');
    for (const a of ['data-testid', 'role', 'type', 'name']) { const v = el.getAttribute(a); if (v && v.length < 40 && !/[0-9]{3,}/.test(v)) { q += '[' + a + '=' + JSON.stringify(v) + ']'; break; } }
    return q;
  };
  let me = part(e), path = '', cur = e;
  const full = () => (path ? path + ' ' : '') + me;
  for (let k = 0; k < 8 && n(full()) > 1; k++) {
    cur = cur.parentElement;
    if (!cur || cur === document.documentElement || cur === document.body) break;
    const p = part(cur);
    if (p === cur.tagName.toLowerCase()) continue;   // a bare div says nothing
    path = path ? p + ' ' + path : p;
    if (p.startsWith('#')) break;
  }
  if (n(full()) > 1 && e.parentElement) {           // still several: its position among same-tag siblings
    const sib = [...e.parentElement.children].filter(x => x.tagName === e.tagName);
    me += ':nth-of-type(' + (sib.indexOf(e) + 1) + ')';
  }
  return full();
}`;

// Every element under a point (elementsFromPoint: topmost/innermost first, then what is under it),
// so a component inside a component (the play button inside the player, its icon inside it) can be
// chosen. "clickable" = a link/button/role… or where a pointer cursor starts (YouTube's JS buttons).
// Default: the first clickable on the topmost element's own chain that is not a huge container
// (the whole player); else the topmost element. The editor can step to any other with the wheel.
const PAGE_STACK = `(x, y) => {
  const CL = ${JSON.stringify(PAGE_CLICKABLE)};
  const els = [], seen = new Set();
  for (const e of document.elementsFromPoint(x, y)) {
    if (e === document.documentElement || e === document.body || seen.has(e)) continue;
    seen.add(e);
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    els.push(e);
    if (els.length >= 14) break;
  }
  const pointerStart = e => getComputedStyle(e).cursor === 'pointer' && !(e.parentElement && getComputedStyle(e.parentElement).cursor === 'pointer');
  const clickable = e => e.matches(CL) || pointerStart(e);
  const big = e => { const r = e.getBoundingClientRect(); return r.width * r.height > 0.5 * innerWidth * innerHeight; };
  const top = els[0];
  let def = -1;
  for (let a = top; a && a !== document.body && def < 0; a = a.parentElement) {
    const i = els.indexOf(a);
    if (i >= 0 && clickable(a) && !big(a)) def = i;
  }
  if (def < 0) def = 0;
  return { els, def, clickable };
}`;

function pageFingerprintAt(x, y, idx) {
  return `(() => {
    const fp = ${PAGE_FP};
    const st = (${PAGE_STACK})(${+x}, ${+y});
    if (!st.els.length) return null;
    const want = ${Number.isInteger(idx) ? +idx : -1};
    const e = st.els[want >= 0 && want < st.els.length ? want : st.def];
    const r = e.getBoundingClientRect();
    const t = fp(e);
    try { t.sel = (${PAGE_CSSFOR})(e); } catch { t.sel = ''; }
    // the classes of the element around it: a CTA keeps its structure even when its words change
    const par = e.parentElement;
    t.pcls = par && typeof par.className === 'string' ? par.className.trim().split(/\s+/).filter(c => c && !/\d{3,}/.test(c)).slice(0, 4) : [];
    // where it sits: inside the nearest container with a unique id that is clearly bigger than it
    // (YouTube: #movie_player), as fractions of that container; else as fractions of the window
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    let a = e.parentElement;
    for (; a && a !== document.body; a = a.parentElement) {
      if (!a.id || /\d{3,}/.test(a.id) || document.querySelectorAll('#' + CSS.escape(a.id)).length !== 1) continue;
      const ar = a.getBoundingClientRect();
      if (ar.width * ar.height >= 4 * r.width * r.height && ar.width > 0 && ar.height > 0) break;
    }
    if (a && a !== document.body) { const ar = a.getBoundingClientRect(); t.rel = { in: a.id, fx: +((cx - ar.x) / ar.width).toFixed(4), fy: +((cy - ar.y) / ar.height).toFixed(4) }; }
    else t.rel = { in: '', fx: +(cx / innerWidth).toFixed(4), fy: +(cy / innerHeight).toFixed(4) };
    return { target: t, box: [r.x, r.y, r.width, r.height].map(Math.round) };
  })()`;
}
// what the YouTube player is playing now (same signals hotplay uses): ad or video, which one
const PAGE_PLAYER = `(() => {
  const pl = document.getElementById('movie_player'), v = document.querySelector('video');
  const ad = !!(pl && pl.classList.contains('ad-showing'));
  const badge = ad ? ((document.querySelector('.ytp-ad-simple-ad-badge, .ytp-ad-badge, .ytp-ad-player-overlay-layout__ad-info-container, .ad-simple-attributed-string') || {}).innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40) : '';
  const vd = pl && typeof pl.getVideoData === 'function' ? pl.getVideoData() : {};
  return { ad, badge, player: !!pl, vid: (!ad && vd && vd.video_id) || new URL(location.href).searchParams.get('v') || '',
    title: ad ? '' : String((vd && vd.title) || document.title.replace(/ - YouTube$/, '')).slice(0, 60),
    t: v ? Math.round(v.currentTime * 10) / 10 : null, dur: v && isFinite(v.duration) ? Math.round(v.duration * 10) / 10 : null,
    paused: v ? v.paused : null, ended: v ? v.ended : null, host: location.host,
    adKey: ad ? [...document.querySelectorAll('.ytp-visit-advertiser-link, [id^="visit-advertiser-link"], .ytp-ad-visit-advertiser-button, button[id^="ad-button"], .ytp-ad-button-vm')]
      .map(e => (e.innerText || '').replace(/\s+/g, ' ').trim()).filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).join(' | ').slice(0, 80) : '' };
})()`;
// Clicking an ad's button pauses YouTube. On the fleet hotplay pressed play again; here nothing would, so
// the video stayed paused after the first round, no further ad came, and the scan never fired again.
// Presses play only on a paused video that has not ended (the player's own API first, like its button).
const PAGE_PLAYSTATE = `(() => { const v = document.querySelector('video'); return v ? { v: true, paused: v.paused, ended: v.ended } : { v: false }; })()`;
// play as the person would (sent as a user gesture): the player's own call, then the video's; says why not
const PAGE_PLAY = `(async () => {
  const pl = document.getElementById('movie_player'), v = document.querySelector('video');
  try { if (pl && typeof pl.playVideo === 'function') pl.playVideo(); } catch {}
  try { await v.play(); return 'ok'; } catch (e) { return (e && e.name ? e.name + ': ' : '') + String(e && e.message || e).slice(0, 120); }
})()`;
// the player's own play button (never the video: a click on an ad's picture opens the advertiser)
const PAGE_PLAYBTN = `(() => {
  const b = document.querySelector('#movie_player .ytp-play-button');
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return r.width > 4 && r.height > 4 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
})()`;
const PAGE_PLAYER_BOX = `(() => { const p = document.getElementById('movie_player'); if (!p) return null; const r = p.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.bottom - Math.min(40, r.height / 6)) }; })()`;
// "Sponsored 1 of 2 x.com" → "1/2"; '' when the label has no pod counter. The rest of the label comes and
// goes with the player controls, so only this part tells one ad from the next.
const adCounter = s => { const m = String(s || '').match(/(\d+)\s*(?:of|dari)\s*(\d+)/i); return m ? m[1] + '/' + m[2] : ''; };
const fmtClock = x => x == null ? '?' : `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, '0')}`;
const descPlayer = c => !c.player ? 'no YouTube player on this tab' : c.ad ? `an ad${c.badge ? ` (${c.badge})` : ''} ${fmtClock(c.t)}/${fmtClock(c.dur)}` : `the video ${c.vid}${c.title ? ` "${c.title}"` : ''} ${fmtClock(c.t)}/${fmtClock(c.dur)}`;

// finds the recorded button now; returns {box, desc, n} or {why}. Scrolls it into view if needed.
// mode: 'words' | 'any' | 'selector' (CSS, or XPath when it starts with / or ()
function pageFindButton(t, hint, mode, noScroll) {
  return `(() => {
    const fp = ${PAGE_FP}, T = ${JSON.stringify(t)}, H = ${JSON.stringify(hint || null)}, ANY = ${mode === 'any' ? 'true' : 'false'}, SEL = ${mode === 'selector' ? 'true' : 'false'}, NOSCROLL = ${noScroll ? 'true' : 'false'};
    const lc = s => String(s || '').toLowerCase();
    const scored = [];
    // SEL: exactly the elements the CSS selector / XPath names; of the visible ones, the nearest to the
    // recorded spot. No words, no position rules.
    if (SEL) {
      let els;
      try {
        const q = String(T.sel || '').trim();
        if (q.startsWith('/') || q.startsWith('(')) { const it = document.evaluate(q, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); els = []; for (let i = 0; i < it.snapshotLength; i++) els.push(it.snapshotItem(i)); }
        else els = [...document.querySelectorAll(q)];
      } catch (err) { return { why: 'the selector is not valid (' + String(err.message || err).slice(0, 100) + ')' }; }
      els = els.filter(e => e && e.nodeType === 1);
      for (const e of els) {
        const r = e.getBoundingClientRect(), st = getComputedStyle(e);
        if (r.width < 3 || r.height < 3 || st.visibility === 'hidden' || st.display === 'none' || +st.opacity === 0) continue;
        scored.push({ e, sc: 0, d: H ? Math.hypot(r.x + r.width / 2 - H[0], r.y + r.height / 2 - H[1]) : 0 });
      }
      if (!scored.length) return { why: els.length ? els.length + ' element(s) match the selector, none visible' : 'nothing matches the selector' };
    }
    // ANY: words do not count. Same kind of element (tag, classes, parent's classes) near the same
    // relative spot in the same container. Moving a bit is fine; the nearest such element wins.
    let root = document, box = null;
    if (ANY && T.rel) {
      if (T.rel.in) { root = document.getElementById(T.rel.in); if (!root) return { why: 'its container #' + T.rel.in + ' is not on the page' }; const r = root.getBoundingClientRect(); box = [r.x, r.y, r.width, r.height]; }
      else box = [0, 0, innerWidth, innerHeight];
    }
    if (ANY) {
      const generic = c => c === 'style-scope';
      const tc = (T.cls || []).filter(c => !generic(c)), pc = (T.pcls || []).filter(c => !generic(c));
      for (const e of root.querySelectorAll(T.tag || '*')) {
        const r = e.getBoundingClientRect(), st = getComputedStyle(e);
        if (r.width < 3 || r.height < 3 || st.visibility === 'hidden' || st.display === 'none' || +st.opacity === 0) continue;
        const f = fp(e), pe = e.parentElement;
        const ec = f.cls, ep = pe && typeof pe.className === 'string' ? pe.className.split(/\s+/) : [];
        const shared = tc.filter(c => ec.includes(c)).length, pshared = pc.filter(c => ep.includes(c)).length;
        if (tc.length && shared < Math.ceil(tc.length / 2)) continue;   // at least half its own classes
        if (!tc.length && pc.length && !pshared) continue;              // no classes: its parent's must agree
        let sc = shared * 2 + pshared + (T.role && f.role === T.role ? 1 : 0) + (T.id && f.id === T.id ? 4 : 0);
        let d = 0;
        if (box) {
          const fx = (r.x + r.width / 2 - box[0]) / box[2], fy = (r.y + r.height / 2 - box[1]) / box[3];
          d = Math.hypot((fx - T.rel.fx) * box[2], (fy - T.rel.fy) * box[3]);  // px within the container
          if (d > Math.max(120, 0.25 * Math.hypot(box[2], box[3]))) continue; // too far: a different element
        }
        scored.push({ e, sc: sc - d / 40, d });
      }
    }
    // A scan (NOSCROLL) must also say "not there": another element with the same words elsewhere on the
    // page (a decoy, a "Watch later") must not count. So a scan only accepts a match near the recorded
    // spot: the same relative place in the same container (so it fits other screen sizes), within the
    // same radius "any words" uses. A Button step does not need this: it ranks by distance instead.
    let near = null;
    if (NOSCROLL && !ANY && !SEL) {
      if (T.rel) {
        let b = [0, 0, innerWidth, innerHeight];
        if (T.rel.in) { const c = document.getElementById(T.rel.in); if (!c) return { why: 'its container #' + T.rel.in + ' is not on the page' }; const q = c.getBoundingClientRect(); b = [q.x, q.y, q.width, q.height]; }
        near = { x: b[0] + T.rel.fx * b[2], y: b[1] + T.rel.fy * b[3], max: Math.max(120, 0.25 * Math.hypot(b[2], b[3])) };
      } else if (H) near = { x: H[0], y: H[1], max: 120 };
    }
    if (!ANY && !SEL)
    for (const e of document.querySelectorAll(T.tag || '*')) {
      const r = e.getBoundingClientRect(), st = getComputedStyle(e);
      if (r.width < 3 || r.height < 3 || st.visibility === 'hidden' || st.display === 'none' || +st.opacity === 0) continue;
      if (near && Math.hypot(r.x + r.width / 2 - near.x, r.y + r.height / 2 - near.y) > near.max) continue;
      const f = fp(e);
      let sc = 0, words = !(T.text || T.label || (T.words && T.words.length));
      if (T.words && T.words.length) {
        // a list of accepted words: any one of them, in the text or the label; exact beats "contains"
        let best = 0;
        for (const w of T.words) for (const have of [f.text, f.label]) if (have) best = Math.max(best, lc(have) === lc(w) ? 6 : lc(have).includes(lc(w)) ? 2 : 0);
        if (best) { sc += best; words = true; }
      } else {
      if (T.text) { if (lc(f.text) === lc(T.text)) { sc += 6; words = true; } else if (f.text && lc(f.text).includes(lc(T.text))) { sc += 2; words = true; } }
      if (T.label) { if (lc(f.label) === lc(T.label)) { sc += 5; words = true; } else if (f.label && lc(f.label).includes(lc(T.label))) { sc += 2; words = true; } }
      }
      if (!words) continue;                       // a button with words is found by its words
      if (T.id) sc += f.id === T.id ? 6 : 0;
      if (T.href && f.href === T.href) sc += 3;
      if (T.role && f.role === T.role) sc += 1;
      sc += Math.min(3, (T.cls || []).filter(c => f.cls.includes(c)).length);
      if (!(T.text || T.label || (T.words && T.words.length)) && sc < 2) continue; // no words recorded: need id/link/classes to agree
      const d = H ? Math.hypot(r.x + r.width / 2 - H[0], r.y + r.height / 2 - H[1]) : 0;
      scored.push({ e, sc, d });
    }
    if (!scored.length) return { why: ANY ? 'no element of that kind near that spot' : near ? 'not there (near its recorded spot)' : 'not on the page' };
    scored.sort((a, b) => b.sc - a.sc || a.d - b.d);  // best match; a tie goes to the one nearest the recorded spot
    const e = scored[0].e;
    let r = e.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) { if (NOSCROLL) return { why: 'on the page but out of view (a scan never scrolls)' }; e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }); r = e.getBoundingClientRect(); }
    // is it really on top there? (an overlay or popup can cover it)
    const pts = [];
    for (const b of [.5, .25, .75]) for (const a of [.5, .3, .7, .15, .85]) pts.push([r.x + r.width * a, r.y + r.height * b]);
    const free = pts.filter(([x, y]) => { const h = document.elementFromPoint(x, y); return h && (h === e || e.contains(h) || h.contains(e) && h.closest(${JSON.stringify(PAGE_CLICKABLE)}) === e); });
    const f = fp(e);
    const desc = f.tag + (f.id ? '#' + f.id : '') + ((f.text || f.label) ? ' "' + (f.text || f.label).slice(0, 50) + '"' : '');
    if (!pts.some(([x, y]) => x >= 0 && y >= 0 && x < innerWidth && y < innerHeight)) return { why: 'outside the visible page (' + innerWidth + '×' + innerHeight + ')', desc };
    if (!free.length) { const h = document.elementFromPoint(pts[0][0], pts[0][1]); return { why: 'covered by ' + (h ? h.tagName.toLowerCase() + (h.id ? '#' + h.id : '') : 'something'), desc }; }
    return { box: [r.x, r.y, r.width, r.height], free, all: free.length === pts.length, desc, n: scored.length };
  })()`;
}

class Driver {
  constructor(profile, app) {
    this.p = profile; this.app = app;
    this.cdp = null; this.cur = null; this.session = null;
    this.born = new Map();   // targetId → when it opened (pre-existing tabs: 1, 2, 3 … in Chrome's order)
    this.mice = new Map();   // targetId → last mouse position in that tab
    this.mouse = { x: 200, y: 200 };
    this.since = 0;          // a run sets this: NEWEST = tabs opened since then
    this.lastClick = null;   // { at, target } of the last click, for "the click opened a tab" waits
    this.used = now();
  }

  // one tab-switching operation at a time on this profile (see the note at Driver.lock)
  lock(fn) {
    const prev = this.queueTail || Promise.resolve();
    let release;
    this.queueTail = new Promise(r => { release = r; });
    return prev.catch(() => {}).then(fn).finally(release);
  }
  screenshot(...a) { return this.lock(() => this._screenshot(...a)); }
  inspect(...a) { return this.lock(() => this._inspect(...a)); }
  pick(...a) { return this.lock(() => this._pick(...a)); }
  selCount(...a) { return this.lock(() => this._selCount(...a)); }
  probePlayer(...a) { return this.lock(() => this._probePlayer(...a)); }
  // presses play on PRIME and checks that it took: first play() as a user gesture, then a real click on the
  // player's play button. { r: 'playing' | 'ended' | 'no video' | 'resumed' | 'still paused', how, why }
  resumePrime() {
    return this.lock(async () => {
      const { id } = await this.resolve('prime'); await this.use(id);
      const st = () => this.evaluate(PAGE_PLAYSTATE, 4000);
      let s = await st();
      if (!s.v) return { r: 'no video' };
      if (s.ended) return { r: 'ended' };
      if (!s.paused) return { r: 'playing' };
      const g = await this.cdp.send('Runtime.evaluate', { expression: PAGE_PLAY, returnByValue: true, awaitPromise: true, userGesture: true }, this.session, 6000).catch(e => ({ result: { value: e.message } }));
      const why = (g && g.result && g.result.value) || '?';
      await sleep(700); s = await st();
      if (!s.paused) return { r: 'resumed', how: 'play' };
      // the controls show while the mouse is over the player; then click its play button
      const p = await this.evaluate(PAGE_PLAYER_BOX, 4000).catch(() => null);
      if (p) { await this.front(); await this.input('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' }).catch(() => {}); await sleep(400); }
      const b = await this.evaluate(PAGE_PLAYBTN, 4000).catch(() => null);
      if (b) { await this.press(b.x, b.y); await sleep(800); s = await st(); if (!s.paused) return { r: 'resumed', how: "clicked the player's play button" }; }
      return { r: 'still paused', why: why === 'ok' ? 'play() said ok but the video stayed paused' + (b ? ', and the play button did not help' : ', no play button to click') : why };
    });
  }
  probe(...a) { return this.lock(() => this._probe(...a)); }
  // a wait step touches no tab, so it does not hold the others up
  step(s) { return s && s.type === 'wait' ? this._step(s) : this.lock(() => this._step(s)); }

  async ensure() {
    this.used = now();
    if (this.cdp && !this.cdp.closed) return;
    this.cdp = await ExtCDP.connect();
    this.cur = null; this.session = null; this.born.clear(); this.mice.clear();
    this.cdp.on(m => {
      if (m.method === 'Target.targetCreated' && m.params.targetInfo.type === 'page' && !this.born.has(m.params.targetInfo.targetId))
        this.born.set(m.params.targetInfo.targetId, now());
      if (m.method === 'Target.targetDestroyed') {
        const id = m.params.targetId;
        this.born.delete(id); this.mice.delete(id);
        if (this.cur === id) { this.cur = null; this.session = null; }
      }
      if (m.method === 'Target.detachedFromTarget' && m.params.sessionId === this.session) { this.session = null; this.cur = null; }
    });
    const { targetInfos } = await this.cdp.send('Target.getTargets');
    let i = 1;
    for (const t of targetInfos) if (t.type === 'page' && !this.born.has(t.targetId)) this.born.set(t.targetId, i++);
    await this.cdp.send('Target.setDiscoverTargets', { discover: true });
  }

  async pages() {
    const { targetInfos } = await this.cdp.send('Target.getTargets');
    const ps = targetInfos.filter(t => t.type === 'page' && !isInternal(t.url));
    for (const t of ps) if (!this.born.has(t.targetId)) this.born.set(t.targetId, now());
    return ps;
  }

  // PRIME: (extension) hotplay's tabs.json cannot be read from here. hotplay pins the tab it keeps
  // playing, so: the pinned YouTube watch tab; else the first YouTube watch tab; else the first tab.
  primeId(pages) {
    const t = pages.find(t => t.pinned && isWatch(t.url)) || pages.find(t => isWatch(t.url)) || pages[0];
    if (!t) throw new Error('the profile has no open tab');
    return t.targetId;
  }

  // NEWEST: newest-opened tab other than PRIME (during a run: opened by this run)
  newestId(pages, since = this.since) {
    const prime = this.primeId(pages);
    const c = pages.filter(t => t.targetId !== prime && (this.born.get(t.targetId) || 0) >= since)
      .sort((a, b) => (this.born.get(b.targetId) || 0) - (this.born.get(a.targetId) || 0));
    return c.length ? c[0].targetId : null;
  }

  async resolve(where) {
    await this.ensure();
    let pages = await this.pages();
    if (where !== 'newest') return { id: this.primeId(pages), pages };
    // A click on another tab may be about to open a tab: wait up to 8 s for it, so the step
    // never lands on an older tab by mistake.
    const lc = this.lastClick;
    const newestBorn = () => Math.max(0, ...pages.filter(t => t.targetId !== this.primeId(pages)).map(t => this.born.get(t.targetId) || 0));
    let id = this.newestId(pages), note = '';
    if (lc && newestBorn() < lc.at) {
      // the click was on another tab (PRIME → expected to open NEWEST): up to 8 s; a click inside
      // NEWEST usually navigates in place, so only 2 s more there
      const other = lc.target !== id;
      const until = now() + (other ? 8000 : 2000);
      while (now() < until && newestBorn() < lc.at) { await sleep(250); pages = await this.pages(); }
      id = this.newestId(pages);
      if (other && newestBorn() < lc.at) note = 'the last click opened no new tab, so NEWEST is a tab opened before it';
    }
    this.lastClick = null; // a click's possible new tab is waited for once, by the next NEWEST step
    if (!id) throw new Error(this.since ? 'NEWEST: this run has not opened any tab (or they were closed)' : 'NEWEST: no tab is open besides PRIME');
    return { id, pages, note };
  }

  async use(targetId) {
    if (this.cur === targetId && this.session) return;
    if (this.cur) this.mice.set(this.cur, this.mouse);
    const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true });
    this.cur = targetId; this.session = sessionId;
    this.mouse = this.mice.get(targetId) || { x: 200, y: 200 };
    await this.cdp.send('Target.activateTarget', { targetId }).catch(() => {});
    // a tab that just opened (a click's new tab, a "new tab" step) must finish loading before
    // anything is done in it. It starts as about:blank, which reports "complete" at once — so
    // wait for its real address first.
    if (now() - (this.born.get(targetId) || 0) < 30_000) await this.waitLoaded(15_000, true);
  }

  async evaluate(expr, timeout = 8000) {
    const r = await this.cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, this.session, timeout);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split('\n')[0] || 'page error');
    return r.result?.value;
  }

  async viewport() {
    const m = await this.cdp.send('Page.getLayoutMetrics', {}, this.session);
    const v = m.cssVisualViewport || m.cssLayoutViewport || {};
    return { w: Math.round(v.clientWidth), h: Math.round(v.clientHeight) };
  }

  async _screenshot(where = 'prime') {
    const { id } = await this.resolve(where);
    await this.use(id);
    const vp = await this.viewport();
    const { data } = await this.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 55 }, this.session, 15_000);
    return { b64: data, viewport: vp };
  }

  // the tab the driver is on (where a failure happened), else PRIME
  async screenshotHere() {
    await this.ensure();
    if (!this.cur || !this.session) return this.screenshot('prime');
    const vp = await this.viewport();
    const { data } = await this.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 55 }, this.session, 15_000);
    return { b64: data, viewport: vp };
  }

  async tabs() {
    await this.ensure();
    const pages = await this.pages();
    const prime = this.primeId(pages), newest = this.newestId(pages, 0);
    return pages.map(t => ({ id: t.targetId, title: t.title, url: t.url, role: t.targetId === prime ? 'prime' : t.targetId === newest ? 'newest' : 'other', born: this.born.get(t.targetId) || 0 }))
      .sort((a, b) => a.born - b.born);
  }

  // what is under the mouse at (x, y): shown in logs so a misplaced click is obvious
  async describeAt(x, y) {
    return this.evaluate(`(() => {
      const e = document.elementFromPoint(${+x}, ${+y});
      if (!e) return 'nothing (outside the page)';
      const t = (e.closest('a,button,[role=button],input,select,textarea,label') || e);
      const txt = (t.getAttribute('aria-label') || t.innerText || t.value || t.title || '').trim().replace(/\\s+/g, ' ').slice(0, 50);
      const cls = typeof t.className === 'string' && t.className.trim() ? '.' + t.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
      return t.tagName.toLowerCase() + (t.id ? '#' + t.id : '') + cls + (txt ? ' "' + txt + '"' : '');
    })()`, 4000).catch(() => '(could not inspect the page)');
  }

  // Chrome does not process mouse/key input for a background tab: the call just hangs until the
  // tab is in front again, so every input step first brings its tab to the front.
  async front() { await this.cdp.send('Target.activateTarget', { targetId: this.cur }).catch(() => {}); }
  // GNOME (Wayland) does not draw a window that is completely covered, and Chrome confirms a
  // mouse/key event only after it has drawn a frame — so input to a hidden window hangs (or takes
  // ~1 s per event). A screenshot makes Chrome draw a frame, so every event goes out with a
  // screenshot beside it (measured: ~20 ms per event instead of 1 s or never).
  // If an event is still not confirmed after 1.5 s, the tab is brought to the front and another
  // frame forced; the SAME event is awaited — it is never sent twice, so a click cannot land twice.
  // No `clip`: a clipped screenshot makes Chrome resize the page to the clip for a moment, and two
  // overlapping ones can leave the page stuck at that size (seen: innerWidth 4). One at a time.
  forceFrame() {
    if (this.framing) return this.framing;
    return (this.framing = this.cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 1, optimizeForSpeed: true }, this.session, 5000)
      .catch(() => {}).finally(() => { this.framing = null; }));
  }
  async input(method, params) {
    const p = this.cdp.send(method, params, this.session, 12_000);
    this.forceFrame();
    let done = false; p.then(() => { done = true; }, () => { done = true; });
    for (let i = 0; i < 4 && !done; i++) {
      await Promise.race([p.catch(() => {}), sleep(1500)]);
      if (done) break;
      await this.front();
      await this.forceFrame();
    }
    try { return await p; }
    catch (e) { throw /timed out/.test(e.message) ? new Error('the tab did not take the mouse/key input (no frame drawn in 12 s)') : e; }
  }

  // recording: which button is under (x, y) in this tab
  async _inspect(where, x, y) {
    const { id } = await this.resolve(where);
    await this.use(id);
    // a real hover there, so the page shows what it shows under a mouse: YouTube reveals its player
    // controls only when it sees the mouse move (one event is not enough), for ~3 s each time
    for (const [dx, dy] of [[-6, -4], [-3, -2], [0, 0]]) {
      await this.input('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.max(0, x + dx), y: Math.max(0, y + dy) }).catch(() => {});
      await sleep(25);
    }
    this.mouse = { x, y };
    return this.evaluate(`(() => {
      const fp = ${PAGE_FP};
      const st = (${PAGE_STACK})(${+x}, ${+y});
      if (!st.els.length) return null;
      return { def: st.def, list: st.els.map(e => {
        const r = e.getBoundingClientRect(), t = fp(e);
        const words = (t.text || t.label || '').replace(/ +/g, ' ').slice(0, 40);
        return { box: [r.x, r.y, r.width, r.height].map(Math.round), clickable: st.clickable(e),
          label: t.tag + (t.id ? '#' + t.id : t.cls && t.cls[0] ? '.' + t.cls[0] : '') + (words ? ' "' + words + '"' : '') };
      }) };
    })()`, 4000);
  }

  async _pick(where, x, y, idx) {
    await this.ensure();
    const { id } = await this.resolve(where);
    await this.use(id);
    const r = await this.evaluate(pageFingerprintAt(x, y, idx), 5000);
    if (!r) throw new Error('nothing there (outside the page)');
    return r;
  }

  async press(x, y, double) {
    const count = double ? 2 : 1;
    this.lastClick = { at: now(), target: this.cur };
    for (let c = 1; c <= count; c++) {
      await this.input('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: c });
      await sleep(rand(50, 110));
      await this.input('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: c });
      if (c < count) await sleep(rand(60, 120));
    }
  }
  // watch briefly for a tab a click opens, so the next NEWEST step finds it
  async watchOpened(before) {
    for (const until = now() + 1500; now() < until;) {
      await sleep(250);
      const opened = (await this.pages()).filter(t => !before.has(t.targetId));
      if (opened.length) {
        // follow it: the browser shows the new tab now, so the run (and its picture) moves there too;
        // use() waits for it to load, so the next step finds the page ready
        await this.use(opened[0].targetId).catch(() => {});
        const u = (await this.pages()).find(t => t.targetId === opened[0].targetId);
        return ` → opened a new tab (${((u && u.url) || opened[0].url).slice(0, 80) || 'loading'}) — now on it`;
      }
    }
    return '';
  }

  // deadline (optional): past it the glide jumps to (x, y) — a slow page takes up to 12 s per event
  async moveTo(x, y, deadline = Infinity) {
    const from = this.mouse, n = Math.max(6, Math.min(25, Math.round(Math.hypot(x - from.x, y - from.y) / 25)));
    for (let i = 1; i <= n; i++) {
      if (i < n && now() > deadline) i = n;
      const k = i / n, e = k * k * (3 - 2 * k); // ease in/out
      await this.input('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + (x - from.x) * e, y: from.y + (y - from.y) * e, button: 'none' });
      await sleep(rand(8, 18));
    }
    this.mouse = { x, y };
  }

  async waitLoaded(ms = 20_000, notBlank = false) {
    const until = now() + ms;
    while (now() < until) {
      const s = await this.evaluate('[document.readyState, location.href].join(" ")', 3000).catch(() => null);
      if (s && s.startsWith('complete ') && !(notBlank && s.endsWith(' about:blank'))) return true;
      await sleep(300);
    }
    return false;
  }

  async tabLabel(where) {
    const host = await this.evaluate('location.host', 2000).catch(() => '');
    return `${where === 'newest' ? 'NEWEST' : 'PRIME'}${host ? ' ' + host : ''}`;
  }

  async _selCount(sel, where) {
    const { id } = await this.resolve(where === 'newest' ? 'newest' : 'prime');
    await this.use(id);
    return this.evaluate(`(() => {
      const q = ${JSON.stringify(String(sel || '').trim())};
      if (!q) return { n: 0, visible: 0 };
      let els;
      try {
        if (q.startsWith('/') || q.startsWith('(')) { const it = document.evaluate(q, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); els = []; for (let i = 0; i < it.snapshotLength; i++) els.push(it.snapshotItem(i)); }
        else els = [...document.querySelectorAll(q)];
      } catch (e) { return { error: 'not a valid selector: ' + String(e.message || e).slice(0, 100) }; }
      els = els.filter(e => e && e.nodeType === 1);
      const vis = els.filter(e => { const r = e.getBoundingClientRect(), st = getComputedStyle(e); return r.width >= 3 && r.height >= 3 && st.visibility !== 'hidden' && st.display !== 'none' && +st.opacity !== 0; });
      return { n: els.length, visible: vis.length };
    })()`, 5000);
  }

  async _probePlayer(s) {
    const { id } = await this.resolve(s.where === 'newest' ? 'newest' : 'prime');
    await this.use(id);
    return this.evaluate(PAGE_PLAYER, 5000);
  }

  // one look for a scan step's button, for the watch loop: never scrolls, never clicks
  async _probe(s) {
    const { id } = await this.resolve(s.where === 'newest' ? 'newest' : 'prime');
    await this.use(id);
    return this.evaluate(pageFindButton(s.target, s.x !== undefined ? [+s.x, +s.y] : null, s.match, true), 5000);
  }

  // ---- the steps ----------------------------------------------------------
  // each returns a one-line description of what happened, or throws
  async _step(s) {
    await this.ensure();
    if (s.type === 'wait') {
      let on = '';
      if (s.where === 'prime' || s.where === 'newest') {
        on = await this.lock(async () => {
          const { id } = await this.resolve(s.where);
          await this.use(id); await this.front();
          return ` on ${await this.tabLabel(s.where)}`;
        });
      }
      const a = Math.max(0, +s.sec || 1), b = Math.max(a, +s.to || a);
      const ms = Math.round(rand(a, b) * 1000);
      await this.sleepCancellable(ms);
      return `waited ${(ms / 1000).toFixed(1)}s${on}`;
    }
    if (s.type === 'newtab') {
      const url = checkUrl(s.url);
      const { targetId } = await this.cdp.send('Target.createTarget', { url });
      this.born.set(targetId, now());
      await this.use(targetId);
      const ok = await this.waitLoaded();
      return `NEWEST: opened a new tab ${url}${ok ? '' : ' (still loading after 20s)'}`;
    }
    const where = s.where === 'newest' ? 'newest' : 'prime';
    const { id, pages, note } = await this.resolve(where);
    if (s.type === 'close') {
      if (id === this.primeId(pages)) throw new Error('PRIME is never closed (it is the tab hotplay keeps playing)');
      await this.use(id);
      const label = await this.tabLabel(where);
      await this.cdp.send('Target.closeTarget', { targetId: id });
      this.born.delete(id); this.mice.delete(id); this.cur = null; this.session = null; this.lastClick = null;
      return `${label}: closed${note ? ` (${note})` : ''}`;
    }
    await this.use(id);
    if (['click', 'button', 'move', 'scroll', 'key'].includes(s.type)) await this.front();
    const label = await this.tabLabel(where);
    const say = t => `${label}: ${t}${note ? ` (${note})` : ''}`;
    switch (s.type) {
      case 'click': case 'move': {
        const x = +s.x, y = +s.y;
        const vp = await this.viewport();
        if (!(x >= 0 && y >= 0 && x < vp.w && y < vp.h)) throw new Error(`${label}: point ${x},${y} is outside the visible page (${vp.w}×${vp.h})`);
        const what = await this.describeAt(x, y);
        await this.moveTo(x, y);
        if (s.type === 'move') return say(`mouse over ${what}`);
        const before = new Set(pages.map(t => t.targetId));
        await this.press(x, y, s.double);
        return say(`${s.double ? 'double-clicked' : 'clicked'} ${what}${await this.watchOpened(before)}`);
      }
      case 'button': {
        // wait for the button to be there and uncovered, then click a random spot inside it.
        // s.alts = the "or" buttons right after this step: each round tries this one first, then each
        // alternative in order, and clicks the first one found. The wait is the longest of their timeouts.
        const opts = [s, ...(s.alts || [])];
        const secs = Math.max(...opts.map(o => +o.timeout || 10));
        const until = now() + secs * 1000;
        let f = null, pick = 0, whys;
        for (;;) {
          if (this.cancel) throw new Error('stopped');
          whys = [];
          for (pick = 0; pick < opts.length; pick++) {
            const o = opts[pick];
            f = await this.evaluate(pageFindButton(o.target, o.x !== undefined ? [+o.x, +o.y] : null, o.match), 5000).catch(e => ({ why: e.message }));
            if (f && f.box) break;
            whys.push(`${btnName(o.target)} ${f && f.why || 'not found'}${f && f.desc ? ` (${f.desc})` : ''}`);
          }
          if (f && f.box) break;
          if (now() >= until) throw new Error(`${label}: ${opts.length > 1 ? `none of ${opts.length} buttons found after ${secs}s: ${whys.join('; ')}` : `button ${whys[0]} after ${secs}s`}`);
          await sleep(400);
        }
        s = opts[pick];
        const alt = opts.length > 1 ? (pick ? ` (alternative ${pick} of ${opts.length - 1}: the first choice was not there)` : ' (first choice)') : '';
        const vp = await this.viewport();
        const [bx, by, bw, bh] = f.box;
        // a random spot in the middle half when the button is fully uncovered, else an uncovered spot
        let [x, y] = f.all ? [bx + bw * rand(.25, .75), by + bh * rand(.25, .75)] : f.free[Math.floor(Math.random() * f.free.length)];
        x = Math.max(1, Math.min(vp.w - 2, Math.round(x))); y = Math.max(1, Math.min(vp.h - 2, Math.round(y)));
        await this.moveTo(x, y);
        const before = new Set((await this.pages()).map(t => t.targetId));
        await this.press(x, y, s.double);
        return say(`${s.double ? 'double-clicked' : 'clicked'} button ${f.desc} at ${x},${y}${f.all ? '' : ' (partly covered: clicked an uncovered part)'}${f.n > 1 ? ` (best of ${f.n} matches)` : ''}${alt}${await this.watchOpened(before)}`);
      }
      case 'scan': {
        if (s.kind === 'ad' || s.kind === 'video') {
          const c = await this.evaluate(PAGE_PLAYER, 5000);
          return say(`scan: playing now: ${descPlayer(c)} — a running watch fires each time a new ${s.kind} starts`);
        }
        // in the editor: is the button there now? (a running watch keeps checking forever)
        const until = now() + 10_000;
        for (;;) {
          if (this.cancel) throw new Error('stopped');
          const f = await this.evaluate(pageFindButton(s.target, s.x !== undefined ? [+s.x, +s.y] : null, s.match, true), 5000).catch(e => ({ why: e.message }));
          if (f && f.box) return say(`scan: found ${f.desc} — a running watch would start the steps below now (scan clicks nothing)`);
          if (now() >= until) throw new Error(`${label}: scan: ${btnName(s.target)} ${f && f.why || 'not found'} (checked 10s here; a running watch keeps checking)`);
          await sleep(500);
        }
      }
      case 'scroll': {
        const x = +s.x || 300, y = +s.y || 300, total = Math.round(+s.dy || 600);
        const chunks = Math.max(1, Math.round(Math.abs(total) / 120));
        // best effort: a page that is still loading (or Chrome's own error page) may not take the wheel;
        // each notch could wait 12 s and the step hit its 60 s limit, failing the round before its close /
        // back-to-PRIME steps (seen in a 24 h test). Stop at the first notch it does not take, at most 20 s.
        // the glide to (x, y) shares the budget: its mouse moves wait for a frame too (seen in a 24 h test: the
        // glide alone used the 60 s on a landing page that was still loading)
        const t0 = now();
        let done = 0;
        try { await this.moveTo(x, y, t0 + 8_000); }
        catch (e) { if (!/did not take/.test(e.message)) throw e; return say(`did not scroll: the page did not take the mouse (still loading or not answering)`); }
        for (let i = 0; i < chunks; i++) {
          if (now() - t0 > 20_000) break;
          try { await this.input('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: total / chunks }); done++; }
          catch (e) { if (!/did not take/.test(e.message)) throw e; break; }
          await sleep(rand(40, 90));
        }
        const px = Math.round(Math.abs(total) * done / chunks);
        return say(`scrolled ${total > 0 ? 'down' : 'up'} ${px}px${done < chunks ? ` of ${Math.abs(total)} (the page stopped taking the wheel: still loading or not answering)` : ''}`);
      }
      case 'goto': {
        const url = checkUrl(s.url);
        await this.cdp.send('Page.navigate', { url }, this.session);
        await sleep(500);
        const ok = await this.waitLoaded();
        return say(`opened ${url}${ok ? '' : ' (still loading after 20s)'}`);
      }
      case 'back': {
        // Chrome's own history, not the page's history.back(): works even when the page is busy
        const h = await this.cdp.send('Page.getNavigationHistory', {}, this.session);
        if (!(h.currentIndex > 0)) throw new Error(`${label}: there is no previous page in this tab`);
        await this.cdp.send('Page.navigateToHistoryEntry', { entryId: h.entries[h.currentIndex - 1].id }, this.session);
        await sleep(800); await this.waitLoaded();
        return say('went back one page');
      }
      case 'key': {
        const k = KEYS[s.key];
        if (!k) throw new Error(`unknown key ${s.key}`);
        await this.input('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k });
        await sleep(rand(40, 90));
        await this.input('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
        return say(`pressed ${s.key}`);
      }
      default: throw new Error(`unknown step type ${s.type}`);
    }
  }

  // tabs this run opened that are still open (closed at the end of a run)
  async openedSince(since) {
    const pages = await this.pages();
    const prime = this.primeId(pages);
    return pages.filter(t => t.targetId !== prime && (this.born.get(t.targetId) || 0) >= since).map(t => t.targetId);
  }

  async sleepCancellable(ms) {
    const until = now() + ms;
    while (now() < until) { if (this.cancel) throw new Error('stopped'); await sleep(Math.min(250, until - now())); }
  }

  close() { if (this.cdp) this.cdp.close(); this.cdp = null; this.cur = null; this.session = null; }
}

const KEYS = {
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
  PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
  PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
};
const STEP_TYPES = ['scan', 'click', 'button', 'move', 'scroll', 'wait', 'goto', 'back', 'newtab', 'close', 'key'];
// steps that act on a tab carry `where` (PRIME or NEWEST); wait and newtab do not
const TAB_STEPS = ['scan', 'click', 'button', 'move', 'scroll', 'goto', 'back', 'close', 'key'];

// Macros saved before `where` existed used "switch to newest/main tab" steps and acted on whatever
// tab was current. Same behaviour, new form: each step gets the tab it was acting on.
function migrateSteps(steps) {
  if (!steps.some(s => s.type === 'tab' || (TAB_STEPS.includes(s.type) && !s.where))) return null;
  let cur = 'prime';
  const out = [];
  for (const s of steps) {
    if (s.type === 'tab') { cur = s.which === 'main' ? 'prime' : 'newest'; continue; }
    if (s.type === 'newtab') { out.push(s); cur = 'newest'; continue; }
    const o = TAB_STEPS.includes(s.type) ? { ...s, where: s.where || cur } : s;
    out.push(o);
    if (s.type === 'close') cur = 'prime';
  }
  return out;
}

function btnName(t) { return `${t.tag}${t.id ? '#' + t.id : ''}${t.words && t.words.length ? ' ' + t.words.map(w => `"${w}"`).join(' or ').slice(0, 120) : (t.text || t.label) ? ` "${(t.text || t.label).slice(0, 50)}"` : ''}`; }
// "Ask Bid","Learn Us","Shop now" -> ['Ask Bid', 'Learn Us', 'Shop now']; no quotes -> the whole value is one entry
function parseWords(v) {
  if (Array.isArray(v)) return v.map(w => String(w).trim().slice(0, 80)).filter(Boolean).slice(0, 30);
  v = String(v || '').trim();
  if (!v) return [];
  if (v.includes('"')) return [...v.matchAll(/"([^"]*)"/g)].map(m => m[1].trim().slice(0, 80)).filter(Boolean).slice(0, 30);
  return [v.slice(0, 80)];
}

function checkUrl(u) {
  let url;
  try { url = new URL(String(u || '').trim()); } catch { throw new Error(`not a link: ${u}`); }
  if (!/^https?:$/.test(url.protocol)) throw new Error('only http/https links');
  return url.href;
}

function cleanStep(s) {
  if (!s || !STEP_TYPES.includes(s.type)) throw new Error(`unknown step type ${s && s.type}`);
  const o = { type: s.type };
  const num = (k, lo, hi) => { const v = +s[k]; if (!Number.isFinite(v) || v < lo || v > hi) throw new Error(`${s.type}: ${k} must be ${lo}–${hi}`); o[k] = Math.round(v * 10) / 10; };
  if (s.type === 'click' || s.type === 'move') { num('x', 0, 10000); num('y', 0, 10000); if (s.type === 'click' && s.double) o.double = true; }
  if (s.type === 'scan' && (s.kind === 'ad' || s.kind === 'video')) {
    // scan for content: fires each time a new ad / a new video starts in the YouTube player
    o.kind = s.kind;
    o.every = 1; if (s.every !== undefined && s.every !== '') num('every', 0.5, 60);
    o.cooldown = 0; if (s.cooldown !== undefined && s.cooldown !== '') num('cooldown', 0, 3600);
  } else if (s.type === 'button' || s.type === 'scan') {
    const T = s.type, t = s.target || {};
    const str = (v, n) => String(v || '').slice(0, n);
    o.target = { tag: str(t.tag, 20).toLowerCase().replace(/[^a-z0-9-]/g, ''), text: str(t.text, 80), label: str(t.label, 80), id: str(t.id, 80),
      cls: (Array.isArray(t.cls) ? t.cls : []).slice(0, 6).map(c => str(c, 60)).filter(Boolean), href: str(t.href, 300), role: str(t.role, 30) };
    if (t.sel) o.target.sel = str(t.sel, 400).trim();
    const words = parseWords(t.words);
    if (words.length) o.target.words = words;
    o.target.pcls = (Array.isArray(t.pcls) ? t.pcls : []).slice(0, 4).map(c => str(c, 60)).filter(Boolean);
    if (t.rel && Number.isFinite(+t.rel.fx) && Number.isFinite(+t.rel.fy)) o.target.rel = { in: str(t.rel.in, 80), fx: +(+t.rel.fx).toFixed(4), fy: +(+t.rel.fy).toFixed(4) };
    if (!o.target.tag) throw new Error(`${T}: no button recorded`);
    o.match = s.match === 'any' ? 'any' : s.match === 'selector' ? 'selector' : 'words';
    if (o.match === 'selector') { if (!o.target.sel) throw new Error(`${T}: type a CSS selector or an XPath`); }
    else if (o.match === 'any') { if (!o.target.rel) throw new Error(`${T}: record it again to use "any words" (no position saved)`); }
    else if (!o.target.words && !o.target.text && !o.target.label && !o.target.id && !o.target.href && !o.target.cls.length) throw new Error(`${T}: nothing identifies this button (no words, id, link or class)`);
    if (s.x !== undefined && s.x !== '') { num('x', 0, 10000); num('y', 0, 10000); }
    if (T === 'button') {
      o.timeout = 10; if (s.timeout !== undefined && s.timeout !== '') num('timeout', 1, 120);
      if (s.double) o.double = true;
      if (s.or) o.or = true; // an alternative to the button step above: used only when that one is not found
    } else {
      // scan: look every `every` s; after the steps below ran, fire again once the button has gone
      // away and come back ('gone'), or simply after the cooldown even if it stayed ('cooldown')
      o.every = 1; if (s.every !== undefined && s.every !== '') num('every', 0.5, 60);
      o.rearm = s.rearm === 'cooldown' ? 'cooldown' : 'gone';
      o.cooldown = 5; if (s.cooldown !== undefined && s.cooldown !== '') num('cooldown', 0, 3600);
    }
  }
  if (s.type === 'scroll') { num('x', 0, 10000); num('y', 0, 10000); num('dy', -20000, 20000); }
  if (s.type === 'wait' && (s.where === 'prime' || s.where === 'newest')) o.where = s.where; // else: stay on the current tab
  if (s.type === 'wait') { num('sec', 0, 3600); if (s.to !== undefined && s.to !== '' && s.to !== null) { num('to', 0, 3600); if (o.to < o.sec) throw new Error('wait: "to" must be ≥ the first number'); } }
  if (s.type === 'goto' || s.type === 'newtab') o.url = checkUrl(s.url);
  if (TAB_STEPS.includes(s.type)) {
    o.where = s.where === undefined ? 'prime' : s.where;
    if (!WHERE.includes(o.where)) throw new Error(`${s.type}: where must be prime or newest`);
  }
  if (s.type === 'key') { if (!KEYS[s.key]) throw new Error(`key: one of ${Object.keys(KEYS).join(', ')}`); o.key = s.key; }
  if (s.note) o.note = String(s.note).slice(0, 120);
  return o;
}

// ---------------------------------------------------------------------------
// storage: chrome.storage.local instead of macros.json / runs.jsonl / shots/
// ---------------------------------------------------------------------------
const RUNS_MAX = 5000;   // runs kept for the Runs table and the Logs page
const SHOTS_MAX = 100;   // "what the page looked like when it failed" pictures kept

class Store {
  constructor() { this.macros = []; this.runs = []; this.shots = []; this.timers = {}; }
  async init() {
    const j = await chrome.storage.local.get(['macros', 'runs', 'shots']);
    this.macros = j.macros || [];
    let changed = false;
    for (const m of this.macros) { const n = migrateSteps(m.steps || []); if (n) { m.steps = n; changed = true; } }
    if (changed) this.save();
    this.runs = j.runs || [];
    this.shots = j.shots || [];
  }
  async load(k, dflt) { const j = await chrome.storage.local.get(k); return j[k] ?? dflt; }
  put(k, v) { return chrome.storage.local.set({ [k]: v }).catch(e => log(`storage ${k}: ${e.message}`)); }
  // a value written often (runs) is written at most once a second
  putSoon(k, get) { if (!this.timers[k]) this.timers[k] = setTimeout(() => { this.timers[k] = null; this.put(k, get()); }, 1000); }
  save() { this.put('macros', this.macros); }
  get(id) { return this.macros.find(m => m.id === id); }
  addRun(r) {
    this.runs.push(r);
    if (this.runs.length > RUNS_MAX) this.runs.splice(0, this.runs.length - RUNS_MAX);
    this.putSoon('runs', () => this.runs);
  }
  async saveShot(id, b64) {
    await chrome.storage.local.set({ ['shot:' + id]: b64 });
    this.shots.push(id);
    const drop = this.shots.splice(0, Math.max(0, this.shots.length - SHOTS_MAX));
    if (drop.length) await chrome.storage.local.remove(drop.map(x => 'shot:' + x));
    await this.put('shots', this.shots);
  }
  async shot(id) { return this.load('shot:' + id, null); }
}

// one browser = one profile; there is no fleet. A stub keeps the ported code unchanged.
const FLEET = { on: false, self: 'local', hosts: () => ['local'], others: () => [], id: (h, n) => n, split: id => ({ host: 'local', name: String(id) }) };

const DEFAULTS = { profile_name: 'this', max_parallel: 3, lease_sec: 300 };

// ---------------------------------------------------------------------------
// the app: drivers, leases, runs, loops, schedules (methods marked "(ported)" are hotplay-macro's)
// ---------------------------------------------------------------------------
class App {
  constructor() {
    this.cfg = { ...DEFAULTS };
    this.store = new Store();
    this.drivers = new Map(); this.busy = new Map(); this.queue = [];
    this.nextAt = new Map(); this.watchers = new Map();
    this.fleet = FLEET;
    this.profiles = [{ name: this.cfg.profile_name }];
  }
  async init() {
    this.cfg = { ...DEFAULTS, ...(await this.store.load('settings', {})) };
    this.profiles = [{ name: this.cfg.profile_name }];
    await this.store.init();
    this.nextAt = new Map(Object.entries(await this.store.load('nextAt', {})));
    await this.restoreWatchers();
    log(`hotplay-macro (extension): profile "${this.cfg.profile_name}", ${this.store.macros.length} macros, ${this.watchers.size} loops resumed`);
  }
  saveNextAt() { this.store.putSoon('nextAt', () => Object.fromEntries(this.nextAt)); }
  // anything going on that must keep the worker alive
  active() { return this.busy.size > 0 || this.queue.length > 0 || this.watchers.size > 0 || this.store.macros.some(m => m.schedule && m.schedule.enabled); }

  // a profile name change renames this browser's profile everywhere it is stored
  async setSettings(body) {
    const name = String(body.profile_name ?? this.cfg.profile_name).trim().replace(/[^\w.-]/g, '').slice(0, 30);
    if (!name) throw new Error('profile name: letters, digits, - . _');
    const mp = Math.round(+(body.max_parallel ?? this.cfg.max_parallel));
    if (!(mp >= 1 && mp <= 10)) throw new Error('max_parallel: 1–10');
    if (name !== this.cfg.profile_name && (this.busy.size || this.watchers.size)) throw new Error('stop the runs and loops before renaming the profile');
    if (name !== this.cfg.profile_name) {
      const old = this.cfg.profile_name;
      for (const m of this.store.macros) if (m.schedule) m.schedule.profiles = (m.schedule.profiles || []).map(p => p === old ? name : p);
      this.store.save();
      for (const d of this.drivers.values()) d.close();
      this.drivers.clear(); this.nextAt.clear(); this.saveNextAt();
    }
    this.cfg = { ...this.cfg, profile_name: name, max_parallel: mp };
    this.profiles = [{ name }];
    await this.store.put('settings', { profile_name: name, max_parallel: mp });
    return this.cfg;
  }

  signedOut() { return false; }   // (hotplay's status.json is not readable here)
  account() { return ''; }

  async logsAll(q) {
    const d = this.logsLocal(q);
    return { hours: q.hours, hosts: [{ name: d.host, ok: true, error: null, runs: d.runs }], pairs: d.pairs,
      errors: [...d.errors].sort((a, b) => b.count - a.count), hourly: [...d.hourly].sort((a, b) => a.t - b.t) };
  }

  // what the editor's profile list shows: this browser's tabs
  async overview() {
    const tabs = (await chrome.tabs.query({})).map(tabInfo).filter(t => !isInternal(t.url));
    const main = tabs.find(t => t.pinned && isWatch(t.url)) || tabs.find(t => isWatch(t.url)) || tabs[0];
    return [{ name: this.cfg.profile_name, up: true, tabs: tabs.length, title: main ? main.title.replace(/ - YouTube$/, '') : '', signedOut: false, account: '' }];
  }

  // (ported) ----------------------------------------------------------------
  profile(name) { const p = this.profiles.find(p => p.name === name); if (!p) throw new Error(`no profile ${name}`); return p; }
  driver(name) {
    let d = this.drivers.get(name);
    if (!d) this.drivers.set(name, d = new Driver(this.profile(name), this));
    return d;
  }
  // (extension) the lease cannot be a file: it lives in the service worker as
  // globalThis.hotplayMacroLease[<profile>] = { until, macro }, readable over the browser's DevTools
  // (the worker's target) by a keeper such as hotplay — see README "Living with hotplay".
  lease(name, macro) { (globalThis.hotplayMacroLease ||= {})[name] = { until: now() + this.cfg.lease_sec * 1000, macro }; }
  unlease(name) { if (globalThis.hotplayMacroLease) delete globalThis.hotplayMacroLease[name]; }
  // after writing the lease: wait while hotplay is in the middle of a check of this profile (it writes
  // state_dir/acting/<name> before it looks for a lease, and backs off when it finds one). A file
  // older than its "until" (a hotplay that died mid-check) is ignored. At most ~45 s.
  // (extension) hotplay's acting/<name> file cannot be read from here: a keeper that wants the same
  // handshake sets globalThis.hotplayActing[<profile>] = { until } in this worker before it acts.
  async waitHotplayIdle(name) {
    const t0 = now();
    for (;;) {
      const j = globalThis.hotplayActing && globalThis.hotplayActing[name];
      if (!j || !(j.until > now()) || now() - t0 > 46_000) return now() - t0;
      await sleep(100);
    }
  }
  readRuns(sinceMs) { return this.store.runs.filter(r => r.started >= sinceMs); }
  static normErr(e) {
    let t = String(e || 'failed');
    const m = t.match(/^step (\d+): /); const step = m ? +m[1] : null; if (m) t = t.slice(m[0].length);
    t = t.replace(/"[^"]*"/g, '"…"').replace(/(https?:\/\/[^/\s)]+)[^\s)]*/g, '$1').replace(/([a-z-]):[0-9a-z]{1,5}\b/gi, '$1:*')
      .replace(/\bat \d+,\d+/g, 'at x,y').replace(/\d+(\.\d+)?/g, 'N').replace(/\s+/g, ' ').trim().slice(0, 180);
    return { step, key: (step ? `step ${step}: ` : '') + t };
  }
  logsLocal({ hours = 24, play = false } = {}) {
    const key = `${hours}:${play}`;
    if (this.logsCache && this.logsCache.key === key && now() - this.logsCache.at < 10_000) return this.logsCache.data;
    const since = now() - hours * 3_600_000, host = this.fleet.self;
    const runs = this.readRuns(since).filter(r => play || !r.playId);
    const pairs = new Map(), errs = new Map(), hourly = new Map();
    for (const r of runs) {
      const k = `${r.macro}\u0000${r.profile}`;
      let a = pairs.get(k);
      if (!a) pairs.set(k, a = { macro: r.macro, profile: r.profile, host, runs: 0, ok: 0, failed: 0, fires: 0, ms: 0, last: 0, lastOk: 0, lastFail: 0, lastError: '', play: !!r.playId, steps: {} });
      a.runs++; a.ms += r.ms || 0; if (r.watch) a.fires++;
      if (r.ok) { a.ok++; a.lastOk = Math.max(a.lastOk, r.started); }
      else {
        a.failed++; if (r.started >= a.lastFail) { a.lastFail = r.started; a.lastError = r.error || 'failed'; }
        const { step, key: ek } = App.normErr(r.error);
        if (step) a.steps[step] = (a.steps[step] || 0) + 1;
        const gk = `${r.macro}\u0000${ek}`;
        let g = errs.get(gk);
        if (!g) errs.set(gk, g = { macro: r.macro, key: ek, step, count: 0, profiles: {}, first: r.started, last: 0, example: r.error, exampleRun: `${host}:${r.id}`, shot: !!r.shot });
        g.count++; g.profiles[`${host}:${r.profile}`] = (g.profiles[`${host}:${r.profile}`] || 0) + 1;
        g.first = Math.min(g.first, r.started); if (r.started >= g.last) { g.last = r.started; g.example = r.error; g.exampleRun = `${host}:${r.id}`; g.shot = !!r.shot; }
      }
      a.last = Math.max(a.last, r.started);
      const h = Math.floor(r.started / 3_600_000) * 3_600_000;
      const b = hourly.get(h) || { t: h, ok: 0, failed: 0 }; if (r.ok) b.ok++; else b.failed++; hourly.set(h, b);
    }
    const data = { host, hours, runs: runs.length, pairs: [...pairs.values()], errors: [...errs.values()], hourly: [...hourly.values()] };
    this.logsCache = { key, at: now(), data };
    return data;
  }
  logRunsLocal({ hours = 24, macro, profile, error, limit = 40, play = false }) {
    const since = now() - hours * 3_600_000;
    return this.readRuns(since).filter(r => (play || !r.playId) && (!macro || r.macro === macro) && (!profile || r.profile === profile)
      && (!error || (!r.ok && App.normErr(r.error).key === error))).sort((a, b) => b.started - a.started).slice(0, limit)
      .map(r => ({ ...r, id: this.fleet.on ? `${this.fleet.self}:${r.id}` : r.id, profile: this.fleet.on ? `${this.fleet.self}:${r.profile}` : r.profile, host: this.fleet.self }));
  }
  // ---- editor: one step at a time, live --------------------------------------
  async editStep(name, step) {
    const b = this.busy.get(name);
    if (b && b.kind === 'run') throw new Error(`a macro run (${b.macro}) is using ${name} — wait or stop it`);
    this.busy.set(name, { kind: 'edit', macro: 'editor', since: now() });
    this.editing = { name, at: now() };
    this.lease(name, 'editor (recording)');
    await this.waitHotplayIdle(name);
    const d = this.driver(name);
    d.cancel = false;
    // a button step sent with its "or" buttons (step.alts) tries them the same way a run does
    const c = cleanStep(step);
    if (c.type === 'button' && Array.isArray(step.alts)) c.alts = step.alts.slice(0, 10).map(cleanStep).filter(x => x.type === 'button');
    try { return await withTimeout(d.step(c), 60_000, step.type); }
    finally { this.busy.delete(name); }
  }

  // ▶ Play here: the editor's steps (saved or not) run on one profile exactly like a run — OR groups
  // as one click, the run follows a tab a click opens, the picture shows the run's tab, hover calls
  // stay away — but the tabs stay open and it does not go back to PRIME at the end.
  play(name, body, by) {
    this.profile(name);
    const b = this.busy.get(name);
    if (b && b.kind === 'run') throw new Error(`a macro run (${b.macro}) is using ${name} — wait or stop it`);
    const steps = (body.steps || []).map((s, i) => { try { return cleanStep(s); } catch (e) { throw new Error(`step ${i + 1}: ${e.message}`); } });
    if (!steps.length) throw new Error('no steps');
    const k = steps.findIndex(s => s.type === 'scan');
    const macro = { id: 'play', name: `▶ ${String(body.name || 'unsaved macro').slice(0, 50)}`, steps };
    const id = `play-${now().toString(36)}`;
    // a Scan step only checks once here (it is a test, not a watch): the steps run whatever it says
    this.runOne({ macroId: 'play', profile: name, by, macro }, { since: 0, stay: true, playId: id }).catch(e => log('play crashed', e.stack || e.message));
    return { ok: true, playId: id, scanNote: k >= 0 ? 'the Scan step is only checked once in Play here; Start watching makes it wait for its trigger' : undefined };
  }

  async pick(name, where, x, y, idx) {
    const b = this.busy.get(name);
    if (b && b.kind === 'run') throw new Error(`a macro run (${b.macro}) is using ${name} — wait or stop it`);
    this.lease(name, 'editor (recording)');
    return withTimeout(this.driver(name).pick(where === 'newest' ? 'newest' : 'prime', +x, +y, Number.isInteger(idx) ? idx : undefined), 20_000, 'pick');
  }

  // ---- runs ------------------------------------------------------------------
  enqueue(macroId, profiles, by) {
    const m = this.store.get(macroId);
    if (!m) throw new Error('no such macro');
    if (!m.steps.length) throw new Error('the macro has no steps');
    let n = 0;
    if (m.steps.some(s => s.type === 'scan')) {
      for (const name of profiles) { this.profile(name); if (!this.signedOut(name) && this.watch(macroId, name, by)) n++; }
      return n;
    }
    for (const name of profiles) {
      this.profile(name);
      if (this.signedOut(name)) continue;
      if (this.queue.some(q => q.macroId === macroId && q.profile === name)) continue;
      if ([...this.busy.entries()].some(([p, b]) => p === name && b.kind === 'run' && b.macroId === macroId)) continue;
      this.queue.push({ macroId, profile: name, by }); n++;
    }
    this.pump();
    return n;
  }

  pump() {
    const running = [...this.busy.values()].filter(b => b.kind === 'run').length;
    let free = this.cfg.max_parallel - running;
    for (let i = 0; i < this.queue.length && free > 0;) {
      const q = this.queue[i];
      if (this.busy.has(q.profile)) { i++; continue; }
      this.queue.splice(i, 1); free--;
      this.runOne(q).catch(e => log('run crashed', e.stack || e.message)).finally(() => this.pump());
    }
  }

  // from/to: a range of steps. keepTabs: leave the tabs it opened (a watch's steps before Scan).
  // since: what NEWEST may be (0 = any tab; a watch round starts on the tab its scan saw).
  // macro: run this (unsaved) macro instead of the stored one. stay: leave the tabs and the current
  // tab as they are at the end (the editor's Play here, so recording can go on from there).
  async runOne({ macroId, profile, by, macro }, { from = 0, to, pre = [], watch = null, keepTabs = false, since, stay = false, playId } = {}) {
    const m = macro || this.store.get(macroId);
    if (!m) return false;
    to = to ?? m.steps.length;
    const id = `${now().toString(36)}-${hex(2)}`;
    const run = { id, macro: m.name, macroId, profile, by, started: now(), steps: [...pre], ok: false };
    if (playId) run.playId = playId;
    if (watch) run.watch = true;
    this.busy.set(profile, { kind: 'run', macro: m.name, macroId, run, since: now(), watch: !!watch });
    const d = this.driver(profile);
    d.cancel = false;
    log(`${profile}: ${watch ? 'scan fired, ' : ''}run "${m.name}" (steps ${from + 1}-${to}) by ${by}`);
    if (!playId) act(`Starting macro "${m.name}"${to - from > 1 ? ` (steps ${from + 1}–${to} of ${m.steps.length})` : ''}`, 'start');
    const t0 = now(); // tabs opened from here on are this run's, closed at its end
    try {
      this.lease(profile, m.name);
      const waited = await this.waitHotplayIdle(profile);
      if (waited > 500) log(`${profile}: waited ${(waited / 1000).toFixed(1)}s for hotplay to finish a check before "${m.name}"`);
      await d.ensure();
      // every run starts on PRIME; NEWEST means only tabs this run opens
      d.since = since ?? t0; d.lastClick = null;
      for (let i = from; i < to; i++) {
        if (d.cancel) throw new Error('stopped');
        this.lease(profile, m.name);
        let s = m.steps[i], t0 = now(), skip = 0;
        // a button step takes the "or" button steps right after it as alternatives (one step, one click)
        if (s.type === 'button' && !s.or) {
          const alts = [];
          while (i + 1 + alts.length < to && m.steps[i + 1 + alts.length] && m.steps[i + 1 + alts.length].type === 'button' && m.steps[i + 1 + alts.length].or) alts.push(m.steps[i + 1 + alts.length]);
          if (alts.length) { s = { ...s, alts }; skip = alts.length; }
        }
        try {
          const detail = await withTimeout(d.step(s), Math.max(60_000, ((+s.to || +s.sec || 0) + 30) * 1000), s.type);
          run.steps.push({ i: i + 1, type: s.type, ok: true, ms: now() - t0, detail });
          if (!playId) act(`Step ${i + 1}/${m.steps.length}: ${describeStep(s)} — ✓ ${stepResult(detail)}`, 'ok');
          for (let k = 1; k <= skip; k++) run.steps.push({ i: i + 1 + k, type: 'button', ok: true, ms: 0, detail: 'or-button: handled together with the step above' });
          i += skip;
        } catch (e) {
          run.steps.push({ i: i + 1, type: s.type, ok: false, ms: now() - t0, detail: e.message });
          if (!playId) act(`Step ${i + 1}/${m.steps.length}: ${describeStep(s)} — ✗ ${stepResult(e.message)}`, 'bad');
          throw Object.assign(e, { atStep: i + 1 });
        }
        await sleep(rand(250, 600)); // a person does not act instantly either
      }
      run.ok = true;
    } catch (e) {
      run.error = e.atStep ? `step ${e.atStep}: ${e.message}` : e.message;
      if (e.message !== 'stopped') {
        try {
          const { b64 } = await withTimeout(d.screenshotHere(), 15_000, 'screenshot');
          await this.store.saveShot(id, b64);
          run.shot = true;
        } catch {}
      }
    } finally {
      // close the tabs this run opened, and leave the profile on PRIME (the tab hotplay keeps playing)
      try {
        const left = keepTabs || stay ? [] : await d.openedSince(t0);
        for (const t of left) await d.cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});
        if (left.length) run.closedTabs = left.length;
        if (!stay) { const { id: prime } = await d.resolve('prime'); await d.use(prime); }
      } catch {}
      d.since = 0; d.lastClick = null;
      this.unlease(profile);
      this.busy.delete(profile);
      run.ms = now() - run.started;
      this.store.addRun(run);
      log(`${profile}: run "${m.name}" ${run.ok ? 'ok' : 'FAILED — ' + run.error} in ${fmtAge(run.ms)}`);
      if (!playId) act(run.ok ? `Macro "${m.name}" finished ✓ in ${fmtAge(run.ms)}${run.closedTabs ? ` · closed ${run.closedTabs} tab${run.closedTabs > 1 ? 's' : ''} it opened` : ''}`
        : `Macro "${m.name}" failed${run.error === 'stopped' ? ': stopped' : ` at ${run.error}`}`, run.ok ? 'ok' : 'bad');
    }
    return run.ok;
  }

  // ---- watches: macros with a Scan step --------------------------------------
  // Steps before the Scan step run once. Then the Scan step looks for its button every few seconds;
  // when it is there, the steps after it run (a "round", recorded like a run), then it scans again.
  // While it only scans it holds no hotplay lease (hotplay keeps repairing the profile) and it pauses
  // while the editor or another run uses that profile. Watches survive a restart of this program.
  // A loop (a watch) keeps its memory in watchers.json, so a restart of this program (or of the host)
  // carries on where it was: the last video / ad it saw (the same one is not fired on again), whether
  // its button must first disappear, and its counters.
  saveWatchers() {
    clearTimeout(this.saveTimer); this.saveTimer = null;
    const list = [...this.watchers.values()].map(w => ({ macroId: w.macroId, profile: w.profile, by: w.by, since: w.since,
      mem: { armed: w.armed, lastVid: w.lastVid || null, prevC: w.prevC || null, fired: w.fired, failed: w.failed, lastFired: w.lastFired, restarts: w.restarts || 0, lastAd: w.lastAd || null } }));
    this.store.put('watchers', list);
  }
  saveWatchersSoon() { if (!this.saveTimer) this.saveTimer = setTimeout(() => { try { this.saveWatchers(); } catch (e) { log('save watchers', e.message); } }, 4000); }
  async restoreWatchers() {
    for (const w of await this.store.load('watchers', [])) {
      try { if (this.store.get(w.macroId)) { this.profile(w.profile); this.watch(w.macroId, w.profile, w.by, w.since, w.mem); } } catch (e) { log(`watch ${w.profile}: ${e.message}`); }
    }
    this.saveWatchers();
  }
  watch(macroId, profile, by, since = now(), mem = null) {
    const key = `${macroId}:${profile}`;
    if (this.watchers.has(key)) return false;
    const w = { key, macroId, profile, by, since, state: 'starting', fired: 0, failed: 0, lastFired: 0, lastScan: 0, armed: true };
    if (mem) Object.assign(w, { armed: mem.armed !== false, lastVid: mem.lastVid || undefined, prevC: mem.prevC || undefined,
      fired: +mem.fired || 0, failed: +mem.failed || 0, lastFired: +mem.lastFired || 0, restarts: +mem.restarts || 0, lastAd: mem.lastAd || undefined, resumed: true });
    this.watchers.set(key, w);
    this.saveWatchers();
    log(`${profile}: ${mem ? 'loop resumed' : 'loop started'} for "${(this.store.get(macroId) || {}).name}" by ${by}${mem ? ` (remembers: ${w.lastVid ? 'video ' + w.lastVid : w.prevC && w.prevC.ad ? 'an ad' : w.armed ? 'armed' : 'button still showing'})` : ''}`);
    // 24/7: an unexpected error restarts the loop after 10 s; only Stop (or deleting the macro) ends it
    const go = () => this.watchLoop(w).then(() => true, e => { log(`${profile}: loop error, restarting in 10 s:`, e.stack || e.message); return false; }).then(clean => {
      if (!w.stopped && !clean) { w.restarts = (w.restarts || 0) + 1; w.state = 'restarting after an error'; this.saveWatchersSoon(); setTimeout(go, 10_000); return; }
      if (!w.stopped) { setTimeout(go, 10_000); return; } // the loop returned without a stop: keep it alive
      if (this.watchers.get(key) === w) { this.watchers.delete(key); this.saveWatchers(); }
      if (w.setupAt) this.closeOpened(profile, w.setupAt).catch(() => {});
      log(`${profile}: loop ended (${w.end || 'stopped'}), fired ${w.fired}×`);
    });
    go();
    return true;
  }
  async closeOpened(profile, since) {
    while (this.busy.has(profile)) await sleep(500);
    const d = this.driver(profile); await d.ensure();
    for (const t of await d.openedSince(since)) await d.cdp.send('Target.closeTarget', { targetId: t }).catch(() => {});
  }
  // at most one try every 10 s; says once what happened (not every second)
  async resumeAfterRound(w) {
    if (now() < (w.resumeNext || 0)) return;
    w.resumeNext = now() + 10_000;
    try {
      const r = await this.driver(w.profile).resumePrime();
      if (r.r === 'resumed') { w.resumes = (w.resumes || 0) + 1; w.resumeFails = 0; act(`The video was paused → pressed play ✓ (${r.how})`); }
      else if (r.r === 'still paused') { w.resumeFails = (w.resumeFails || 0) + 1; if (w.resumeFails <= 3) act(`The video is paused and did not start: ${r.why}${w.resumeFails < 3 ? ' — trying again in 10 s' : ' — giving up on this pause'}`, 'bad'); if (w.resumeFails >= 3) w.resumeUntil = 0; }
    } catch (e) { act(`Could not press play: ${e.message}`, 'bad'); }
  }
  unwatch(w, why) { if (!w.stopped) act(`Loop "${(this.store.get(w.macroId) || {}).name || '?'}" ended: ${why}`, why === 'stopped' ? 'info' : 'warn'); w.stopped = true; w.end = why; if (this.watchers.get(w.key) === w) { this.watchers.delete(w.key); this.saveWatchers(); } }

  async watchLoop(w) {
    const d = this.driver(w.profile);
    let setup = false, gone = 0, readyAt = 0;
    while (!w.stopped) {
      const m = this.store.get(w.macroId);
      if (!m) { this.unwatch(w, 'macro deleted'); break; }
      const k = m.steps.findIndex(s => s.type === 'scan');
      if (k < 0) { this.unwatch(w, 'the macro has no Scan step any more'); break; }
      const sc = m.steps[k];
      // give way to the editor and to any other run on this profile
      const ed = this.editing && this.editing.name === w.profile && now() - this.editing.at < 120_000;
      if (this.busy.has(w.profile) || ed) { w.state = ed ? 'paused: the editor is using this profile' : 'paused: another run is using this profile'; await sleep(1000); continue; }
      if (!setup && k > 0) {
        w.state = 'running the steps before Scan (once)';
        setup = true;
        w.setupAt = now();
        await this.runOne({ macroId: w.macroId, profile: w.profile, by: w.by }, { from: 0, to: k, watch: w, keepTabs: true });
        continue;
      }
      setup = true;
      if (sc.kind === 'ad' || sc.kind === 'video') {
        try {
          const c = await this.driver(w.profile).probePlayer(sc), prev = w.prevC;
          w.prevC = { ad: c.ad, badge: c.badge, dur: c.dur, t: c.t, vid: c.vid }; w.lastScan = now(); w.err = null;
          if (w.lastErr) { w.lastErr = null; act('The YouTube tab answers again — scanning'); }
          if (!w.announced) { w.announced = true; act(`Scanning for a new ${sc.kind} on the YouTube tab${c.player ? '' : ` — but this tab (${c.host || '?'}) has no YouTube player: open a YouTube video in the first tab, or pin the YouTube tab`}`, c.player ? 'info' : 'warn'); }
          else if (!c.player && !w.noPlayerSaid) { w.noPlayerSaid = true; act(`The watched tab (${c.host || '?'}) has no YouTube player — nothing to scan`, 'warn'); }
          if (c.player) w.noPlayerSaid = false;
          if (sc.kind === 'ad' && c.ad && !(prev && prev.ad)) act(`Ad on screen: ${c.adKey || c.badge || 'an ad'}${c.dur > 0 ? `, ${fmtClock(c.dur)} long` : ''}${c.paused ? ' (paused)' : ''}`);
          if (sc.kind === 'ad' && !c.ad && prev && prev.ad) act('The ad is over');
          this.saveWatchersSoon();
          // a new ad: an ad is showing and it was not, or its length changed, its time jumped back,
          // or its "Ad 1 of 2" badge changed (the next ad of a break). A new video: another video id.
          let isNew = false;
          if (sc.kind === 'ad') {
            // compared with the last probe that saw an ad (q). "No ad before" needs two probes in a row
            // without one: a single probe that misses the ad (page busy, a reload, a click on the ad) must
            // not make the same ad look new (seen in a 24 h test)
            const q = w.lastAdC, off = w.adOff ?? 2;
            const ca = adCounter(c.badge), pa = q && adCounter(q.badge);
            isNew = c.ad && (!q || off >= 2 || (c.dur > 0 && q.dur > 0 && Math.abs(c.dur - q.dur) > 0.5) || (c.t != null && q.t != null && c.t < q.t - 1) || (ca && pa && ca !== pa));
            w.adOff = c.ad ? 0 : off + 1;
            if (c.ad) w.lastAdC = c;
            // never twice on the same ad: same length (±1.5 s: a fresh page reports the ad's length a bit
            // differently a moment later — one 1:01 ad was clicked twice in a 24 h test), same pod
            // counter, its time did not start again
            // (one probe that misses the ad-showing class, or a label change, must not re-fire it)
            const L = w.lastAd;
            const stillThat = L && c.ad && now() - L.at < 600_000 && q && off === 0 && !(c.t != null && q.t != null && c.t < q.t - 1);
            if (stillThat && !(L.dur > 0) && c.dur > 0) L.dur = c.dur; // still that ad
            if (stillThat && !L.key && c.adKey) L.key = c.adKey;          // its advertiser shows a moment later
            // the same length alone does not make it the same ad (many ads are exactly 15 s or 30 s): who
            // the ad is from decides when both are known; when one is not known yet, it is checked again
            // on the next looks while the ad is still on screen
            if (isNew && L && now() - L.at < ((L.dur || 0) + 120) * 1000 && c.dur > 0 && L.dur > 0 && Math.abs(c.dur - L.dur) <= 1.5 && (!ca || !L.n || ca === L.n) && c.t != null && L.t != null && c.t >= L.t - 1) {
              if (c.adKey && L.key && c.adKey !== L.key) { /* another advertiser: a new ad */ }
              else {
                isNew = false;
                w.recheck = !(c.adKey && L.key);
                act(`Not clicking this ad: it looks like the one already clicked ${fmtAge(now() - L.at)} ago (same length ${fmtClock(c.dur)}${c.adKey && L.key ? `, same advertiser ${c.adKey}` : ''})${w.recheck ? ' — checking again once its advertiser shows' : ''}`, 'warn');
              }
            } else if (w.recheck && c.ad && !isNew) {
              if (c.adKey && L && L.key && c.adKey !== L.key) { isNew = true; w.recheck = false; act(`It is a different ad after all (${c.adKey}, not ${L.key})`); }
              else if (c.adKey && L && L.key) w.recheck = false;
            }
            if (!c.ad) w.recheck = false;
          }
          else { isNew = !c.ad && !!c.vid && c.vid !== w.lastVid; if (!c.ad && c.vid && c.vid !== w.lastVid) { w.lastVid = c.vid; this.saveWatchersSoon(); } }
          if (isNew) { w.pending = descPlayer(c); w.pendingC = c; w.waitSaid = false; }
          if (sc.kind === 'ad' && !c.ad && w.pending) { w.pending = null; act('The ad ended before the macro could start', 'warn'); } // the ad ended before it could fire
          if (w.pending && now() < readyAt && !w.waitSaid) { w.waitSaid = true; act(`New ${sc.kind} found — waiting ${Math.ceil((readyAt - now()) / 1000)} s (the Scan step's cooldown, set to ${sc.cooldown} s) before starting the macro`); }
          if (w.pending && now() >= readyAt) {
            const what = w.pending; w.pending = null;
            // the ad it fires on: its length may only be known a probe later (a fresh page), so take the
            // first known one, and keep filling it in after the round (see below)
            if (sc.kind === 'ad') { const pc = w.pendingC || c; w.lastAd = { at: now(), dur: c.dur > 0 ? c.dur : pc.dur, t: Math.min(c.t ?? Infinity, pc.t ?? Infinity), n: adCounter(c.badge) || adCounter(pc.badge) }; if (!isFinite(w.lastAd.t)) w.lastAd.t = null; }
            w.fired++; w.lastFired = now(); w.state = `fired on ${what}`; this.saveWatchersSoon();
            act(sc.kind === 'ad' ? `New ad found: ${c.adKey || c.badge || 'an ad'}${c.dur > 0 ? `, ${fmtClock(c.dur)} long` : ''}` : `New video started: ${c.title || c.vid}`, 'start');
            const pre = [{ i: k + 1, type: 'scan', ok: true, ms: 0, detail: `new ${sc.kind}: ${what}${sc.kind === 'ad' && w.lastAd ? ` [len ${w.lastAd.dur ?? '?'}s at ${w.lastAd.t ?? '?'}s]` : ''}${w.fired > 1 ? ` (fired ${w.fired}× since ${new Date(w.since).toLocaleString()})` : ''}` }];
            const ok = await this.runOne({ macroId: w.macroId, profile: w.profile, by: w.by }, { from: k + 1, pre, watch: w, since: 0 });
            if (!ok) w.failed++;
            readyAt = now() + (sc.cooldown || 0) * 1000; // only the Scan step's own cooldown, also after a failed round
            w.resumeUntil = now() + 90_000; w.resumeFails = 0; w.resumeNext = 0;
            await this.resumeAfterRound(w);
            act(`Back to scanning for a new ${sc.kind}`);
            continue;
          }
          // a pause that the round left behind (the ad's click, a tab switch) is undone; a pause long after
          // a round is the person's and is left alone
          if (c.paused && !c.ended && now() < (w.resumeUntil || 0)) await this.resumeAfterRound(w);
          w.state = `waiting for a new ${sc.kind} · now: ${descPlayer(c)}${w.pending ? ` · fires in ${Math.ceil((readyAt - now()) / 1000)}s` : ''}`;
        } catch (e) {
          w.state = `scan error (retrying): ${e.message}`; w.err = e.message;
          if (w.lastErr !== e.message) { w.lastErr = e.message; act(`Can't read the YouTube tab: ${e.message} — retrying`, 'bad'); }
          await sleep(3000);
        }
        await sleep(sc.every * 1000);
        continue;
      }
      try {
        if (!w.announced) { w.announced = true; act(`Scanning for ${describeStep(sc).replace(/^scan for /, '')}`); }
        const f = await this.driver(w.profile).probe(sc);
        w.lastScan = now(); w.err = null;
        if (f && f.box) {
          gone = 0;
          if (w.armed && now() >= readyAt) {
            w.armed = false; w.fired++; w.lastFired = now(); w.state = 'fired: running the steps after Scan'; this.saveWatchersSoon();
            act(`Button found: ${f.desc}`, 'start');
            const pre = [{ i: k + 1, type: 'scan', ok: true, ms: 0, detail: `found ${f.desc}${w.fired > 1 ? ` (fired ${w.fired}× since ${new Date(w.since).toLocaleString()})` : ''}` }];
            const ok = await this.runOne({ macroId: w.macroId, profile: w.profile, by: w.by }, { from: k + 1, pre, watch: w, since: 0 });
            if (!ok) w.failed++;
            readyAt = now() + (sc.cooldown || 0) * 1000; // only the Scan step's own cooldown, also after a failed round
            if (sc.rearm === 'cooldown') w.armed = true;
            continue;
          }
          w.state = !w.armed ? 'waiting for the button to go away before it can fire again' : `cooling down ${Math.ceil((readyAt - now()) / 1000)}s`;
        } else {
          if (!w.armed && ++gone >= 2) { w.armed = true; this.saveWatchersSoon(); act('The button is gone — scanning for it again'); }
          w.state = w.armed ? 'scanning' : 'waiting for the button to go away before it can fire again';
          w.why = f && f.why;
        }
      } catch (e) {
        w.state = `scan error (retrying): ${e.message}`; w.err = e.message;
        await sleep(3000);
      }
      await sleep(sc.every * 1000);
    }
  }


  stop(profile) {
    let n = 0;
    const before = this.queue.length;
    this.queue = this.queue.filter(q => profile && q.profile !== profile);
    n += before - this.queue.length;
    for (const [name, b] of this.busy) if (!profile || name === profile) { this.driver(name).cancel = true; if (!b.watch) n++; }
    for (const w of [...this.watchers.values()]) if (!profile || w.profile === profile) { this.unwatch(w, 'stopped'); n++; }
    return n;
  }
  // ---- schedules ---------------------------------------------------------------
  // macro.schedule = { enabled, every_min, profiles: [...] } — every profile runs the macro
  // every N minutes, the start of each profile spread out so they do not all act at once
  schedTick() {
    for (const m of this.store.macros) {
      const s = m.schedule;
      if (!s || !s.enabled || !m.steps.length) continue;
      const every = s.every_min * 60_000;
      (s.profiles || []).forEach((name, i) => {
        const k = `${m.id}:${name}`;
        if (!this.nextAt.has(k)) { this.nextAt.set(k, now() + Math.round(i * Math.min(every / Math.max(1, s.profiles.length), 20_000))); this.saveNextAt(); }
        if (now() >= this.nextAt.get(k)) {
          this.nextAt.set(k, now() + every * rand(0.9, 1.1)); this.saveNextAt();
          if (this.signedOut(name)) return;
          try { this.enqueue(m.id, [name], 'schedule'); } catch (e) { log(`schedule ${m.name}/${name}: ${e.message}`); }
        }
      });
    }
  }

  // drop editor connections nobody used for 2 min, and the editor's lease with them
  idleTick() {
    for (const [name, d] of this.drivers) {
      if (this.busy.has(name) || [...this.watchers.values()].some(w => w.profile === name)) continue;
      if (d.cdp && now() - d.used > 120_000) { d.close(); }
    }
    if (this.editing && now() - this.editing.at > 120_000 && !this.busy.has(this.editing.name)) {
      this.unlease(this.editing.name); this.editing = null;
    }
  }
  async localState() {
    const all = await this.overview();
    return {
      self: this.fleet.self,
      profiles: all.filter(p => !p.signedOut),
      signedOut: all.filter(p => p.signedOut).map(p => p.name),
      macros: this.store.macros,
      busy: Object.fromEntries([...this.busy].map(([k, b]) => [k, { kind: b.kind, macro: b.macro, since: b.since, step: b.run ? b.run.steps.length : null, tab: (this.drivers.get(k) || {}).cur || null }])),
      queue: this.queue.map(q => ({ profile: q.profile, macro: (this.store.get(q.macroId) || {}).name })),
      runs: this.store.runs.slice(-80).reverse(),
      max_parallel: this.cfg.max_parallel,
      watchers: [...this.watchers.values()].map(w => ({ macro: (this.store.get(w.macroId) || {}).name, macroId: w.macroId, profile: w.profile, since: w.since, state: w.state, why: w.why || null, fired: w.fired, failed: w.failed, lastFired: w.lastFired, lastScan: w.lastScan, restarts: w.restarts || 0, resumed: !!w.resumed })),
    };
  }
  startRun(macroId, names, by) {
    const m = this.store.get(macroId);
    const watching = !!m && m.steps.some(s => s.type === 'scan');
    const already = names.filter(p => this.watchers.has(`${macroId}:${p}`));
    const n = this.enqueue(macroId, names, by);
    if (!watching) return `${n} run(s) queued`;
    return [n ? `loop started on ${n} profile(s)` : '', already.length ? `already looping on ${already.join(', ')} (it keeps going; see Looping)` : ''].filter(Boolean).join(' · ') || 'nothing started (signed-out profiles are skipped)';
  }

  setMacro(body) {
    const name = String(body.name || '').trim().slice(0, 60);
    if (!name) throw new Error('give the macro a name');
    const steps = (body.steps || []).map((s, i) => { try { return cleanStep(s); } catch (e) { throw new Error(`step ${i + 1}: ${e.message}`); } });
    if (steps.length > 200) throw new Error('at most 200 steps');
    if (steps.filter(s => s.type === 'scan').length > 1) throw new Error('only one Scan step per macro (it starts the steps below it)');
    let m = body.id && this.store.get(body.id);
    if (!m) { m = { id: hex(4), created: now() }; this.store.macros.push(m); }
    Object.assign(m, { name, steps, viewport: body.viewport || m.viewport || null, updated: now() });
    this.store.save();
    return m;
  }

  setSchedule(id, body) {
    const m = this.store.get(id);
    if (!m) throw new Error('no such macro');
    const every = +body.every_min;
    if (!(every >= 1 && every <= 1440)) throw new Error('repeat every 1–1440 minutes');
    const profiles = (body.profiles || []).filter(n => this.profiles.some(p => p.name === n));
    if (body.enabled && !profiles.length) throw new Error('pick at least one profile');
    m.schedule = { enabled: !!body.enabled, every_min: every, profiles };
    for (const k of [...this.nextAt.keys()]) if (k.startsWith(id + ':')) this.nextAt.delete(k);
    this.store.save();
    return m;
  }
}

// ---------------------------------------------------------------------------
// the editor's API: the same calls hotplay-macro's web server answers, as messages
// { api: { method, path, search, body } } → { status, json } | { status, b64, headers }
// ---------------------------------------------------------------------------
const app = new App();
const ready = app.init().catch(e => log('init failed', e.stack || e.message));

const ok = json => ({ status: 200, json });
async function route({ method = 'GET', path = '', search = '', body = {} }) {
  await ready;
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  const q = new URLSearchParams(search || '');
  const by = 'editor';
  const P = parts[0], M = method;
  if (P === 'login' || P === 'logout') return ok({ ok: true });   // the browser is the login
  if (P === 'state' && M === 'GET') return ok(await app.localState());
  if (P === 'settings') return ok(M === 'POST' ? await app.setSettings(body) : app.cfg);
  if (P === 'log' && M === 'GET') return ok({ log: LOG.slice(-200) });
  if (P === 'activity' && M === 'GET') return ok({ activity: ACT.slice(-200) });
  if (P === 'export' && M === 'GET') return ok({ macros: app.store.macros });
  if (P === 'import' && M === 'POST') {
    // macros.json from hotplay-macro (CDP) or from another copy of this extension; same ids replace
    const list = Array.isArray(body.macros) ? body.macros : [];
    let n = 0; const bad = [];
    for (const m of list) {
      try {
        const steps = (migrateSteps(m.steps || []) || m.steps || []).map(cleanStep);
        let cur = m.id && app.store.get(String(m.id));
        if (!cur) { cur = { id: String(m.id || hex(4)).replace(/[^a-z0-9]/g, '').slice(0, 16) || hex(4), created: m.created || now() }; app.store.macros.push(cur); }
        Object.assign(cur, { name: String(m.name || 'imported').slice(0, 60), steps, viewport: m.viewport || null, updated: now() });
        n++;
      } catch (e) { bad.push(`${m && m.name}: ${e.message}`); }
    }
    app.store.save();
    return ok({ ok: true, msg: `${n} macro(s) imported${bad.length ? ` · skipped ${bad.join('; ')}` : ''}` });
  }
  if (P === 'shot' && M === 'GET') {
    const d = app.driver(parts[1]);
    const where = q.get('where') === 'newest' ? 'newest' : 'prime';
    const running = (app.busy.get(parts[1]) || {}).kind === 'run';
    const { b64, viewport } = await withTimeout(running ? d.screenshotHere() : d.screenshot(where), 20_000, 'screenshot');
    return { status: 200, b64, headers: { 'content-type': 'image/jpeg', 'x-viewport': `${viewport.w}x${viewport.h}` } };
  }
  if (P === 'tabs' && M === 'GET') return ok({ tabs: await app.driver(parts[1]).tabs() });
  if (P === 'play' && M === 'POST') return ok(app.play(parts[1], body, by));
  if (P === 'step' && M === 'POST') return ok({ ok: true, detail: await app.editStep(parts[1], body.step) });
  if (P === 'inspect' && M === 'POST') {
    if ((app.busy.get(parts[1]) || {}).kind === 'run') return ok({ el: null, busy: true });
    return ok({ el: await withTimeout(app.driver(parts[1]).inspect(body.where === 'newest' ? 'newest' : 'prime', +body.x, +body.y), 8_000, 'inspect') });
  }
  if (P === 'selcount' && M === 'POST') {
    if ((app.busy.get(parts[1]) || {}).kind === 'run') return ok({ error: 'a run is using this profile — the count is shown when it ends' });
    return ok(await withTimeout(app.driver(parts[1]).selCount(String(body.sel || '').slice(0, 400), body.where), 15_000, 'selcount'));
  }
  if (P === 'pick' && M === 'POST') return ok({ ok: true, ...(await app.pick(parts[1], body.where, body.x, body.y, body.idx)) });
  if (P === 'release' && M === 'POST') { app.unlease(parts[1]); app.editing = null; return ok({ ok: true }); }
  if (P === 'macros' && M === 'POST' && !parts[1]) return ok({ ok: true, macro: app.setMacro(body) });
  if (P === 'macros' && parts[2] === 'delete' && M === 'POST') {
    app.store.macros = app.store.macros.filter(m => m.id !== parts[1]); app.store.save();
    for (const w of [...app.watchers.values()]) if (w.macroId === parts[1]) app.unwatch(w, 'macro deleted');
    return ok({ ok: true });
  }
  if (P === 'macros' && parts[2] === 'run' && M === 'POST') return ok({ ok: true, msg: app.startRun(parts[1], body.profiles || [], by) });
  if (P === 'macros' && parts[2] === 'schedule' && M === 'POST') return ok({ ok: true, macro: app.setSchedule(parts[1], body) });
  if (P === 'stop' && M === 'POST') return ok({ ok: true, msg: `${app.stop(body.profile)} stopped` });
  if (P === 'runshot' && M === 'GET') {
    const b64 = await app.store.shot(String(parts[1]).replace(/[^a-z0-9-]/g, ''));
    return b64 ? { status: 200, b64, headers: { 'content-type': 'image/jpeg' } } : { status: 404, json: { error: 'no screenshot' } };
  }
  const hours = Math.max(1, Math.min(24 * 30, +q.get('hours') || 24)), play = q.get('play') === '1';
  if (P === 'logs' && M === 'GET') return ok(await app.logsAll({ hours, play }));
  if (P === 'logs-local' && M === 'GET') return ok(app.logsLocal({ hours, play }));
  if (P === 'logs-runs' && M === 'GET') {
    return ok({ runs: app.logRunsLocal({ hours, play, macro: q.get('macro') || '', error: q.get('error') || '', profile: q.get('profile') || '', limit: Math.min(100, +q.get('limit') || 40) }) });
  }
  if (['hpctl', 'hpctl-all', 'hpx', 'fleet'].includes(P)) return { status: 404, json: { error: 'not in the extension (that is hotplay / fleet, on the hosts)' } };
  return { status: 404, json: { error: 'unknown call' } };
}

chrome.runtime.onMessage.addListener((msg, sender, send) => {
  if (!msg || !msg.api) return false;
  if (sender.id !== chrome.runtime.id || !String(sender.url || '').startsWith(chrome.runtime.getURL(''))) { send({ status: 403, json: { error: 'not from this extension' } }); return false; }
  route(msg.api).then(send, e => send({ status: 400, json: { error: e.message } }));
  return true;
});

// the program's 2 s tick (schedules, idle connections, the run queue)
setInterval(() => { ready.then(() => { try { app.schedTick(); app.idleTick(); app.pump(); } catch (e) { log('tick', e.message); } }); }, 2000);
// A service worker sleeps after ~30 s without events. While anything runs, an extension call every
// 20 s keeps it awake (each call resets the idle timer). If it was stopped anyway, the alarm wakes it
// within 30 s and init() resumes the loops from storage (as hotplay-macro does after a restart).
setInterval(() => { if (app.active()) chrome.runtime.getPlatformInfo(() => {}); }, 20_000);
// Chrome starts an extension's worker only for an event it listens to: these two make it start when
// the browser starts and when the extension is installed / reloaded / updated, so loops resume at once
// (init() above restores them) instead of waiting for someone to open the editor.
chrome.runtime.onStartup.addListener(() => { ready.then(() => log('browser started: loops resumed')); });
chrome.runtime.onInstalled.addListener(d => { ready.then(() => log(`extension ${d.reason}: loops resumed`)); });
chrome.alarms.create('tick', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => { ready.then(() => { try { app.schedTick(); app.pump(); } catch {} }); });

// the toolbar button shows popup.html (activity: loops, runs, log); it opens the editor from there
