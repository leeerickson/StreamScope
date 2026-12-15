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
  card.innerHTML = `<h3>Watch list &amp; remote</h3>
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
`;
  const files = [...opts.querySelectorAll('.card')].find(c => /Files/.test(c.querySelector('h3').textContent));
  opts.insertBefore(card, files ? files.nextSibling : null);
  // Updates: its own section, first in Options
  const upd = document.createElement('section');
  upd.className = 'card'; upd.id = 'updCard';
  const win = !window.SS_MAC && !window.SS_MOBILE;
  upd.innerHTML = `<h3>Updates</h3>
    <div class="opt"><span>This version</span><b id="updCur">—</b></div>
    <div class="opt"><span id="uaUpdState">Not checked yet</span><span class="upd-btns"><button id="uaUpdCheck" class="btn small">Check for latest version</button><button id="uaUpdInstall" class="btn primary small" hidden>${win ? 'Install' : 'Download'}</button></span></div>
    <div id="updMeta" class="hint" hidden></div>
    <details id="updNotesBox" hidden><summary>What's new</summary><div id="updNotes" class="upd-notes"></div></details>
    <label class="opt"><span>Check for updates once a day</span><input type="checkbox" id="uaUpdAuto"></label>
    ${win ? `<label class="opt"><span>Update source (blank = GitHub releases)</span><input type="text" id="uaUpdManifest" spellcheck="false" placeholder="https://…/streamscope.json"></label>
    <p class="hint">Updates install only if Windows confirms they're signed by the same publisher as this copy of StreamScope. StreamScope restarts to finish.</p>`
    : `<p class="hint">${window.SS_MAC ? 'Download opens the release page: get the zip for your Mac (Apple Silicon or Intel) and replace StreamScope.app.' : 'Download opens the release page: get StreamScope-android.apk and install it over this version.'}</p>`}`;
  opts.insertBefore(upd, opts.firstElementChild);
  const c = ua.cfg;
  const bindC = (id, key, after) => { const el = $(id); el.checked = !!c[key]; el.onchange = () => { c[key] = el.checked; uaSave(); after && after(); }; };
  bindC('#uaAuto', 'autostart', () => send({ type: 'autostart', on: c.autostart }));
  bindC('#uaMain', 'watchMain'); bindC('#uaMulti', 'watchMulti'); bindC('#uaHidden', 'startHidden');
  bindC('#uaMinTray', 'minToTray', sendTray); bindC('#uaCloseTray', 'closeToTray', sendTray);
  bindC('#uaRemote', 'remote', sendRemote); bindC('#uaUpdAuto', 'updAuto');
  $('#uaDaily').value = c.dailyAt || ''; $('#uaDaily').onchange = () => { c.dailyAt = $('#uaDaily').value; uaSave(); };
  $('#uaPort').value = c.remotePort; $('#uaPort').onchange = () => { c.remotePort = +$('#uaPort').value || 8899; uaSave(); if (c.remote) sendRemote(); };
  $('#uaPin').value = c.remotePin; $('#uaPin').onchange = () => { c.remotePin = $('#uaPin').value.trim(); uaSave(); if (c.remote) sendRemote(); };
  if ($('#uaUpdManifest')) { $('#uaUpdManifest').value = c.updManifest; $('#uaUpdManifest').onchange = () => { c.updManifest = $('#uaUpdManifest').value.trim(); uaSave(); }; }
  $('#uaUpdCheck').onclick = () => updCheck(false);
  $('#uaUpdInstall').onclick = () => {
    if (!win) { updOpen(ua.upd && ua.upd.releaseUrl); return; }
    $('#uaUpdInstall').disabled = true; $('#uaUpdState').textContent = 'Downloading…'; send({ type: 'updInstall', manifest: c.updManifest, allowUnsigned: !!c.updUnsigned });
  };
})();

// ------------------------------------------------------------ checking for the latest version
const UPD_REPO = 'leeerickson/StreamScope';
const updOpen = url => { if (url && url.startsWith('https://github.com/' + UPD_REPO + '/')) send({ type: 'openUrl', url }); };
function updCheck(quiet) {
  ua.cfg.updLast = Date.now(); uaSave();
  if (!quiet) { $('#uaUpdState').textContent = 'Checking…'; $('#uaUpdCheck').disabled = true; }
  // Windows asks the app (it can also install); the Mac and phone versions ask GitHub directly
  if (!window.SS_MAC && !window.SS_MOBILE) { send({ type: 'updCheck', manifest: ua.cfg.updManifest, quiet }); return; }
  const current = ua.version || st.appVersion || '';
  fetch(`https://api.github.com/repos/${UPD_REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json' }, cache: 'no-store' })
    .then(r => r.status === 404 ? Promise.reject(new Error('no published release yet')) : r.ok ? r.json() : Promise.reject(new Error('GitHub answered ' + r.status)))
    .then(j => {
      const latest = String(j.tag_name || '').replace(/^v/i, '');
      updShow({ current, latest, newer: updNewer(latest, current), notes: j.body || '', releaseUrl: j.html_url, published: j.published_at }, quiet);
    })
    .catch(e => updShow({ current, error: 'couldn\'t check (' + (e && e.message || 'offline') + ')' }, quiet));
}
function updNewer(a, b) {
  const p = v => String(v || '0').split(/[.+-]/).map(n => parseInt(n, 10) || 0);
  const x = p(a), y = p(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}
function updShow(i, quiet) {
  ua.upd = i;
  $('#uaUpdCheck').disabled = false;
  if (i.current) $('#updCur').textContent = i.current;
  $('#uaUpdState').textContent = i.error ? 'Update check: ' + i.error : i.newer ? `StreamScope ${i.latest} is available` : `Up to date (latest is ${i.latest || i.current})`;
  $('#uaUpdState').style.color = i.error ? 'var(--warning)' : i.newer ? 'var(--good)' : '';
  const win = !window.SS_MAC && !window.SS_MOBILE;
  $('#uaUpdInstall').hidden = !i.newer || (!win && !i.releaseUrl); $('#uaUpdInstall').disabled = false;
  const when = i.published ? new Date(i.published) : null;
  const meta = [when && !isNaN(when) ? 'Released ' + when.toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) : '',
    i.releaseUrl ? '<a href="#" id="updPage">Release page</a>' : '', 'checked ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })].filter(Boolean);
  $('#updMeta').innerHTML = i.error ? '' : meta.join(' · '); $('#updMeta').hidden = !!i.error;
  const pg = $('#updPage'); if (pg) pg.onclick = e => { e.preventDefault(); updOpen(i.releaseUrl); };
  $('#updNotes').textContent = (i.notes || '').trim().slice(0, 6000);
  $('#updNotesBox').hidden = !i.notes || !!i.error;
  if (i.newer && typeof toast === 'function') toast(`StreamScope ${i.latest} is available (Options → Updates)`);
  if (i.newer && typeof addEvent === 'function') addEvent('info', `Update available: StreamScope ${i.latest}`);
}
function sendTray() { send({ type: 'tray', minimize: !!ua.cfg.minToTray, close: !!ua.cfg.closeToTray }); }
function sendRemote() { send({ type: 'remote', on: !!ua.cfg.remote, port: ua.cfg.remotePort, pin: ua.cfg.remotePin }); }

if (host) host.addEventListener('message', e => {
  const m = e.data;
  switch (m.type) {
    case 'startup':
      $('#uaAuto').checked = ua.cfg.autostart = !!m.autostart; uaSave();
      ua.computer = m.computer;
      ua.version = m.version || ''; $('#updCur').textContent = m.version || '—';
      sendTray();
      if (ua.cfg.remote) sendRemote();
      if (m.watch) startWatchList();
      if (ua.cfg.updAuto && Date.now() - (ua.cfg.updLast || 0) > 20 * 3600e3) { ua.cfg.updLast = Date.now(); uaSave(); setTimeout(() => updCheck(true), 15000); }
      break;
    case 'autostartState': $('#uaAuto').checked = ua.cfg.autostart = !!m.on; uaSave(); break;
    case 'remoteViewers': ua.viewers = !!m.active; break;   // the next status update (every few seconds) includes pictures
    case 'remoteState':
      ua.remoteUrls = m.urls || [];
      $('#uaRemoteUrls').innerHTML = m.on ? `Open on your phone (same Wi-Fi/network): ${ua.remoteUrls.map(u => `<b>${esc(u)}</b>`).join(' or ')}${ua.cfg.remotePin ? ' — it asks for the PIN' : ''}`
        : m.error ? `<span style="color:var(--critical)">Couldn't start: ${esc(m.error)}</span>` : '';
      break;
    case 'updInfo': if (!window.SS_MAC && !window.SS_MOBILE) updShow(m.info || {}, m.quiet); break;
    case 'updProgress': $('#uaUpdState').textContent = `Downloading… ${m.total ? Math.round(100 * m.got / m.total) + '%' : fmt.bytes(m.got)}`; break;
    case 'updReady': $('#uaUpdState').textContent = `Installing ${m.version}… StreamScope will restart`; break;
    case 'updResult':
      $('#uaUpdState').textContent = m.message;
      if (typeof toast === 'function') toast(m.message, null, !m.ok);
      if (typeof addEvent === 'function') addEvent(m.ok ? 'good' : 'bad', m.message);
      break;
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
