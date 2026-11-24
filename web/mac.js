/* macOS adjustments (loaded last; does nothing on Windows). The Mac version has no VLC engine (FFmpeg plays RTSP, RTMP,
   UDP, SRT and files instead), no system tray and no Windows GPU / priority controls, so those options are hidden. */
(function () {
  if (!window.SS_MAC) return;
  document.querySelectorAll('option[value="vlc"]').forEach(o => o.remove());
  const hideOpt = sel => { const el = document.querySelector(sel); const row = el && (el.closest('label.opt') || el); if (row) row.hidden = true; };
  ['#optVlcMeters', '#optHwDec', '#optSmooth', '#optDeint', '#optCache', '#uaHidden', '#uaMinTray', '#uaCloseTray', '#optGpuPref', '#optRtcSw'].forEach(hideOpt);
  document.querySelectorAll('.side .card > h3').forEach(h => {
    if (/^VLC engine/.test(h.textContent)) h.parentElement.hidden = true;
  });
  const vlcHint = document.querySelector('#optVlcMeters'); if (vlcHint) { const p = vlcHint.closest('label').nextElementSibling; if (p && p.classList.contains('hint')) p.hidden = true; }
  const auto = document.querySelector('#uaAuto'); if (auto) auto.closest('label').querySelector('span').textContent = 'Start StreamScope when you log in';
  const note = document.querySelector('.srt-note'); if (note) { note.textContent = 'Caller mode'; note.title = 'StreamScope connects as an SRT caller: the sender must be in listener mode.'; }
  ['engine', 'hlsEngine', 'srtEngine'].forEach(k => { if (st.settings[k] === 'vlc') st.settings[k] = k === 'engine' ? 'auto' : 'ffmpeg'; });
})();
