// Loudness meter check: runs the page's real AudioWorklet meter (web/audio-meter-worklet.js) and AudioStats (web/app.js)
// on EBU Tech 3341 (loudness) and Tech 3342 (loudness range) style test signals, plus true-peak cases, at 48 and
// 44.1 kHz. Exits with 1 if any reading is outside its tolerance.   Usage: node tools/loudness-test.js web
const fs = require('fs'), path = require('path');
const WEB = process.argv[2] || 'web';
let failed = 0;
let Proc;
global.AudioWorkletProcessor = class { constructor() { this.port = { postMessage: m => this.onBlock && this.onBlock(m), onmessage: null }; } };
global.registerProcessor = (n, c) => { Proc = c; };
function runMeter(rate, chans, gen, seconds, statsCb) {
  global.sampleRate = rate;
  eval(fs.readFileSync(path.join(WEB, 'audio-meter-worklet.js'), 'utf8').replace("registerProcessor('meter-processor', MeterProcessor);", "registerProcessor('m', MeterProcessor);"));
  const p = new Proc(); p.onBlock = statsCb;
  const Q = 128, total = Math.round(rate * seconds);
  for (let i0 = 0; i0 < total; i0 += Q) {
    const bufs = Array.from({ length: chans }, () => new Float32Array(Q));
    for (let i = 0; i < Q; i++) { const t = i0 + i; for (let c = 0; c < chans; c++) bufs[c][i] = gen(t, c); }
    p.process([bufs], []);
  }
}
// AudioStats from app.js with minimal stubs
const app = fs.readFileSync(path.join(WEB, 'app.js'), 'utf8');
const cls = app.slice(app.indexOf('class AudioStats {'), app.indexOf('const audioStats = new AudioStats();'));
const st = { paused: false, settings: { silenceDb: -60 }, mode: 'hls' };
const log = () => {};
const dB = v => v > 0 ? 20 * Math.log10(v) : -Infinity;
const lufsOf = p => p > 0 ? -0.691 + 10 * Math.log10(p) : -Infinity;
let fakeNow = 0; global.performance = { now: () => fakeNow };
const AudioStats = eval('(' + cls + ')');
function measure(name, rate, chans, gen, seconds, expect) {
  const a = new AudioStats(); let tp = 0;
  runMeter(rate, chans, gen, seconds, b => { fakeNow += 100; a.push(b); if (b.tp) tp = Math.max(tp, ...b.tp); });
  a.computeIntegrated();
  const r = { M: a.momentary, S: a.shortTerm, I: a.integrated, LRA: a.lra, TP: dB(tp) };
  const bits = Object.entries(expect).map(([k, [v, tol]]) => { const got = r[k]; const ok = got != null && isFinite(got) && Math.abs(got - v) <= tol; if (!ok) failed++; return `${k} ${got == null ? '—' : got.toFixed(2)} (expect ${+v.toFixed(2)}±${tol}) ${ok ? 'PASS' : 'FAIL'}`; });
  console.log(`${name.padEnd(46)} ${bits.join(' · ')}`);
}
const sine = (db, f = 1000, rate = 48000, ph = 0) => t => Math.pow(10, db / 20) * Math.sin(2 * Math.PI * f * t / rate + ph);
const seq = (rate, parts) => { const cum = []; let acc = 0; for (const [sec, g] of parts) { acc += sec * rate; cum.push([acc, g]); } return t => { for (const [end, g] of cum) if (t < end) return g(t); return 0; }; };
for (const rate of [48000, 44100]) {
  console.log(`\n=== ${rate} Hz ===`);
  measure('3341 #1  stereo 1 kHz −23 dBFS, 20 s', rate, 2, (t) => sine(-23, 1000, rate)(t), 20, { M: [-23, 0.1], S: [-23, 0.1], I: [-23, 0.1] });
  measure('3341 #2  stereo 1 kHz −33 dBFS, 20 s', rate, 2, (t) => sine(-33, 1000, rate)(t), 20, { M: [-33, 0.1], S: [-33, 0.1], I: [-33, 0.1] });
  measure('3341 #3  −36 / −23 / −36 dBFS (10/60/10 s)', rate, 2, seq(rate, [[10, sine(-36, 1000, rate)], [60, sine(-23, 1000, rate)], [10, sine(-36, 1000, rate)]]), 80, { I: [-23, 0.1] });
  measure('3341 #4  −72/−36/−23/−36/−72 (10/10/60/10/10)', rate, 2, seq(rate, [[10, sine(-72, 1000, rate)], [10, sine(-36, 1000, rate)], [60, sine(-23, 1000, rate)], [10, sine(-36, 1000, rate)], [10, sine(-72, 1000, rate)]]), 100, { I: [-23, 0.1] });
  measure('3341 #5  −26 / −20 / −26 dBFS (20/20.1/20 s)', rate, 2, seq(rate, [[20, sine(-26, 1000, rate)], [20.1, sine(-20, 1000, rate)], [20, sine(-26, 1000, rate)]]), 60.1, { I: [-23, 0.1] });
  measure('3342 #1  −20 / −30 dBFS (20 s each)', rate, 2, seq(rate, [[20, sine(-20, 1000, rate)], [20, sine(-30, 1000, rate)]]), 40, { LRA: [10, 1] });
  measure('3342 #2  −20 / −15 dBFS (20 s each)', rate, 2, seq(rate, [[20, sine(-20, 1000, rate)], [20, sine(-15, 1000, rate)]]), 40, { LRA: [5, 1] });
  measure('3342 #3  −40 / −20 dBFS (20 s each)', rate, 2, seq(rate, [[20, sine(-40, 1000, rate)], [20, sine(-20, 1000, rate)]]), 40, { LRA: [20, 1] });
  measure('3342 #4  −50/−35/−20/−35/−50 (20 s each)', rate, 2, seq(rate, [[20, sine(-50, 1000, rate)], [20, sine(-35, 1000, rate)], [20, sine(-20, 1000, rate)], [20, sine(-35, 1000, rate)], [20, sine(-50, 1000, rate)]]), 100, { LRA: [15, 1] });
  // 5.1 channel weights: L R C at -28 dBFS (G 1.0), Ls Rs at -24.5 dBFS (G 1.41), LFE ignored. By hand:
  // -23 + 10·log10((3·10^(-5/10) + 2·1.41·10^(-1.5/10)) / 2) = -21.32 LUFS
  measure('5.1 weights (L R C −28, Ls Rs −24.5, LFE loud)', rate, 6, (t, c) => sine(c >= 4 ? -24.5 : c === 3 ? -6 : -28, 1000, rate)(t), 20, { I: [-21.32, 0.1] });
  // 7.1: the rear pair is weighted like the surrounds (1.41)
  measure('7.1 weights (rear pair as surrounds)', rate, 8, (t, c) => c === 3 ? 0 : sine(c >= 4 ? -27.5 : -28, 1000, rate)(t), 20, { I: [-23 + 10 * Math.log10((3 * Math.pow(10, -0.5) + 4 * 1.41 * Math.pow(10, -0.45)) / 2), 0.1] });
  // true peak: fs/4 sine at 45° phase, samples at ±0.5 of a 0 dBFS... (peak between samples)
  measure('TP  fs/4 sine, 45° phase, peak −6 dBFS', rate, 2, t => 0.5 * Math.sin(2 * Math.PI * t / 4 + Math.PI / 4), 5, { TP: [-6.02, 0.5] });
  measure('TP  1 kHz sine at 0 dBFS (sample peak ≈ TP)', rate, 2, sine(0, 1000, rate), 5, { TP: [0, 0.3] });
  measure('TP  997 Hz sine at −1 dBFS', rate, 2, sine(-1, 997, rate), 5, { TP: [-1, 0.3] });
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll loudness checks passed');
process.exit(failed ? 1 : 0);
