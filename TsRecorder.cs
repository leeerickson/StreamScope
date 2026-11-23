namespace StreamScope;

/// <summary>
/// Writes an MPEG-TS byte stream to disk exactly as received (no re-encoding), optionally starting a new file every
/// N minutes. A new file starts at a PAT packet so each file opens on its own.
/// </summary>
public sealed class TsRecorder : IDisposable
{
    private readonly Func<string> _nextPath;
    private readonly TimeSpan _split;
    private readonly object _lock = new();
    private FileStream _fs;
    private DateTime _fileStart;
    private readonly byte[] _carry = new byte[188];
    private int _carryLen;
    private bool _wantRotate;
    public string CurrentFile { get; private set; }
    public long Bytes { get; private set; }
    public DateTime Started { get; } = DateTime.Now;
    public int Files { get; private set; }
    public Action<string> FileClosed;

    public TsRecorder(Func<string> nextPath, int splitMinutes)
    {
        _nextPath = nextPath;
        _split = splitMinutes > 0 ? TimeSpan.FromMinutes(splitMinutes) : TimeSpan.Zero;
        Open();
    }

    private void Open()
    {
        CurrentFile = _nextPath();
        _fs = new FileStream(CurrentFile, FileMode.Create, FileAccess.Write, FileShare.Read, 1 << 20);
        _fileStart = DateTime.Now; Files++;
    }

    public void Feed(byte[] buf, int len)
    {
        lock (_lock)
        {
            if (_fs == null) return;
            try
            {
                if (_split > TimeSpan.Zero && !_wantRotate && DateTime.Now - _fileStart >= _split) _wantRotate = true;
                if (!_wantRotate) { _fs.Write(buf, 0, len); Bytes += len; return; }
                // rotating: write packet by packet until a PAT starts the next file
                int i = 0;
                if (_carryLen > 0)
                {
                    int n = Math.Min(188 - _carryLen, len);
                    Buffer.BlockCopy(buf, 0, _carry, _carryLen, n); _carryLen += n; i = n;
                    if (_carryLen < 188) return;
                    WritePacket(_carry, 0); _carryLen = 0;
                }
                while (i + 188 <= len) { WritePacket(buf, i); i += 188; }
                if (i < len) { Buffer.BlockCopy(buf, i, _carry, 0, len - i); _carryLen = len - i; }
            }
            catch { Close(); }
        }
    }

    private void WritePacket(byte[] b, int o)
    {
        bool pat = b[o] == 0x47 && (b[o + 1] & 0x40) != 0 && ((b[o + 1] & 0x1F) << 8 | b[o + 2]) == 0;
        if (_wantRotate && pat)
        {
            string done = CurrentFile; _fs.Dispose(); FileClosed?.Invoke(done);
            Open(); _wantRotate = false;
        }
        _fs.Write(b, o, 188); Bytes += 188;
    }

    private void Close()
    {
        if (_fs == null) return;
        try { _fs.Dispose(); } catch { }
        _fs = null;
        FileClosed?.Invoke(CurrentFile);
    }

    public void Dispose() { lock (_lock) Close(); }

    /// <summary>Deletes recordings older than <paramref name="days"/> in <paramref name="root"/> and its subfolders.</summary>
    public static int Cleanup(string root, int days)
    {
        if (days <= 0 || !Directory.Exists(root)) return 0;
        int n = 0;
        var cutoff = DateTime.Now.AddDays(-days);
        foreach (var f in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
        {
            if (!f.Contains(Path.DirectorySeparatorChar + "recordings" + Path.DirectorySeparatorChar)) continue;
            string ext = Path.GetExtension(f).ToLowerInvariant();
            if (ext is not (".ts" or ".webm" or ".mp4")) continue;
            try { if (File.GetLastWriteTime(f) < cutoff) { File.Delete(f); n++; } } catch { }
        }
        return n;
    }
}
