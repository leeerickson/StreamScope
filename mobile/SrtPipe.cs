using System.Collections.Concurrent;

namespace StreamScope;

/// <summary>
/// Read-only stream that VLC pulls MPEG-TS from while <see cref="SrtReceiver"/> pushes packets into it.
/// The Android and iOS builds of LibVLC have no SRT module, so the phone app receives SRT with libsrt itself
/// (which also gives SRT's link statistics) and hands VLC the payload through a stream input.
/// Reads block until data arrives; Complete() ends the stream (VLC then sees end of input).
/// </summary>
public sealed class SrtPipe : Stream
{
    // ~4 s of a 10 Mb/s stream in 1316-byte SRT payloads; if VLC stalls longer, the oldest data is dropped
    private readonly BlockingCollection<byte[]> _q = new(new ConcurrentQueue<byte[]>(), 4000);
    private byte[] _cur; private int _pos;
    private long _bytesIn;

    public long BytesIn => Interlocked.Read(ref _bytesIn);

    public void Write(byte[] buf, int n)
    {
        if (_q.IsAddingCompleted) return;
        var b = new byte[n];
        Buffer.BlockCopy(buf, 0, b, 0, n);
        Interlocked.Add(ref _bytesIn, n);
        while (!_q.TryAdd(b)) { if (!_q.TryTake(out _)) break; }   // full: drop the oldest chunk, keep the newest
    }

    public void Complete() { try { _q.CompleteAdding(); } catch { } }

    public override int Read(byte[] buffer, int offset, int count)
    {
        int done = 0;
        while (done < count)
        {
            if (_cur == null || _pos >= _cur.Length)
            {
                // block for the first bytes; afterwards only take what is already queued
                if (done == 0) { try { _cur = _q.Take(); } catch (InvalidOperationException) { return 0; } }
                else if (!_q.TryTake(out _cur)) break;
                _pos = 0;
            }
            int k = Math.Min(count - done, _cur.Length - _pos);
            Buffer.BlockCopy(_cur, _pos, buffer, offset + done, k);
            _pos += k; done += k;
        }
        return done;
    }

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => 0; set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    protected override void Dispose(bool disposing) { Complete(); base.Dispose(disposing); }
}
