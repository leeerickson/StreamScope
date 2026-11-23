using System.Net.NetworkInformation;
using System.Runtime.InteropServices;

namespace StreamScope;

/// <summary>
/// "This PC" figures on macOS: CPU from the kernel's tick counters, memory from the VM statistics, the busiest
/// network adapter from .NET. GPU load isn't available to apps on macOS without special privileges, so it's left out.
/// Same JSON shape as the Windows SystemMonitor, so the page needs no changes.
/// </summary>
public sealed class MacSystemMonitor : IDisposable
{
    public sealed class Snapshot
    {
        public double CpuSystem { get; set; }
        public double CpuApp { get; set; }
        public double MemAppMb { get; set; }
        public double MemLoad { get; set; }
        public double MemTotalGb { get; set; }
        public double? Gpu3d { get; set; }
        public double? GpuDecode { get; set; }
        public double? GpuApp { get; set; }
        public string NicName { get; set; }
        public string NicType { get; set; }
        public double? NicSpeedMbps { get; set; }
        public double? NicRxMbps { get; set; }
        public int Cores { get; set; }
    }

    private readonly Func<IEnumerable<int>> _extraPids;
    private readonly Timer _timer;
    private volatile Snapshot _last = new() { Cores = Environment.ProcessorCount };
    public Snapshot Last => _last;

    private uint[] _pTicks;
    private DateTime _pT = DateTime.UtcNow;
    private readonly Dictionary<int, TimeSpan> _pCpu = new();
    private long _pRx; private string _pNic;
    private bool _errLogged;

    public MacSystemMonitor(Func<IEnumerable<int>> extraPids)
    {
        _extraPids = extraPids;
        _timer = new Timer(_ => { try { Sample(); } catch (Exception ex) { if (!_errLogged) { _errLogged = true; Diagnostics.Write("system monitor: " + ex.Message); } } }, null, 0, 2000);
    }

    private void Sample()
    {
        var s = new Snapshot { Cores = Environment.ProcessorCount };
        var now = DateTime.UtcNow; double elapsed = Math.Max(0.2, (now - _pT).TotalSeconds); _pT = now;

        // system CPU: user, system, idle, nice ticks since boot; the share of non-idle ticks between two samples
        try {
        var ticks = new uint[4]; int count = 4;
        if (host_statistics(mach_host_self(), 3 /* HOST_CPU_LOAD_INFO */, ticks, ref count) == 0)
        {
            if (_pTicks != null)
            {
                double busy = 0, all = 0;
                for (int i = 0; i < 4; i++) { double d = unchecked(ticks[i] - _pTicks[i]); all += d; if (i != 2) busy += d; }
                if (all > 0) s.CpuSystem = Math.Round(100 * busy / all, 1);
            }
            _pTicks = ticks;
        }
        } catch (Exception ex) when (ex is DllNotFoundException or EntryPointNotFoundException) { }

        // StreamScope + FFmpeg helpers
        var pids = new List<int> { Environment.ProcessId };
        try { pids.AddRange(_extraPids()); } catch { }
        double cpu = 0, mem = 0;
        var seen = new HashSet<int>();
        foreach (int pid in pids.Distinct())
        {
            try
            {
                using var p = System.Diagnostics.Process.GetProcessById(pid);
                var t = p.TotalProcessorTime; seen.Add(pid);
                if (_pCpu.TryGetValue(pid, out var prev) && t >= prev) cpu += (t - prev).TotalSeconds;
                _pCpu[pid] = t;
                mem += p.WorkingSet64 / 1048576.0;
            }
            catch { }
        }
        foreach (var k in _pCpu.Keys.Where(k => !seen.Contains(k)).ToList()) _pCpu.Remove(k);
        s.CpuApp = Math.Clamp(100.0 * cpu / (elapsed * s.Cores), 0, 100);
        s.MemAppMb = Math.Round(mem);

        // memory: total from hw.memsize; "in use" = total minus free, inactive and speculative pages
        try {
        long total = SysctlLong("hw.memsize"), page = SysctlLong("hw.pagesize");
        if (total > 0)
        {
            s.MemTotalGb = total / 1073741824.0;
            var vm = new uint[64]; int vc = 38; // HOST_VM_INFO64_COUNT
            if (page > 0 && host_statistics64(mach_host_self(), 4 /* HOST_VM_INFO64 */, vm, ref vc) == 0)
            {
                // vm_statistics64: free, active, inactive, wire (uint32), then 9 uint64 counters, then purgeable, speculative
                double avail = ((double)vm[0] + vm[2] + vm[23]) * page;   // vm[23] = speculative_count (byte offset 92)
                s.MemLoad = Math.Clamp(Math.Round(100 * (1 - avail / total)), 0, 100);
            }
        }
        } catch (Exception ex) when (ex is DllNotFoundException or EntryPointNotFoundException) { }

        // network: the up, non-loopback adapter that received the most
        try
        {
            NetworkInterface best = null; long bestRx = -1;
            foreach (var n in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (n.OperationalStatus != OperationalStatus.Up || n.NetworkInterfaceType is NetworkInterfaceType.Loopback or NetworkInterfaceType.Tunnel) continue;
                if (n.Name.StartsWith("utun") || n.Name.StartsWith("awdl") || n.Name.StartsWith("llw") || n.Name.StartsWith("bridge")) continue;
                long rx = n.GetIPStatistics().BytesReceived;
                if (rx > bestRx) { bestRx = rx; best = n; }
            }
            if (best != null)
            {
                s.NicName = best.Name;
                s.NicType = best.NetworkInterfaceType == NetworkInterfaceType.Wireless80211 ? "Wi-Fi" : "Ethernet";
                if (best.Speed > 0) s.NicSpeedMbps = best.Speed / 1e6;
                if (_pNic == best.Id && _pRx > 0 && bestRx >= _pRx) s.NicRxMbps = (bestRx - _pRx) * 8 / 1e6 / elapsed;
                _pRx = bestRx; _pNic = best.Id;
            }
        }
        catch { }
        _last = s;
    }

    private static long SysctlLong(string name)
    {
        long v = 0; IntPtr len = 8;
        try { return sysctlbyname(name, ref v, ref len, IntPtr.Zero, IntPtr.Zero) == 0 ? v : 0; } catch { return 0; }
    }

    [DllImport("libSystem.dylib")] private static extern uint mach_host_self();
    [DllImport("libSystem.dylib")] private static extern int host_statistics(uint host, int flavor, uint[] info, ref int count);
    [DllImport("libSystem.dylib")] private static extern int host_statistics64(uint host, int flavor, uint[] info, ref int count);
    [DllImport("libSystem.dylib")] private static extern int sysctlbyname(string name, ref long oldp, ref IntPtr oldlenp, IntPtr newp, IntPtr newlen);

    public void Dispose() => _timer.Dispose();
}
