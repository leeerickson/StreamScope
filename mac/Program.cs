namespace StreamScope;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        Diagnostics.Start();
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
            Diagnostics.WriteCrashFile("Unhandled exception", e.ExceptionObject as Exception ?? new Exception(e.ExceptionObject?.ToString()));
        TaskScheduler.UnobservedTaskException += (_, e) => { Diagnostics.Write("Unobserved task exception: " + e.Exception); e.SetObserved(); };
        // macOS passes "-psn_…" when launched from Finder on older systems; ignore anything starting with "-"
        bool watch = args.Any(a => a.Equals("--watch", StringComparison.OrdinalIgnoreCase));
        new MacHost(args.FirstOrDefault(a => !a.StartsWith("-")), watch).Run();
    }
}
