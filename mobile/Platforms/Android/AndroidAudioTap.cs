using System.Runtime.InteropServices;
using Android.Media;
using LibVLCSharp.Shared;
using AudioTrack = Android.Media.AudioTrack;
using MediaPlayer = LibVLCSharp.Shared.MediaPlayer;

namespace StreamScope;

/// <summary>
/// The phone version of the desktop's VLC audio tap: receives VLC's decoded audio (48 kHz 16-bit through libvlc's
/// audio callbacks), measures it with <see cref="AudioMeter"/> for the page's loudness meters, scope and graphs, and
/// plays it through an Android AudioTrack. VLC's own Android audio output gives no access to the samples, so the
/// app plays the sound itself. Playback follows VLC's clock with <see cref="AudioSync"/>, as on the desktop.
/// </summary>
public sealed class AndroidAudioTap : IDisposable
{
    public const int Rate = 48000, Channels = 2;
    private const int ChunkFrames = Rate / 100;          // the writer hands AudioTrack 10 ms at a time
    private const double OutputLatencyMs = 40;           // mixer / device latency after the track's play head (estimate)
    private const double MinBufferMs = 150;              // as on the desktop: never let the queue run dry

    private readonly LibVLC _vlc;
    private readonly AudioMeter _meter;
    private readonly AudioSync _sync = new(Rate, Channels);
    private readonly object _lock = new();
    private readonly AudioTrack _track;
    private readonly Thread _writer;
    private volatile bool _closed, _paused;

    // queue of interleaved stereo samples (4 s), filled by VLC's thread and drained by the writer thread
    private readonly float[] _ring = new float[Rate * Channels * 4];
    private int _rHead, _rCount;
    private long _written;                                // frames handed to AudioTrack
    private volatile bool _started;
    private int _underruns, _emptyRun;

    private volatile int _inCh = 2;
    private float _volume = 1f;
    private bool _mute;
    private short[] _s16 = Array.Empty<short>();
    private float[] _in = Array.Empty<float>(), _f = Array.Empty<float>(), _o = Array.Empty<float>();
    private double _lastLead, _lastBuffered;
    private long _lastLog;

    // keep the delegates alive while native code holds them
    private readonly MediaPlayer.LibVLCAudioPlayCb _playCb;
    private readonly MediaPlayer.LibVLCAudioPauseCb _pauseCb;
    private readonly MediaPlayer.LibVLCAudioResumeCb _resumeCb;
    private readonly MediaPlayer.LibVLCAudioFlushCb _flushCb;
    private readonly MediaPlayer.LibVLCAudioDrainCb _drainCb;
    private readonly MediaPlayer.LibVLCVolumeCb _volumeCb;
    private readonly MediaPlayer.LibVLCAudioSetupCb _setupCb;
    private readonly MediaPlayer.LibVLCAudioCleanupCb _cleanupCb;

    public AndroidAudioTap(LibVLC vlc, Action<object> onBlock)
    {
        _vlc = vlc;
        _meter = new AudioMeter(Rate, "VLC tap", onBlock, () => new
        {
            errMs = Math.Round(_sync.ErrorMs), speedPct = Math.Round((_sync.Ratio - 1) * 100, 2), queuedMs = Math.Round(_lastBuffered),
            leadMs = Math.Round(_lastLead), underruns = _underruns, hard = _sync.HardCorrections
        });

        int min = AudioTrack.GetMinBufferSize(Rate, ChannelOut.Stereo, Encoding.PcmFloat);
        int bytes = Math.Max(min * 2, Rate / 10 * Channels * 4);   // at least 100 ms
        _track = new AudioTrack.Builder()
            .SetAudioAttributes(new AudioAttributes.Builder().SetUsage(AudioUsageKind.Media).SetContentType(AudioContentType.Movie).Build())
            .SetAudioFormat(new AudioFormat.Builder().SetEncoding(Encoding.PcmFloat).SetSampleRate(Rate).SetChannelMask(ChannelOut.Stereo).Build())
            .SetBufferSizeInBytes(bytes)
            .SetTransferMode(AudioTrackMode.Stream)
            .Build();
        _track.Play();
        _writer = new Thread(WriteLoop) { IsBackground = true, Name = "StreamScope audio" };
        _writer.Start();

        _playCb = OnPlay;
        _pauseCb = (_, _) => { _paused = true; Safe(() => _track.Pause()); };
        _resumeCb = (_, _) => { _paused = false; Safe(() => _track.Play()); };
        _flushCb = (_, _) => { lock (_lock) { _rHead = _rCount = 0; _sync.Reset(); _started = false; } };
        _drainCb = _ => { };
        _volumeCb = (_, vol, mute) => { _volume = vol; _mute = mute; };
        _setupCb = OnSetup;
        _cleanupCb = _ => { };
        Diagnostics.Write($"Audio tap: AudioTrack {Rate} Hz float stereo, buffer {bytes / (Channels * 4) * 1000 / Rate} ms");
    }

    public void Attach(MediaPlayer player)
    {
        player.SetAudioCallbacks(_playCb, _pauseCb, _resumeCb, _flushCb, _drainCb);
        player.SetAudioFormatCallback(_setupCb, _cleanupCb);
        player.SetVolumeCallback(_volumeCb);
    }

    private static void Safe(Action a) { try { a(); } catch { } }

    /// <summary>VLC asks which format to deliver: always 48 kHz float; 5.1 stays 5.1 (for the surround meters), anything else stereo.</summary>
    private int OnSetup(ref IntPtr opaque, ref IntPtr format, ref uint rate, ref uint channels)
    {
        try
        {
            // `format` is VLC's 4-character buffer: write exactly 4 bytes, never a whole IntPtr. LibVLC for Android's
            // audio callbacks (VLC 3.0 amem) accept exactly the name "S16N" (native 16-bit); converted to float here.
            ref byte f = ref System.Runtime.CompilerServices.Unsafe.As<IntPtr, byte>(ref format);
            System.Runtime.CompilerServices.Unsafe.Add(ref f, 0) = (byte)'S';
            System.Runtime.CompilerServices.Unsafe.Add(ref f, 1) = (byte)'1';
            System.Runtime.CompilerServices.Unsafe.Add(ref f, 2) = (byte)'6';
            System.Runtime.CompilerServices.Unsafe.Add(ref f, 3) = (byte)'N';
            int ch = channels >= 6 ? 6 : 2;
            rate = Rate; channels = (uint)ch;
            lock (_lock) { _inCh = ch; _meter.Reset(ch); }
            Diagnostics.Write($"Audio tap: VLC delivers {ch} channels");
            return 0;
        }
        catch { return 0; }
    }

    private double BufferedMs()
    {
        // queued here + handed to AudioTrack but not yet played (the play head is an unsigned 32-bit frame counter)
        uint head = 0;
        try { head = (uint)_track.PlaybackHeadPosition; } catch { }
        long inTrack = Math.Max(0, (long)(uint)((uint)Interlocked.Read(ref _written) - head));
        return (_rCount / Channels + inTrack) * 1000.0 / Rate;
    }

    private void OnPlay(IntPtr data, IntPtr samples, uint count, long pts)
    {
        try
        {
            if (_closed) return;
            lock (_lock)
            {
                int inCh = _inCh, frames = (int)count;
                int nIn = frames * inCh, n = frames * Channels;
                if (_in.Length < nIn) { _in = new float[nIn]; _s16 = new short[nIn]; }
                if (_f.Length < n) _f = new float[n];
                Marshal.Copy(samples, _s16, 0, nIn);
                for (int i = 0; i < nIn; i++) _in[i] = _s16[i] * (1f / 32768f);
                _meter.Measure(_in, frames, inCh);
                if (inCh == 2) Array.Copy(_in, _f, n);
                else
                    for (int i = 0; i < frames; i++)   // VLC's 5.1 order L R Ls Rs C LFE: ITU downmix (LFE omitted)
                    {
                        int o = i * 6;
                        float c = _in[o + 4] * 0.7071f;
                        _f[i * 2] = (_in[o] + c + _in[o + 2] * 0.7071f) * 0.5858f;
                        _f[i * 2 + 1] = (_in[o + 1] + c + _in[o + 3] * 0.7071f) * 0.5858f;
                    }
                float g = _mute ? 0f : _volume;
                if (g != 1f) for (int i = 0; i < n; i++) _f[i] *= g;

                double leadMs = (pts - _vlc.Clock) / 1000.0 - OutputLatencyMs;
                double bufferedMs = BufferedMs();
                int outFrames = _sync.Process(_f, frames, Math.Max(leadMs, MinBufferMs), bufferedMs, ref _o, out double silenceMs);
                if (silenceMs > 0) Enqueue(null, (int)(Rate * silenceMs / 1000));
                if (outFrames > 0) Enqueue(_o, outFrames);
                _lastLead = leadMs; _lastBuffered = bufferedMs;
                if (Environment.TickCount64 - _lastLog > 10000)
                {
                    _lastLog = Environment.TickCount64;
                    Diagnostics.Write($"Audio tap: lead {leadMs:0} ms, queued {bufferedMs:0} ms, sync error {_sync.ErrorMs:0} ms, " +
                                      $"speed {(_sync.Ratio - 1) * 100:+0.00;-0.00}%, underruns {_underruns}, hard corrections {_sync.HardCorrections}");
                }
                Monitor.PulseAll(_lock);
            }
        }
        catch { /* never throw into native code */ }
    }

    /// <summary>Adds frames to the queue (null = silence); when full, the oldest audio is dropped. Caller holds the lock.</summary>
    private void Enqueue(float[] src, int frames)
    {
        int n = frames * Channels, cap = _ring.Length;
        if (n > cap) n = cap;
        int over = _rCount + n - cap;
        if (over > 0) { _rHead = (_rHead + over) % cap; _rCount -= over; }
        int tail = (_rHead + _rCount) % cap;
        for (int i = 0; i < n; i++) { _ring[tail] = src == null ? 0f : src[i]; if (++tail == cap) tail = 0; }
        _rCount += n;
    }

    private void WriteLoop()
    {
        try { Android.OS.Process.SetThreadPriority(Android.OS.ThreadPriority.UrgentAudio); } catch { }
        var chunk = new float[ChunkFrames * Channels];
        while (!_closed)
        {
            int n = chunk.Length, have;
            lock (_lock)
            {
                if (_rCount == 0 && !_started) { Monitor.Wait(_lock, 50); continue; }   // nothing played yet: wait for audio
                have = Math.Min(n, _rCount);
                int cap = _ring.Length;
                for (int i = 0; i < have; i++) { chunk[i] = _ring[_rHead]; if (++_rHead == cap) _rHead = 0; }
                _rCount -= have;
                if (have == n) { _started = true; _emptyRun = 0; }
                else if (_started && !_paused)
                {
                    // a short gap is an audible underrun; a long one is the stream stopping or reconnecting: stop counting
                    if (have == 0 && ++_emptyRun >= 20) { _started = false; _emptyRun = 0; }
                    else _underruns++;
                }
            }
            if (have < n) Array.Clear(chunk, have, n - have);   // ran dry: play silence instead of stopping the track
            try
            {
                int w = _track.Write(chunk, 0, n, WriteMode.Blocking);   // paces this loop at the device's rate
                if (w > 0) Interlocked.Add(ref _written, w / Channels);
                else if (w < 0) Thread.Sleep(10);
            }
            catch { if (_closed) break; Thread.Sleep(10); }
        }
    }

    public void Dispose()
    {
        if (_closed) return;
        _closed = true;
        lock (_lock) Monitor.PulseAll(_lock);
        Safe(() => _track.Pause());
        Safe(() => _track.Flush());
        _writer.Join(500);
        Safe(() => _track.Stop());
        Safe(() => _track.Release());
    }
}
