/* StreamScope video scopes: waveform monitor (luma or RGB parade) and vectorscope.
   A downscaled copy of the picture (256×144) is read about five times a second with createImageBitmap, only while
   the panel is open and on screen, never in Lightweight mode, and never from the WebRTC element (reading WebRTC
   pixels can make WebView2 stop showing its picture). Levels are the decoded RGB the browser displays (full range:
   0 = black, 255 = white), shown on a 0–100 % scale like IRE. */
const vs = {
  mode: (() => { try { return localStorage.getItem('ss-vs-mode') || 'luma'; } catch { return 'luma'; } })(),
  busy: false, lastT: 0, W: 256, H: 144,
  wave: null, vec: null, frame: null, reason: ''
};

(function buildVideoScopes() {
  const sec = document.createElement('section');
  sec.className = 'card vscope-card'; sec.dataset.sec = 'Video scopes';
  sec.innerHTML = `<h3>Video scopes <span class="h3tools"><span class="vs-seg" role="group" aria-label="Waveform type">
      <button data-m="luma" title="Waveform of brightness (luma, BT.709)">Luma</button><button data-m="rgb" title="Red, green and blue waveforms side by side">RGB</button></span></span></h3>
    <div class="vs-row"><div class="vs-box"><canvas id="vsWave" class="vs-canvas" title="Waveform: brightness of each column of the picture, 0 % (black) to 100 % (white). Above 100 or below 0: clipped."></canvas><div class="vs-cap">Waveform</div></div>
      <div class="vs-box vs-sq"><canvas id="vsVec" class="vs-canvas" title="Vectorscope: colour of every pixel. Distance from the centre = saturation, angle = hue. Boxes: 75 % colour-bar targets; line: skin tones."></canvas><div class="vs-cap">Vectorscope</div></div></div>
    <div class="vs-note" id="vsNote" hidden></div>`;
  const pane = $('#pane-stats');
  const pic = document.querySelector('.card[data-sec="Picture"]');
  if (pic && pic.parentNode) pic.parentNode.insertBefore(sec, pic.nextSibling); else pane.appendChild(sec);
  if (document.body.classList.contains('dash')) moveTo(sec, $('#slotVscope'));   // data view: top row, between meters and captions
  sec.querySelectorAll('.vs-seg button').forEach(b => b.onclick = e => {
    e.stopPropagation();   // the title bar collapses the panel
    vs.mode = b.dataset.m; try { localStorage.setItem('ss-vs-mode', vs.mode); } catch { }
    vsSegUi();
  });
  vsSegUi();
  vs.wave = $('#vsWave'); vs.vec = $('#vsVec');
  vs.frame = Object.assign(document.createElement('canvas'), { width: vs.W, height: vs.H });
  vs.fx = vs.frame.getContext('2d', { willReadFrequently: true });
  vs.visible = false;
  new IntersectionObserver(es => { vs.visible = es.some(e => e.isIntersecting); }).observe(sec);
  setInterval(vsTick, 200);
})();

function vsSegUi() { document.querySelectorAll('.vs-seg button').forEach(b => b.classList.toggle('on', b.dataset.m === vs.mode)); }

function vsNote(text) {
  const n = $('#vsNote'); if (!n) return;
  if (vs.reason === text) return;
  vs.reason = text; n.hidden = !text; n.textContent = text || '';
  if (text) { vsClear(vs.wave, 'wave'); vsClear(vs.vec, 'vec'); }
}

async function vsTick() {
  const card = document.querySelector('.vscope-card');
  if (!card || card.hidden || !vs.visible || vs.busy || uiPaused()) return;
  if (pro.cfg.light) return vsNote('Off in Lightweight mode.');
  if (!st.mode || st.userStopped) return vsNote('Shows the picture of HLS and FFmpeg streams while they play.');
  if (st.mode === 'whep') return vsNote('Not available for WebRTC: reading its picture can stop it displaying in WebView2.');
  if (st.mode === 'vlc') return vsNote('Not available for the VLC engine (VLC draws the picture itself). Choose FFmpeg in the engine menu.');
  const el = curVideo();
  if (!el || !el.videoWidth || el.readyState < 2) return vsNote('Waiting for the picture…');
  vsNote('');
  // a paused or unchanged picture gives the same scopes: don't read the frame again
  if (el.paused || el.currentTime === vs.lastCT) return;
  vs.lastCT = el.currentTime;
  vs.busy = true;
  try {
    const bm = await createImageBitmap(el, { resizeWidth: vs.W, resizeHeight: vs.H, resizeQuality: 'low' });
    vs.fx.drawImage(bm, 0, 0); bm.close();
    const d = vs.fx.getImageData(0, 0, vs.W, vs.H).data;
    vsDrawWave(d); vsDrawVec(d);
  } catch { } finally { vs.busy = false; }
}

// ---------------------------------------------------------------- waveform
const VS_L = 128;   // vertical resolution of the waveform histogram (levels)
function vsDrawWave(d) {
  const f = fitCanvas(vs.wave); if (!f) return;
  const { x, w, h } = f, c = cssColors();
  const W = vs.W, H = vs.H, parade = vs.mode === 'rgb';
  const cols = parade ? W * 3 / 2 : W;           // parade: three channels of W/2 columns each
  const hist = new Uint16Array(cols * VS_L);
  for (let py = 0; py < H; py++) for (let px = 0; px < W; px++) {
    const i = (py * W + px) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
    if (parade) {
      const col = px >> 1;
      hist[(col) * VS_L + (r >> 1)]++; hist[(W / 2 + col) * VS_L + (g >> 1)]++; hist[(W + col) * VS_L + (b >> 1)]++;
    } else {
      const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      hist[px * VS_L + (y >> 1)]++;
    }
  }
  // histogram -> image: brighter = more pixels at that level in that column
  const img = new ImageData(cols, VS_L), p = img.data;
  const per = parade ? H * 2 : H, gain = 255 * 6 / per;
  for (let col = 0; col < cols; col++) {
    const ch = parade ? Math.floor(col / (W / 2)) : -1;
    for (let lv = 0; lv < VS_L; lv++) {
      const n = hist[col * VS_L + lv]; if (!n) continue;
      const a = Math.min(255, 40 + n * gain), o = ((VS_L - 1 - lv) * cols + col) * 4;
      if (ch === 0) { p[o] = 255; p[o + 1] = 90; p[o + 2] = 90; }
      else if (ch === 1) { p[o] = 90; p[o + 1] = 255; p[o + 2] = 110; }
      else if (ch === 2) { p[o] = 100; p[o + 1] = 150; p[o + 2] = 255; }
      else { p[o] = 150; p[o + 1] = 255; p[o + 2] = 170; }
      p[o + 3] = a;
    }
  }
  if (!vs.wtmp || vs.wtmp.width !== cols) { vs.wtmp = Object.assign(document.createElement('canvas'), { width: cols, height: VS_L }); vs.wtx = vs.wtmp.getContext('2d'); }
  vs.wtx.putImageData(img, 0, 0);
  const padL = 26, padT = 6, padB = 6, gw = w - padL - 4, gh = h - padT - padB;
  x.drawImage(layer('vsWaveGrid', w, h, (parade ? 'p' : 'l') + c.grid, g => {
    g.fillStyle = '#000'; g.fillRect(padL, padT, gw, gh);
    g.font = `10px ${c.font || 'sans-serif'}`; g.textAlign = 'right'; g.textBaseline = 'middle';
    for (const v of [0, 25, 50, 75, 100]) {
      const yy = padT + gh * (1 - v / 100) + 0.5;
      g.strokeStyle = v === 0 || v === 100 ? 'rgba(255,200,80,.55)' : 'rgba(255,255,255,.14)'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(padL, yy); g.lineTo(padL + gw, yy); g.stroke();
      g.fillStyle = c.muted; g.fillText(String(v), padL - 4, yy);
    }
    if (parade) { g.strokeStyle = 'rgba(255,255,255,.25)'; for (const k of [1, 2]) { const xx = padL + gw * k / 3 + 0.5; g.beginPath(); g.moveTo(xx, padT); g.lineTo(xx, padT + gh); g.stroke(); } }
  }), 0, 0, w, h);
  x.imageSmoothingEnabled = true;
  x.globalCompositeOperation = 'lighter';
  x.drawImage(vs.wtmp, padL, padT, gw, gh);
  x.globalCompositeOperation = 'source-over';
}

// ---------------------------------------------------------------- vectorscope
// BT.709 colour difference: Cb = (B − Y) / 1.8556, Cr = (R − Y) / 1.5748, each −0.5 … 0.5
function vsCbCr(r, g, b) { const y = 0.2126 * r + 0.7152 * g + 0.0722 * b; return [(b - y) / 1.8556, (r - y) / 1.5748]; }
function vsDrawVec(d) {
  const f = fitCanvas(vs.vec); if (!f) return;
  const { x, w, h } = f, c = cssColors();
  const S = 128, hist = new Uint16Array(S * S), sum = new Float32Array(S * S * 3);
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255;
    const [cb, cr] = vsCbCr(r, g, b);
    const u = Math.round(S / 2 + cb * (S - 2)), v = Math.round(S / 2 - cr * (S - 2));
    if (u < 0 || v < 0 || u >= S || v >= S) continue;
    const k = v * S + u; hist[k]++; sum[k * 3] += d[i]; sum[k * 3 + 1] += d[i + 1]; sum[k * 3 + 2] += d[i + 2];
  }
  const img = new ImageData(S, S), p = img.data, gain = 255 * 40 / (vs.W * vs.H);
  for (let k = 0; k < S * S; k++) {
    const n = hist[k]; if (!n) continue;
    // each point in (a brightened version of) the colour it represents
    const r = sum[k * 3] / n, g = sum[k * 3 + 1] / n, b = sum[k * 3 + 2] / n, m = Math.max(r, g, b, 1), s = 230 / m;
    p[k * 4] = Math.min(255, 60 + r * s * 0.8); p[k * 4 + 1] = Math.min(255, 60 + g * s * 0.8); p[k * 4 + 2] = Math.min(255, 60 + b * s * 0.8);
    p[k * 4 + 3] = Math.min(255, 70 + n * gain * 255);
  }
  if (!vs.vtmp) { vs.vtmp = Object.assign(document.createElement('canvas'), { width: S, height: S }); vs.vtx = vs.vtmp.getContext('2d'); }
  vs.vtx.putImageData(img, 0, 0);
  const size = Math.min(w, h) - 4, ox = (w - size) / 2, oy = (h - size) / 2, cx = ox + size / 2, cy = oy + size / 2, R = size / 2;
  x.drawImage(layer('vsVecGrid', w, h, c.grid + c.muted, g => {
    g.fillStyle = '#000'; g.beginPath(); g.arc(cx, cy, R, 0, Math.PI * 2); g.fill();
    g.strokeStyle = 'rgba(255,255,255,.18)'; g.lineWidth = 1;
    for (const f of [1, 0.75, 0.5, 0.25]) { g.beginPath(); g.arc(cx, cy, R * f, 0, Math.PI * 2); g.stroke(); }
    g.beginPath(); g.moveTo(cx - R, cy); g.lineTo(cx + R, cy); g.moveTo(cx, cy - R); g.lineTo(cx, cy + R); g.stroke();
    // skin-tone line (≈123° from the +Cb axis)
    const a = 123 * Math.PI / 180; g.strokeStyle = 'rgba(255,190,140,.55)';
    g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(a) * R, cy - Math.sin(a) * R); g.stroke();
    // 75 % colour-bar targets
    g.font = `9px ${c.font || 'sans-serif'}`; g.textAlign = 'center'; g.textBaseline = 'middle';
    for (const [name, rgb] of [['R', [0.75, 0, 0]], ['Mg', [0.75, 0, 0.75]], ['B', [0, 0, 0.75]], ['Cy', [0, 0.75, 0.75]], ['G', [0, 0.75, 0]], ['Yl', [0.75, 0.75, 0]]]) {
      const [cb, cr] = vsCbCr(...rgb), tx = cx + cb * 2 * R * (S - 2) / S, ty = cy - cr * 2 * R * (S - 2) / S, bx = Math.max(5, size * 0.035);
      g.strokeStyle = 'rgba(255,255,255,.6)'; g.strokeRect(tx - bx, ty - bx, bx * 2, bx * 2);
      // label just inside the target (towards the centre), so it never falls off the edge
      const dx = tx - cx, dy = ty - cy, dist = Math.hypot(dx, dy) || 1, off = bx + 8;
      g.fillStyle = c.muted; g.fillText(name, tx - dx / dist * off, ty - dy / dist * off);
    }
  }), 0, 0, w, h);
  x.imageSmoothingEnabled = true;
  x.globalCompositeOperation = 'lighter';
  x.drawImage(vs.vtmp, ox, oy, size, size);
  x.globalCompositeOperation = 'source-over';
}

function vsClear(cv, kind) {
  const f = cv && fitCanvas(cv); if (!f) return;
  f.x.fillStyle = 'rgba(0,0,0,.35)'; f.x.fillRect(0, 0, f.w, f.h);
}
