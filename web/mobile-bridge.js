/* Phone host bridge (StreamScope Mobile: .NET MAUI HybridWebView). Like mac-bridge.js, it gives the page the
   window.chrome.webview shape the Windows host offers, so the rest of the interface needs no changes.
   Does nothing in the desktop apps or in a normal browser.
   Order matters: MAUI's hybridwebview.js picks its transport by looking for window.chrome.webview, so it must run
   BEFORE the shim exists (otherwise it takes the Windows path and every message loops back into itself). Both are
   written in here, so they run in order, before the page's other scripts. */
(function () {
  if (window.chrome && window.chrome.webview) return;
  const hybrid = location.hostname === '0.0.0.1' || location.protocol === 'app:';    // Android / iOS HybridWebView origins
  if (!hybrid) return;
  window.SS_MOBILE = true;
  document.documentElement.classList.add('mobile');
  document.write('<script src="_framework/hybridwebview.js"><\/script><script src="mobile-shim.js"><\/script>');
})();
