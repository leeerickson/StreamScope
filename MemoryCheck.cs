using System.Diagnostics;
using System.Runtime.InteropServices;

namespace StreamScope;

/// <summary>
/// Memory check: how much memory is available, and which programs use the most. Runs once at start and on request
/// (This PC → Check memory). It only reports: closing a program the user doesn't need is what really frees memory;
/// trimming other programs' memory ("RAM cleaners") just moves it to the page file and makes them stutter later.
/// </summary>
public static class MemoryCheck
{
    public sealed class Result
    {
        public double TotalGb { get; set; }
        public double AvailGb { get; set; }
        public double AvailPct { get; set; }
        public bool Low { get; set; }
        public List<App> Top { get; set; } = new();
        /// <summary>StreamScope itself: the app, its browser (WebView2) processes and FFmpeg.</summary>
        public double OursMb { get; set; }
    }
    public sealed class App
    {
        public string Name { get; set; }
        public double Mb { get; set; }
        public int Count { get; set; }
        public bool Ours { get; set; }
    }

    /// <summary>Low when under 15 % or under 2 GB is available (whichever is reached first on this PC).</summary>
    public static bool IsLow(double availGb, double availPct) => availPct < 15 || availGb < 2;

    // Windows' own processes that can't (or shouldn't) be closed are left out of the list
    private static readonly HashSet<string> Skip = new(StringComparer.OrdinalIgnoreCase)
    {
        "Idle", "System", "Registry", "Memory Compression", "smss", "csrss", "wininit", "services", "lsass", "svchost",
        "fontdrvhost", "dwm", "winlogon", "MsMpEng", "Secure System", "LsaIso", "audiodg", "kernel_task", "launchd", "WindowServer"
    };

    /// <param name="memory">Total and available memory in GB, or null to read it from the OS (Windows).</param>
    /// <param name="ourPids">StreamScope's helper processes (FFmpeg), marked as ours in the list.</param>
    public static Result Run(Func<(double total, double avail)> memory = null, IEnumerable<int> ourPids = null)
    {
        var r = new Result();
        var (total, avail) = memory != null ? memory() : ReadOs();
        r.TotalGb = Math.Round(total, 1);
        r.AvailGb = Math.Round(avail, 1);
        r.AvailPct = total > 0 ? Math.Round(100 * avail / total) : 0;
        r.Low = total > 0 && IsLow(avail, r.AvailPct);

        var ours = new HashSet<int>(ourPids ?? Enumerable.Empty<int>()) { Environment.ProcessId };
        var groups = new Dictionary<string, App>(StringComparer.OrdinalIgnoreCase);
        foreach (var p in Process.GetProcesses())
        {
            try
            {
                using (p)
                {
                    string name = p.ProcessName;
                    if (Skip.Contains(name)) continue;
                    long ws = p.WorkingSet64;
                    if (ws <= 0) continue;
                    if (!groups.TryGetValue(name, out var g)) groups[name] = g = new App { Name = Friendly(name) };
                    g.Mb += ws / 1048576.0; g.Count++;
                    if (ours.Contains(p.Id)) { g.Ours = true; r.OursMb += ws / 1048576.0; }
                }
            }
            catch { }   // processes of other users / protected processes
        }
        r.OursMb = Math.Round(r.OursMb);
        r.Top = groups.Values.OrderByDescending(g => g.Mb).Take(6).Select(g => { g.Mb = Math.Round(g.Mb); return g; }).ToList();
        return r;
    }

    /// <summary>One log line, e.g. "Memory check: 9.8 GB of 16 GB available (61%)" or the low-memory warning.</summary>
    public static string Describe(Result r)
    {
        string head = $"{r.AvailGb:0.0} GB of {r.TotalGb:0} GB available ({r.AvailPct:0}%)";
        string top = string.Join(", ", r.Top.Take(4).Select(a => $"{a.Name} {Size(a.Mb)}{(a.Count > 1 ? $" ({a.Count} processes)" : "")}{(a.Ours && !a.Name.Contains("StreamScope") ? " (StreamScope)" : "")}"));
        string ours = r.OursMb > 0 ? $" StreamScope itself (with its browser and FFmpeg): {Size(r.OursMb)}." : "";
        return r.Low
            ? $"Memory low: {head}. Using the most: {top}.{ours} Close programs you don't need to free memory."
            : $"Memory check: {head}. Using the most: {top}.{ours}";
    }

    private static string Size(double mb) => mb >= 1024 ? $"{mb / 1024:0.0} GB" : $"{mb:0} MB";

    private static string Friendly(string n) => n.ToLowerInvariant() switch
    {
        "msedgewebview2" => "Edge WebView2 (incl. StreamScope)",
        "msedge" => "Microsoft Edge", "chrome" => "Google Chrome", "firefox" => "Firefox", "ms-teams" or "teams" => "Microsoft Teams",
        "outlook" or "olk" => "Outlook", "explorer" => "File Explorer", "onedrive" => "OneDrive", "obs64" => "OBS Studio",
        "vmmem" or "vmmemwsl" => "Virtual machines / WSL", "code" => "Visual Studio Code", "slack" => "Slack", "zoom" => "Zoom",
        "streamscope" => "StreamScope", "ffmpeg" => "FFmpeg (StreamScope engine)",
        _ => n
    };

#if MACOS
    private static (double, double) ReadOs() => (0, 0);
#else
    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryStatusEx { public uint Length, MemoryLoad; public ulong TotalPhys, AvailPhys, TotalPageFile, AvailPageFile, TotalVirtual, AvailVirtual, AvailExtendedVirtual; }
    [DllImport("kernel32.dll")] private static extern bool GlobalMemoryStatusEx(ref MemoryStatusEx m);

    private static (double, double) ReadOs()
    {
        var m = new MemoryStatusEx { Length = (uint)Marshal.SizeOf<MemoryStatusEx>() };
        return GlobalMemoryStatusEx(ref m) ? (m.TotalPhys / 1073741824.0, m.AvailPhys / 1073741824.0) : (0, 0);
    }
#endif
}
