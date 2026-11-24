using System.Diagnostics;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography.X509Certificates;

namespace StreamScope;

/// <summary>
/// How long it takes to reach the stream's server, step by step: looking up its address (DNS), opening a connection
/// (TCP) and setting up encryption (TLS), plus how many days its HTTPS certificate is still valid. The page asks for it
/// every few minutes for HTTP(S) streams; one check is a handful of small packets.
/// </summary>
public static class NetCheck
{
    public static async Task<object> RunAsync(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u) || (u.Scheme != "http" && u.Scheme != "https"))
            return new { type = "netCheck", error = "not an HTTP(S) stream" };
        string host = u.Host.Trim('[', ']');
        int port = u.Port > 0 ? u.Port : u.Scheme == "https" ? 443 : 80;
        double? dnsMs = null, tcpMs = null, tlsMs = null, certDays = null;
        string subject = null, issuer = null, error = null, certError = null, ip = null;
        var sw = Stopwatch.StartNew();
        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            IPAddress[] addrs = IPAddress.TryParse(host, out var lit) ? new[] { lit } : await Dns.GetHostAddressesAsync(host, cts.Token);
            dnsMs = sw.Elapsed.TotalMilliseconds;
            if (addrs.Length == 0) throw new Exception("the name has no address");
            var addr = addrs.FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork) ?? addrs[0];
            ip = addr.ToString();
            using var tcp = new TcpClient(addr.AddressFamily);
            sw.Restart();
            await tcp.ConnectAsync(addr, port, cts.Token);
            tcpMs = sw.Elapsed.TotalMilliseconds;
            if (u.Scheme == "https")
            {
                using var ssl = new SslStream(tcp.GetStream(), false, (_, cert, _, errs) =>
                {
                    if (cert != null)
                    {
                        var c2 = cert as X509Certificate2 ?? new X509Certificate2(cert);
                        certDays = Math.Floor((c2.NotAfter.ToUniversalTime() - DateTime.UtcNow).TotalDays * 10) / 10;
                        subject = c2.GetNameInfo(X509NameType.SimpleName, false);
                        issuer = c2.GetNameInfo(X509NameType.SimpleName, true);
                    }
                    if (errs != SslPolicyErrors.None) certError = errs.ToString();
                    return true;   // only looking: report problems instead of failing the check
                });
                sw.Restart();
                await ssl.AuthenticateAsClientAsync(new SslClientAuthenticationOptions { TargetHost = host }, cts.Token);
                tlsMs = sw.Elapsed.TotalMilliseconds;
            }
        }
        catch (OperationCanceledException) { error = "timed out after 10 s"; }
        catch (Exception ex) { error = ex.Message; }
        static double? R(double? v) => v.HasValue ? Math.Round(v.Value) : null;
        return new { type = "netCheck", host, ip, dnsMs = R(dnsMs), tcpMs = R(tcpMs), tlsMs = R(tlsMs), certDays, subject, issuer, certError, error };
    }
}
