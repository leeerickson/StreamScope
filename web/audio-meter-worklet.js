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

class MeterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.coeffs = kWeightCoeffs(sampleRate);
    this.blockLen = Math.round(sampleRate * 0.1);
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
    if (!this.state || this.state.length !== ch) this.state = Array.from({ length: ch }, () => new Float64Array(8));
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
        clip: this.clip, corr: this.ll > 0 && this.rr > 0 ? this.lr / Math.sqrt(this.ll * this.rr) : null
      });
      this.reset(this.ch);
    }
    // pass-through silence (output is only connected to a muted sink to keep the graph running)
    return true;
  }
}
registerProcessor('meter-processor', MeterProcessor);
