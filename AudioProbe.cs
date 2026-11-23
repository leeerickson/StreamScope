namespace StreamScope;

/// <summary>
/// Extra per-block audio measurements shared by the VLC tap (the page's AudioWorklet does the same in JS):
/// true peak (ITU-R BS.1770-4 Annex 2, 4× oversampling), clicks (second-difference outliers),
/// dropouts (runs of exact digital zero inside audio), DC offset, and a short L/R scope window
/// for the goniometer and spectrum.
/// </summary>
public sealed class AudioProbe
{
    // BS.1770-4 Annex 2: 48-tap interpolation filter, 4 phases of 12 taps.
    private static readonly double[][] Phases =
    {
        new[] { 0.0017089843750, 0.0109863281250, -0.0196533203125, 0.0332031250000, -0.0594482421875, 0.1373291015625, 0.9721679687500, -0.1022949218750, 0.0476074218750, -0.0266113281250, 0.0148925781250, -0.0083007812500 },
        new[] { -0.0291748046875, 0.0292968750000, -0.0517578125000, 0.0891113281250, -0.1665039062500, 0.4650878906250, 0.7797851562500, -0.2003173828125, 0.1015625000000, -0.0582275390625, 0.0330810546875, -0.0189208984375 },
        new[] { -0.0189208984375, 0.0330810546875, -0.0582275390625, 0.1015625000000, -0.2003173828125, 0.7797851562500, 0.4650878906250, -0.1665039062500, 0.0891113281250, -0.0517578125000, 0.0292968750000, -0.0291748046875 },
        new[] { -0.0083007812500, 0.0148925781250, -0.0266113281250, 0.0476074218750, -0.1022949218750, 0.9721679687500, 0.1373291015625, -0.0594482421875, 0.0332031250000, -0.0196533203125, 0.0109863281250, 0.0017089843750 },
    };
    private const int Taps = 12, ScopeLen = 512;

    private readonly int _ch, _rate;
    private readonly double[][] _hist;      // ring of the last 12 input samples per channel
    private int _hpos;
    private readonly double[] _tp, _dc, _d1, _d2, _dEma;
    private readonly int[] _zeroRun;
    private readonly int _minZeroRun;
    private int _clicks, _dropouts;
    private readonly float[] _scopeL = new float[ScopeLen], _scopeR = new float[ScopeLen];
    private int _scopePos;

    public AudioProbe(int channels, int rate)
    {
        _ch = channels; _rate = rate;
        _hist = Enumerable.Range(0, channels).Select(_ => new double[Taps]).ToArray();
        _tp = new double[channels]; _dc = new double[channels]; _d1 = new double[channels]; _d2 = new double[channels];
        _dEma = Enumerable.Repeat(1.0, channels).ToArray(); _zeroRun = new int[channels];
        _minZeroRun = rate * 5 / 1000;   // 5 ms of exact zeros
    }

    public void Sample(int c, double v)
    {
        // true peak
        var h = _hist[c];
        h[_hpos] = v;
        double tp = Math.Abs(v);
        for (int p = 0; p < 4; p++)
        {
            var co = Phases[p];
            double acc = 0;
            for (int k = 0; k < Taps; k++) acc += co[k] * h[(_hpos - k + Taps) % Taps];
            acc = Math.Abs(acc);
            if (acc > tp) tp = acc;
        }
        if (tp > _tp[c]) _tp[c] = tp;
        _dc[c] += v;

        // click: second difference far above its running average while the signal isn't silent
        double d = Math.Abs(v - 2 * _d1[c] + _d2[c]);
        if (d > 0.3 && d > 25 * _dEma[c]) _clicks++;
        _dEma[c] = _dEma[c] * 0.999 + d * 0.001;
        _d2[c] = _d1[c]; _d1[c] = v;

        // dropout: a run of exact zeros that ends with audio again
        if (v == 0) _zeroRun[c]++;
        else { if (c == 0 && _zeroRun[c] >= _minZeroRun && _zeroRun[c] < _rate * 2) _dropouts++; _zeroRun[c] = 0; }
    }

    /// <summary>Call once per frame after all channels' Sample().</summary>
    public void EndFrame(double l, double r)
    {
        _hpos = (_hpos + 1) % Taps;
        _scopeL[_scopePos] = (float)l; _scopeR[_scopePos] = (float)r;
        _scopePos = (_scopePos + 1) % ScopeLen;
    }

    /// <summary>Block results; resets the per-block accumulators.</summary>
    public (double[] truePeak, double[] dc, int clicks, int dropouts) Take(int n)
    {
        var tp = (double[])_tp.Clone();
        var dc = _dc.Select(x => n > 0 ? x / n : 0).ToArray();
        int cl = _clicks, dr = _dropouts;
        Array.Clear(_tp); Array.Clear(_dc); _clicks = 0; _dropouts = 0;
        return (tp, dc, cl, dr);
    }

    /// <summary>The last 512 L/R samples in time order (rounded to keep the message small).</summary>
    public (double[] l, double[] r) Scope()
    {
        var l = new double[ScopeLen]; var r = new double[ScopeLen];
        for (int i = 0; i < ScopeLen; i++)
        {
            int j = (_scopePos + i) % ScopeLen;
            l[i] = Math.Round(_scopeL[j], 4); r[i] = Math.Round(_scopeR[j], 4);
        }
        return (l, r);
    }
}
