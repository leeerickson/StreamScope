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
  rules: { video: true, audio: true, loudness: true, network: true, ts: true, captions: true, pc: true, ads: true }
};
const pro = {
  cfg: (() => { try { const c = JSON.parse(localStorage.getItem('ss-pro') || '{}'); return { ...PRO_DEFAULTS, ...c, rules: { ...PRO_DEFAULTS.rules, ...(c.rules || {}) } }; } catch { return { ...PRO_DEFAULTS }; } })(),
  pc: null, perfState: null, last: null,
  srtWin: [], tsPrev: null, tsWin: [], formats: [], fmtKey: '', rtcPrev: null, keyWin: [],
  session: null, events: [], active: {}, lastNotify: {}
};
function proSave() { try { localStorage.setItem('ss-pro', JSON.stringify(pro.cfg)); } catch { } }
function proSendPerf() { send({ type: 'perf', on: !!pro.cfg.perf, keepAwake: pro.cfg.keepAwake !== false, srtStats: pro.cfg.srtStats !== false, light: !!pro.cfg.light }); }

const sessName = () => ((st.settings && st.settings.sessionName) || '').trim();
const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const round = (v, d = 0) => v == null || !isFinite(v) ? null : +v.toFixed(d);
const sum = a => a.reduce((x, y) => x + y, 0);

// ============================================================ extra stats cards
const PRO_SECTIONS = [
  ['This PC', ['CPU (system / app)', 'GPU (3D / decode)', 'Memory', 'Network adapter', 'Adapter traffic', 'Wi-Fi', 'Performance mode', 'Bottleneck']],
  ['SRT link', ['SRT state', 'SRT round trip', 'Link capacity (est.)', 'Receive rate', 'Lost / recovered (60 s)', 'Unrecoverable drops', 'Late packets', 'Receive buffer', 'Negotiated latency', 'Decryption']],
  ['Transport stream', ['TS analysis', '1.1 Sync', '1.3 PAT', '1.4 Continuity', '1.5 PMT', '1.6 PID missing', '2.1 Transport error', '2.2 CRC', '2.3 PCR repetition', 'PCR discontinuity', 'PCR arrival jitter', 'Mux rate / null', 'PIDs']],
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
    if (t === 'Audio compliance') $('#pane-audio').insertBefore(sec, $('#audioRows').closest('.card'));
    else pane.appendChild(sec);
    sec.querySelectorAll('dd').forEach(dd => rowEls[dd.dataset.k] = dd);
  }
  // goniometer + spectrum
  const sc = document.createElement('section');
  sc.className = 'card scope-card'; sc.dataset.sec = 'Scope';
  sc.innerHTML = `<h3>Phase scope &amp; spectrum</h3><div class="scope-row"><canvas id="gonio" class="gonio" title="Goniometer: vertical = mono (L+R), horizontal = side (L−R). A vertical line is mono; a horizontal line means L and R are out of phase."></canvas><canvas id="spectrum" class="spectrum" title="Spectrum of the L+R signal, 20 Hz – 20 kHz"></canvas></div>`;
  $('#pane-audio').insertBefore(sc, $('#audioRows').closest('.card'));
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
      ['network', 'Network / SRT drops'], ['ts', 'Transport stream errors'], ['captions', 'Captions missing'], ['pc', 'PC overloaded / weak Wi-Fi'], ['ads', 'Ad markers (SCTE-35) in Events']]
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
    case 'sysStats': pro.pc = m.pc; pro.perfState = m.perf; if (pro.session) pro.session.cpu.push(m.pc.cpuSystem || 0); renderPcMini(m.pc); break;
    case 'clipSaved': clipSaved(m.file); break;
    case 'fileSaved':
      if (m.prefix === 'report') { addEvent('info', 'Session report saved', { file: m.file }); toast('Session report saved', m.file); }
      else toast(m.prefix === 'snapshot' ? 'Snapshot saved' : m.prefix === 'captions' ? 'Caption transcript saved' : 'File saved', m.file);
      break;
    case 'log': if (m.kind === 'err' && /^(saveText|snapshot|saveClip|csvStart|pickFolder|openPath):/.test(m.msg || '')) toast('Could not save: ' + m.msg.replace(/^\w+: /, ''), null, true); break;
    case 'csvStatus': if (m.file) toast(m.on ? 'Recording stats to CSV' : 'CSV saved', m.file); break;
  }
});

// ============================================================ hooks into app.js
const _ingest = ingest;
ingest = function (s) { _ingest(s); proTick(s); };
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
    ['This PC', 'SRT link', 'Transport stream', 'Encoding', 'Picture', 'Audio compliance', 'Scope']
      .forEach(n => moveTo(document.querySelector(`.card[data-sec="${n}"]`), $('#slotCards')));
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
  Object.assign(pro, { srtWin: [], tsPrev: null, tsWin: [], formats: [], fmtKey: '', rtcPrev: null, keyWin: [], events: [], active: {}, lastNotify: {} });
  pro.session = { t0: Date.now(), url: $('#url').value.trim(), health: [], bps: [], cpu: [], tsTot: {}, srtTot: { lost: 0, retrans: 0, drop: 0 }, alerts: 0 };
  picReset();
  renderEvents();
}

function proTick(s) {
  pro.last = s;
  const ses = pro.session;
  if (ses && s.connected) { ses.health.push(metrics.score); ses.bps.push(s.netBps || 0); }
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
  evaluateAlerts(s);
  renderPro(s);
}
const TS_NAMES = { syncLoss: '1.1 TS sync loss', syncByteErrors: '1.2 Sync byte errors', patErrors: '1.3 PAT errors', ccErrors: '1.4 Continuity errors', pmtErrors: '1.5 PMT errors',
  pidErrors: '1.6 PID missing', teiErrors: '2.1 Transport errors', crcErrors: '2.2 CRC errors', pcrRepErrors: '2.3 PCR repetition', pcrDiscont: 'PCR discontinuities' };
const TS_KEYS = ['syncLoss', 'syncByteErrors', 'patErrors', 'ccErrors', 'pmtErrors', 'pidErrors', 'teiErrors', 'crcErrors', 'pcrRepErrors', 'pcrDiscont'];

/** Resolution / frame-rate / codec changes in the stream. */
function trackFormat(s) {
  const v = s.video;
  if (!v || !v.w) return;
  const fps = v.fps ? Math.round(v.fps * 100) / 100 : null;
  const key = `${v.w}x${v.h}@${fps || '?'} ${v.codec || ''}`;
  if (key === pro.fmtKey) return;
  if (pro.fmtKey) {
    pro.formats.push({ t: Date.now(), from: pro.fmtKey, to: key });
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
  Object.assign(pic, { prev: null, blackSec: 0, frozenSec: 0, blackEvents: 0, frozenEvents: 0, blocky: null, sharp: null, mean: null, std: null, lastT: performance.now() });
  pic.rvfc = { gen: pic.rvfc.gen + 1, dts: [], skipped: 0, frames: 0, last: null, el: null };
}
// Frames are fetched with createImageBitmap, scaled down on the GPU and delivered asynchronously, so the
// UI thread never waits for a full-size frame to be copied back from the video decoder.
async function picSample() {
  // Never read pixels from the WebRTC element: copying frames out of a hardware-decoded WebRTC video can make
  // WebView2 stop displaying it (audio keeps playing). WebRTC freezes come from its own statistics instead.
  const el = st.mode && !st.userStopped && st.mode !== 'vlc' && st.mode !== 'whep' ? curVideo() : null;
  pic.enabled = !!el && pro.cfg.picture !== false && !pro.cfg.light;
  if (!pic.enabled || !el.videoWidth || el.readyState < 2 || el.paused || pic.busy) { pic.lastT = performance.now(); return; }
  pic.busy = true;
  let small, crop;
  try {
    const sx = Math.max(0, Math.floor((el.videoWidth / 2 - 64) / 16) * 16), sy = Math.max(0, Math.floor((el.videoHeight / 2 - 64) / 16) * 16);
    [small, crop] = await Promise.all([
      createImageBitmap(el, { resizeWidth: 160, resizeHeight: 90, resizeQuality: 'low' }),
      createImageBitmap(el, sx, sy, Math.min(128, el.videoWidth), Math.min(128, el.videoHeight))
    ]);
  } catch { pic.busy = false; return; }
  pic.busy = false;
  if (!pic.c) {
    pic.c = Object.assign(document.createElement('canvas'), { width: 160, height: 90 });
    pic.x = pic.c.getContext('2d', { willReadFrequently: true });
    pic.cc = Object.assign(document.createElement('canvas'), { width: 128, height: 128 });
    pic.cx = pic.cc.getContext('2d', { willReadFrequently: true });
  }
  const now = performance.now(), dt = Math.min(3, (now - pic.lastT) / 1000); pic.lastT = now;
  let d;
  try { pic.x.drawImage(small, 0, 0); d = pic.x.getImageData(0, 0, 160, 90).data; } catch { return; } finally { small.close(); }
  const n = 160 * 90, Y = new Float32Array(n);
  let s = 0, s2 = 0;
  for (let i = 0, j = 0; i < n; i++, j += 4) { const y = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2]; Y[i] = y; s += y; s2 += y * y; }
  const mean = s / n, std = Math.sqrt(Math.max(0, s2 / n - mean * mean));
  let diff = null;
  if (pic.prev) { let a = 0; for (let i = 0; i < n; i++) a += Math.abs(Y[i] - pic.prev[i]); diff = a / n; }
  pic.prev = Y; pic.mean = mean; pic.std = std; pic.diff = diff;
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
  if (b.scope) pa.scope = b.scope;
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
let specSmooth = null;
let scopeT = 0;
function drawScope(now) {
  requestAnimationFrame(drawScope);
  if (now - scopeT < 50) return;   // 20 fps is plenty for a scope
  scopeT = now;
  const gc = $('#gonio');
  if (!gc || pro.cfg.light || document.hidden || sizeOf(gc).w === 0) return;
  const sc = pa.scope, live = audioStats.active() && st.mode && !st.userStopped, css = cssColors();
  const g = fitCanvas(gc);
  if (g) {
    const { x, w, h } = g, cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2 - 6;
    x.drawImage(layer('gonio', w, h, '', y => {
      y.strokeStyle = css.grid; y.lineWidth = 1;
      y.beginPath(); y.moveTo(cx, cy - R); y.lineTo(cx, cy + R); y.moveTo(cx - R, cy); y.lineTo(cx + R, cy);
      y.moveTo(cx - R * 0.7, cy - R * 0.7); y.lineTo(cx + R * 0.7, cy + R * 0.7); y.moveTo(cx + R * 0.7, cy - R * 0.7); y.lineTo(cx - R * 0.7, cy + R * 0.7); y.stroke();
      y.fillStyle = css.muted; y.font = '10px ' + css.font; y.textAlign = 'center';
      y.fillText('M', cx, cy - R + 10); y.fillText('S', cx + R - 6, cy - 4); y.fillText('L', cx - R * 0.7 - 6, cy - R * 0.7 + 4); y.fillText('R', cx + R * 0.7 + 6, cy - R * 0.7 + 4);
    }), 0, 0, w, h);
    if (sc && live) {
      x.fillStyle = css.good; x.globalAlpha = 0.55;
      for (let i = 0; i < sc.l.length; i++) {
        const l = sc.l[i], r = sc.r[i];
        const px = cx + (r - l) * 0.7071 * R, py = cy - (l + r) * 0.7071 * R;
        x.fillRect(px, py, 1.5, 1.5);
      }
      x.globalAlpha = 1;
    }

  }
  const sp = fitCanvas($('#spectrum'));
  if (sp && sc && live) {
    const { x, w, h } = sp, rate = audioStats.rate || 48000;
    const mono = sc.l.map((v, i) => (v + sc.r[i]) * 0.5 * hann[i]);
    const mag = fftMag(mono);
    if (!specSmooth || specSmooth.length !== mag.length) specSmooth = mag.map(() => 0);
    const bars = Math.max(16, Math.min(64, Math.floor(w / 6))), fMin = 20, fMax = Math.min(20000, rate / 2);
    const top = 4, bottom = 14, H = h - top - bottom;
    x.drawImage(layer('spectrum', w, h, fMax, y => {
      y.fillStyle = css.muted; y.font = '9px ' + css.font; y.textAlign = 'center';
      [100, 1000, 10000].forEach(f => { const px = Math.log(f / fMin) / Math.log(fMax / fMin) * w; y.fillText(f >= 1000 ? f / 1000 + 'k' : f, px, h - 3); });
    }), 0, 0, w, h);
    for (let b = 0; b < bars; b++) {
      const f1 = fMin * Math.pow(fMax / fMin, b / bars), f2 = fMin * Math.pow(fMax / fMin, (b + 1) / bars);
      const k1 = Math.max(1, Math.floor(f1 / rate * FFT_N)), k2 = Math.max(k1, Math.ceil(f2 / rate * FFT_N));
      let m = 0; for (let k = k1; k <= k2 && k < mag.length; k++) m = Math.max(m, mag[k]);
      specSmooth[b] = Math.max(m, (specSmooth[b] || 0) * 0.85);
      const db = dB(specSmooth[b]), lv = Math.max(0, Math.min(1, (db + 90) / 90));
      const bw = w / bars;
      x.fillStyle = db > -6 ? css.critical : db > -20 ? css.warning : css.good;
      x.fillRect(b * bw + 1, top + H - lv * H, Math.max(1, bw - 2), lv * H);
    }
  }
}
requestAnimationFrame(drawScope);

// ============================================================ alerts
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
  { id: 'srtdrop', cat: 'network', sev: 'bad', onset: 0, text: () => `SRT unrecoverable packet drops (${sum(pro.srtWin.slice(-10).map(x => x.pktDrop || 0))} in 10 s)`, test: s => s.srt && sum(pro.srtWin.slice(-10).map(x => x.pktDrop || 0)) > 0 },
  { id: 'ts', cat: 'ts', sev: 'warn', onset: 0, text: () => { const t = tsSum(10); return `Transport stream errors: ${t.ccErrors} continuity, ${t.patErrors + t.pmtErrors} PAT/PMT, ${t.syncLoss} sync in 10 s`; },
    test: s => { if (!s.ts) return false; const t = tsSum(10); return t.ccErrors + t.patErrors + t.pmtErrors + t.syncLoss + t.teiErrors > 0; } },
  { id: 'captions', cat: 'captions', sev: 'warn', onset: 0, text: () => 'Captions missing while audio is present', test: () => captions.gapAlert() },
  { id: 'cpu', cat: 'pc', sev: 'warn', onset: 10, text: () => `PC overloaded (CPU ${Math.round(pro.pc.cpuSystem)}%)`, test: () => pro.pc && pro.pc.cpuSystem > 92 },
  { id: 'wifi', cat: 'pc', sev: 'warn', onset: 10, text: () => `Weak Wi-Fi signal (${pro.pc.wifiSignal}%)`, test: () => pro.pc && pro.pc.wifiSignal != null && pro.pc.wifiSignal < 35 },
  { id: 'health', cat: 'video', sev: 'bad', onset: 10, text: () => `Stream health low (${metrics.score})`, test: () => metrics.score != null && metrics.score < 45 }
];
function tsSum(n) { const o = {}; for (const k of TS_KEYS) o[k] = sum(pro.tsWin.slice(-n).map(d => d[k] || 0)); return o; }

function evaluateAlerts(s) {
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
  pro.session && pro.session.alerts++;
  const ev = addEvent(r.sev, text, { thumb: true, rule: r.id });
  const now = Date.now();
  if (now - (pro.lastNotify[r.id] || 0) > 60000) {
    pro.lastNotify[r.id] = now;
    if (pro.cfg.notify) send({ type: 'notify', title: `StreamScope: ${r.sev === 'bad' ? 'ALERT' : 'Warning'}`, text: `${text} — ${sessName() ? sessName() + ' · ' : ''}${hostOf(st.url)}`, level: r.sev === 'bad' ? 'err' : 'warn' });
    if (pro.cfg.sound) alarm(r.sev);
    if (pro.cfg.webhook) send({ type: 'webhook', url: pro.cfg.webhook, payload: {
      app: 'StreamScope', event: 'alert', session: sessName() || null, rule: r.id, severity: r.sev === 'bad' ? 'critical' : 'warning', text,
      stream: (st.url || '').split('?')[0], engine: st.mode, health: metrics.score, time: new Date().toISOString() } });
    if (pro.cfg.autoClip && st.mode === 'ffmpeg') { pro.pendingClip = ev; send({ type: 'saveClip', id: 'main', reason: r.id }); }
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
  if (sev === 'bad' || sev === 'warn') log(text, sev === 'bad' ? 'err' : 'warn');
  renderEvents();
  return ev;
}
const onceT = {};
function addEventOnce(key, ms, sev, text, cat) {
  if (cat && pro.cfg.rules[cat] === false) return;
  const now = performance.now(); if (now - (onceT[key] || -1e9) < ms) return;
  onceT[key] = now; addEvent(sev, text, { thumb: false });
}
function clipSaved(file) {
  toast('Clip saved (30 s before + 10 s after)', file);
  const dir = file.replace(/[\\/][^\\/]+$/, ''); pro.eventsDir = dir;
  const ev = pro.pendingClip; pro.pendingClip = null;
  if (ev) ev.clip = file; else addEvent('info', 'Clip saved', { file });
  renderEvents();
}
function renderEvents() {
  const ol = $('#evList'); if (!ol) return;
  if (!pro.events.length) { ol.innerHTML = '<li class="ev-empty">No events yet. Alerts, format changes and clips appear here.</li>'; return; }
  ol.innerHTML = pro.events.slice(-100).reverse().map((e, i) => `<li class="ev ${e.sev}">
      ${e.thumb ? `<img src="${e.thumb}" alt="">` : ''}
      <div><time>${e.t.toLocaleTimeString('en-GB')}</time> ${esc(e.text)}
      ${e.clip ? `<button class="btn ghost small evopen" data-path="${esc(e.clip)}">clip</button>` : ''}
      ${e.file ? `<button class="btn ghost small evopen" data-path="${esc(e.file)}">open</button>` : ''}</div></li>`).join('');
  ol.querySelectorAll('.evopen').forEach(b => b.onclick = () => send({ type: 'openPath', path: b.dataset.path }));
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
  const show = (n, on) => { const el = document.querySelector(`.card[data-sec="${n}"]`); if (el) el.hidden = !on; };
  show('SRT link', active && !!(s && s.srt));
  show('Transport stream', active && !!(s && s.ts));
  if (!s) return;

  // SRT link
  const r = s.srt;
  if (r) {
    const w = pro.srtWin, lost = sum(w.map(x => x.pktLoss || 0)), rec = sum(w.map(x => x.pktRetrans || 0)), drop60 = sum(w.map(x => x.pktDrop || 0));
    setRow('SRT state', r.state || '—', r.state === 'connected' ? 'good' : 'bad');
    setRow('SRT round trip', fmt.ms(r.rttMs, 1), level(r.rttMs, 80, 200));
    setRow('Link capacity (est.)', r.bandwidthMbps > 0 ? `${r.bandwidthMbps.toFixed(1)} Mbps` : '—', r.bandwidthMbps > 0 && s.netBps / 1e6 > 0.8 * r.bandwidthMbps ? 'warn' : '',
      'SRT\'s estimate of the path capacity (packet-pair probing)');
    setRow('Receive rate', `${(r.recvRateMbps || 0).toFixed(2)} Mbps`);
    setRow('Lost / recovered (60 s)', `${fmt.num(lost)} lost · ${fmt.num(rec)} resent`, lost === 0 ? 'good' : drop60 === 0 ? 'warn' : 'bad',
      'Packets missing on arrival, and retransmissions received. Loss that is recovered in time is invisible to the viewer.');
    setRow('Unrecoverable drops', `${fmt.num(drop60)} in 60 s · ${fmt.num(r.pktDropTotal)} total`, drop60 ? 'bad' : 'good', 'Packets that arrived too late to play even after retransmission: visible/audible damage. Raise SRT latency.');
    setRow('Late packets', fmt.num(sum(w.map(x => x.pktBelated || 0))) + ' in 60 s', sum(w.map(x => x.pktBelated || 0)) ? 'warn' : 'good');
    setRow('Receive buffer', `${r.msRcvBuf} ms · ${fmt.bytes(r.byteAvailRcvBuf)} free`);
    setRow('Negotiated latency', r.msLatency ? `${r.msLatency} ms${r.rttMs ? ` (${(r.msLatency / Math.max(1, r.rttMs)).toFixed(1)}× RTT)` : ''}` : '—',
      r.msLatency && r.rttMs ? (r.msLatency >= 4 * r.rttMs ? 'good' : r.msLatency >= 2.5 * r.rttMs ? 'warn' : 'bad') : '', 'SRT recommends latency ≥ 4× RTT');
    setRow('Decryption', r.pktUndecrypt ? `${r.pktUndecrypt} packets failed (wrong passphrase?)` : 'OK', r.pktUndecrypt ? 'bad' : 'good');
  }

  // TS / ETR 290
  const t = s.ts;
  if (t) {
    const w60 = tsSum(60);
    const row = (k, key, tip) => { const tot = t[key] || 0, d = w60[key] || 0; setRow(k, `${fmt.num(d)} in 60 s · ${fmt.num(tot)} total`, d ? 'bad' : tot ? 'warn' : 'good', tip); };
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
  else if (s.engine === 'whep' && pro.keyWin.length >= 2) gop = (pro.keyWin[pro.keyWin.length - 1] - pro.keyWin[0]) / 1000 / (pro.keyWin.length - 1);
  setRow('GOP (keyframe interval)', gop ? `${gop.toFixed(2)} s${s.video && s.video.fps ? ` (${Math.round(gop * s.video.fps)} frames)` : ''}` : '—',
    gop ? (gop <= 2.1 ? 'good' : gop <= 6 ? 'warn' : 'bad') : '', 'Long keyframe intervals slow down startup and recovery after errors. 1–2 s is typical for live.');
  setRow('Rate control', t && t.videoCv != null ? (t.videoCv < 0.12 ? `CBR-like (variation ${(t.videoCv * 100).toFixed(0)}%)` : `VBR (variation ${(t.videoCv * 100).toFixed(0)}%)`)
    : metrics.win.length >= 20 ? (metrics.cv < 0.15 ? `CBR-like (variation ${(metrics.cv * 100).toFixed(0)}%)` : `VBR (variation ${(metrics.cv * 100).toFixed(0)}%)`) : '—');
  setRow('A/V offset (mux)', t && t.avOffsetMs != null ? `${t.avOffsetMs > 0 ? '+' : ''}${t.avOffsetMs} ms` : '—', t && t.avOffsetMs != null ? level(Math.abs(t.avOffsetMs), 500, 1500) : '',
    'Audio PTS minus video PTS as multiplexed (positive = audio sent ahead of video). Large values mean big buffering at the encoder.');
  setRow('Encoder QP', s.engine === 'whep' && pro.rtcQp != null ? `${pro.rtcQp.toFixed(1)} avg${pro.rtcQp > 35 ? ' (heavily compressed)' : ''}` : 'n/a for this engine',
    s.engine === 'whep' && pro.rtcQp != null ? level(pro.rtcQp, 30, 38) : '', 'Average quantizer of decoded frames (lower = better quality)');
  setRow('Format changes', pro.formats.length ? `${pro.formats.length} · last ${pro.formats[pro.formats.length - 1].to}` : 'none', pro.formats.length ? 'warn' : 'good');

  // Picture
  if (st.mode === 'vlc') ['Picture checks', 'Black picture', 'Frozen picture', 'Blockiness', 'Sharpness', 'Brightness / contrast', 'Frame cadence', 'Presented FPS']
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
    setRow('Picture checks', 'Active', 'good');
    setRow('Black picture', pic.blackSec > 0 ? `BLACK for ${pic.blackSec.toFixed(0)} s` : 'no', pic.blackSec >= 3 ? 'bad' : pic.blackSec > 0 ? 'warn' : 'good');
    setRow('Frozen picture', pic.frozenSec > 1 ? `no change for ${pic.frozenSec.toFixed(0)} s` : 'no', pic.frozenSec >= 4 ? 'bad' : pic.frozenSec > 1 ? 'warn' : 'good',
      'Decoder delivers frames but the picture is identical (frozen encoder/source, or a still slate)');
    const gfx = pic.blocky != null && pic.blocky > 4;   // hard edges on the grid itself: graphics / test pattern, not compression
    setRow('Blockiness', pic.blocky != null ? `${pic.blocky.toFixed(2)}${gfx ? ' (graphics / test pattern)' : pic.blocky > 1.6 ? ' (visible blocks)' : pic.blocky > 1.3 ? ' (some blocking)' : ' (clean)'}` : '—',
      pic.blocky == null || gfx ? '' : pic.blocky > 1.6 ? 'bad' : pic.blocky > 1.3 ? 'warn' : 'good', 'Edge strength on the 8-px coding grid vs elsewhere. 1.0 = no grid; higher = macroblocking from low bitrate or errors.');
    setRow('Sharpness', pic.sharp != null ? `${Math.round(pic.sharp)}${pic.sharp < 40 ? ' (soft / blurry)' : ''}` : '—', pic.sharp != null && pic.sharp < 40 ? 'warn' : '',
      'Laplacian variance of the center of the picture. Content-dependent: compare against the same feed over time.');
    setRow('Brightness / contrast', pic.mean != null ? `${Math.round(pic.mean)} / ${Math.round(pic.std)} (0–255)` : '—', pic.mean != null && (pic.mean > 235 || pic.std < 8) ? 'warn' : '');
    const cd = cadence();
    setRow('Frame cadence', cd ? (cd.offPct < 3 ? `Even (${cd.fps.toFixed(2)} fps content)` : `Uneven: ${cd.offPct.toFixed(0)}% of frames off-cadence (judder)`) : 'measuring…',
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
  const ses = pro.session || { t0: Date.now(), health: [], bps: [], cpu: [], srtTot: {}, alerts: 0, url: st.url };
  const m = metrics, a = audioStats, ac = compliance(), w60 = pro.tsPrev || {};
  const dur = (Date.now() - ses.t0) / 1000;
  const hs = ses.health.filter(v => v != null);
  const row = (k, v, cls = '') => `<tr><th>${esc(k)}</th><td class="${cls}">${esc(v)}</td></tr>`;
  const charts = ['#chNet', '#chFps', '#chRtt', '#chLoud', '#chHealth'].map(id => { const c = document.querySelector(id + ' canvas'); try { return c && c.width ? `<figure><img src="${c.toDataURL('image/png')}"><figcaption>${esc(document.querySelector(id + ' .chart-title').textContent)}</figcaption></figure>` : ''; } catch { return ''; } }).join('');
  const thumb = thumbnail();
  const evs = pro.events.map(e => `<tr class="${e.sev}"><td>${e.t.toLocaleTimeString('en-GB')}</td><td>${e.thumb ? `<img src="${e.thumb}">` : ''}</td><td>${esc(e.text)}${e.clip ? `<br><small>clip: ${esc(e.clip)}</small>` : ''}</td></tr>`).join('');
  const cls = ok => ok ? 'good' : 'bad';
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(sessName() || 'StreamScope report')} ${new Date(ses.t0).toLocaleString()}</title>
<style>body{font:14px/1.45 system-ui,Segoe UI,sans-serif;margin:24px auto;max-width:1100px;color:#1d1d1f;padding:0 16px}h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px;border-bottom:1px solid #ddd;padding-bottom:4px}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:5px 8px;border-bottom:1px solid #eee;vertical-align:top}th{width:260px;color:#555;font-weight:500}
.good{color:#0a7a2f}.bad{color:#c62828;font-weight:600}.warn{color:#a15c00}tr.bad td{background:#fff1f1}tr.warn td{background:#fff9ec}img{max-width:192px;border-radius:4px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:24px}figure{margin:0}figure img{max-width:100%;border:1px solid #eee}figcaption{color:#666;font-size:12px}.muted{color:#777}
@media (max-width:700px){.grid{grid-template-columns:1fr}th{width:auto}}</style></head><body>
<h1>${sessName() ? esc(sessName()) + ' — ' : ''}StreamScope session report</h1><div class="muted">${esc(new Date(ses.t0).toLocaleString())} · ${fmt.dur(dur)} · ${esc((ses.url || '').split('?')[0])}</div>
<div class="grid"><div><h2>Summary</h2><table>
${sessName() ? row('Session', sessName()) : ''}
${row('Engine', engName(st.mode || (m.last && m.last.engine) || '—'))}
${row('Health (average / lowest)', hs.length ? `${Math.round(sum(hs) / hs.length)} / ${Math.min(...hs)}` : '—', hs.length ? cls(Math.min(...hs) >= 60) : '')}
${row('Bitrate (average / peak)', `${fmt.bps(m.sessionAvg)} / ${fmt.bps(m.peakBps)}`)}
${row('Dropped frames', `${fmt.pct(m.dropPct, 2)} (${fmt.num(m.dropped)})`, cls(m.dropPct < 1))}
${row('Stalls', `${m.stallCount} · ${fmt.dur(m.stallSec)} (${fmt.pct(m.rebufferPct, 2)})`, cls(m.stallCount === 0))}
${row('Reconnects', String(m.reconnects))}
${row('Alerts', String(ses.alerts || 0), cls(!ses.alerts))}
${row('Format changes', String(pro.formats.length))}
</table></div><div>${thumb ? `<h2>Picture</h2><img src="${thumb}" style="max-width:100%">` : ''}</div></div>
<h2>Audio</h2><table>
${row('Integrated loudness', isFinite(a.integrated) ? `${a.integrated.toFixed(1)} LUFS (target ${ac.spec.target}, ${ac.spec.name})` : '—', isFinite(a.integrated) ? cls(ac.iOk) : '')}
${row('Loudness range (LRA)', a.lra != null ? a.lra.toFixed(1) + ' LU' : '—')}
${row('True peak (max)', isFinite(ac.tpMax) ? `${ac.tpMax.toFixed(1)} dBTP (limit ${ac.spec.tp})` : '—', isFinite(ac.tpMax) ? cls(ac.tpOk) : '')}
${row('Compliance', ac.enough ? (ac.pass ? 'PASS' : 'FAIL') : 'not enough audio measured', ac.enough ? cls(ac.pass) : '')}
${row('Clipping events', String(a.clipEvents), cls(!a.clipEvents))}
${row('Silence events', `${a.silenceEvents} (${a.silentTotal.toFixed(0)} s silent)`, cls(!a.silenceEvents))}
${row('Clicks / dropouts', `${pa.clicks} / ${pa.dropouts}`, cls(!pa.dropouts))}
${row('Channels', channelReport().text)}
</table>
${pro.tsPrev ? `<h2>Transport stream (ETR 290)</h2><table>${TS_KEYS.map(k => row(TS_NAMES[k], fmt.num(w60[k] || 0), cls(!(w60[k] > 0)))).join('')}${row('GOP', w60.gopSeconds ? w60.gopSeconds + ' s' : '—')}</table>` : ''}
${ses.srtTot && ses.srtTot.lost != null && pro.srtWin.length ? `<h2>SRT link</h2><table>${row('Packets lost (before retransmission)', fmt.num(ses.srtTot.lost))}${row('Retransmitted', fmt.num(ses.srtTot.retrans))}${row('Unrecoverable drops', fmt.num(ses.srtTot.drop), cls(!ses.srtTot.drop))}${row('Last RTT', fmt.ms(pro.srtWin[pro.srtWin.length - 1].rttMs, 1))}${row('Latency', (pro.srtWin[pro.srtWin.length - 1].msLatency || '—') + ' ms')}</table>` : ''}
${pro.pc ? `<h2>This PC</h2><table>${row('CPU (average / peak)', ses.cpu.length ? `${Math.round(sum(ses.cpu) / ses.cpu.length)}% / ${Math.round(Math.max(...ses.cpu))}%` : '—')}${row('Network', `${pro.pc.nicType || '—'} ${pro.pc.nicSpeedMbps ? pro.pc.nicSpeedMbps + ' Mbps' : ''}${pro.pc.wifiSignal != null ? ' · Wi-Fi ' + pro.pc.wifiSignal + '%' : ''}`)}${row('Performance mode', pro.cfg.perf ? 'on' : 'off')}</table>` : ''}
<h2>Graphs (last 2 minutes)</h2><div class="grid">${charts}</div>
<h2>Events</h2><table>${evs || '<tr><td>No events</td></tr>'}</table>
<p class="muted">Generated by StreamScope ${new Date().toLocaleString()}</p></body></html>`;
  send({ type: 'saveText', prefix: 'report', text: html, ext: 'html', open: !!open });
  if (!host) { const wnd = window.open(); if (wnd) wnd.document.write(html); }
}

// ============================================================ toast: confirms saves, with a button to show the file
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
