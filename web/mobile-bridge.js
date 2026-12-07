/* Phone host bridge (StreamScope Mobile: .NET MAUI HybridWebView). Like mac-bridge.js, it gives the page the
   window.chrome.webview shape the Windows host offers, so the rest of the interface needs no changes.
   Does nothing in the desktop apps or in a normal browser. */
(function () {
  if (window.chrome && window.chrome.webview) return;
  const hybrid = location.hostname === '0.0.0.1' || location.protocol === 'app:';    // Android / iOS HybridWebView origins
  if (!hybrid) return;
  document.write('<script src="_framework/hybridwebview.js"><\/script>');           // MAUI's own bridge script
  const listeners = [], queue = [];
  const send = text => { if (window.HybridWebView && window.HybridWebView.SendRawMessage) window.HybridWebView.SendRawMessage(text); else queue.push(text); };
  const flush = () => { if (window.HybridWebView && window.HybridWebView.SendRawMessage) while (queue.length) window.HybridWebView.SendRawMessage(queue.shift()); else setTimeout(flush, 50); };
  setTimeout(flush, 0);
  window.SS_MOBILE = true;
  window.chrome = window.chrome || {};
  window.chrome.webview = {
    postMessage: msg => { try { send(JSON.stringify(msg)); } catch (e) { console.error(e); } },
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    removeEventListener: (type, fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }
  };
  window.addEventListener('HybridWebViewMessageReceived', e => {
    let data; try { data = JSON.parse(e.detail.message); } catch { return; }
    for (const fn of listeners.slice()) { try { fn({ data }); } catch (err) { console.error(err); } }
  });
  document.documentElement.classList.add('mobile');
  // page errors go to the session log, since there are no dev tools on a phone
  const fwd = (kind, args) => { try { send(JSON.stringify({ type: 'logLine', msg: kind + ': ' + Array.from(args).map(a => a && a.stack ? a.stack : typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ').slice(0, 2000) })); } catch { } };
  const ce = console.error.bind(console);
  console.error = (...a) => { fwd('console.error', a); ce(...a); };
  addEventListener('error', e => fwd('page error', [e.message + ' @ ' + (e.filename || '') + ':' + (e.lineno || '')]));
  addEventListener('unhandledrejection', e => fwd('unhandled rejection', [e.reason]));
})();
