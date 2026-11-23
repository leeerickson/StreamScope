using System.Diagnostics;
using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace StreamScope;

/// <summary>
/// "Performance mode": Windows settings that keep a monitoring session smooth and trustworthy.
///  - keep the PC and display awake while a stream plays
///  - stop Windows power throttling / EcoQoS ("efficiency mode") for StreamScope, FFmpeg and WebView2
///  - above-normal priority for those processes
///  - 1 ms system timer resolution while playing (steadier frame pacing)
///  - MMCSS "Pro Audio" for the audio thread (fewer glitches under load)
///  - optional per-app "high performance GPU" preference (hybrid-GPU laptops)
/// Everything is reversible and only applies while StreamScope runs (the GPU preference persists until turned off).
/// </summary>
public static class Performance
{
    public static bool Enabled { get; private set; }
    public static bool KeepAwake { get; set; } = true;
    private static bool _playing, _timerRaised;

    // ---------------- keep awake ----------------
    [Flags] private enum ExecState : uint { SystemRequired = 1, DisplayRequired = 2, Continuous = 0x80000000 }
    [DllImport("kernel32.dll")] private static extern uint SetThreadExecutionState(ExecState s);

    // ---------------- timer resolution ----------------
    [DllImport("winmm.dll")] private static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] private static extern uint timeEndPeriod(uint ms);

    // ---------------- power throttling (EcoQoS) ----------------
    [StructLayout(LayoutKind.Sequential)]
    private struct PowerThrottlingState { public uint Version, ControlMask, StateMask; }
    private const int ProcessPowerThrottling = 4;
    private const uint ThrottleExecutionSpeed = 1, ThrottleIgnoreTimerResolution = 4;
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetProcessInformation(IntPtr hProcess, int infoClass, ref PowerThrottlingState info, int size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr h);
    private const uint ProcessSetInformation = 0x0200;

    // ---------------- MMCSS ----------------
    [DllImport("avrt.dll", CharSet = CharSet.Unicode)] private static extern IntPtr AvSetMmThreadCharacteristicsW(string task, ref uint index);
    [ThreadStatic] private static bool _mmcssDone;

    /// <summary>Called from the VLC audio thread: registers it with MMCSS once, when Performance mode is on.</summary>
    public static void RegisterAudioThread()
    {
        if (!Enabled || _mmcssDone) return;
        _mmcssDone = true;
        try { uint idx = 0; AvSetMmThreadCharacteristicsW("Pro Audio", ref idx); } catch { }
    }

    public static void SetEnabled(bool on, IEnumerable<int> extraPids = null)
    {
        Enabled = on;
        ApplyToProcesses(extraPids);
        UpdatePlaying(_playing);
    }

    /// <summary>Applies throttling/priority settings to StreamScope and the given helper processes (FFmpeg, WebView2).</summary>
    public static void ApplyToProcesses(IEnumerable<int> extraPids)
    {
        var pids = new HashSet<int> { Environment.ProcessId };
        if (extraPids != null) foreach (var p in extraPids) pids.Add(p);
        foreach (int pid in pids)
        {
            try
            {
                using var proc = Process.GetProcessById(pid);
                try { proc.PriorityClass = Enabled ? ProcessPriorityClass.AboveNormal : ProcessPriorityClass.Normal; } catch { }
                IntPtr h = OpenProcess(ProcessSetInformation, false, pid);
                if (h == IntPtr.Zero) continue;
                try
                {
                    // ControlMask = what we decide; StateMask 0 = "do not throttle" (on), restore = let Windows decide (off)
                    var st = new PowerThrottlingState
                    {
                        Version = 1,
                        ControlMask = Enabled ? ThrottleExecutionSpeed | ThrottleIgnoreTimerResolution : 0,
                        StateMask = 0
                    };
                    SetProcessInformation(h, ProcessPowerThrottling, ref st, Marshal.SizeOf<PowerThrottlingState>());
                }
                finally { CloseHandle(h); }
            }
            catch { }
        }
    }

    /// <summary>Call when playback starts/stops: keep-awake and timer resolution follow it.</summary>
    public static void UpdatePlaying(bool playing)
    {
        _playing = playing;
        try
        {
            if (playing && KeepAwake) SetThreadExecutionState(ExecState.Continuous | ExecState.SystemRequired | ExecState.DisplayRequired);
            else SetThreadExecutionState(ExecState.Continuous);
        }
        catch { }
        bool wantTimer = playing && Enabled;
        try
        {
            if (wantTimer && !_timerRaised) { timeBeginPeriod(1); _timerRaised = true; }
            else if (!wantTimer && _timerRaised) { timeEndPeriod(1); _timerRaised = false; }
        }
        catch { }
    }

    // ---------------- GPU preference ----------------
    private const string GpuKey = @"Software\Microsoft\DirectX\UserGpuPreferences";

    /// <summary>Sets (or clears) Windows' per-app "High performance" GPU preference. Takes effect next launch.</summary>
    public static void SetHighPerformanceGpu(bool on, params string[] exePaths)
    {
        try
        {
            using var key = Registry.CurrentUser.CreateSubKey(GpuKey);
            foreach (var exe in exePaths.Where(p => !string.IsNullOrEmpty(p)))
            {
                if (on) key.SetValue(exe, "GpuPreference=2;");
                else if (key.GetValue(exe) != null) key.DeleteValue(exe, false);
            }
        }
        catch { }
    }

    public static bool HighPerformanceGpuSet(string exePath)
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(GpuKey);
            return (key?.GetValue(exePath) as string)?.Contains("GpuPreference=2") == true;
        }
        catch { return false; }
    }

    public static void Shutdown()
    {
        Enabled = false;
        UpdatePlaying(false);
    }
}
