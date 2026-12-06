'use strict';
// Unattended monitoring: watch list (start with Windows, open Multiview + main stream, reconnect forever), tray mode,
// daily report, the phone/remote status page feed, and in-app updates.

const UA_DEFAULTS = { autostart: false, watchMain: true, watchMulti: true, minToTray: false, closeToTray: false, startHidden: false,
  dailyAt: '', remote: false, remotePort: 8899, remotePin: '', updAuto: true, updManifest: '', updUnsigned: false, updLast: 0 };
const ua = { cfg: (() => { try { return { ...UA_DEFAULTS, ...JSON.parse(localStorage.getItem('ss-ua') || '{}') }; } catch { return { ...UA_DEFAULTS }; } })(),
  remoteUrls: [], upd: null, lastDaily: '' };
const uaSave = () => { try { localStorage.setItem('ss-ua', JSON.stringify(ua.cfg)); } catch { } };

(function buildUaCard() {
  const opts = $('#pane-options');
  const card = document.createElement('section');
  card.className = 'card';
  card.innerHTML = `<h3>Watch list, remote &amp; updates</h3>
    <div class="subhead">Unattended monitoring</div>
    <label class="opt"><span>Start StreamScope when Windows starts</span><input type="checkbox" id="uaAuto"></label>
    <label class="opt"><span>…then play the main stream (last URL)</span><input type="checkbox" id="uaMain"></label>
    <label class="opt"><span>…then open Multiview and play its streams</span><input type="checkbox" id="uaMulti"></label>
    <label class="opt"><span>…and start hidden in the tray</span><input type="checkbox" id="uaHidden"></label>
    <label class="opt"><span>Minimize to the tray</span><input type="checkbox" id="uaMinTray"></label>
    <label class="opt"><span>Closing the window keeps monitoring (tray)</span><input type="checkbox" id="uaCloseTray"></label>
    <label class="opt"><span>Daily report at (HH:MM, blank = off)</span><input type="time" id="uaDaily"></label>
    <p class="hint">The watch list is the Multiview's streams (up to 9) plus the main stream. Streams reconnect by themselves when they drop.
      The daily report is saved to the session folder and, if a webhook is set in Alerts, a summary is posted there.</p>
    <div class="subhead">Status page for your phone</div>
    <label class="opt"><span>Share a status page on the local network</span><input type="checkbox" id="uaRemote"></label>
    <label class="opt"><span>Port</span><input type="number" id="uaPort" min="1024" max="65535"></label>
    <label class="opt"><span>PIN (recommended)</span><input type="text" id="uaPin" inputmode="numeric" maxlength="12" spellcheck="false" placeholder="none"></label>
    <div id="uaRemoteUrls" class="hint"></div>
    <div class="subhead">Updates</div>
    <div class="opt"><span id="uaUpdState">Version —</span><span class="fold-tools" style="margin:0"><button id="uaUpdCheck" class="btn small">Check now</button><button id="uaUpdInstall" class="btn primary small" hidden>Install</button></span></div>
    <label class="opt"><span>Check for updates once a day</span><input type="checkbox" id="uaUpdAuto"></label>
    <label class="opt"><span>Update source (blank = GitHub releases)</span><input type="text" id="uaUpdManifest" spellcheck="false" placeholder="https://…/streamscope.json"></label>
    <p class="hint">Updates install only if Windows confirms they're signed by the same publisher as this copy of StreamScope. StreamScope restarts to finish.</p>
    <div id="uaLicWrap" hidden>
      <div class="subhead">Registration</div>
      <div class="opt"><span id="uaLicState">—</span><span class="fold-tools" style="margin:0"><button id="uaLicBtn" class="btn small">Register…</button></span></div>
    </div>`;
  const files = [...opts.querySelectorAll('.card')].find(c => /Files/.test(c.querySelector('h3').textContent));
  opts.insertBefore(card, files ? files.nextSibling : null);
  const c = ua.cfg;
  const bindC = (id, key, after) => { const el = $(id); el.checked = !!c[key]; el.onchange = () => { c[key] = el.checked; uaSave(); after && after(); }; };
  bindC('#uaAuto', 'autostart', () => send({ type: 'autostart', on: c.autostart }));
  bindC('#uaMain', 'watchMain'); bindC('#uaMulti', 'watchMulti'); bindC('#uaHidden', 'startHidden');
  bindC('#uaMinTray', 'minToTray', sendTray); bindC('#uaCloseTray', 'closeToTray', sendTray);
  bindC('#uaRemote', 'remote', sendRemote); bindC('#uaUpdAuto', 'updAuto');
  $('#uaDaily').value = c.dailyAt || ''; $('#uaDaily').onchange = () => { c.dailyAt = $('#uaDaily').value; uaSave(); };
  $('#uaPort').value = c.remotePort; $('#uaPort').onchange = () => { c.remotePort = +$('#uaPort').value || 8899; uaSave(); if (c.remote) sendRemote(); };
  $('#uaPin').value = c.remotePin; $('#uaPin').onchange = () => { c.remotePin = $('#uaPin').value.trim(); uaSave(); if (c.remote) sendRemote(); };
  $('#uaUpdManifest').value = c.updManifest; $('#uaUpdManifest').onchange = () => { c.updManifest = $('#uaUpdManifest').value.trim(); uaSave(); };
  $('#uaUpdCheck').onclick = () => { $('#uaUpdState').textContent = 'Checking…'; send({ type: 'updCheck', manifest: c.updManifest, quiet: false }); };
  $('#uaLicBtn').onclick = () => send({ type: 'register' });
  $('#uaUpdInstall').onclick = () => { $('#uaUpdInstall').disabled = true; $('#uaUpdState').textContent = 'Downloading…'; send({ type: 'updInstall', manifest: c.updManifest, allowUnsigned: !!c.updUnsigned }); };
})();
function sendTray() { send({ type: 'tray', minimize: !!ua.cfg.minToTray, close: !!ua.cfg.closeToTray }); }
function sendRemote() { send({ type: 'remote', on: !!ua.cfg.remote, port: ua.cfg.remotePort, pin: ua.cfg.remotePin }); }

if (host) host.addEventListener('message', e => {
  const m = e.data;
  switch (m.type) {
    case 'startup':
      $('#uaAuto').checked = ua.cfg.autostart = !!m.autostart; uaSave();
      ua.computer = m.computer;
      $('#uaUpdState').textContent = `Version ${m.version || '—'}`;
      sendTray();
      if (ua.cfg.remote) sendRemote();
      if (m.watch) startWatchList();
      if (ua.cfg.updAuto && Date.now() - (ua.cfg.updLast || 0) > 20 * 3600e3) { ua.cfg.updLast = Date.now(); uaSave(); setTimeout(() => send({ type: 'updCheck', manifest: ua.cfg.updManifest, quiet: true }), 15000); }
      break;
    case 'license':   // sent by the Windows host only; the Mac build never shows this section
      $('#uaLicWrap').hidden = false;
      $('#uaLicState').textContent = m.message || '';
      $('#uaLicBtn').textContent = m.licensed ? 'Details…' : 'Register…';
      $('#uaLicBtn').classList.toggle('primary', !m.licensed);
      break;
    case 'autostartState': $('#uaAuto').checked = ua.cfg.autostart = !!m.on; uaSave(); break;
    case 'remoteViewers': ua.viewers = !!m.active; break;   // the next status update (every few seconds) includes pictures
    case 'remoteState':
      ua.remoteUrls = m.urls || [];
      $('#uaRemoteUrls').innerHTML = m.on ? `Open on your phone (same Wi-Fi/network): ${ua.remoteUrls.map(u => `<b>${esc(u)}</b>`).join(' or ')}${ua.cfg.remotePin ? ' — it asks for the PIN' : ''}`
        : m.error ? `<span style="color:var(--critical)">Couldn't start: ${esc(m.error)}</span>` : '';
      break;
    case 'updInfo': {
      const i = m.info || {}; ua.upd = i;
      $('#uaUpdState').textContent = i.error ? `Version ${i.current} · ${i.error}` : i.newer ? `Version ${i.current} · ${i.latest} available` : `Version ${i.current} · up to date`;
      $('#uaUpdInstall').hidden = !i.newer; $('#uaUpdInstall').disabled = false;
      if (i.newer && typeof toast === 'function') toast(`StreamScope ${i.latest} is available (Options → Updates)`);
      if (i.newer && typeof addEvent === 'function') addEvent('info', `Update available: StreamScope ${i.latest}`);
      break;
    }
    case 'updProgress': $('#uaUpdState').textContent = `Downloading… ${m.total ? Math.round(100 * m.got / m.total) + '%' : fmt.bytes(m.got)}`; break;
    case 'updReady': $('#uaUpdState').textContent = `Installing ${m.version}… StreamScope will restart`; break;
    case 'updError': $('#uaUpdState').textContent = 'Update failed: ' + m.message; $('#uaUpdInstall').disabled = false; break;
  }
});

// ============================================================ watch list
function startWatchList() {
  log('Started by Windows: opening the watch list');
  if (ua.cfg.watchMain && st.settings.recentUrls && st.settings.recentUrls[0]) { $('#url').value = st.settings.recentUrls[0]; play(); }
  if (ua.cfg.watchMulti && typeof mv !== 'undefined' && mv.tiles.some(t => t.input.value.trim())) {
    setTimeout(() => { mvToggle(true); mv.tiles.slice(0, mv.count).forEach(t => t.input.value.trim() && mvPlay(t)); }, 1500);
  }
  if (ua.cfg.startHidden) setTimeout(() => send({ type: 'tray', minimize: true, close: !!ua.cfg.closeToTray, hideNow: true }), 3000);
}

// ============================================================ daily report
setInterval(() => {
  const at = ua.cfg.dailyAt; if (!at) return;
  const d = new Date(), hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`, day = d.toDateString();
  if (hm !== at || ua.lastDaily === day) return;
  ua.lastDaily = day;
  try {
    saveReport(false);
    if (pro.cfg.webhook) send({ type: 'webhook', url: pro.cfg.webhook, payload: dailySummary() });
    addEvent('info', 'Daily report saved');
  } catch (e) { log('Daily report failed: ' + (e && e.message || e), 'err'); }
}, 20000);
function dailySummary() {
  const s = pro.session || {}, hs = s.health && s.health.n != null ? s.health : new RunStat();
  return { app: 'StreamScope', event: 'daily', session: sessName() || null, stream: (st.url || '').split('?')[0], engine: st.mode,
    uptimeSec: Math.round(metrics.sessionSec), healthAvg: hs.n ? Math.round(hs.avg) : null, healthMin: hs.n ? hs.min : null,
    alerts: s.alerts || 0, stalls: metrics.stallCount, reconnects: metrics.reconnects, droppedPct: +metrics.dropPct.toFixed(2),
    loudnessLufs: isFinite(audioStats.integrated) ? +audioStats.integrated.toFixed(1) : null,
    multiview: typeof mv !== 'undefined' ? mv.tiles.slice(0, mv.count).filter(t => t.mode).map(t => ({ tile: t.i + 1, stream: t.input.value.split('?')[0], alarm: t.alarm || t.lastAlarm || null })) : [],
    time: new Date().toISOString() };
}

// ============================================================ status page feed
let uaThumbN = 0;
function snapThumb(el) {
  if (!el || !el.videoWidth || el.readyState < 2) return null;
  try {
    const c = Object.assign(document.createElement('canvas'), { width: 384, height: Math.round(384 * el.videoHeight / el.videoWidth) || 216 });
    c.getContext('2d').drawImage(el, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.6);
  } catch { return null; }
}
setInterval(() => {
  if (!ua.cfg.remote || !host) return;
  const withPics = ua.viewers && (uaThumbN++ % 2) === 0, thumbs = {}, now = Date.now();   // pictures only while someone views the page
  const s = metrics.last, active = st.mode && !st.userStopped;
  let main = null;
  if (active) {
    const alarms = typeof RULES !== 'undefined' ? RULES.filter(r => pro.active[r.id] && pro.active[r.id].on).map(r => ({ sev: r.sev, text: r.text().split(' (')[0] })) : [];
    const rows = [['Engine', engName(st.mode)], ['Bitrate', s ? fmt.bps(s.netBps) : '—'], ['Frame rate', s && s.video ? s.fpsShown.toFixed(1) : '—'],
      ['Dropped', fmt.pct(metrics.dropPct, 2)], ['Loudness (I)', isFinite(audioStats.integrated) ? audioStats.integrated.toFixed(1) + ' LUFS' : '—'],
      ['Uptime', fmt.dur(metrics.sessionSec)]];
    if (recv && recv.on) rows.push(['Recording', fmt.dur((now - recv.t0) / 1000)]);
    let thumb = null;
    if (withPics && st.mode !== 'vlc' && st.mode !== 'whep') { const t = snapThumb(curVideo()); if (t) { thumbs.main = t; thumb = now; } }
    main = { name: (sessName() ? sessName() + ' · ' : '') + hostOf(st.url), health: metrics.score, label: metrics.label, state: st.mode === 'vlc' ? 'VLC: no preview' : st.mode === 'whep' ? 'WebRTC: no preview' : 'Loading…', alarms, rows, thumb: thumb || ua.lastMainThumb || null };
    if (thumb) ua.lastMainThumb = thumb;
  }
  const tiles = typeof mv === 'undefined' ? [] : mv.tiles.slice(0, mv.count).filter(t => t.mode).map(t => {
    let thumb = null;
    if (withPics && t.mode !== 'whep') { const d = snapThumb(t.video); if (d) { thumbs['tile' + (t.i + 1)] = d; thumb = now; } }
    if (thumb) t.lastThumb = thumb;
    return { name: `Tile ${t.i + 1} · ${hostOf(t.input.value)}`, alarms: t.alarm ? [{ sev: 'bad', text: t.alarm }] : [],
      rows: [['Bitrate', t.el.querySelector('.mv-br').textContent], ['Picture', t.el.querySelector('.mv-fps').textContent], ['Loudness', t.el.querySelector('.mv-lufs') ? t.el.querySelector('.mv-lufs').textContent : '—']],
      thumb: t.lastThumb || null, state: t.msg.hidden ? '' : t.msg.textContent };
  });
  const pc = pro.pc ? `${ua.computer || 'PC'} · CPU ${Math.round(pro.pc.cpuSystem)}% · RAM ${Math.round(pro.pc.memLoad)}%` : (ua.computer || '');
  const events = pro.events.slice(-15).reverse().map(e => ({ t: e.t.toLocaleTimeString('en-GB'), sev: e.sev, text: e.text }));
  send({ type: 'remoteStatus', status: { time: now, session: sessName(), pc, main, tiles, events }, thumbs });
}, 3000);
