'use strict';
// Record button, and the "Ad markers & metadata" panel (SCTE-35 splice messages, HLS cue tags, timed ID3).

// ============================================================ recording
const recv = { on: false, mr: null, t0: 0, bytes: 0, file: '' };
(function buildRecUi() {
  const b = document.createElement('button');
  b.id = 'btnRecVid'; b.className = 'btn ghost recbtn';
  b.title = 'Record the stream to a file in the session folder (FFmpeg/HLS/SRT: exactly as received; WebRTC: WebM)';
  b.innerHTML = '<span class="dotr"></span><span class="l">Rec</span><span class="s">Rec</span>';
  $('#btnSnap').before(b);
  b.onclick = () => recv.on ? recStop() : recStart();
  const badge = document.createElement('span');
  badge.id = 'recVidBadge'; badge.className = 'rec recvid'; badge.hidden = true;
  $('#recBadge').before(badge);
  // the CSV badge used to say REC; make it clearly about CSV now
  $('#recBadge').textContent = '● CSV';
})();

function recStart() {
  if (!st.mode || st.userStopped) { log('Start a stream first, then press Rec', 'warn'); return; }
  const cfg = pro.cfg;
  if (st.mode === 'whep') {
    if (!rtc.stream || !window.MediaRecorder) { log('Nothing to record yet', 'warn'); return; }
    const types = ['video/webm;codecs=h264,opus', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    const mimeType = types.find(t => MediaRecorder.isTypeSupported(t)) || '';
    try {
      // records the received WebRTC stream itself (the <video> element is never touched)
      const mr = new MediaRecorder(new MediaStream(rtc.stream.getTracks()), mimeType ? { mimeType, videoBitsPerSecond: 8e6 } : undefined);
      mr.ondataavailable = async e => {
        if (!e.data || !e.data.size) return;
        const u8 = new Uint8Array(await e.data.arrayBuffer());
        let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
        send({ type: 'recChunk', data: btoa(s) });
      };
      mr.onstop = () => {
        setTimeout(() => send({ type: 'recStop' }), 300);
        // stopped by itself (its tracks ended: the WebRTC connection was restarted): resume in a new file
        if (recv.on && recv.mr === mr) {
          recv.on = false; recv.mr = null; recv.resume = true; renderRec();
          log('WebRTC recording interrupted by a reconnect; it continues in a new file when the stream is back', 'warn');
        }
      };
      recv.mr = mr;
      send({ type: 'recStart', engine: 'whep', url: st.url });
      mr.start(1000);
    } catch (e) { log('Recording could not start: ' + e.message, 'err'); return; }
  } else {
    send({ type: 'recStart', engine: st.mode, url: st.url, srt: isSrt(st.url) ? srtOptions() : null, splitMin: +cfg.recSplit || 0, keepDays: +cfg.recKeepDays || 0 });
  }
  recv.on = true; recv.t0 = Date.now(); renderRec();
  if (typeof addEvent === 'function') addEvent('info', 'Recording started');
}
function recStop() {
  if (recv.mr && recv.mr.state !== 'inactive') { recv.mr.stop(); recv.mr = null; }
  else send({ type: 'recStop' });
  recv.on = false; renderRec();
  if (typeof addEvent === 'function') addEvent('info', 'Recording stopped');
}
function renderRec() {
  const b = $('#btnRecVid'), badge = $('#recVidBadge');
  b.classList.toggle('on', recv.on);
  b.querySelectorAll('.l,.s').forEach(x => x.textContent = recv.on ? 'Stop' : 'Rec');
  if (badge.hidden !== !recv.on) badge.hidden = !recv.on;
  if (recv.on) badge.textContent = `● REC ${fmt.dur((Date.now() - recv.t0) / 1000)}${recv.bytes ? ' · ' + fmt.bytes(recv.bytes) : ''}`;
}
setInterval(() => {
  if (recv.on) renderRec();
  if (recv.resume && !st.userStopped && st.mode === 'whep' && rtc.stream && rtc.stream.getTracks().some(t => t.readyState === 'live')) { recv.resume = false; recStart(); }
}, 1000);
// recording ends with the stream (the host stops the FFmpeg tee itself)
const _stopR = stop;
stop = function () { recv.resume = false; if (recv.on) recStop(); _stopR(); };

// ============================================================ metadata panel
const meta = { items: [], scte: 0, id3: 0, scte35Pid: false, id3Pid: false, lastId3: '', lastId3T: 0, inBreak: null, relay: null, encLag: null };
(function buildMetaCard() {
  const sec = document.createElement('section');
  sec.className = 'card'; sec.dataset.sec = 'Ad markers & metadata';
  const rows = ['SCTE-35 markers', 'Ad break', 'Last marker', 'ID3 metadata', 'Last ID3', 'Behind encoder clock', 'HLS relay'];
  sec.innerHTML = `<h3>Ad markers &amp; metadata</h3><dl class="rows">${rows.map(r => `<dt data-k="${r}">${r}</dt><dd data-k="${r}"><span class="dot"></span><span class="v">—</span></dd>`).join('')}</dl>
    <ol id="metaList" class="evlist metalist"></ol>`;
  $('#pane-stats').appendChild(sec);
  sec.querySelectorAll('dd').forEach(dd => rowEls[dd.dataset.k] = dd);
})();
function metaReset() { Object.assign(meta, { items: [], scte: 0, id3: 0, scte35Pid: false, id3Pid: false, lastId3: '', lastId3T: 0, inBreak: null, relay: null, encLag: null }); $('#metaList').innerHTML = ''; }
const _playM = play;
play = function (isReconnect = false, forceEngine = null) { if (!isReconnect) metaReset(); _playM(isReconnect, forceEngine); };

if (host) host.addEventListener('message', e => {
  const m = e.data;
  if (m.id && m.id !== 'main') return;
  if (m.type === 'recStatus') {
    if (!m.on && recv.on && !recv.mr) { recv.on = false; }
    if (m.on) recv.bytes = m.bytes || 0;
    renderRec();
  } else if (m.type === 'ffStats' && st.mode === 'ffmpeg') {
    if (m.metaCounts) Object.assign(meta, { scte: m.metaCounts.scte35, id3: m.metaCounts.id3, scte35Pid: m.metaCounts.scte35Pid, id3Pid: m.metaCounts.id3Pid });
    meta.relay = m.relay || null;
    (m.meta || []).forEach(metaItem);
  }
});

function metaItem(i) {
  const now = Date.now();
  if (i.kind === 'id3') {
    meta.lastId3 = i.text; meta.lastId3T = now;
    // encoder wall-clock timestamps (e.g. Elemental "timestamp.utc", or any ISO time in TXXX): how far behind it we receive
    const iso = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))/.exec(i.text);
    if (iso) { const t = Date.parse(iso[1]); if (isFinite(t)) meta.encLag = (now - t) / 1000; }
    return;
  }
  meta.items.push({ ...i, t: new Date() }); if (meta.items.length > 100) meta.items.shift();
  if (i.adStart === true) meta.inBreak = { since: now, dur: i.durationS || null, text: i.text };
  else if (i.adStart === false) meta.inBreak = null;
  const sev = i.adStart === true ? 'warn' : i.adStart === false ? 'good' : 'info';
  if (typeof addEvent === 'function' && (!pro.cfg.rules || pro.cfg.rules.ads !== false)) addEvent(sev, `${i.kind === 'playlist' ? 'Playlist' : 'SCTE-35'}: ${i.text}`);
  const li = document.createElement('li');
  li.className = 'ev ' + sev;
  li.innerHTML = `<div><time>${new Date().toLocaleTimeString('en-GB')}</time> ${esc(i.text)}${i.detail ? `<br><small class="muted">${esc(i.detail)}</small>` : ''}</div>`;
  const ol = $('#metaList'); ol.insertBefore(li, ol.firstChild);
  while (ol.children.length > 30) ol.lastChild.remove();
}

function renderMeta() {
  const card = document.querySelector('.card[data-sec="Ad markers & metadata"]');
  const active = st.mode && !st.userStopped;
  if (!active) return;
  if (st.mode !== 'ffmpeg') {
    setRow('SCTE-35 markers', st.mode === 'vlc' || st.mode === 'hls' ? 'n/a with this engine (use FFmpeg, the default for HLS and SRT)' : 'n/a for WebRTC');
    ['Ad break', 'Last marker', 'ID3 metadata', 'Last ID3', 'Behind encoder clock', 'HLS relay'].forEach(k => setRow(k, '—'));
    return;
  }
  setRow('SCTE-35 markers', `${meta.scte}${meta.scte35Pid ? ' · SCTE-35 PID present' : meta.scte ? '' : ' · none seen'}`, meta.scte ? 'good' : '');
  if (meta.inBreak) {
    const el = (Date.now() - meta.inBreak.since) / 1000;
    setRow('Ad break', meta.inBreak.dur ? `IN BREAK · ${fmt.dur(el)} of ${fmt.dur(meta.inBreak.dur)}${el > meta.inBreak.dur + 10 ? ' (overrun: no return marker)' : ''}` : `IN BREAK · ${fmt.dur(el)}`,
      meta.inBreak.dur && el > meta.inBreak.dur + 10 ? 'bad' : 'warn');
  } else setRow('Ad break', meta.items.some(x => x.adStart != null) ? 'Programme' : 'No break markers seen', meta.items.some(x => x.adStart != null) ? 'good' : '');
  const last = meta.items[meta.items.length - 1];
  setRow('Last marker', last ? `${last.t.toLocaleTimeString('en-GB')} · ${last.text}` : '—', '', last ? `${last.text}\n${last.detail || ''}` : '');
  setRow('ID3 metadata', meta.id3 ? `${fmt.num(meta.id3)} tags${meta.id3Pid ? ' · ID3 PID present' : ''}` : meta.id3Pid ? 'ID3 PID present, no tags yet' : 'none seen', meta.id3 ? 'good' : '');
  setRow('Last ID3', meta.lastId3 ? `${new Date(meta.lastId3T).toLocaleTimeString('en-GB')} · ${meta.lastId3}` : '—', '', meta.lastId3);
  setRow('Behind encoder clock', meta.encLag != null ? `${meta.encLag.toFixed(1)} s (when received)` : '—', meta.encLag != null ? level(meta.encLag, 15, 45) : '',
    'Time between the encoder stamping a segment (ID3 wall-clock timestamp) and StreamScope receiving it. Playback adds the player buffer on top. Needs the PC clock to be accurate.');
  const r = meta.relay;
  setRow('HLS relay', r ? `${fmt.num(r.requests)} requests · ${r.errors} errors${r.token ? ' · token added to every request' : ''}` : 'not used', r ? (r.errors ? 'warn' : 'good') : '');
  if (card) card.hidden = false;
}
setInterval(renderMeta, 1000);

// data view: put the panel on the wall with the others
const _applyLayoutB = applyLayout;
applyLayout = function () { _applyLayoutB(); if (document.body.classList.contains('dash')) { const c = document.querySelector('.card[data-sec="Ad markers & metadata"]'); if (c && c.parentElement !== $('#slotCards')) moveTo(c, $('#slotCards')); } };
if (document.body.classList.contains('dash')) applyLayout();

// ============================================================ Help (built-in guide)
(function buildHelp() {
  const b = document.createElement('button');
  b.id = 'btnHelp'; b.className = 'btn ghost'; b.textContent = 'Help'; setIcon(b, 'info'); b.title = 'How to use StreamScope, and what every number means';
  $('#btnLayout').after(b);
  const ov = document.createElement('div');
  ov.id = 'helpOverlay'; ov.className = 'help-overlay'; ov.hidden = true;
  ov.innerHTML = `<div class="help-box"><div class="help-bar"><b>StreamScope Guide</b><span class="spacer"></span><button class="btn ghost small" id="helpClose">Close</button></div><iframe title="StreamScope Guide"></iframe></div>`;
  document.body.appendChild(ov);
  const open = hash => {
    const f = ov.querySelector('iframe');
    if (!f.src) f.src = 'guide.html' + (hash || '');
    else if (hash) f.contentWindow.location.hash = hash;
    ov.hidden = false; document.body.classList.add('help');
    send({ type: 'videoRect', x: 0, y: 0, w: 0, h: 0, dpr: 1, visible: false });   // the native VLC picture would sit on top
  };
  const close = () => { ov.hidden = true; document.body.classList.remove('help'); layoutVideo(); };
  b.onclick = () => open();
  $('#helpClose').onclick = close;
  ov.addEventListener('click', e => { if (e.target === ov) close(); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !ov.hidden) close(); if (e.key === 'F1') { e.preventDefault(); open(); } });
  window.openHelp = open;
})();
