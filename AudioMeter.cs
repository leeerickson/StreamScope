namespace StreamScope;

/// <summary>
/// Measures interleaved float audio in 100 ms blocks (peak, RMS, BS.1770 K-weighted energy, clipping, L/R correlation,
/// plus <see cref="AudioProbe"/>'s true peak / clicks / dropouts / scope) and produces "audioBlock" messages in the
/// format of the page's AudioWorklet, so every audio source feeds the same meters. Used by the desktop VLC tap
/// (WASAPI playback) and the phone's VLC tap (Android AudioTrack playback). Not thread safe: call from one thread.
/// </summary>
public sealed class AudioMeter
{
    public const int MaxIn = 6;
    private readonly int _rate, _blockLen;
    private readonly Action<object> _onBlock;
    private readonly Func<object> _sync;
    private readonly string _srcName;
    private readonly Biquad[,] _k = new Biquad[MaxIn, 2];
    private readonly double[] _peak = new double[MaxIn], _ms = new double[MaxIn], _kms = new double[MaxIn];
    private AudioProbe _probe;
    private int _blocks, _clip, _n;
    private double _lr, _ll, _rr;

    /// <summary>Lightweight mode: no true peak / click analysis, no scope.</summary>
    public bool Light { get; set; }

    /// <param name="srcName">Shown on the page, e.g. "VLC tap"; the format is appended.</param>
    /// <param name="sync">Optional playback-sync figures attached to each block (may return null).</param>
    public AudioMeter(int rate, string srcName, Action<object> onBlock, Func<object> sync = null)
    {
        _rate = rate; _blockLen = rate / 10; _srcName = srcName; _onBlock = onBlock; _sync = sync;
        var (s1, s2) = Biquad.KWeighting(rate);
        for (int c = 0; c < MaxIn; c++) { _k[c, 0] = s1.Clone(); _k[c, 1] = s2.Clone(); }
        _probe = new AudioProbe(2, rate);
    }

    /// <summary>The source's channel count changed (2 or 6): restart the current block.</summary>
    public void Reset(int ch)
    {
        _probe = new AudioProbe(ch, _rate);
        Array.Clear(_peak); Array.Clear(_ms); Array.Clear(_kms);
        _lr = _ll = _rr = 0; _clip = 0; _n = 0;
    }

    // VLC 5.1 order L R Ls Rs C LFE → report in the usual L R C LFE Ls Rs order
    private static readonly int[] Map51 = { 0, 1, 4, 5, 2, 3 };

    /// <summary>Measures <paramref name="frames"/> interleaved frames of <paramref name="ch"/> channels (VLC order for 5.1).</summary>
    public void Measure(float[] x, int frames, int ch)
    {
        for (int i = 0; i < frames; i++)
        {
            int o = i * ch;
            for (int c = 0; c < ch; c++)
            {
                double v = x[o + (ch == 6 ? Map51[c] : c)];
                double a = Math.Abs(v);
                if (a > _peak[c]) _peak[c] = a;
                if (a >= 0.999) _clip++;
                _ms[c] += v * v;
                double y = _k[c, 1].Process(_k[c, 0].Process(v));
                _kms[c] += y * y;
                if (!Light) _probe.Sample(c, v);
            }
            double l = x[o], r = x[o + 1];
            _probe.EndFrame(l, r);
            _lr += l * r; _ll += l * l; _rr += r * r;
            if (++_n >= _blockLen) Flush(ch);
        }
    }

    private void Flush(int ch)
    {
        int n = _n;
        var (tp, dc, clicks, dropouts) = _probe.Take(n);
        object scope = null;
        if (!Light && ++_blocks % 3 == 0) { var (sl, sr) = _probe.Scope(); scope = new { l = sl, r = sr }; }
        var block = new
        {
            type = "audioBlock",
            n,
            rate = _rate,
            ch,
            src = $"{_srcName} ({_rate / 1000} kHz {(ch == 6 ? "5.1" : "stereo")})",
            peak = _peak.Take(ch).ToArray(),
            ms = _ms.Take(ch).Select(v => v / n).ToArray(),
            kms = _kms.Take(ch).Select(v => v / n).ToArray(),
            tp = Light ? null : tp, dc = dc.Select(v => Math.Round(v, 5)).ToArray(), clicks, dropouts, scope,
            clip = _clip,
            corr = _ll > 0 && _rr > 0 ? _lr / Math.Sqrt(_ll * _rr) : (double?)null,
            sync = _sync?.Invoke()
        };
        Array.Clear(_peak); Array.Clear(_ms); Array.Clear(_kms);
        _lr = _ll = _rr = 0; _clip = 0; _n = 0;
        _onBlock(block);
    }

    private sealed class Biquad
    {
        private readonly double _b0, _b1, _b2, _a1, _a2;
        private double _x1, _x2, _y1, _y2;
        public Biquad(double b0, double b1, double b2, double a1, double a2) { _b0 = b0; _b1 = b1; _b2 = b2; _a1 = a1; _a2 = a2; }
        public Biquad Clone() => new(_b0, _b1, _b2, _a1, _a2);
        public double Process(double x)
        {
            double y = _b0 * x + _b1 * _x1 + _b2 * _x2 - _a1 * _y1 - _a2 * _y2;
            _x2 = _x1; _x1 = x; _y2 = _y1; _y1 = y;
            return y;
        }

        /// <summary>ITU-R BS.1770 K-weighting (pre-filter + RLB high-pass) for any sample rate.</summary>
        public static (Biquad, Biquad) KWeighting(double fs)
        {
            double f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
            double K = Math.Tan(Math.PI * f0 / fs);
            double Vh = Math.Pow(10, G / 20), Vb = Math.Pow(Vh, 0.4996667741545416);
            double a0 = 1 + K / Q + K * K;
            var s1 = new Biquad((Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0,
                                2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0);
            f0 = 38.13547087602444; Q = 0.5003270373238773;
            K = Math.Tan(Math.PI * f0 / fs);
            a0 = 1 + K / Q + K * K;
            var s2 = new Biquad(1, -2, 1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0);
            return (s1, s2);
        }
    }
}
