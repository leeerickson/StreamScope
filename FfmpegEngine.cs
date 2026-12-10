using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;

namespace StreamScope;

/// <summary>
/// FFmpeg engine: ffmpeg receives the stream (SRT and anything else FFmpeg reads), passes video through
/// untouched, re-encodes audio to AAC with timestamp-gap correction (aresample=async) and writes MPEG-TS
/// to stdout. A tiny HTTP relay on 127.0.0.1 serves that TS to the page, where mpegts.js plays it in the
/// browser engine. No Windows-specific code here, so it can be exercised on any OS.
/// </summary>
public sealed class FfmpegEngine : IDisposable
{
    public sealed class Options
    {
        public bool TranscodeVideo { get; set; }      // H.264 re-encode (for HEVC sources the browser can't decode)
        public int? SrtLatencyMs { get; set; }
        public string SrtPassphrase { get; set; }
        public int SrtKeyLength { get; set; }
        public string SrtStreamId { get; set; }
        /// <summary>Read MPEG-TS from stdin (fed by <see cref="WriteInput"/>, e.g. from the libsrt receiver) instead of the URL.</summary>
        public bool InputFromStdin { get; set; }
        /// <summary>Multiview tiles: no clip buffer, captions or ad-marker parsing (tiles show none of them).</summary>
        public bool Light { get; set; }
        /// <summary>FFmpeg's major version (0 = unknown); newer options are only passed to versions that have them.</summary>
        public int FfmpegMajor { get; set; }
    }

    /// <summary>Major version from "ffmpeg version 9.0.2-essentials…" or "ffmpeg version n7.1…" (0 if unknown).</summary>
    public static int MajorVersion(string versionLine)
    {
        var m = Regex.Match(versionLine ?? "", @"version\s+n?(\d+)\.");
        return m.Success ? int.Parse(m.Groups[1].Value) : 0;
    }

    /// <summary>Stream details from FFmpeg's input report (codec, profile, pixel format/color, resolution, fps).</summary>
    public sealed class StreamInfo
    {
        public string VideoCodec { get; set; }
        public string VideoProfile { get; set; }
        public string PixFmt { get; set; }
        public string ColorRange { get; set; }
        public string ColorSpace { get; set; }
        public string ColorPrimaries { get; set; }
        public string ColorTransfer { get; set; }
        public string Resolution { get; set; }
        public double? Fps { get; set; }
        public bool? Interlaced { get; set; }
        public string AudioCodec { get; set; }
        public string AudioLayout { get; set; }
        public int? AudioRate { get; set; }
        public string Container { get; set; }
        public string Hdr { get; set; }
    }
    public StreamInfo Info { get; } = new();

    /// <summary>Analyzer and clip buffer on the TS this engine sees (input TS when fed via stdin, else FFmpeg's output).</summary>
    public TsAnalyzer Analyzer { get; } = new();
    public TsRing Ring { get; private set; } = new(30);
    /// <summary>CEA-608 captions from FFmpeg's output (the timeline the page's player uses).</summary>
    public CcExtractor Captions { get; } = new();
    /// <summary>SCTE-35 / ID3 from the original stream (fed with SRT input, or by the HLS relay).</summary>
    public MetadataParser Metadata { get; } = new();
    /// <summary>While set, FFmpeg's output is also written to this recording.</summary>
    public volatile TsRecorder Recorder;
    /// <summary>Encoder QP / PSNR estimate on the original video: fed with the input TS (stdin), by the HLS relay
    /// (<see cref="QpExternal"/>), or else from FFmpeg's output when the video is copied, not re-encoded.</summary>
    public QpProbe Qp { get; } = new();
    /// <summary>Set before <see cref="Start"/> when the host feeds <see cref="Qp"/> itself (HLS relay segments).</summary>
    public bool QpExternal { get; set; }
    private bool _qpFromOutput;
    public bool AnalyzesInput => _stdinInput;
    private bool _stdinInput;
    private readonly System.Collections.Concurrent.BlockingCollection<byte[]> _inputQueue = new(4096);

    public event Action<string, string> Log;                    // message, kind ("", "warn", "err")
    public event Action<int> Exited;                             // exit code
    public int Port { get; private set; }
    public int ProcessId { get { try { return _proc?.Id ?? 0; } catch { return 0; } } }
    public string StreamUrl => $"http://127.0.0.1:{Port}/live.ts";
    public string Version { get; private set; } = "";

    // counters (cumulative) read by the host once a second
    public long BytesOut => Interlocked.Read(ref _bytesOut);
    public int ContinityErrors => _cc;
    public int CorruptPackets => _corrupt;
    public int TimestampWarnings => _dts;
    public int OtherWarnings => _other;
    public IReadOnlyDictionary<string, string> LastProgress => _progress;
    public bool HasClient => _clients.Count > 0;

    private Process _proc;
    private bool _light;
    private readonly System.Diagnostics.Stopwatch _startClock = System.Diagnostics.Stopwatch.StartNew();
    private TcpListener _listener;
    private readonly List<Client> _clients = new();
    private readonly CancellationTokenSource _cts = new();
    private long _bytesOut, _totalBytes;
    private int _cc, _corrupt, _dts, _other;
    private volatile Dictionary<string, string> _progress = new();
    private readonly Dictionary<string, string> _pending = new();
    private readonly Dictionary<string, int> _repeat = new();
    private readonly Queue<string> _tail = new();

    private static readonly HashSet<string> ProgressKeys = new()
    {
        "frame", "fps", "bitrate", "total_size", "out_time_us", "out_time_ms", "out_time", "dup_frames", "drop_frames", "speed", "progress"
    };

    /// <summary>Adds StreamScope's SRT settings to an srt:// URL (FFmpeg takes latency in microseconds).</summary>
    public static string BuildInputUrl(string url, Options o)
    {
        if (!url.StartsWith("srt://", StringComparison.OrdinalIgnoreCase)) return url;
        var parts = new List<string>();
        string query = url.Contains('?') ? url[(url.IndexOf('?') + 1)..] : "";
        bool Has(string k) => Regex.IsMatch(query, $@"(^|&){k}=", RegexOptions.IgnoreCase);
        if (!Has("mode")) parts.Add("mode=caller");
        if (!Has("transtype")) parts.Add("transtype=live");
        if (!Has("latency") && o.SrtLatencyMs > 0) parts.Add($"latency={o.SrtLatencyMs.Value * 1000}");
        if (!Has("passphrase") && !string.IsNullOrEmpty(o.SrtPassphrase)) parts.Add("passphrase=" + Uri.EscapeDataString(o.SrtPassphrase));
        if (!Has("pbkeylen") && o.SrtKeyLength is 16 or 24 or 32) parts.Add($"pbkeylen={o.SrtKeyLength}");
        if (!Has("streamid") && !string.IsNullOrEmpty(o.SrtStreamId)) parts.Add("streamid=" + Uri.EscapeDataString(o.SrtStreamId));
        if (!Has("connect_timeout")) parts.Add("connect_timeout=8000");          // ms
        if (!Has("timeout")) parts.Add("timeout=6000000");                       // µs: end (and reconnect) if data stops
        if (parts.Count == 0) return url;
        return url + (url.Contains('?') ? "&" : "?") + string.Join("&", parts);
    }

    /// <summary>Inputs fetched over HTTP(S) (HLS, DASH, files) or local files: not paced by a live sender.</summary>
    public static bool IsPullInput(string input)
    {
        if (string.IsNullOrEmpty(input)) return false;
        if (input.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || input.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) return true;
        return !input.Contains("://") && File.Exists(input);
    }

    public static List<string> BuildArgs(string input, Options o)
    {
        var a = new List<string>
        {
            "-hide_banner", "-loglevel", "repeat+level+info", "-nostats", "-stats_period", "1", "-progress", "pipe:2",
            "-fflags", "+genpts+discardcorrupt", "-probesize", "5000000", "-analyzeduration", "3000000",
        };
        if (o.InputFromStdin) a.AddRange(new[] { "-f", "mpegts" });
        else a.Add("-nostdin");
        // HLS / HTTP files are downloaded much faster than real time, a whole segment at once. Unpaced, the player
        // races to the live edge and then starves until the next segment (stall + silence, worst with long segments).
        // Read them at real-time speed after a short initial cushion instead. (SRT/UDP/RTMP/RTSP are paced by the sender.)
        if (!o.InputFromStdin && IsPullInput(input))
        {
            a.AddRange(new[] { "-readrate", "1", "-readrate_initial_burst", "6" });
            // after a slow segment download FFmpeg catches up at only 1.05× by default ("Resumed reading … with rate
            // 1.050"), so on live HLS with a short playlist it falls behind until segments expire and playback stalls.
            // Catch up at 2× instead (FFmpeg 8 and newer).
            if (o.FfmpegMajor >= 8) a.AddRange(new[] { "-readrate_catchup", "2" });
        }
        // Converting the video: decode on the GPU where there is one (D3D11/DXVA2 on Windows, VideoToolbox on a Mac).
        // FFmpeg falls back to the CPU by itself when the GPU can't decode the stream.
        if (o.TranscodeVideo) a.AddRange(new[] { "-hwaccel", "auto" });
        a.AddRange(new[] { "-i", o.InputFromStdin ? "pipe:0" : input,
            "-map", "0:v:0?", "-map", "0:a:0?" });
        if (o.TranscodeVideo)
            a.AddRange(new[] { "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-g", "60", "-pix_fmt", "yuv420p" });
        else
            a.AddRange(new[] { "-c:v", "copy" });
        // Audio: AAC 48 kHz with async resampling, which stretches/fills timestamp gaps and jumps
        // instead of letting the player skip, the main cause of stuttering live audio.
        a.AddRange(new[] { "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-af", "aresample=async=1000:first_pts=0" });
        a.AddRange(new[] { "-max_muxing_queue_size", "2048", "-muxdelay", "0", "-muxpreload", "0", "-flush_packets", "1",
                           "-f", "mpegts", "-mpegts_flags", "+resend_headers", "pipe:1" });
        return a;
    }

    public void Start(string ffmpegPath, string url, Options o)
    {
        _listener = new TcpListener(IPAddress.Loopback, 0);
        _listener.Start();
        Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
        _ = Task.Run(AcceptLoop);

        var psi = new ProcessStartInfo(ffmpegPath)
        {
            UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true,
            CreateNoWindow = true, StandardErrorEncoding = Encoding.UTF8
        };
        _stdinInput = o.InputFromStdin;
        _qpFromOutput = !_stdinInput && !QpExternal && !o.TranscodeVideo;
        if (!_stdinInput && !QpExternal && o.TranscodeVideo) Qp.Unavailable = "converted";   // our own H.264, not the source's
        _light = o.Light;
        if (o.Light) Ring = new TsRing(0);
        string input = o.InputFromStdin ? url : BuildInputUrl(url, o);
        foreach (var arg in BuildArgs(input, o)) psi.ArgumentList.Add(arg);
        _proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
        _proc.Exited += (_, _) =>
        {
            int code = -1; try { code = _proc.ExitCode; } catch { }
            lock (_tail) foreach (var l in _tail) Log?.Invoke("ffmpeg: " + l, "err");
            Exited?.Invoke(code);
        };
        _proc.Start();
        ChildJob.Track(_proc);   // ends with StreamScope, even after a crash
        if (_stdinInput) { var t = new Thread(PumpStdin) { IsBackground = true, Name = "ffmpeg stdin" }; t.Start(); }
        Log?.Invoke($"FFmpeg receiving {Redact(input)}", "");
        _ = Task.Run(PumpStdout);
        _ = Task.Run(PumpStderr);
    }

    /// <summary>Queues TS bytes for FFmpeg's stdin (input mode). Non-blocking; drops if FFmpeg falls far behind.</summary>
    public void WriteInput(byte[] buf, int len)
    {
        if (!_stdinInput) return;
        var copy = new byte[len];
        Buffer.BlockCopy(buf, 0, copy, 0, len);
        Analyzer.Feed(copy, len);
        Qp.FeedTs(copy, len);
        Ring.AddOwned(copy);   // the copy is ours: no second copy for the clip buffer
        if (!_light) Metadata.Feed(copy, len);
        if (!_inputQueue.TryAdd(copy)) Interlocked.Increment(ref _inputDrops);
    }
    private long _inputDrops;
    public long InputDrops => Interlocked.Read(ref _inputDrops);

    private void PumpStdin()
    {
        try
        {
            var st = _proc.StandardInput.BaseStream;
            foreach (var chunk in _inputQueue.GetConsumingEnumerable(_cts.Token))
            {
                st.Write(chunk, 0, chunk.Length);
                if (_inputQueue.Count == 0) st.Flush();
            }
        }
        catch { }
    }

    private static string Redact(string s) => Regex.Replace(s, @"(passphrase=)[^&]*", "$1***");

    // ---------------- stdout -> HTTP clients ----------------
    private async Task PumpStdout()
    {
        var buf = new byte[64 * 1024];
        var stream = _proc.StandardOutput.BaseStream;
        try
        {
            while (!_cts.IsCancellationRequested)
            {
                int n = await stream.ReadAsync(buf, 0, buf.Length, _cts.Token);
                if (n <= 0) break;
                Interlocked.Add(ref _bytesOut, n);
                if (!_stdinInput) { Analyzer.Feed(buf, n); Ring.Add(buf, n); }
                if (_qpFromOutput) Qp.FeedTs(buf, n);
                if (!_light) Captions.Feed(buf, n);
                Recorder?.Feed(buf, n);
                Client[] clients;
                lock (_clients) clients = _clients.ToArray();
                foreach (var c in clients)
                {
                    int offset = 0;
                    if (!c.Aligned)
                    {
                        // start new clients on a 188-byte TS packet boundary
                        offset = (int)((188 - _totalBytes % 188) % 188);
                        if (offset >= n) continue;
                        c.Aligned = true;
                    }
                    if (!c.TrySend(buf, offset, n - offset)) Drop(c);
                }
                _totalBytes += n;
            }
        }
        catch { }
    }

    private async Task AcceptLoop()
    {
        while (!_cts.IsCancellationRequested)
        {
            TcpClient tcp;
            try { tcp = await _listener.AcceptTcpClientAsync(_cts.Token); } catch { return; }
            _ = Task.Run(() => Serve(tcp));
        }
    }

    private void Serve(TcpClient tcp)
    {
        try
        {
            tcp.NoDelay = true;
            var ns = tcp.GetStream();
            ns.ReadTimeout = 3000;
            // read request headers (we serve the same stream for any path)
            var req = new StringBuilder();
            var one = new byte[1];
            while (req.Length < 8192 && ns.Read(one, 0, 1) == 1)
            {
                req.Append((char)one[0]);
                if (req.Length >= 4 && req.ToString(req.Length - 4, 4) == "\r\n\r\n") break;
            }
            bool head = req.ToString().StartsWith("OPTIONS", StringComparison.Ordinal);
            string hdr = head
                ? "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: *\r\nConnection: close\r\n\r\n"
                : "HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-cache, no-store\r\nConnection: close\r\n\r\n";
            var h = Encoding.ASCII.GetBytes(hdr);
            ns.Write(h, 0, h.Length);
            if (head) { tcp.Close(); return; }
            var c = new Client(tcp, ns);
            lock (_clients) _clients.Add(c);
        }
        catch { try { tcp.Close(); } catch { } }
    }

    private void Drop(Client c)
    {
        lock (_clients) _clients.Remove(c);
        c.Close();
    }

    /// <summary>
    /// One connection to the page. Data is queued and written by the connection's own thread, so a slow or stalled
    /// reader can never hold up FFmpeg's output (which would back up into FFmpeg and stall or drop the stream for
    /// everyone). A reader that falls ~16 MB behind is dropped; the page reconnects.
    /// </summary>
    private sealed class Client
    {
        private readonly TcpClient _tcp;
        private readonly NetworkStream _ns;
        private readonly System.Collections.Concurrent.BlockingCollection<byte[]> _q = new(256);
        private volatile bool _dead;
        public bool Aligned;
        public Client(TcpClient tcp, NetworkStream ns)
        {
            _tcp = tcp; _ns = ns; _ns.WriteTimeout = 10000;
            new Thread(WriteLoop) { IsBackground = true, Name = "relay client" }.Start();
        }
        public bool TrySend(byte[] b, int o, int n)
        {
            if (_dead) return false;
            var copy = new byte[n]; Buffer.BlockCopy(b, o, copy, 0, n);
            return _q.TryAdd(copy);
        }
        private void WriteLoop()
        {
            try { foreach (var chunk in _q.GetConsumingEnumerable()) _ns.Write(chunk, 0, chunk.Length); }
            catch { }
            _dead = true;
        }
        public void Close() { _dead = true; try { _q.CompleteAdding(); } catch { } try { _tcp.Close(); } catch { } }
    }

    // ---------------- stderr: progress + warnings ----------------
    private async Task PumpStderr()
    {
        var r = _proc.StandardError;
        try
        {
            string line;
            while ((line = await r.ReadLineAsync()) != null)
            {
                int eq = line.IndexOf('=');
                if (eq > 0 && (ProgressKeys.Contains(line[..eq].Trim()) || line.StartsWith("stream_", StringComparison.Ordinal)))
                {
                    _pending[line[..eq].Trim()] = line[(eq + 1)..].Trim();
                    if (line.StartsWith("progress=", StringComparison.Ordinal))
                    {
                        _progress = new Dictionary<string, string>(_pending);
                        _pending.Clear();
                    }
                    continue;
                }
                Classify(line);
            }
        }
        catch { }
    }

    private bool _inInputSection;

    private void Classify(string line)
    {
        if (string.IsNullOrWhiteSpace(line)) return;
        // "-loglevel level" prefixes lines with [info] / [warning] / [error]
        bool isInfo = line.Contains("[info]");
        if (isInfo || line.Contains("[verbose]") || line.Contains("[debug]"))
        {
            if (isInfo) ParseInfo(line);
            return;
        }
        lock (_tail) { _tail.Enqueue(line); while (_tail.Count > 6) _tail.Dequeue(); }
        string low = line.ToLowerInvariant();
        if (low.Contains("continuity check failed")) Interlocked.Increment(ref _cc);
        else if (low.Contains("corrupt") || low.Contains("invalid nal") || low.Contains("error while decoding")) Interlocked.Increment(ref _corrupt);
        else if (low.Contains("dts") || low.Contains("pts") || low.Contains("timestamp")) Interlocked.Increment(ref _dts);
        else Interlocked.Increment(ref _other);

        // Joining a live stream mid-GOP, FFmpeg's probe complains until the first SPS/PPS/keyframe arrive. Harmless: count it, don't log it.
        if (_startClock.Elapsed.TotalSeconds < 15 && (low.Contains("non-existing pps") || low.Contains("non-existing sps") || low.Contains("no frame!") ||
            low.Contains("decode_slice_header error") || low.Contains("missing picture in access unit"))) return;
        // FFmpeg repeats some warnings constantly: log the first and then every 100th.
        // the key ignores numbers, addresses, URLs and quoted text, so "the same warning" collapses into one entry
        string key = Regex.Replace(line, @"'[^']*'|""[^""]*""|\S+://\S+|/h/\S+|@ (0x)?[0-9a-fA-F]+|0x[0-9a-f]+|[-\d.]+", "#");
        int n;
        lock (_repeat) { if (_repeat.Count > 500) _repeat.Clear(); _repeat.TryGetValue(key, out n); _repeat[key] = ++n; }
        if (n == 1 || n % 100 == 0) Log?.Invoke($"ffmpeg: {line}{(n > 1 ? $" (×{n})" : "")}", low.Contains("error") ? "err" : "warn");
    }

    /// <summary>Parses "Input #0 ..." / "Stream #0:0: Video: h264 (High), yuv420p(tv, bt709, progressive), 1920x1080 ..., 29.97 fps".</summary>
    private void ParseInfo(string line)
    {
        string l = Regex.Replace(line, @"^(\[[^\]]+\]\s*)+", "").Trim();
        if (l.StartsWith("Input #0", StringComparison.Ordinal)) { _inInputSection = true; var m0 = Regex.Match(l, @"Input #0, ([^,]+),"); if (m0.Success) Info.Container = m0.Groups[1].Value; return; }
        if (l.StartsWith("Output #", StringComparison.Ordinal) || l.StartsWith("Stream mapping", StringComparison.Ordinal)) { _inInputSection = false; return; }
        if (!_inInputSection || !l.StartsWith("Stream #0:", StringComparison.Ordinal)) return;
        var mv = Regex.Match(l, @"Video: (\w+)(?: \(([^)]+)\))?[^,]*,\s*(\w+)(?:\(([^)]*)\))?");
        if (mv.Success)
        {
            Info.VideoCodec = mv.Groups[1].Value;
            Info.VideoProfile = mv.Groups[2].Success ? mv.Groups[2].Value : null;
            Info.PixFmt = mv.Groups[3].Value;
            if (mv.Groups[4].Success)
            {
                var parts = mv.Groups[4].Value.Split(',').Select(x => x.Trim()).ToArray();
                foreach (var part in parts)
                {
                    if (part is "tv" or "pc") Info.ColorRange = part == "tv" ? "limited" : "full";
                    else if (part is "progressive") Info.Interlaced = false;
                    else if (part.Contains("top first") || part.Contains("bottom first") || part is "tt" or "bb" or "tb" or "bt") Info.Interlaced = true;
                    else if (part.Contains('/'))
                    {
                        var cs = part.Split('/');   // colorspace/primaries/transfer
                        Info.ColorSpace = cs.ElementAtOrDefault(0); Info.ColorPrimaries = cs.ElementAtOrDefault(1); Info.ColorTransfer = cs.ElementAtOrDefault(2);
                    }
                    else if (part.StartsWith("bt") || part.StartsWith("smpte") || part.StartsWith("arib")) { Info.ColorSpace ??= part; Info.ColorPrimaries ??= part; Info.ColorTransfer ??= part; }
                }
            }
            var mr = Regex.Match(l, @"(\d{2,5})x(\d{2,5})"); if (mr.Success) Info.Resolution = mr.Value;
            var mf = Regex.Match(l, @"([\d.]+) fps"); if (mf.Success && double.TryParse(mf.Groups[1].Value, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var fps)) Info.Fps = fps;
            string tr = Info.ColorTransfer ?? "";
            Info.Hdr = tr.Contains("smpte2084") ? "HDR10 (PQ)" : tr.Contains("arib-std-b67") ? "HLG" : "SDR";
            return;
        }
        var ma = Regex.Match(l, @"Audio: (\w+)[^,]*,\s*(\d+) Hz,\s*([^,]+)");
        if (ma.Success)
        {
            Info.AudioCodec = ma.Groups[1].Value;
            Info.AudioRate = int.Parse(ma.Groups[2].Value);
            Info.AudioLayout = ma.Groups[3].Value.Trim();
        }
    }

    private int _disposed;
    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 1) return;
        _cts.Cancel();
        try { _inputQueue.CompleteAdding(); } catch { }
        Ring.Close();
        try { _listener?.Stop(); } catch { }
        lock (_clients) { foreach (var c in _clients) c.Close(); _clients.Clear(); }
        try
        {
            // output only goes to the page, so nothing needs finalising: end it at once (writing 'q' was ignored under
            // -nostdin and became garbage input in stdin mode, costing a 1.5 s wait on every stop)
            if (_proc != null && !_proc.HasExited) { _proc.Kill(entireProcessTree: true); _proc.WaitForExit(2000); }
        }
        catch { }
        try { _proc?.Dispose(); } catch { }
        try { _cts.Dispose(); } catch { }
    }
}
