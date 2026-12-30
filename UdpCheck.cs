using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Runtime.InteropServices;

namespace StreamScope;

/// <summary>
/// Finds out why a udp:// or rtp:// multicast stream isn't arriving. A PC with several network connections (Ethernet,
/// Wi-Fi, VPN, virtual switches) joins a multicast group on only one of them, chosen by Windows, and the players then
/// wait silently if the stream is on another. This joins the group on every connection and counts what arrives where.
/// </summary>
public static class UdpCheck
{
    /// <summary>A network connection: <see cref="VlcName"/> is what VLC's miface option takes, <see cref="Address"/> what FFmpeg's localaddr takes.</summary>
    public sealed record Nic(int Index, string Name, string VlcName, IPAddress Address);
    /// <summary><see cref="Best"/> is null when nothing arrived anywhere; <see cref="OnDefault"/> = it arrived on the connection the players use by themselves.</summary>
    public sealed record Result(Nic Best, int Packets, bool OnDefault, IReadOnlyList<string> Tried, string Error);

    public static bool IsUdp(string url) => url != null &&
        (url.StartsWith("udp://", StringComparison.OrdinalIgnoreCase) || url.StartsWith("rtp://", StringComparison.OrdinalIgnoreCase));

    /// <summary>Group and port of udp://@group:port. False for unicast, host names, IPv6 and source-specific (udp://source@group) addresses.</summary>
    public static bool TryParseMulticast(string url, out IPAddress group, out int port)
    {
        group = null; port = 0;
        if (!IsUdp(url)) return false;
        string s = url[6..].Split('/', '?')[0];
        int at = s.IndexOf('@');
        if (at > 0) return false;
        if (at == 0) s = s[1..];
        var parts = s.Split(':');
        if (parts.Length > 2 || !IPAddress.TryParse(parts[0], out group) || group.AddressFamily != AddressFamily.InterNetwork) return false;
        port = 1234;   // VLC's default
        if (parts.Length == 2 && (!int.TryParse(parts[1], out port) || port is < 1 or > 65535)) return false;
        return group.GetAddressBytes()[0] is >= 224 and <= 239;
    }

    /// <summary>Joins the group on every connection for <paramref name="listenMs"/> and reports the one the stream arrives on.</summary>
    public static Result Run(IPAddress group, int port, int listenMs = 3000)
    {
        var tried = new List<string>();
        try
        {
            var nics = Nics();
            using var s = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
            s.SetSocketOption(SocketOptionLevel.Socket, SocketOptionName.ReuseAddress, true);   // the player has the port open too
            s.Bind(new IPEndPoint(IPAddress.Any, port));
            s.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.PacketInformation, true);
            foreach (var n in nics)
                try { s.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.AddMembership, new MulticastOption(group, n.Address)); tried.Add(n.Name); }
                catch (SocketException) { }   // a connection that can't do multicast
            var count = new Dictionary<int, int>();
            var buf = new byte[65536];
            var end = Environment.TickCount64 + listenMs;
            while (Environment.TickCount64 < end)
            {
                if (!s.Poll(100_000, SelectMode.SelectRead)) continue;
                var flags = SocketFlags.None; EndPoint from = new IPEndPoint(IPAddress.Any, 0);
                try { s.ReceiveMessageFrom(buf, 0, buf.Length, ref flags, ref from, out var info);
                      if (group.Equals(info.Address)) count[info.Interface] = count.GetValueOrDefault(info.Interface) + 1; }
                catch (SocketException) { }
            }
            var best = nics.Where(n => count.ContainsKey(n.Index)).OrderByDescending(n => count[n.Index]).FirstOrDefault();
            if (best == null) return new Result(null, 0, false, tried, null);
            var def = DefaultAddress(group, port);
            bool onDefault = nics.Any(n => n.Address.Equals(def) && count.ContainsKey(n.Index));
            return new Result(best, count[best.Index], onDefault, tried, null);
        }
        catch (Exception ex) { return new Result(null, 0, false, tried, ex.Message); }
    }

    /// <summary>The address of the connection the system picks for this group by itself.</summary>
    internal static IPAddress DefaultAddress(IPAddress group, int port)
    {
        try
        {
            using var s = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
            s.Connect(group, port);   // sends nothing: only looks up the route
            return ((IPEndPoint)s.LocalEndPoint).Address;
        }
        catch { return null; }
    }

    internal static List<Nic> Nics()
    {
        var list = new List<Nic>();
        foreach (var n in NetworkInterface.GetAllNetworkInterfaces())
            try
            {
                if (n.OperationalStatus is not (OperationalStatus.Up or OperationalStatus.Unknown)) continue;
                var p = n.GetIPProperties();
                var ip = p.UnicastAddresses.FirstOrDefault(a => a.Address.AddressFamily == AddressFamily.InterNetwork)?.Address;
                if (ip == null) continue;
                int index = n.NetworkInterfaceType == NetworkInterfaceType.Loopback ? NetworkInterface.LoopbackInterfaceIndex : p.GetIPv4Properties().Index;
                list.Add(new Nic(index, n.Name, VlcNameOf(index) ?? n.Name, ip));
            }
            catch { }
        return list;
    }

    // Windows' own short name ("ethernet_32769"), which is what VLC looks interfaces up by, not the name shown in Settings
    private static string VlcNameOf(int index)
    {
        if (!OperatingSystem.IsWindows()) return null;
        var b = new byte[257];
        return if_indextoname((uint)index, b) == IntPtr.Zero ? null : System.Text.Encoding.ASCII.GetString(b).TrimEnd('\0').Split('\0')[0];
    }
    [DllImport("iphlpapi.dll")] private static extern IntPtr if_indextoname(uint index, byte[] name);
}
