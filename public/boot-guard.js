// Reloads the page ONCE when one of its own build files fails to load.
//
// WHY: for a minute or two after a deploy, Cloudflare Pages can serve the
// page from one build and its files from another. An old page then asks for
// an assets/index-<hash>.js the new build doesn't have; Cloudflare answers
// with the home page's HTML (200, text/html), the browser refuses it as a
// script, React never mounts and the page stays blank until a manual reload.
// Seen 2026-12-23 on the 0af7668 rollout. A reload a moment later gets a
// matching page and files.
//
// This file has a FIXED name (never hashed) so it exists in every build, and
// it loads first, outside the helpers markers in index.html (inside them it
// would be joined into the hashed helpers file and could go missing too).
// sw.js serves it network-first (APP_SCRIPT_PATH).
//
// Only same-origin /assets/ scripts and stylesheets count; fonts, CDNs,
// Firebase and the Workers are ignored. At most one reload per 60 seconds,
// tracked in sessionStorage; with no sessionStorage it never reloads, so it
// can never loop. It logs nothing.
// Tested by test/boot-guard.test.mjs (npm run test:boot-guard).
(function () {
  'use strict';
  var KEY = 'cp-boot-guard-reload';
  var WINDOW_MS = 60000;
  var DELAY_MS = 2000;
  var pending = false;

  function isOwnAsset(url) {
    try {
      var u = new URL(url, location.href);
      return u.origin === location.origin && u.pathname.indexOf('/assets/') === 0;
    } catch (e) {
      return false;
    }
  }

  function reloadOnce() {
    if (pending) return;
    var now = Date.now();
    try {
      var last = Number(sessionStorage.getItem(KEY)) || 0;
      if (now - last < WINDOW_MS) return;
      sessionStorage.setItem(KEY, String(now));
    } catch (e) {
      return;
    }
    pending = true;
    setTimeout(function () { location.reload(); }, DELAY_MS);
  }

  // Capture phase: a <script> or <link> load error does not bubble.
  window.addEventListener('error', function (ev) {
    var t = ev.target;
    if (t && t !== window && t.tagName) {
      // A file that failed to load: 404, network error, or HTML refused as a
      // module script or stylesheet (wrong MIME type).
      var url = '';
      if (t.tagName === 'SCRIPT') url = t.src;
      else if (t.tagName === 'LINK' && /\bstylesheet\b/i.test(t.rel || '')) url = t.href;
      if (url && isOwnAsset(url)) reloadOnce();
      return;
    }
    // A classic script (helpers, legacy) that received HTML runs it as
    // JavaScript and throws a SyntaxError at the first '<'.
    if (ev.filename && isOwnAsset(ev.filename) && /SyntaxError/.test(String(ev.message || ''))) {
      reloadOnce();
    }
  }, true);
})();
