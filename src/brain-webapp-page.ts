/**
 * The static parts of the brain map Mini App (docs/BRAIN_VIEW.md, stage B): the HTML shell, the stylesheet and the
 * Content-Security-Policy they are served with. The script is src/brain-webapp/client.ts, compiled by tsc into
 * dist/src/brain-webapp/client.js, so the Docker image ships all three with dist/src.
 *
 * The page has no inline script and no inline style: the CSP below would block them. Every piece of note text is added by the
 * script with textContent (or drawn on the canvas), never as HTML.
 */

/** The policy of the HTML page. Only this origin's script and stylesheet, plus Telegram's own Mini App script. */
export const brainWebAppPageCsp = [
  "default-src 'none'",
  "script-src 'self' https://telegram.org",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  'frame-ancestors https://web.telegram.org',
].join('; ');

/** The policy of every other response (API answers, script, stylesheet): nothing may be loaded or framed. */
export const brainWebAppApiCsp = "default-src 'none'; frame-ancestors 'none'";

export const brainWebAppHtml = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="dark light">
<title>brAIn</title>
<link rel="stylesheet" href="/app/brain/app.css">
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<script type="module" src="/app/brain/app.js"></script>
</head>
<body>
<div class="app" id="app">
  <header class="top">
    <div class="row">
      <div class="tabs" role="tablist">
        <button class="tab is-active" id="tab-graph" type="button" role="tab" aria-selected="true">Граф</button>
        <button class="tab" id="tab-list" type="button" role="tab" aria-selected="false">Список</button>
      </div>
      <input class="search" id="search" type="search" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" maxlength="80">
    </div>
    <div class="chips" id="folder-chips"></div>
    <div class="chips" id="tag-chips"></div>
  </header>
  <main class="stage" id="stage">
    <canvas class="graph" id="graph"></canvas>
    <div class="list" id="list" hidden></div>
    <p class="notice" id="notice" hidden></p>
    <div class="overlay" id="overlay">
      <div class="legend" id="legend"></div>
      <label class="toggle"><input id="toggle-shared" type="checkbox" checked><span id="toggle-shared-label">Общие теги</span></label>
    </div>
    <div class="state" id="state">
      <div class="spinner" id="spinner"></div>
      <p class="state-text" id="state-text">Загружаю карту…</p>
      <button class="button" id="retry" type="button" hidden>Повторить</button>
    </div>
    <section class="sheet" id="sheet" role="dialog" aria-labelledby="sheet-title" hidden>
      <div class="sheet-grip"></div>
      <div class="sheet-head">
        <h2 class="sheet-title" id="sheet-title"></h2>
        <button class="close" id="sheet-close" type="button" aria-label="Закрыть">×</button>
      </div>
      <p class="sheet-meta" id="sheet-meta"></p>
      <div class="sheet-tags" id="sheet-tags"></div>
      <div class="sheet-body" id="sheet-body"></div>
      <p class="sheet-status" id="sheet-status"></p>
      <h3 class="sheet-subtitle" id="sheet-links-title"></h3>
      <div class="sheet-links" id="sheet-links"></div>
    </section>
  </main>
</div>
</body>
</html>
`;

export const brainWebAppCss = `:root {
  --bg: #140C12;
  --surface: #21161E;
  --surface-2: #2D2029;
  --line: #34262F;
  --overlay: rgba(20, 12, 18, 0.78);
  --text: #F6EEF3;
  --hint: #A8949F;
  --accent: #FF7AB6;
  --button: #FF7AB6;
  --button-text: #140C12;
  --safe-top: max(env(safe-area-inset-top, 0px), calc(var(--tg-safe-area-inset-top, 0px) + var(--tg-content-safe-area-inset-top, 0px)));
  --safe-bottom: max(env(safe-area-inset-bottom, 0px), calc(var(--tg-safe-area-inset-bottom, 0px) + var(--tg-content-safe-area-inset-bottom, 0px)));
  --safe-left: max(env(safe-area-inset-left, 0px), var(--tg-safe-area-inset-left, 0px));
  --safe-right: max(env(safe-area-inset-right, 0px), var(--tg-safe-area-inset-right, 0px));
  color-scheme: dark;
}
:root.is-light { color-scheme: light; }
* { box-sizing: border-box; }
html, body {
  margin: 0;
  height: 100%;
  background: var(--bg);
  color: var(--text);
  font: 15px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  -webkit-text-size-adjust: 100%;
  overscroll-behavior: none;
}
body { overflow: hidden; -webkit-tap-highlight-color: transparent; }
[hidden] { display: none !important; }
button { font: inherit; cursor: pointer; }
.app {
  position: fixed;
  inset: 0;
  display: flex;
  flex-direction: column;
  padding: var(--safe-top) var(--safe-right) 0 var(--safe-left);
}
.top {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px 8px;
  border-bottom: 1px solid var(--line);
  background: var(--bg);
}
.row { display: flex; align-items: center; gap: 8px; }
.tabs { flex: none; display: flex; padding: 2px; border-radius: 10px; background: var(--surface); }
.tab { border: 0; border-radius: 8px; padding: 6px 12px; background: transparent; color: var(--hint); font-size: 14px; }
.tab.is-active { background: var(--surface-2); color: var(--text); }
.search {
  flex: 1;
  min-width: 0;
  height: 34px;
  padding: 0 12px;
  border: 1px solid transparent;
  border-radius: 10px;
  outline: none;
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 16px;
}
.search::placeholder { color: var(--hint); }
.search:focus { border-color: var(--accent); }
.chips { display: flex; gap: 6px; overflow-x: auto; scrollbar-width: none; -webkit-overflow-scrolling: touch; }
.chips::-webkit-scrollbar { display: none; }
.chips:empty { display: none; }
.chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 220px;
  padding: 4px 10px;
  border: 1px solid var(--line);
  border-radius: 999px;
  background: var(--surface);
  color: var(--text);
  font-size: 13px;
  white-space: nowrap;
}
.chip.is-active { border-color: var(--accent); background: var(--surface-2); }
.chip-name { overflow: hidden; text-overflow: ellipsis; }
.chip-count { color: var(--hint); }
.dot { flex: none; width: 8px; height: 8px; border-radius: 50%; background: var(--hint); }
.stage { position: relative; flex: 1; min-height: 0; overflow: hidden; }
.graph { position: absolute; inset: 0; display: block; width: 100%; height: 100%; touch-action: none; cursor: grab; }
.list { position: absolute; inset: 0; overflow-y: auto; padding: 4px 12px calc(24px + var(--safe-bottom)); overscroll-behavior: contain; }
.notice { position: absolute; top: 8px; left: 12px; right: 12px; margin: 0; color: var(--hint); font-size: 12px; text-align: center; pointer-events: none; }
.overlay {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px calc(8px + var(--safe-bottom));
  pointer-events: none;
}
.legend {
  display: flex;
  flex-wrap: wrap;
  gap: 3px 10px;
  max-width: 68%;
  padding: 6px 10px;
  border-radius: 12px;
  background: var(--overlay);
  color: var(--hint);
  font-size: 12px;
}
.legend:empty { display: none; }
.legend-item { display: inline-flex; align-items: center; gap: 5px; max-width: 150px; }
.legend-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-radius: 999px;
  background: var(--overlay);
  color: var(--hint);
  font-size: 12px;
  pointer-events: auto;
}
.toggle input { margin: 0; accent-color: var(--accent); }
.state {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding: 24px;
  background: var(--bg);
  text-align: center;
}
.state-text { max-width: 300px; margin: 0; font-size: 16px; }
.spinner { width: 34px; height: 34px; border: 3px solid var(--surface-2); border-top-color: var(--accent); border-radius: 50%; animation: spin 0.9s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.button { padding: 10px 18px; border: 0; border-radius: 10px; background: var(--button); color: var(--button-text); font-weight: 600; }
.sheet {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 4;
  max-height: 64%;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 6px 16px calc(18px + var(--safe-bottom));
  border-radius: 16px 16px 0 0;
  background: var(--surface);
  box-shadow: 0 -8px 30px rgba(0, 0, 0, 0.35);
  animation: rise 0.18s ease-out;
}
@keyframes rise { from { transform: translateY(24px); opacity: 0; } to { transform: none; opacity: 1; } }
.sheet-grip { width: 36px; height: 4px; margin: 4px auto 10px; border-radius: 2px; background: var(--line); }
.sheet-head { display: flex; align-items: flex-start; gap: 10px; }
.sheet-title { flex: 1; margin: 0; font-size: 18px; line-height: 1.3; overflow-wrap: anywhere; }
.close { flex: none; width: 30px; height: 30px; border: 0; border-radius: 50%; background: var(--surface-2); color: var(--hint); font-size: 20px; line-height: 1; }
.sheet-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 6px 0 10px; color: var(--hint); font-size: 13px; }
.sheet-tags { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.sheet-tags:empty { display: none; }
.sheet-body { white-space: pre-wrap; overflow-wrap: anywhere; font-size: 15px; line-height: 1.5; }
.sheet-status { margin: 8px 0 0; color: var(--hint); font-size: 13px; }
.sheet-status:empty { display: none; }
.sheet-subtitle { margin: 18px 0 6px; color: var(--hint); font-size: 12px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; }
.sheet-subtitle:empty { display: none; }
.sheet-links { display: flex; flex-direction: column; gap: 4px; }
.link-row {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px 12px;
  border: 0;
  border-radius: 10px;
  background: var(--surface-2);
  color: var(--text);
  text-align: left;
}
.link-kind { flex: none; width: 1.2em; color: var(--accent); text-align: center; }
.link-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.folder { border-bottom: 1px solid var(--line); }
.folder > summary { display: flex; align-items: center; gap: 8px; padding: 12px 2px; font-weight: 600; list-style: none; cursor: pointer; }
.folder > summary::-webkit-details-marker { display: none; }
.folder > summary::after { content: "\\203A"; color: var(--hint); transition: transform 0.15s; }
.folder[open] > summary::after { transform: rotate(90deg); }
.folder-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.folder-count { color: var(--hint); font-weight: 400; }
.note-row { display: block; width: 100%; padding: 8px 4px 8px 18px; border: 0; border-radius: 8px; background: transparent; color: var(--text); text-align: left; }
.note-row:active { background: var(--surface); }
.note-title { display: block; overflow-wrap: anywhere; }
.note-date { display: block; color: var(--hint); font-size: 12px; }
.list-empty { margin-top: 32px; color: var(--hint); text-align: center; }
@media (prefers-reduced-motion: reduce) {
  .spinner { animation-duration: 2.4s; }
  .sheet { animation: none; }
}
`;
