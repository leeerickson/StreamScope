using System.IO.Compression;
using System.Reflection;
using LibVLCSharp.Shared;

namespace StreamScope;

internal static class Program
{
    /// <summary>The application icon, embedded in the exe.</summary>
    public static Icon AppIcon { get; } = LoadIcon();
    private static Icon LoadIcon()
    {
        try
        {
            using var s = Assembly.GetExecutingAssembly().GetManifestResourceStream("app.ico");
            return s != null ? new Icon(s) : null;
        }
        catch { return null; }
    }

    private const string VlcVersion = "3.0.21";

    public static bool WatchMode;
    private static bool _dialogOpen;
    private static DateTime _lastDialog = DateTime.MinValue;

    [STAThread]
    private static void Main(string[] args)
    {
        // started elevated by the "Allow through Windows Firewall" button: change the rules and leave
        if (args.Length > 0 && args[0] == WinFirewall.AllowSwitch) { Environment.Exit(WinFirewall.AllowElevated(args.Skip(1))); return; }
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Diagnostics.Start();
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += (_, e) =>
        {
            string f = Diagnostics.WriteCrashFile("UI thread exception", e.Exception);
            // unattended PCs: one dialog at a time and at most every 10 minutes; the rest only go to the log
            if (_dialogOpen || DateTime.UtcNow - _lastDialog < TimeSpan.FromMinutes(10)) return;
            _dialogOpen = true; _lastDialog = DateTime.UtcNow;
            SplashForm.CloseNow();
            try { MessageBox.Show(e.Exception.Message + "\n\nDetails saved to:\n" + f, "StreamScope error", MessageBoxButtons.OK, MessageBoxIcon.Error); }
            finally { _dialogOpen = false; }
        };
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
        {
            // A background-thread exception: the process is about to end. Leave a report behind.
            var ex = e.ExceptionObject as Exception ?? new Exception(e.ExceptionObject?.ToString());
            string f = Diagnostics.WriteCrashFile("Unhandled background exception", ex);
            try { MessageBox.Show("StreamScope hit a fatal error and must close.\n\n" + ex.Message + "\n\nDetails saved to:\n" + f, "StreamScope", MessageBoxButtons.OK, MessageBoxIcon.Error); } catch { }
        };
        TaskScheduler.UnobservedTaskException += (_, e) => { Diagnostics.Write("Unobserved task exception: " + e.Exception); e.SetObserved(); };

        // --watch: started by Windows at sign-in (Options → Watch list); open the watch list, possibly in the tray
        WatchMode = args.Any(a => a.Equals("--watch", StringComparison.OrdinalIgnoreCase));
        // Startup screen: not when Windows starts us at sign-in (that start may be meant to stay in the tray)
        if (!WatchMode) SplashForm.Open();
        SplashForm.Step("engine");

        string vlcDir;
        try
        {
            vlcDir = EnsureLibVlc();
            Core.Initialize(vlcDir);
        }
        catch (Exception ex)
        {
            SplashForm.CloseNow();
            MessageBox.Show("Could not prepare the VLC video engine.\n\n" + ex.Message,
                "StreamScope", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }
        SplashForm.Step("settings");
        Application.Run(new MainForm(args.FirstOrDefault(a => !a.StartsWith("--"))));
    }

    /// <summary>
    /// LibVLC needs its plugin folder on disk, so the exe carries it as an embedded zip and
    /// unpacks it once to %LOCALAPPDATA%\StreamScope\libvlc\&lt;version&gt;. Later launches reuse it.
    /// </summary>
    private static string EnsureLibVlc()
    {
        // A libvlc folder next to the exe (developer builds) takes precedence.
        string local = Path.Combine(AppContext.BaseDirectory, "libvlc", "win-x64");
        if (File.Exists(Path.Combine(local, "libvlc.dll"))) return local;

        string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamScope", "libvlc");
        string dir = Path.Combine(root, VlcVersion + "-x64");
        string marker = Path.Combine(dir, ".complete");
        if (File.Exists(marker)) return dir;

        SplashForm.Detail("Unpacking the video engine (first run only)…");
        Exception error = null;
        var work = Task.Run(() =>
        {
            try
            {
                string tmp = dir + ".tmp";
                if (Directory.Exists(tmp)) Directory.Delete(tmp, true);
                using (var zs = Assembly.GetExecutingAssembly().GetManifestResourceStream("libvlc.zip")
                                ?? throw new InvalidOperationException("Embedded VLC engine not found."))
                using (var zip = new ZipArchive(zs, ZipArchiveMode.Read))
                    zip.ExtractToDirectory(tmp, overwriteFiles: true);
                if (Directory.Exists(dir)) Directory.Delete(dir, true);
                Directory.Move(tmp, dir);
                File.WriteAllText(marker, VlcVersion);
                // Remove engines left behind by older versions.
                foreach (var old in Directory.GetDirectories(root))
                    if (!string.Equals(old, dir, StringComparison.OrdinalIgnoreCase))
                        try { Directory.Delete(old, true); } catch { }
            }
            catch (Exception ex) { error = ex; }
        });
        // keep the startup screen painting while the engine unpacks
        while (!work.Wait(30)) Application.DoEvents();
        if (error != null) throw error;
        return dir;
    }
}
