/* Second half of the phone bridge (see mobile-bridge.js); runs right after MAUI's hybridwebview.js. */
(function () {
  if (!window.SS_MOBILE || (window.chrome && window.chrome.webview)) return;
  const H = window.HybridWebView;
  const listeners = [];
  const send = text => { try { H && H.SendRawMessage && H.SendRawMessage(text); } catch { } };
  window.chrome = window.chrome || {};
  window.chrome.webview = {
    postMessage: msg => { let t; try { t = JSON.stringify(msg); } catch { return; } send(t); },
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    removeEventListener: (type, fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }
  };
  window.addEventListener('HybridWebViewMessageReceived', e => {
    let data; try { data = JSON.parse(e.detail.message); } catch { return; }
    for (const fn of listeners.slice()) { try { fn({ data }); } catch (err) { console.error(err); } }
  });
  // page errors go to the session log, since there are no dev tools on a phone (rate-limited, never recursive)
  let n = 0, busy = false; setInterval(() => { n = 0; }, 10000);
  const fwd = (kind, args) => {
    if (busy || ++n > 30) return; busy = true;
    try { send(JSON.stringify({ type: 'logLine', msg: kind + ': ' + Array.from(args).map(a => a && a.stack ? a.stack : typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ').slice(0, 2000) })); } catch { }
    busy = false;
  };
  const ce = console.error.bind(console);
  console.error = (...a) => { fwd('console.error', a); ce(...a); };
  addEventListener('error', e => fwd('page error', [e.message + ' @ ' + (e.filename || '') + ':' + (e.lineno || '')]));
  addEventListener('unhandledrejection', e => fwd('unhandled rejection', [e.reason]));
})();
