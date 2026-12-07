# hotplay-macro-ext

**hotplay-macro as a Chrome extension**, built to compare two ways of driving a browser with the
same macro engine:

| | hotplay-macro (CDP) | hotplay-macro-ext (this repo) |
|---|---|---|
| runs as | a Node program next to the browsers | an extension inside each browser |
| talks to Chrome over | the browser's `--remote-debugging-port` (WebSocket) | `chrome.debugger` (the same DevTools protocol, from inside) |
| mouse / keys | `Input.dispatchMouseEvent` → `isTrusted: true` | the same command → `isTrusted: true` (tested) |
| page code (find a button, read the player) | `Runtime.evaluate` | the same command, the same code |
| tabs (PRIME / NEWEST) | `Target.*` | `chrome.tabs` |
| storage | `macros.json`, `runs.jsonl`, `shots/`, `watchers.json` | `chrome.storage.local` (same shapes) |
| editor | web page on port 8791 with a PIN | extension page (toolbar button), no PIN |
| profiles | every profile on the host (and other hosts) | the browser it is installed in |

The macro engine is hotplay-macro's own code, ported rather than rewritten. That covers the page code
(element fingerprint, selector builder, element stack, `pageFindButton`, the YouTube player probe), the
`Driver`, the step rules, the run queue, 24/7 loops with memory, ad/video scans and the Logs aggregation.
Only the transport changed (`ExtCDP` in `background.js` answers the Driver's DevTools calls with
extension APIs), plus storage. The editor and Logs pages are hotplay-macro's own pages; `shim.js`
routes their `/api/…` calls to the service worker instead of an HTTP server. That way any difference
you measure comes from *extension vs CDP*, not from different macro logic.

## Install (any machine, any Chromium ≥ 118)

1. `git clone https://github.com/aldenwrites/hotplay-macro-ext`
2. `chrome://extensions` → switch on **Developer mode** → **Load unpacked** → pick the folder.
3. Click the extension's toolbar button: a popup shows what it is doing (loops with their state, recent
   runs, and the **Activity** timeline in plain sentences: *Scanning for a new ad* → *Ad on screen:
   brand.com, 0:15 long* → *Starting macro "x"* → *Step 2/9: click the "Shop now" button — ✓ opened a
   new tab* → *Macro finished ✓*, and why an ad was **not** clicked when it was not). **Open editor**, or a click on a macro there, opens the editor (on that macro).

Keep Developer mode **on**. Chrome 157 disables an unpacked extension that reloads itself
(`unsupportedDeveloperExtension`) when Developer mode is off.

While it is attached to a tab, Chrome shows the bar *"hotplay-macro (extension)" started debugging this
browser*. That is how `chrome.debugger` works and cannot be switched off from the extension. Start Chrome
with `--silent-debugger-extension-api` to hide it. Remember this when comparing: it is visible to the
person at the screen, not to the page.

## Use

The editor behaves like hotplay-macro's (see its README for every detail):

- **Live view**: pick **PRIME** or **NEWEST**, then click the picture to record **Click / Double-click /
  Hover / Scroll**, **Button** (a component found by its words, id, link, *any words · same place*, or a
  CSS/XPath selector, with OR fallbacks) or **Scan**. The box follows the element under the mouse, and
  the mouse wheel steps through nested elements.
- **Steps**: wait (random range, on a tab), open link, new tab, close tab, browser back, key, ▶ per step,
  **▶ Play here** (a real run that keeps its tabs).
- **Run once now**, or repeat every N minutes. A macro with a Scan step becomes **⟳ Start loop**: 24/7,
  fires on a button appearing, a **new ad** or a **new video**, remembers what it fired on, and
  restarts itself after an error.
- **Runs**: each step's result with what was under the mouse, plus a picture of the page when a run
  failed. **Logs**: success rates, grouped errors, per macro × profile.
- **Export / Import** (next to the macro picker):
  - **Export**: the open macro as `<name>.json`, unsaved changes included
  - **Export all**: every saved macro as `macros.json`
  - **Import…**: a single macro, a `macros.json`, or a plain list of macros. A macro with the same id
    replaces the existing one; the first new macro opens in the editor.
  The file format is hotplay-macro's, so a file exported here runs in the CDP version and the other way round.
- **Settings**: the profile name used in runs and logs (name it after the slot you compare with, e.g.
  `gc-03`). Export / Import all is also here.

**PRIME** is the pinned YouTube watch tab (hotplay pins the tab it keeps playing), else the first YouTube
watch tab, else the first tab. **NEWEST** is the most recently opened tab; during a run, only tabs
that run opened.

## What is different (and why)

- **One browser = one profile.** An extension lives in one browser profile, so there is no fleet mode
  (one page for every host) and no list of other profiles. To compare, install it in each profile you
  test.
- **No hotplay dashboard, no Start/Stop hotplay, no PIN.** Those belong to the host program.
- **Living with hotplay.** The CDP version writes `busy/<profile>` (its lease) and waits for hotplay's
  `acting/<profile>`. An extension cannot touch files, so the same handshake lives in the service worker:
  - `globalThis.hotplayMacroLease[<profile>] = { until, macro }` while a run or the editor drives the browser
  - a keeper can set `globalThis.hotplayActing[<profile>] = { until }` before it acts; runs wait for it
    (≤ 46 s), as with the file

  hotplay would read and write these over the browser's DevTools port (the extension's
  `service_worker` target). That adapter is **not** written: nothing here changes hotplay.
- **Two ads of the same length are two ads.** The "never click the same ad twice" check compared only
  the ad's length, so a second 15 s ad within ~2 min was skipped without a word (many ads are exactly
  15 s or 30 s). It now also compares who the ad is from (the advertiser link / button text); same
  length and same advertiser is still skipped, and the Activity log says so.
- **The video is resumed after each ad/video round.** Clicking an ad's button pauses YouTube. On the
  fleet, hotplay presses play again; an extension runs without hotplay, so it does this itself: right
  after the round, and for 90 s after it (a pause the round left behind). A pause long after a round is
  yours and is left alone. Without this the video stayed paused after the first ad, no second ad came,
  and the loop never fired again.
- **Signed-out profiles** are not detected (hotplay's `status.json` is not readable here).
- **Service worker lifetime.** Chrome stops an idle extension worker after ~30 s. While a run, loop,
  queue or schedule exists, the worker keeps itself awake. If it is stopped anyway (or the browser
  restarts), it starts again on browser start / extension reload / a 30 s alarm and **resumes every
  loop from storage**, like hotplay-macro after a restart. As in hotplay-macro, a run that was in the
  middle of its steps at that moment is lost, and a loop's steps before Scan run again.
- Same as the CDP version: only the top document, not iframes (an ad served in an iframe is not
  reachable); points are page pixels.

## Test page

https://aldenwrites.github.io/hotplay-macro-ext/testpage.html?n=1 (GitHub Pages, from `docs/`).
It is the same page hotplay-macro serves at `/testpage`:

- `?n=1`: "open a new tab" at (140,50) and "count" at (140,130)
- `&move=1&late=2`: buttons at random spots, shown 2 s late
- `&cta=1`: an ad-like box with a CTA whose words change on every load, plus decoys
- `&blink=4,4`: the CTA shows for 4 s and hides for 4 s, over and over

## Tested (Chrome for Testing 157, headless, against the test page)

- screenshot, element stack under the mouse, pick
- **tab following**: PRIME → page 2 → page 3, counted and closed back, every step on the expected page,
  no tab left
- **button steps**: moved + 2 s late buttons found by words; an OR group fell back to its alternative and
  followed the new tab; scroll and key on NEWEST
- the page receives the clicks as **trusted** events (`isTrusted: true`)
- **24/7 loop** (Scan, *any words · same place*, blinking CTA with changing words, decoys present):
  7 rounds, each clicked the real CTA and closed its tab, 0 decoys. **The extension was restarted
  mid-test and the loop resumed by itself**
- **export / import**: a single-macro file and a two-macro `macros.json` imported through the button;
  Export and Export all downloaded the right macros; an exported file re-imported (same id replaced, no
  duplicate); a file with no macros is refused with a message
- editor and Logs pages load inside the extension and show the live picture, macros, runs and logs,
  with no page errors

- **ad loop on a fake player** (ads only while playing, the ad's button pauses the video, like YouTube):
  75 s → before the fix 1 round, then paused on the first ad; after it 4 rounds, 4 ok, still playing

- **two different 15 s ads in a row** (fake player, advertisers take turns), 75 s: before the fix 5 ads
  shown, 1 clicked; after it 4 shown, 4 clicked

**Not tested yet**: the ad and video scans against real YouTube (this needs a signed-in profile with
ads). The code is the same as the CDP version's.

## Files

- `manifest.json`: MV3, permissions `debugger`, `tabs`, `storage`, `unlimitedStorage`, `alarms`
- `background.js`: the engine (ExtCDP transport + hotplay-macro's Driver/App + the API the pages call)
- `popup.html` / `popup.js`: the toolbar popup (activity; opens the editor)
- `app.html` / `app.js`: the shell (Macros · Logs · Settings)
- `ui.html` / `ui.js`, `logs.html` / `logs.js`: hotplay-macro's editor and Logs pages
- `shim.js`: `fetch('/api/…')` → message to the service worker
- `docs/testpage.html`: the test page (GitHub Pages)
