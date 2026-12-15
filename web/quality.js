'use strict';
// ============================================================================================================
// More quality and health checks, kept light on CPU:
//  • Picture: video levels, colour bars / solid "no signal" screens, letterbox / pillarbox, interlace combing, noise,
//    an overall picture-quality estimate, HDR signalling, and (optional) a flashing-light check. All but the
//    flashing check reuse the small frame the picture checks already take once a second; the heavier maths runs every 2 s.
//  • Sound: a steady test tone (e.g. 1 kHz line-up left running), how much of the time loudness stays near target,
//    and A/V timing drift.
//  • Delivery (HLS): playlist freshness, segment timing, delay behind real time, every quality level, keyframes at segment
//    starts, timestamp jumps, CDN cache, HTTP errors, DNS / connect / TLS times and the certificate (host), encryption
//    keys, ad breaks without a return marker, and audio / subtitle languages. The playlist is fetched once per segment
//    duration; each quality level is spot-checked once a minute (first 64 KB of its newest segment only).
//  • Service: viewer-experience score, availability and outages per day, time between failures, unusual changes from
//    this stream's normal values.
// ============================================================================================================

const Q = { gen: 0 };
const qMs = () => performance.now();
const qMedian = a => { if (!a.length) return null; const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };
const qEma = (old, v, a) => old == null ? v : old + (v - old) * a;
const qDur = sec => { sec = Math.round(sec); const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60; return h ? `${h} h ${String(m).padStart(2, '0')} m` : `${m}:${String(s).padStart(2, '0')}`; };

function qReset() {
  Q.gen++; Q.tickN = 0; Q.everUp = false;
  if (Q.p && Q.p.flash) clearInterval(Q.p.flash.timer);
  if (Q.d) clearTimeout(Q.d.timer);
  Q.p = { lvlCrush: null, lvlClip: null, clipSec: 0, barsSec: 0, solidSec: 0, solidHex: '', area: '', areaCand: '', areaN: 0, areaText: '—',
    comb: null, combSec: 0, noise: null, cropN: 0, flash: { on: false, hist: [], prev: null, trans: [], rate: 0, events: 0, busy: false } };
  Q.a = { toneHits: 0, tone: null, inRange: 0, stTotal: 0, avBase: [], avRecent: [], avDrift: null };
  Q.seg = { checked: 0, noKey: 0, recent: [], gop: null, keyGaps: [], lastKeyPts: null, lastVPts: null, lastSn: null, lastCc: null, ptsJumps: 0, fmp4: false,
    cdn: [], avOff: [] };
  Q.d = { url: '', isHls: null, master: null, variants: [], media: [], mediaUrl: '', target: null, live: null, lastKey: '', lastChange: 0, stale: '',
    ended: false, resets: 0, overTarget: new Set(), avgSeg: null, pdtEdge: null, glass: null, varRound: null, varFailRounds: 0, keyInfo: null,
    keyCheck: null, keyErr: false, seqDone: -1, adOpen: null, ads: 0, adOver: false, adNoReturn: 0, adMismatch: 0, httpErr: [], net: null, netAsked: 0, netSentAt: 0,
    hdrDeclared: null, langs: null, langMissing: [] };
  Q.qoe = null;
}
qReset();

// ------------------------------------------------------------ cards and rows
const Q_ADD = {
  Picture: ['Video levels', 'Bars / no signal', 'Picture area', 'Combing (interlace)', 'Noise', 'Picture quality (est.)', 'HDR signalling', 'Flashing lights'],
  Encoding: ['A/V timing drift'],
  'Audio compliance': ['Test tone', 'Loudness near target']
};
const Q_CARDS = [
  ['Delivery', ['Playlist updates', 'Segment timing', 'Behind real time', 'All quality levels', 'Keyframes at segment start', 'Timestamp jumps', 'CDN / cache',
    'HTTP errors (10 min)', 'DNS / connect / TLS', 'Certificate', 'Encryption keys', 'Ad breaks', 'Languages']],
  ['Service', ['Viewer experience', 'Availability (today)', 'Outages (today)', 'Time between failures', 'Unusual changes', 'Last 7 days']]
];
const qRowHtml = r => `<dt data-k="${r}">${r}</dt><dd data-k="${r}"><span class="dot"></span><span class="v">—</span></dd>`;
(function qBuild() {
  for (const [sec, rows] of Object.entries(Q_ADD)) {
    const dl = document.querySelector(`.card[data-sec="${sec}"] dl.rows`); if (!dl) continue;
    dl.insertAdjacentHTML('beforeend', rows.map(qRowHtml).join(''));
    dl.querySelectorAll('dd').forEach(dd => rowEls[dd.dataset.k] = dd);
  }
  const pane = document.getElementById('pane-stats');
  for (const [t, rows] of Q_CARDS) {
    const sec = document.createElement('section');
    sec.className = 'card'; sec.dataset.sec = t;
    if (t === 'Delivery') sec.hidden = true;   // shown for HTTP(S) streams
    sec.innerHTML = `<h3>${t}</h3><dl class="rows">${rows.map(qRowHtml).join('')}</dl>`;
    pane.appendChild(sec);
    sec.querySelectorAll('dd').forEach(dd => rowEls[dd.dataset.k] = dd);
  }
  // options: the flashing check (extra frames, so off by default) and the audio languages the stream should carry
  const pic = document.getElementById('optPicture'), lab = pic && pic.closest('label');
  if (lab) {
    lab.insertAdjacentHTML('afterend', `<label class="opt"><span>Flashing-light check (photosensitivity; uses a little more CPU)</span><input type="checkbox" id="optFlash"></label>
      <label class="opt"><span>Expected languages (e.g. en, es)</span><input type="text" id="optLangs" spellcheck="false" placeholder="optional"></label>`);
    const f = document.getElementById('optFlash'), l = document.getElementById('optLangs');
    f.checked = !!pro.cfg.flash; f.onchange = () => { pro.cfg.flash = f.checked; proSave(); };
    l.value = pro.cfg.langs || ''; l.onchange = () => { pro.cfg.langs = l.value.trim(); proSave(); };
  }
})();

// ------------------------------------------------------------ picture: same 160×90 frame as the picture checks
function qFrame(d, Y, mean, std, el) {
  const p = Q.p, W = 160, H = 90, n = W * H;
  const black = mean < 18 && std < 6;
  // solid colour (blue "no signal" screens and the like)
  if (std < 3 && !black) {
    p.solidSec++;
    let r = 0, g = 0, b = 0; for (let j = 0; j < d.length; j += 4) { r += d[j]; g += d[j + 1]; b += d[j + 2]; }
    p.solidHex = '#' + [r, g, b].map(v => Math.round(v / n).toString(16).padStart(2, '0')).join('');
  } else p.solidSec = 0;
  // colour bars: seven even bands across the top two thirds, in the standard colour order
  let bars = false;
  if (std > 30) {
    const want = ['111', '110', '011', '010', '101', '100', '001'];   // white yellow cyan green magenta red blue (R G B high/low)
    for (const [ox, ow] of [[0, W], [W / 8, W * 3 / 4]]) {   // full-width bars, or HD bars with grey side columns
    let hits = 0;
    for (let k = 0; k < 7; k++) {
      const x0 = Math.round(ox + k * ow / 7) + 2, x1 = Math.round(ox + (k + 1) * ow / 7) - 2;
      let r = 0, g = 0, b = 0, yy = 0, yy2 = 0, c = 0;
      for (let y = 4; y < 46; y += 2) for (let x = x0; x < x1; x++) {
        const i = y * W + x, j = i * 4; r += d[j]; g += d[j + 1]; b += d[j + 2]; yy += Y[i]; yy2 += Y[i] * Y[i]; c++;
      }
      r /= c; g /= c; b /= c; const ys = Math.sqrt(Math.max(0, yy2 / c - (yy / c) ** 2));
      const cls = [r, g, b].map(v => v > 130 ? '1' : v < 70 ? '0' : '?').join('');
      if (ys < 10 && cls === want[k]) hits++;
    }
    if (hits >= 6) bars = true;
    }
  }
  p.barsSec = bars ? p.barsSec + 1 : 0;
  // letterbox / pillarbox: black rows and columns at the edges
  if (!black && std > 10) {
    const rowBlack = y => { let m = 0; for (let x = 0; x < W; x += 2) m = Math.max(m, Y[y * W + x]); return m < 28; };
    const colBlack = x => { let m = 0; for (let y = 0; y < H; y += 2) m = Math.max(m, Y[y * W + x]); return m < 28; };
    let t = 0, b = 0, l = 0, r = 0;
    while (t < H / 3 && rowBlack(t)) t++;
    while (b < H / 3 && rowBlack(H - 1 - b)) b++;
    while (l < W / 3 && colBlack(l)) l++;
    while (r < W / 3 && colBlack(W - 1 - r)) r++;
    const lb = t >= 3 && b >= 3, pb = l >= 3 && r >= 3;
    p.box = { t: lb ? t : 0, b: lb ? b : 0, l: pb ? l : 0, r: pb ? r : 0 };
    const kind = lb && pb ? 'Windowbox' : lb ? 'Letterbox' : pb ? 'Pillarbox' : 'Full frame';
    let text = kind;
    if (kind !== 'Full frame' && el.videoWidth) {
      const ar = ((W - l - r) / (H - t - b)) * (el.videoWidth / el.videoHeight) / (W / H);
      text += ` · picture ≈ ${ar.toFixed(2)}:1${lb ? ` · bars ${Math.round(100 * t / H)}% / ${Math.round(100 * b / H)}%` : ''}${pb ? ` · sides ${Math.round(100 * l / W)}% / ${Math.round(100 * r / W)}%` : ''}`;
    }
    // only take a change after 3 seconds in a row, and log it (an aspect change on air is worth knowing)
    if (kind === p.areaCand) p.areaN++; else { p.areaCand = kind; p.areaN = 1; }
    if (p.areaN >= 3) {
      if (p.area && kind !== p.area) log(`Picture area changed: ${p.area} → ${kind}`, 'warn');
      p.area = kind; p.areaText = text;
    }
  }
  // levels: share of the picture (inside any letterbox bars) at full black / full white. The browser clamps values outside
  // the legal range, so this shows crushed blacks and clipped whites rather than "illegal" values.
  if (!black) {
    const bx = p.box || { t: 0, b: 0, l: 0, r: 0 };
    let lo = 0, hi = 0, cnt = 0;
    for (let y = bx.t; y < H - bx.b; y++) for (let x = bx.l; x < W - bx.r; x++) { const v = Y[y * W + x]; cnt++; if (v <= 3) lo++; else if (v >= 252) hi++; }
    if (cnt > 1000) { p.lvlCrush = qEma(p.lvlCrush, 100 * lo / cnt, 0.25); p.lvlClip = qEma(p.lvlClip, 100 * hi / cnt, 0.25); }
    p.clipSec = p.lvlClip > 25 ? p.clipSec + 1 : 0;
  }
  qFlashTick(el);
}

// combing and noise on the 128×128 centre crop at full resolution (every second call: every 2 s)
function qCrop(L, W) {
  const p = Q.p;
  if (++p.cropN % 2) return;
  let comb = 0, combN = 0, noiseN = 0;
  const nv = qCrop.nv || (qCrop.nv = new Float32Array(W * W));
  const thr = Math.max(14, 3.5 * (p.noise || 0)), tol = Math.max(8, 2 * (p.noise || 0));   // grain must not read as combing
  for (let y = 2; y < W - 3; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x, c = L[i], u = L[i - W], dn = L[i + W];
      // combing: this line differs from both neighbours in the same direction while those two agree (interlaced fields
      // of a moving picture woven together)
      // (period of two lines over four lines, so fine detail in a progressive picture rarely matches)
      const a = c - u, b = c - dn, d2 = L[i + 2 * W];
      if (Math.abs(u - dn) < tol) { combN++; if (((a > thr && b > thr) || (a < -thr && b < -thr)) && Math.abs(d2 - c) < tol) comb++; }
      // noise (Immerkær's operator; its median is little affected by edges and texture)
      nv[noiseN++] = Math.abs(4 * c - 2 * (L[i - 1] + L[i + 1] + u + dn) + L[i - W - 1] + L[i - W + 1] + L[i + W - 1] + L[i + W + 1]);
    }
  }
  if (combN > 500) { p.comb = qEma(p.comb, 100 * comb / combN, 0.3); p.combSec = p.comb > 3 ? p.combSec + 2 : 0; }
  if (noiseN > 500) { const med = nv.subarray(0, noiseN).sort()[noiseN >> 1]; p.noise = qEma(p.noise, Math.sqrt(Math.PI / 2) / 6 * 1.183 * med, 0.3); }   // median → mean of a half-normal
}

/** 0–100 estimate from blockiness, sharpness and noise (content-dependent; compare a feed with itself). */
function qPicScore() {
  if (pic.blocky == null) return null;
  if (pic.blocky > 4) return { v: null, why: 'graphics / test pattern' };
  let v = 100; const why = [];
  const pb = Math.min(45, Math.max(0, pic.blocky - 1.1) * 90); if (pb > 5) why.push('blocking');
  const ps = pic.sharp != null && pic.sharp < 40 ? Math.min(20, (40 - pic.sharp) / 2) : 0; if (ps > 5) why.push('soft');
  const pn = Q.p.noise != null ? Math.min(20, Math.max(0, Q.p.noise - 5) * 3) : 0; if (pn > 5) why.push('noisy');
  v -= pb + ps + pn;
  return { v: Math.round(Math.max(0, v)), why: why.join(', ') };
}

// flashing lights (optional): 10 tiny frames a second; a flash is a big brightness swing over a quarter of the screen.
// More than three flashes in any second fails the usual guidance (ITU-R BT.1702 / Ofcom). An indication, not a certified test.
let qFlashCanvas = null;
const qFlashLutT = Float32Array.from({ length: 256 }, (_, c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
const qFlashLut = c => qFlashLutT[c];
function qFlashTick(el) {
  const f = Q.p.flash, want = !!pro.cfg.flash && pic.enabled && !pro.cfg.light;
  if (want === f.on) return;
  f.on = want; clearInterval(f.timer); f.trans = []; f.prev = null; f.rate = 0;
  if (!want) return;
  const gen = Q.gen;
  f.timer = setInterval(async () => {
    // picture checks or this check turned off, Lightweight mode, or stopped: stop sampling (qFrame starts it again)
    if (!pro.cfg.flash || pro.cfg.picture === false || pro.cfg.light || !st.mode || st.userStopped) { clearInterval(f.timer); f.on = false; return; }
    const v = curVideo();
    if (gen !== Q.gen || !f.on || f.busy || !v || v.paused || !v.videoWidth || uiPaused()) return;
    f.busy = true;
    let bm; try { bm = await createImageBitmap(v, { resizeWidth: 16, resizeHeight: 9, resizeQuality: 'low' }); } catch { f.busy = false; return; }
    f.busy = false;
    if (!qFlashCanvas) qFlashCanvas = Object.assign(document.createElement('canvas'), { width: 16, height: 9 }).getContext('2d', { willReadFrequently: true });
    let px; try { qFlashCanvas.drawImage(bm, 0, 0); px = qFlashCanvas.getImageData(0, 0, 16, 9).data; } catch { return; } finally { bm.close(); }
    const lin = qFlashLut;
    const cur = new Float32Array(144);
    for (let i = 0, j = 0; i < 144; i++, j += 4) cur[i] = 0.2126 * lin(px[j]) + 0.7152 * lin(px[j + 1]) + 0.0722 * lin(px[j + 2]);
    if (f.prev) {
      let up = 0, down = 0;
      for (let i = 0; i < 144; i++) {
        const a = f.prev[i], b = cur[i];
        if (Math.abs(b - a) >= 0.1 && Math.min(a, b) < 0.8) { if (b > a) up++; else down++; }
      }
      const now = qMs(), dir = up >= 36 ? 1 : down >= 36 ? -1 : 0;   // a quarter of the screen
      if (dir && (!f.trans.length || f.trans[f.trans.length - 1].dir !== dir)) f.trans.push({ t: now, dir });
      f.trans = f.trans.filter(x => now - x.t < 1000);
      const rate = Math.floor(f.trans.length / 2);   // a flash = a pair of opposite changes
      if (rate > 3 && f.rate <= 3) f.events++;
      f.rate = rate;
    }
    f.prev = cur;
  }, 100);
}

// ------------------------------------------------------------ sound
function qAudioTick() {
  const a = Q.a;
  // steady tone: one FFT of the latest 512 samples every 2 s (the goniometer's own window)
  if (!(Q.tickN % 2) && pa.scope && pa.scope.l && pa.scope.l.length >= 512 && audioStats.active()) {
    const n = 512, l = pa.scope.l, r = pa.scope.r, x = new Float64Array(n);
    let rms = 0;
    for (let i = 0; i < n; i++) { const v = (l[i] + (r ? r[i] : l[i])) / 2; x[i] = v * hann[i]; rms += v * v; }
    rms = Math.sqrt(rms / n);
    const mag = fftMag(x);
    let k = 1; for (let i = 2; i < mag.length; i++) if (mag[i] > mag[k]) k = i;
    let tot = 0, pk = 0; for (let i = 1; i < mag.length; i++) { const e = mag[i] * mag[i]; tot += e; if (Math.abs(i - k) <= 2) pk += e; }
    const rate = audioStats.rate || 48000;
    if (rms > 0.003 && tot > 0 && pk / tot > 0.92) {
      const y0 = mag[k - 1] || 0, y1 = mag[k], y2 = mag[k + 1] || 0, off = (y0 - y2) / (2 * (y0 - 2 * y1 + y2) || 1);
      a.toneHits++; a.tone = { hz: (k + off) * rate / n, db: dB(rms * Math.SQRT2) };
    } else { a.toneHits = 0; }
  }
  // loudness near target: share of the time the short-term loudness is within ±3 LU of the target
  if (audioStats.active() && isFinite(audioStats.shortTerm) && audioStats.shortTerm > -60) {
    a.stTotal++; if (Math.abs(audioStats.shortTerm - complianceSpec().target) <= 3) a.inRange++;
  }
}
function qAvSample(ms) {
  const a = Q.a;
  if (ms == null || !isFinite(ms)) return;
  if (a.avBase.length < 8) { a.avBase.push(ms); return; }
  a.avRecent.push(ms); if (a.avRecent.length > 15) a.avRecent.shift();
  if (a.avRecent.length >= 5) a.avDrift = qMedian(a.avRecent) - qMedian(a.avBase);
}

// ------------------------------------------------------------ segments seen by the browser HLS engine (hls.js)
/** Minimal TS reader: video/audio PIDs from PAT/PMT, then each video PES start: PTS and whether it's a keyframe. */
function qTsScan(buf, limit) {
  const b = new Uint8Array(buf, 0, Math.min(buf.byteLength, limit || buf.byteLength));
  let o = 0;
  while (o + 376 < b.length && !(b[o] === 0x47 && b[o + 188] === 0x47)) o++;
  if (o + 188 > b.length || b[o] !== 0x47 || (o + 376 < b.length && b[o + 188] !== 0x47)) return null;
  let pmt = -1, vPid = -1, aPid = -1, vType = 0;
  const r = { first: null, keys: [], vpts: [], apts: null };
  const pts = q => ((b[q] & 0x0e) >> 1) * 1073741824 + b[q + 1] * 4194304 + (b[q + 2] >> 1) * 32768 + b[q + 3] * 128 + (b[q + 4] >> 1);
  for (; o + 188 <= b.length; o += 188) {
    if (b[o] !== 0x47) break;
    if (!(b[o + 1] & 0x40)) continue;   // only packets that start a table or a PES
    const pid = ((b[o + 1] & 0x1f) << 8) | b[o + 2], afc = (b[o + 3] >> 4) & 3, end = o + 188;
    let p = o + 4, rai = false;
    if (afc & 2) { const al = b[o + 4]; if (al > 0) rai = (b[o + 5] & 0x40) !== 0; p = o + 5 + al; }
    if (!(afc & 1) || p >= end) continue;
    if (pid === 0) {
      const s = p + 1 + b[p]; if (s + 12 > end || b[s] !== 0) continue;
      for (let i = s + 8; i + 4 <= end - 4; i += 4) { if ((b[i] << 8 | b[i + 1]) !== 0) { pmt = ((b[i + 2] & 0x1f) << 8) | b[i + 3]; break; } }
      continue;
    }
    if (pid === pmt) {
      const s = p + 1 + b[p]; if (s + 12 > end || b[s] !== 2) continue;
      const secEnd = Math.min(end, s + 3 + (((b[s + 1] & 0x0f) << 8) | b[s + 2]) - 4);
      let i = s + 12 + (((b[s + 10] & 0x0f) << 8) | b[s + 11]);
      while (i + 5 <= secEnd) {
        const t = b[i], ep = ((b[i + 1] & 0x1f) << 8) | b[i + 2];
        if ([0x01, 0x02, 0x1b, 0x24].includes(t) && vPid < 0) { vPid = ep; vType = t; }
        else if ([0x03, 0x04, 0x0f, 0x11, 0x81, 0x87].includes(t) && aPid < 0) aPid = ep;
        i += 5 + (((b[i + 3] & 0x0f) << 8) | b[i + 4]);
      }
      continue;
    }
    if ((pid !== vPid && pid !== aPid) || p + 14 > end || b[p] !== 0 || b[p + 1] !== 0 || b[p + 2] !== 1 || !(b[p + 7] & 0x80)) continue;
    const t = pts(p + 9);
    if (pid === aPid) { if (r.apts == null) r.apts = t; continue; }
    const key = rai || qNalKey(b, p + 9 + b[p + 8], end, vType);
    r.vpts.push(t); if (key) r.keys.push(t);
    if (r.first == null) r.first = key;
  }
  return r;
}
/** Keyframe start codes in the first packet of a video PES: H.264 IDR/SPS, HEVC IRAP/VPS/SPS, MPEG-2 sequence header / I-picture. */
function qNalKey(b, s, end, t) {
  for (let i = s; i + 5 < end; i++) {
    if (b[i] !== 0 || b[i + 1] !== 0 || b[i + 2] !== 1) continue;
    const h = b[i + 3];
    if (t === 0x1b) { const n = h & 0x1f; if (n === 5 || n === 7) return true; }
    else if (t === 0x24) { const n = (h >> 1) & 0x3f; if ((n >= 16 && n <= 21) || (n >= 32 && n <= 34)) return true; }
    else { if (h === 0xb3) return true; if (h === 0x00 && ((b[i + 5] >> 3) & 7) === 1) return true; }
  }
  return false;
}
function qSegStat(r, frag) {
  const g = Q.seg;
  if (!r) { g.fmp4 = true; return; }
  if (r.first == null) return;   // no video in this segment (audio rendition)
  g.checked++; if (!r.first) g.noKey++;
  g.recent.push(!!r.first); if (g.recent.length > 20) g.recent.shift();
  // GOP: spacing of keyframes, also across the boundary from the previous segment
  const sn = frag && frag.sn, cc = frag && frag.cc, next = g.lastSn != null && sn === g.lastSn + 1 && cc === g.lastCc;
  let prevKey = next ? g.lastKeyPts : null;
  for (const k of r.keys) { if (prevKey != null) { const d = (k - prevKey) / 90000; if (d > 0.1 && d < 20) { g.keyGaps.push(d); if (g.keyGaps.length > 20) g.keyGaps.shift(); } } prevKey = k; }
  if (r.keys.length) g.lastKeyPts = r.keys[r.keys.length - 1];
  if (g.keyGaps.length >= 2) g.gop = qMedian(g.keyGaps);
  // timestamp jumps between consecutive segments (not across a flagged discontinuity)
  if (next && g.lastVPts != null && r.vpts.length) { const d = (r.vpts[0] - g.lastVPts) / 90000; if (d < -0.5 || d > 3 + (frag.duration || 0)) g.ptsJumps++; }
  if (r.vpts.length) g.lastVPts = Math.max(...r.vpts);
  g.lastSn = sn; g.lastCc = cc;
  if (r.apts != null && r.vpts.length) qAvSample((r.apts - r.vpts[0]) / 90);
}
function qSegment(data, ctx, xhr) {
  const frag = ctx && ctx.frag;
  if (!frag || frag.type !== 'main') return;
  qSegStat(qTsScan(data), frag);
  try { if (xhr && xhr.getAllResponseHeaders) qCdn(xhr.getAllResponseHeaders()); } catch { }
}
/** CDN cache headers of a segment response. */
function qCdn(raw) {
  const h = {}; String(raw || '').split(/\r?\n/).forEach(l => { const i = l.indexOf(':'); if (i > 0) h[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); });
  const st = h['x-cache'] || h['cf-cache-status'] || h['x-cache-status'] || h['x-proxy-cache'] || h['cdn-cache'] || h['x-litespeed-cache'] || '';
  const cdn = h['x-amz-cf-pop'] || /cloudfront/i.test((h['via'] || '') + st) ? 'CloudFront' : h['cf-ray'] ? 'Cloudflare' : /akamai/i.test(JSON.stringify(h)) ? 'Akamai'
    : h['x-served-by'] && /cache-/.test(h['x-served-by']) ? 'Fastly' : h['x-azure-ref'] ? 'Azure Front Door' : h['x-goog-hash'] || /google/i.test(h['server'] || '') ? 'Google' : (h['server'] || '');
  const e = { hit: /hit/i.test(st) ? 1 : /miss|expired|bypass|dynamic/i.test(st) ? 0 : null, age: h['age'] != null ? +h['age'] : null, cdn };
  Q.seg.cdn.push(e); if (Q.seg.cdn.length > 50) Q.seg.cdn.shift();
}

// ------------------------------------------------------------ playlist prober (any engine)
function qWithToken(u) {
  try {
    const tok = tokenParam(Q.d.url), base = new URL(Q.d.url), x = new URL(u);
    if (tok && x.host === base.host && !x.searchParams.has('token')) x.searchParams.set('token', tok);
    return x.toString();
  } catch { return u; }
}
// Phone app: the page can't read servers that send no CORS headers (the desktop's web view runs without that check),
// so the app makes the request and hands back status, headers and body.
const qHostWait = new Map(); let qHostId = 0;
function qHostResult(m) { const f = qHostWait.get(m.id); if (f) { qHostWait.delete(m.id); f(m); } }
function qHostFetch(url, opt, t0) {
  return new Promise(resolve => {
    const id = ++qHostId, timeout = opt.timeout || 8000;
    const to = setTimeout(() => { qHostWait.delete(id); resolve({ ok: false, status: 0, error: 'timed out', ms: qMs() - t0 }); }, timeout + 1000);
    qHostWait.set(id, m => {
      clearTimeout(to);
      const r = { ok: !!m.ok, status: m.status || 0, headers: new Headers(m.headers || {}), ms: m.ms != null ? m.ms : qMs() - t0 };
      if (m.error) r.error = m.error;
      if (opt.head) { const b = atob(m.b64 || ''), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); r.buf = u.buffer; }
      else r.text = m.text || '';
      resolve(r);
    });
    send({ type: 'httpFetch', id, url: qWithToken(url), headers: opt.headers || {}, head: opt.head || 0, timeout });
  });
}
async function qFetch(url, opt = {}) {
  if (window.SS_MOBILE && /^https?:/i.test(url)) return qHostFetch(url, opt, qMs());
  const ctl = new AbortController(), t0 = qMs(), to = setTimeout(() => ctl.abort(), opt.timeout || 8000);
  try {
    const r = await fetch(qWithToken(url), { cache: 'no-store', signal: ctl.signal, headers: opt.headers || {} });
    if (opt.head) {   // only the first bytes: read one chunk or two, then stop the download
      const rd = r.body && r.body.getReader(), parts = []; let got = 0;
      while (rd && got < (opt.head || 65536)) { const { value, done } = await rd.read(); if (done) break; parts.push(value); got += value.length; }
      try { ctl.abort(); } catch { }
      const out = new Uint8Array(got); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
      return { ok: r.ok, status: r.status, buf: out.buffer, headers: r.headers, ms: qMs() - t0 };
    }
    return { ok: r.ok, status: r.status, text: await r.text(), headers: r.headers, ms: qMs() - t0 };
  } catch (e) { return { ok: false, status: 0, error: ctl.signal.aborted ? 'timed out' : (e.message || 'failed'), ms: qMs() - t0 }; }
  finally { clearTimeout(to); }
}
function qHttpErr(code, what) {
  const now = Date.now(); Q.d.httpErr.push({ t: now, code: code || 'no answer', what });
  Q.d.httpErr = Q.d.httpErr.filter(e => now - e.t < 600000);
}
const qAttrs = line => { const o = {}; line.replace(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g, (_, k, v) => { o[k] = v.replace(/^"|"$/g, ''); return ''; }); return o; };
function qParseMaster(text, base) {
  const lines = text.split(/\r?\n/), variants = [], media = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (l.startsWith('#EXT-X-STREAM-INF:')) {
      const a = qAttrs(l.slice(18)); let u = '';
      for (let j = i + 1; j < lines.length; j++) { const n = lines[j].trim(); if (n && !n.startsWith('#')) { u = n; i = j; break; } }
      if (u) variants.push({ url: new URL(u, base).toString(), bw: +a.BANDWIDTH || 0, res: a.RESOLUTION || '', range: a['VIDEO-RANGE'] || '' });
    } else if (l.startsWith('#EXT-X-MEDIA:')) {
      const a = qAttrs(l.slice(13)); media.push({ type: a.TYPE, lang: a.LANGUAGE || '', name: a.NAME || '', url: a.URI ? new URL(a.URI, base).toString() : '' });
    }
  }
  return { variants, media };
}
function qParseMedia(text, base) {
  const lines = text.split(/\r?\n/), segs = [];
  const m = { target: null, seq: 0, ended: /#EXT-X-ENDLIST/.test(text), live: !/#EXT-X-ENDLIST/.test(text) && !/#EXT-X-PLAYLIST-TYPE:VOD/.test(text), key: null, segs };
  let dur = null, pdt = null, cues = [], key = null;
  for (const raw of lines) {
    const l = raw.trim(); if (!l) continue;
    if (l.startsWith('#EXT-X-TARGETDURATION:')) m.target = +l.slice(22);
    else if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) m.seq = +l.slice(22);
    else if (l.startsWith('#EXTINF:')) dur = parseFloat(l.slice(8));
    else if (l.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) pdt = Date.parse(l.slice(25));
    else if (l.startsWith('#EXT-X-KEY:')) { const a = qAttrs(l.slice(11)); key = { method: a.METHOD, uri: a.URI ? new URL(a.URI, base).toString() : '', fmt: a.KEYFORMAT || '' }; m.key = key; }
    else if (/^#EXT-X-CUE-OUT(?!-CONT)/.test(l)) { const a = qAttrs(l); const v = a.DURATION || (l.split(':')[1] || '').replace(/[^0-9.]/g, ''); cues.push({ out: true, dur: parseFloat(v) || null }); }
    else if (l.startsWith('#EXT-X-CUE-IN')) cues.push({ in: true });
    else if (l.startsWith('#EXT-X-DATERANGE:')) {
      const a = qAttrs(l.slice(17));
      if (a['SCTE35-OUT']) cues.push({ out: true, dur: parseFloat(a['PLANNED-DURATION'] || a.DURATION) || null, id: a.ID });
      if (a['SCTE35-IN']) cues.push({ in: true, id: a.ID });
    }
    else if (!l.startsWith('#')) {
      segs.push({ url: new URL(l, base).toString(), dur, pdt, cues, seq: m.seq + segs.length });
      if (pdt != null && dur) pdt += dur * 1000; else pdt = null;
      dur = null; cues = [];
    }
  }
  return m;
}
function qIsHlsUrl(u) { return /\.m3u8?(\?|$)/i.test(u) || st.mode === 'hls'; }

async function qProbeLoop(gen) {
  const d = Q.d;
  const again = (sec) => { if (gen === Q.gen) d.timer = setTimeout(() => qProbeLoop(gen), sec * 1000); };
  if (gen !== Q.gen || !st.mode || st.userStopped) return;
  if (st.paused || uiPaused() && document.hidden) { again(5); return; }   // nobody is looking and nothing changes: check less often
  // first time: is it a playlist, and is it a master playlist?
  if (!d.mediaUrl) {
    const r = await qFetch(d.url);
    if (gen !== Q.gen) return;
    if (!r.ok) { qHttpErr(r.status || r.error, 'playlist'); again(10); return; }
    if (!/^\s*#EXTM3U/.test(r.text)) { d.isHls = false; return; }
    d.isHls = true;
    if (/#EXT-X-STREAM-INF/.test(r.text)) {
      const mp = qParseMaster(r.text, d.url);
      d.variants = mp.variants; d.media = mp.media;
      const best = [...mp.variants].sort((a, b) => b.bw - a.bw)[0];
      d.hdrDeclared = best && best.range || null;
      d.mediaUrl = best ? best.url : d.url;
    } else d.mediaUrl = d.url;
  }
  // the media playlist hls.js is playing, when known (so the figures match the picture)
  try { const h = hlsS.hls, lv = st.mode === 'hls' && h && h.levels && h.levels[h.currentLevel]; if (lv && lv.url) d.mediaUrl = Array.isArray(lv.url) ? lv.url[0] : lv.url; } catch { }
  const r = await qFetch(d.mediaUrl);
  if (gen !== Q.gen) return;
  if (!r.ok) { qHttpErr(r.status || r.error, 'media playlist'); again(Math.max(2, d.target || 6)); return; }
  const m = qParseMedia(r.text, d.mediaUrl);
  d.target = m.target; d.live = m.live; d.keyInfo = m.key;
  const now = Date.now(), last = m.segs[m.segs.length - 1];
  const key = `${m.seq}|${m.segs.length}|${last ? last.url : ''}`;
  if (d.lastSeq != null && m.seq < d.lastSeq && m.live) { d.resets++; log(`Playlist restarted (media sequence went back from ${d.lastSeq} to ${m.seq})`, 'warn'); }
  d.lastSeq = m.seq;
  if (key !== d.lastKey) { d.lastKey = key; d.lastChange = now; }
  if (m.ended && d.live === false && d.wasLive && !d.ended) { d.ended = true; log('The playlist now ends (EXT-X-ENDLIST): the live stream was stopped', 'warn'); }
  if (m.live) d.wasLive = true;
  for (const sgm of m.segs) if (m.target && Math.round(sgm.dur) > m.target) d.overTarget.add(sgm.url);
  if (d.overTarget.size > 500) d.overTarget = new Set([...d.overTarget].slice(-200));
  d.avgSeg = m.segs.length ? m.segs.reduce((a, x) => a + (x.dur || 0), 0) / m.segs.length : null;
  d.pdtEdge = last && last.pdt != null ? now - (last.pdt + (last.dur || 0) * 1000) : null;
  // ad breaks: process segments not seen before
  for (const sgm of m.segs) {
    if (sgm.seq <= d.seqDone) continue;
    for (const c of sgm.cues) {
      if (c.out) { if (d.adOpen) d.adNoReturn++; d.adOpen = { t: now, dur: c.dur, id: c.id }; d.ads++; d.adOver = false; }
      else if (c.in && d.adOpen) {
        const lasted = (now - d.adOpen.t) / 1000;
        if (d.adOpen.dur && Math.abs(lasted - d.adOpen.dur) > Math.max(4, 2 * (m.target || 6))) d.adMismatch++;
        d.adOpen = null; d.adOver = false;
      }
    }
  }
  if (last) d.seqDone = Math.max(d.seqDone, last.seq);
  if (d.adOpen && d.adOpen.dur && (now - d.adOpen.t) / 1000 > d.adOpen.dur + 2 * (m.target || 6) + 10) {
    if (!d.adOver) { d.adOver = true; d.adNoReturn++; }
  }
  // encryption key: fetch it every 5 minutes (AES-128 keys are 16 bytes)
  const k = m.key;
  if (k && k.method === 'AES-128' && k.uri && /^https?:/i.test(k.uri) && (!d.keyCheck || now - d.keyCheck.t > 300000 || d.keyCheck.uri !== k.uri)) {
    const kr = await qFetch(k.uri, { head: 64 });
    d.keyCheck = { t: now, uri: k.uri, ok: kr.ok && kr.buf && kr.buf.byteLength >= 16, status: kr.status || kr.error };
    d.keyErr = !d.keyCheck.ok; if (d.keyErr) qHttpErr(kr.status || kr.error, 'key');
  }
  // every quality level, once a minute
  if (!d.varRound || now - d.varRound.t > 60000) qVariantRound(gen);
  again(m.live ? Math.max(2, Math.min(10, m.target || 6)) : 60);
}
async function qVariantRound(gen) {
  const d = Q.d, list = d.variants.length ? d.variants.slice(0, 8) : [{ url: d.mediaUrl, res: '' }];
  d.varRound = { t: Date.now(), results: d.varRound ? d.varRound.results : [] };
  const out = [];
  for (const v of list) {
    if (gen !== Q.gen) return;
    const name = v.res ? v.res.split('x')[1] + 'p' : v.bw ? fmt.bps(v.bw) : 'stream';
    const pr = await qFetch(v.url);
    if (!pr.ok) { out.push({ name, ok: false, why: pr.status ? `playlist HTTP ${pr.status}` : `playlist ${pr.error}` }); qHttpErr(pr.status || pr.error, name + ' playlist'); continue; }
    const m = qParseMedia(pr.text, v.url), last = m.segs[m.segs.length - 1];
    if (!last) { out.push({ name, ok: false, why: 'empty playlist' }); continue; }
    const sr = await qFetch(last.url, { head: 65536, headers: { Range: 'bytes=0-65535' } });
    if (!sr.ok) { out.push({ name, ok: false, why: sr.status ? `segment HTTP ${sr.status}` : `segment ${sr.error}` }); qHttpErr(sr.status || sr.error, name + ' segment'); continue; }
    const u8 = new Uint8Array(sr.buf), ts = qTsScan(sr.buf);
    const isMp4 = u8.length > 8 && /ftyp|styp|moof|sidx/.test(String.fromCharCode(...u8.slice(4, 8)));
    const isId3 = u8[0] === 0x49 && u8[1] === 0x44 && u8[2] === 0x33;
    if (!ts && !isMp4 && !isId3 && !/aac|mp3|vtt/i.test(last.url)) { out.push({ name, ok: false, why: 'segment is not media' }); continue; }
    out.push({ name, ok: true, ms: Math.round(sr.ms) });
    if (st.mode !== 'hls') {   // the browser engine sees every segment itself; for the others use these samples
      if (ts) { if (ts.first != null) { Q.seg.checked++; if (!ts.first) Q.seg.noKey++; Q.seg.recent.push(!!ts.first); if (Q.seg.recent.length > 20) Q.seg.recent.shift(); } }
      else if (isMp4) Q.seg.fmp4 = true;
      try { const hs = []; sr.headers.forEach((val, key) => hs.push(key + ': ' + val)); qCdn(hs.join('\n')); } catch { }
    }
  }
  if (gen !== Q.gen) return;
  d.varRound.results = out;
  d.varFailRounds = out.some(x => !x.ok) ? d.varFailRounds + 1 : 0;
}

// ------------------------------------------------------------ DNS / connect / TLS and the certificate (asked of the host)
function qNet(m) { Q.d.net = m; }
if (host) host.addEventListener('message', e => { const m = e.data; if (m && m.type === 'netCheck') qNet(m); });

// ------------------------------------------------------------ service: availability, outages, viewer experience, baseline
const qDay = () => { const t = new Date(); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; };
const QS = {
  days: (() => { try { return JSON.parse(localStorage.getItem('ss-avail') || '{}'); } catch { return {}; } })(),
  downRun: 0, upRun: 0, inOutage: false, outStart: 0, saveT: 0,
  base: {}   // metric -> { mean, var, n, odd, oddSince, msg }
};
function qToday() { const k = qDay(); return QS.days[k] || (QS.days[k] = { mon: 0, up: 0, outages: 0, longest: 0 }); }
function qSaveDays(force) {
  if (!force && Date.now() - QS.saveT < 30000) return;
  QS.saveT = Date.now();
  const keys = Object.keys(QS.days).sort(); while (keys.length > 14) delete QS.days[keys.shift()];
  try { localStorage.setItem('ss-avail', JSON.stringify(QS.days)); } catch { }
}
function qServiceTick(s) {
  if (st.paused) return;
  const up = !!(s && s.connected) && !metrics.inStall;
  if (up) Q.everUp = true;
  if (!Q.everUp && Q.tickN < 15) return;   // still starting up: not counted yet (a stream that never starts counts as down after 15 s)
  const day = qToday(); day.mon++;
  if (up) day.up++;
  if (!up) { QS.downRun++; QS.upRun = 0; } else { QS.upRun++; }
  if (!QS.inOutage && QS.downRun >= 5) { QS.inOutage = true; QS.outStart = Date.now() - QS.downRun * 1000; day.outages++; }
  if (QS.inOutage) day.longest = Math.max(day.longest, (Date.now() - QS.outStart) / 1000);
  if (QS.inOutage && QS.upRun >= 3) { QS.inOutage = false; log(`Outage over: down for ${qDur((Date.now() - QS.outStart) / 1000 - 3)}`, 'warn'); }
  if (up) QS.downRun = 0;
  qSaveDays();
}
window.addEventListener('beforeunload', () => qSaveDays(true));

/** Viewer-experience score (0–100): startup, rebuffering, stalls, quality level, switches, dropped frames, audio loss. */
function qQoe(s) {
  if (!s || metrics.sessionSec < 20) return null;
  let v = 100; const why = [];
  const pen = (p, text) => { if (p >= 1) { v -= p; why.push(text); } };
  if (metrics.startup != null && metrics.startup > 2) pen(Math.min(15, (metrics.startup - 2) * 3), `slow start ${metrics.startup.toFixed(1)} s`);
  const rb = metrics.rebufferPct; if (rb > 0) pen(Math.min(40, rb * 8), `rebuffering ${rb.toFixed(1)}%`);
  const hours = metrics.sessionSec / 3600; if (metrics.sessionSec > 60 && metrics.stallCount) pen(Math.min(15, metrics.stallCount / hours * 1.5), `${metrics.stallCount} stalls`);
  try {
    const h = hlsS.hls;
    if (st.mode === 'hls' && h && h.levels && h.levels.length > 1 && h.currentLevel >= 0) {
      const top = Math.max(...h.levels.map(l => l.bitrate || 0)), cur = h.levels[h.currentLevel];
      if (top && cur && cur.bitrate) pen((1 - cur.bitrate / top) * 20, `quality ${cur.height ? cur.height + 'p' : fmt.bps(cur.bitrate)} of ${Math.max(...h.levels.map(l => l.height || 0)) || ''}${Math.max(...h.levels.map(l => l.height || 0)) ? 'p' : 'top'}`);
      const sw = Math.max(0, (hlsS.last.switches || 1) - 1) / Math.max(1, metrics.sessionSec / 60); pen(Math.min(10, sw * 5), 'quality switching');
    }
  } catch { }
  pen(Math.min(15, metrics.dropPct * 3), `dropped frames ${metrics.dropPct.toFixed(1)}%`);
  pen(Math.min(10, metrics.audioLossPct * 5), 'audio loss');
  v = Math.round(Math.max(0, v));
  return { v, label: v >= 90 ? 'Excellent' : v >= 75 ? 'Good' : v >= 55 ? 'Fair' : 'Poor', why };
}

/** Learns each metric's normal level for this stream (slow average) and flags changes held for 30 s. */
const Q_BASE = [
  { k: 'bitrate', name: 'Bitrate', get: s => s.netBps, rel: 0.4, fmt: v => fmt.bps(v) },
  { k: 'fps', name: 'Frame rate', get: s => metrics.last && metrics.last.fpsDecoded, rel: 0.15, fmt: v => v.toFixed(1) + ' fps' },
  { k: 'load', name: 'Segment load time', get: s => s.hls && s.hls.loadMs, rel: 1.0, abs: 300, fmt: v => Math.round(v) + ' ms' },
  { k: 'rtt', name: 'Round-trip time', get: s => s.rttMs, rel: 1.0, abs: 50, fmt: v => Math.round(v) + ' ms' },
  { k: 'loud', name: 'Loudness', get: () => audioStats.active() && isFinite(audioStats.shortTerm) && audioStats.shortTerm > -70 ? audioStats.shortTerm : null, absOnly: 8, fmt: v => v.toFixed(1) + ' LUFS' }
];
function qBaselineTick(s) {
  if (!s || st.paused || metrics.inStall || metrics.sessionSec < 30) return;
  for (const m of Q_BASE) {
    let v; try { v = m.get(s); } catch { v = null; }
    if (v == null || !isFinite(v)) continue;
    const b = QS.base[m.k] || (QS.base[m.k] = { mean: null, var: 0, n: 0, odd: 0, msg: '' });
    if (b.n < 120) { b.n++; const a = 1 / b.n; const old = b.mean ?? v; b.mean = old + (v - old) * a; b.var = (1 - a) * (b.var + a * (v - old) ** 2); continue; }
    const dev = v - b.mean, sd = Math.sqrt(b.var);
    const limit = m.absOnly != null ? m.absOnly : Math.max(4 * sd, m.rel * Math.abs(b.mean), m.abs || 0);
    if (Math.abs(dev) > limit) {
      b.odd++;
      b.msg = m.absOnly != null ? `${m.name} ${dev > 0 ? '+' : ''}${dev.toFixed(1)} LU from normal (${m.fmt(v)} vs ${m.fmt(b.mean)})`
        : `${m.name} ${Math.round(100 * Math.abs(dev) / Math.max(1e-9, Math.abs(b.mean)))}% ${dev > 0 ? 'above' : 'below'} normal (${m.fmt(v)} vs ${m.fmt(b.mean)})`;
      if (b.odd > 600) { b.n = 0; b.mean = null; b.var = 0; b.odd = 0; }   // ten minutes at the new level: that's the new normal
    } else {
      b.odd = 0;
      const a = 1 / 300; b.var = (1 - a) * (b.var + a * dev * dev); b.mean += dev * a;   // slow (about 5 minutes) so a fault doesn't become "normal"
    }
  }
}
const qOdd = () => Object.values(QS.base).filter(b => b.odd >= 30).map(b => b.msg);
function qResetBaseline() { QS.base = {}; }

// ------------------------------------------------------------ once a second, with the other stats
function qIngest(s) {
  Q.tickN = (Q.tickN || 0) + 1;
  const url = st.url || '';
  const http = /^https?:/i.test(url);
  const dsec = document.querySelector('.card[data-sec="Delivery"]');
  if (dsec && dsec.hidden === http) dsec.hidden = !http;
  if (http && Q.d.url !== url) {
    clearTimeout(Q.d.timer); const keep = Q.d.net && Q.d.net.host === (() => { try { return new URL(url).hostname; } catch { return ''; } })() ? Q.d.net : null;
    Q.d.url = url; Q.d.net = keep; Q.d.netSentAt = 0; qResetBaseline();
    if (qIsHlsUrl(url)) { const gen = Q.gen; setTimeout(() => qProbeLoop(gen), 3000); }
    else Q.d.isHls = false;
  }
  // DNS / connect / TLS / certificate: a few seconds after start, then every 5 minutes
  if (http && metrics.sessionSec > 5 && Date.now() - Q.d.netSentAt > 300000) { Q.d.netSentAt = Date.now(); send({ type: 'netCheck', url }); }
  if (s && s.ts && s.ts.avOffsetMs != null && st.mode !== 'hls') qAvSample(s.ts.avOffsetMs);
  Q.p.noiseSec = pic.enabled && Q.p.noise != null && Q.p.noise > 10 ? (Q.p.noiseSec || 0) + 1 : 0;   // very noisy, held
  qAudioTick();
  qServiceTick(s);
  qBaselineTick(s);
  Q.qoe = qQoe(s);
  qRender(s);
}

function qRender(s) {
  const p = Q.p, a = Q.a, g = Q.seg, d = Q.d;
  // picture
  if (!pic.enabled) qPicTile(null);
  if (!pic.enabled) ['Video levels', 'Bars / no signal', 'Picture area', 'Combing (interlace)', 'Noise', 'Picture quality (est.)', 'Flashing lights'].forEach(k => setRow(k, '—'));
  else {
    setRow('Video levels', p.lvlClip == null ? '—' : `${p.lvlCrush.toFixed(1)}% full black · ${p.lvlClip.toFixed(1)}% full white`, p.lvlClip == null ? '' : p.lvlClip > 25 ? 'warn' : 'good',
      'Share of the picture at full black (crushed) and full white (clipped). Some is normal (dark scenes, bright highlights); a lot for a long time means wrong exposure or levels. The browser clamps out-of-range values, so these are counted at the limits.');
    setRow('Bars / no signal', p.barsSec >= 3 ? `Colour bars for ${qDur(p.barsSec)}` : p.solidSec >= 3 ? `Solid colour ${p.solidHex} for ${qDur(p.solidSec)} (no signal / slate?)` : 'no',
      p.barsSec >= 5 || p.solidSec >= 5 ? 'warn' : 'good', 'Colour bars or a single flat colour (a typical "no signal" screen) instead of programme');
    setRow('Picture area', p.areaText, '', 'Black bars at the top and bottom (letterbox) or the sides (pillarbox), and the shape of the picture inside them. Changes are logged.');
    setRow('Combing (interlace)', p.comb == null ? '—' : `${p.comb.toFixed(1)}%${p.comb > 3 ? ' (combing visible on motion)' : ''}`, p.comb == null ? '' : p.comb > 3 ? 'warn' : 'good',
      'Comb-like lines on moving objects: interlaced video shown without deinterlacing, or the wrong field order upstream');
    setRow('Noise', p.noise == null ? '—' : `${p.noise.toFixed(1)}${p.noise > 10 ? ' (very noisy)' : p.noise > 6 ? ' (noisy)' : ' (clean)'}`,
      p.noise == null ? '' : p.noise > 10 ? 'warn' : 'good', 'Estimated grain / noise level in the centre of the picture, in 8-bit levels (0 = clean; film grain is often 2–5).');
    const qs = qPicScore();
    qPicTile(qs);
    setRow('Picture quality (est.)', !qs ? '—' : qs.v == null ? `n/a (${qs.why})` : `${qs.v}${qs.why ? ' · ' + qs.why : ' · clean'}`, !qs || qs.v == null ? '' : qs.v >= 75 ? 'good' : qs.v >= 55 ? 'warn' : 'bad',
      'Estimate from blockiness, sharpness and noise. Depends on the content: compare a feed with itself over time rather than with other feeds.');
    const f = p.flash;
    setRow('Flashing lights', !pro.cfg.flash ? 'off (Options → Performance)' : !f.on ? '—' : f.rate > 3 ? `${f.rate} flashes/s: above the limit of 3` : `OK (${f.rate}/s)${f.events ? ` · ${f.events} times over the limit` : ''}`,
      !f.on ? '' : f.rate > 3 ? 'bad' : f.events ? 'warn' : 'good', 'More than three large brightness flashes in a second can trigger seizures in people with photosensitive epilepsy (guidance: ITU-R BT.1702, Ofcom). An indication only, not a certified test.');
  }
  const fi = s && s.ffInfo, sig = fi && fi.colorTransfer ? (/2084/.test(fi.colorTransfer) ? 'PQ' : /b67|hlg/i.test(fi.colorTransfer) ? 'HLG' : 'SDR') : null;
  const dec = d.hdrDeclared ? (d.hdrDeclared === 'PQ' ? 'PQ' : d.hdrDeclared === 'HLG' ? 'HLG' : 'SDR') : null;
  setRow('HDR signalling', !sig && !dec ? '—' : sig && dec ? (sig === dec ? `${sig} (playlist and stream agree)` : `Mismatch: playlist says ${dec}, stream is ${sig}`) : dec ? `${dec} (from the playlist)` : `${sig} (from the stream)`,
    sig && dec && sig !== dec ? 'warn' : sig || dec ? 'good' : '', 'HDR labelled in the playlist (VIDEO-RANGE) against what the video itself signals. A mismatch makes players show HDR washed out or SDR too dark.');
  // sound
  setRow('Test tone', a.toneHits >= 3 && a.tone ? `Steady tone ≈ ${a.tone.hz >= 1000 ? (a.tone.hz / 1000).toFixed(2) + ' kHz' : Math.round(a.tone.hz) + ' Hz'} at ${a.tone.db.toFixed(0)} dBFS` : audioStats.active() ? 'none' : '—',
    a.toneHits >= 3 ? 'warn' : audioStats.active() ? 'good' : '', 'A single steady tone instead of programme sound (for example a 1 kHz line-up tone left running)');
  setRow('Loudness near target', a.stTotal >= 30 ? `${Math.round(100 * a.inRange / a.stTotal)}% of the time within ±3 LU of ${complianceSpec().target} LUFS` : '—',
    a.stTotal >= 30 ? (a.inRange / a.stTotal >= 0.7 ? 'good' : a.inRange / a.stTotal >= 0.4 ? 'warn' : '') : '', 'How steady the loudness is over the programme: short-term loudness (3 s) compared with the target, silence left out');
  setRow('A/V timing drift', a.avDrift == null ? (a.avBase.length ? 'measuring…' : '—') : `${a.avDrift >= 0 ? '+' : ''}${Math.round(a.avDrift)} ms since start${Math.abs(a.avDrift) < 40 ? ' (steady)' : ''}`,
    a.avDrift == null ? '' : Math.abs(a.avDrift) > 200 ? 'bad' : Math.abs(a.avDrift) > 80 ? 'warn' : 'good',
    'Change in the gap between audio and video timestamps since the stream started. Drift makes lips go out of sync over time. (Sync that is wrong in the content itself needs a test signal to measure.)');
  // delivery
  const nowMs = Date.now();
  if (!d.isHls) ['Playlist updates', 'Segment timing', 'Behind real time', 'All quality levels', 'Encryption keys', 'Ad breaks', 'Languages'].forEach(k => setRow(k, d.isHls === false ? 'n/a (not HLS)' : '—'));
  else {
    const age = (nowMs - d.lastChange) / 1000, tgt = d.target || 6;
    d.stale = d.live && age > 3 * tgt ? 'bad' : d.live && age > 1.5 * tgt ? 'warn' : '';
    setRow('Playlist updates', d.ended ? 'Ended (EXT-X-ENDLIST)' : !d.live ? 'VOD (does not update)' : d.stale ? `STALE: no new segment for ${Math.round(age)} s (target ${tgt} s)` : `Updating · last new segment ${Math.round(age)} s ago${d.resets ? ` · ${d.resets} restarts` : ''}`,
      d.ended ? 'warn' : d.stale || (d.resets ? 'warn' : 'good'), 'A live playlist must add a segment about every target duration. When it stops, the encoder or packager has frozen even if players keep looping the last segments.');
    setRow('Segment timing', d.avgSeg ? `${d.avgSeg.toFixed(2)} s average (target ${tgt} s)${d.overTarget.size ? ` · ${d.overTarget.size} longer than target` : ''}` : '—', d.overTarget.size ? 'warn' : d.avgSeg ? 'good' : '',
      'Segments longer than the target duration break the HLS rules and make players stall at the live edge');
    let behind = null;
    try { const h = hlsS.hls; if (st.mode === 'hls' && h && h.playingDate) behind = (nowMs - h.playingDate.getTime()) / 1000; } catch { }
    setRow('Behind real time', d.pdtEdge == null ? 'no clock time in the playlist (PROGRAM-DATE-TIME)' : `${behind != null ? `picture ${behind.toFixed(1)} s · ` : ''}playlist edge ${(d.pdtEdge / 1000).toFixed(1)} s`,
      d.pdtEdge == null ? '' : behind != null ? (behind > 60 ? 'warn' : 'good') : '', 'From the clock times in the playlist: how far the picture you see (browser engine) and the newest segment are behind real time. Needs the PC clock to be right.');
    const vr = d.varRound && d.varRound.results;
    if (!vr || !vr.length) setRow('All quality levels', 'checking…');
    else { const bad = vr.filter(x => !x.ok); setRow('All quality levels', `${vr.length - bad.length} of ${vr.length} OK${bad.length ? ' · ' + bad.map(x => `${x.name}: ${x.why}`).join(', ') : ''}`, bad.length ? (d.varFailRounds >= 2 ? 'bad' : 'warn') : 'good', vr.map(x => `${x.name}: ${x.ok ? 'OK ' + x.ms + ' ms' : x.why}`).join('\n')); }
    const k = d.keyInfo;
    setRow('Encryption keys', !k || k.method === 'NONE' ? 'not encrypted' : k.method === 'AES-128' ? (d.keyCheck ? (d.keyCheck.ok ? 'AES-128 · key OK' : `AES-128 · key fetch failed (${d.keyCheck.status})`) : 'AES-128 · checking…')
      : /streamingkeydelivery/i.test(k.fmt) ? 'FairPlay DRM (licence not checked)' : /edef8ba9/i.test(k.fmt) ? 'Widevine DRM (licence not checked)' : /9a04f079/i.test(k.fmt) ? 'PlayReady DRM (licence not checked)' : `${k.method} (not checked)`,
      k && k.method === 'AES-128' && d.keyCheck ? (d.keyCheck.ok ? 'good' : 'bad') : '');
    setRow('Ad breaks', d.adOpen ? `In a break: ${Math.round((nowMs - d.adOpen.t) / 1000)}${d.adOpen.dur ? ' / ' + Math.round(d.adOpen.dur) : ''} s${d.adOver ? ' · NO RETURN MARKER' : ''}` : d.ads ? `${d.ads} seen${d.adNoReturn ? ` · ${d.adNoReturn} without a return` : ''}${d.adMismatch ? ` · ${d.adMismatch} wrong length` : ''}` : 'none seen',
      d.adOver ? 'bad' : d.adNoReturn || d.adMismatch ? 'warn' : '', 'Ad breaks from the playlist cue markers (CUE-OUT / CUE-IN, SCTE-35 date ranges). A break without its return marker leaves viewers on the ad or slate.');
    const audioL = d.media.filter(x => x.type === 'AUDIO'), subL = d.media.filter(x => x.type === 'SUBTITLES' || x.type === 'CLOSED-CAPTIONS');
    let langs = audioL.map(x => x.lang || x.name).filter(Boolean);
    try { if (!langs.length && st.mode === 'hls' && hlsS.hls && hlsS.hls.audioTracks) langs = hlsS.hls.audioTracks.map(t => t.lang || t.name).filter(Boolean); } catch { }
    const norm = c => { c = String(c).toLowerCase().split(/[-_]/)[0]; return ({ eng: 'en', spa: 'es', fra: 'fr', fre: 'fr', deu: 'de', ger: 'de', ita: 'it', por: 'pt', jpn: 'ja', zho: 'zh', chi: 'zh', kor: 'ko', rus: 'ru', ara: 'ar', hin: 'hi', nld: 'nl', dut: 'nl' })[c] || c; };
    const want = (pro.cfg.langs || '').split(/[,\s]+/).filter(Boolean).map(norm), have = new Set(langs.map(norm));
    d.langMissing = want.filter(w => !have.has(w));
    setRow('Languages', `${langs.length ? 'audio ' + langs.join(', ') : 'one audio track'}${subL.length ? ' · subtitles ' + subL.map(x => x.lang || x.name).join(', ') : ''}${d.langMissing.length ? ' · MISSING ' + d.langMissing.join(', ') : ''}`,
      d.langMissing.length ? 'warn' : want.length ? 'good' : '', 'Audio and subtitle languages offered by the playlist. Set the languages you expect in Options → Performance to be alerted when one is missing.');
  }
  const miss = g.recent.filter(x => !x).length;
  setRow('Keyframes at segment start', g.checked ? `${g.checked - g.noKey} of ${g.checked} segments start with a keyframe${miss ? ` · ${miss} of the last ${g.recent.length} do not` : ''}` : g.fmp4 ? 'n/a (fMP4 segments)' : '—',
    g.checked ? (miss >= 3 ? 'bad' : miss ? 'warn' : 'good') : '', 'Every segment should start with a keyframe, or switching quality and joining the stream show broken pictures until the next one');
  setRow('Timestamp jumps', st.mode === 'hls' && g.checked ? (g.ptsJumps ? `${g.ptsJumps} between segments` : 'none') : s && s.ts ? 'see Transport stream' : '—', g.ptsJumps ? 'warn' : g.checked && st.mode === 'hls' ? 'good' : '',
    'Video timestamps jumping between consecutive segments without a discontinuity marker in the playlist');
  const c = g.cdn, hits = c.filter(x => x.hit != null), ages = c.filter(x => x.age != null).map(x => x.age), cdnName = (c.find(x => x.cdn) || {}).cdn;
  setRow('CDN / cache', !c.length ? '—' : `${cdnName || 'server'}${hits.length ? ` · ${Math.round(100 * hits.filter(x => x.hit).length / hits.length)}% cache hits` : ' · no cache headers'}${ages.length ? ` · age ${Math.round(qMedian(ages))} s` : ''}`,
    hits.length >= 10 && hits.filter(x => x.hit).length / hits.length < 0.5 ? 'warn' : '', 'From the segment responses: which CDN answers, how often from its cache, and how old the cached copies are. Many misses mean the origin server does the work and segments arrive slower.');
  const he = d.httpErr.filter(e => nowMs - e.t < 600000), byCode = {};
  he.forEach(e => byCode[e.code] = (byCode[e.code] || 0) + 1);
  setRow('HTTP errors (10 min)', http(st.url) ? (he.length ? `${he.length} · ${Object.entries(byCode).map(([k, v]) => `${k} ×${v}`).join(', ')}` : 'none') : '—', he.length ? (he.filter(e => nowMs - e.t < 120000).length >= 3 ? 'bad' : 'warn') : http(st.url) ? 'good' : '',
    he.slice(-10).map(e => `${new Date(e.t).toLocaleTimeString()}  ${e.what}: ${e.code}`).join('\n') || 'Failed playlist, segment and key requests');
  const n = d.net;
  setRow('DNS / connect / TLS', !n ? (http(st.url) ? (d.netSentAt && nowMs - d.netSentAt > 15000 ? 'no answer (needs StreamScope 1.12 or later)' : 'checking…') : '—') : n.error && n.dnsMs == null ? `failed: ${n.error}` :
    `${n.dnsMs != null ? n.dnsMs + ' ms' : '—'} / ${n.tcpMs != null ? n.tcpMs + ' ms' : '—'} / ${n.tlsMs != null ? n.tlsMs + ' ms' : 'no TLS'}${n.error ? ' · ' + n.error : ''}`,
    !n ? '' : n.error ? 'bad' : (n.dnsMs > 300 || n.tcpMs > 300 || n.tlsMs > 600) ? 'warn' : 'good', n ? `Server ${n.host}${n.ip ? ' (' + n.ip + ')' : ''}. Address lookup / connection / encryption setup, checked every 5 minutes.` : '');
  setRow('Certificate', !n || n.certDays == null ? (n && st.url.startsWith('http:') ? 'none (not HTTPS)' : '—') : `${n.certDays < 0 ? 'EXPIRED' : `valid for ${Math.floor(n.certDays)} more days`}${n.certError ? ' · ' + n.certError.replace(/RemoteCertificate/g, '') : ''}`,
    !n || n.certDays == null ? '' : n.certDays < 7 || n.certError ? 'bad' : n.certDays < 21 ? 'warn' : 'good', n && n.subject ? `${n.subject}, issued by ${n.issuer}` : 'The HTTPS certificate of the stream server');
  // service
  const qo = Q.qoe;
  setRow('Viewer experience', qo ? `${qo.v} ${qo.label}${qo.why.length ? ' · ' + qo.why.slice(0, 2).join(', ') : ''}` : '—', qo ? (qo.v >= 75 ? 'good' : qo.v >= 55 ? 'warn' : 'bad') : '',
    'What a viewer would experience: startup time, rebuffering, stalls, the quality level reached, quality switching, dropped frames and audio loss' + (qo && qo.why.length ? '\n' + qo.why.join('\n') : ''));
  const day = qToday();
  setRow('Availability (today)', day.mon >= 30 ? `${(100 * day.up / day.mon).toFixed(2)}% of ${qDur(day.mon)} monitored` : '—', day.mon >= 30 ? (day.up / day.mon >= 0.999 ? 'good' : day.up / day.mon >= 0.99 ? 'warn' : 'bad') : '',
    'Share of the monitored time the stream was playing (not stalled or disconnected), since midnight');
  setRow('Outages (today)', day.mon >= 30 ? `${day.outages}${day.outages ? ` · longest ${qDur(day.longest)}` : ''}${QS.inOutage ? ' · DOWN NOW' : ''}` : '—', QS.inOutage ? 'bad' : day.outages ? 'warn' : day.mon >= 30 ? 'good' : '',
    'Times the stream was down for 5 seconds or more');
  setRow('Time between failures', day.outages ? qDur(day.mon / day.outages) : day.mon >= 30 ? `no failures in ${qDur(day.mon)}` : '—');
  const odd = qOdd(), learning = Object.values(QS.base).some(b => b.n < 120) || !Object.keys(QS.base).length;
  setRow('Unusual changes', odd.length ? odd.join(' · ') : learning ? 'learning this stream (2 min)…' : 'none', odd.length ? 'warn' : learning ? '' : 'good',
    'Compares the bitrate, frame rate, segment load time, round-trip time and loudness with what is normal for this stream, and flags a change held for 30 s');
  const keys = Object.keys(QS.days).sort().slice(-7);
  setRow('Last 7 days', keys.length ? keys.map(k => { const x = QS.days[k]; return x.mon >= 30 ? (100 * x.up / x.mon).toFixed(1) + '%' : '·'; }).join('  ') : '—', '',
    keys.map(k => { const x = QS.days[k]; return `${k}: ${x.mon >= 30 ? (100 * x.up / x.mon).toFixed(2) + '% of ' + qDur(x.mon) + ', ' + x.outages + ' outages' : 'not monitored'}`; }).join('\n'));
}
const http = u => /^https?:/i.test(u || '');

// hls.js errors with an HTTP status count towards "HTTP errors"
setInterval(() => {
  const h = hlsS.hls;
  if (!h || h.__qHooked) return;
  h.__qHooked = true;
  h.on(Hls.Events.ERROR, (_, e) => {
    if (e.type !== 'networkError') return;
    const code = e.response && e.response.code;
    qHttpErr(code || (/timeout/i.test(e.details) ? 'timeout' : 'no answer'), /key/i.test(e.details) ? 'key' : /manifest|level/i.test(e.details) ? 'playlist' : 'segment');
    if (/keyLoad/i.test(e.details)) Q.d.keyErr = true;
  });
}, 1000);

// when nothing plays, clear the rows
setInterval(() => { if (!st.mode || st.userStopped) { Q.qoe = null; qRender(null); } }, 2000);

/** The Picture quality block next to Stream health: same ring, number and verdict (details stay in the Picture panel). */
function qPicTile(qs) {
  const num = document.getElementById('picqNum'), arc = document.getElementById('picqArc'), lab = document.getElementById('picqLabel'), sub = document.getElementById('picqState');
  if (!num) return;
  const playing = !!st.mode && !st.userStopped;
  const v = qs && qs.v != null ? qs.v : null;
  const t = v != null ? String(v) : qs ? 'n/a' : '—';
  const verdict = v != null ? (v >= 90 ? 'Excellent' : v >= 75 ? 'Good' : v >= 55 ? 'Fair' : 'Poor') : qs ? 'Graphics' : !playing ? 'Idle' : pic.enabled ? 'Measuring…' : 'Not measured';
  const state = v != null ? (qs.why ? qs.why[0].toUpperCase() + qs.why.slice(1) : 'Clean picture') : qs ? 'Test pattern / graphics' : !playing ? 'Not connected' : pic.enabled ? 'Analysing the picture' : (st.mode === 'vlc' ? 'n/a with VLC' : st.mode === 'whep' ? 'n/a with WebRTC' : 'Picture checks off');
  if (num.textContent !== t) num.textContent = t;
  if (lab.textContent !== verdict) lab.textContent = verdict;
  if (sub.textContent !== state) sub.textContent = state;
  const off = v != null ? String(169.6 * (1 - v / 100)) : '169.6', col = v == null ? '' : v >= 75 ? 'var(--good)' : v >= 55 ? 'var(--warning)' : 'var(--critical)';
  if (arc.style.strokeDashoffset !== off) arc.style.strokeDashoffset = off;
  if (arc.style.stroke !== col) arc.style.stroke = col;
  kpiLevel('#picqLabel', v == null ? '' : v >= 75 ? '' : v >= 55 ? 'warn' : 'bad');
  // noise badge in the corner: always visible while the picture is analysed
  const nb = document.getElementById('picqNoise');
  if (nb) {
    const nz = playing && pic.enabled && Q.p.noise != null ? Q.p.noise : null;
    const show = nz != null;
    if (nb.hidden === show) nb.hidden = !show;
    if (show) {
      const txt = 'N ' + nz.toFixed(1), lv = nz > 10 ? 'bad' : nz > 6 ? 'warn' : 'good';
      if (nb.textContent !== txt) nb.textContent = txt;
      if (nb.dataset.lvl !== lv) nb.dataset.lvl = lv;
    }
  }
}

// ------------------------------------------------------------ alerts
RULES.push(
  { id: 'stale', cat: 'delivery', sev: 'warn', onset: 0, text: () => `Live playlist stale: no new segment for ${Math.round((Date.now() - Q.d.lastChange) / 1000)} s`, test: () => Q.d.stale === 'bad' },
  { id: 'variants', cat: 'delivery', sev: 'warn', onset: 0, text: () => 'Quality level failing: ' + ((Q.d.varRound && Q.d.varRound.results) || []).filter(x => !x.ok).map(x => `${x.name} (${x.why})`).join(', '), test: () => Q.d.varFailRounds >= 2 },
  { id: 'keyframes', cat: 'delivery', sev: 'warn', onset: 0, text: () => `Segments not starting with a keyframe (${Q.seg.recent.filter(x => !x).length} of the last ${Q.seg.recent.length})`, test: () => Q.seg.recent.filter(x => !x).length >= 3 },
  { id: 'httperr', cat: 'delivery', sev: 'warn', onset: 0, text: () => `HTTP errors: ${Q.d.httpErr.filter(e => Date.now() - e.t < 120000).length} in 2 minutes`, test: () => Q.d.httpErr.filter(e => Date.now() - e.t < 120000).length >= 3 },
  { id: 'keyfail', cat: 'delivery', sev: 'warn', onset: 0, text: () => 'Encryption key could not be fetched', test: () => Q.d.keyErr },
  { id: 'cert', cat: 'delivery', sev: 'warn', onset: 0, text: () => { const n = Q.d.net; return n.certDays < 0 ? 'Server certificate EXPIRED' : n.certError ? `Server certificate problem (${n.certError})` : `Server certificate expires in ${Math.floor(n.certDays)} days`; }, test: () => { const n = Q.d.net; return !!n && n.certDays != null && (n.certDays < 14 || !!n.certError); } },
  { id: 'adover', cat: 'delivery', sev: 'warn', onset: 0, text: () => 'Ad break without a return marker (CUE-IN missing)', test: () => Q.d.adOver },
  { id: 'lang', cat: 'delivery', sev: 'warn', onset: 5, text: () => 'Expected language missing: ' + Q.d.langMissing.join(', '), test: () => Q.d.isHls && Q.d.langMissing.length > 0 },
  { id: 'bars', cat: 'quality', sev: 'warn', onset: 0, text: () => Q.p.barsSec >= 5 ? 'Colour bars instead of programme' : `Solid colour ${Q.p.solidHex} on screen (no signal?)`, test: () => pic.enabled && (Q.p.barsSec >= 5 || Q.p.solidSec >= 5) },
  { id: 'levels', cat: 'quality', sev: 'warn', onset: 0, text: () => `Picture over-exposed: ${Math.round(Q.p.lvlClip)}% at full white`, test: () => pic.enabled && Q.p.clipSec >= 30 },
  { id: 'noise', cat: 'quality', sev: 'warn', onset: 0, text: () => `Picture very noisy (noise ${Q.p.noise.toFixed(1)})`, test: () => pic.enabled && Q.p.noiseSec >= 20 },
  { id: 'combing', cat: 'quality', sev: 'warn', onset: 0, text: () => `Interlace combing visible (${Q.p.comb.toFixed(1)}%)`, test: () => pic.enabled && Q.p.combSec >= 20 },
  { id: 'flash', cat: 'quality', sev: 'warn', onset: 0, text: () => `Hazardous flashing: ${Q.p.flash.rate} flashes per second`, test: () => Q.p.flash.on && Q.p.flash.rate > 3 },
  { id: 'hdr', cat: 'quality', sev: 'warn', onset: 5, text: () => 'HDR labelling mismatch between playlist and stream', test: () => /Mismatch/.test((rowEls['HDR signalling'] || {}).textContent || '') },
  { id: 'avdrift', cat: 'quality', sev: 'warn', onset: 10, text: () => `A/V timing drifted ${Math.round(Q.a.avDrift)} ms (lip sync)`, test: () => Q.a.avDrift != null && Math.abs(Q.a.avDrift) > 120 },
  { id: 'tone', cat: 'quality', sev: 'warn', onset: 0, text: () => `Steady test tone instead of programme (≈ ${Math.round(Q.a.tone.hz)} Hz)`, test: () => Q.a.toneHits >= 3 },
  { id: 'qoe', cat: 'service', sev: 'warn', onset: 60, text: () => `Viewer experience poor (${Q.qoe.v})`, test: () => !!Q.qoe && Q.qoe.v < 50 },
  { id: 'unusual', cat: 'service', sev: 'warn', onset: 0, text: () => 'Unusual: ' + qOdd()[0], test: () => qOdd().length > 0 }
);
