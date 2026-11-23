// AudioWorklet: measures every sample and posts one block per 100 ms with
// per-channel sample peak, mean square, K-weighted mean square (ITU-R BS.1770),
// clipped-sample count and L/R correlation sums. Same block format as the C# VLC tap.

function kWeightCoeffs(fs) {
  // BS.1770 K-weighting, recomputed for the actual sample rate (as in libebur128).
  let f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
  let K = Math.tan(Math.PI * f0 / fs);
  const Vh = Math.pow(10, G / 20), Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const s1 = {
    b0: (Vh + Vb * K / Q + K * K) / a0, b1: 2 * (K * K - Vh) / a0, b2: (Vh - Vb * K / Q + K * K) / a0,
    a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0
  };
  f0 = 38.13547087602444; Q = 0.5003270373238773;
  K = Math.tan(Math.PI * f0 / fs);
  a0 = 1 + K / Q + K * K;
  const s2 = { b0: 1, b1: -2, b2: 1, a1: 2 * (K * K - 1) / a0, a2: (1 - K / Q + K * K) / a0 };
  return [s1, s2];
}

// BS.1770-4 Annex 2 true-peak interpolation filter (4 phases × 12 taps)
const TP = [
  [0.0017089843750, 0.0109863281250, -0.0196533203125, 0.0332031250000, -0.0594482421875, 0.1373291015625, 0.9721679687500, -0.1022949218750, 0.0476074218750, -0.0266113281250, 0.0148925781250, -0.0083007812500],
  [-0.0291748046875, 0.0292968750000, -0.0517578125000, 0.0891113281250, -0.1665039062500, 0.4650878906250, 0.7797851562500, -0.2003173828125, 0.1015625000000, -0.0582275390625, 0.0330810546875, -0.0189208984375],
  [-0.0189208984375, 0.0330810546875, -0.0582275390625, 0.1015625000000, -0.2003173828125, 0.7797851562500, 0.4650878906250, -0.1665039062500, 0.0891113281250, -0.0517578125000, 0.0292968750000, -0.0291748046875],
  [-0.0083007812500, 0.0148925781250, -0.0266113281250, 0.0476074218750, -0.1022949218750, 0.9721679687500, 0.1373291015625, -0.0594482421875, 0.0332031250000, -0.0196533203125, 0.0109863281250, 0.0017089843750]
];
const SCOPE = 512;

class MeterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.coeffs = kWeightCoeffs(sampleRate);
    this.blockLen = Math.round(sampleRate * 0.1);
    this.light = false; this.blocks = 0;
    this.port.onmessage = e => { if (e.data && 'light' in e.data) this.light = !!e.data.light; };
    this.scopeL = new Float32Array(SCOPE); this.scopeR = new Float32Array(SCOPE); this.scopePos = 0;
    this.minZero = Math.round(sampleRate * 0.005);
    this.reset(0);
  }
  reset(ch) {
    this.ch = ch;
    this.n = 0;
    this.peak = new Float64Array(ch);
    this.ms = new Float64Array(ch);
    this.kms = new Float64Array(ch);
    this.clip = 0;
    this.lr = 0; this.ll = 0; this.rr = 0;
    if (!this.state || this.state.length !== ch) {
      this.state = Array.from({ length: ch }, () => new Float64Array(8));
      this.hist = Array.from({ length: ch }, () => new Float64Array(12));
      this.dprev = Array.from({ length: ch }, () => Float64Array.of(0, 0, 1));   // x[n-1], x[n-2], ema(|d2|) (starts high: no false clicks at start)
      this.zero = new Int32Array(ch);
      this.hpos = new Int32Array(ch);
    }
    this.tp = new Float64Array(ch); this.dc = new Float64Array(ch);
    this.clicks = 0; this.dropouts = 0;
  }
  process(inputs, outputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    if (input.length !== this.ch) this.reset(input.length);
    const len = input[0].length, [s1, s2] = this.coeffs;
    for (let c = 0; c < this.ch; c++) {
      const x = input[c], st = this.state[c];
      let pk = this.peak[c], ms = 0, kms = 0, clip = 0;
      // st: [x1,x2,y1,y2] for stage 1, [x1,x2,y1,y2] for stage 2
      for (let i = 0; i < len; i++) {
        const v = x[i], a = v < 0 ? -v : v;
        if (a > pk) pk = a;
        if (a >= 0.999) clip++;
        ms += v * v;
        const y1 = s1.b0 * v + s1.b1 * st[0] + s1.b2 * st[1] - s1.a1 * st[2] - s1.a2 * st[3];
        st[1] = st[0]; st[0] = v; st[3] = st[2]; st[2] = y1;
        const y2 = s2.b0 * y1 + s2.b1 * st[4] + s2.b2 * st[5] - s2.a1 * st[6] - s2.a2 * st[7];
        st[5] = st[4]; st[4] = y1; st[7] = st[6]; st[6] = y2;
        kms += y2 * y2;
      }
      this.peak[c] = pk; this.ms[c] += ms; this.kms[c] += kms; this.clip += clip;
      if (!this.light) this.probe(c, x, len);
    }
    { // scope window (L/R)
      const L = input[0], R = input[1] || input[0];
      for (let i = 0; i < len; i++) { this.scopeL[this.scopePos] = L[i]; this.scopeR[this.scopePos] = R[i]; this.scopePos = (this.scopePos + 1) % SCOPE; }
    }
    if (this.ch >= 2) {
      const L = input[0], R = input[1];
      for (let i = 0; i < len; i++) { this.lr += L[i] * R[i]; this.ll += L[i] * L[i]; this.rr += R[i] * R[i]; }
    }
    this.n += len;
    if (this.n >= this.blockLen) {
      const n = this.n;
      this.port.postMessage({
        n, rate: sampleRate, ch: this.ch,
        peak: Array.from(this.peak), ms: Array.from(this.ms, v => v / n), kms: Array.from(this.kms, v => v / n),
        clip: this.clip, corr: this.ll > 0 && this.rr > 0 ? this.lr / Math.sqrt(this.ll * this.rr) : null,
        tp: this.light ? null : Array.from(this.tp), dc: Array.from(this.dc, v => v / n), clicks: this.clicks, dropouts: this.dropouts,
        scope: (++this.blocks % 2 === 0) ? this.scopeCopy() : null
      });
      this.reset(this.ch);
    }
    // pass-through silence (output is only connected to a muted sink to keep the graph running)
    return true;
  }
}
MeterProcessor.prototype.scopeCopy = function () {
  const l = new Array(SCOPE), r = new Array(SCOPE);
  for (let i = 0; i < SCOPE; i++) { const j = (this.scopePos + i) % SCOPE; l[i] = this.scopeL[j]; r[i] = this.scopeR[j]; }
  return { l, r };
};
// true peak (4× oversampled), DC, clicks (second-difference outliers), dropouts (≥5 ms of exact zeros inside audio)
MeterProcessor.prototype.probe = function (c, x, len) {
  const h = this.hist[c], d = this.dprev[c];
  let hp = this.hpos[c], tp = this.tp[c], dc = 0, z = this.zero[c];
  for (let i = 0; i < len; i++) {
    const v = x[i];
    h[hp] = v;
    let a = v < 0 ? -v : v; if (a > tp) tp = a;
    for (let p = 0; p < 4; p++) {
      const co = TP[p]; let acc = 0;
      for (let k = 0; k < 12; k++) acc += co[k] * h[(hp - k + 12) % 12];
      if (acc < 0) acc = -acc;
      if (acc > tp) tp = acc;
    }
    hp = (hp + 1) % 12;
    dc += v;
    const d2 = Math.abs(v - 2 * d[0] + d[1]);
    if (d2 > 0.3 && d2 > 25 * d[2]) this.clicks++;
    d[2] = d[2] * 0.999 + d2 * 0.001; d[1] = d[0]; d[0] = v;
    if (v === 0) z++; else { if (c === 0 && z >= this.minZero && z < sampleRate * 2) this.dropouts++; z = 0; }
  }
  this.hpos[c] = hp; this.tp[c] = tp; this.dc[c] += dc; this.zero[c] = z;
};
registerProcessor('meter-processor', MeterProcessor);
