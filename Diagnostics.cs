#if !MACOS && !MOBILE
using System.Diagnostics.Eventing.Reader;
#endif
using System.Text;
using System.Text.Json;

namespace StreamScope;

/// <summary>
/// Crash forensics. Every log line goes to a session file as it happens (so even a native crash leaves
/// a trail), a "running" marker records what was playing, and on the next start an unclean exit is
/// detected and explained using the Windows Application event log (faulting module / .NET exception).
/// </summary>
public static class Diagnostics
{
#if MACOS
    public static string Dir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Library", "Application Support", "StreamScope", "logs");
#else
    public static string Dir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamScope", "logs");
#endif
    private static string MarkerPath => Path.Combine(Dir, "running.json");
    private static readonly object Lock = new();
    private static StreamWriter _log;
    public static string SessionLogPath { get; private set; }

    public sealed class Marker
    {
        public int Pid { get; set; }
        public DateTime Started { get; set; }
        public string LastAction { get; set; } = "starting";
        public string Engine { get; set; } = "";
        public bool VlcAudioTap { get; set; }
        public string SessionLog { get; set; } = "";
    }
    private static Marker _marker;

    public static void Start()
    {
        try
        {
            Directory.CreateDirectory(Dir);
            foreach (var old in new DirectoryInfo(Dir).GetFiles("session_*.log").OrderByDescending(f => f.CreationTimeUtc).Skip(9))
                try { old.Delete(); } catch { }
            foreach (var pat in new[] { "crash_*.txt", "crash_report_*.txt" })
                foreach (var old in new DirectoryInfo(Dir).GetFiles(pat).OrderByDescending(f => f.LastWriteTimeUtc).Skip(20))
                    try { old.Delete(); } catch { }
            SessionLogPath = Path.Combine(Dir, $"session_{DateTime.Now:yyyyMMdd_HHmmss}.log");
            _log = new StreamWriter(new FileStream(SessionLogPath, FileMode.Create, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false)) { AutoFlush = true };
#if MOBILE
            Write($"StreamScope Mobile started, version {MobileInfo.AppVersion}, {Environment.OSVersion}");
#elif MACOS
            Write($"StreamScope for Mac started, version {MacHost.AppVersion}, {Environment.OSVersion}");
#else
            Write($"StreamScope started, version {Application.ProductVersion}, {Environment.OSVersion}");
#endif
        }
        catch { }
    }

    private static long _logBytes;
    private static int _logPart = 1;
    public static void Write(string line)
    {
        lock (Lock)
        {
            try
            {
                string l = $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} {line}";
#if MOBILE
                System.Console.WriteLine("StreamScope: " + line);   // phones: also to the system log (logcat / Console)
#endif
                if (_log == null) return;
                _log.WriteLine(l);
                _logBytes += l.Length + 2;
                // a session can run for days: continue in a new file every 50 MB (the newest files are kept)
                if (_logBytes > 50L * 1024 * 1024)
                {
                    _log.Dispose(); _logBytes = 0; _logPart++;
                    SessionLogPath = Path.Combine(Dir, $"{Path.GetFileNameWithoutExtension(SessionLogPath).Split("_part")[0]}_part{_logPart}.log");
                    _log = new StreamWriter(new FileStream(SessionLogPath, FileMode.Create, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false)) { AutoFlush = true };
                    if (_marker != null) { _marker.SessionLog = SessionLogPath; }
                    foreach (var old in new DirectoryInfo(Dir).GetFiles("session_*.log").OrderByDescending(f => f.LastWriteTimeUtc).Skip(12))
                        try { old.Delete(); } catch { }
                }
            }
            catch { }
        }
    }

    /// <summary>Returns the previous session's marker if that session did not exit cleanly.</summary>
    public static Marker PreviousCrash()
    {
        try
        {
            if (!File.Exists(MarkerPath)) return null;
            var m = JsonSerializer.Deserialize<Marker>(File.ReadAllText(MarkerPath));
            File.Delete(MarkerPath);
            // Still running (second instance)? Then it is not a crash.
            try { if (m != null && System.Diagnostics.Process.GetProcessById(m.Pid).ProcessName.Contains("StreamScope")) return null; } catch { }
            return m;
        }
        catch { return null; }
    }

    public static void SetState(string action, string engine = null, bool? tap = null)
    {
        try
        {
            _marker ??= new Marker { Pid = Environment.ProcessId, Started = DateTime.Now, SessionLog = SessionLogPath };
            _marker.LastAction = action;
            if (engine != null) _marker.Engine = engine;
            if (tap != null) _marker.VlcAudioTap = tap.Value;
            File.WriteAllText(MarkerPath, JsonSerializer.Serialize(_marker));
            Write("STATE " + action);
        }
        catch { }
    }

    public static void CleanExit()
    {
        Write("Clean exit");
        try { File.Delete(MarkerPath); } catch { }
    }

    /// <summary>Most recent Windows "Application Error" (1000) or ".NET Runtime" (1026) entry for this exe.</summary>
    public static string LastWindowsCrashReport(DateTime since)
    {
#if MACOS || MOBILE
        return null;   // no Windows event log on macOS or phones
#else
        try
        {
            string q = "*[System[(EventID=1000 or EventID=1026) and TimeCreated[timediff(@SystemTime) <= 604800000]]]";
            using var reader = new EventLogReader(new EventLogQuery("Application", PathType.LogName, q) { ReverseDirection = true });
            for (EventRecord r = reader.ReadEvent(); r != null; r = reader.ReadEvent())
            {
                using (r)
                {
                    if (r.TimeCreated < since.AddMinutes(-1)) break;
                    string text = r.FormatDescription() ?? string.Join(" | ", r.Properties.Select(p => p.Value?.ToString()));
                    if (!text.Contains("StreamScope", StringComparison.OrdinalIgnoreCase)) continue;
                    return text.Length > 4000 ? text[..4000] : text;
                }
            }
        }
        catch { }
        return null;
#endif
    }

    /// <summary>Pulls the faulting module name out of an Application Error entry, if present.</summary>
    public static string FaultingModule(string report)
    {
        if (report == null) return null;
        foreach (var line in report.Split('\n'))
        {
            var t = line.Trim();
            if (t.StartsWith("Faulting module name:", StringComparison.OrdinalIgnoreCase)) return t[21..].Split(',')[0].Trim();
        }
        // .NET Runtime entries: first exception line
        foreach (var line in report.Split('\n'))
            if (line.Contains("Exception", StringComparison.Ordinal)) return line.Trim();
        return null;
    }

    public static string WriteCrashFile(string what, Exception ex)
    {
        try
        {
            string file = Path.Combine(Dir, $"crash_{DateTime.Now:yyyyMMdd_HHmmss}.txt");
            File.WriteAllText(file, $"{what}\r\n{DateTime.Now}\r\n{Environment.OSVersion}\r\n\r\n{ex}\r\n\r\nSession log: {SessionLogPath}\r\n");
            Write($"CRASH {what}: {ex}");
            return file;
        }
        catch { return null; }
    }

    /// <summary>Writes the process's memory figures to the session log (every 10 minutes, or as set by
    /// STREAMSCOPE_MEMLOG seconds), so growth over a long run can be seen afterwards.</summary>
    public static void StartMemoryLog()
    {
        int sec = int.TryParse(Environment.GetEnvironmentVariable("STREAMSCOPE_MEMLOG"), out var v) && v >= 5 ? v : 600;
        _memTimer = new System.Threading.Timer(_ =>
        {
            try
            {
                using var p = System.Diagnostics.Process.GetCurrentProcess();
                var gi = GC.GetGCMemoryInfo();
                Write($"MEM managed {GC.GetTotalMemory(false) / 1048576.0:0} MB · heap {gi.HeapSizeBytes / 1048576.0:0} MB · fragmented {gi.FragmentedBytes / 1048576.0:0} MB · " +
                      $"working set {p.WorkingSet64 / 1048576.0:0} MB · private {p.PrivateMemorySize64 / 1048576.0:0} MB · threads {p.Threads.Count} · handles {p.HandleCount} · GCs {GC.CollectionCount(0)}/{GC.CollectionCount(1)}/{GC.CollectionCount(2)}");
            }
            catch { }
        }, null, TimeSpan.FromSeconds(sec), TimeSpan.FromSeconds(sec));
    }
    private static System.Threading.Timer _memTimer;
}
