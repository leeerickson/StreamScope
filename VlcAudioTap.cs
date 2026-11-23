using System.Runtime.InteropServices;
using LibVLCSharp.Shared;
using NAudio.CoreAudioApi;
using NAudio.Wave;

namespace StreamScope;

/// <summary>
/// Receives VLC's decoded audio (48 kHz float stereo via libvlc audio callbacks), measures it in
/// 100 ms blocks (peak, RMS, BS.1770 K-weighted energy, clipping, L/R correlation) and plays it
/// through WASAPI. The block format matches the page's AudioWorklet, so both feed the same meters.
/// </summary>
public sealed class VlcAudioTap : IDisposable
{
    public const int Rate = 48000, Channels = 2;
    private const int BlockLen = Rate / 10;
    private const int OutputLatencyMs = 100;   // WASAPI device buffer
    private const double MinBufferMs = 150;     // never let our queue run dry (stutter) on just-in-time delivery
    private readonly AudioSync _sync = new(Rate, Channels);
    private float[] _o = Array.Empty<float>();
    private double _lastLead, _lastBuffered;
    private long _lastLog;
    private UnderrunCounter _counter;

    private readonly Action<object> _onBlock;
    private readonly LibVLC _vlc;
    private readonly BufferedWaveProvider _buffer;
    private WasapiOut _out;
    private readonly Action<string> _onError;
    private volatile bool _outputFailed;
    private readonly object _lock = new();
    private float _volume = 0.8f;
    private bool _mute;
    private float[] _f = Array.Empty<float>();
    private byte[] _b = Array.Empty<byte>();

    // keep delegates alive while native code holds them
    private readonly MediaPlayer.LibVLCAudioPlayCb _playCb;
    private readonly MediaPlayer.LibVLCAudioPauseCb _pauseCb;
    private readonly MediaPlayer.LibVLCAudioResumeCb _resumeCb;
    private readonly MediaPlayer.LibVLCAudioFlushCb _flushCb;
    private readonly MediaPlayer.LibVLCAudioDrainCb _drainCb;
    private readonly MediaPlayer.LibVLCVolumeCb _volumeCb;

    // meter state
    private readonly Biquad[,] _k = new Biquad[Channels, 2];
    private readonly double[] _peak = new double[Channels], _ms = new double[Channels], _kms = new double[Channels];
    private double _lr, _ll, _rr;
    private int _clip, _n;

    public VlcAudioTap(LibVLC vlc, Action<object> onBlock, Action<string> onError)
    {
        _onError = onError;
        _vlc = vlc;
        _onBlock = onBlock;
        var (s1, s2) = Biquad.KWeighting(Rate);
        for (int c = 0; c < Channels; c++) { _k[c, 0] = s1.Clone(); _k[c, 1] = s2.Clone(); }

        _buffer = new BufferedWaveProvider(WaveFormat.CreateIeeeFloatWaveFormat(Rate, Channels))
        {
            BufferDuration = TimeSpan.FromSeconds(4), DiscardOnBufferOverflow = true, ReadFully = true
        };
        // WASAPI COM objects must live in the multithreaded apartment: if they're created on the STA UI
        // thread, NAudio's playback thread can't use them in .NET (InvalidCastException on a background
        // thread, which terminates the process). So create, start and stop the output on MTA threads.
        RunMta(() =>
        {
            _out = new WasapiOut(AudioClientShareMode.Shared, true, OutputLatencyMs);
            _out.PlaybackStopped += (_, e) =>
            {
                if (e.Exception == null) return;
                _outputFailed = true;
                _onError?.Invoke(e.Exception.Message);
            };
            _counter = new UnderrunCounter(_buffer);
            _out.Init(_counter);
            _out.Play();
        });

        _playCb = OnPlay;
        _pauseCb = (_, _) => Task.Run(() => Safe(() => _out?.Pause()));
        _resumeCb = (_, _) => Task.Run(() => Safe(() => _out?.Play()));
        _flushCb = (_, _) => { lock (_lock) { _buffer.ClearBuffer(); _sync.Reset(); if (_counter != null) _counter.Started = false; } }; _drainCb = _ => { };
        _volumeCb = (_, vol, mute) => { _volume = vol; _mute = mute; };
    }

    public void Attach(MediaPlayer player)
    {
        player.SetAudioFormat("FL32", Rate, Channels);
        player.SetAudioCallbacks(_playCb, _pauseCb, _resumeCb, _flushCb, _drainCb);
        player.SetVolumeCallback(_volumeCb);
    }

    private static void Safe(Action a) { try { a(); } catch { } }

    /// <summary>Runs on a thread-pool (MTA) thread and rethrows any failure to the caller.</summary>
    private static void RunMta(Action a)
    {
        if (Thread.CurrentThread.GetApartmentState() == ApartmentState.MTA) { a(); return; }
        Exception err = null;
        Task.Run(() => { try { a(); } catch (Exception ex) { err = ex; } }).Wait();
        if (err != null) throw new InvalidOperationException(err.Message, err);
    }

    private void OnPlay(IntPtr data, IntPtr samples, uint count, long pts)
    {
        try
        {
            if (_outputFailed) return;
            int n = (int)count * Channels;
            lock (_lock)
            {
                if (_f.Length < n) { _f = new float[n]; _b = new byte[n * 4]; }
                Marshal.Copy(samples, _f, 0, n);
                Measure(_f, (int)count);

                float g = _mute ? 0f : _volume;
                if (g != 1f) for (int i = 0; i < n; i++) _f[i] *= g;

                // Schedule by VLC's clock (pts - now), but never keep less than MinBufferMs queued: if VLC
                // hands audio over just in time, a tiny A/V offset is far better than the device running dry.
                double leadMs = (pts - _vlc.Clock) / 1000.0 - OutputLatencyMs;
                double bufferedMs = _buffer.BufferedDuration.TotalMilliseconds;
                double target = Math.Max(leadMs, MinBufferMs);
                int outFrames = _sync.Process(_f, (int)count, target, bufferedMs, ref _o, out double silenceMs);
                if (silenceMs > 0) AddSilence(silenceMs);
                if (outFrames > 0)
                {
                    int bytes = outFrames * Channels * 4;
                    if (_b.Length < bytes) _b = new byte[bytes];
                    Buffer.BlockCopy(_o, 0, _b, 0, bytes);
                    _buffer.AddSamples(_b, 0, bytes);
                }
                _lastLead = leadMs; _lastBuffered = bufferedMs;
                if (Environment.TickCount64 - _lastLog > 10000)
                {
                    _lastLog = Environment.TickCount64;
                    Diagnostics.Write($"VLC audio tap: lead {leadMs:0} ms, queued {bufferedMs:0} ms, sync error {_sync.ErrorMs:0} ms, " +
                                      $"speed {(_sync.Ratio - 1) * 100:+0.00;-0.00}%, underruns {_counter.Underruns}, hard corrections {_sync.HardCorrections}");
                }
            }
        }
        catch { /* never throw into native code */ }
    }

    private void AddSilence(double ms)
    {
        int frames = (int)(Rate * ms / 1000.0);
        if (frames <= 0) return;
        var z = new byte[frames * Channels * 4];
        _buffer.AddSamples(z, 0, z.Length);
    }

    private void Measure(float[] x, int frames)
    {
        for (int i = 0; i < frames; i++)
        {
            double l = x[i * 2], r = x[i * 2 + 1];
            Accumulate(0, l); Accumulate(1, r);
            _lr += l * r; _ll += l * l; _rr += r * r;
            if (++_n >= BlockLen) Flush();
        }
    }

    private void Accumulate(int c, double v)
    {
        double a = Math.Abs(v);
        if (a > _peak[c]) _peak[c] = a;
        if (a >= 0.999) _clip++;
        _ms[c] += v * v;
        double y = _k[c, 1].Process(_k[c, 0].Process(v));
        _kms[c] += y * y;
    }

    private void Flush()
    {
        int n = _n;
        var block = new
        {
            type = "audioBlock",
            n,
            rate = Rate,
            ch = Channels,
            src = "VLC tap (48 kHz stereo)",
            peak = _peak.ToArray(),
            ms = _ms.Select(v => v / n).ToArray(),
            kms = _kms.Select(v => v / n).ToArray(),
            clip = _clip,
            corr = _ll > 0 && _rr > 0 ? _lr / Math.Sqrt(_ll * _rr) : (double?)null,
            sync = new { errMs = Math.Round(_sync.ErrorMs), speedPct = Math.Round((_sync.Ratio - 1) * 100, 2), queuedMs = Math.Round(_lastBuffered),
                         leadMs = Math.Round(_lastLead), underruns = _counter?.Underruns ?? 0, hard = _sync.HardCorrections }
        };
        Array.Clear(_peak); Array.Clear(_ms); Array.Clear(_kms);
        _lr = _ll = _rr = 0; _clip = 0; _n = 0;
        _onBlock(block);
    }

    public void Dispose()
    {
        var o = _out; _out = null;
        if (o == null) return;
        Task.Run(() => { Safe(() => o.Stop()); Safe(() => o.Dispose()); }).Wait(3000);
    }

    /// <summary>Counts device reads that found less audio queued than requested (audible gaps).</summary>
    private sealed class UnderrunCounter : IWaveProvider
    {
        private readonly BufferedWaveProvider _b;
        public volatile int Underruns;
        public volatile bool Started;
        public UnderrunCounter(BufferedWaveProvider b) { _b = b; }
        public WaveFormat WaveFormat => _b.WaveFormat;
        public int Read(byte[] buffer, int offset, int count)
        {
            int have = _b.BufferedBytes;
            if (have >= count) Started = true;
            else if (Started) Underruns++;
            return _b.Read(buffer, offset, count);
        }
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
