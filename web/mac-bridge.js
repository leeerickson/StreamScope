/* macOS host bridge. On Windows the page talks to the host through WebView2's window.chrome.webview. The Mac version
   runs in WebKit (Photino), which offers window.external.sendMessage / receiveMessage instead; this file gives the page
   the same chrome.webview shape so nothing else has to change. Does nothing on Windows. */
(function () {
  if (window.chrome && window.chrome.webview) return;
  const ext = window.external;
  if (!ext || typeof ext.sendMessage !== 'function') return;
  const listeners = [];
  window.SS_MAC = true;
  window.chrome = window.chrome || {};
  window.chrome.webview = {
    postMessage: msg => { try { ext.sendMessage(JSON.stringify(msg)); } catch (e) { console.error(e); } },
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
    removeEventListener: (type, fn) => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }
  };
  ext.receiveMessage(text => {
    let data; try { data = JSON.parse(text); } catch { return; }
    for (const fn of listeners.slice()) { try { fn({ data }); } catch (e) { console.error(e); } }
  });
  document.documentElement.classList.add('mac');
  // page errors go to the session log (~/Library/Application Support/StreamScope/logs), since there are no dev tools
  const fwd = (kind, args) => { try { ext.sendMessage(JSON.stringify({ type: 'logLine', msg: kind + ': ' + Array.from(args).map(a => a && a.stack ? a.stack : typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ').slice(0, 2000) })); } catch { } };
  const ce = console.error.bind(console), cw = console.warn.bind(console);
  console.error = (...a) => { fwd('console.error', a); ce(...a); };
  console.warn = (...a) => { fwd('console.warn', a); cw(...a); };
  addEventListener('error', e => fwd('page error', [e.message + ' @ ' + (e.filename || '') + ':' + (e.lineno || '')]));
  addEventListener('unhandledrejection', e => fwd('unhandled rejection', [e.reason]));
  // WebKit may hold back sound until the user interacts once: the first click/key resumes audio and any paused video.
  const wake = () => {
    document.querySelectorAll('video').forEach(v => { if (v.paused && v.src && !v.dataset.userPaused) v.play().catch(() => { }); });
    try { if (aud.ctx && aud.ctx.state !== 'running') aud.ctx.resume().catch(() => { }); } catch { }   // aud: app.js's audio graph
  };
  addEventListener('pointerdown', wake, true); addEventListener('keydown', wake, true);
})();
