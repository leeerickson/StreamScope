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
    }

    public event Action<string, string> Log;                    // message, kind ("", "warn", "err")
    public event Action<int> Exited;                             // exit code
    public int Port { get; private set; }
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

    public static List<string> BuildArgs(string input, Options o)
    {
        var a = new List<string>
        {
            "-hide_banner", "-nostdin", "-loglevel", "warning", "-stats_period", "1", "-progress", "pipe:2",
            "-fflags", "+genpts+discardcorrupt", "-probesize", "5000000", "-analyzeduration", "3000000",
            "-i", input,
            "-map", "0:v:0?", "-map", "0:a:0?",
        };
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
        string input = BuildInputUrl(url, o);
        foreach (var arg in BuildArgs(input, o)) psi.ArgumentList.Add(arg);
        _proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
        _proc.Exited += (_, _) =>
        {
            int code = -1; try { code = _proc.ExitCode; } catch { }
            lock (_tail) foreach (var l in _tail) Log?.Invoke("ffmpeg: " + l, "err");
            Exited?.Invoke(code);
        };
        _proc.Start();
        Log?.Invoke($"FFmpeg receiving {Redact(input)}", "");
        _ = Task.Run(PumpStdout);
        _ = Task.Run(PumpStderr);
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

    private sealed class Client
    {
        private readonly TcpClient _tcp;
        private readonly NetworkStream _ns;
        public bool Aligned;
        public Client(TcpClient tcp, NetworkStream ns) { _tcp = tcp; _ns = ns; _ns.WriteTimeout = 5000; }
        public bool TrySend(byte[] b, int o, int n) { try { _ns.Write(b, o, n); return true; } catch { return false; } }
        public void Close() { try { _tcp.Close(); } catch { } }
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

    private void Classify(string line)
    {
        if (string.IsNullOrWhiteSpace(line)) return;
        lock (_tail) { _tail.Enqueue(line); while (_tail.Count > 6) _tail.Dequeue(); }
        string low = line.ToLowerInvariant();
        if (low.Contains("continuity check failed")) Interlocked.Increment(ref _cc);
        else if (low.Contains("corrupt") || low.Contains("invalid nal") || low.Contains("error while decoding")) Interlocked.Increment(ref _corrupt);
        else if (low.Contains("dts") || low.Contains("pts") || low.Contains("timestamp")) Interlocked.Increment(ref _dts);
        else Interlocked.Increment(ref _other);
        if (Version == "" && line.StartsWith("ffmpeg version", StringComparison.Ordinal)) Version = line;
        // FFmpeg repeats some warnings constantly: log the first and then every 100th.
        string key = Regex.Replace(line, @"0x[0-9a-f]+|[-\d.]+", "#");
        int n;
        lock (_repeat) { _repeat.TryGetValue(key, out n); _repeat[key] = ++n; }
        if (n == 1 || n % 100 == 0) Log?.Invoke($"ffmpeg: {line}{(n > 1 ? $" (×{n})" : "")}", low.Contains("error") ? "err" : "warn");
    }

    public void Dispose()
    {
        _cts.Cancel();
        try { _listener?.Stop(); } catch { }
        lock (_clients) { foreach (var c in _clients) c.Close(); _clients.Clear(); }
        try
        {
            if (_proc != null && !_proc.HasExited)
            {
                try { _proc.StandardInput.Write('q'); } catch { }
                if (!_proc.WaitForExit(1500)) _proc.Kill(entireProcessTree: true);
            }
        }
        catch { }
    }
}
