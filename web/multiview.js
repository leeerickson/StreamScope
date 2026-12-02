'use strict';
// Multiview: watch up to 9 streams side by side, each with live bitrate / fps / drops, an audio meter, loudness and
// alarms (no signal, stalled, black, frozen, silent) that also go to notifications / alarm sound / webhook.
// Tiles use FFmpeg (as the main player does), WebRTC uses WHEP; HLS falls back to hls.js if FFmpeg can't open it.
// Tiles reconnect by themselves. Layouts (tile count + streams) can be saved by name. The main player keeps running underneath.

const mv = { open: false, tiles: [], ctx: null, listen: -1, count: 4,
  urls: (() => { try { return JSON.parse(localStorage.getItem('ss-mv') || '[]'); } catch { return []; } })() };
const mvSave = () => { try { localStorage.setItem('ss-mv', JSON.stringify(mv.tiles.map(t => t.input.value.trim()))); } catch { } };

function mvBuild() {
  const btn = document.createElement('button');
  btn.id = 'btnMulti'; btn.className = 'btn ghost'; btn.textContent = 'Multiview'; setIcon(btn, 'layout-grid'); btn.title = 'Watch up to 9 streams side by side';
  $('#btnLayout').before(btn);
  btn.onclick = () => mvToggle();

  const wrap = document.createElement('section');
  wrap.id = 'multiview'; wrap.className = 'multiview'; wrap.hidden = true;
  wrap.innerHTML = `<div class="mv-bar"><span class="mv-title">Multiview</span>
      <label>Tiles <select id="mvCount" class="optsel small"><option value="2">2</option><option value="3">3</option><option value="4">4</option><option value="6">6</option><option value="9">9</option></select></label>
      <label>Layout <select id="mvLayoutSel" class="optsel small"><option value="">—</option></select></label>
      <button id="mvSaveLayout" class="btn ghost small" title="Save the tile count and streams under a name">Save as…</button>
      <button id="mvDelLayout" class="btn ghost small" title="Delete the selected layout">Delete</button>
      <button id="mvPlayAll" class="btn small">Play all</button><button id="mvStopAll" class="btn ghost small">Stop all</button>
      <span class="spacer"></span><span class="muted mv-hint">Click the speaker to listen to a tile · the arrows open it in the main player</span>
      <button id="mvClose" class="btn ghost small">Close</button></div>
    <div id="mvGrid" class="mv-grid"></div>`;
  document.querySelector('.layout').after(wrap);
  for (let i = 0; i < 9; i++) mv.tiles.push(mvTile(i));
  { let n = 4; try { n = +(localStorage.getItem('ss-mv-n') || 4) || 4; } catch { } mv.count = [2, 3, 4, 6, 9].includes(n) ? n : 4; $('#mvCount').value = String(mv.count); }
  $('#mvCount').onchange = () => { mv.count = +$('#mvCount').value; try { localStorage.setItem('ss-mv-n', mv.count); } catch { } mvLayout(); };
  $('#mvPlayAll').onclick = () => mv.tiles.slice(0, mv.count).forEach(t => t.input.value.trim() && mvPlay(t));
  $('#mvStopAll').onclick = () => mv.tiles.forEach(mvStop);
  $('#mvClose').onclick = () => mvToggle(false);
  $('#mvLayoutSel').onchange = () => mvLoadLayout($('#mvLayoutSel').value);
  $('#mvSaveLayout').onclick = () => {
    const name = (prompt('Name for this layout:', $('#mvLayoutSel').value || '') || '').trim();
    if (!name) return;
    const L = mvLayouts(); L[name] = { count: mv.count, urls: mv.tiles.map(t => t.input.value.trim()) };
    try { localStorage.setItem('ss-mv-layouts', JSON.stringify(L)); } catch { }
    mvRenderLayouts(name); toast && toast(`Layout "${name}" saved`);
  };
  $('#mvDelLayout').onclick = () => {
    const name = $('#mvLayoutSel').value; if (!name) return;
    const L = mvLayouts(); delete L[name];
    try { localStorage.setItem('ss-mv-layouts', JSON.stringify(L)); } catch { }
    mvRenderLayouts('');
  };
  mvRenderLayouts('');
  mvLayout();
}
function mvLayouts() { try { return JSON.parse(localStorage.getItem('ss-mv-layouts') || '{}'); } catch { return {}; } }
function mvRenderLayouts(sel) {
  const L = mvLayouts();
  $('#mvLayoutSel').innerHTML = '<option value="">—</option>' + Object.keys(L).sort().map(n => `<option ${n === sel ? 'selected' : ''} value="${esc(n)}">${esc(n)}</option>`).join('');
}
function mvLoadLayout(name) {
  const l = mvLayouts()[name]; if (!l) return;
  mv.tiles.forEach(mvStop);
  mv.tiles.forEach((t, i) => { t.input.value = (l.urls && l.urls[i]) || ''; });
  mv.count = [2, 3, 4, 6, 9].includes(l.count) ? l.count : 4; $('#mvCount').value = String(mv.count);
  try { localStorage.setItem('ss-mv-n', mv.count); } catch { }
  mvSave(); mvLayout();
  mv.tiles.slice(0, mv.count).forEach(t => t.input.value.trim() && mvPlay(t));
}

function mvTile(i) {
  const el = document.createElement('div');
  el.className = 'mv-tile';
  el.innerHTML = `<div class="mv-head"><span class="mv-n">${i + 1}</span><input type="text" spellcheck="false" placeholder="URL (HLS, WHEP, SRT, RTMP, UDP…)">
      <button class="btn small mv-play">Play</button><button class="btn ghost small mv-stop">Stop</button></div>
    <div class="mv-stage"><video playsinline muted></video><div class="mv-msg">Empty</div>
      <canvas class="mv-meter"></canvas>
      <div class="mv-tools"><button class="btn icon mv-listen" title="Listen to this tile" aria-label="Listen to this tile">${icon('volume-1')}</button><button class="btn icon mv-main" title="Open in the main player" aria-label="Open in the main player">${icon('maximize-2')}</button></div></div>
    <div class="mv-stats"><span class="mv-eng">—</span><span class="mv-br">—</span><span class="mv-fps">—</span><span class="mv-drop">—</span><span class="mv-lufs" title="Short-term loudness (3 s, LUFS)">—</span><span class="mv-alert"></span></div>`;
  $('#mvGrid').appendChild(el);
  const t = { i, id: 'tile' + (i + 1), el, input: el.querySelector('input'), video: el.querySelector('video'), msg: el.querySelector('.mv-msg'),
    meter: el.querySelector('.mv-meter'), mode: null, gen: 0, hls: null, player: null, pc: null, stream: null, timer: null,
    prevQ: null, bytes: 0, prevBytes: 0, ffHost: null, ffPrev: null, rtcPrev: null, t: 0, an: null, src: null, buf: null, level: [0, 0],
    stalls: 0, noFrame: 0, black: 0, frozen: 0, silent: 0, prevLuma: null, alarm: '' };
  t.input.value = mv.urls[i] || '';
  t.input.addEventListener('keydown', e => { if (e.key === 'Enter') mvPlay(t); });
  t.input.addEventListener('change', mvSave);
  el.querySelector('.mv-play').onclick = () => mvPlay(t);
  el.querySelector('.mv-stop').onclick = () => { t.want = false; mvStop(t); };
  el.querySelector('.mv-listen').onclick = () => mvListen(mv.listen === i ? -1 : i);
  el.querySelector('.mv-main').onclick = () => { const u = t.input.value.trim(); if (!u) return; mvToggle(false); $('#url').value = u; updateBadge(); play(); };
  t.video.addEventListener('playing', () => { t.msg.hidden = true; mvAttachAudio(t); });
  return t;
}

function mvLayout() {
  const g = $('#mvGrid');
  g.dataset.n = mv.count;
  mv.tiles.forEach((t, i) => { t.el.hidden = i >= mv.count; if (i >= mv.count) mvStop(t); });
}

function mvToggle(on = !mv.open) {
  mv.open = on;
  const top = document.querySelector('.layout').getBoundingClientRect().top, sb = document.querySelector('.statusbar').getBoundingClientRect();
  $('#multiview').style.top = top + 'px'; $('#multiview').style.bottom = (window.innerHeight - sb.top) + 'px';
  $('#multiview').hidden = !on;
  $('#btnMulti').classList.toggle('on', on);
  document.body.classList.toggle('mv', on);
  // the native VLC surface sits on top of the page: hide it while the multiview covers the window
  layoutVideo();
  if (on && st.mode && !st.userStopped && !video.muted && mv.listen < 0) log('Multiview open: the main stream keeps playing underneath');
}

function mvEngine(url, t) {
  if (isWhep(url)) return 'whep';
  if (isHls(url) && (st.settings.hlsEngine === 'browser' || (t && t.hlsBrowser === url) || st.ffAvailable === false)) return 'hls';
  return 'ffmpeg';
}
// reconnect a tile that lost its stream (5, 10, 20, 30 s… between attempts)
function mvRetry(t, why) {
  if (!t.want || t.retryTimer) return;
  t.retries = (t.retries || 0) + 1;
  const delay = Math.min(30, 5 * Math.pow(2, Math.min(3, t.retries - 1))) * 1000;
  t.msg.hidden = false; t.msg.textContent = `${why} — reconnecting in ${delay / 1000} s`;
  t.retryTimer = setTimeout(() => { t.retryTimer = null; if (t.want) mvPlay(t, true); }, delay);
}
// tile alarms reach the same outputs as the main alerts (throttled per tile)
function mvAlert(t, alarm) {
  const cat = alarm === 'SILENT' ? 'audio' : 'video';
  if (pro.cfg.rules && pro.cfg.rules[cat] === false) return;
  const text = `Multiview tile ${t.i + 1}: ${alarm} (${hostOf(t.input.value)})`;
  addEvent('bad', text, { thumb: false });
  const now = Date.now(); if (now - (t.lastNotify || 0) < 60000) return; t.lastNotify = now;
  if (pro.cfg.notify) send({ type: 'notify', title: 'StreamScope: ALERT', text: `${text}${sessName() ? ' — ' + sessName() : ''}`, level: 'err' });
  if (pro.cfg.sound && typeof window.alarm === 'function') window.alarm('bad');
  if (pro.cfg.webhook) send({ type: 'webhook', url: pro.cfg.webhook, payload: { app: 'StreamScope', event: 'alert', session: sessName() || null, source: 'multiview', tile: t.i + 1, alarm, stream: t.input.value.split('?')[0], time: new Date().toISOString() } });
}

function mvPlay(t, isRetry = false) {
  const url = t.input.value.trim();
  if (!url) { t.input.focus(); return; }
  clearTimeout(t.retryTimer); t.retryTimer = null;
  if (!isRetry) { t.retries = 0; if (t.hlsBrowser !== url) t.hlsBrowser = null; }
  mvStop(t);
  t.want = true;
  mvSave();
  const gen = ++t.gen;
  t.mode = mvEngine(url, t);
  t.framesSeen = false;
  Object.assign(t, { bw: [], prevQ: null, bytes: 0, prevBytes: 0, ffHost: null, ffPrev: null, rtcPrev: null, t: performance.now(), stalls: 0, noFrame: 0, black: 0, frozen: 0, silent: 0, prevLuma: null, alarm: '', recovered: false });   // each play may recover a media error once
  t.msg.hidden = false; t.msg.textContent = 'Connecting…';
  t.el.querySelector('.mv-eng').textContent = ({ hls: 'HLS', whep: 'WebRTC', ffmpeg: 'FFmpeg' })[t.mode];
  if (t.mode === 'hls') {
    const hls = new Hls({ lowLatencyMode: false, enableWorker: true, maxBufferLength: 10, backBufferLength: 10,
      xhrSetup: (xhr, u) => { const tok = tokenParam(url); if (tok && !/[?&]token=/.test(u) && new URL(u, url).host === new URL(url).host) xhr.open('GET', u + (u.includes('?') ? '&' : '?') + 'token=' + tok, true); } });
    t.hls = hls;
    hls.on(Hls.Events.FRAG_LOADED, (_, d) => { t.bytes += (d.payload && d.payload.byteLength) || (d.frag.stats && (d.frag.stats.loaded || d.frag.stats.total)) || 0; });
    hls.on(Hls.Events.ERROR, (_, d) => { if (gen === t.gen && d.fatal) { if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !t.recovered) { t.recovered = true; hls.recoverMediaError(); } else mvRetry(t, 'Error: ' + d.details); } });
    hls.loadSource(url); hls.attachMedia(t.video);
    t.video.play().catch(() => { });
  } else if (t.mode === 'ffmpeg') {
    send({ type: 'ffPlay', id: t.id, url, srt: isSrt(url) ? srtOptions() : null, transcodeVideo: !!st.settings.ffTranscode });
  } else {
    mvWhep(t, normalizeWhep(url), gen);
  }
  clearInterval(t.timer);
  t.timer = setInterval(() => mvPoll(t, gen), 1000);
}

async function mvWhep(t, url, gen) {
  const pc = new RTCPeerConnection({ iceServers: st.settings.stun ? [{ urls: st.settings.stun }] : [] });
  t.pc = pc;
  pc.addTransceiver('video', { direction: 'recvonly' }); pc.addTransceiver('audio', { direction: 'recvonly' });
  const ms = new MediaStream(); t.stream = ms;
  pc.ontrack = e => { ms.addTrack(e.track); t.video.srcObject = ms; t.video.play().catch(() => { }); if (e.track.kind === 'audio') mvAttachAudio(t); };
  pc.onconnectionstatechange = () => { if (gen === t.gen && pc.connectionState === 'failed') mvRetry(t, 'WebRTC failed'); };
  try {
    await pc.setLocalDescription(await pc.createOffer());
    await waitIceGathering(pc, 2000);
    const answer = await new Promise((resolve, reject) => { t.answerWait = { resolve, reject }; send({ type: 'whepOffer', id: t.id, url, sdp: pc.localDescription.sdp }); setTimeout(() => reject(new Error('no answer')), 15000); });
    if (gen !== t.gen) return;
    await pc.setRemoteDescription({ type: 'answer', sdp: answer });
  } catch (e) { if (gen === t.gen) mvRetry(t, 'WebRTC: ' + e.message); }
}

function mvStop(t) {
  t.gen++;
  clearInterval(t.timer); t.timer = null;
  if (t.hls) { try { t.hls.destroy(); } catch { } t.hls = null; }
  if (t.player) { try { t.player.destroy(); } catch { } t.player = null; }
  if (t.pc) { try { t.pc.close(); } catch { } t.pc = null; send({ type: 'whepStop', id: t.id }); }
  if (t.mode === 'ffmpeg') send({ type: 'ffStop', id: t.id });
  if (t.src) { try { t.src.disconnect(); } catch { } t.src = null; }
  t.stream = null; t.mode = null; t.alarm = ''; t.lufsS = null;
  if (t.wk) { try { t.wk.disconnect(); } catch { } t.wk = null; }
  t.video.removeAttribute('src'); t.video.srcObject = null; try { t.video.load(); } catch { }
  t.msg.hidden = false; t.msg.textContent = 'Stopped';
  t.el.classList.remove('alarm');
  ['.mv-br', '.mv-fps', '.mv-drop'].forEach(s => t.el.querySelector(s).textContent = '—');
  t.el.querySelector('.mv-alert').textContent = '';
}

// host messages for tiles
if (host) host.addEventListener('message', e => {
  const m = e.data;
  if (!m.id || m.id === 'main') return;
  const t = mv.tiles.find(x => x.id === m.id); if (!t) return;
  switch (m.type) {
    case 'ffReady': {
      if (t.mode !== 'ffmpeg') return;
      const gen = t.gen;
      const pulled = /^https?:\/\//i.test(t.input.value.trim());   // HLS/HTTP: FFmpeg paces it; don't chase the live edge
      const p = mpegts.createPlayer({ type: 'mpegts', isLive: true, url: m.streamUrl }, {
        enableWorker: false, enableStashBuffer: false, lazyLoad: false, liveBufferLatencyChasing: !pulled, liveBufferLatencyMaxLatency: pulled ? 12 : 2.0, liveBufferLatencyMinRemain: pulled ? 3 : 0.6,
        autoCleanupSourceBuffer: true, autoCleanupMaxBackwardDuration: 20, autoCleanupMinBackwardDuration: 10 });
      if (t.player) { try { t.player.pause(); t.player.unload(); t.player.detachMediaElement(); t.player.destroy(); } catch { } }   // never two players per tile
      t.player = p;
      p.on(mpegts.Events.ERROR, (type, detail) => { if (gen === t.gen) mvRetry(t, 'Stream interrupted (' + detail + ')'); });
      p.attachMediaElement(t.video); p.load(); t.video.play().catch(() => { });
      break;
    }
    case 'ffStats': t.ffHost = m; break;
    case 'ffExit':
      if (t.mode !== 'ffmpeg') break;
      if (!t.framesSeen && isHls(t.input.value.trim()) && !t.hlsBrowser) { t.hlsBrowser = t.input.value.trim(); log(`Tile ${t.i + 1}: FFmpeg couldn't open this HLS link; using the browser engine`, 'warn'); mvPlay(t, true); break; }
      t.alarm = 'NO SIGNAL'; mvRetry(t, 'Stream lost');
      break;
    case 'ffUnavailable': t.msg.hidden = false; t.msg.textContent = 'FFmpeg unavailable: ' + (m.reason || ''); break;
    case 'whepAnswer': if (t.answerWait) { t.answerWait.resolve(m.sdp); t.answerWait = null; } break;
    case 'whepError': if (t.answerWait) { t.answerWait.reject(new Error(m.message)); t.answerWait = null; } break;
  }
});

// audio: analyser per tile (level meter + silence); only the "listen" tile is audible
function mvAttachAudio(t) {
  try {
    mv.ctx = mv.ctx || new AudioContext();
    if (mv.ctx.state !== 'running') mv.ctx.resume().catch(() => { });
    let tracks = [];
    if (t.mode === 'whep' && t.stream) tracks = t.stream.getAudioTracks();
    // a fresh capture per play (as for the main player); the previous one is disabled and let go
    else if (t.video.captureStream) {
      if (!t.cs || t.csGen !== t.gen) { if (t.cs) try { t.cs.getTracks().forEach(x => { x.enabled = false; }); } catch { } t.cs = t.video.captureStream(); t.csGen = t.gen; }
      t.cs.getVideoTracks().forEach(x => x.enabled = false); tracks = t.cs.getAudioTracks();
    }
    tracks = tracks.filter(x => x.readyState === 'live');
    if (!tracks.length) return;
    const id = tracks.map(x => x.id).join();
    if (t.srcId === id && t.src) return;
    if (t.src) try { t.src.disconnect(); } catch { }
    t.src = mv.ctx.createMediaStreamSource(new MediaStream(tracks)); t.srcId = id;
    // splitter, analysers and the loudness worklet are created once per tile and reused; only the source changes
    if (!t.split) {
      t.split = mv.ctx.createChannelSplitter(2);
      t.an = [mv.ctx.createAnalyser(), mv.ctx.createAnalyser()];
      t.an.forEach(a => { a.fftSize = 1024; });
      t.buf = new Float32Array(1024);
      t.split.connect(t.an[0], 0); t.split.connect(t.an[1], 1);
    }
    t.src.connect(t.split);
    mvLoudness(t);
  } catch { }
}
// BS.1770 short-term loudness per tile, from the same meter worklet the main player uses (light mode: no true peak)
async function mvLoudness(t) {
  try {
    if (!mv.wkReady) mv.wkReady = mv.ctx.audioWorklet.addModule('audio-meter-worklet.js');
    await mv.wkReady;
    if (!t.src) return;
    t.lblocks = [];   // new source: start the short-term window again
    // one worklet per tile, reused: a replaced worklet keeps processing forever (its process() returns true)
    if (t.wk) { t.src.connect(t.wk); return; }
    const node = new AudioWorkletNode(mv.ctx, 'meter-processor', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCountMode: 'max' });
    node.port.postMessage({ light: true });
    const sink = mv.sink || (mv.sink = (() => { const g = mv.ctx.createGain(); g.gain.value = 0; g.connect(mv.ctx.destination); return g; })());
    t.lblocks = [];
    node.port.onmessage = e => {
      const blocks = t.lblocks;
      const b = e.data, w = b.ch >= 6 ? [1, 1, 1, 0, 1.41, 1.41] : null;
      let k = 0; b.kms.forEach((v, i) => { k += v * (w ? (w[i] ?? 1) : 1); });
      blocks.push(k); if (blocks.length > 30) blocks.shift();
      if (blocks.length >= 10) { const p = blocks.reduce((a, v) => a + v, 0) / blocks.length; t.lufsS = p > 0 ? -0.691 + 10 * Math.log10(p) : -Infinity; }
    };
    t.src.connect(node); node.connect(sink);
    t.wk = node;
  } catch { }
}
function mvListen(i) {
  mv.listen = i;
  mv.tiles.forEach((t, k) => { t.video.muted = k !== i; setIcon(t.el.querySelector('.mv-listen'), k === i ? 'volume-2' : 'volume-1'); t.el.classList.toggle('listening', k === i); });
  if (i >= 0 && st.mode && !st.userStopped && !st.settings.muted) log('Tip: mute the main player to hear only the multiview tile', '');
}

function mvLevels(t) {
  if (!t.an) return [0, 0];
  return t.an.map(a => { a.getFloatTimeDomainData(t.buf); let p = 0; for (let i = 0; i < t.buf.length; i++) { const v = Math.abs(t.buf[i]); if (v > p) p = v; } return p; });
}

function mvPoll(t, gen) {
  if (gen !== t.gen || !t.mode) return;
  const now = performance.now(), dt = (now - t.t) / 1000 || 1; t.t = now;
  const v = t.video;
  const q = v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality() : { totalVideoFrames: 0, droppedVideoFrames: 0 };
  const p = t.prevQ || q; t.prevQ = q;
  const dTot = Math.max(0, q.totalVideoFrames - p.totalVideoFrames), dDrop = Math.max(0, q.droppedVideoFrames - p.droppedVideoFrames);
  let bps = null;
  if (t.mode === 'hls') {   // segments arrive in bursts: average over 10 s
    t.bw = (t.bw || []); t.bw.push([now, t.bytes]); while (t.bw.length > 11) t.bw.shift();
    const a = t.bw[0], z = t.bw[t.bw.length - 1]; bps = z[0] > a[0] ? (z[1] - a[1]) * 8 / ((z[0] - a[0]) / 1000) : null;
  }
  else if (t.mode === 'ffmpeg' && t.ffHost) { const h = t.ffHost, ph = t.ffPrev || h; t.ffPrev = h; bps = Math.max(0, h.bytes - ph.bytes) * 8 / dt; }
  else if (t.mode === 'whep' && t.pc) {
    t.pc.getStats().then(rep => { let b = 0; rep.forEach(r => { if (r.type === 'inbound-rtp') b += r.bytesReceived || 0; }); const pb = t.rtcPrev == null ? b : t.rtcPrev; t.rtcPrev = b; t.rtcBps = (b - pb) * 8 / dt; }).catch(() => { });
    bps = t.rtcBps;
  }
  const fps = Math.max(0, dTot - dDrop) / dt;
  const live = v.readyState >= 2 && !v.paused;
  if (dTot > 0) { t.framesSeen = true; if (t.retries) { t.retries = 0; } t.msg.hidden = true; }
  t.noFrame = live && dTot === 0 ? t.noFrame + 1 : 0;

  // black / frozen picture
  if (live && v.videoWidth && !t.busy && t.mode !== 'whep') {   // never read pixels from WebRTC video (WebView2 can stop displaying it)
    t.busy = true;
    createImageBitmap(v, { resizeWidth: 64, resizeHeight: 36, resizeQuality: 'low' }).then(bm => {
      t.busy = false;
      if (gen !== t.gen) { bm.close(); return; }
      mv.cv = mv.cv || Object.assign(document.createElement('canvas'), { width: 64, height: 36 });
      const x = mv.cvx || (mv.cvx = mv.cv.getContext('2d', { willReadFrequently: true }));
      x.drawImage(bm, 0, 0); bm.close();
      const d = x.getImageData(0, 0, 64, 36).data, Y = new Float32Array(64 * 36);
      let s = 0, s2 = 0;
      for (let i = 0, j = 0; i < Y.length; i++, j += 4) { const y = 0.2126 * d[j] + 0.7152 * d[j + 1] + 0.0722 * d[j + 2]; Y[i] = y; s += y; s2 += y * y; }
      const mean = s / Y.length, sd = Math.sqrt(Math.max(0, s2 / Y.length - mean * mean));
      let diff = 1e9; if (t.prevLuma) { diff = 0; for (let i = 0; i < Y.length; i++) diff += Math.abs(Y[i] - t.prevLuma[i]); diff /= Y.length; }
      t.prevLuma = Y;
      t.black = mean < 18 && sd < 6 ? t.black + 1 : 0;
      t.frozen = diff < 0.25 && dTot > 0 && !(mean < 18 && sd < 6) ? t.frozen + 1 : 0;
    }).catch(() => { t.busy = false; });
  }
  const lv = mvLevels(t), peak = Math.max(...lv);
  t.silent = live && t.an && peak < Math.pow(10, (st.settings.silenceDb ?? -60) / 20) ? t.silent + 1 : 0;

  const alarm = t.alarm === 'NO SIGNAL' ? t.alarm : t.noFrame >= 3 ? 'STALLED' : t.black >= 3 ? 'BLACK' : t.frozen >= 4 ? 'FROZEN' : t.silent >= 5 ? 'SILENT' : '';
  // debounce: an alarm must hold 3 s before it's raised and be gone 5 s before it's cleared, so a tile that
  // flickers at a threshold doesn't add an event (and a banner) every second
  if (alarm !== t.candAlarm) { t.candAlarm = alarm; t.candSince = Date.now(); }
  const held = Date.now() - (t.candSince || 0);
  if (alarm && alarm !== t.lastAlarm && held >= 3000) { mvAlert(t, alarm); t.lastAlarm = alarm; }
  else if (!alarm && t.lastAlarm && held >= 5000) { addEvent('good', `Multiview tile ${t.i + 1}: ${t.lastAlarm.toLowerCase()} cleared`); t.lastAlarm = ''; }
  if (t.noFrame >= 20 && t.mode !== 'whep') mvRetry(t, 'No new frames for 20 s');   // stuck: start it again
  const L = t.lufsS;
  t.el.querySelector('.mv-lufs').textContent = L != null && isFinite(L) ? `${L.toFixed(1)} LUFS` : L === -Infinity ? 'silent' : '—';
  t.el.classList.toggle('alarm', !!alarm);
  t.el.querySelector('.mv-alert').textContent = alarm;
  t.el.querySelector('.mv-br').textContent = bps != null ? fmt.bps(bps) : '—';
  t.el.querySelector('.mv-fps').textContent = v.videoWidth ? `${v.videoWidth}×${v.videoHeight} · ${fps.toFixed(0)} fps` : '—';
  t.el.querySelector('.mv-drop').textContent = q.totalVideoFrames ? `drop ${(100 * q.droppedVideoFrames / Math.max(1, q.totalVideoFrames)).toFixed(1)}%` : '—';
}

// meters animate at display rate while open
function mvDraw(now) {
  requestAnimationFrame(mvDraw);
  if (!mv.open || document.hidden || ui.winHidden) return;
  if (now - (mvDraw.last || 0) < 33) return;   // 30 fps is plenty for meters (was the display rate, up to 144 Hz)
  mvDraw.last = now;
  const css = cssColors();
  for (const t of mv.tiles.slice(0, mv.count)) {
    const f = fitCanvas(t.meter); if (!f) continue;
    const lv = t.mode ? mvLevels(t) : [0, 0];
    lv.forEach((p, c) => {
      t.level[c] = Math.max(p, (t.level[c] || 0) * 0.9);
      drawBar(f.x, false, c * (f.w / 2) + 1, 0, f.w / 2 - 2, f.h, pos(dB(t.level[c])), 0, css);
    });
  }
}

mvBuild();
requestAnimationFrame(mvDraw);
