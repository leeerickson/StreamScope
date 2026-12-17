'use strict';
// ============================================================================================================
// Live PSNR estimate (Options › Performance › PSNR estimate). The app reads the quantiser (QP) the encoder chose for
// each picture from the stream's own headers (QpProbe.cs) and turns it into an expected PSNR in dB. Without the
// original we can't measure PSNR; this is a calibrated expectation, good for following a feed over time.
// Where the QP can't be read (VLC engine, browser-only playback, codecs other than H.264 / HEVC / MPEG-2) it shows n/a:
// the Picture quality row is the no-reference figure there. It is shown with its typical error (±4 dB) and only three
// words, because finer bands would be narrower than the error. Calibrated on 8-bit SDR at the coded resolution, so the
// row says when a stream is 10-bit, HDR or below HD.
// ============================================================================================================

const PSNR = { win: [], low: 0, last: null };

(function psnrBuild() {
  if (pro.cfg.psnr == null) pro.cfg.psnr = false;
  if (pro.cfg.psnrMin == null) pro.cfg.psnrMin = 30;
  // option row, after the flashing-light check
  const anchor = document.getElementById('optLangs') || document.getElementById('optPicture');
  const lab = anchor && anchor.closest('label');
  if (lab) {
    lab.insertAdjacentHTML('afterend', `<label class="opt"><span>PSNR estimate (from the encoder's QP)</span><input type="checkbox" id="optPsnr"></label>
      <label class="opt" id="optPsnrMinRow"><span>Warn when the PSNR estimate stays below (dB)</span><input type="number" id="optPsnrMin" min="15" max="50" step="1"></label>`);
    const cb = document.getElementById('optPsnr'), mn = document.getElementById('optPsnrMin'), mnRow = document.getElementById('optPsnrMinRow');
    cb.checked = !!pro.cfg.psnr; mn.value = pro.cfg.psnrMin; mnRow.hidden = !cb.checked;
    cb.onchange = () => { pro.cfg.psnr = cb.checked; mnRow.hidden = !cb.checked; proSave(); psnrSend(); psnrShow(); };
    mn.onchange = () => { const v = Math.min(50, Math.max(15, +mn.value || 30)); mn.value = v; pro.cfg.psnrMin = v; proSave(); };
  }
  // rows in the Picture card
  const dl = document.querySelector('.card[data-sec="Picture"] dl.rows');
  if (dl) {
    const after = dl.querySelector('dd[data-k="Picture quality (est.)"]');
    const html = qRowHtml('PSNR (est.)');
    if (after) after.insertAdjacentHTML('afterend', html); else dl.insertAdjacentHTML('beforeend', html);
    dl.querySelectorAll('dd[data-k="PSNR (est.)"]').forEach(dd => rowEls[dd.dataset.k] = dd);
  }
  // graph, next to Health & buffer
  const h = document.getElementById('chHealth');
  if (h && typeof Chart === 'function') {
    const div = document.createElement('div');
    div.className = 'chart'; div.id = 'chPsnr';
    h.after(div);
    charts.psnr = new Chart(div, { title: 'PSNR estimate', unit: ' dB', decimals: 1, fixedMin: 20, fixedMax: 50,
      series: [{ name: 'PSNR (est.)', color: '--series-1' }, { name: 'Lowest picture', color: '--series-2' }] });
  }
  psnrShow();
  if (host) setTimeout(psnrSend, 500);
})();

function psnrSend() { if (host) send({ type: 'psnrEst', on: !!pro.cfg.psnr }); }
function psnrShow() {
  const on = !!pro.cfg.psnr;
  document.querySelectorAll('[data-k="PSNR (est.)"]').forEach(e => { e.hidden = !on; });
  const c = document.getElementById('chPsnr'); if (c) c.hidden = !on;
}

/** "QP 28.6 (I 24 · P 28 · B 30.2) · H.264" for the Encoder QP row. */
function psnrQpText(q) {
  const parts = [q.qpI != null ? `I ${q.qpI}` : '', q.qpP != null ? `P ${q.qpP}` : '', q.qpB != null ? `B ${q.qpB}` : ''].filter(Boolean).join(' · ');
  return `${q.scale === 'quantiser' ? 'quantiser' : 'QP'} ${q.qp}${parts ? ` (${parts})` : ''} · ${q.codec}`;
}

function psnrVerdict(v) { return v == null ? '' : v >= 40 ? 'good' : v >= pro.cfg.psnrMin ? 'warn' : 'bad'; }
// three wide bands: with a typical error of ±4 dB, finer words would often be a band off
function psnrWord(v) { return v >= 40 ? 'good' : v >= 32 ? 'fair' : 'low'; }

/** HDR transfer (PQ / HLG) from the stream or the playlist, or null for SDR / unknown. */
function psnrHdr(s) {
  const t = s && s.ffInfo && s.ffInfo.colorTransfer;
  if (t) return /2084/.test(t) ? 'PQ' : /b67|hlg/i.test(t) ? 'HLG' : null;
  const d = typeof Q === 'object' && Q.d && Q.d.hdrDeclared;
  return d === 'PQ' || d === 'HLG' ? d : null;
}

function psnrTick(s) {
  const on = !!pro.cfg.psnr && !!st.mode && !st.userStopped;
  const q = on && s ? s.qp : null;
  let est = null, low = null, text = '—', tip = '', alertable = false, verdict = '';
  if (on) {
    if (q && q.psnr != null) {
      est = q.psnr; low = q.psnrMin;
      const err = q.err || 4, hdr = psnrHdr(s), deep = q.bitDepth > 8, small = q.height && q.height < 1000;
      const notes = [];
      if (hdr) notes.push(`${hdr} HDR: not calibrated`); else if (deep) notes.push(`${q.bitDepth}-bit: not calibrated`);
      if (small) notes.push(`at ${q.height}p`);
      text = `${est.toFixed(1)} dB ±${err} · ${psnrWord(est)}${notes.length ? ' · ' + notes.join(' · ') : ''}`;
      // HDR (PQ / HLG) PSNR isn't comparable with SDR figures: no colour or alert, just the trend
      alertable = !hdr; verdict = hdr ? '' : psnrVerdict(est);
      tip = `Expected PSNR from the quantiser the encoder chose for each picture (${q.codec}), from the P pictures of the last 2 s; lowest single picture ${low.toFixed(1)} dB. ` +
        `Without the original this is an estimate from typical content, typically within ±${err} dB of measured PSNR: too low for simple graphics and too high for grainy or very detailed pictures. Best for following one feed over time.` +
        (small ? ` PSNR is measured at the coded size (${q.height} lines): on a large screen the upscaled picture looks softer than this figure suggests.` : '') +
        (hdr ? ` This stream is ${hdr} HDR; the estimate was calibrated on SDR, and PSNR on HDR video isn't comparable with SDR figures, so it raises no alert.`
          : deep ? ` This stream is ${q.bitDepth}-bit; the estimate was calibrated on 8-bit encodes, so treat the level as approximate.` : '');
    } else {
      const why = q && q.unavailable === 'converted' ? 'the app re-encodes this video for playback, so the stream\'s own QP isn\'t visible'
        : q && q.unavailable === 'unsupported' ? `${q.codec} doesn't expose a QP the app can read`
        : st.mode === 'vlc' ? 'not with the VLC engine' : st.mode === 'whep' ? 'not with WebRTC'
        : !s || !s.qp ? 'the app sees the transport stream only with the FFmpeg engine (desktop) or HLS/SRT (phone)' : 'waiting for video';
      text = q && q.frames != null && q.psnr == null ? 'waiting for pictures…' : `n/a (${why})`;
      tip = `PSNR estimate: ${why}. See Picture quality (est.) for the picture-based score.`;
    }
  }
  if (on) setRow('PSNR (est.)', text, verdict, tip);
  if (charts.psnr) charts.psnr.push([on ? est : null, on ? low : null]);
  // alert state: below the threshold for 10 s in a row (QP-based SDR estimates only)
  PSNR.low = on && alertable && est != null && est < pro.cfg.psnrMin ? PSNR.low + 1 : 0;
  PSNR.last = on ? est : null;
}

// once a second with the other quality stats
if (typeof qIngest === 'function') {
  const prev = qIngest;
  qIngest = function (s) { prev(s); try { psnrTick(s); } catch (e) { console.error(e); } };   // eslint-disable-line no-global-assign
}

RULES.push({ id: 'psnr', cat: 'quality', sev: 'warn', onset: 0,
  text: () => `PSNR estimate low: ${PSNR.last != null ? PSNR.last.toFixed(1) : '?'} dB ±4 (below ${pro.cfg.psnrMin} dB for 10 s)`,
  test: () => !!pro.cfg.psnr && PSNR.low >= 10 });
