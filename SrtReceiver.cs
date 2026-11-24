using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;

namespace StreamScope;

/// <summary>
/// Receives an SRT stream with libsrt directly (caller mode), so StreamScope can read SRT's own link
/// statistics (RTT, loss, retransmissions, unrecoverable drops, bandwidth, receive buffer). The MPEG-TS
/// payload is handed on via <see cref="Data"/> (to the TS analyzer, the clip buffer and FFmpeg's stdin).
/// The library is loaded at run time: srt_swig_csharp.dll (SrtSharp, statically linked libsrt) on Windows,
/// libsrt.so.1.5 elsewhere. If it can't be loaded, callers fall back to FFmpeg's built-in SRT.
/// </summary>
public sealed class SrtReceiver : IDisposable
{
    public sealed class Options
    {
        public int LatencyMs { get; set; } = 1000;
        public string Passphrase { get; set; }
        public int KeyLength { get; set; }
        public string StreamId { get; set; }
    }

    /// <summary>Per-second link statistics (interval values unless "Total").</summary>
    public sealed class Stats
    {
        public double RttMs { get; set; }
        public double BandwidthMbps { get; set; }      // SRT's link capacity estimate
        public double RecvRateMbps { get; set; }
        public long PktRecv { get; set; }
        public int PktLoss { get; set; }               // detected missing (before retransmission)
        public int PktRetrans { get; set; }            // retransmitted packets received (recovered)
        public int PktDrop { get; set; }               // too late to play: unrecoverable
        public long PktBelated { get; set; }           // arrived too late and ignored
        public int PktUndecrypt { get; set; }
        public long PktRecvTotal { get; set; }
        public int PktLossTotal { get; set; }
        public int PktDropTotal { get; set; }
        public int MsRcvBuf { get; set; }              // buffered timespan
        public int MsLatency { get; set; }             // negotiated TSBPD latency
        public int ByteAvailRcvBuf { get; set; }
        public string State { get; set; }
    }

    public event Action<byte[], int> Data;
    public event Action<string> Disconnected;
    public bool Connected { get; private set; }
    public static string LoadError { get; private set; }

    // ---------------- native binding ----------------
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] private delegate int FnVoid();
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] private delegate int FnSock();
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] private delegate int FnConnect(int s, byte[] addr, int len);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] private delegate int FnClose(int s);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] private delegate int FnSetFlag(int s, int opt, byte[] val, int len);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] private delegate int FnRecv(int s, byte[] buf, int len);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] private delegate IntPtr FnErrStr();
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] private delegate int FnBstats(int s, IntPtr perf, int clear);
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)] private delegate int FnState(int s);

    private static IntPtr _lib;
    private static FnVoid _startup;
    private static FnSock _create;
    private static FnConnect _connect;
    private static FnClose _close;
    private static FnSetFlag _setflag;
    private static FnRecv _recv;
    private static FnErrStr _err;
    private static FnBstats _bstats;
    private static FnState _state;
    private static readonly object InitLock = new();

    // SRT_SOCKOPT values (srt.h, libsrt 1.5)
    private const int SRTO_RCVSYN = 2, SRTO_RCVTIMEO = 14, SRTO_LATENCY = 23, SRTO_PASSPHRASE = 26, SRTO_PBKEYLEN = 27,
                      SRTO_CONNTIMEO = 36, SRTO_STREAMID = 46, SRTO_TRANSTYPE = 50;
    private const int SRTT_LIVE = 0;

    /// <summary>Loads libsrt. Returns false (with <see cref="LoadError"/>) if it isn't available.</summary>
    public static bool TryLoad(string directory = null)
    {
        lock (InitLock)
        {
            if (_lib != IntPtr.Zero) return true;
            var candidates = new List<string>();
            if (OperatingSystem.IsWindows())
            {
                if (directory != null) candidates.Add(Path.Combine(directory, "srt_swig_csharp.dll"));
                candidates.Add(Path.Combine(AppContext.BaseDirectory, "srt_swig_csharp.dll"));
                candidates.Add("srt_swig_csharp.dll");
                candidates.Add("srt.dll");
            }
            else { candidates.Add("libsrt.so.1.5"); candidates.Add("libsrt.so"); }
            foreach (var c in candidates)
            {
                if (NativeLibrary.TryLoad(c, out _lib)) break;
            }
            if (_lib == IntPtr.Zero) { LoadError = "SRT library not found"; return false; }
            try
            {
                T F<T>(string n) where T : Delegate => Marshal.GetDelegateForFunctionPointer<T>(NativeLibrary.GetExport(_lib, n));
                _startup = F<FnVoid>("srt_startup");
                _create = F<FnSock>("srt_create_socket");
                _connect = F<FnConnect>("srt_connect");
                _close = F<FnClose>("srt_close");
                _setflag = F<FnSetFlag>("srt_setsockflag");
                _recv = F<FnRecv>("srt_recvmsg");
                _err = F<FnErrStr>("srt_getlasterror_str");
                _bstats = F<FnBstats>("srt_bstats");
                _state = F<FnState>("srt_getsockstate");
                _startup();
                return true;
            }
            catch (Exception ex) { LoadError = ex.Message; _lib = IntPtr.Zero; return false; }
        }
    }

    private static string LastError() { try { return Marshal.PtrToStringAnsi(_err()) ?? "unknown"; } catch { return "unknown"; } }

    // ---------------- session ----------------
    private int _sock = -1;
    private readonly CancellationTokenSource _cts = new();
    private IntPtr _perf = Marshal.AllocHGlobal(2048);   // larger than CBytePerfMon in any 1.5.x build
    private Stats _last = new();
    private long _recvTotal; private int _lossTotal, _dropTotal;

    public Stats Last => _last;

    /// <summary>Connects (blocking up to the connect timeout) and starts the receive thread. Throws on failure.</summary>
    public void Connect(string srtUrl, Options o)
    {
        if (!TryLoad()) throw new InvalidOperationException(LoadError);
        var uri = new Uri(srtUrl);
        // URL query options override the StreamScope fields (same names as FFmpeg/VLC use)
        var q = System.Web.HttpUtility.ParseQueryString(uri.Query);
        if (int.TryParse(q["latency"], out int lat)) o.LatencyMs = lat > 100000 ? lat / 1000 : lat;   // FFmpeg style is µs
        if (!string.IsNullOrEmpty(q["passphrase"])) o.Passphrase = q["passphrase"];
        if (int.TryParse(q["pbkeylen"], out int kl)) o.KeyLength = kl;
        if (!string.IsNullOrEmpty(q["streamid"])) o.StreamId = q["streamid"];
        string mode = q["mode"];
        if (!string.IsNullOrEmpty(mode) && !mode.Equals("caller", StringComparison.OrdinalIgnoreCase))
            throw new NotSupportedException($"SRT mode '{mode}' isn't supported by the stats receiver (caller only)");

        var ip = Dns.GetHostAddresses(uri.Host).OrderBy(a => a.AddressFamily == AddressFamily.InterNetwork ? 0 : 1).First();
        _sock = _create();
        if (_sock < 0) throw new IOException("srt_create_socket: " + LastError());
        SetInt(SRTO_TRANSTYPE, SRTT_LIVE);
        SetInt(SRTO_LATENCY, Math.Clamp(o.LatencyMs, 20, 60000));
        SetInt(SRTO_CONNTIMEO, 8000);
        SetInt(SRTO_RCVTIMEO, 1000);          // recv returns every second so we can stop cleanly
        if (!string.IsNullOrEmpty(o.Passphrase))
        {
            SetStr(SRTO_PASSPHRASE, o.Passphrase);
            if (o.KeyLength is 16 or 24 or 32) SetInt(SRTO_PBKEYLEN, o.KeyLength);
        }
        if (!string.IsNullOrEmpty(o.StreamId)) SetStr(SRTO_STREAMID, o.StreamId);

        byte[] sa = SockAddr(ip, uri.Port > 0 ? uri.Port : 9000);
        if (_connect(_sock, sa, sa.Length) < 0)
        {
            string e = LastError();
            _close(_sock); _sock = -1;
            throw new IOException("SRT connect failed: " + e);
        }
        Connected = true;
        var t = new Thread(ReceiveLoop) { IsBackground = true, Name = "SRT receive", Priority = ThreadPriority.AboveNormal };
        t.Start();
    }

    private void SetInt(int opt, int v)
    {
        if (_setflag(_sock, opt, BitConverter.GetBytes(v), 4) < 0) throw new IOException($"srt_setsockflag({opt}): {LastError()}");
    }

    private void SetStr(int opt, string v)
    {
        var b = Encoding.UTF8.GetBytes(v);
        if (_setflag(_sock, opt, b, b.Length) < 0) throw new IOException($"srt_setsockflag({opt}): {LastError()}");
    }

    /// <summary>Builds a native sockaddr_in / sockaddr_in6 (same layout on Windows and Linux).</summary>
    private static byte[] SockAddr(IPAddress ip, int port)
    {
        bool v6 = ip.AddressFamily == AddressFamily.InterNetworkV6;
        var b = new byte[v6 ? 28 : 16];
        ushort family = (ushort)(v6 ? (OperatingSystem.IsWindows() ? 23 : 10) : 2);
        BitConverter.GetBytes(family).CopyTo(b, 0);
        b[2] = (byte)(port >> 8); b[3] = (byte)port;
        if (v6) { ip.GetAddressBytes().CopyTo(b, 8); BitConverter.GetBytes((uint)ip.ScopeId).CopyTo(b, 24); }
        else ip.GetAddressBytes().CopyTo(b, 4);
        return b;
    }

    private void ReceiveLoop()
    {
        var buf = new byte[1500];
        string reason = "stopped";
        while (!_cts.IsCancellationRequested)
        {
            int n = _recv(_sock, buf, buf.Length);
            if (n > 0)
            {
                try { Data?.Invoke(buf, n); } catch { }
                continue;
            }
            int st = _state(_sock);
            if (st >= 6) { reason = "connection lost (" + LastError() + ")"; break; }   // SRTS_BROKEN / CLOSING / CLOSED / NONEXIST
            // otherwise: receive timeout (no data for 1 s) - keep waiting
        }
        Connected = false;
        if (!_cts.IsCancellationRequested) Disconnected?.Invoke(reason);
    }

    /// <summary>Reads (and clears) SRT's interval statistics. Call about once a second.</summary>
    public Stats Poll()
    {
        if (_sock < 0) return _last;
        if (_bstats(_sock, _perf, 1) < 0)
        {
            // no new statistics: report nothing new this second (returning the previous interval again would repeat
            // its losses/drops every second and keep the panel red forever)
            if (_last == null) return null;
            return new Stats
            {
                PktRecvTotal = _recvTotal, PktLossTotal = _lossTotal, PktDropTotal = _dropTotal, RttMs = _last.RttMs, BandwidthMbps = _last.BandwidthMbps,
                MsRcvBuf = _last.MsRcvBuf, ByteAvailRcvBuf = _last.ByteAvailRcvBuf, MsLatency = _last.MsLatency, State = Connected ? "Connected" : "Disconnected"
            };
        }
        // CBytePerfMon field offsets (libsrt 1.5, x64, natural alignment)
        double D(int off) => BitConverter.Int64BitsToDouble(Marshal.ReadInt64(_perf, off));
        long L(int off) => Marshal.ReadInt64(_perf, off);
        int I(int off) => Marshal.ReadInt32(_perf, off);
        var s = new Stats
        {
            PktRecvTotal = L(O.pktRecvTotal),
            PktRecv = L(O.pktRecv),
            PktLoss = I(O.pktRcvLoss),
            PktRetrans = I(O.pktRcvRetrans),
            RecvRateMbps = D(O.mbpsRecvRate),
            PktBelated = L(O.pktRcvBelated),
            PktDrop = I(O.pktRcvDrop),
            PktUndecrypt = I(O.pktRcvUndecrypt),
            RttMs = D(O.msRTT),
            BandwidthMbps = D(O.mbpsBandwidth),
            ByteAvailRcvBuf = I(O.byteAvailRcvBuf),
            MsRcvBuf = I(O.msRcvBuf),
            MsLatency = I(O.msRcvTsbPdDelay),
        };
        _recvTotal += s.PktRecv; _lossTotal += s.PktLoss; _dropTotal += s.PktDrop;
        s.PktRecvTotal = _recvTotal; s.PktLossTotal = _lossTotal; s.PktDropTotal = _dropTotal;
        s.State = Connected ? "Connected" : "Disconnected";
        _last = s;
        return s;
    }

    /// <summary>Byte offsets of the fields used, computed from the 1.5.1 struct definition.</summary>
    internal static class O
    {
        public static readonly int pktRecvTotal, pktRecv, pktRcvLoss, pktRcvRetrans, mbpsRecvRate, pktRcvBelated, pktRcvDrop,
            pktRcvUndecrypt, msRTT, mbpsBandwidth, byteAvailRcvBuf, msRcvBuf, msRcvTsbPdDelay;
        static O()
        {
            // (name, size) in declaration order; offsets follow C natural alignment
            var fields = new (string n, int sz)[]
            {
                ("msTimeStamp",8),("pktSentTotal",8),("pktRecvTotal",8),("pktSndLossTotal",4),("pktRcvLossTotal",4),("pktRetransTotal",4),
                ("pktSentACKTotal",4),("pktRecvACKTotal",4),("pktSentNAKTotal",4),("pktRecvNAKTotal",4),("usSndDurationTotal",8),
                ("pktSndDropTotal",4),("pktRcvDropTotal",4),("pktRcvUndecryptTotal",4),("byteSentTotal",8),("byteRecvTotal",8),
                ("byteRcvLossTotal",8),("byteRetransTotal",8),("byteSndDropTotal",8),("byteRcvDropTotal",8),("byteRcvUndecryptTotal",8),
                ("pktSent",8),("pktRecv",8),("pktSndLoss",4),("pktRcvLoss",4),("pktRetrans",4),("pktRcvRetrans",4),("pktSentACK",4),
                ("pktRecvACK",4),("pktSentNAK",4),("pktRecvNAK",4),("mbpsSendRate",8),("mbpsRecvRate",8),("usSndDuration",8),
                ("pktReorderDistance",4),("pktRcvAvgBelatedTime",8),("pktRcvBelated",8),("pktSndDrop",4),("pktRcvDrop",4),
                ("pktRcvUndecrypt",4),("byteSent",8),("byteRecv",8),("byteRcvLoss",8),("byteRetrans",8),("byteSndDrop",8),
                ("byteRcvDrop",8),("byteRcvUndecrypt",8),("usPktSndPeriod",8),("pktFlowWindow",4),("pktCongestionWindow",4),
                ("pktFlightSize",4),("msRTT",8),("mbpsBandwidth",8),("byteAvailSndBuf",4),("byteAvailRcvBuf",4),("mbpsMaxBW",8),
                ("byteMSS",4),("pktSndBuf",4),("byteSndBuf",4),("msSndBuf",4),("msSndTsbPdDelay",4),("pktRcvBuf",4),("byteRcvBuf",4),
                ("msRcvBuf",4),("msRcvTsbPdDelay",4)
            };
            var map = new Dictionary<string, int>();
            int off = 0;
            foreach (var (n, sz) in fields) { off = (off + sz - 1) / sz * sz; map[n] = off; off += sz; }
            pktRecvTotal = map["pktRecvTotal"]; pktRecv = map["pktRecv"]; pktRcvLoss = map["pktRcvLoss"]; pktRcvRetrans = map["pktRcvRetrans"];
            mbpsRecvRate = map["mbpsRecvRate"]; pktRcvBelated = map["pktRcvBelated"]; pktRcvDrop = map["pktRcvDrop"];
            pktRcvUndecrypt = map["pktRcvUndecrypt"]; msRTT = map["msRTT"]; mbpsBandwidth = map["mbpsBandwidth"];
            byteAvailRcvBuf = map["byteAvailRcvBuf"]; msRcvBuf = map["msRcvBuf"]; msRcvTsbPdDelay = map["msRcvTsbPdDelay"];
        }
    }

    private int _disposed;
    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 1) return;   // safe to call twice (no double free)
        _cts.Cancel();
        try { if (_sock >= 0) _close(_sock); } catch { }
        _sock = -1;
        Thread.Sleep(50);
        if (_perf != IntPtr.Zero) { Marshal.FreeHGlobal(_perf); _perf = IntPtr.Zero; }
    }
}
