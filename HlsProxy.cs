using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;

namespace StreamScope;

/// <summary>
/// Local HTTP relay for HLS played through FFmpeg (127.0.0.1 only).
///  • Tokenised links: the master playlist's query (e.g. ?token=…) is added to every request for the same host
///    that lacks it, which FFmpeg won't do by itself (Teradek and other cloud services need it).
///  • Ad markers: playlist cue tags (EXT-X-CUE-OUT/IN, EXT-X-DATERANGE SCTE35, EXT-OATCLS) are reported, and every
///    media segment passes through <see cref="SegmentData"/> so SCTE-35 / ID3 can be read from the original stream.
/// Playlists are rewritten so all their URIs point back here; segment names are kept at the end of the URL so FFmpeg's
/// extension checks still pass.
/// </summary>
public sealed class HlsProxy : IDisposable
{
    private static readonly HttpClient Http = new(new SocketsHttpHandler { AllowAutoRedirect = true, AutomaticDecompression = DecompressionMethods.All, PooledConnectionLifetime = TimeSpan.FromMinutes(5) })
    { Timeout = TimeSpan.FromSeconds(20) };

    public sealed class Session
    {
        public string Id { get; init; }
        public Uri Master { get; init; }
        public string Query { get; init; } = "";     // e.g. "token=abc"
        public Action<string, string> CueTag;        // (tag line, playlist url)
        public Action<byte[], int> SegmentData;      // raw media segment bytes, in order
        public long Bytes;
        public int Requests, Errors;
        public string Variant;                         // quality picked from the master playlist, if it had several
        public bool AllVariants;                       // keep every quality (hls.js in the phone app picks its own)
        internal readonly HashSet<string> SeenTags = new();
    }

    private readonly TcpListener _listener;
    private readonly Dictionary<string, Session> _sessions = new();
    private readonly CancellationTokenSource _cts = new();
    public int Port { get; }

    public HlsProxy()
    {
        _listener = new TcpListener(IPAddress.Loopback, 0);
        _listener.Start();
        Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
        _ = Task.Run(AcceptLoop);
    }

    /// <summary>Registers a stream and returns the local URL FFmpeg should open instead of <paramref name="url"/>.</summary>
    public (Session session, string localUrl) Open(string url)
    {
        var u = new Uri(url);
        var s = new Session { Id = Guid.NewGuid().ToString("N")[..10], Master = u, Query = u.Query.TrimStart('?') };
        lock (_sessions) _sessions[s.Id] = s;
        return (s, LocalUrl(s, u));
    }
    public void Close(Session s) { if (s != null) lock (_sessions) _sessions.Remove(s.Id); }

    private string LocalUrl(Session s, Uri target)
    {
        string b64 = Convert.ToBase64String(Encoding.UTF8.GetBytes(target.AbsoluteUri)).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        string name = Path.GetFileName(target.AbsolutePath);
        if (string.IsNullOrEmpty(name)) name = "index";
        return $"http://127.0.0.1:{Port}/h/{s.Id}/{b64}/{Uri.EscapeDataString(name)}";
    }
    private static Uri Decode(string b64)
    {
        b64 = b64.Replace('-', '+').Replace('_', '/');
        b64 = b64.PadRight(b64.Length + (4 - b64.Length % 4) % 4, '=');
        return new Uri(Encoding.UTF8.GetString(Convert.FromBase64String(b64)));
    }

    /// <summary>Adds the master's query parameters to same-host URLs that don't already carry them.</summary>
    private static Uri WithToken(Session s, Uri target)
    {
        if (string.IsNullOrEmpty(s.Query) || !string.Equals(target.Host, s.Master.Host, StringComparison.OrdinalIgnoreCase)) return target;
        var have = System.Web.HttpUtility.ParseQueryString(target.Query);
        var add = System.Web.HttpUtility.ParseQueryString(s.Query);
        var parts = new List<string>();
        foreach (string k in add) if (k != null && have[k] == null) parts.Add(Uri.EscapeDataString(k) + "=" + Uri.EscapeDataString(add[k]));
        if (parts.Count == 0) return target;
        var b = new UriBuilder(target);
        string q = target.Query.TrimStart('?');
        b.Query = (q.Length > 0 ? q + "&" : "") + string.Join("&", parts);
        return b.Uri;
    }

    private async Task AcceptLoop()
    {
        while (!_cts.IsCancellationRequested)
        {
            TcpClient c;
            try { c = await _listener.AcceptTcpClientAsync(_cts.Token); } catch { break; }
            _ = Task.Run(() => Handle(c));
        }
    }

    private async Task Handle(TcpClient client)
    {
        using var _ = client;
        client.NoDelay = true;
        var ns = client.GetStream();
        try
        {
            while (true)   // keep-alive: FFmpeg reuses the connection for segments
            {
                string reqLine = await ReadLine(ns);
                if (string.IsNullOrEmpty(reqLine)) return;
                bool keepAlive = true;
                string line;
                while (!string.IsNullOrEmpty(line = await ReadLine(ns)))
                    if (line.StartsWith("Connection:", StringComparison.OrdinalIgnoreCase) && line.Contains("close", StringComparison.OrdinalIgnoreCase)) keepAlive = false;
                var parts = reqLine.Split(' ');
                if (parts.Length >= 2 && parts[0] == "OPTIONS")   // CORS preflight
                {
                    await ns.WriteAsync(Encoding.ASCII.GetBytes("HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET\r\n" +
                        "Access-Control-Allow-Private-Network: true\r\n" +   // Chromium's private network access check (page → 127.0.0.1)
                        $"Access-Control-Allow-Headers: *\r\nContent-Length: 0\r\nConnection: {(keepAlive ? "keep-alive" : "close")}\r\n\r\n"));
                    if (!keepAlive) return;
                    continue;
                }
                if (parts.Length < 2 || parts[0] != "GET") { await Respond(ns, 405, "text/plain", Encoding.ASCII.GetBytes("GET only"), false); return; }
                var m = Regex.Match(parts[1], @"^/h/([0-9a-f]+)/([A-Za-z0-9_\-]+)/");
                Session s = null;
                if (m.Success) lock (_sessions) _sessions.TryGetValue(m.Groups[1].Value, out s);
                if (s == null) { await Respond(ns, 404, "text/plain", Encoding.ASCII.GetBytes("unknown stream"), keepAlive); if (!keepAlive) return; continue; }
                if (!await Forward(ns, s, Decode(m.Groups[2].Value), keepAlive) || !keepAlive) return;
            }
        }
        catch { }
    }

    private async Task<bool> Forward(NetworkStream ns, Session s, Uri target, bool keepAlive)
    {
        Interlocked.Increment(ref s.Requests);
        HttpResponseMessage resp;
        try
        {
            var req = new HttpRequestMessage(HttpMethod.Get, WithToken(s, target));
            req.Headers.UserAgent.ParseAdd("Mozilla/5.0 (Windows NT 10.0; Win64; x64) StreamScope");
            resp = await Http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, _cts.Token);
        }
        catch (Exception ex)
        {
            Interlocked.Increment(ref s.Errors);
            await Respond(ns, 502, "text/plain", Encoding.UTF8.GetBytes(ex.Message), keepAlive);
            return true;
        }
        using (resp)
        {
            string ct = resp.Content.Headers.ContentType?.MediaType ?? "application/octet-stream";
            bool playlist = ct.Contains("mpegurl", StringComparison.OrdinalIgnoreCase) || target.AbsolutePath.EndsWith(".m3u8", StringComparison.OrdinalIgnoreCase);
            if (!resp.IsSuccessStatusCode) { Interlocked.Increment(ref s.Errors); await Respond(ns, (int)resp.StatusCode, "text/plain", Array.Empty<byte>(), keepAlive); return true; }
            if (playlist)
            {
                string text = await resp.Content.ReadAsStringAsync();
                byte[] body = Encoding.UTF8.GetBytes(Rewrite(s, resp.RequestMessage?.RequestUri ?? target, text));
                Interlocked.Add(ref s.Bytes, body.Length);
                await Respond(ns, 200, "application/vnd.apple.mpegurl", body, keepAlive);
                return true;
            }
            // media: stream through in 64 KB pieces from a pooled buffer, feeding the segment analyser as it goes.
            // (Reading whole segments into new multi-MB arrays forced a full garbage collection every few seconds
            // and held back the start of each segment until it had fully downloaded.)
            long? size = resp.Content.Headers.ContentLength;
            if (size == null)
            {
                byte[] data = await resp.Content.ReadAsByteArrayAsync();   // no length given: buffer (rare)
                Interlocked.Add(ref s.Bytes, data.Length);
                try { s.SegmentData?.Invoke(data, data.Length); } catch { }
                await Respond(ns, 200, ct, data, keepAlive);
                return true;
            }
            string head = $"HTTP/1.1 200 OK\r\nContent-Type: {ct}\r\nContent-Length: {size}\r\nConnection: {(keepAlive ? "keep-alive" : "close")}\r\nCache-Control: no-cache\r\n{Cors}\r\n";
            await ns.WriteAsync(Encoding.ASCII.GetBytes(head));
            byte[] buf = System.Buffers.ArrayPool<byte>.Shared.Rent(64 * 1024);
            try
            {
                using var src = await resp.Content.ReadAsStreamAsync(_cts.Token);
                long sent = 0;
                int n;
                while ((n = await src.ReadAsync(buf.AsMemory(0, 64 * 1024), _cts.Token)) > 0)
                {
                    await ns.WriteAsync(buf.AsMemory(0, n), _cts.Token);
                    sent += n;
                    try { s.SegmentData?.Invoke(buf, n); } catch { }
                }
                Interlocked.Add(ref s.Bytes, sent);
                if (sent != size) return false;   // short read: the length promised is wrong now, close the connection
            }
            finally { System.Buffers.ArrayPool<byte>.Shared.Return(buf); }
            await ns.FlushAsync();
            return true;
        }
    }

    private static readonly Regex UriAttr = new(@"URI=""([^""]+)""", RegexOptions.Compiled);

    private static readonly Regex BandwidthAttr = new(@"[:,]BANDWIDTH=(\d+)", RegexOptions.Compiled);

    /// <summary>
    /// A master playlist lists the same programme at several qualities. FFmpeg's HLS reader opens every variant while
    /// probing and then plays the first one listed, which is usually the lowest (360p). Keep only the best variant
    /// (highest BANDWIDTH) so FFmpeg plays full quality and starts faster. Audio/subtitle renditions are kept.
    /// </summary>
    private static string BestVariantOnly(string text, out string chosen)
    {
        chosen = null;
        var lines = text.Replace("\r", "").Split('\n');
        // each #EXT-X-STREAM-INF is followed (after any comment lines) by its URI line
        var variants = new List<(int inf, int uri, long bw)>();
        for (int i = 0; i < lines.Length; i++)
        {
            if (!lines[i].StartsWith("#EXT-X-STREAM-INF", StringComparison.Ordinal)) continue;
            int j = i + 1;
            while (j < lines.Length && (lines[j].Length == 0 || lines[j][0] == '#')) j++;
            if (j >= lines.Length) break;
            var m = BandwidthAttr.Match(lines[i]);
            variants.Add((i, j, m.Success ? long.Parse(m.Groups[1].Value) : 0));
            i = j;
        }
        if (variants.Count < 2) return text;
        var best = variants.OrderByDescending(v => v.bw).First();
        var drop = new HashSet<int>();
        foreach (var v in variants) if (v.inf != best.inf) { drop.Add(v.inf); drop.Add(v.uri); }
        var sb = new StringBuilder(text.Length);
        for (int i = 0; i < lines.Length; i++)
        {
            if (drop.Contains(i) || lines[i].StartsWith("#EXT-X-I-FRAME-STREAM-INF", StringComparison.Ordinal)) continue;
            sb.Append(lines[i]).Append('\n');
        }
        var res = Regex.Match(lines[best.inf], @"RESOLUTION=(\d+x\d+)");
        chosen = (res.Success ? res.Groups[1].Value + " · " : "") + (best.bw / 1e6).ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + " Mbps" +
                 $" (best of {variants.Count})";
        return sb.ToString();
    }

    private string Rewrite(Session s, Uri playlistUri, string text)
    {
        if (!s.AllVariants && text.Contains("#EXT-X-STREAM-INF", StringComparison.Ordinal))
        {
            text = BestVariantOnly(text, out var chosen);
            if (chosen != null) s.Variant = chosen;
        }
        var sb = new StringBuilder(text.Length + 512);
        foreach (var raw in text.Split('\n'))
        {
            string line = raw.TrimEnd('\r');
            if (line.Length == 0) { sb.Append('\n'); continue; }
            if (line[0] == '#')
            {
                if (IsCueTag(line))
                {
                    bool fresh; lock (s.SeenTags) { fresh = s.SeenTags.Add(line); if (s.SeenTags.Count > 2000) s.SeenTags.Clear(); }   // playlists can be fetched in parallel
                    if (fresh) { try { s.CueTag?.Invoke(line, playlistUri.AbsoluteUri); } catch { } }
                }
                line = UriAttr.Replace(line, mm => $"URI=\"{LocalUrl(s, new Uri(playlistUri, mm.Groups[1].Value))}\"");
                sb.Append(line).Append('\n');
                continue;
            }
            sb.Append(LocalUrl(s, new Uri(playlistUri, line.Trim()))).Append('\n');
        }
        return sb.ToString();
    }

    private static bool IsCueTag(string l) =>
        l.StartsWith("#EXT-X-CUE-OUT", StringComparison.Ordinal) || l.StartsWith("#EXT-X-CUE-IN", StringComparison.Ordinal) ||
        l.StartsWith("#EXT-OATCLS-SCTE35", StringComparison.Ordinal) || l.StartsWith("#EXT-X-SCTE35", StringComparison.Ordinal) ||
        l.StartsWith("#EXT-X-SPLICEPOINT", StringComparison.Ordinal) ||
        (l.StartsWith("#EXT-X-DATERANGE", StringComparison.Ordinal) && l.Contains("SCTE35", StringComparison.Ordinal));

    private static async Task<string> ReadLine(NetworkStream ns)
    {
        var sb = new StringBuilder();
        var b = new byte[1];
        while (true)
        {
            int n = await ns.ReadAsync(b);
            if (n == 0) return sb.Length > 0 ? sb.ToString() : null;
            if (b[0] == '\n') return sb.ToString().TrimEnd('\r');
            sb.Append((char)b[0]);
            if (sb.Length > 16384) return null;
        }
    }

    // The phone app's page (another origin) plays HLS through this relay with hls.js, which needs CORS headers.
    // The relay only listens on 127.0.0.1, so allowing any origin exposes nothing new.
    private const string Cors = "Access-Control-Allow-Origin: *\r\n";

    private static async Task Respond(NetworkStream ns, int code, string type, byte[] body, bool keepAlive)
    {
        string head = $"HTTP/1.1 {code} {(code == 200 ? "OK" : "Error")}\r\nContent-Type: {type}\r\nContent-Length: {body.Length}\r\n" +
                      $"Connection: {(keepAlive ? "keep-alive" : "close")}\r\nCache-Control: no-cache\r\n{Cors}\r\n";
        await ns.WriteAsync(Encoding.ASCII.GetBytes(head));
        if (body.Length > 0) await ns.WriteAsync(body);
        await ns.FlushAsync();
    }

    public void Dispose() { _cts.Cancel(); try { _listener.Stop(); } catch { } }
}
