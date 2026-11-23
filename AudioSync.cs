namespace StreamScope;

/// <summary>
/// Keeps audio that StreamScope plays itself (the VLC meter tap) in step with VLC's clock without
/// audible glitches. Live streams make VLC's clock jitter and re-lock to the sender, shifting each
/// block's due time by tens of milliseconds. Instead of dropping audio or inserting silence (which
/// stutters), the playback speed is nudged by at most ±0.5% via resampling: the same approach VLC's
/// own audio output uses. Hard corrections are kept for gross errors (>500 ms) only.
/// </summary>
public sealed class AudioSync
{
    private const double MaxSkew = 0.005;        // ±0.5% speed adjustment for small errors: inaudible
    private const double MaxSkewFast = 0.02;     // ±2% for large errors (brief)
    private const double HardLimitMs = 500;      // beyond this, jump instead of slewing
    private const double SmoothingMs = 1500;     // time constant of the error estimate

    private readonly int _ch;
    private readonly int _rate;
    private float[] _prev;
    private double _pos;                          // fractional read position carried between blocks
    private double _err;
    private bool _haveErr;

    public double Ratio { get; private set; } = 1.0;   // >1 = playing faster to drain extra buffer
    public double ErrorMs => _err;
    public int HardCorrections { get; private set; }

    public AudioSync(int rate, int channels)
    {
        _rate = rate; _ch = channels;
        _prev = new float[channels];
    }

    public void Reset() { _haveErr = false; _pos = 0; Array.Clear(_prev); Ratio = 1; }

    /// <summary>
    /// Processes one block. leadMs = how far ahead of now the block is due (pts - clock - output latency),
    /// bufferedMs = audio already queued for the device. Returns the number of output frames written to
    /// <paramref name="output"/> (0 = block dropped) and any silence to queue first.
    /// </summary>
    public int Process(float[] input, int frames, double leadMs, double bufferedMs, ref float[] output, out double silenceMs)
    {
        silenceMs = 0;
        double blockMs = frames * 1000.0 / _rate;
        bool clockOk = leadMs > -1000 && leadMs < 5000;
        if (clockOk)
        {
            double err = bufferedMs - leadMs;                       // > 0: this audio would play late
            if (!_haveErr) { _err = err; _haveErr = true; }
            else _err += (err - _err) * Math.Min(1.0, blockMs / SmoothingMs);

            if (_err > HardLimitMs) { _err -= blockMs; HardCorrections++; return 0; }       // far behind: drop
            if (_err < -HardLimitMs || (bufferedMs < 1 && err < -60))                       // start / far ahead
            {
                silenceMs = -err; _err = 0; _haveErr = false;
                if (bufferedMs >= 1) HardCorrections++;
            }
            // Small errors: up to ±0.5% (inaudible). Larger errors ramp to ±2% so a big clock re-lock is
            // absorbed within seconds without dropping or inserting audio.
            double a = Math.Abs(_err);
            double skew = a <= 100 ? a / 100 * MaxSkew : Math.Min(MaxSkewFast, MaxSkew + (a - 100) / 200 * (MaxSkewFast - MaxSkew));
            Ratio = 1.0 + Math.Sign(_err) * skew;
        }
        else Ratio = 1.0;

        return Resample(input, frames, Ratio, ref output);
    }

    /// <summary>Linear-interpolation resampler with continuity across blocks.</summary>
    private int Resample(float[] input, int frames, double ratio, ref float[] output)
    {
        int maxOut = (int)(frames / (ratio * 0.99)) + 4;
        if (output.Length < maxOut * _ch) output = new float[maxOut * _ch];
        int n = 0;
        double t = _pos;
        // virtual input: x[-1] = previous block's last frame, x[0..frames-1] = this block
        while (t < frames)
        {
            int i = (int)t; double f = t - i;
            for (int c = 0; c < _ch; c++)
            {
                float a = i == 0 ? _prev[c] : input[(i - 1) * _ch + c];
                float b = input[i * _ch + c];
                output[n * _ch + c] = (float)(a + (b - a) * f);
            }
            n++;
            t += ratio;
        }
        _pos = t - frames;
        if (frames > 0) for (int c = 0; c < _ch; c++) _prev[c] = input[(frames - 1) * _ch + c];
        return n;
    }
}
