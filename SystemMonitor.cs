using System.Diagnostics;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;

namespace StreamScope;

/// <summary>
/// "This PC": CPU, memory, GPU, network adapter and Wi-Fi figures, so StreamScope can tell "the network is
/// the problem" apart from "this PC can't keep up". Sampled every ~2 s on a background thread.
/// </summary>
public sealed class SystemMonitor : IDisposable
{
    public sealed class Snapshot
    {
        public double CpuSystem { get; set; }          // % of all cores
        public double CpuApp { get; set; }             // % of all cores, StreamScope + WebView2 + FFmpeg
        public double MemAppMb { get; set; }
        public double MemLoad { get; set; }            // % of physical memory in use
        public double MemTotalGb { get; set; }
        public double? Gpu3d { get; set; }             // % (busiest 3D engine)
        public double? GpuDecode { get; set; }         // % (video decode engine)
        public double? GpuApp { get; set; }            // % 3D+decode used by our processes
        public string NicName { get; set; }
        public string NicType { get; set; }
        public double? NicSpeedMbps { get; set; }
        public double? NicRxMbps { get; set; }         // all traffic received by the adapter
        public string WifiSsid { get; set; }
        public int? WifiSignal { get; set; }           // 0-100 %
        public int? WifiRssi { get; set; }             // dBm
        public double? WifiRxRateMbps { get; set; }
        public int Cores { get; set; }
    }

    private readonly Func<IEnumerable<int>> _pids;
    private readonly CancellationTokenSource _cts = new();
    private volatile Snapshot _last = new();
    public Snapshot Last => _last;

    public SystemMonitor(Func<IEnumerable<int>> extraPids)
    {
        _pids = extraPids;
        _ = Task.Run(Loop);
    }

    // ---------------- CPU / memory ----------------
    [DllImport("kernel32.dll")] private static extern bool GetSystemTimes(out long idle, out long kernel, out long user);
    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryStatusEx { public uint Length, MemoryLoad; public ulong TotalPhys, AvailPhys, TotalPageFile, AvailPageFile, TotalVirtual, AvailVirtual, AvailExtendedVirtual; }
    [DllImport("kernel32.dll")] private static extern bool GlobalMemoryStatusEx(ref MemoryStatusEx m);

    private long _pIdle, _pKernel, _pUser;
    private readonly Dictionary<int, TimeSpan> _pCpu = new();
    private DateTime _pTime = DateTime.UtcNow;

    // ---------------- GPU (performance counters) ----------------
    private List<(string inst, PerformanceCounter ctr)> _gpu = new();
    private DateTime _gpuRefreshed = DateTime.MinValue;

    private async Task Loop()
    {
        while (!_cts.IsCancellationRequested)
        {
            try { _last = Sample(); } catch { }
            try { await Task.Delay(2000, _cts.Token); } catch { }
        }
    }

    private Snapshot Sample()
    {
        var s = new Snapshot { Cores = Environment.ProcessorCount };
        var now = DateTime.UtcNow;
        double elapsed = Math.Max(0.2, (now - _pTime).TotalSeconds);

        // system CPU
        if (GetSystemTimes(out long idle, out long kernel, out long user))
        {
            long dIdle = idle - _pIdle, dTotal = (kernel - _pKernel) + (user - _pUser);
            if (_pKernel != 0 && dTotal > 0) s.CpuSystem = Math.Clamp(100.0 * (dTotal - dIdle) / dTotal, 0, 100);
            _pIdle = idle; _pKernel = kernel; _pUser = user;
        }

        // our process tree CPU + memory
        var pids = new HashSet<int> { Environment.ProcessId };
        try { foreach (var p in _pids() ?? Array.Empty<int>()) pids.Add(p); } catch { }
        double cpu = 0, mem = 0;
        var seen = new HashSet<int>();
        foreach (int pid in pids)
        {
            try
            {
                using var proc = Process.GetProcessById(pid);
                var t = proc.TotalProcessorTime;
                if (_pCpu.TryGetValue(pid, out var prev)) cpu += (t - prev).TotalSeconds;
                _pCpu[pid] = t; seen.Add(pid);
                mem += proc.WorkingSet64;
            }
            catch { }
        }
        foreach (var gone in _pCpu.Keys.Where(k => !seen.Contains(k)).ToList()) _pCpu.Remove(gone);
        s.CpuApp = Math.Clamp(100.0 * cpu / (elapsed * s.Cores), 0, 100);
        s.MemAppMb = mem / 1048576.0;
        _pTime = now;

        var ms = new MemoryStatusEx { Length = (uint)Marshal.SizeOf<MemoryStatusEx>() };
        if (GlobalMemoryStatusEx(ref ms)) { s.MemLoad = ms.MemoryLoad; s.MemTotalGb = ms.TotalPhys / 1073741824.0; }

        SampleGpu(s, pids);
        SampleNetwork(s, elapsed);
        SampleWifi(s);
        return s;
    }

    private void SampleGpu(Snapshot s, HashSet<int> pids)
    {
        try
        {
            if ((DateTime.UtcNow - _gpuRefreshed).TotalSeconds > 15)
            {
                foreach (var g in _gpu) g.ctr.Dispose();
                _gpu = new();
                if (!PerformanceCounterCategory.Exists("GPU Engine")) return;
                var cat = new PerformanceCounterCategory("GPU Engine");
                foreach (var inst in cat.GetInstanceNames())
                    if (inst.Contains("engtype_3D") || inst.Contains("engtype_VideoDecode"))
                        _gpu.Add((inst, new PerformanceCounter("GPU Engine", "Utilization Percentage", inst, true)));
                _gpuRefreshed = DateTime.UtcNow;
                foreach (var g in _gpu) { try { g.ctr.NextValue(); } catch { } }   // first read primes the counter
                return;
            }
            var engine3d = new Dictionary<string, double>();
            var decode = new Dictionary<string, double>();
            double app = 0;
            foreach (var (inst, ctr) in _gpu)
            {
                float v;
                try { v = ctr.NextValue(); } catch { continue; }
                // instance: pid_1234_luid_0x..._phys_0_eng_3_engtype_3D
                string engKey = inst[(inst.IndexOf("_luid_", StringComparison.Ordinal) + 1)..];
                var map = inst.Contains("engtype_3D") ? engine3d : decode;
                map[engKey] = map.GetValueOrDefault(engKey) + v;
                int p1 = inst.IndexOf("pid_", StringComparison.Ordinal);
                if (p1 >= 0 && int.TryParse(inst[(p1 + 4)..].Split('_')[0], out int pid) && pids.Contains(pid)) app += v;
            }
            s.Gpu3d = engine3d.Count > 0 ? Math.Min(100, engine3d.Values.Max()) : null;
            s.GpuDecode = decode.Count > 0 ? Math.Min(100, decode.Values.Max()) : null;
            s.GpuApp = Math.Min(100, app);
        }
        catch { }
    }

    private long _pNicRx; private string _pNicId;

    private void SampleNetwork(Snapshot s, double elapsed)
    {
        try
        {
            var nic = NetworkInterface.GetAllNetworkInterfaces()
                .Where(n => n.OperationalStatus == OperationalStatus.Up && n.NetworkInterfaceType != NetworkInterfaceType.Loopback
                            && n.NetworkInterfaceType != NetworkInterfaceType.Tunnel)
                .OrderByDescending(n => n.GetIPProperties().GatewayAddresses.Count > 0)
                .ThenByDescending(n => n.Speed)
                .FirstOrDefault();
            if (nic == null) return;
            s.NicName = nic.Description;
            s.NicType = nic.NetworkInterfaceType switch
            {
                NetworkInterfaceType.Wireless80211 => "Wi-Fi",
                NetworkInterfaceType.Ethernet or NetworkInterfaceType.GigabitEthernet or NetworkInterfaceType.FastEthernetT => "Ethernet",
                _ => nic.NetworkInterfaceType.ToString()
            };
            if (nic.Speed > 0) s.NicSpeedMbps = nic.Speed / 1e6;
            long rx = nic.GetIPStatistics().BytesReceived;
            if (_pNicId == nic.Id && _pNicRx > 0 && rx >= _pNicRx) s.NicRxMbps = (rx - _pNicRx) * 8 / 1e6 / elapsed;
            _pNicRx = rx; _pNicId = nic.Id;
        }
        catch { }
    }

    // ---------------- Wi-Fi (WLAN API) ----------------
    [DllImport("wlanapi.dll")] private static extern int WlanOpenHandle(uint ver, IntPtr reserved, out uint negotiated, out IntPtr handle);
    [DllImport("wlanapi.dll")] private static extern int WlanCloseHandle(IntPtr handle, IntPtr reserved);
    [DllImport("wlanapi.dll")] private static extern int WlanEnumInterfaces(IntPtr handle, IntPtr reserved, out IntPtr list);
    [DllImport("wlanapi.dll")] private static extern int WlanQueryInterface(IntPtr handle, ref Guid iface, int opcode, IntPtr reserved, out int size, out IntPtr data, IntPtr valueType);
    [DllImport("wlanapi.dll")] private static extern void WlanFreeMemory(IntPtr p);
    private const int OpcodeCurrentConnection = 7, OpcodeRssi = 0x10000102;
    private IntPtr _wlan;

    private void SampleWifi(Snapshot s)
    {
        if (s.NicType != "Wi-Fi") return;
        try
        {
            if (_wlan == IntPtr.Zero && WlanOpenHandle(2, IntPtr.Zero, out _, out _wlan) != 0) { _wlan = IntPtr.Zero; return; }
            if (WlanEnumInterfaces(_wlan, IntPtr.Zero, out IntPtr list) != 0) return;
            try
            {
                int count = Marshal.ReadInt32(list);
                // WLAN_INTERFACE_INFO_LIST: count, index, then items of { GUID (16), WCHAR[256] description, int state } = 532 bytes
                for (int i = 0; i < count; i++)
                {
                    IntPtr item = list + 8 + i * 532;
                    var guid = Marshal.PtrToStructure<Guid>(item);
                    int state = Marshal.ReadInt32(item + 16 + 512);
                    if (state != 1) continue;   // wlan_interface_state_connected
                    if (WlanQueryInterface(_wlan, ref guid, OpcodeCurrentConnection, IntPtr.Zero, out _, out IntPtr conn, IntPtr.Zero) == 0)
                    {
                        try
                        {
                            // WLAN_CONNECTION_ATTRIBUTES: state(4) mode(4) profile WCHAR[256](512) then association attributes
                            int ssidLen = Marshal.ReadInt32(conn + 520);
                            var ssid = new byte[Math.Clamp(ssidLen, 0, 32)];
                            Marshal.Copy(conn + 524, ssid, 0, ssid.Length);
                            s.WifiSsid = Encoding.UTF8.GetString(ssid);
                            s.WifiSignal = Marshal.ReadInt32(conn + 576);
                            s.WifiRxRateMbps = Marshal.ReadInt32(conn + 580) / 1000.0;
                        }
                        finally { WlanFreeMemory(conn); }
                    }
                    if (WlanQueryInterface(_wlan, ref guid, OpcodeRssi, IntPtr.Zero, out _, out IntPtr rssi, IntPtr.Zero) == 0)
                    {
                        try { s.WifiRssi = Marshal.ReadInt32(rssi); } finally { WlanFreeMemory(rssi); }
                    }
                    break;
                }
            }
            finally { WlanFreeMemory(list); }
        }
        catch { }
    }

    public void Dispose()
    {
        _cts.Cancel();
        try { if (_wlan != IntPtr.Zero) WlanCloseHandle(_wlan, IntPtr.Zero); } catch { }
        foreach (var g in _gpu) { try { g.ctr.Dispose(); } catch { } }
    }
}
