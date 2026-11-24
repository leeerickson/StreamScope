using System.Diagnostics;
using System.Runtime.InteropServices;

namespace StreamScope;

/// <summary>
/// Keeps every FFmpeg that StreamScope starts inside one Windows job object marked "kill on close". When StreamScope
/// exits, or crashes, Windows closes the job and ends those processes, so no FFmpeg (e.g. a recorder still writing a
/// file) is left running invisibly. On other systems this does nothing.
/// </summary>
public static class ChildJob
{
    private static IntPtr _job;
    private static readonly object Lock = new();

    public static void Track(Process p)
    {
        if (p == null || !OperatingSystem.IsWindows()) return;
        try
        {
            lock (Lock)
            {
                if (_job == IntPtr.Zero)
                {
                    _job = CreateJobObject(IntPtr.Zero, null);
                    if (_job == IntPtr.Zero) return;
                    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                    info.BasicLimitInformation.LimitFlags = 0x2000;   // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
                    int len = Marshal.SizeOf<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>();
                    IntPtr buf = Marshal.AllocHGlobal(len);
                    try { Marshal.StructureToPtr(info, buf, false); SetInformationJobObject(_job, 9 /* ExtendedLimitInformation */, buf, (uint)len); }
                    finally { Marshal.FreeHGlobal(buf); }
                }
            }
            AssignProcessToJobObject(_job, p.Handle);
        }
        catch (Exception ex) { Diagnostics.Write("child job: " + ex.Message); }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr CreateJobObject(IntPtr attrs, string name);
    [DllImport("kernel32.dll")] private static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint len);
    [DllImport("kernel32.dll")] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
}
