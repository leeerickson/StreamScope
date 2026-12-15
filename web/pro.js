'use strict';
// StreamScope monitoring add-ons, loaded after app.js (shares its globals):
//   This PC + Performance mode · SRT link (libsrt) · Transport stream analysis (ETR 290) · Encoding details
//   Picture checks (black / frozen / blockiness / sharpness / cadence) · Audio compliance, true peak, channel checks,
//   goniometer + spectrum · Alerts (Windows notification, sound, webhook) · Event timeline with thumbnails and clips · Session report

// ============================================================ settings (kept in this browser profile)
const PRO_DEFAULTS = {
  recSplit: 60, recKeepDays: 0,
  perf: false, keepAwake: true, gpuPref: false, light: false, srtStats: true, picture: true,
  notify: true, sound: false, webhook: '', autoClip: true,
  rules: { video: true, audio: true, loudness: true, network: true, ts: true, captions: true, pc: true, ads: true, delivery: true, quality: true, service: true }
};
const pro = { pathRtt: { v: 0, hls: false }, pathJit: 0,
  cfg: (() => { try { const c = JSON.parse(localStorage.getItem('ss-pro') || '{}'); return { ...PRO_DEFAULTS, ...c, rules: { ...PRO_DEFAULTS.rules, ...(c.rules || {}) } }; } catch { return { ...PRO_DEFAULTS }; } })(),
  pc: null, perfState: null, last: null,
  srtWin: [], tsPrev: null, tsWin: [], formats: [], fmtKey: '', rtcPrev: null, keyWin: [],
  session: null, events: [], active: {}, lastNotify: {}
};
function proSave() { try { localStorage.setItem('ss-pro', JSON.stringify(pro.cfg)); } catch { } }
function proSendPerf() { send({ type: 'perf', on: !!pro.cfg.perf, keepAwake: pro.cfg.keepAwake !== false, srtStats: pro.cfg.srtStats !== false, light: !!pro.cfg.light }); }

const sessName = () => ((st.settings && st.settings.sessionName) || '').trim();
/** Running statistics (count, sum, min, max) in constant memory. Session arrays used to grow by one value per
    second forever, and Math.min(...array) failed beyond ~130 000 values (about 35 hours), breaking the reports. */
class RunStat {
  constructor() { this.n = 0; this.sum = 0; this.min = Infinity; this.max = -Infinity; }
  push(v) { if (v == null || !isFinite(v)) return; this.n++; this.sum += v; if (v < this.min) this.min = v; if (v > this.max) this.max = v; }
  get avg() { return this.n ? this.sum / this.n : null; }
}
const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const round = (v, d = 0) => v == null || !isFinite(v) ? null : +v.toFixed(d);
const sum = a => a.reduce((x, y) => x + y, 0);

// ============================================================ extra stats cards
const PRO_SECTIONS = [
  ['This PC', ['CPU (system / app)', 'GPU (3D / decode)', 'Memory', 'Memory check', 'Network adapter', 'Adapter traffic', 'Wi-Fi', 'Performance mode', 'Bottleneck']],
  ['SRT link', ['SRT state', 'SRT round trip', 'Link capacity (est.)', 'Receive rate', 'Lost / recovered (60 s)', 'Unrecoverable drops', 'Late packets', 'Receive buffer', 'Negotiated latency', 'Decryption']],
  ['Transport stream', ['TS analysis', '1.1 Sync', '1.3 PAT', '1.4 Continuity', '1.5 PMT', '1.6 PID missing', '2.1 Transport error', '2.2 CRC', '2.3 PCR repetition', 'PCR discontinuity', 'PTS jumps', 'PCR arrival jitter', 'Mux rate / null', 'PIDs']],
  ['Encoding', ['Codec / profile / level', 'Pixel format', 'Color', 'HDR', 'Scan', 'GOP (keyframe interval)', 'Rate control', 'A/V offset (mux)', 'Encoder QP', 'Format changes']],
  ['Picture', ['Picture checks', 'Black picture', 'Frozen picture', 'Blockiness', 'Sharpness', 'Brightness / contrast', 'Frame cadence', 'Presented FPS']],
  ['Audio compliance', ['Compliance', 'True peak (max)', 'True peak (now)', 'Integrated vs target', 'Channels', 'Polarity / phase', 'Clicks / dropouts', 'DC offset']]
];
function buildProCards() {
  const pane = $('#pane-stats');
  for (const [t, rows] of PRO_SECTIONS) {
    const sec = document.createElement('section');
    sec.className = 'card'; sec.dataset.sec = t;
    if (t === 'SRT link' || t === 'Transport stream') sec.hidden = true;   // shown only while such a stream plays
    sec.innerHTML = `<h3>${t}</h3><dl class="rows">${rows.map(r => `<dt data-k="${r}">${r}</dt><dd data-k="${r}"><span class="dot"></span><span class="v">—</span></dd>`).join('')}</dl>`;
    // next to the Audio details card, wherever it is now (the Data view may already have moved it to the wall)
    if (t === 'Audio compliance') { const ac = $('#audioRows').closest('.card'); ac.parentNode.insertBefore(sec, ac); }
    else pane.appendChild(sec);
    sec.querySelectorAll('dd').forEach(dd => rowEls[dd.dataset.k] = dd);
    if (t === 'This PC') {
      // memory check: the biggest memory users and a button to look again (closing programs is what frees memory)
      const box = document.createElement('div'); box.className = 'memcheck';
      box.innerHTML = `<button class="btn ghost small" id="btnMemCheck" title="See how much memory is available and which programs use the most">Check memory</button><ol class="memtop" id="memTop"></ol>`;
      sec.appendChild(box);
      box.querySelector('#btnMemCheck').onclick = () => { send({ type: 'memCheck' }); box.querySelector('#btnMemCheck').textContent = 'Checking…'; };
    }
  }
  // goniometer + spectrum: inside the meters box, next to the loudness figures
  const sc = document.createElement('div');
  sc.className = 'meter-scope';
  sc.innerHTML = `<div class="scope-row"><canvas id="gonio" class="gonio" title="Goniometer: vertical = mono (L+R), horizontal = side (L−R). A vertical line is mono; a horizontal line means L and R are out of phase."></canvas><canvas id="spectrum" class="spectrum" title="Spectrum of the L+R signal, 20 Hz – 20 kHz"></canvas></div>`;
  document.querySelector('.meters-card').appendChild(sc);
  // event timeline
  const ev = document.createElement('section');
  ev.className = 'card events-card'; ev.dataset.sec = 'Events';
  ev.innerHTML = `<h3>Events <span class="h3tools"><button id="btnClip" class="btn ghost small" title="Save the last 30 s (+10 s) of the stream as a .ts clip (FFmpeg engine)">Save clip</button><button id="btnReport" class="btn ghost small" title="Save an HTML report of this session and open it">Session report</button><button id="btnEvFolder" class="btn ghost small" title="Open the folder with reports and clips">Folder</button></span></h3>
    <div id="evActive" class="ev-active"></div><ol id="evList" class="evlist"><li class="ev-empty">No events yet. Alerts, format changes and clips appear here.</li></ol>`;
  pane.insertBefore(ev, pane.firstChild);
  $('#btnClip').onclick = () => { if (st.mode === 'ffmpeg' && !st.userStopped) send({ type: 'saveClip', id: 'main', reason: 'manual' }); else log('Clips need the FFmpeg engine (choose FFmpeg in the engine menu; SRT uses it by default)', 'warn'); };
  $('#btnReport').onclick = () => saveReport(true);
  $('#btnEvFolder').onclick = () => send({ type: 'openPath', path: pro.eventsDir || '' });
}

function buildProOptions() {
  const opts = $('#pane-options');
  const appearance = opts.querySelector('.card');
  const perf = document.createElement('section');
  perf.className = 'card';
  perf.innerHTML = `<h3>Performance</h3>
    <label class="opt"><span>Performance mode</span><input type="checkbox" id="optPerf"></label>
    <label class="opt"><span>Keep the PC awake while playing</span><input type="checkbox" id="optKeepAwake"></label>
    <label class="opt"><span>Use the high-performance GPU</span><input type="checkbox" id="optGpuPref"></label>
    <label class="opt"><span>Lightweight mode (older PCs)</span><input type="checkbox" id="optLight"></label>
    <label class="opt"><span>SRT link statistics (libsrt)</span><input type="checkbox" id="optSrtStats"></label>
    <label class="opt"><span>Picture checks (black, frozen, blockiness)</span><input type="checkbox" id="optPicture"></label>
    <p class="hint"><b>Performance mode</b> raises StreamScope's priority, stops Windows power throttling (EcoQoS) of the player and FFmpeg,
      gives the audio thread pro-audio scheduling and uses a 1 ms timer while playing. <b>Keep awake</b> stops sleep and screen blanking during playback.
      The <b>GPU</b> setting asks Windows to run StreamScope and FFmpeg on the discrete GPU (laptops; applies after a restart).
      <b>Lightweight</b> turns off true-peak, scope and picture analysis to save CPU.</p>`;
  opts.insertBefore(perf, appearance.nextSibling);
  const al = document.createElement('section');
  al.className = 'card';
  al.innerHTML = `<h3>Alerts</h3>
    <label class="opt"><span>Windows notification</span><input type="checkbox" id="optNotify"></label>
    <label class="opt"><span>Alarm sound</span><input type="checkbox" id="optSound"></label>
    <label class="opt"><span>Save a clip on alerts (FFmpeg engine)</span><input type="checkbox" id="optAutoClip"></label>
    <label class="opt"><span>Webhook URL</span><input type="text" id="optWebhook" spellcheck="false" placeholder="https://… (JSON POST, optional)"></label>
    <div class="rule-pick">${[['video', 'Picture lost / frozen / black'], ['audio', 'Audio silent / clipping / phase'], ['loudness', 'Loudness & true peak'],
      ['network', 'Network / SRT drops'], ['path', 'Network path: high latency / jitter'], ['ts', 'Transport stream: continuity, PAT/PMT, sync, PCR, CRC'], ['captions', 'Captions missing'], ['pc', 'PC overloaded / weak Wi-Fi'], ['ads', 'Ad markers (SCTE-35) in Events'],
      ['delivery', 'Delivery: stale playlist, broken quality levels, keyframes, CDN errors, keys, certificate, ad breaks, languages'], ['quality', 'Picture & sound quality: levels, bars / no signal, combing, noise, flashing, A/V drift, test tone'], ['service', 'Service: outages, low viewer experience, unusual changes from normal']]
      .map(([k, t]) => `<label class="opt"><span>${t}</span><input type="checkbox" data-rule="${k}"></label>`).join('')}</div>
    <p class="hint">Alerts appear in the Events panel with a thumbnail. A clip holds the 30 s before the alert and 10 s after; clips are saved in the <b>clips</b> folder inside the save folder (Options → Files &amp; sessions).</p>`;
  opts.insertBefore(al, perf.nextSibling);

  const c = pro.cfg;
  const bind = (id, key, after) => { const el = $(id); el.checked = !!c[key]; el.onchange = () => { c[key] = el.checked; proSave(); if (after) after(); }; };
  bind('#optPerf', 'perf', proSendPerf);
  bind('#optKeepAwake', 'keepAwake', proSendPerf);
  bind('#optGpuPref', 'gpuPref', () => send({ type: 'gpuPref', on: c.gpuPref }));
  bind('#optLight', 'light', () => { applyLight(); proSendPerf(); });
  bind('#optSrtStats', 'srtStats', proSendPerf);
  bind('#optPicture', 'picture');
  bind('#optNotify', 'notify'); bind('#optSound', 'sound'); bind('#optAutoClip', 'autoClip');
  $('#optWebhook').value = c.webhook || '';
  $('#optWebhook').onchange = () => { c.webhook = $('#optWebhook').value.trim(); proSave(); };
  al.querySelectorAll('[data-rule]').forEach(el => { el.checked = c.rules[el.dataset.rule] !== false; el.onchange = () => { c.rules[el.dataset.rule] = el.checked; proSave(); }; });
}

function applyLight() {
  document.body.classList.toggle('light', !!pro.cfg.light);
  if (aud.node) try { aud.node.port.postMessage({ light: !!pro.cfg.light }); } catch { }
}

// ============================================================ host messages
if (host) host.addEventListener('message', e => {
  const m = e.data;
  if (m.id && m.id !== 'main') return;
  switch (m.type) {
    case 'memCheck': showMemCheck(m.result, m.startup); break;
    case 'sysStats':
      pro.pc = m.pc; pro.perfState = m.perf;
      if (pro.session && st.mode && !st.userStopped && m.pc) pro.session.cpu.push(m.pc.cpuSystem);   // only while a stream plays
      renderPcMini(m.pc); break;
    case 'clipSaved': clipSaved(m.file); break;
    case 'fileSaved':
      if (m.prefix === 'report') { addEvent('info', 'Session report saved', { file: m.file }); toast('Session report saved', m.file); }
      else toast(m.prefix === 'snapshot' ? 'Snapshot saved' : m.prefix === 'captions' ? 'Caption transcript saved' : 'File saved', m.file);
      break;
    case 'log': if (m.kind === 'err' && /^(saveText|snapshot|saveClip|csvStart|pickFolder|openPath):/.test(m.msg || '')) toast('Could not save: ' + m.msg.replace(/^\w+: /, ''), null, true); break;
    case 'screenCopied':
      if (m.ok) { toast('Screen copied to the clipboard'); const s = $('#stage'); if (s) { s.classList.remove('shotflash'); void s.offsetWidth; s.classList.add('shotflash'); } }
      else toast('Could not copy the screen' + (m.error ? ': ' + m.error : ''), null, true);
      break;
    case 'csvStatus': if (m.file) toast(m.on ? 'Recording stats to CSV' : 'CSV saved', m.file); break;
  }
});

// ============================================================ hooks into app.js
const _ingest = ingest;
// keep the pieces independent: an error in one (e.g. an unexpected null from the host) mustn't stop the others
ingest = function (s) {
  try { _ingest(s); } catch (e) { console.error('ingest', e); }
  try { proTick(s); } catch (e) { console.error('alerts', e); }
};
const _play = play;
play = function (isReconnect = false, forceEngine = null) {
  if (!isReconnect) proReset();
  _play(isReconnect, forceEngine);
  setTimeout(() => { try { captions.renderTrackList(); captions.applyDisplay(); } catch { } }, 0);
  if (!isReconnect && st.mode) addEvent('info', `Opened ${hostOf(st.url)} (${engName(st.mode)})${sessName() ? ' · session "' + sessName() + '"' : ''}`);
};
const _stop = stop;
stop = function () { const was = !!st.mode; _stop(); if (was) { addEvent('info', 'Stopped'); clearActive(); } };
const _applyLayout = applyLayout;
applyLayout = function () {
  _applyLayout();
  if (document.body.classList.contains('dash')) {
    const cards = $('#slotCards'), evc = document.querySelector('.card[data-sec="Events"]');
    moveTo(evc, cards); cards.insertBefore(evc, cards.firstChild);
    ['This PC', 'SRT link', 'Transport stream', 'Encoding', 'Picture', 'Audio compliance', 'Delivery', 'Service']
      .forEach(n => moveTo(document.querySelector(`.card[data-sec="${n}"]`), $('#slotCards')));
    moveTo(document.querySelector('.vscope-card'), $('#slotVscope'));   // top row, between the audio meters and captions
  }
};
const _diagnose = diagnose;
diagnose = function (s, m) {
  if (s) {
    const pc = pro.pc;
    if (pc && pc.cpuSystem > 92 && (m.dropPct > 1 || metrics.inStall))
      return [`This PC is overloaded (CPU ${Math.round(pc.cpuSystem)}%): close other programs, turn on Performance mode or Lightweight mode`, 'bad'];
    if (pc && pc.gpu3d != null && pc.gpu3d > 95 && m.dropPct > 1)
      return [`GPU is maxed out (${Math.round(pc.gpu3d)}%): close other GPU-heavy programs or lower the window size`, 'bad'];
    if (s.srt) {
      const drops10 = sum(pro.srtWin.slice(-10).map(x => x.pktDrop || 0)), lat = s.srt.msLatency, rtt = s.srt.rttMs;
      if (drops10 > 0) return [`SRT dropped ${drops10} packets in 10 s that could not be recovered in time: raise SRT latency${lat ? ` (now ${lat} ms` : ''}${rtt ? `, RTT ${Math.round(rtt)} ms)` : lat ? ')' : ''} to ≥ ${Math.max(Math.ceil(4 * (rtt || 100) / 50) * 50, (lat || 0) * 2)} ms`, 'bad'];
      if (lat && rtt && lat < 3 * rtt) return [`SRT latency ${lat} ms is under 3× the round trip (${Math.round(rtt)} ms): lost packets can't be resent in time. Use ≥ ${Math.ceil(4 * rtt / 50) * 50} ms`, 'warn'];
      if (s.srt.bandwidthMbps > 0 && s.netBps / 1e6 > 0.8 * s.srt.bandwidthMbps) return [`Stream bitrate is close to the link capacity SRT measured (${s.srt.bandwidthMbps.toFixed(1)} Mbps)`, 'warn'];
    }
    if (pc && pc.wifiSignal != null && pc.wifiSignal < 45 && (metrics.loss60 > 0.5 || metrics.stallCount > 0))
      return [`Weak Wi-Fi (signal ${pc.wifiSignal}%${pc.wifiRssi ? ', ' + pc.wifiRssi + ' dBm' : ''}): move closer to the access point or use Ethernet`, 'bad'];
    if (pc && pc.nicSpeedMbps && s.netBps > 0.7 * pc.nicSpeedMbps * 1e6)
      return [`The network adapter's link speed (${pc.nicSpeedMbps} Mbps) is nearly saturated by this stream`, 'warn'];
  }
  return _diagnose(s, m);
};
// audio blocks: true peak, clicks, dropouts, DC, scope, channel checks
const _apush = audioStats.push.bind(audioStats), _areset = audioStats.reset.bind(audioStats);
audioStats.push = function (b) { _apush(b); proAudio(b); };
audioStats.reset = function () { _areset(); proAudioReset(); };

// ============================================================ session
function proReset() {
  Object.assign(pro, { srtWin: [], tsPrev: null, tsWin: [], formats: [], fmtKey: '', fmtCand: null, rtcPrev: null, keyWin: [], events: [], active: {}, lastNotify: {} });
  pro.session = { t0: Date.now(), url: $('#url').value.trim(), health: new RunStat(), cpu: new RunStat(), tl: [], tsTot: {}, srtTot: { lost: 0, retrans: 0, drop: 0 }, alerts: 0 };
  picReset();
  if (typeof qReset === 'function') qReset();
  renderEvents();
}

function proTick(s) {
  pro.last = s;
  const ses = pro.session;
  if (ses && s.connected) ses.health.push(metrics.score);
  if (ses) {
    const tl = ses.tl || (ses.tl = []);
    tl.push([Date.now(), s.connected ? metrics.score : null, s.connected ? (s.netBps || 0) : null]);
    // keep every second for the last 2 hours; older seconds are thinned to one point per minute (lowest health,
    // average bitrate), so a multi-day session stays small
    if (tl.length > 9000 && !(tl.thinnedAt > Date.now() - 600000)) {
      const cut = Date.now() - 7200000, old = [], keep = [];
      for (const p of tl) (p[0] < cut && !p.thin ? old : keep).push(p);
      const thin = [];
      for (let i = 0; i < old.length;) {
        const m0 = Math.floor(old[i][0] / 60000); let hMin = null, bSum = 0, bN = 0, t = old[i][0];
        for (; i < old.length && Math.floor(old[i][0] / 60000) === m0; i++) { const p = old[i]; if (p[1] != null) hMin = hMin == null ? p[1] : Math.min(hMin, p[1]); if (p[2] != null) { bSum += p[2]; bN++; } }
        const q = [t, hMin, bN ? bSum / bN : null]; q.thin = true; thin.push(q);
      }
      ses.tl = keep.filter(p => p.thin).concat(thin).sort((a, b) => a[0] - b[0]).concat(keep.filter(p => !p.thin));
      ses.tl.thinnedAt = Date.now();
    }
  }
  if (s.srt) {
    pro.srtWin.push(s.srt); if (pro.srtWin.length > 60) pro.srtWin.shift();
    if (ses) { ses.srtTot.lost += s.srt.pktLoss || 0; ses.srtTot.retrans += s.srt.pktRetrans || 0; ses.srtTot.drop += s.srt.pktDrop || 0; }
  }
  if (s.ts) {
    const p = pro.tsPrev || s.ts, d = {};
    for (const k of TS_KEYS) d[k] = Math.max(0, (s.ts[k] || 0) - (p[k] || 0));
    pro.tsPrev = s.ts; pro.tsWin.push(d); if (pro.tsWin.length > 60) pro.tsWin.shift();
  }
  if (s.engine === 'whep' && rtc.vStats) {
    const v = rtc.vStats, p = pro.rtcPrev; pro.rtcPrev = { qp: v.qpSum || 0, dec: v.framesDecoded || 0, key: v.keyFramesDecoded || 0, t: performance.now() };
    if (p) {
      const dk = pro.rtcPrev.key - p.key;
      if (dk > 0) pro.keyWin.push(...Array(dk).fill(performance.now()));
      pro.keyWin = pro.keyWin.filter(t => performance.now() - t < 30000);
      pro.rtcQp = pro.rtcPrev.dec > p.dec && v.qpSum != null ? (pro.rtcPrev.qp - p.qp) / (pro.rtcPrev.dec - p.dec) : pro.rtcQp;
    }
  }
  trackFormat(s);
  if (typeof qIngest === 'function') try { qIngest(s); } catch (e) { console.error(e); }
  evaluateAlerts(s);
  renderPro(s);
}
const TS_NAMES = { syncLoss: '1.1 TS sync loss', syncByteErrors: '1.2 Sync byte errors', patErrors: '1.3 PAT errors', ccErrors: '1.4 Continuity errors', pmtErrors: '1.5 PMT errors',
  pidErrors: '1.6 PID missing', teiErrors: '2.1 Transport errors', crcErrors: '2.2 CRC errors', pcrRepErrors: '2.3 PCR repetition', pcrDiscont: 'PCR discontinuities', ptsJumps: 'Timestamp (PTS) jumps' };
const TS_KEYS = ['syncLoss', 'syncByteErrors', 'patErrors', 'ccErrors', 'pmtErrors', 'pidErrors', 'teiErrors', 'crcErrors', 'pcrRepErrors', 'pcrDiscont', 'ptsJumps'];

/** Resolution / frame-rate / codec changes in the stream. */
function trackFormat(s) {
  const v = s.video;
  if (!v || !v.w) return;
  // Frame rate is snapped to the standard rate it's near: WebRTC (and some players) report the rate they measured
  // each second, which wobbles (29, 30, 31) and isn't a format change.
  const STD = [23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 100, 119.88, 120];
  let fps = v.fps ? +v.fps : null;
  if (fps) {
    const near = STD.reduce((a, b) => Math.abs(b - fps) < Math.abs(a - fps) ? b : a);
    fps = Math.abs(near - fps) / near < 0.08 ? (s.engine === 'whep' && (near === 29.97 || near === 30) ? 30 : s.engine === 'whep' && (near === 59.94 || near === 60) ? 60 : near) : Math.round(fps);
  }
  const key = `${v.w}x${v.h}@${fps || '?'} ${v.codec || ''}`;
  if (key === pro.fmtKey) { pro.fmtCand = null; return; }
  // a format has to hold for 3 s before it counts, the first one too (start-up bursts and momentary measurement glitches don't)
  if (!pro.fmtCand || pro.fmtCand.key !== key) { pro.fmtCand = { key, n: 1 }; return; }
  if (++pro.fmtCand.n < 3) return;
  pro.fmtCand = null;
  if (pro.fmtKey) {
    pro.formats.push({ t: Date.now(), from: pro.fmtKey, to: key }); if (pro.formats.length > 200) pro.formats.shift();
    addEvent('warn', `Format changed: ${pro.fmtKey} → ${key}`, { thumb: true });
  }
  pro.fmtKey = key;
}

// hls.js: remember the codecs of the buffered media (playlists often don't declare CODECS)
if (window.Hls) {
  const _Hls = window.Hls;
  window.Hls = class extends _Hls {
    constructor(cfg) {
      super(cfg); this.__ssCodecs = {};
      this.on(_Hls.Events.BUFFER_CODECS, (_, d) => { if (d.video) this.__ssCodecs.video = d.video.codec; if (d.audio) this.__ssCodecs.audio = d.audio.codec; });
    }
  };
}

// ============================================================ codec strings
function decodeCodec(c) {
  if (!c) return null;
  const s = String(c).trim();
  let m;
  if ((m = /^(avc[13])\.([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(s))) {
    const p = parseInt(m[2], 16), lv = parseInt(m[4], 16);
    const prof = { 66: 'Baseline', 77: 'Main', 88: 'Extended', 100: 'High', 110: 'High 10', 122: 'High 4:2:2', 244: 'High 4:4:4' }[p] || 'profile ' + p;
    return `H.264 ${prof}${(p === 66 && (parseInt(m[3], 16) & 0x40)) ? ' (constrained)' : ''} · level ${(lv / 10).toFixed(1)}`;
  }
  if ((m = /^(hvc1|hev1)\.[A-C]?(\d+)\.[0-9a-f]+\.([LH])(\d+)/i.exec(s))) {
    const prof = { 1: 'Main', 2: 'Main 10', 3: 'Main Still', 4: 'Range extensions' }[m[2]] || 'profile ' + m[2];
    return `HEVC ${prof} · ${m[3].toUpperCase() === 'H' ? 'High' : 'Main'} tier · level ${(+m[4] / 30).toFixed(1)}`;
  }
  if ((m = /^av01\.(\d)\.(\d{2})([MH])\.(\d{2})/i.exec(s))) {
    const lv = +m[2];
    return `AV1 ${['Main', 'High', 'Professional'][+m[1]] || ''} · level ${2 + (lv >> 2)}.${lv & 3} · ${+m[4]}-bit`;
  }
  if ((m = /^vp09\.(\d{2})\.(\d{2})\.(\d{2})/i.exec(s))) return `VP9 profile ${+m[1]} · level ${(+m[2] / 10).toFixed(1)} · ${+m[3]}-bit`;
  if (/^mp4a\.40\.2$/i.test(s)) return 'AAC-LC';
  if (/^mp4a\.40\.5$/i.test(s)) return 'HE-AAC';
  if (/^mp4a\.40\.29$/i.test(s)) return 'HE-AAC v2';
  return s;
}
function profileFromFmtp(mime, fmtp) {
  if (!fmtp) return mime;
  const pl = /profile-level-id=([0-9a-f]{6})/i.exec(fmtp);
  if (pl) return decodeCodec('avc1.' + pl[1]);
  return mime + ' (' + fmtp + ')';
}

// ============================================================ picture checks (browser engines)
const pic = { c: null, x: null, cc: null, cx: null, prev: null, timer: null, blackSec: 0, frozenSec: 0, blackEvents: 0, frozenEvents: 0,
  blocky: null, sharp: null, mean: null, std: null, lastT: 0, rvfc: { gen: 0, dts: [], skipped: 0, frames: 0, last: null }, enabled: false };
function picReset() {
  Object.assign(pic, { vlcFrame: null, vlcThumb: null, prev: null, blackSec: 0, frozenSec: 0, blackEvents: 0, frozenEvents: 0, blocky: null, sharp: null, mean: null, std: null, lastT: performance.now() });
  pic.rvfc = { gen: pic.rvfc.gen + 1, dts: [], skipped: 0, frames: 0, last: null, el: null };
}
// Frames are fetched with createImageBitmap, scaled down on the GPU and delivered asynchronously, so the
// UI thread never waits for a full-size frame to be copied back from the video decoder.
// The phone app's VLC player draws outside the page, so it sends a snapshot instead (vlcFrame, every few seconds,
// taken at reduced size so it costs the player little): a 160×90 picture and a 128×128 crop, which feed the same checks.
// Blockiness and sharpness from a reduced snapshot are estimates.
function vlcFramesAvailable() { return !!window.SS_MOBILE && st.mode === 'vlc' && !st.userStopped; }
// both bitmaps or neither: if one fails, close the other (GPU memory) and fail like Promise.all
async function bmPair(pa, pb) {
  const [a, b] = await Promise.allSettled([pa, pb]);
  if (a.status === 'fulfilled' && b.status === 'fulfilled') return [a.value, b.value];
  for (const r of [a, b]) if (r.status === 'fulfilled') try { r.value.close(); } catch { }
  throw (a.status === 'rejected' ? a.reason : b.reason);
}
async function picFrames() {
  if (vlcFramesAvailable()) {
    if (pro.cfg.picture === false || pro.cfg.light) return null;
    send({ type: 'vlcFrameReq' });   // the reply arrives within about a second; this round uses the previous one
    const f = pic.vlcFrame; pic.vlcFrame = null;
    if (!f) return 'wait';
    const bm = async u => createImageBitmap(await (await fetch(u)).blob());
    const [small, crop] = await bmPair(bm(f.small), bm(f.crop));
    return { small, crop, el: { videoWidth: f.w, videoHeight: f.h, currentTime: f.t / 1000 } };
  }
  // Never read pixels from the WebRTC element: copying frames out of a hardware-decoded WebRTC video can make
  // WebView2 stop displaying it (audio keeps playing). WebRTC freezes come from its own statistics instead.
  const el = st.mode && !st.userStopped && st.mode !== 'vlc' && st.mode !== 'whep' ? curVideo() : null;
  if (!el || pro.cfg.picture === false || pro.cfg.light) return null;
  if (!el.videoWidth || el.readyState < 2 || el.paused) return 'wait';
  const sx = Math.max(0, Math.floor((el.videoWidth / 2 - 64) / 16) * 16), sy = Math.max(0, Math.floor((el.videoHeight / 2 - 64) / 16) * 16);
  const [small, crop] = await bmPair(
    createImageBitmap(el, { resizeWidth: 160, resizeHeight: 90, resizeQuality: 'low' }),
    createImageBitmap(el, sx, sy, Math.min(128, el.videoWidth), Math.min(128, el.videoHeight)));
  return { small, crop, el };
}
async function picSample() {
  if (pic.busy) return;
  pic.busy = true;
  let fr;
  try { fr = await picFrames(); } catch { fr = 'wait'; }
  pic.busy = false;
  pic.enabled = !!fr;
  // (VLC snapshots come every few seconds: keep timing from the last one, so black/frozen durations stay right)
  if (!fr || (fr === 'wait' && !vlcFramesAvailable())) pic.lastT = performance.now();
  if (!fr || fr === 'wait') return;
  const { small, crop, el } = fr;
  if (!pic.c) {
    pic.c = Object.assign(document.createElement('canvas'), { width: 160, height: 90 });
    pic.x = pic.c.getContext('2d', { willReadFrequently: true });
    pic.cc = Object.assign(document.createElement('canvas'), { width: 128, height: 128 });
    pic.cx = pic.cc.getContext('2d', { willReadFrequently: true });
  }
  const now = performance.now(), dt = Math.min(3, (now - pic.lastT) / 1000); pic.lastT = now;
  let d;
  try { pic.x.drawImage(small, 0, 0); d = pic.x.getImageData(0, 0, 160, 90).data; } catch { crop.close(); return; } finally { small.close(); }
  const n = 160 * 90, Y = new Float32Array(n);
  let s = 0, s2 = 0;
  for (let i = 0, j = 0; i < n; i++, j += 4) { const y = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2]; Y[i] = y; s += y; s2 += y * y; }
  const mean = s / n, std = Math.sqrt(Math.max(0, s2 / n - mean * mean));
  let diff = null;
  if (pic.prev) { let a = 0; for (let i = 0; i < n; i++) a += Math.abs(Y[i] - pic.prev[i]); diff = a / n; }
  pic.prev = Y; pic.mean = mean; pic.std = std; pic.diff = diff;
  if (typeof qFrame === 'function') try { qFrame(d, Y, mean, std, el); } catch { }   // more picture checks on the same frame (quality.js)
  const black = mean < 18 && std < 6;
  pic.blackSec = black ? pic.blackSec + dt : 0;
  const decoding = (metrics.last && metrics.last.fpsDecoded > 1);
  const frozen = diff != null && diff < 0.25 && decoding && !black && !(pic.lastMediaT != null && el.currentTime === pic.lastMediaT);
  pic.lastMediaT = el.currentTime;
  pic.frozenSec = frozen ? pic.frozenSec + dt : 0;

  // blockiness + sharpness on a 128×128 crop at native resolution, aligned to the 16-px macroblock grid
  try {
    pic.cx.drawImage(crop, 0, 0);
    const c = pic.cx.getImageData(0, 0, 128, 128).data, W = 128, L = new Float32Array(W * W);
    for (let i = 0, j = 0; i < W * W; i++, j += 4) L[i] = 0.2126 * c[j] + 0.7152 * c[j + 1] + 0.0722 * c[j + 2];
    let edge = 0, edgeN = 0, inner = 0, innerN = 0, lap = 0, lap2 = 0, lapN = 0;
    for (let y = 1; y < W - 1; y++) for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      const gx = Math.abs(L[i + 1] - L[i]), gy = Math.abs(L[i + W] - L[i]);
      if (x % 8 === 7) { edge += gx; edgeN++; } else { inner += gx; innerN++; }
      if (y % 8 === 7) { edge += gy; edgeN++; } else { inner += gy; innerN++; }
      const l = 4 * L[i] - L[i - 1] - L[i + 1] - L[i - W] - L[i + W];
      lap += l; lap2 += l * l; lapN++;
    }
    const innerAvg = inner / innerN;
    if (innerAvg > 0.5) {
      const b = (edge / edgeN) / innerAvg;
      pic.blocky = pic.blocky == null ? b : pic.blocky * 0.8 + b * 0.2;
    }
    if (typeof qCrop === 'function') try { qCrop(L, W); } catch { }   // combing / noise on the same crop (quality.js)
    const lv = lap2 / lapN - (lap / lapN) ** 2;
    pic.sharp = pic.sharp == null ? lv : pic.sharp * 0.8 + lv * 0.2;
  } catch { } finally { crop.close(); }
}
setInterval(() => picSample(), 1000);

// frame cadence: presentation intervals from requestVideoFrameCallback
function rvfcLoop() {
  const el = st.mode && !st.userStopped && st.mode !== 'vlc' ? curVideo() : null;
  const r = pic.rvfc;
  if (!el || !el.requestVideoFrameCallback) { setTimeout(rvfcLoop, 1000); return; }
  if (r.el === el && r.running) { setTimeout(rvfcLoop, 1000); return; }
  r.el = el; r.running = true;
  const gen = r.gen;
  const cb = (now, meta) => {
    if (gen !== pic.rvfc.gen || el !== curVideo() || st.userStopped) { r.running = false; return; }
    if (r.last) {
      const dMedia = meta.mediaTime - r.last.mediaTime, dPres = meta.presentedFrames - r.last.presentedFrames;
      if (dMedia > 0 && dMedia < 1) { r.dts.push(dMedia); if (r.dts.length > 300) r.dts.shift(); }
      if (dPres > 1) r.skipped += dPres - 1;
      r.frames++;
    }
    r.last = { mediaTime: meta.mediaTime, presentedFrames: meta.presentedFrames, t: now };
    el.requestVideoFrameCallback(cb);
  };
  el.requestVideoFrameCallback(cb);
  setTimeout(rvfcLoop, 1000);
}
rvfcLoop();
function cadence() {
  const a = pic.rvfc.dts;
  if (a.length < 30) return null;
  const sorted = [...a].sort((x, y) => x - y), med = sorted[sorted.length >> 1];
  const off = a.filter(x => Math.abs(x - med) > med * 0.35).length;
  const content = 1 / med;
  return { fps: content, offPct: 100 * off / a.length, skipped: pic.rvfc.skipped };
}

// ============================================================ audio extras
const pa = { tpMax: [], tpNow: [], clicks: 0, dropouts: 0, dc: [], scope: null, chPk: [], chWin: [], polBad: 0, monoSec: 0, events: {} };
function proAudioReset() { Object.assign(pa, { tpMax: [], tpNow: [], clicks: 0, dropouts: 0, dc: [], scope: null, chPk: [], chWin: [], polBad: 0, monoSec: 0, events: {} }); }
function proAudio(b) {
  if (b.tp) { pa.tpNow = b.tp; b.tp.forEach((v, c) => { pa.tpMax[c] = Math.max(pa.tpMax[c] || 0, v); }); }
  const settled = audioStats.blocks > 30;   // ignore the first 3 s (decoder start-up)
  if (!settled) { b = { ...b, clicks: 0, dropouts: 0 }; }
  pa.clicks += b.clicks || 0; pa.dropouts += b.dropouts || 0;
  if (b.dropouts) addEventOnce('dropout', 3000, 'warn', `Audio dropout (${b.dropouts} gap${b.dropouts > 1 ? 's' : ''} of digital silence)`, 'audio');
  if (b.clicks > 2) addEventOnce('click', 10000, 'warn', 'Audio clicks / glitches detected', 'audio');
  if (b.dc) pa.dc = b.dc;
  if (b.scope) { pa.scope = b.scope; pa.scopeSeq = (pa.scopeSeq || 0) + 1; }
  // per-channel level over the last 5 s for silent-channel checks
  pa.chWin.push(b.peak.slice()); if (pa.chWin.length > 50) pa.chWin.shift();
  if (b.corr != null) {
    const loud = Math.max(...b.peak) > 0.03;
    pa.polBad = loud && b.corr < -0.3 ? pa.polBad + 0.1 : 0;
    pa.monoSec = loud && b.corr > 0.995 ? pa.monoSec + 0.1 : 0;
  }
}
function channelReport() {
  const a = audioStats;
  if (!a.ch || pa.chWin.length < 30) return { text: '—', lvl: '', silent: [] };
  const names = a.ch === 6 ? ['L', 'R', 'C', 'LFE', 'Ls', 'Rs'] : a.ch === 2 ? ['L', 'R'] : Array.from({ length: a.ch }, (_, i) => 'Ch' + (i + 1));
  const pk = names.map((_, c) => Math.max(...pa.chWin.map(p => p[c] || 0)));
  const loudest = Math.max(...pk);
  const silent = [];
  if (dB(loudest) > -40) pk.forEach((p, c) => { if (dB(p) < -70 && names[c] !== 'LFE') silent.push(names[c]); });
  const fmtc = a.ch === 6 ? '5.1' : a.ch === 2 ? 'stereo' : a.ch === 1 ? 'mono' : a.ch + ' ch';
  if (silent.length) return { text: `${fmtc}: ${silent.join(', ')} silent`, lvl: 'bad', silent };
  if (a.ch >= 2 && pa.monoSec > 10) return { text: `${fmtc}: L and R identical (dual mono)`, lvl: '', silent };
  return { text: `${fmtc}: all channels active`, lvl: 'good', silent };
}
function complianceSpec() {
  const t = +(st.settings.loudTarget ?? -23);
  return t === -24 ? { name: 'ATSC A/85', target: -24, tol: 2, tp: -2 } : t === -23 ? { name: 'EBU R128', target: -23, tol: 1, tp: -1 }
    : { name: `${t} LUFS`, target: t, tol: 1, tp: -1 };
}
function compliance() {
  const spec = complianceSpec(), a = audioStats;
  const tpMax = pa.tpMax.length ? dB(Math.max(...pa.tpMax)) : -Infinity;
  const enough = a.gate.length >= 300;   // 30 s of gating blocks
  const iOk = isFinite(a.integrated) && Math.abs(a.integrated - spec.target) <= spec.tol;
  const tpOk = !isFinite(tpMax) || tpMax <= spec.tp;
  return { spec, tpMax, enough, iOk, tpOk, pass: enough && iOk && tpOk };
}

// goniometer + spectrum drawing
const FFT_N = 512;
const hann = Float32Array.from({ length: FFT_N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (FFT_N - 1)));
function fftMag(x) {
  const n = x.length, re = Float64Array.from(x), im = new Float64Array(n);
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2, tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
  return Array.from({ length: n / 2 }, (_, k) => Math.hypot(re[k], im[k]) / (n / 4));
}
let specSmooth = null, specPeak = null;
let scopeT = 0;
function drawScope(now) {
  nextFrame(drawScope, drawScope.idle);
  drawScope.idle = false;
  if (now - scopeT < 50) return;   // 20 fps is plenty for a scope
  scopeT = now;
  const gc = $('#gonio');
  if (!gc || pro.cfg.light || uiPaused() || sizeOf(gc).w === 0) { drawScope.idle = true; return; }   // not on screen
  const sc = pa.scope, live = audioStats.active() && st.mode && !st.userStopped, css = cssColors();
  // new scope data arrives 5 times a second: draw only when it has (or when playback starts/stops, to clear)
  const key = (live ? pa.scopeSeq : -1) + '|' + sizeOf(gc).w + '|' + sizeOf(gc).h;
  if (key === drawScope.key) { drawScope.idle = !live; return; }
  drawScope.key = key;
  const g = fitCanvas(gc), light = pro.cfg.light;
  if (g) {
    // goniometer: rings, glowing phosphor dots, and a phase-correlation LED bar underneath (filling from the centre)
    const { x, w, h } = g, barH = h >= 70 ? 14 : 0, cx = w / 2, cy = (h - barH) / 2, R = Math.min(w, h - barH) / 2 - 8;
    x.drawImage(layer('gonio', w, h, barH + css.grid, y => {
      y.strokeStyle = css.grid; y.lineWidth = 1;
      [1, 0.66, 0.33].forEach(k => { y.beginPath(); y.arc(cx, cy, R * k, 0, Math.PI * 2); y.stroke(); });
      y.beginPath(); y.moveTo(cx, cy - R); y.lineTo(cx, cy + R); y.moveTo(cx - R, cy); y.lineTo(cx + R, cy);
      y.moveTo(cx - R * 0.707, cy - R * 0.707); y.lineTo(cx + R * 0.707, cy + R * 0.707); y.moveTo(cx + R * 0.707, cy - R * 0.707); y.lineTo(cx - R * 0.707, cy + R * 0.707); y.stroke();
      y.fillStyle = css.muted; y.font = '10px ' + css.font; y.textAlign = 'center';
      y.fillText('M', cx, Math.max(9, cy - R - 2)); y.fillText('S', cx + R + 5, cy + 3); y.fillText('L', cx - R * 0.72 - 6, cy - R * 0.72); y.fillText('R', cx + R * 0.72 + 6, cy - R * 0.72);
      if (barH) { y.font = '9px ' + css.font; y.textAlign = 'left'; y.fillText('−1', 3, h - 3); y.textAlign = 'right'; y.fillText('+1', w - 3, h - 3); }
    }), 0, 0, w, h);
    if (sc && live) {
      x.globalCompositeOperation = 'lighter'; x.fillStyle = css.good;
      for (let pass = 0; pass < (light ? 1 : 2); pass++) {   // a soft halo, then the bright dot
        const halo = !light && pass === 0, s = halo ? 3.5 : 1.6, o = s / 2;
        x.globalAlpha = halo ? 0.07 : 0.5;
        for (let i = 0; i < sc.l.length; i++) {
          const l = sc.l[i], r = sc.r[i];
          x.fillRect(cx + (r - l) * 0.7071 * R - o, cy - (l + r) * 0.7071 * R - o, s, s);
        }
      }
      x.globalAlpha = 1; x.globalCompositeOperation = 'source-over';
    }
    if (barH) {
      const n = 21, x0 = 20, cw = (w - 40) / n, mid = (n - 1) / 2, corr = live ? audioStats.corr : null;
      const k = corr == null ? -1 : Math.round((Math.max(-1, Math.min(1, corr)) + 1) / 2 * (n - 1));
      for (let i = 0; i < n; i++) {
        const f = i / (n - 1), col = f < 0.4 ? css.critical : f < 0.55 ? css.warning : css.good;
        const on = k >= 0 && (i === mid || (k >= mid ? i > mid && i <= k : i < mid && i >= k));
        x.globalAlpha = on ? 1 : 0.14; x.fillStyle = col;
        if (on && !light) { x.shadowColor = col; x.shadowBlur = 6; }
        x.fillRect(x0 + i * cw + 1, h - 9, Math.max(1, cw - 2), 5); x.shadowBlur = 0;
      }
      x.globalAlpha = 1;
    }
  }
  const sp = fitCanvas($('#spectrum'));
  if (sp && sc && live) {
    // spectrum: narrow LED columns, faint unlit segments, white peak caps that fall slowly
    const { x, w, h } = sp, rate = audioStats.rate || 48000;
    const mono = sc.l.map((v, i) => (v + sc.r[i]) * 0.5 * hann[i]);
    const mag = fftMag(mono);
    const bars = Math.max(16, Math.min(96, Math.floor(w / 5))), fMin = 20, fMax = Math.min(20000, rate / 2);
    if (!specSmooth || specSmooth.length !== bars) { specSmooth = new Array(bars).fill(0); specPeak = new Array(bars).fill(0); }
    const top = 4, bottom = 14, H = h - top - bottom, segs = Math.max(8, Math.floor(H / 3)), sh = H / segs, bw = w / bars, M = 4;
    x.drawImage(layer('spectrum', w, h, fMax, y => {
      y.fillStyle = css.muted; y.font = '9px ' + css.font; y.textAlign = 'center';
      [100, 1000, 10000].forEach(f => { const px = Math.log(f / fMin) / Math.log(fMax / fMin) * w; y.fillText(f >= 1000 ? f / 1000 + 'k' : f, px, h - 3); });
    }), 0, 0, w, h);
    const col = f => { const db = f * 90 - 90; return db > -6 ? css.critical : db > -20 ? css.warning : css.good; };
    const strip = lit => layer('specStrip' + lit, bw + 2 * M, H + 2 * M, segs + '|' + light + css.good + css.warning + css.critical, y => {
      for (let i = 0; i < segs; i++) {
        const f = (i + 0.5) / segs, c = col(f);
        y.globalAlpha = lit ? 1 : 0.06; y.fillStyle = c;
        if (lit && !light) { y.shadowColor = c; y.shadowBlur = 3; }
        y.fillRect(M + 0.75, M + H - (i + 1) * sh + 0.5, Math.max(1, bw - 1.5), Math.max(1, sh - 1));
      }
    });
    const ghost = strip(0), lit = strip(1), dpr = window.devicePixelRatio || 1;
    x.fillStyle = '#fff';
    for (let b = 0; b < bars; b++) {
      const f1 = fMin * Math.pow(fMax / fMin, b / bars), f2 = fMin * Math.pow(fMax / fMin, (b + 1) / bars);
      const k1 = Math.max(1, Math.floor(f1 / rate * FFT_N)), k2 = Math.max(k1, Math.ceil(f2 / rate * FFT_N));
      let m = 0; for (let k = k1; k <= k2 && k < mag.length; k++) m = Math.max(m, mag[k]);
      specSmooth[b] = Math.max(m, (specSmooth[b] || 0) * 0.55);   // per new block (5/s), same fall speed as before
      const lv = Math.max(0, Math.min(1, (dB(specSmooth[b]) + 90) / 90));
      specPeak[b] = Math.max(lv, (specPeak[b] || 0) - 0.03);
      const X = b * bw, n = Math.round(lv * segs);
      x.drawImage(ghost, X - M, top - M, bw + 2 * M, H + 2 * M);
      if (n > 0) { const y0 = M + H - n * sh - M; x.drawImage(lit, 0, y0 * dpr, lit.width, lit.height - y0 * dpr, X - M, top - M + y0, bw + 2 * M, H + 2 * M - y0); }
      const pn = Math.round(specPeak[b] * segs);
      if (pn > n && pn > 0) x.fillRect(X + 0.75, top + H - pn * sh + 0.5, Math.max(1, bw - 1.5), Math.min(2, sh - 1));
    }
  }
}
requestAnimationFrame(drawScope);

// ============================================================ alerts
// Red ('bad') only for what the viewer sees or hears go wrong: a stalled, frozen or black picture, silent audio or a
// silent channel. Network, transport, delivery, loudness and PC alerts are amber: they matter when they reach the
// picture or sound, and those rules go red then.
const RULES = [
  { id: 'stall', cat: 'video', sev: 'bad', onset: 3, text: () => 'Playback stalled (no new frames)', test: s => metrics.inStall },
  { id: 'frozen', cat: 'video', sev: 'bad', onset: 0, text: () => `Frozen picture (${Math.round(pic.frozenSec)} s without change)`, test: () => pic.frozenSec >= 4 },
  { id: 'black', cat: 'video', sev: 'bad', onset: 0, text: () => 'Black picture', test: () => pic.blackSec >= 3 },
  { id: 'silence', cat: 'audio', sev: 'bad', onset: 0, text: () => `Audio silent (below ${st.settings.silenceDb ?? -60} dBFS)`, test: s => s.audio && audioStats.active() && audioStats.silentSec >= 5 },
  { id: 'clip', cat: 'audio', sev: 'warn', onset: 0, quiet: true, text: () => 'Audio clipping', test: () => performance.now() - audioStats.lastClipT < 1500 },
  { id: 'phase', cat: 'audio', sev: 'warn', onset: 0, text: () => 'Audio out of phase (check L/R polarity)', test: () => pa.polBad >= 3 },
  { id: 'chan', cat: 'audio', sev: 'bad', onset: 0, text: () => 'Audio channel silent: ' + channelReport().silent.join(', '), test: () => channelReport().silent.length > 0 },
  { id: 'loud', cat: 'loudness', sev: 'warn', onset: 0, text: () => { const c = compliance(); return `Loudness ${audioStats.integrated.toFixed(1)} LUFS is outside ${c.spec.name} (${c.spec.target} ±${c.spec.tol})`; },
    test: () => { const c = compliance(); return c.enough && audioStats.gate.length >= 600 && !c.iOk; } },
  { id: 'tp', cat: 'loudness', sev: 'warn', onset: 0, quiet: true, text: () => { const c = compliance(); return `True peak ${c.tpMax.toFixed(1)} dBTP exceeds ${c.spec.tp} dBTP`; },
    test: () => pa.tpNow.length > 0 && dB(Math.max(...pa.tpNow)) > complianceSpec().tp },
  { id: 'loss', cat: 'network', sev: 'warn', onset: 5, text: () => `Packet loss ${(metrics.loss60 || 0).toFixed(1)}%`, test: s => !s.srt && metrics.loss60 > 2 },
  { id: 'srtdrop', cat: 'network', sev: 'warn', onset: 0, text: () => `SRT unrecoverable packet drops (${sum(pro.srtWin.slice(-10).map(x => x.pktDrop || 0))} in 10 s)`, test: s => s.srt && sum(pro.srtWin.slice(-10).map(x => x.pktDrop || 0)) > 0 },
  // Transport stream (ETR 290), one alert per kind of error, over the last 10 s
  { id: 'tscc', cat: 'ts', sev: 'warn', onset: 0, text: () => `TS continuity errors: ${tsSum(10).ccErrors} in 10 s (packets lost)`, test: s => !!s.ts && tsSum(10).ccErrors > 0 },
  { id: 'tspat', cat: 'ts', sev: 'warn', onset: 0, text: () => { const t = tsSum(10); return `TS PAT/PMT errors: ${t.patErrors + t.pmtErrors} in 10 s`; }, test: s => { if (!s.ts) return false; const t = tsSum(10); return t.patErrors + t.pmtErrors > 0; } },
  { id: 'tssync', cat: 'ts', sev: 'warn', onset: 0, text: () => { const t = tsSum(10); return `TS sync lost: ${t.syncLoss + t.syncByteErrors} in 10 s`; }, test: s => { if (!s.ts) return false; const t = tsSum(10); return t.syncLoss + t.syncByteErrors > 0; } },
  { id: 'tspcr', cat: 'ts', sev: 'warn', onset: 2, text: () => { const t = tsSum(10); return `TS PCR errors: ${t.pcrRepErrors} late, ${t.pcrDiscont} jumps in 10 s`; }, test: s => { if (!s.ts || s.tsSource === 'output') return false; const t = tsSum(10); return t.pcrRepErrors + t.pcrDiscont > 0; } },   // PCR timing of FFmpeg's own output says nothing about the source
  { id: 'tspts', cat: 'ts', sev: 'warn', onset: 0, text: () => `TS timestamp jumps: ${tsSum(10).ptsJumps} in 10 s`, test: s => !!s.ts && tsSum(10).ptsJumps > 0 },
  { id: 'tstei', cat: 'ts', sev: 'warn', onset: 0, text: () => { const t = tsSum(10); return `TS transport/CRC errors or missing PID: ${t.teiErrors + t.crcErrors + t.pidErrors} in 10 s`; }, test: s => { if (!s.ts) return false; const t = tsSum(10); return t.teiErrors + t.crcErrors + t.pidErrors > 0; } },
  // Network path: round-trip time (segment load time for HLS) and jitter, sustained for 10 s
  { id: 'rtt', cat: 'path', sev: 'warn', onset: 10, text: () => pro.pathRtt.hls ? `Slow segment loads (${Math.round(pro.pathRtt.v)} ms)` : `High round-trip time (${Math.round(pro.pathRtt.v)} ms)`,
    test: s => { const hls = s.engine === 'hls', v = hls ? s.hls && s.hls.loadMs : s.rttMs; pro.pathRtt = { v, hls }; return v != null && v > (hls ? 1500 : 300); } },
  { id: 'jitter', cat: 'path', sev: 'warn', onset: 10, text: () => `High network jitter (${Math.round(pro.pathJit || 0)} ms)`, test: s => { pro.pathJit = s.jitterMs; return s.jitterMs != null && s.jitterMs > 50; } },
  { id: 'captions', cat: 'captions', sev: 'warn', onset: 0, text: () => 'Captions missing while audio is present', test: () => captions.gapAlert() },
  { id: 'mem', cat: 'pc', sev: 'warn', onset: 10, text: () => `Memory low (${Math.round(100 - pro.pc.memLoad)}% available)`,
    test: () => { const pc = pro.pc; if (!pc || !pc.memTotalGb) return false; const pct = 100 - pc.memLoad; return pct < 8 || pc.memTotalGb * pct / 100 < 1; } },   // Windows runs fine at 10–15 % free; warn when it's really short
  { id: 'cpu', cat: 'pc', sev: 'warn', onset: 10, text: () => `PC overloaded (CPU ${Math.round(pro.pc.cpuSystem)}%)`, test: () => pro.pc && pro.pc.cpuSystem > 92 },
  { id: 'wifi', cat: 'pc', sev: 'warn', onset: 10, text: () => `Weak Wi-Fi signal (${pro.pc.wifiSignal}%)`, test: () => pro.pc && pro.pc.wifiSignal != null && pro.pc.wifiSignal < 35 },
  { id: 'health', cat: 'video', sev: 'warn', onset: 10, text: () => `Stream health low (${metrics.score})`, test: () => metrics.score != null && metrics.score < 45 }
];
function tsSum(n) { const o = {}; for (const k of TS_KEYS) o[k] = sum(pro.tsWin.slice(-n).map(d => d[k] || 0)); return o; }

function evaluateAlerts(s) {
  if (st.paused) return;   // paused on purpose: nothing to alert about
  if (!s.connected && !metrics.inStall) return;
  if (metrics.sessionSec < 5) return;   // let the stream settle
  for (const r of RULES) {
    if (pro.cfg.rules[r.cat] === false) { if (pro.active[r.id]) clearAlert(r); continue; }
    let on = false;
    try { on = !!r.test(s); } catch { }
    const a = pro.active[r.id] || (pro.active[r.id] = { pending: 0, on: false, since: 0 });
    if (on) {
      a.pending++;
      if (!a.on && a.pending > r.onset) { a.on = true; a.since = Date.now(); raiseAlert(r); }
    } else {
      a.pending = 0;
      if (a.on) clearAlert(r);
    }
  }
  renderActive();
}
function raiseAlert(r) {
  let text = r.text();
  // log which programs are using the memory (at most every 5 min: the alert comes back with each new stream)
  if (r.id === 'mem' && Date.now() - (pro.memReqT || 0) > 300000) { pro.memReqT = Date.now(); send({ type: 'memCheck' }); }
  pro.session && pro.session.alerts++;
  const ev = addEvent(r.sev, text, { thumb: true, rule: r.id, noLog: r.id === 'silence' || r.id === 'captions' || r.id === 'mem' });
  const now = Date.now();
  if (now - (pro.lastNotify[r.id] || 0) > 60000) {
    pro.lastNotify[r.id] = now;
    if (pro.cfg.notify) send({ type: 'notify', title: `StreamScope: ${r.sev === 'bad' ? 'ALERT' : 'Warning'}`, text: `${text} — ${sessName() ? sessName() + ' · ' : ''}${hostOf(st.url)}`, level: r.sev === 'bad' ? 'err' : 'warn' });
    if (pro.cfg.sound) alarm(r.sev);
    if (pro.cfg.webhook) send({ type: 'webhook', url: pro.cfg.webhook, payload: {
      app: 'StreamScope', event: 'alert', session: sessName() || null, rule: r.id, severity: r.sev === 'bad' ? 'critical' : 'warning', text,
      stream: (st.url || '').split('?')[0], engine: st.mode, health: metrics.score, time: new Date().toISOString() } });
    // a clip can't show a PC problem (memory, CPU), so PC alerts don't save one
    if (pro.cfg.autoClip && st.mode === 'ffmpeg' && r.cat !== 'pc') { pro.pendingClip = ev; send({ type: 'saveClip', id: 'main', reason: r.id }); }
  }
}
function clearAlert(r) {
  const a = pro.active[r.id]; if (!a) return;
  if (a.on && !r.quiet) {
    const secs = Math.round((Date.now() - a.since) / 1000);
    addEvent('good', `Cleared: ${r.text().split(' (')[0]} (lasted ${fmt.dur(secs)})`, { rule: r.id });
    if (pro.cfg.webhook && pro.cfg.rules[r.cat] !== false)
      send({ type: 'webhook', url: pro.cfg.webhook, payload: { app: 'StreamScope', event: 'cleared', session: sessName() || null, rule: r.id, durationSec: secs, stream: (st.url || '').split('?')[0], time: new Date().toISOString() } });
  }
  delete pro.active[r.id];
}
function clearActive() { pro.active = {}; renderActive(); }

let alarmCtx = null;
function alarm(sev) {
  try {
    alarmCtx = alarmCtx || new AudioContext();
    const t = alarmCtx.currentTime, beeps = sev === 'bad' ? 3 : 1;
    for (let i = 0; i < beeps; i++) {
      const o = alarmCtx.createOscillator(), g = alarmCtx.createGain();
      o.frequency.value = sev === 'bad' ? 880 : 660; o.type = 'square';
      g.gain.setValueAtTime(0, t + i * 0.3); g.gain.linearRampToValueAtTime(0.15, t + i * 0.3 + 0.01); g.gain.linearRampToValueAtTime(0, t + i * 0.3 + 0.2);
      o.connect(g).connect(alarmCtx.destination); o.start(t + i * 0.3); o.stop(t + i * 0.3 + 0.22);
    }
  } catch { }
}

// ============================================================ events / timeline
function thumbnail() {
  if (vlcFramesAvailable()) return pic.vlcThumb || null;   // the phone's VLC picture: the latest snapshot
  const el = st.mode && st.mode !== 'vlc' && st.mode !== 'whep' ? curVideo() : null;   // see picSample: never read the WebRTC element
  if (!el || !el.videoWidth) return null;
  try {
    const c = Object.assign(document.createElement('canvas'), { width: 192, height: Math.round(192 * el.videoHeight / el.videoWidth) || 108 });
    c.getContext('2d').drawImage(el, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.7);
  } catch { return null; }
}
function addEvent(sev, text, o = {}) {
  const ev = { t: new Date(), sev, text, thumb: o.thumb ? thumbnail() : null, file: o.file || null, rule: o.rule || null, clip: null };
  pro.events.push(ev); if (pro.events.length > 500) pro.events.shift();
  if (pro.events.length > 100) pro.events[pro.events.length - 101].thumb = null;   // pictures for the latest 100 events only (memory)
  if (!o.noLog && (sev === 'bad' || sev === 'warn')) log(text, sev === 'bad' ? 'err' : 'warn');
  if (sev === 'bad' || sev === 'warn') flashAlert(text, sev, o.rule);
  renderEvents();
  return ev;
}
const onceT = {};
function addEventOnce(key, ms, sev, text, cat) {
  if (cat && pro.cfg.rules[cat] === false) return;
  const now = performance.now(); if (now - (onceT[key] || -1e9) < ms) return;
  onceT[key] = now; addEvent(sev, text, { thumb: false });
}
// ============================================================ alerts over the video
// A new alert shows at the top of the video for 10 s. If its condition is still going after that, it moves to the
// bottom-left corner, where ongoing alerts stack (newest on top, figures kept current) until each one clears.
const FLASH_MS = 10000;
const flash = { items: [], timer: null, vlcShown: false, docked: new Map(),   // docked: rule id -> time it was raised
  mode: (() => { try { return localStorage.getItem('ss-flash') || 'always'; } catch { return 'always'; } })() };   // always | hidden | off
function eventsVisible() {
  const ev = document.querySelector('.card[data-sec="Events"]');
  return !!ev && !ev.classList.contains('collapsed') && ev.offsetParent !== null && !document.body.classList.contains('fs');
}
// Video view only: in the Data view the alerts stay in the panels (unless the video is shown alone with F11)
const flashAllowed = () => flash.mode !== 'off' && (!document.body.classList.contains('dash') || document.body.classList.contains('fs')) && !(flash.mode === 'hidden' && eventsVisible()) && !!st.mode && !st.userStopped;
function flashAlert(text, sev, rule) {
  if (!flashAllowed()) return;
  const now = Date.now();
  flash.items = [{ text, sev, t: now, rule: rule || null }, ...flash.items.filter(i => i.text !== text && (!rule || i.rule !== rule))].slice(0, 3);
  if (rule) flash.docked.delete(rule);
  renderFlash();
}
/** Once a second: banners older than 10 s leave the top; those whose alert is still active dock bottom-left. */
function flashTick() {
  const now = Date.now(), keep = [];
  for (const i of flash.items) {
    if (now - i.t < FLASH_MS) { keep.push(i); continue; }
    if (i.rule && pro.active[i.rule] && pro.active[i.rule].on) flash.docked.set(i.rule, i.t);
  }
  flash.items = keep;
  for (const id of [...flash.docked.keys()]) if (!(pro.active[id] && pro.active[id].on)) flash.docked.delete(id);
  if (!st.mode || st.userStopped) { flash.items = []; flash.docked.clear(); }
  renderFlash();
}
setInterval(flashTick, 1000);
const fmtClock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const AF_ICON = {
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"><path d="M12 3.2 22 20.5H2z"/><path d="M12 9.5v5"/><circle cx="12" cy="17.6" r=".6" fill="currentColor"/></svg>',
  bad: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"><path d="M8.2 2.8h7.6l5.4 5.4v7.6l-5.4 5.4H8.2l-5.4-5.4V8.2z"/><path d="M12 7.5v6"/><circle cx="12" cy="16.6" r=".6" fill="currentColor"/></svg>'
};
const AF_CAT = { video: 'Picture', audio: 'Audio', loudness: 'Loudness', network: 'Network', path: 'Network path', ts: 'Transport stream', captions: 'Captions', pc: 'This PC', ads: 'Ad marker', delivery: 'Delivery', quality: 'Quality', service: 'Service' };
function afCategory(i) {
  const r = i.rule && RULES.find(x => x.id === i.rule);
  return `${r && AF_CAT[r.cat] ? AF_CAT[r.cat] + ' · ' : ''}${i.sev === 'bad' ? 'Alert' : 'Warning'}`;
}
/** Removes an element after its leave animation (or at once without animation). */
function afLeave(el) {
  if (el.classList.contains('leaving')) return;
  el.classList.add('leaving');
  setTimeout(() => el.remove(), 380);
}
function renderFlash() {
  const stage = $('#stage');
  let box = $('#alertFlash'), dock = $('#alertDock');
  if (!box) {
    box = document.createElement('div'); box.id = 'alertFlash'; box.className = 'alert-flash'; box.title = 'Click to dismiss';
    box.onclick = () => { flash.items = []; renderFlash(); };
    stage.appendChild(box);
  }
  if (!dock) {
    dock = document.createElement('div'); dock.id = 'alertDock'; dock.className = 'alert-dock'; stage.appendChild(dock);
    // phones playing with VLC: the cards belong below the native video, not under it
    if (window.SS_MOBILE && typeof placeNativeOverlays === 'function') placeNativeOverlays(document.body.classList.contains('native-video'));
  }
  const show = flashAllowed();
  // top banners, also updated in place so the others don't replay their entrance when one leaves
  const items = show ? flash.items : [], keys = items.map(i => i.t + '|' + i.text);
  for (const el of [...box.children]) if (!keys.includes(el.dataset.k)) afLeave(el);
  items.forEach((i, idx) => {
    const k = keys[idx];
    let el = [...box.children].find(c => c.dataset.k === k && !c.classList.contains('leaving'));
    if (!el) {
      el = document.createElement('div'); el.dataset.k = k; el.className = 'af-item ' + i.sev;
      const left = Math.max(0, FLASH_MS - (Date.now() - i.t));
      el.style.setProperty('--af-ms', left + 'ms');
      el.innerHTML = `<div class="af-icon">${AF_ICON[i.sev] || AF_ICON.warn}</div><div class="af-body"><div class="af-cat">${esc(afCategory(i))}</div><div class="af-text">${esc(i.text)}</div></div><time>${fmtClock(i.t)}</time><div class="af-bar"></div>`;
    }
    const live = [...box.children].filter(c => !c.classList.contains('leaving'));
    if (live[idx] !== el) box.insertBefore(el, live[idx] || null);
  });
  box.classList.toggle('show', items.length > 0);
  // ongoing alerts, newest on top; text re-read from the rule so figures stay current. Items are updated in place
  // (rebuilding them every second replayed their entrance animation, which looked like flashing).
  const want = show ? [...flash.docked.entries()].sort((x, y) => y[1] - x[1]).map(([id]) => id).filter(id => RULES.some(r => r.id === id)) : [];
  for (const el of [...dock.children]) if (!want.includes(el.dataset.rule)) afLeave(el);
  want.forEach((id, idx) => {
    const r = RULES.find(x => x.id === id), since = (pro.active[id] && pro.active[id].since) || flash.docked.get(id);
    let el = dock.querySelector(`[data-rule="${id}"]:not(.leaving)`);
    if (!el) {
      el = document.createElement('div'); el.dataset.rule = id;
      el.innerHTML = `<span class="ad-icon">${AF_ICON[r.sev] || AF_ICON.warn}</span><span class="af-text"></span><time></time>`;
      el.title = 'Still active since ' + fmtClock(since);
    }
    const cls = 'ad-item ' + r.sev; if (!el.classList.contains('leaving') && el.className !== cls) el.className = cls;
    let text = ''; try { text = r.text(); } catch { }
    const tEl = el.children[1], dEl = el.children[2], dur = fmt.dur(Math.round((Date.now() - since) / 1000));
    if (tEl.textContent !== text) tEl.textContent = text;
    if (dEl.textContent !== dur) dEl.textContent = dur;
    const live = [...dock.children].filter(c => !c.classList.contains('leaving'));
    if (live[idx] !== el) dock.insertBefore(el, live[idx] || null);
  });
  dock.classList.toggle('show', want.length > 0);
}
/** Text for VLC's own on-screen display (the VLC picture is a native window above the page). */
function flashVlcText() {
  if (!flashAllowed()) return '';
  const top = flash.items.map(i => (i.sev === 'bad' ? 'ALERT: ' : 'Warning: ') + i.text);
  const ongoing = [...flash.docked.keys()].map(id => { const r = RULES.find(x => x.id === id); try { return r ? 'Ongoing: ' + r.text() : ''; } catch { return ''; } }).filter(Boolean);
  return [...top, ...ongoing].join('  |  ');
}

function clipSaved(file) {
  if (!file) return;
  toast('Clip saved (30 s before + 10 s after)', file);
  const dir = file.replace(/[\\/][^\\/]+$/, ''); pro.eventsDir = dir;
  const ev = pro.pendingClip; pro.pendingClip = null;
  if (ev) ev.clip = file; else addEvent('info', 'Clip saved', { file });
  renderEvents();
}
// icons and a category line for each event (shown by the Monitoring layout's Events timeline)
const EV_ICON = {
  bad: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"><path d="M8.2 2.8h7.6l5.4 5.4v7.6l-5.4 5.4H8.2l-5.4-5.4V8.2z"/><path d="M12 7.5v6"/><circle cx="12" cy="16.8" r=".7" fill="currentColor"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"><path d="M12 3.2 22 20.5H2z"/><path d="M12 9.5v5"/><circle cx="12" cy="17.6" r=".7" fill="currentColor"/></svg>',
  good: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linejoin="round" stroke-linecap="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M12 11v6"/><circle cx="12" cy="7.2" r=".8" fill="currentColor"/></svg>',
  clip: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l10.5-6.5z"/></svg>'
};
function evCategory(e, isClip) {
  const r = e.rule && RULES.find(x => x.id === e.rule), cat = r && AF_CAT[r.cat];
  const kind = isClip && e.sev === 'info' ? 'Clip' : { bad: 'Alert', warn: 'Warning', good: 'Cleared', info: 'Info' }[e.sev] || 'Event';
  return cat ? `${cat} · ${kind}` : kind;
}
function renderEvents() {
  const ol = $('#evList'); if (!ol) return;
  if (!pro.events.length) { ol.innerHTML = '<li class="ev-empty">No events yet. Alerts, format changes and clips appear here.</li>'; return; }
  const prev = renderEvents.top; renderEvents.top = pro.events[pro.events.length - 1];   // events newer than the last render get .ev-new
  const fresh = e => prev && e.t > prev.t;
  ol.innerHTML = pro.events.slice(-100).reverse().map((e, i) => {
    const isClip = !!e.clip || /\.ts$/i.test(e.file || ''), clip = e.clip || (isClip ? e.file : null);
    return `<li class="ev ${e.sev}${fresh(e) ? ' ev-new' : ''}${isClip ? ' has-clip' : ''}"><span class="ev-dot">${EV_ICON[isClip && e.sev === 'info' ? 'clip' : e.sev] || EV_ICON.info}</span>
      ${e.thumb ? `<img class="ev-thumb" src="${e.thumb}" alt="">` : ''}
      <div class="ev-body"><span class="ev-meta"><span class="ev-cat">${esc(evCategory(e, isClip))}</span><time data-t="${+e.t}" title="${e.t.toLocaleString()}">${e.t.toLocaleTimeString('en-GB')}</time><span class="ev-ago"></span></span> <span class="ev-text">${esc(e.text)}</span>
      ${clip ? `<button class="ev-clip" data-path="${esc(clip)}" title="Open the clip (30 s before + 10 s after)">${e.thumb ? `<img src="${e.thumb}" alt="">` : '<span class="ev-clip-blank"></span>'}<span class="ev-play"></span><span class="ev-cliplabel">Clip · 40 s</span></button>` : ''}
      ${e.clip ? `<button class="btn ghost small evopen ev-old" data-path="${esc(e.clip)}">clip</button>` : ''}
      ${e.file ? `<button class="btn ghost small evopen${isClip ? ' ev-old' : ''}" data-path="${esc(e.file)}">open</button>` : ''}</div></li>`;
  }).join('');
  ol.querySelectorAll('.evopen, .ev-clip').forEach(b => b.onclick = () => send({ type: 'openPath', path: b.dataset.path }));
  if (typeof monEvTick === 'function') monEvTick();
}
function renderActive() {
  const box = $('#evActive'); if (!box) return;
  const on = RULES.filter(r => pro.active[r.id] && pro.active[r.id].on);
  const html = on.map(r => `<span class="ev-pill ${r.sev}">${esc(r.text().split(' (')[0])}</span>`).join('');
  if (box.innerHTML !== html) box.innerHTML = html;
  document.body.classList.toggle('alarm', on.some(r => r.sev === 'bad'));
}

// ============================================================ render
function renderPro(s) {
  const pc = pro.pc;
  // This PC
  if (pc) {
    setRow('CPU (system / app)', `${Math.round(pc.cpuSystem)}% / ${pc.cpuApp.toFixed(1)}%  (${pc.cores} threads)`, level(pc.cpuSystem, 70, 90),
      'Whole-PC CPU use / StreamScope incl. its browser and FFmpeg processes');
    setRow('GPU (3D / decode)', pc.gpu3d == null ? 'n/a' : `${Math.round(pc.gpu3d)}% / ${pc.gpuDecode != null ? Math.round(pc.gpuDecode) + '%' : '—'}${pc.gpuApp != null ? ` · app ${Math.round(pc.gpuApp)}%` : ''}`,
      pc.gpu3d == null ? '' : level(Math.max(pc.gpu3d, pc.gpuDecode || 0), 75, 92), 'Busiest 3D engine / video decode engine (Windows GPU counters)');
    setRow('Memory', `${Math.round(pc.memLoad)}% of ${pc.memTotalGb.toFixed(0)} GB · app ${Math.round(pc.memAppMb)} MB`, level(pc.memLoad, 80, 92));
    setRow('Network adapter', pc.nicName ? `${pc.nicType} · ${pc.nicSpeedMbps ? (pc.nicSpeedMbps >= 1000 ? pc.nicSpeedMbps / 1000 + ' Gbps' : pc.nicSpeedMbps + ' Mbps') : '?'} link` : '—', '', pc.nicName || '');
    setRow('Adapter traffic', pc.nicRxMbps != null ? `${pc.nicRxMbps.toFixed(2)} Mbps in${s && s.netBps ? ` · stream ${(s.netBps / 1e6).toFixed(2)}` : ''}` : '—',
      pc.nicRxMbps != null && s && s.netBps && pc.nicRxMbps > 2.5 * s.netBps / 1e6 + 5 ? 'warn' : '', 'All traffic received by the adapter. Much more than the stream means other downloads share the connection.');
    setRow('Wi-Fi', pc.nicType !== 'Wi-Fi' ? 'not in use' : pc.wifiSignal != null ? `${pc.wifiSignal}%${pc.wifiRssi ? ' · ' + pc.wifiRssi + ' dBm' : ''}${pc.wifiRxRateMbps ? ' · ' + Math.round(pc.wifiRxRateMbps) + ' Mbps' : ''}${pc.wifiSsid ? ' · ' + pc.wifiSsid : ''}` : 'connected',
      pc.nicType !== 'Wi-Fi' ? 'good' : pc.wifiSignal == null ? '' : pc.wifiSignal >= 70 ? 'good' : pc.wifiSignal >= 45 ? 'warn' : 'bad');
    const ps = pro.perfState || {};
    setRow('Performance mode', `${ps.on ? 'On' : 'Off'}${ps.keepAwake !== false ? ' · keep awake' : ''}${ps.gpuPref ? ' · high-perf GPU' : ''}${pro.cfg.light ? ' · lightweight' : ''}`, ps.on ? 'good' : '');
    const netBad = metrics.loss60 > 1 || (s && s.srt && sum(pro.srtWin.slice(-10).map(x => x.pktDrop || 0)) > 0) || (s && s.ts && tsSum(10).ccErrors > 0);
    const pcBad = pc.cpuSystem > 90 || (pc.gpu3d != null && pc.gpu3d > 95) || pc.memLoad > 95;
    setRow('Bottleneck', pcBad ? 'This PC (CPU/GPU/memory near limit)' : netBad ? 'Network / source, not this PC' : (s && s.connected ? 'None: PC has headroom' : '—'),
      pcBad ? 'bad' : netBad ? 'warn' : s && s.connected ? 'good' : '');
  }
  const active = !!st.mode && !st.userStopped;
  const show = (n, on) => { const el = document.querySelector(`.card[data-sec="${n}"]`); if (el && el.hidden !== !on) el.hidden = !on; };
  show('SRT link', active && !!(s && s.srt));
  show('Transport stream', active && !!(s && s.ts));
  if (!s) return;

  // SRT link
  const r = s.srt;
  if (r) {
    const w = pro.srtWin, lost = sum(w.map(x => x.pktLoss || 0)), rec = sum(w.map(x => x.pktRetrans || 0)), drop60 = sum(w.map(x => x.pktDrop || 0));
    // the receiver reports "Connected" / "Disconnected" (compare without case: it used to stay red while connected)
    const srtUp = /^connected$/i.test(r.state || '');
    setRow('SRT state', r.state || '—', srtUp ? 'good' : 'bad');
    // round trip is only a problem relative to the latency, which must cover several retransmissions (SRT: >= 4x RTT)
    const ratio = r.msLatency && r.rttMs ? r.msLatency / Math.max(1, r.rttMs) : null;
    setRow('SRT round trip', fmt.ms(r.rttMs, 1), ratio == null ? '' : ratio >= 4 ? 'good' : ratio >= 2.5 ? 'warn' : 'bad',
      'Round trip to the sender. A long round trip is fine as long as the SRT latency is at least 4x it.');
    setRow('Link capacity (est.)', r.bandwidthMbps > 0 ? `${r.bandwidthMbps.toFixed(1)} Mbps` : '—', r.bandwidthMbps > 0 && s.netBps / 1e6 > 0.8 * r.bandwidthMbps ? 'warn' : '',
      'SRT\'s estimate of the path capacity (packet-pair probing)');
    setRow('Receive rate', `${(r.recvRateMbps || 0).toFixed(2)} Mbps`);
    setRow('Lost / recovered (60 s)', `${fmt.num(lost)} lost · ${fmt.num(rec)} resent`, lost === 0 ? 'good' : drop60 === 0 ? 'warn' : 'bad',
      'Packets missing on arrival, and retransmissions received. Loss that is recovered in time is invisible to the viewer.');
    setRow('Unrecoverable drops', `${fmt.num(drop60)} in 60 s · ${fmt.num(r.pktDropTotal)} total`, drop60 ? 'bad' : 'good', 'Packets that arrived too late to play even after retransmission: visible/audible damage. Raise SRT latency.');
    setRow('Late packets', fmt.num(sum(w.map(x => x.pktBelated || 0))) + ' in 60 s', sum(w.map(x => x.pktBelated || 0)) ? 'warn' : 'good');
    setRow('Receive buffer', `${r.msRcvBuf} ms · ${fmt.bytes(r.byteAvailRcvBuf)} free`);
    setRow('Negotiated latency', r.msLatency ? `${r.msLatency} ms${ratio != null ? ` (${ratio.toFixed(1)}× RTT)` : ''}${ratio != null && ratio < 4 ? ` · raise to ≥ ${Math.ceil(4 * r.rttMs / 100) * 100} ms` : ''}` : '—',
      ratio == null ? '' : ratio >= 4 ? 'good' : ratio >= 2.5 ? 'warn' : 'bad', 'SRT recommends latency ≥ 4× RTT. Set it in the SRT bar under the URL.');
    setRow('Decryption', r.pktUndecrypt ? `${r.pktUndecrypt} packets failed (wrong passphrase?)` : 'OK', r.pktUndecrypt ? 'bad' : 'good');
  }

  // TS / ETR 290
  const t = s.ts;
  if (t) {
    const w60 = tsSum(60);
    const row = (k, key, tip) => { const tot = t[key] || 0, d = w60[key] || 0; setRow(k, `${fmt.num(d)} in 60 s · ${fmt.num(tot)} total`, d ? 'bad' : 'good', tip); };   // coloured by the last 60 s only
    const p1 = w60.syncLoss + w60.syncByteErrors + w60.patErrors + w60.ccErrors + w60.pmtErrors + w60.pidErrors;
    setRow('TS analysis', `${fmt.num(t.packets)} packets · ${s.tsSource === 'output' ? 'FFmpeg output' : 'received stream'}${p1 ? ' · priority-1 errors' : ' · no priority-1 errors'}`, p1 ? 'bad' : 'good');
    setRow('1.1 Sync', `${fmt.num(w60.syncLoss)} losses · ${fmt.num(w60.syncByteErrors)} bad sync bytes (60 s)`, w60.syncLoss + w60.syncByteErrors ? 'bad' : 'good');
    row('1.3 PAT', 'patErrors', 'PAT missing for > 0.5 s, wrong table id or scrambled');
    row('1.4 Continuity', 'ccErrors', 'Continuity counter errors = lost or out-of-order TS packets');
    row('1.5 PMT', 'pmtErrors', 'PMT missing for > 0.5 s or broken');
    row('1.6 PID missing', 'pidErrors', 'An elementary stream from the PMT absent for > 5 s');
    row('2.1 Transport error', 'teiErrors', 'Transport error indicator set by the sender/modulator');
    row('2.2 CRC', 'crcErrors', 'PSI table CRC-32 errors');
    row('2.3 PCR repetition', 'pcrRepErrors', 'PCR gaps longer than 40 ms');
    row('PCR discontinuity', 'pcrDiscont', 'PCR jumps not flagged as discontinuities');
    row('PTS jumps', 'ptsJumps', 'Video timestamps going back more than 0.5 s or forward more than 3 s without a flagged discontinuity (players stall or skip)');
    // analysing FFmpeg's re-packaged output (HLS etc.): its PCR timing is FFmpeg's, not the source's, so show it uncoloured
    if (s.tsSource === 'output') for (const k of ['2.3 PCR repetition', 'PCR discontinuity']) { const dd = rowEls[k]; if (dd) { dd.className = ''; dd.title = 'Measured on FFmpeg\'s output, so it reflects StreamScope\'s re-packaging, not the source. Meaningful for SRT streams.'; } }
    setRow('PCR arrival jitter', t.pcrJitterMs != null ? `${t.pcrJitterMs} ms p-p` : '—', level(t.pcrJitterMs, 10, 40), 'Arrival time vs PCR (network jitter seen by the decoder)');
    setRow('Mux rate / null', `${t.totalMbps.toFixed(2)} Mbps · ${t.nullPct}% null`);
    const pids = (t.pids || []).filter(p => p.mbps > 0 || p.kind === 'video' || p.kind === 'audio').slice(0, 10)
      .map(p => `${p.pid} ${p.codec || p.kind}${p.mbps ? ' ' + p.mbps.toFixed(2) : ''}`).join(' · ');
    setRow('PIDs', pids || '—', '', (t.pids || []).map(p => `PID ${p.pid} (0x${p.pid.toString(16)}): ${p.kind} ${p.codec || ''} ${p.mbps} Mbps`).join('\n'));
  }

  // Encoding
  const fi = s.ffInfo, lvl = s.engine === 'hls' && hlsS.hls && hlsS.hls.levels ? hlsS.hls.levels[hlsS.hls.currentLevel] : null;
  let codec = '—', pix = '—', color = '—', hdr = '—', scan = '—';
  if (fi && fi.videoCodec) {
    codec = `${fi.videoCodec.toUpperCase()}${fi.videoProfile ? ' ' + fi.videoProfile : ''}`;
    pix = fi.pixFmt || '—';
    color = [fi.colorSpace, fi.colorPrimaries, fi.colorTransfer].filter(Boolean).join(' / ') + (fi.colorRange ? ` · ${fi.colorRange === 'tv' ? 'limited' : fi.colorRange === 'pc' ? 'full' : fi.colorRange} range` : '');
    hdr = fi.hdr || 'SDR';
    scan = fi.interlaced ? 'Interlaced' : fi.interlaced === false ? 'Progressive' : '—';
  } else if (lvl) {
    const bc = hlsS.hls.__ssCodecs || {};
    codec = decodeCodec(lvl.videoCodec || bc.video) || '—';
    if (!lvl.audioCodec && bc.audio) codec += ` · ${/^mp4a\.40\./i.test(bc.audio) ? 'AAC' : decodeCodec(bc.audio)}`;   // hls.js may relabel AAC-LC as HE-AAC for the browser
    const range = lvl.attrs && lvl.attrs['VIDEO-RANGE'];
    hdr = range === 'PQ' ? 'HDR10 / PQ' : range === 'HLG' ? 'HLG' : 'SDR';
    if (lvl.audioCodec) codec += ` · ${decodeCodec(lvl.audioCodec)}`;
  } else if (s.engine === 'whep' && rtc.vCodec) {
    codec = profileFromFmtp(rtc.vCodec.mimeType, rtc.vCodec.sdpFmtpLine);
  } else if (s.video && s.video.codec) codec = s.video.codec;
  setRow('Codec / profile / level', codec);
  setRow('Pixel format', pix);
  setRow('Color', color || '—', /bt2020/.test(color) ? 'warn' : '');
  setRow('HDR', hdr, hdr !== 'SDR' && hdr !== '—' ? 'warn' : '', 'HDR content looks washed out on SDR-only displays');
  setRow('Scan', scan);
  let gop = null;
  if (t && t.gopSeconds) gop = t.gopSeconds;
  else if (typeof Q !== 'undefined' && Q.seg.gop) gop = Q.seg.gop;   // browser HLS: from the segments' own keyframes (quality.js)
  else if (s.engine === 'whep' && pro.keyWin.length >= 2) gop = (pro.keyWin[pro.keyWin.length - 1] - pro.keyWin[0]) / 1000 / (pro.keyWin.length - 1);
  setRow('GOP (keyframe interval)', gop ? `${gop.toFixed(2)} s${s.video && s.video.fps ? ` (${Math.round(gop * s.video.fps)} frames)` : ''}` : '—',
    gop ? (gop <= 2.1 ? 'good' : gop <= 6 ? 'warn' : 'bad') : '', 'Long keyframe intervals slow down startup and recovery after errors. 1–2 s is typical for live.');
  setRow('Rate control', t && t.videoCv != null ? (t.videoCv < 0.12 ? `CBR-like (variation ${(t.videoCv * 100).toFixed(0)}%)` : `VBR (variation ${(t.videoCv * 100).toFixed(0)}%)`)
    : metrics.win.length >= 20 ? (metrics.cv < 0.15 ? `CBR-like (variation ${(metrics.cv * 100).toFixed(0)}%)` : `VBR (variation ${(metrics.cv * 100).toFixed(0)}%)`) : '—');
  setRow('A/V offset (mux)', t && t.avOffsetMs != null ? `${t.avOffsetMs > 0 ? '+' : ''}${t.avOffsetMs} ms` : '—', t && t.avOffsetMs != null ? level(Math.abs(t.avOffsetMs), 500, 1500) : '',
    'Audio PTS minus video PTS as multiplexed (positive = audio sent ahead of video). Large values mean big buffering at the encoder.');
  const sq = s.qp && s.qp.qp != null ? s.qp : null;   // read from the stream's slice headers (Options › PSNR estimate)
  setRow('Encoder QP', sq ? psnrQpText(sq) : s.engine === 'whep' && pro.rtcQp != null ? `${pro.rtcQp.toFixed(1)} avg${pro.rtcQp > 35 ? ' (heavily compressed)' : ''}` : !pro.cfg.psnr ? 'off (Options › PSNR estimate)' : 'n/a for this engine',
    sq ? (sq.scale === 'QP' ? level(sq.qp, 30, 38) : '') : s.engine === 'whep' && pro.rtcQp != null ? level(pro.rtcQp, 30, 38) : '',
    sq ? 'Quantiser per picture type, read from the slice headers: higher = coarser compression. H.264/HEVC QP runs 0–51 (each +6 doubles the step size); MPEG-2 shows its quantiser_scale (1–112).' : 'Average quantizer of decoded frames (lower = better quality)');
  setRow('Format changes', pro.formats.length ? `${pro.formats.length} · last ${pro.formats[pro.formats.length - 1].to}` : 'none', pro.formats.length ? 'warn' : 'good');

  // Picture
  if (st.mode === 'vlc' && !vlcFramesAvailable()) ['Picture checks', 'Black picture', 'Frozen picture', 'Blockiness', 'Sharpness', 'Brightness / contrast', 'Frame cadence', 'Presented FPS']
    .forEach((k, i) => setRow(k, i ? '—' : 'n/a with VLC (picture is drawn natively): use the FFmpeg or browser engine'));
  else if (st.mode === 'whep') {
    setRow('Picture checks', 'WebRTC: freezes from WebRTC statistics (picture analysis off to keep video displaying)');
    ['Black picture', 'Blockiness', 'Sharpness', 'Brightness / contrast'].forEach(k => setRow(k, '—'));
    setRow('Frozen picture', s.freezes ? `${s.freezes} freezes this session` : 'no', s.freezeDelta ? 'bad' : s.freezes ? 'warn' : 'good');
    const cd = cadence();
    setRow('Frame cadence', cd ? (cd.offPct < 3 ? `Even (${cd.fps.toFixed(2)} fps)` : `Uneven: ${cd.offPct.toFixed(0)}% off-cadence`) : 'measuring…', cd ? (cd.offPct < 3 ? 'good' : cd.offPct < 10 ? 'warn' : 'bad') : '');
    setRow('Presented FPS', (s.fpsShown || 0).toFixed(1));
  }
  else if (!pic.enabled) setRow('Picture checks', pro.cfg.light ? 'off (lightweight mode)' : pro.cfg.picture === false ? 'off' : '—');
  else {
    const snaps = st.mode === 'vlc';   // the phone's VLC player: one snapshot a second, no per-frame timing
    setRow('Picture checks', snaps ? 'Active (VLC snapshot every 3 s; blockiness and sharpness estimated)' : 'Active', 'good');
    setRow('Black picture', pic.blackSec > 0 ? `BLACK for ${pic.blackSec.toFixed(0)} s` : 'no', pic.blackSec >= 3 ? 'bad' : pic.blackSec > 0 ? 'warn' : 'good');
    setRow('Frozen picture', pic.frozenSec > 1 ? `no change for ${pic.frozenSec.toFixed(0)} s` : 'no', pic.frozenSec >= 4 ? 'bad' : pic.frozenSec > 1 ? 'warn' : 'good',
      'Decoder delivers frames but the picture is identical (frozen encoder/source, or a still slate)');
    const gfx = pic.blocky != null && pic.blocky > 4;   // hard edges on the grid itself: graphics / test pattern, not compression
    setRow('Blockiness', pic.blocky != null ? `${pic.blocky.toFixed(2)}${gfx ? ' (graphics / test pattern)' : pic.blocky > 1.6 ? ' (visible blocks)' : pic.blocky > 1.3 ? ' (some blocking)' : ' (clean)'}` : '—',
      pic.blocky == null || gfx ? '' : pic.blocky > 1.6 ? 'bad' : pic.blocky > 1.3 ? 'warn' : 'good', 'Edge strength on the 8-px coding grid vs elsewhere. 1.0 = no grid; higher = macroblocking from low bitrate or errors.');
    setRow('Sharpness', pic.sharp != null ? `${Math.round(pic.sharp)}${pic.sharp < 40 ? ' (soft / blurry)' : ''}` : '—', pic.sharp != null && pic.sharp < 40 ? 'warn' : '',
      'Laplacian variance of the center of the picture. Content-dependent: compare against the same feed over time.');
    setRow('Brightness / contrast', pic.mean != null ? `${Math.round(pic.mean)} / ${Math.round(pic.std)} (0–255)` : '—', pic.mean != null && (pic.mean > 235 || pic.std < 8) ? 'warn' : '');
    const cd = snaps ? null : cadence();
    setRow('Frame cadence', snaps ? 'n/a with VLC' : cd ? (cd.offPct < 3 ? `Even (${cd.fps.toFixed(2)} fps content)` : `Uneven: ${cd.offPct.toFixed(0)}% of frames off-cadence (judder)`) : 'measuring…',
      cd ? (cd.offPct < 3 ? 'good' : cd.offPct < 10 ? 'warn' : 'bad') : '', 'Spacing of presented frames (requestVideoFrameCallback). Uneven spacing is visible as judder.');
    setRow('Presented FPS', `${(s.fpsShown || 0).toFixed(1)}${cd && cd.skipped ? ` · ${cd.skipped} skipped by display` : ''}`);
  }

  // Audio compliance
  const ac = compliance();
  const tpNow = pa.tpNow.length ? dB(Math.max(...pa.tpNow)) : -Infinity;
  if (pro.cfg.light && !pa.tpNow.length) setRow('Compliance', 'true peak off (lightweight mode)');
  else setRow('Compliance', !audioStats.active() ? '—' : !ac.enough ? `${ac.spec.name}: measuring (needs 30 s)` : ac.pass ? `${ac.spec.name}: PASS` : `${ac.spec.name}: FAIL (${!ac.iOk ? 'loudness' : ''}${!ac.iOk && !ac.tpOk ? ' + ' : ''}${!ac.tpOk ? 'true peak' : ''})`,
    !audioStats.active() || !ac.enough ? '' : ac.pass ? 'good' : 'bad');
  setRow('True peak (max)', isFinite(ac.tpMax) ? `${ac.tpMax.toFixed(1)} dBTP (limit ${ac.spec.tp})` : '—', isFinite(ac.tpMax) ? (ac.tpOk ? 'good' : 'bad') : '');
  setRow('True peak (now)', isFinite(tpNow) ? `${tpNow.toFixed(1)} dBTP` : '—', isFinite(tpNow) ? (tpNow <= ac.spec.tp ? 'good' : 'warn') : '');
  setRow('Integrated vs target', isFinite(audioStats.integrated) ? `${audioStats.integrated.toFixed(1)} LUFS (${(audioStats.integrated - ac.spec.target) >= 0 ? '+' : ''}${(audioStats.integrated - ac.spec.target).toFixed(1)} LU)` : '—',
    isFinite(audioStats.integrated) && ac.enough ? (ac.iOk ? 'good' : 'bad') : '');
  const ch = channelReport();
  setRow('Channels', ch.text, ch.lvl);
  setRow('Polarity / phase', audioStats.corr == null ? '—' : pa.polBad >= 3 ? `Out of phase (corr ${audioStats.corr.toFixed(2)})` : audioStats.corr < 0 ? `Wide / partly out of phase (${audioStats.corr.toFixed(2)})` : `OK (${audioStats.corr.toFixed(2)})`,
    audioStats.corr == null ? '' : pa.polBad >= 3 ? 'bad' : audioStats.corr < 0 ? 'warn' : 'good', 'A negative correlation that persists usually means one channel\'s polarity is inverted (mono listeners lose audio).');
  setRow('Clicks / dropouts', `${fmt.num(pa.clicks)} clicks · ${fmt.num(pa.dropouts)} dropouts`, pa.dropouts ? 'bad' : pa.clicks ? 'warn' : 'good',
    'Clicks: sudden sample jumps. Dropouts: short runs of exact digital silence inside audio (lost packets / sync slips).');
  const dcMax = pa.dc.length ? Math.max(...pa.dc.map(Math.abs)) : null;
  setRow('DC offset', dcMax == null ? '—' : dcMax < 0.001 ? 'none' : `${dB(dcMax).toFixed(0)} dBFS`, dcMax == null ? '' : dcMax > 0.01 ? 'warn' : 'good');
}
setInterval(() => { if (!st.mode || st.userStopped) renderPro(null); }, 2000);

// ============================================================ CPU / GPU / RAM readout in the status bar
function renderPcMini(pc) {
  const el = $('#pcMini'); if (!el || !pc) return;
  el.hidden = false;
  const set = (k, text, v, warn, bad, tip) => {
    const s = el.querySelector(`[data-k="${k}"]`);
    if (s.textContent !== text) s.textContent = text;
    s.className = v == null ? '' : v >= bad ? 'bad' : v >= warn ? 'warn' : 'good';
    s.title = tip;
  };
  set('cpu', `CPU ${Math.round(pc.cpuSystem)}%`, pc.cpuSystem, 70, 90, `CPU: ${Math.round(pc.cpuSystem)}% whole PC · StreamScope ${pc.cpuApp.toFixed(1)}% · ${pc.cores} threads`);
  const g = pc.gpu3d == null ? null : Math.max(pc.gpu3d, pc.gpuDecode || 0);
  set('gpu', g == null ? 'GPU —' : `GPU ${Math.round(g)}%`, g, 75, 92,
    g == null ? 'GPU usage not available (Lightweight mode or no GPU counters)' : `GPU: 3D ${Math.round(pc.gpu3d)}% · video decode ${pc.gpuDecode != null ? Math.round(pc.gpuDecode) + '%' : '—'} · StreamScope ${pc.gpuApp != null ? Math.round(pc.gpuApp) + '%' : '—'}`);
  const usedGb = pc.memTotalGb * pc.memLoad / 100;
  set('ram', `RAM ${Math.round(pc.memLoad)}%`, pc.memLoad, 80, 92, `Memory: ${usedGb.toFixed(1)} of ${pc.memTotalGb.toFixed(0)} GB in use · StreamScope ${Math.round(pc.memAppMb)} MB`);
}
function showThisPc() {
  if (!document.body.classList.contains('dash')) document.querySelector('.tab[data-tab="stats"]').click();   // video view: Stats tab
  else document.body.classList.remove('drawer');                                                              // data view: card is on the wall
  const c = document.querySelector('.card[data-sec="This PC"]');
  if (c) { c.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); c.classList.add('flash'); setTimeout(() => c.classList.remove('flash'), 1200); }
}

// ============================================================ session report
function saveReport(open) {
  const html = buildReport();
  send({ type: 'saveText', prefix: 'report', text: html, ext: 'html', open: !!open });
  if (!host) { const wnd = window.open(); if (wnd) wnd.document.write(html); }
}

/** A print-ready HTML report of the session: verdict, summary, key figures, full-session timeline, details, events. */
function buildReport() {
  const ses = pro.session || { t0: Date.now(), health: new RunStat(), cpu: new RunStat(), tl: [], srtTot: {}, alerts: 0, url: st.url };
  const m = metrics, a = audioStats, ac = compliance(), ts = pro.tsPrev || null;
  const now = Date.now(), dur = (now - ses.t0) / 1000;
  const hs = ses.health && ses.health.n != null ? ses.health : new RunStat();
  const hAvg = hs.n ? Math.round(hs.avg) : null, hMin = hs.n ? hs.min : null;
  const evs = pro.events;
  const bad = evs.filter(e => e.sev === 'bad').length, warn = evs.filter(e => e.sev === 'warn').length;
  const name = sessName() || hostOf(ses.url || st.url || '') || 'Stream';
  const stream = (ses.url || st.url || '—').split('?')[0];
  const engine = engName(st.mode || (m.last && m.last.engine) || '—');
  const ver = (document.getElementById('appVer') && document.getElementById('appVer').textContent) || '';
  const dt = d => new Date(d).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const tm = d => new Date(d).toLocaleTimeString('en-GB');
  const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

  // ---- verdict
  let verdict = 'No data', vcls = 'na';
  if (hAvg != null) {
    if (hAvg >= 90 && !bad) { verdict = 'Excellent'; vcls = 'ok'; }
    else if (hAvg >= 75 && bad <= 2) { verdict = 'Good'; vcls = 'ok'; }
    else if (hAvg >= 55) { verdict = 'Needs attention'; vcls = 'warn'; }
    else { verdict = 'Poor'; vcls = 'bad'; }
  }
  // ---- executive summary (plain language from the data)
  const sents = [];
  if (hAvg != null) sents.push(`Over ${fmt.dur(dur)} of monitoring, stream health averaged <b>${hAvg}</b> (lowest ${hMin}), rated <b>${verdict.toLowerCase()}</b>.`);
  sents.push(m.stallCount ? `Playback stalled ${m.stallCount} time${m.stallCount > 1 ? 's' : ''} for ${fmt.dur(m.stallSec)} in total (${fmt.pct(m.rebufferPct, 2)} of the time).` : 'Playback never stalled.');
  if (m.last && m.last.video) sents.push(m.dropPct < 0.5 ? 'Dropped frames were negligible.' : `${fmt.pct(m.dropPct, 2)} of frames were dropped.`);
  sents.push(ses.alerts ? `${ses.alerts} alert${ses.alerts > 1 ? 's were' : ' was'} raised (${bad} critical, ${pl(warn, 'warning')} in the event log).` : 'No alerts were raised.');
  if (ac.enough) sents.push(ac.pass ? `Audio met ${ac.spec.name} (integrated ${a.integrated.toFixed(1)} LUFS, true peak ${isFinite(ac.tpMax) ? ac.tpMax.toFixed(1) : '—'} dBTP).`
    : `Audio did not meet ${ac.spec.name}: ${!ac.iOk ? `loudness ${a.integrated.toFixed(1)} LUFS vs target ${ac.spec.target}` : ''}${!ac.iOk && !ac.tpOk ? ' and ' : ''}${!ac.tpOk ? `true peak ${ac.tpMax.toFixed(1)} dBTP over ${ac.spec.tp}` : ''}.`);
  if (m.reconnects) sents.push(`The stream reconnected ${m.reconnects} time${m.reconnects > 1 ? 's' : ''}.`);

  // ---- status helpers
  const S = (ok, w) => ok == null ? 'na' : ok ? 'ok' : (w ? 'warn' : 'bad');
  const row = (k, v, status = '', note = '') => `<tr><th>${esc(k)}</th><td><span class="dot ${status}"></span>${esc(v)}${note ? `<div class="note">${esc(note)}</div>` : ''}</td></tr>`;
  const section = (title, rows) => rows.trim() ? `<section class="block"><h3>${esc(title)}</h3><table class="spec">${rows}</table></section>` : '';
  const kpi = (label, value, sub, status) => `<div class="kpi ${status || ''}"><div class="kl">${esc(label)}</div><div class="kv">${esc(value)}</div><div class="ks">${esc(sub || '')}</div></div>`;

  // ---- timeline SVG (whole session)
  const tl = (ses.tl || []).filter(p => p[0] >= ses.t0);
  let timeline = '<p class="muted">Not enough data for a timeline yet.</p>';
  if (tl.length > 5) {
    const W = 900, H = 170, L = 38, R = 70, T = 10, B = 24, pw = W - L - R, ph = H - T - B, t0 = tl[0][0], t1 = Math.max(tl[tl.length - 1][0], t0 + 1000);
    const step = Math.max(1, Math.ceil(tl.length / 600)), pts = [];
    for (let i = 0; i < tl.length; i += step) { const chunk = tl.slice(i, i + step); const hv = chunk.map(c => c[1]).filter(v => v != null), bv = chunk.map(c => c[2]).filter(v => v != null);
      pts.push([chunk[0][0], hv.length ? Math.min(...hv) : null, bv.length ? sum(bv) / bv.length : null]); }
    const maxB = Math.max(1, ...pts.map(p => p[2] || 0)) * 1.15;
    const X = t => L + (t - t0) / (t1 - t0) * pw, YH = v => T + ph - v / 100 * ph, YB = v => T + ph - v / maxB * ph;
    const path = (sel, Y) => { let d = '', pen = false; for (const p of pts) { const v = sel(p); if (v == null) { pen = false; continue; } d += `${pen ? 'L' : 'M'}${X(p[0]).toFixed(1)},${Y(v).toFixed(1)}`; pen = true; } return d; };
    const hPath = path(p => p[1], YH), bPath = path(p => p[2], YB);
    const marks = evs.filter(e => (e.sev === 'bad' || e.sev === 'warn') && e.t.getTime() >= t0).map(e => `<line x1="${X(e.t.getTime()).toFixed(1)}" x2="${X(e.t.getTime()).toFixed(1)}" y1="${T}" y2="${T + ph}" class="${e.sev === 'bad' ? 'mk-bad' : 'mk-warn'}"><title>${esc(tm(e.t))} ${esc(e.text)}</title></line>`).join('');
    const grid = [0, 25, 50, 75, 100].map(v => `<line x1="${L}" x2="${L + pw}" y1="${YH(v)}" y2="${YH(v)}" class="grid"/><text x="${L - 6}" y="${YH(v) + 3}" class="ax" text-anchor="end">${v}</text>`).join('');
    const bLab = [0, .5, 1].map(f => `<text x="${L + pw + 6}" y="${YB(maxB / 1.15 * f) + 3}" class="ax">${fmt.bps(maxB / 1.15 * f).replace(' ', ' ')}</text>`).join('');
    const xLab = [0, .25, .5, .75, 1].map(f => `<text x="${L + f * pw}" y="${H - 6}" class="ax" text-anchor="${f === 0 ? 'start' : f === 1 ? 'end' : 'middle'}">${tm(t0 + f * (t1 - t0))}</text>`).join('');
    timeline = `<svg viewBox="0 0 ${W} ${H}" class="tl" role="img" aria-label="Health and bitrate over the session">${grid}${marks}
      <path d="${bPath}" class="bps"/><path d="${hPath}" class="hl"/>${bLab}${xLab}</svg>
      <div class="legend"><span class="lg hl"></span>Health (0–100) <span class="lg bps"></span>Bitrate <span class="lg mk"></span>Alerts</div>`;
  }

  // ---- detail sections
  const v = m.last && m.last.video, au = m.last && m.last.audio;
  const video = [
    row('Engine', engine),
    v ? row('Picture', `${v.w}×${v.h}${v.fps ? ' · ' + (+v.fps).toFixed(2) + ' fps' : ''}${v.codec ? ' · ' + v.codec : ''}`) : '',
    row('Startup time', m.startup != null ? m.startup.toFixed(2) + ' s' : '—', m.startup == null ? '' : S(m.startup < 3, m.startup < 6)),
    v ? row('Dropped frames', `${fmt.pct(m.dropPct, 2)} (${fmt.num(m.dropped)} frames)`, S(m.dropPct < 0.5, m.dropPct < 2)) : '',
    row('Stalls', `${m.stallCount} · ${fmt.dur(m.stallSec)}`, S(m.stallCount === 0, m.rebufferPct < 1)),
    row('Rebuffer ratio', fmt.pct(m.rebufferPct, 2), S(m.rebufferPct < 0.5, m.rebufferPct < 2)),
    row('Reconnects', String(m.reconnects), S(m.reconnects === 0, m.reconnects < 3)),
    row('Format changes', String(pro.formats.length), S(pro.formats.length === 0, true)),
    pic.enabled && pic.blocky != null ? row('Blockiness (last)', pic.blocky.toFixed(2), S(pic.blocky <= 1.3, pic.blocky <= 1.6)) : ''
  ].join('');
  const net = [
    row('Average bitrate', fmt.bps(m.sessionAvg)), row('Peak bitrate', fmt.bps(m.peakBps)),
    row('Bitrate stability (CV)', m.win.length >= 5 ? (m.cv * 100).toFixed(0) + '%' : '—', m.win.length >= 5 ? S(m.cv < 0.25, m.cv < 0.5) : ''),
    row('Data received', fmt.bytes(m.totalBytes)),
    m.last && m.last.rttMs != null ? row('Round-trip time (last)', fmt.ms(m.last.rttMs, 1), S(m.last.rttMs < 80, m.last.rttMs < 200)) : '',
    m.loss60 != null ? row('Packet loss (last 60 s)', fmt.pct(m.loss60, 2), S(m.loss60 < 0.5, m.loss60 < 2)) : ''
  ].join('');
  const audio = au || isFinite(a.integrated) ? [
    row('Integrated loudness', isFinite(a.integrated) ? `${a.integrated.toFixed(1)} LUFS` : '—', isFinite(a.integrated) && ac.enough ? S(ac.iOk) : '', `Target ${ac.spec.target} ±${ac.spec.tol} (${ac.spec.name})`),
    row('Loudness range (LRA)', a.lra != null ? a.lra.toFixed(1) + ' LU' : '—'),
    row('True peak (max)', isFinite(ac.tpMax) ? `${ac.tpMax.toFixed(1)} dBTP` : '—', isFinite(ac.tpMax) ? S(ac.tpOk) : '', `Limit ${ac.spec.tp} dBTP`),
    row('Compliance', ac.enough ? (ac.pass ? 'PASS' : 'FAIL') : 'Not enough audio measured', ac.enough ? S(ac.pass) : ''),
    row('Clipping events', String(a.clipEvents), S(!a.clipEvents, a.clipEvents < 3)),
    row('Silence', `${a.silenceEvents} event${a.silenceEvents === 1 ? '' : 's'} · ${a.silentTotal.toFixed(0)} s`, S(!a.silenceEvents, true)),
    row('Clicks / dropouts', `${pa.clicks} / ${pa.dropouts}`, S(!pa.dropouts && pa.clicks < 5, !pa.dropouts)),
    row('Channels', channelReport().text, channelReport().lvl === 'bad' ? 'bad' : channelReport().lvl === 'good' ? 'ok' : '')
  ].join('') : '';
  const capRows = captions.present ? [
    row('Captions', 'Present', 'ok'), row('Coverage (5 min)', captions.coverage() != null ? captions.coverage().toFixed(0) + '%' : '—'),
    row('Longest gap', fmt.dur(captions.longestGap), S(captions.longestGap < (st.settings.captionGapS || 30), true)),
    row('Gap alerts', String(captions.gapEvents), S(!captions.gapEvents, true))
  ].join('') : '';
  const tsRows = ts ? TS_KEYS.map(k => row(TS_NAMES[k], fmt.num(ts[k] || 0), S(!(ts[k] > 0), k.startsWith('pcr')))).join('') + row('Keyframe interval (GOP)', ts.gopSeconds ? ts.gopSeconds + ' s' : '—') : '';
  const srtLast = pro.srtWin.length ? pro.srtWin[pro.srtWin.length - 1] : null;
  const srtRows = srtLast ? [
    row('Round-trip time (last)', fmt.ms(srtLast.rttMs, 1)), row('Negotiated latency', (srtLast.msLatency || '—') + ' ms', srtLast.msLatency && srtLast.rttMs ? S(srtLast.msLatency >= 4 * srtLast.rttMs, srtLast.msLatency >= 2.5 * srtLast.rttMs) : ''),
    row('Packets lost (recovered by resending)', fmt.num(ses.srtTot.lost || 0)), row('Retransmitted', fmt.num(ses.srtTot.retrans || 0)),
    row('Unrecoverable drops', fmt.num(ses.srtTot.drop || 0), S(!ses.srtTot.drop))
  ].join('') : '';
  const pcRows = pro.pc ? [
    row('CPU (average / peak)', ses.cpu.n ? `${Math.round(ses.cpu.avg)}% / ${Math.round(ses.cpu.max)}%` : '—', ses.cpu.n ? S(ses.cpu.max < 85, ses.cpu.max < 95) : ''),
    row('Memory in use', `${Math.round(pro.pc.memLoad)}% of ${pro.pc.memTotalGb.toFixed(0)} GB`),
    row('Network', `${pro.pc.nicType || '—'}${pro.pc.nicSpeedMbps ? ' · ' + pro.pc.nicSpeedMbps + ' Mbps link' : ''}${pro.pc.wifiSignal != null ? ' · Wi-Fi ' + pro.pc.wifiSignal + '%' : ''}`),
    row('Performance mode', pro.cfg.perf ? 'On' : 'Off')
  ].join('') : '';
  const adRows = typeof meta !== 'undefined' && (meta.scte || meta.id3) ? [
    row('SCTE-35 markers', String(meta.scte)), row('ID3 tags', fmt.num(meta.id3)),
    meta.encLag != null ? row('Behind encoder clock', meta.encLag.toFixed(1) + ' s') : ''
  ].join('') : '';

  const thumb = thumbnail();
  const charts = ['#chNet', '#chFps', '#chRtt', '#chLoud'].map(id => { const c = document.querySelector(id + ' canvas'); try { return c && c.width ? `<figure><img src="${c.toDataURL('image/png')}" alt=""><figcaption>${esc(document.querySelector(id + ' .chart-title').textContent)}</figcaption></figure>` : ''; } catch { return ''; } }).join('');
  const evRows = evs.slice().reverse().map(e => `<tr class="${e.sev}"><td class="t">${tm(e.t)}</td><td><span class="chip ${e.sev}">${e.sev === 'bad' ? 'Critical' : e.sev === 'warn' ? 'Warning' : e.sev === 'good' ? 'Cleared' : 'Info'}</span></td>
    <td>${esc(e.text)}${e.clip ? `<div class="note">Clip: ${esc(e.clip.split(/[\\/]/).pop())}</div>` : ''}</td><td class="th">${e.thumb ? `<img src="${e.thumb}" alt="">` : ''}</td></tr>`).join('');

  const css = `
:root{--ink:#16202c;--muted:#5d6876;--line:#e3e7ec;--soft:#f5f7fa;--navy:#14284b;--accent:#1f6feb;--ok:#13804a;--warn:#b26a00;--bad:#c4302b}
*{box-sizing:border-box}body{margin:0;background:#eef1f5;color:var(--ink);font:14px/1.5 "Segoe UI",system-ui,-apple-system,sans-serif}
.page{max-width:980px;margin:24px auto;background:#fff;box-shadow:0 2px 16px rgba(20,32,43,.08);border-radius:6px;overflow:hidden}
header{background:var(--navy);color:#fff;padding:26px 36px 22px;display:grid;grid-template-columns:1fr auto;gap:18px;align-items:start}
.eyebrow{font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#a9bbdc;margin-bottom:6px}
h1{font-size:26px;line-height:1.2;margin:0 0 12px;font-weight:600;text-wrap:balance}
.meta{display:grid;grid-template-columns:auto 1fr;gap:3px 14px;font-size:12.5px;color:#d5dff0}.meta b{color:#fff;font-weight:600;word-break:break-all}
.verdict{text-align:center;border-radius:8px;padding:12px 18px;min-width:170px;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.18)}
.verdict .vl{font-size:11px;letter-spacing:.14em;text-transform:uppercase;color:#a9bbdc}.verdict .vv{font-size:22px;font-weight:700;margin:2px 0}
.verdict .vs{font-size:12px;color:#d5dff0}.verdict.ok .vv{color:#6fe3a2}.verdict.warn .vv{color:#ffc65a}.verdict.bad .vv{color:#ff8a80}
main{padding:28px 36px 12px}h2{font-size:13px;letter-spacing:.14em;text-transform:uppercase;color:var(--navy);margin:30px 0 12px;padding-bottom:6px;border-bottom:2px solid var(--navy)}
h2:first-child{margin-top:0}.appendix{margin-top:34px}.summary{font-size:15px;line-height:1.65;max-width:78ch;margin:0}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:10px}.kpi{border:1px solid var(--line);border-top:3px solid var(--accent);border-radius:6px;padding:10px 12px;background:#fff}
.kpi.ok{border-top-color:var(--ok)}.kpi.warn{border-top-color:var(--warn)}.kpi.bad{border-top-color:var(--bad)}
.kl{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted)}.kv{font-size:21px;font-weight:600;font-variant-numeric:tabular-nums;margin-top:2px}.ks{font-size:12px;color:var(--muted)}
.tl{width:100%;height:auto;display:block}.tl .grid{stroke:#edf0f3}.tl .ax{font-size:10px;fill:#7a8592;font-family:inherit}.tl .hl{fill:none;stroke:var(--accent);stroke-width:2}
.tl .bps{fill:none;stroke:#9aa6b4;stroke-width:1.2;stroke-dasharray:3 2}.tl .mk-bad{stroke:var(--bad);stroke-width:1.5;opacity:.75}.tl .mk-warn{stroke:var(--warn);stroke-width:1;opacity:.6}
.legend{font-size:12px;color:var(--muted);display:flex;gap:14px;align-items:center;margin-top:4px}.lg{display:inline-block;width:18px;height:3px;margin-right:4px;vertical-align:middle}
.lg.hl{background:var(--accent)}.lg.bps{background:repeating-linear-gradient(90deg,#9aa6b4 0 3px,transparent 3px 5px)}.lg.mk{width:3px;height:12px;background:var(--bad)}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:18px 26px}.block h3{font-size:14px;margin:0 0 6px;color:var(--ink)}
.spec{width:100%;border-collapse:collapse;font-size:13px}.spec th{text-align:left;font-weight:400;color:var(--muted);padding:6px 10px 6px 0;width:46%;vertical-align:top;border-bottom:1px solid var(--line)}
.spec td{padding:6px 0;border-bottom:1px solid var(--line);font-variant-numeric:tabular-nums}.note{font-size:11.5px;color:var(--muted)}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:7px;background:transparent;vertical-align:1px}.dot.ok{background:var(--ok)}.dot.warn{background:var(--warn)}.dot.bad{background:var(--bad)}
.picture{display:grid;grid-template-columns:1.1fr 1fr;gap:20px;align-items:start}.picture img{width:100%;border-radius:6px;border:1px solid var(--line)}
figure{margin:0}figure img{width:100%;border:1px solid var(--line);border-radius:4px}figcaption{font-size:11.5px;color:var(--muted);margin-top:2px}.charts{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.events{width:100%;border-collapse:collapse;font-size:13px}.events th{text-align:left;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);font-weight:600;padding:6px 8px;border-bottom:2px solid var(--line)}
.events td{padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}.events td.t{white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--muted)}.events td.th img{width:96px;border-radius:3px;display:block}
.chip{display:inline-block;font-size:11px;font-weight:600;padding:1px 8px;border-radius:999px;background:#eef1f5;color:var(--muted);white-space:nowrap}
.chip.bad{background:#fde8e7;color:var(--bad)}.chip.warn{background:#fff3df;color:var(--warn)}.chip.good{background:#e3f5ec;color:var(--ok)}
.muted{color:var(--muted)}footer{display:flex;justify-content:space-between;gap:12px;padding:14px 36px 22px;color:var(--muted);font-size:12px;border-top:1px solid var(--line);margin-top:20px}
@media (max-width:760px){header,.cols,.picture,.charts{grid-template-columns:1fr}.kpis{grid-template-columns:1fr 1fr}main,header,footer{padding-left:18px;padding-right:18px}}
@page{size:auto;margin:14mm}
@media print{body{background:#fff}.page{box-shadow:none;margin:0;max-width:none;border-radius:0}header{-webkit-print-color-adjust:exact;print-color-adjust:exact}
  h2{break-after:avoid}.block,.kpi,figure,tr{break-inside:avoid}.appendix{break-before:page}.kpi,.chip,.dot{-webkit-print-color-adjust:exact;print-color-adjust:exact}}`;

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(name)} · Stream report · ${esc(new Date(ses.t0).toLocaleDateString())}</title><style>${css}</style></head><body><div class="page">
<header><div><div class="eyebrow">StreamScope · Stream quality report</div><h1>${esc(name)}</h1>
<div class="meta"><span>Stream</span><b>${esc(stream)}</b><span>Engine</span><b>${esc(engine)}</b><span>Monitored</span><b>${esc(dt(ses.t0))} – ${esc(tm(now))} (${fmt.dur(dur)})</b>${typeof ua !== 'undefined' && ua.computer ? `<span>Computer</span><b>${esc(ua.computer)}</b>` : ''}</div></div>
<div class="verdict ${vcls}"><div class="vl">Overall</div><div class="vv">${esc(verdict)}</div><div class="vs">${hAvg != null ? `Health ${hAvg} average` : 'No playback measured'}</div></div></header>
<main>
<h2>Summary</h2><p class="summary">${sents.join(' ')}</p>
<h2>Key figures</h2><div class="kpis">
${kpi('Health', hAvg != null ? String(hAvg) : '—', hMin != null ? `lowest ${hMin}` : '', hAvg == null ? '' : S(hAvg >= 85, hAvg >= 60))}
${kpi('Average bitrate', fmt.bps(m.sessionAvg), `peak ${fmt.bps(m.peakBps)}`)}
${kpi('Dropped frames', m.last && m.last.video ? fmt.pct(m.dropPct, 2) : '—', m.last && m.last.video ? `${fmt.num(m.dropped)} frames` : 'no video', m.last && m.last.video ? S(m.dropPct < 0.5, m.dropPct < 2) : '')}
${kpi('Stalls', String(m.stallCount), fmt.dur(m.stallSec) + ' total', S(m.stallCount === 0, m.rebufferPct < 1))}
${kpi('Alerts', String(ses.alerts || 0), `${bad} critical · ${pl(warn, 'warning')}`, S(!ses.alerts, !bad))}
${kpi('Reconnects', String(m.reconnects), 'automatic', S(!m.reconnects, m.reconnects < 3))}
${kpi('Loudness', isFinite(a.integrated) ? a.integrated.toFixed(1) + ' LUFS' : '—', `target ${ac.spec.target}`, isFinite(a.integrated) && ac.enough ? S(ac.iOk) : '')}
${kpi('Audio compliance', ac.enough ? (ac.pass ? 'Pass' : 'Fail') : '—', ac.spec.name, ac.enough ? S(ac.pass) : '')}
</div>
<h2>Session timeline</h2>${timeline}
<h2>Details</h2><div class="cols">
${section('Video & playback', video)}${section('Network', net)}${section('Audio', audio)}${section('Captions', capRows)}
${section('Transport stream (ETR 290)', tsRows)}${section('SRT link', srtRows)}${section('Ad markers & metadata', adRows)}${section('Monitoring PC', pcRows)}
</div>
${thumb ? `<h2>Picture</h2><div class="picture"><img src="${thumb}" alt="Last frame"><p class="muted">Frame captured when the report was made${v ? ` (${v.w}×${v.h})` : ''}.</p></div>` : ''}
<h2>Event log</h2>${evRows ? `<table class="events"><thead><tr><th>Time</th><th>Type</th><th>Event</th><th></th></tr></thead><tbody>${evRows}</tbody></table>` : '<p class="muted">No events were recorded.</p>'}
${charts ? `<div class="appendix"><h2>Appendix · last 2 minutes</h2><div class="charts">${charts}</div></div>` : ''}
</main>
<footer><span>Generated by StreamScope ${esc(ver)} · by StreamingIdiot</span><span>${esc(dt(now))}</span></footer>
</div></body></html>`;
}

// ============================================================ toast: confirms saves, with a button to show the file
/** Result of a memory check from the host (at start, from the button, or when the low-memory alert fires). */
function showMemCheck(r, startup) {
  if (!r) return;
  pro.mem = { ...r, t: Date.now() };
  const btn = $('#btnMemCheck'); if (btn) btn.textContent = 'Check memory';
  const size = mb => mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : Math.round(mb) + ' MB';
  setRow('Memory check', `${r.low ? 'Low' : 'OK'}: ${r.availGb.toFixed(1)} GB of ${Math.round(r.totalGb)} GB free (${Math.round(r.availPct)}%) · checked ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
    r.low ? 'bad' : 'good', 'Available memory when last checked. Closing programs you don\'t need is what frees memory.');
  const ol = $('#memTop');
  if (ol) ol.innerHTML = (r.top || []).map(a => `<li><span>${esc(a.name)}${a.count > 1 ? ` <span class="muted">×${a.count}</span>` : ''}${a.ours && !/StreamScope/.test(a.name) ? ' <span class="muted">(StreamScope)</span>' : ''}</span><b>${size(a.mb)}</b></li>`).join('');
  if (r.low && startup) toast(`Memory is low: ${r.availGb.toFixed(1)} GB free. See This PC → Memory check for the programs using the most.`, null, true);
}

function toast(text, file, bad) {
  let box = $('#toasts');
  if (!box) { box = document.createElement('div'); box.id = 'toasts'; box.className = 'toasts'; document.body.appendChild(box); }
  const t = document.createElement('div');
  t.className = 'toast' + (bad ? ' bad' : '');
  t.innerHTML = `<span>${esc(text)}</span>${file ? `<button class="btn small">Show</button>` : ''}`;
  if (file) { t.title = file; t.querySelector('button').onclick = () => send({ type: 'openPath', path: file }); }
  box.appendChild(t);
  setTimeout(() => t.classList.add('out'), 4500);
  setTimeout(() => t.remove(), 5000);
}

// Control bar "Report": save + open the HTML session report; right-click copies the text summary.
$('#btnCopy').onclick = () => { saveReport(true); if (!host) toast('Session report opened in a new tab'); };
$('#btnCopy').oncontextmenu = e => { e.preventDefault(); send({ type: 'clipboard', text: report() }); log('Text report copied to clipboard'); toast('Text summary copied to the clipboard'); };

// ============================================================ start
buildProCards();
$('#pcMini').onclick = () => { if (typeof mv !== 'undefined' && mv.open) mvToggle(false); showThisPc(); };
buildProOptions();
applyLight();
if (document.body.classList.contains('dash')) applyLayout();
proSendPerf();
// light mode reaches the worklet once the audio graph exists
const _ensure = ensureAudioGraph;
ensureAudioGraph = function () { const p = _ensure(); Promise.resolve(p).then(applyLight); return p; };
