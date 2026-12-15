// Metric tooltips: hover a figure (the top tiles, the two gauges, loudness, the rows in the panels) to see what it
// means and which values count as good, warning or bad. The ranges are the ones StreamScope itself uses to colour
// the tiles and raise alerts, so the tooltip and the outline always agree.
(function () {
  const loudT = () => +(st.settings.loudTarget ?? -23);
  const loudTol = () => { const t = loudT(); return t === -24 ? 2 : 1; };
  // r: [good, warning, bad] range texts (any may be empty)
  const TILES = {
    kBitrate: () => ({ t: 'Bitrate', d: 'Data arriving from the network each second. A sudden drop usually means the encoder or the link is struggling.', r: ['Steady, near the encoder setting', '', 'Stalled: nothing arriving'] }),
    kFps: () => ({ t: 'Frame rate', d: 'Frames shown per second, compared with the rate the stream says it carries.', r: ['Within 15% of the stream rate', '15–40% below', 'More than 40% below'] }),
    kRtt: () => isHls()
      ? { t: 'Segment TTFB', d: 'Time to the first byte of each HLS segment from the server or CDN.', r: ['Under 1.5 s', 'Over 1.5 s', ''] }
      : { t: 'Latency (round-trip time)', d: 'How long a packet takes to reach the server and come back. High or jumpy latency means the route is congested.', r: ['Under 300 ms', 'Over 300 ms', ''] },
    kLoss: () => isFf()
      ? { t: 'TS errors (60 s)', d: 'Transport-stream continuity errors in the last minute: packets that went missing or arrived out of order.', r: ['0', 'Any', ''] }
      : isHls()
        ? { t: 'Live latency', d: 'How far behind the live edge playback is, and segment download errors.', r: ['No segment errors', 'Segment errors', ''] }
        : { t: 'Packet loss', d: 'Share of packets that never arrived. Loss causes blocky pictures and audio drop-outs.', r: ['Under 1%', '1–10%', '10% or more'] },
    kDrop: () => ({ t: 'Dropped frames', d: 'Frames the decoder or display skipped because it couldn\'t keep up (CPU, graphics card or timing).', r: ['Under 1%', '1–10%', '10% or more'] }),
    score: () => ({ t: 'Stream health', d: 'One score from 0 to 100 combining stalls, frame rate, dropped frames, loss and latency.', r: ['75 and above', '55–74', 'Under 55, or stalled'] }),
    picqNum: () => ({ t: 'Picture quality (estimate)', d: 'Estimated from blockiness, sharpness and noise in the decoded picture. The badge on the ring is picture noise (grain) in 8-bit levels.', r: ['75 and above · noise under 6', '55–74 · noise 6–10', 'Under 55 · noise over 10'] }),
    lM: () => ({ t: 'Momentary loudness', d: 'Loudness over the last 0.4 s (EBU R128 / ITU-R BS.1770). Jumps around with the programme.', r: [] }),
    lS: () => ({ t: 'Short-term loudness', d: 'Loudness over the last 3 s. Good for judging speech and music levels by eye.', r: [] }),
    lI: () => ({ t: 'Integrated loudness', d: `Average loudness of the whole programme so far, compared with your target of ${loudT()} LUFS (Options › Audio monitoring).`, r: [`Within ±1 LU of ${loudT()}`, `Further off`, ''] }),
    lR: () => ({ t: 'Loudness range (LRA)', d: 'How much the loudness varies, in LU. Speech is usually 3–8 LU; films and music can be wider.', r: [] }),
  };
  // rows in the panels, by their label
  const ROWS = {
    'Round-trip time': { d: 'Time for a probe packet to reach the server and come back.', r: ['Under 300 ms', 'Over 300 ms', ''] },
    'Network jitter': { d: 'How much the round-trip time varies from packet to packet.', r: ['Under 40 ms', 'Over 40 ms', ''] },
    'Packet loss (60 s)': { d: 'Share of packets lost in the last minute. Amber at most: the picture rows show when loss actually damages the picture.', r: ['Under 0.1%', '0.1% or more', ''] },
    'Dropped frames': { d: 'Frames skipped by the decoder or display.', r: ['Under 0.5%', '0.5–10%', '10% or more'] },
    'Corrupted packets': { d: 'Packets that arrived damaged and were thrown away by the decoder.', r: ['0', 'Any', ''] },
    'Discontinuities': { d: 'Breaks in the transport stream: missing packets or timestamp jumps.', r: ['0', 'Any', ''] },
    'Stalls / freezes': { d: 'Times the picture stopped because no data arrived in time. The Frozen picture row and the stall alert go red while it happens.', r: ['0', 'Any', ''] },
    'Rebuffer ratio': { d: 'Share of watching time spent waiting for data.', r: ['Under 1%', '1–10%', '10% or more'] },
    'Phase correlation': { d: 'How alike left and right are: +1 is mono, 0 is wide stereo, negative means the channels cancel out on mono speakers.', r: ['0 to +1', 'Below 0', ''] },
    'Clipping': { d: 'Samples at full scale: audible distortion.', r: ['None', '', 'Any'] },
    'Sample peak (max)': { d: 'The loudest single sample so far, in dBFS. Clipping itself shows red on the Clipping row.', r: ['Below −6 dBFS', '−6 dBFS and above', ''] },
    'Silence': () => ({ d: `Audio quieter than the silence threshold you set (Options › Audio monitoring, now ${st.settings?.silenceDb ?? -60} dBFS).`, r: [] }),
  };
  // the guide section for each tile
  const GUIDE = { kBitrate: '#bandwidth', kFps: '#playback', kRtt: '#network', kLoss: '#network', kDrop: '#playback', score: '#health', picqNum: '#picture', lM: '#audio', lS: '#audio', lI: '#audio', lR: '#audio' };
  const isHls = () => typeof st !== 'undefined' && st.mode === 'hls';
  const isFf = () => typeof st !== 'undefined' && st.mode === 'ffmpeg';

  // mark the tiles
  const homeOf = id => {
    const el = document.getElementById(id); if (!el) return null;
    return el.closest('.kpi, .health, .loud-item') || el;
  };
  Object.keys(TILES).forEach(id => {
    const h = homeOf(id); if (!h) return;
    h.dataset.tip = id;
    if (h.title) { h.dataset.title = h.title; h.removeAttribute('title'); }   // ours replaces the plain browser tooltip
  });

  const pop = document.createElement('div');
  pop.id = 'tipPop'; pop.className = 'tip-pop'; pop.setAttribute('role', 'tooltip'); pop.hidden = true;
  document.body.appendChild(pop);

  const LV = [['good', 'Good'], ['warn', 'Warning'], ['bad', 'Bad']];
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  function content(target) {
    if (target.dataset.tip && TILES[target.dataset.tip]) return TILES[target.dataset.tip]();
    const k = target.dataset.k || target.textContent.trim();
    let r = ROWS[k]; if (typeof r === 'function') r = r(); return r ? { t: k, ...r } : null;
  }
  let showT = 0, hideT = 0, cur = null;
  function show(target) {
    const c = content(target); if (!c) return;
    const ranges = (c.r || []).map((v, i) => v ? `<span class="tp-l ${LV[i][0]}">${LV[i][1]}</span><span>${esc(v)}</span>` : '').join('');
    pop.innerHTML = `<b class="tp-t">${esc(c.t)}</b><span class="tp-d">${esc(c.d)}</span>${ranges ? `<div class="tp-r">${ranges}</div>` : ''}` +
      (window.openHelp ? '<button type="button" class="tp-more">More in the guide</button>' : '');
    const sec = GUIDE[target.dataset.tip] || (target.closest('#audioRows') ? '#audio' : '#health');
    const more = pop.querySelector('.tp-more'); if (more) more.onclick = () => { hide(); window.openHelp(sec); };
    pop.hidden = false;
    const b = target.getBoundingClientRect(), pw = pop.offsetWidth, ph = pop.offsetHeight, vw = innerWidth, vh = innerHeight;
    let top = b.bottom + 8; if (top + ph > vh - 8) top = Math.max(8, b.top - ph - 8);
    let left = b.left + b.width / 2 - pw / 2; left = Math.max(8, Math.min(left, vw - pw - 8));
    // VLC draws its picture in a native window over the page: keep the tooltip off the video area while it plays
    const stg = document.getElementById('stage');
    if (stg && st.mode === 'vlc' && !st.userStopped) {
      const v = stg.getBoundingClientRect();
      if (left < v.right && left + pw > v.left && top < v.bottom && top + ph > v.top) {
        if (b.left >= v.right || b.right <= v.left) top = Math.max(8, Math.min(b.top, vh - ph - 8));      // beside the video: stay level
        else top = Math.min(Math.max(top, v.bottom + 4), vh - ph - 8);
        if (top < v.bottom && top + ph > v.top) left = b.left >= v.right - 1 ? Math.max(v.right + 4, Math.min(left, vw - pw - 8)) : left;
      }
    }
    pop.style.left = left + 'px'; pop.style.top = top + 'px';
    cur = target;
  }
  function hide() { pop.hidden = true; cur = null; }
  const off = () => { try { return localStorage.getItem('ss-tips') === '0'; } catch { return false; } };

  document.addEventListener('mouseover', e => {
    if (pop.contains(e.target)) { clearTimeout(hideT); return; }
    const t = e.target.closest('[data-tip], .rows dt, .rows dd');
    if (t === cur) { clearTimeout(hideT); return; }
    clearTimeout(showT);
    if (!t || off() || !content(t)) { if (cur) { clearTimeout(hideT); hideT = setTimeout(hide, 150); } return; }
    clearTimeout(hideT);
    showT = setTimeout(() => show(t), cur ? 0 : 450);
  });
  document.addEventListener('mouseleave', () => { clearTimeout(showT); hide(); });
  ['mousedown', 'wheel', 'keydown'].forEach(ev => document.addEventListener(ev, e => { if (!pop.contains(e.target)) { clearTimeout(showT); hide(); } }, true));
})();
