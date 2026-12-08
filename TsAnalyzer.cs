using System.Diagnostics;

namespace StreamScope;

/// <summary>
/// Lightweight MPEG-TS analyzer modelled on ETR 290 priority 1/2 checks, plus stream structure:
///  P1: TS sync loss, sync byte error, PAT error, continuity count error, PMT error, PID error
///  P2: transport error (TEI), CRC error (PAT/PMT), PCR repetition error (&gt;40 ms), PCR arrival jitter
///  Info: per-PID bitrate and type, null padding, keyframe (GOP) interval from the random-access flag,
///        video bitrate CV (CBR/VBR), audio-vs-video PTS offset.
/// Feed it raw TS bytes (any chunking) with <see cref="Feed"/>; read <see cref="Snapshot"/> about once a second.
/// </summary>
public sealed class TsAnalyzer
{
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private readonly byte[] _carry = new byte[188];
    private int _carryLen;
    private readonly object _lock = new();

    private sealed class Pid
    {
        public int Id;
        public long Packets, Bytes, IntervalBytes;
        public int LastCc = -1;
        public bool DupSeen;
        public string Kind = "";            // "PAT", "PMT", "video", "audio", "data", "null"
        public string Codec = "";
        public double LastSeen;
        public Queue<double> RateWin = new();
    }

    private readonly Dictionary<int, Pid> _pids = new();
    private readonly HashSet<int> _pmtPids = new();
    private int _pcrPid = -1, _videoPid = -1, _audioPid = -1;

    // ETR 290 counters (cumulative)
    public long Packets, SyncLoss, SyncByteErrors, PatErrors, CcErrors, PmtErrors, PidErrors, TeiErrors, CrcErrors, PcrRepErrors, PcrDiscont, PtsJumps;
    private bool _videoDisc;   // discontinuity flagged on the video PID since its last PTS
    private double _lastPat = -1, _lastPmt = -1, _lastPcrArrival = -1, _lastPatWall = -1;
    private long _lastPcr = -1;
    private readonly Queue<(double arrival, double pcr)> _pcrWin = new();
    private int _syncState = 0;   // consecutive good syncs (sync acquired after 5)
    private bool _inSync;

    // structure
    private readonly Queue<double> _keyframes = new();
    private long _lastVideoPts = -1, _lastAudioPts = -1;
    private double _lastVideoPtsAt, _lastAudioPtsAt;
    private readonly Queue<double> _videoRateWin = new();
    private long _videoBytesInterval;

    public void Feed(byte[] buf, int len)
    {
        lock (_lock)
        {
            int i = 0;
            if (_carryLen > 0)
            {
                int need = 188 - _carryLen, take = Math.Min(need, len);
                Array.Copy(buf, 0, _carry, _carryLen, take);
                _carryLen += take; i = take;
                if (_carryLen == 188) { Packet(_carry, 0); _carryLen = 0; }
                else return;
            }
            while (i + 188 <= len)
            {
                if (buf[i] != 0x47)
                {
                    // resync: count a sync byte error, find the next 0x47
                    SyncByteErrors++;
                    if (_inSync) SyncLoss++;          // lost lock (ETR 290 1.1)
                    _inSync = false; _syncState = 0;
                    int next = Array.IndexOf(buf, (byte)0x47, i + 1);
                    if (next < 0) return;
                    i = next; continue;
                }
                Packet(buf, i);
                i += 188;
            }
            if (i < len) { Array.Copy(buf, i, _carry, 0, len - i); _carryLen = len - i; }
        }
    }

    private double Now => _clock.Elapsed.TotalSeconds;

    /// <summary>
    /// The TS arrives as HLS segments (read through the relay). Packagers commonly put one PAT/PMT at the start of
    /// each segment and segments arrive in bursts, so the broadcast timing checks (PAT/PMT every 0.5 s, PCR arrival
    /// jitter) don't apply and are skipped; everything else (continuity, PCR, PTS, GOP, A/V offset, PIDs) still does.
    /// </summary>
    public bool Segmented { get; set; }

    private Pid GetPid(int id)
    {
        if (!_pids.TryGetValue(id, out var p))
            _pids[id] = p = new Pid
            {
                Id = id,
                Kind = id switch { 0 => "PAT", 0x1FFF => "null", 1 => "CAT", 0x10 => "NIT", 0x11 => "SDT", 0x12 => "EIT", 0x14 => "TDT", _ => "" }
            };
        return p;
    }

    private void Packet(byte[] b, int o)
    {
        Packets++;
        if (!_inSync && ++_syncState >= 5) _inSync = true;   // sync acquired after 5 good packets
        double now = Now;
        bool tei = (b[o + 1] & 0x80) != 0;
        bool pusi = (b[o + 1] & 0x40) != 0;
        int pid = ((b[o + 1] & 0x1F) << 8) | b[o + 2];
        int afc = (b[o + 3] >> 4) & 3;
        int cc = b[o + 3] & 0x0F;
        if (tei) TeiErrors++;
        var p = GetPid(pid);
        p.Packets++; p.Bytes += 188; p.IntervalBytes += 188; p.LastSeen = now;
        if (pid == _videoPid) _videoBytesInterval += 188;

        // continuity counter (only for packets with payload; one duplicate allowed)
        bool hasPayload = (afc & 1) != 0;
        bool discontinuity = false;
        int payloadStart = o + 4;
        if ((afc & 2) != 0)
        {
            int afLen = b[o + 4];
            payloadStart = o + 5 + afLen;
            if (afLen > 0)
            {
                byte flags = b[o + 5];
                discontinuity = (flags & 0x80) != 0;
                bool rai = (flags & 0x40) != 0;
                bool pcrFlag = (flags & 0x10) != 0;
                // keyframe times on the stream clock (PCR), so GOP length is right for files and bursty links too
                if (rai && pid == _videoPid && _lastPcr >= 0) { _keyframes.Enqueue(_lastPcr / 27_000_000.0); while (_keyframes.Count > 30) _keyframes.Dequeue(); }
                if (pcrFlag && afLen >= 7 && pid == _pcrPid)
                {
                    long baseVal = ((long)b[o + 6] << 25) | ((long)b[o + 7] << 17) | ((long)b[o + 8] << 9) | ((long)b[o + 9] << 1) | ((long)b[o + 10] >> 7);
                    int ext = ((b[o + 10] & 1) << 8) | b[o + 11];
                    long pcr = baseVal * 300 + ext;              // 27 MHz
                    // ETR 290 2.3a: PCR repetition measured on the stream clock (max 40 ms between PCRs)
                    if (_lastPcr >= 0 && pcr > _lastPcr && pcr - _lastPcr > 27_000_000L * 40 / 1000 && pcr - _lastPcr <= 27_000_000L) PcrRepErrors++;
                    if (_lastPcr >= 0 && !discontinuity && (pcr < _lastPcr || pcr - _lastPcr > 27_000_000L)) { PcrDiscont++; _pcrWin.Clear(); }
                    _lastPcr = pcr; _lastPcrArrival = now;
                    _pcrWin.Enqueue((now, pcr / 27_000_000.0));
                    while (_pcrWin.Count > 0 && now - _pcrWin.Peek().arrival > 5) _pcrWin.Dequeue();
                }
            }
        }
        if (hasPayload && pid != 0x1FFF)
        {
            if (p.LastCc >= 0 && !discontinuity)
            {
                int expect = (p.LastCc + 1) & 0x0F;
                if (cc == p.LastCc && !p.DupSeen) p.DupSeen = true;          // allowed duplicate
                else if (cc != expect) { CcErrors++; p.DupSeen = false; }
                else p.DupSeen = false;
            }
            p.LastCc = cc;
        }
        if (discontinuity && pid == _videoPid) _videoDisc = true;
        if (!hasPayload || payloadStart >= o + 188) return;

        if (pid == 0 && pusi) ParsePat(b, payloadStart, o + 188, now);
        else if (_pmtPids.Contains(pid) && pusi) ParsePmt(b, payloadStart, o + 188, now);
        else if (pusi && (pid == _videoPid || pid == _audioPid)) ParsePts(b, payloadStart, o + 188, pid, now);
    }

    private static uint Crc32Mpeg(byte[] b, int start, int len)
    {
        uint crc = 0xFFFFFFFF;
        for (int i = start; i < start + len; i++)
        {
            crc ^= (uint)b[i] << 24;
            for (int k = 0; k < 8; k++) crc = (crc & 0x80000000) != 0 ? (crc << 1) ^ 0x04C11DB7 : crc << 1;
        }
        return crc;
    }

    private bool SectionOk(byte[] b, int s, int end, out int secLen)
    {
        secLen = ((b[s + 1] & 0x0F) << 8) | b[s + 2];
        if (s + 3 + secLen > end) return false;           // spans packets: skip CRC check
        if (Crc32Mpeg(b, s, 3 + secLen) != 0) { CrcErrors++; return false; }
        return true;
    }

    /// <summary>Stream time in seconds from the last PCR, or arrival time when the stream has no PCR yet.</summary>
    private double StreamTime(double now) => _lastPcr >= 0 ? _lastPcr / 27_000_000.0 : now;

    private void ParsePat(byte[] b, int s, int end, double now)
    {
        s += 1 + b[s];                        // pointer field
        if (s + 8 > end || b[s] != 0x00) { PatErrors++; return; }
        // ETR 290 1.3a: PAT at least every 0.5 s. Measured on the stream clock (PCR) when there is one, so a pause in
        // delivery (a slow HLS segment, FFmpeg catching up) isn't mistaken for a missing PAT. Gaps over 10 s are
        // clock resets, not errors.
        double t = StreamTime(now);
        if (!Segmented && _lastPat >= 0 && t - _lastPat > 0.5 && t - _lastPat < 10) PatErrors++;
        _lastPat = t; _lastPatWall = now;
        if (!SectionOk(b, s, end, out int secLen)) return;
        int loopEnd = s + 3 + secLen - 4;
        for (int i = s + 8; i + 4 <= loopEnd; i += 4)
        {
            int prog = (b[i] << 8) | b[i + 1];
            int pmt = ((b[i + 2] & 0x1F) << 8) | b[i + 3];
            if (prog != 0) { _pmtPids.Add(pmt); GetPid(pmt).Kind = "PMT"; }
        }
    }

    private void ParsePmt(byte[] b, int s, int end, double now)
    {
        s += 1 + b[s];
        if (s + 12 > end || b[s] != 0x02) { PmtErrors++; return; }
        double t = StreamTime(now);
        if (!Segmented && _lastPmt >= 0 && t - _lastPmt > 0.5 && t - _lastPmt < 10) PmtErrors++;
        _lastPmt = t;
        if (!SectionOk(b, s, end, out int secLen)) return;
        _pcrPid = ((b[s + 8] & 0x1F) << 8) | b[s + 9];
        int progInfoLen = ((b[s + 10] & 0x0F) << 8) | b[s + 11];
        int i = s + 12 + progInfoLen, loopEnd = s + 3 + secLen - 4;
        while (i + 5 <= loopEnd)
        {
            int type = b[i];
            int epid = ((b[i + 1] & 0x1F) << 8) | b[i + 2];
            int esInfo = ((b[i + 3] & 0x0F) << 8) | b[i + 4];
            var p = GetPid(epid);
            (p.Kind, p.Codec) = type switch
            {
                0x01 => ("video", "MPEG-1 video"), 0x02 => ("video", "MPEG-2 video"), 0x1B => ("video", "H.264"), 0x24 => ("video", "HEVC"),
                0x33 => ("video", "VVC"), 0x03 => ("audio", "MPEG-1 audio"), 0x04 => ("audio", "MPEG-2 audio"), 0x0F => ("audio", "AAC"),
                0x11 => ("audio", "AAC-LATM"), 0x81 => ("audio", "AC-3"), 0x87 => ("audio", "E-AC-3"),
                0x06 => (HasDescriptor(b, i + 5, esInfo, 0x6A) ? "audio" : HasDescriptor(b, i + 5, esInfo, 0x7A) ? "audio" : "data",
                         HasDescriptor(b, i + 5, esInfo, 0x6A) ? "AC-3" : HasDescriptor(b, i + 5, esInfo, 0x7A) ? "E-AC-3" :
                         HasDescriptor(b, i + 5, esInfo, 0x59) ? "DVB subtitles" : "private data"),
                0x15 => ("data", "ID3 metadata"), 0x86 => ("data", "SCTE-35"),
                _ => ("data", $"type 0x{type:X2}")
            };
            if (p.Kind == "video" && _videoPid < 0) _videoPid = epid;
            if (p.Kind == "audio" && _audioPid < 0) _audioPid = epid;
            i += 5 + esInfo;
        }
    }

    private static bool HasDescriptor(byte[] b, int s, int len, int tag)
    {
        for (int i = s; i + 2 <= s + len; i += 2 + b[i + 1]) if (b[i] == tag) return true;
        return false;
    }

    private void ParsePts(byte[] b, int s, int end, int pid, double now)
    {
        if (s + 14 > end || b[s] != 0 || b[s + 1] != 0 || b[s + 2] != 1) return;
        if ((b[s + 7] & 0x80) == 0) return;   // no PTS
        int q = s + 9;
        long pts = ((long)(b[q] & 0x0E) << 29) | ((long)b[q + 1] << 22) | ((long)(b[q + 2] & 0xFE) << 14) | ((long)b[q + 3] << 7) | ((long)b[q + 4] >> 1);
        if (pid == _videoPid)
        {
            // timestamp jump: video PTS going back more than 0.5 s (B-frame reordering stays well under that) or forward
            // more than 3 s, without the stream flagging a discontinuity. Players stall or skip on these.
            if (_lastVideoPts >= 0 && !_videoDisc)
            {
                long d = pts - _lastVideoPts;
                if (d > (1L << 32)) d -= 1L << 33; else if (d < -(1L << 32)) d += 1L << 33;
                if (d < -45_000 || d > 270_000) PtsJumps++;
            }
            _videoDisc = false;
            _lastVideoPts = pts; _lastVideoPtsAt = now;
        }
        else { _lastAudioPts = pts; _lastAudioPtsAt = now; }
    }

    /// <summary>Per-second summary (call ~1/s). Also evaluates time-based errors.</summary>
    public object Snapshot()
    {
        lock (_lock)
        {
            double now = Now;
            // PID error: an elementary stream announced in the PMT not seen for 5 s
            foreach (var p in _pids.Values)
                if ((p.Kind == "video" || p.Kind == "audio") && p.Packets > 0 && now - p.LastSeen > (Segmented ? 30 : 5)) { PidErrors++; p.LastSeen = now; }   // HLS: segments can be 10 s apart
            // forget PIDs not seen for a minute that aren't announced streams (corrupt packets create random PIDs,
            // which would otherwise pile up and be serialised every second for hours)
            foreach (var stale in _pids.Values.Where(p => p.Kind is not ("video" or "audio" or "PAT" or "PMT") && now - p.LastSeen > 60).Select(p => p.Id).ToList())
                _pids.Remove(stale);
            // PAT absent for over a second while the stream itself moved on (not just paused)
            if (!Segmented && _lastPatWall >= 0 && now - _lastPatWall > 1.0 && StreamTime(now) - _lastPat > 1.0) { PatErrors++; _lastPatWall = now; _lastPat = StreamTime(now); }

            // PCR arrival jitter: residual of arrival vs PCR after removing the linear trend (last 5 s)
            double? pcrJitterMs = null;
            if (_pcrWin.Count >= 10 && !Segmented)
            {
                var a = _pcrWin.ToArray();
                double mx = a.Average(x => x.pcr), my = a.Average(x => x.arrival);
                double sxx = a.Sum(x => (x.pcr - mx) * (x.pcr - mx)), sxy = a.Sum(x => (x.pcr - mx) * (x.arrival - my));
                double slope = sxx > 0 ? sxy / sxx : 1;
                var res = a.Select(x => x.arrival - (my + slope * (x.pcr - mx))).ToArray();
                pcrJitterMs = (res.Max() - res.Min()) * 1000;
            }

            var pids = new List<object>();
            double total = 0, nullRate = 0;
            foreach (var p in _pids.Values.OrderBy(x => x.Id))
            {
                double mbps = p.IntervalBytes * 8 / 1e6;
                p.RateWin.Enqueue(mbps); while (p.RateWin.Count > 5) p.RateWin.Dequeue();
                double avg = p.RateWin.Average();
                total += mbps;
                if (p.Id == 0x1FFF) nullRate = mbps;
                p.IntervalBytes = 0;
                pids.Add(new { pid = p.Id, kind = p.Kind == "" ? "unknown" : p.Kind, codec = p.Codec, mbps = Math.Round(avg, 3) });
            }
            double videoMbps = _videoBytesInterval * 8 / 1e6; _videoBytesInterval = 0;
            _videoRateWin.Enqueue(videoMbps); while (_videoRateWin.Count > 30) _videoRateWin.Dequeue();
            double vMean = _videoRateWin.Count > 0 ? _videoRateWin.Average() : 0;
            double vCv = vMean > 0.01 && _videoRateWin.Count >= 10 ? Math.Sqrt(_videoRateWin.Average(x => (x - vMean) * (x - vMean))) / vMean : -1;

            double? gop = null;
            if (_keyframes.Count >= 3)
            {
                var k = _keyframes.ToArray();
                gop = (k[^1] - k[0]) / (k.Length - 1);
            }
            double? avOffsetMs = null;
            if (_lastVideoPts >= 0 && _lastAudioPts >= 0 && Math.Abs(_lastVideoPtsAt - _lastAudioPtsAt) < 2)
            {
                long d = _lastAudioPts - _lastVideoPts;
                if (d > (1L << 32)) d -= 1L << 33; else if (d < -(1L << 32)) d += 1L << 33;
                avOffsetMs = d / 90.0 - (_lastAudioPtsAt - _lastVideoPtsAt) * 1000;   // compensate arrival time difference
            }
            return new
            {
                packets = Packets, syncLoss = SyncLoss, syncByteErrors = SyncByteErrors, patErrors = PatErrors, ccErrors = CcErrors, pmtErrors = PmtErrors,
                pidErrors = PidErrors, teiErrors = TeiErrors, crcErrors = CrcErrors, pcrRepErrors = PcrRepErrors, pcrDiscont = PcrDiscont, ptsJumps = PtsJumps,
                pcrJitterMs = pcrJitterMs.HasValue ? Math.Round(pcrJitterMs.Value, 1) : (double?)null,
                totalMbps = Math.Round(total, 3), nullPct = total > 0 ? Math.Round(100 * nullRate / total, 1) : 0,
                gopSeconds = gop.HasValue ? Math.Round(gop.Value, 2) : (double?)null,
                videoCv = vCv >= 0 ? Math.Round(vCv, 3) : (double?)null,
                avOffsetMs = avOffsetMs.HasValue ? Math.Round(avOffsetMs.Value) : (double?)null,
                hasPat = _lastPat >= 0, hasPmt = _lastPmt >= 0, pcrPid = _pcrPid, videoPid = _videoPid, audioPid = _audioPid,
                pids
            };
        }
    }
}

/// <summary>
/// Keeps the last N seconds of TS so an alert can save a clip of what led up to it. Add() runs on the stream's own
/// thread (the SRT receiver or FFmpeg's output pump), so it must never wait for the disk: clips are written by a
/// background thread from a snapshot of the buffer plus a queue of what arrives during the following seconds.
/// (Writing on the stream thread blocked it for the whole 20 MB write: SRT lost packets, HLS stalled, and the
/// resulting alerts saved more clips.)
/// </summary>
public sealed class TsRing
{
    private readonly Queue<(double t, byte[] data)> _chunks = new();
    private readonly double _seconds;
    private readonly Stopwatch _clock = Stopwatch.StartNew();
    private readonly object _lock = new();
    private long _bytes;

    private sealed class ClipJob
    {
        public string Path;
        public byte[][] Past;
        public double Until;
        public readonly System.Collections.Concurrent.BlockingCollection<byte[]> After = new(20000);
        public volatile bool Overflow;
    }
    private readonly List<ClipJob> _jobs = new();

    public TsRing(double seconds = 30) { _seconds = seconds; }

    public void Add(byte[] buf, int len)
    {
        if (_seconds <= 0) return;   // ring disabled (Multiview tiles never save clips)
        var copy = new byte[len];
        Buffer.BlockCopy(buf, 0, copy, 0, len);
        AddOwned(copy);
    }
    /// <summary>Adds a chunk the caller won't modify again (no extra copy).</summary>
    public void AddOwned(byte[] copy)
    {
        if (_seconds <= 0) return;
        int len = copy.Length;
        double now = _clock.Elapsed.TotalSeconds;
        lock (_lock)
        {
            _chunks.Enqueue((now, copy)); _bytes += len;
            while (_chunks.Count > 0 && (now - _chunks.Peek().t > _seconds || _bytes > 200_000_000))
                _bytes -= _chunks.Dequeue().data.Length;
            for (int i = _jobs.Count - 1; i >= 0; i--)
            {
                var j = _jobs[i];
                if (now >= j.Until) { j.After.CompleteAdding(); _jobs.RemoveAt(i); continue; }
                if (!j.After.TryAdd(copy)) j.Overflow = true;   // never block the stream for a clip
            }
        }
    }

    /// <summary>Saves the buffered past plus the next <paramref name="afterSeconds"/> to a .ts file, in the background.</summary>
    public string SaveClip(string path, double afterSeconds = 10)
    {
        var job = new ClipJob { Path = path };
        lock (_lock)
        {
            job.Past = _chunks.Select(c => c.data).ToArray();   // references only: cheap
            job.Until = _clock.Elapsed.TotalSeconds + afterSeconds;
            _jobs.Add(job);
        }
        var t = new Thread(() => WriteClip(job)) { IsBackground = true, Name = "clip writer", Priority = ThreadPriority.BelowNormal };
        t.Start();
        return path;
    }

    /// <summary>Stops collecting for open clips (stream stopped); what was received is still written.</summary>
    public void Close()
    {
        lock (_lock) { foreach (var j in _jobs) j.After.CompleteAdding(); _jobs.Clear(); }
    }

    private static void WriteClip(ClipJob job)
    {
        try
        {
            using var fs = new FileStream(job.Path, FileMode.Create, FileAccess.Write, FileShare.Read, 1 << 20);
            foreach (var d in job.Past) fs.Write(d, 0, d.Length);
            job.Past = null;
            foreach (var d in job.After.GetConsumingEnumerable()) fs.Write(d, 0, d.Length);
        }
        catch (Exception ex) { try { Diagnostics.Write("clip write failed: " + ex.Message); } catch { } }
    }
}
