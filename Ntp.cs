using System.Diagnostics;
using System.Net;
using System.Net.Sockets;

namespace StreamScope;

/// <summary>
/// Atomic-clock time for the on-screen clock: asks internet time servers (SNTP, UDP port 123), NIST's first, and
/// works out how far this computer's clock is from them. The clock in the page shows local time plus that offset.
/// </summary>
internal static class Ntp
{
    public sealed record Result(bool Ok, double OffsetMs, double DelayMs, string Server, string Error);

    private static readonly string[] Servers = { "time.nist.gov", "time.google.com", "time.cloudflare.com", "pool.ntp.org" };
    private static readonly DateTime Epoch = new(1900, 1, 1, 0, 0, 0, DateTimeKind.Utc);

    /// <summary>Tries each server in turn; from the first that answers, takes the sample with the shortest round trip.</summary>
    public static async Task<Result> QueryAsync(CancellationToken outer = default)
    {
        using var all = CancellationTokenSource.CreateLinkedTokenSource(outer);
        all.CancelAfter(TimeSpan.FromSeconds(20));   // never leave the clock waiting
        var ct = all.Token;
        string lastError = "no time server answered";
        foreach (var host in Servers)
        {
            (double off, double delay)? best = null;
            for (int i = 0; i < 4 && !ct.IsCancellationRequested; i++)
            {
                try
                {
                    var s = await SampleAsync(host, ct);
                    if (best == null || s.delay < best.Value.delay) best = s;
                }
                catch (Exception ex) when (!outer.IsCancellationRequested)
                {
                    lastError = host + ": " + (ex is OperationCanceledException ? "no answer" : ex.Message);
                    if (best == null && i >= 1) break;
                }
                if (ct.IsCancellationRequested) break;
                if (i < 3) { try { await Task.Delay(150, ct).ConfigureAwait(false); } catch (OperationCanceledException) { break; } }
            }
            if (best != null) return new Result(true, best.Value.off, best.Value.delay, host, null);
            if (ct.IsCancellationRequested) break;
        }
        return new Result(false, 0, 0, null, lastError);
    }

    private static async Task<(double off, double delay)> SampleAsync(string host, CancellationToken ct)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(3000);   // name lookup + request + reply
        var lookup = Dns.GetHostAddressesAsync(host, timeout.Token);
        var addrs = await lookup.WaitAsync(timeout.Token).ConfigureAwait(false);   // WaitAsync: a stuck lookup can't hold us
        var ip = addrs.FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork) ?? addrs.First();
        using var udp = new UdpClient(ip.AddressFamily);
        udp.Connect(ip, 123);
        var req = new byte[48];
        req[0] = 0x23;   // LI 0, version 4, mode 3 (client)
        // T1: our send time, written into the transmit field (the server echoes it back as "originate")
        DateTime t1 = DateTime.UtcNow;
        long t1Ticks = Stopwatch.GetTimestamp();
        WriteTimestamp(req, 40, t1);
        await udp.SendAsync(req, ct).ConfigureAwait(false);
        UdpReceiveResult res;
        try { res = await udp.ReceiveAsync(timeout.Token).ConfigureAwait(false); }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw new TimeoutException("no answer (UDP port 123 blocked?)"); }
        // T4 from a monotonic clock, so a clock change during the request can't skew the result
        DateTime t4 = t1 + Stopwatch.GetElapsedTime(t1Ticks);
        var b = res.Buffer;
        if (b.Length < 48) throw new InvalidDataException("short reply");
        int mode = b[0] & 7, stratum = b[1];
        if (mode != 4 || stratum == 0 || stratum > 15) throw new InvalidDataException("server not synchronised");
        DateTime t2 = ReadTimestamp(b, 32), t3 = ReadTimestamp(b, 40);
        double offset = ((t2 - t1).TotalMilliseconds + (t3 - t4).TotalMilliseconds) / 2;
        double delay = (t4 - t1).TotalMilliseconds - (t3 - t2).TotalMilliseconds;
        return (offset, Math.Max(0, delay));
    }

    private static DateTime ReadTimestamp(byte[] b, int i)
    {
        ulong sec = (ulong)b[i] << 24 | (ulong)b[i + 1] << 16 | (ulong)b[i + 2] << 8 | b[i + 3];
        ulong frac = (ulong)b[i + 4] << 24 | (ulong)b[i + 5] << 16 | (ulong)b[i + 6] << 8 | b[i + 7];
        return Epoch.AddTicks((long)(sec * TimeSpan.TicksPerSecond + (frac * TimeSpan.TicksPerSecond >> 32)));
    }

    private static void WriteTimestamp(byte[] b, int i, DateTime t)
    {
        long ticks = (t - Epoch).Ticks;
        ulong sec = (ulong)(ticks / TimeSpan.TicksPerSecond), frac = (ulong)((ticks % TimeSpan.TicksPerSecond) << 32) / TimeSpan.TicksPerSecond;
        b[i] = (byte)(sec >> 24); b[i + 1] = (byte)(sec >> 16); b[i + 2] = (byte)(sec >> 8); b[i + 3] = (byte)sec;
        b[i + 4] = (byte)(frac >> 24); b[i + 5] = (byte)(frac >> 16); b[i + 6] = (byte)(frac >> 8); b[i + 7] = (byte)frac;
    }
}
