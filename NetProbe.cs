using System.Net.NetworkInformation;
using System.Net.Sockets;

namespace StreamScope;

/// <summary>
/// Background latency probe against the stream's server: ICMP ping, falling back to
/// TCP connect time when ICMP is blocked. Tracks RTT, jitter and loss.
/// </summary>
public sealed class NetProbe : IDisposable
{
    private readonly string _host;
    private readonly int _port;
    private readonly CancellationTokenSource _cts = new();
    private readonly object _lock = new();
    private readonly Queue<double> _window = new(); // RTT ms, or -1 for loss
    private bool _icmpWorks = true;
    private int _icmpFailStreak;

    public string Method { get; private set; } = "ICMP";
    public string Host => _host;

    public NetProbe(string host, int port)
    {
        _host = host;
        _port = port;
        _ = Task.Run(LoopAsync);
    }

    public static NetProbe TryCreate(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) return null;
        if (uri.IsFile || string.IsNullOrEmpty(uri.Host)) return null;
        string host = uri.Host.Trim('[', ']');
        if (host == "@" || host.Length == 0) return null;
        // SRT / UDP / RTP run over UDP: a TCP connect to that port always fails and would read as 100 % loss,
        // so those are probed with ping only
        string scheme = uri.Scheme.ToLowerInvariant();
        if (scheme is "srt" or "udp" or "rtp") return new NetProbe(host, 0);
        int port = uri.Port > 0 ? uri.Port : uri.Scheme.ToLowerInvariant() switch
        {
            "rtsp" => 554,
            "rtmp" or "rtmps" => 1935,
            "https" => 443,
            "http" => 80,
            "srt" => 9000,
            _ => 0
        };
        return new NetProbe(host, port);
    }

    private async Task LoopAsync()
    {
        using var ping = new Ping();
        while (!_cts.IsCancellationRequested)
        {
            double rtt = -1;
            try
            {
                if (_icmpWorks)
                {
                    var reply = await ping.SendPingAsync(_host, 1000);
                    if (reply.Status == IPStatus.Success)
                    {
                        rtt = reply.RoundtripTime;
                        _icmpFailStreak = 0;
                    }
                    else if (++_icmpFailStreak >= 5 && !HasAnySuccess() && _port > 0)
                    {
                        // ICMP likely filtered: switch to TCP connect timing
                        _icmpWorks = false;
                        Method = "TCP";
                        lock (_lock) _window.Clear();
                    }
                }
                else
                {
                    rtt = await TcpConnectRtt();
                }
            }
            catch
            {
                if (_icmpWorks && ++_icmpFailStreak >= 5 && _port > 0 && !HasAnySuccess())
                {
                    _icmpWorks = false;
                    Method = "TCP";
                }
            }

            lock (_lock)
            {
                _window.Enqueue(rtt);
                while (_window.Count > 60) _window.Dequeue();
            }
            try { await Task.Delay(1000, _cts.Token); } catch { }
        }
    }

    private bool HasAnySuccess()
    {
        lock (_lock) return _window.Any(v => v >= 0);
    }

    private async Task<double> TcpConnectRtt()
    {
        using var client = new TcpClient();
        var sw = System.Diagnostics.Stopwatch.StartNew();
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(_cts.Token);
        cts.CancelAfter(1500);
        try
        {
            await client.ConnectAsync(_host, _port, cts.Token);
            return sw.Elapsed.TotalMilliseconds;
        }
        catch { return -1; }
    }

    /// <summary>Last RTT (ms, -1 if lost), average RTT, jitter (mean abs diff), loss %, samples.</summary>
    public (double last, double avg, double jitter, double lossPct, int samples) Snapshot()
    {
        lock (_lock)
        {
            if (_window.Count == 0) return (-1, -1, -1, 0, 0);
            var arr = _window.ToArray();
            var ok = arr.Where(v => v >= 0).ToArray();
            double loss = 100.0 * (arr.Length - ok.Length) / arr.Length;
            double avg = ok.Length > 0 ? ok.Average() : -1;
            double jitter = -1;
            if (ok.Length > 1)
            {
                double sum = 0;
                for (int i = 1; i < ok.Length; i++) sum += Math.Abs(ok[i] - ok[i - 1]);
                jitter = sum / (ok.Length - 1);
            }
            return (arr[^1], avg, jitter, loss, arr.Length);
        }
    }

    public void Dispose() => _cts.Cancel();
}
