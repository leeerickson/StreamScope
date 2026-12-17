namespace StreamScope;

/// <summary>
/// Live PSNR estimate without the original: reads the quantiser (QP) the encoder chose for each picture straight from the
/// video's own headers and turns it into an expected PSNR. Only slice headers are read, never the picture data, so it
/// costs almost nothing. Supports H.264, HEVC (H.265) and MPEG-2 video in MPEG-TS; other codecs report no estimate.
///
/// It uses the slice QP (the picture's base quantiser) of the P pictures; see EstimatePsnr for why. The estimate is an
/// expectation from typical content, not a measurement: very simple pictures
/// measure higher than this and very detailed or grainy ones lower. It is most useful for following one feed over time.
///
/// Feed it TS bytes (any chunking) with <see cref="FeedTs"/> and read <see cref="Summary"/> about once a second.
/// Thread-safe. Does nothing while <see cref="Enabled"/> is false (set from Options in the page).
/// </summary>
public sealed class QpProbe
{
    /// <summary>Turned on and off from the page (Options › Performance › PSNR estimate).</summary>
    public static volatile bool Enabled;

    /// <summary>Set when this probe can't see the original video (e.g. the app re-encodes it for playback).</summary>
    public volatile string Unavailable;

    private readonly object _lock = new();

    // ------------------------------------------------------------------ minimal TS demux (first video stream)
    private readonly byte[] _carry = new byte[188];
    private int _carryLen;
    private int _pmtPid = -1, _vPid = -1, _streamType = -1;
    private string _codec = "";
    private long _pesPts = -1;

    public void FeedTs(byte[] buf, int len)
    {
        if (!Enabled) return;
        lock (_lock)
        {
            int i = 0;
            if (_carryLen > 0)
            {
                int take = Math.Min(188 - _carryLen, len);
                Array.Copy(buf, 0, _carry, _carryLen, take);
                _carryLen += take; i = take;
                if (_carryLen < 188) return;
                if (_carry[0] == 0x47) Packet(_carry, 0);
                _carryLen = 0;
            }
            while (i + 188 <= len)
            {
                if (buf[i] != 0x47) { int n = Array.IndexOf(buf, (byte)0x47, i + 1, len - i - 1); if (n < 0) return; i = n; continue; }
                Packet(buf, i);
                i += 188;
            }
            if (i < len) { Array.Copy(buf, i, _carry, 0, len - i); _carryLen = len - i; }
        }
    }

    private void Packet(byte[] b, int o)
    {
        bool pusi = (b[o + 1] & 0x40) != 0;
        int pid = ((b[o + 1] & 0x1F) << 8) | b[o + 2];
        int afc = (b[o + 3] >> 4) & 3;
        if ((afc & 1) == 0) return;
        int s = o + 4;
        if ((afc & 2) != 0) s += 1 + b[o + 4];
        int end = o + 188;
        if (s >= end) return;
        if (pid == 0 && pusi) { ParsePat(b, s + 1 + b[s], end); return; }
        if (pid == _pmtPid && pusi) { ParsePmt(b, s + 1 + b[s], end); return; }
        if (pid != _vPid || _es == null) return;
        if (pusi)
        {
            // PES header: 00 00 01 sid len(2) flags(2) hdrlen; the PTS (if any) follows
            if (s + 9 > end || b[s] != 0 || b[s + 1] != 0 || b[s + 2] != 1) { _es.Break(); return; }
            int hl = b[s + 8];
            if ((b[s + 7] & 0x80) != 0 && s + 14 <= end)
            {
                int q = s + 9;
                _pesPts = ((long)(b[q] & 0x0E) << 29) | ((long)b[q + 1] << 22) | ((long)(b[q + 2] & 0xFE) << 14) | ((long)b[q + 3] << 7) | ((long)b[q + 4] >> 1);
            }
            s += 9 + hl;
            if (s >= end) return;
        }
        _es.Feed(b, s, end, _pesPts);
    }

    private void ParsePat(byte[] b, int s, int end)
    {
        if (s + 12 > end || b[s] != 0) return;
        int secLen = ((b[s + 1] & 0x0F) << 8) | b[s + 2], loopEnd = Math.Min(end, s + 3 + secLen - 4);
        for (int i = s + 8; i + 4 <= loopEnd; i += 4)
        {
            int prog = (b[i] << 8) | b[i + 1];
            if (prog != 0) { _pmtPid = ((b[i + 2] & 0x1F) << 8) | b[i + 3]; return; }
        }
    }

    private void ParsePmt(byte[] b, int s, int end)
    {
        if (s + 12 > end || b[s] != 0x02) return;
        int secLen = ((b[s + 1] & 0x0F) << 8) | b[s + 2];
        int progInfo = ((b[s + 10] & 0x0F) << 8) | b[s + 11];
        int i = s + 12 + progInfo, loopEnd = Math.Min(end, s + 3 + secLen - 4);
        while (i + 5 <= loopEnd)
        {
            int type = b[i], epid = ((b[i + 1] & 0x1F) << 8) | b[i + 2], esInfo = ((b[i + 3] & 0x0F) << 8) | b[i + 4];
            if (type is 0x01 or 0x02 or 0x1B or 0x24 or 0x33 or 0x10 or 0x51 or 0xD1 or 0xEA)
            {
                if (epid != _vPid || type != _streamType)
                {
                    _vPid = epid; _streamType = type;
                    (_codec, _es) = type switch
                    {
                        0x1B => ("H.264", new H264().Bind(this)),
                        0x24 => ("HEVC", new Hevc().Bind(this)),
                        0x01 or 0x02 => ("MPEG-2", new Mpeg2().Bind(this)),
                        0x33 => ("VVC", null), 0x10 => ("MPEG-4 part 2", null), 0x51 => ("AV1", null), _ => ($"type 0x{type:X2}", null)
                    };
                    _pics.Clear();
                }
                return;
            }
            i += 5 + esInfo;
        }
    }

    // ------------------------------------------------------------------ pictures and the estimate
    private EsParser _es;
    private readonly Queue<Pic> _pics = new();     // last ~2 s of stream time
    private long _total;

    internal readonly record struct Pic(long Pts, char Type, double Qp, double Psnr);
    internal Action<Pic> PicAdded;   // tests

    /// <summary>
    /// Expected PSNR (dB, luma, 8-bit scale) for pictures coded at this QP (H.264/HEVC scale).
    /// H.264: fitted against FFmpeg's measured PSNR for 115 encodes (x264 at fixed QP, CRF and bitrate targets, five kinds
    /// of content), RMSE 4.6 dB on that deliberately mixed set, mostly from the content (the estimate runs low for computer
    /// graphics and high for grain and fine text). It also matches published reference-encoder results (QP 22 ≈ 41 dB …
    /// QP 37 ≈ 32 dB).
    /// HEVC and MPEG-2: the H.264 line moved by how much lower each codec measures at the same QP on the same clips
    /// (tools/psnr-calibrate.sh: x265 median 1.5 dB lower, FFmpeg's MPEG-2 encoder 3.1 dB lower after Mpeg2ToQp). An
    /// earlier separate fit per codec put HEVC about 2 dB above H.264, the wrong way round. Rerun the script on real
    /// clips to refine these.
    /// The P-picture QP is used: encoders often code B-pictures with a low slice QP and raise it block by block, so their
    /// slice QP understates their real quantiser.
    /// QP is relative to the sample range (QpBdOffset), so it means roughly the same at every bit depth, but the lines were
    /// only calibrated on 8-bit SDR; the page says so for 10-bit and HDR streams.
    /// </summary>
    internal static double EstimatePsnr(string codec, double qp) => Math.Clamp(codec switch
    {
        "HEVC" => 52.8 - 0.595 * qp,
        "MPEG-2" => 51.2 - 0.595 * qp,
        _ => 54.3 - 0.595 * qp
    }, 15, 60);

    /// <summary>Typical error of the estimate (dB), shown as ± in the page.</summary>
    internal const double TypicalErrorDb = 4;

    // picture height and bit depth from the newest sequence header, for the page's caveats
    private int _height, _bitDepth = 8;
    private void SetFormat(int height, int bitDepth) { if (height > 0) _height = height; if (bitDepth >= 8) _bitDepth = bitDepth; }

    /// <summary>MPEG-2 quantiser_scale (1–112) as the H.264-style QP with roughly the same step size.</summary>
    internal static double Mpeg2ToQp(double q) => 6 * Math.Log2(Math.Max(1, q) / 0.625);

    private void AddPic(long pts, char type, double qp)
    {
        double psnr = type == 'B' ? double.NaN : EstimatePsnr(_codec, _codec == "MPEG-2" ? Mpeg2ToQp(qp) : qp);
        var pic = new Pic(pts, type, qp, psnr);
        PicAdded?.Invoke(pic);
        _pics.Enqueue(pic);
        _total++;
        // keep 2 s of stream time (pictures can arrive in bursts, e.g. HLS segments); fall back to a count if no PTS
        while (_pics.Count > 0 && (_pics.Count > 600 || (pts >= 0 && _pics.Peek().Pts >= 0 && Dist(pts, _pics.Peek().Pts) > 180_000))) _pics.Dequeue();
    }
    private static long Dist(long a, long b) { long d = a - b; if (d < 0) d += 1L << 33; return d >= 1L << 32 ? 0 : d; }

    /// <summary>Summary for the page, or null while off / nothing seen.</summary>
    public object Summary()
    {
        if (!Enabled) return null;
        lock (_lock)
        {
            if (Unavailable != null) return new { codec = _codec, unavailable = Unavailable };
            if (_vPid < 0) return null;
            if (_es == null) return new { codec = _codec, unavailable = "unsupported" };
            if (_pics.Count == 0) return new { codec = _codec, frames = _total };
            double qs = 0; int n = 0; double qi = 0, qpp = 0, qb = 0; int ni = 0, np = 0, nb = 0;
            double minPsnr = 99;
            foreach (var p in _pics)
            {
                qs += p.Qp; n++;
                if (!double.IsNaN(p.Psnr)) minPsnr = Math.Min(minPsnr, p.Psnr);
                if (p.Type == 'I') { qi += p.Qp; ni++; } else if (p.Type == 'B') { qb += p.Qp; nb++; } else { qpp += p.Qp; np++; }
            }
            // the estimate follows the P pictures (or I, for intra-only streams); see EstimatePsnr
            double anchor = np > 0 ? qpp / np : ni > 0 ? qi / ni : qs / n;
            double est = EstimatePsnr(_codec, _codec == "MPEG-2" ? Mpeg2ToQp(anchor) : anchor);
            if (minPsnr > est) minPsnr = est;
            static double? R(double v, int n, int d = 1) => n > 0 ? Math.Round(v / n, d) : null;
            return new
            {
                codec = _codec, frames = _total, n,
                psnr = Math.Round(est, 1), psnrMin = Math.Round(minPsnr, 1), err = TypicalErrorDb,
                height = _height > 0 ? _height : (int?)null, bitDepth = _bitDepth,
                qp = R(qs, n), qpI = R(qi, ni), qpP = R(qpp, np), qpB = R(qb, nb),
                scale = _codec == "MPEG-2" ? "quantiser" : "QP"
            };
        }
    }

    // ------------------------------------------------------------------ elementary stream: NAL / start-code scanning
    private abstract class EsParser
    {
        protected QpProbe Owner;
        private readonly byte[] _cap = new byte[1024];
        private int _capLen, _zeros;
        private long _nalLen = -1;     // -1: no unit open yet
        private long _unitPts = -1;
        protected long CurPts;

        public void Break() { _capLen = 0; _nalLen = -1; _zeros = 0; }

        public void Feed(byte[] b, int s, int end, long pts)
        {
            CurPts = pts;
            for (int i = s; i < end; i++)
            {
                byte x = b[i];
                if (x == 1 && _zeros >= 2)
                {
                    if (_nalLen >= 0)
                    {
                        int z = Math.Min(_zeros, _capLen);
                        Unit(_cap, _capLen - z, _nalLen - _zeros, _unitPts);
                    }
                    _capLen = 0; _nalLen = 0; _zeros = 0; _unitPts = pts;
                    continue;
                }
                _zeros = x == 0 ? _zeros + 1 : 0;
                if (_nalLen >= 0) { _nalLen++; if (_capLen < _cap.Length) _cap[_capLen++] = x; }
            }
        }

        /// <summary>One unit (after its start code): the first bytes captured, its full length, and the PTS of its PES.</summary>
        protected abstract void Unit(byte[] d, int len, long fullLen, long pts);

        // current picture, built from its slices (QP weighted by slice size)
        private double _qw, _w; private bool _anyB, _allI, _open; private long _pts = -1;
        protected void PicStart(long pts) { PicEnd(); _open = true; _qw = 0; _w = 0; _anyB = false; _allI = true; _pts = pts; }
        protected void PicSlice(double qp, char type, long size)
        {
            if (!_open) PicStart(CurPts);
            double w = Math.Max(1, size); _qw += qp * w; _w += w;
            _anyB |= type == 'B'; _allI &= type == 'I';   // a picture is I only if every slice is
        }
        protected void PicEnd()
        {
            if (_open && _w > 0) Owner.AddPic(_pts, _allI ? 'I' : _anyB ? 'B' : 'P', _qw / _w);
            _open = false;
        }
        public EsParser Bind(QpProbe o) { Owner = o; return this; }
    }

    /// <summary>Bit reader over a header with emulation-prevention bytes removed.</summary>
    private ref struct Bits
    {
        private readonly Span<byte> _d; private readonly int _n; private int _p;
        public Bits(Span<byte> rbsp, int n) { _d = rbsp; _n = n; _p = 0; }
        public bool Ok => _p <= _n * 8;
        public int Pos => _p;
        public uint U(int k)
        {
            uint v = 0;
            for (int i = 0; i < k; i++, _p++) { int byteI = _p >> 3; int bit = byteI < _n ? (_d[byteI] >> (7 - (_p & 7))) & 1 : 0; v = (v << 1) | (uint)bit; }
            return v;
        }
        public bool F() => U(1) == 1;
        public uint Ue()
        {
            int lz = 0;
            while (U(1) == 0) { if (++lz > 31 || _p > _n * 8) { _p = _n * 8 + 1; return 0; } }
            return lz == 0 ? 0 : (uint)((1L << lz) - 1 + U(lz));
        }
        public int Se() { uint k = Ue(); return (k & 1) != 0 ? (int)((k + 1) / 2) : -(int)(k / 2); }
        public void Skip(int k) => _p += k;
    }

    /// <summary>Copies a header into RBSP form (drops 00 00 03 emulation-prevention bytes).</summary>
    private static int Rbsp(byte[] src, int start, int len, Span<byte> dst)
    {
        int n = 0, z = 0;
        for (int i = start; i < len && n < dst.Length; i++)
        {
            byte x = src[i];
            if (z >= 2 && x == 3) { z = 0; continue; }
            z = x == 0 ? z + 1 : 0;
            dst[n++] = x;
        }
        return n;
    }

    private static int CeilLog2(int v) { int k = 0; while ((1 << k) < v) k++; return k; }

    // ------------------------------------------------------------------ H.264
    private sealed class H264 : EsParser
    {
        private sealed class Sps { public bool SepColour, FrameMbsOnly, DeltaPocZero; public int ChromaArray = 1, Log2Frame, PocType, Log2Poc, BitDepth = 8; }
        private sealed class Pps { public int Sps, InitQp, L0, L1, WBiIdc; public bool Cabac, BottomPoc, WPred, Redundant, Fmo; }
        private readonly Sps[] _sps = new Sps[32];
        private readonly Pps[] _pps = new Pps[256];

        protected override void Unit(byte[] d, int len, long fullLen, long pts)
        {
            if (len < 2) return;
            int refIdc = (d[0] >> 5) & 3, type = d[0] & 0x1F;
            Span<byte> r = stackalloc byte[1024];
            switch (type)
            {
                case 7: { int n = Rbsp(d, 1, len, r); ParseSps(new Bits(r, n)); break; }
                case 8: { int n = Rbsp(d, 1, len, r); ParsePps(new Bits(r, n)); break; }
                case 9: PicEnd(); break;   // access unit delimiter
                case 1: case 5:
                {
                    int n = Rbsp(d, 1, len, r);
                    Slice(new Bits(r, n), type == 5, refIdc, fullLen, pts);
                    break;
                }
            }
        }

        private void ParseSps(Bits b)
        {
            int profile = (int)b.U(8); b.Skip(16);
            int id = (int)b.Ue(); if (id > 31) return;
            var s = new Sps();
            if (profile is 100 or 110 or 122 or 244 or 44 or 83 or 86 or 118 or 128 or 138 or 139 or 134 or 135)
            {
                int cf = (int)b.Ue();
                if (cf == 3) s.SepColour = b.F();
                s.ChromaArray = s.SepColour ? 0 : cf;
                s.BitDepth = (int)b.Ue() + 8; b.Ue(); b.Skip(1);
                if (b.F())
                    for (int i = 0; i < (cf != 3 ? 8 : 12); i++)
                        if (b.F())
                        {
                            int size = i < 6 ? 16 : 64, last = 8, next = 8;
                            for (int j = 0; j < size; j++) { if (next != 0) next = (last + b.Se() + 256) % 256; last = next == 0 ? last : next; }
                        }
            }
            s.Log2Frame = (int)b.Ue() + 4;
            s.PocType = (int)b.Ue();
            if (s.PocType == 0) s.Log2Poc = (int)b.Ue() + 4;
            else if (s.PocType == 1)
            {
                s.DeltaPocZero = b.F(); b.Se(); b.Se();
                uint c = b.Ue(); for (uint i = 0; i < c && i < 256; i++) b.Se();
            }
            b.Ue(); b.Skip(1); b.Ue(); int hMap = (int)b.Ue() + 1;
            s.FrameMbsOnly = b.F();
            if (b.Ok) { _sps[id] = s; Owner.SetFormat(hMap * 16 * (s.FrameMbsOnly ? 1 : 2), s.BitDepth); }
        }

        private void ParsePps(Bits b)
        {
            int id = (int)b.Ue(); if (id > 255) return;
            var p = new Pps { Sps = (int)b.Ue() };
            p.Cabac = b.F(); p.BottomPoc = b.F();
            if (b.Ue() > 0) { p.Fmo = true; _pps[id] = p; return; }   // slice groups (Baseline FMO): not followed
            p.L0 = (int)b.Ue() + 1; p.L1 = (int)b.Ue() + 1;
            p.WPred = b.F(); p.WBiIdc = (int)b.U(2);
            p.InitQp = 26 + b.Se();
            b.Se(); b.Se(); b.Skip(2);   // pic_init_qs, chroma_qp_index_offset, deblocking control, constrained intra
            p.Redundant = b.F();
            if (b.Ok) _pps[id] = p;
        }

        private void Slice(Bits b, bool idr, int refIdc, long size, long pts)
        {
            uint firstMb = b.Ue();
            int st = (int)(b.Ue() % 5);   // 0 P, 1 B, 2 I, 3 SP, 4 SI
            int ppsId = (int)b.Ue(); if (ppsId > 255) return;
            var p = _pps[ppsId]; if (p == null || p.Fmo) return;
            var s = _sps[p.Sps]; if (s == null) return;
            if (firstMb == 0) PicStart(pts);
            if (s.SepColour) b.Skip(2);
            b.Skip(s.Log2Frame);
            bool field = false;
            if (!s.FrameMbsOnly) { field = b.F(); if (field) b.Skip(1); }
            if (idr) b.Ue();
            if (s.PocType == 0) { b.Skip(s.Log2Poc); if (p.BottomPoc && !field) b.Se(); }
            if (s.PocType == 1 && !s.DeltaPocZero) { b.Se(); if (p.BottomPoc && !field) b.Se(); }
            if (p.Redundant) b.Ue();
            bool isB = st == 1, isP = st == 0 || st == 3, isI = st == 2 || st == 4;
            if (isB) b.Skip(1);
            int l0 = p.L0, l1 = p.L1;
            if (isP || isB) { if (b.F()) { l0 = (int)b.Ue() + 1; if (isB) l1 = (int)b.Ue() + 1; } }
            if (!isI)
            {
                for (int list = 0; list < (isB ? 2 : 1); list++)
                    if (b.F())
                        for (int k = 0; k < 64; k++) { uint idc = b.Ue(); if (idc == 3) break; b.Ue(); }
            }
            if ((p.WPred && isP) || (p.WBiIdc == 1 && isB))
            {
                b.Ue(); if (s.ChromaArray != 0) b.Ue();
                for (int list = 0; list < (isB ? 2 : 1); list++)
                    for (int i = 0; i < (list == 0 ? l0 : l1); i++)
                    {
                        if (b.F()) { b.Se(); b.Se(); }
                        if (s.ChromaArray != 0 && b.F()) { b.Se(); b.Se(); b.Se(); b.Se(); }
                    }
            }
            if (refIdc != 0)
            {
                if (idr) b.Skip(2);
                else if (b.F())
                    for (int k = 0; k < 64; k++)
                    {
                        uint op = b.Ue(); if (op == 0) break;
                        if (op is 1 or 3) b.Ue();
                        if (op == 2) b.Ue();
                        if (op is 3 or 6) b.Ue();
                        if (op == 4) b.Ue();
                    }
            }
            if (p.Cabac && !isI) b.Ue();
            int qp = p.InitQp + b.Se();
            if (!b.Ok || qp < -12 || qp > 51) return;
            PicSlice(qp, isI ? 'I' : isB ? 'B' : 'P', size);
        }
    }

    // ------------------------------------------------------------------ HEVC
    private sealed class Hevc : EsParser
    {
        private sealed class Rps { public int[] S0 = Array.Empty<int>(), S1 = Array.Empty<int>(); public bool[] U0 = Array.Empty<bool>(), U1 = Array.Empty<bool>(); }
        private sealed class Sps
        {
            public int ChromaArray, Log2Poc, PicCtbs, NumLtSps; public bool SepColour, Lt, Tmvp, Sao;
            public Rps[] Sets = Array.Empty<Rps>(); public bool[] LtUsed = Array.Empty<bool>();
        }
        private sealed class Pps { public int Sps, InitQp, L0, L1, ExtraBits; public bool DepSlices, OutputFlag, CabacInit, WPred, WBi, ListsMod; }
        private readonly Sps[] _sps = new Sps[16];
        private readonly Pps[] _pps = new Pps[64];

        protected override void Unit(byte[] d, int len, long fullLen, long pts)
        {
            if (len < 3) return;
            int type = (d[0] >> 1) & 0x3F, layer = ((d[0] & 1) << 5) | (d[1] >> 3);
            if (layer != 0) return;
            Span<byte> r = stackalloc byte[1024];
            if (type == 33) { int n = Rbsp(d, 2, len, r); ParseSps(new Bits(r, n)); }
            else if (type == 34) { int n = Rbsp(d, 2, len, r); ParsePps(new Bits(r, n)); }
            else if (type == 35) PicEnd();
            else if (type <= 9 || (type >= 16 && type <= 21)) { int n = Rbsp(d, 2, len, r); Slice(new Bits(r, n), type, fullLen, pts); }
        }

        private static void ScalingList(ref Bits b)
        {
            for (int size = 0; size < 4; size++)
                for (int m = 0; m < 6; m += size == 3 ? 3 : 1)
                {
                    if (!b.F()) b.Ue();
                    else
                    {
                        int coefs = Math.Min(64, 1 << (4 + (size << 1)));
                        if (size > 1) b.Se();
                        for (int i = 0; i < coefs; i++) b.Se();
                    }
                }
        }

        private static Rps StRps(ref Bits b, int idx, Rps[] sets, bool inSlice)
        {
            var r = new Rps();
            if (idx != 0 && b.F())
            {
                int delta = inSlice ? (int)b.Ue() + 1 : 1;
                if (idx - delta < 0) return r;
                var rf = sets[idx - delta];
                bool sign = b.F(); int deltaRps = (sign ? -1 : 1) * ((int)b.Ue() + 1);
                int nRef = rf.S0.Length + rf.S1.Length;
                var used = new bool[nRef + 1]; var use = new bool[nRef + 1];
                for (int j = 0; j <= nRef; j++) { used[j] = b.F(); use[j] = used[j] || b.F(); }
                // reference set order: S0 then S1, then the reference picture itself (index nRef)
                var s0 = new List<int>(); var u0 = new List<bool>(); var s1 = new List<int>(); var u1 = new List<bool>();
                int nn = rf.S0.Length;
                for (int j = rf.S1.Length - 1; j >= 0; j--) { int dp = rf.S1[j] + deltaRps; if (dp < 0 && use[nn + j]) { s0.Add(dp); u0.Add(used[nn + j]); } }
                if (deltaRps < 0 && use[nRef]) { s0.Add(deltaRps); u0.Add(used[nRef]); }
                for (int j = 0; j < nn; j++) { int dp = rf.S0[j] + deltaRps; if (dp < 0 && use[j]) { s0.Add(dp); u0.Add(used[j]); } }
                for (int j = nn - 1; j >= 0; j--) { int dp = rf.S0[j] + deltaRps; if (dp > 0 && use[j]) { s1.Add(dp); u1.Add(used[j]); } }
                if (deltaRps > 0 && use[nRef]) { s1.Add(deltaRps); u1.Add(used[nRef]); }
                for (int j = 0; j < rf.S1.Length; j++) { int dp = rf.S1[j] + deltaRps; if (dp > 0 && use[nn + j]) { s1.Add(dp); u1.Add(used[nn + j]); } }
                r.S0 = s0.ToArray(); r.U0 = u0.ToArray(); r.S1 = s1.ToArray(); r.U1 = u1.ToArray();
            }
            else
            {
                int nNeg = (int)Math.Min(b.Ue(), 32u), nPos = (int)Math.Min(b.Ue(), 32u);
                r.S0 = new int[nNeg]; r.U0 = new bool[nNeg]; r.S1 = new int[nPos]; r.U1 = new bool[nPos];
                int prev = 0;
                for (int i = 0; i < nNeg; i++) { prev -= (int)b.Ue() + 1; r.S0[i] = prev; r.U0[i] = b.F(); }
                prev = 0;
                for (int i = 0; i < nPos; i++) { prev += (int)b.Ue() + 1; r.S1[i] = prev; r.U1[i] = b.F(); }
            }
            return r;
        }

        private static void ProfileTierLevel(ref Bits b, int maxSub)
        {
            b.Skip(96);
            var prof = new bool[8]; var lvl = new bool[8];
            for (int i = 0; i < maxSub; i++) { prof[i] = b.F(); lvl[i] = b.F(); }
            if (maxSub > 0) for (int i = maxSub; i < 8; i++) b.Skip(2);
            for (int i = 0; i < maxSub; i++) { if (prof[i]) b.Skip(88); if (lvl[i]) b.Skip(8); }
        }

        private void ParseSps(Bits b)
        {
            b.Skip(4); int maxSub = (int)b.U(3); b.Skip(1);
            ProfileTierLevel(ref b, maxSub);
            int id = (int)b.Ue(); if (id > 15) return;
            var s = new Sps();
            int cf = (int)b.Ue(); if (cf == 3) s.SepColour = b.F();
            s.ChromaArray = s.SepColour ? 0 : cf;
            int w = (int)b.Ue(), h = (int)b.Ue();
            int cropH = 0;
            if (b.F()) { b.Ue(); b.Ue(); cropH = (int)(b.Ue() + b.Ue()) * (cf == 1 ? 2 : 1); }
            int depth = (int)b.Ue() + 8; b.Ue();
            s.Log2Poc = (int)b.Ue() + 4;
            bool subInfo = b.F();
            for (int i = subInfo ? 0 : maxSub; i <= maxSub; i++) { b.Ue(); b.Ue(); b.Ue(); }
            int minCb = (int)b.Ue() + 3, diffCb = (int)b.Ue();
            b.Ue(); b.Ue(); b.Ue(); b.Ue();
            if (b.F() && b.F()) ScalingList(ref b);
            b.Skip(1); s.Sao = b.F();
            if (b.F()) { b.Skip(8); b.Ue(); b.Ue(); b.Skip(1); }
            int nSets = (int)Math.Min(b.Ue(), 64u);
            s.Sets = new Rps[nSets];
            for (int i = 0; i < nSets; i++) { var partial = s.Sets[..i]; s.Sets[i] = StRps(ref b, i, partial, false); }
            s.Lt = b.F();
            if (s.Lt)
            {
                s.NumLtSps = (int)Math.Min(b.Ue(), 32u);
                s.LtUsed = new bool[s.NumLtSps];
                for (int i = 0; i < s.NumLtSps; i++) { b.Skip(s.Log2Poc); s.LtUsed[i] = b.F(); }
            }
            s.Tmvp = b.F();
            int ctb = 1 << (minCb + diffCb);
            s.PicCtbs = ((w + ctb - 1) / ctb) * ((h + ctb - 1) / ctb);
            if (b.Ok) { _sps[id] = s; Owner.SetFormat(h - cropH, depth); }
        }

        private void ParsePps(Bits b)
        {
            int id = (int)b.Ue(); if (id > 63) return;
            var p = new Pps { Sps = (int)b.Ue() };
            p.DepSlices = b.F(); p.OutputFlag = b.F(); p.ExtraBits = (int)b.U(3); b.Skip(1); p.CabacInit = b.F();
            p.L0 = (int)b.Ue() + 1; p.L1 = (int)b.Ue() + 1;
            p.InitQp = 26 + b.Se();
            b.Skip(2);
            if (b.F()) b.Ue();
            b.Se(); b.Se(); b.Skip(1);
            p.WPred = b.F(); p.WBi = b.F(); b.Skip(1);
            bool tiles = b.F(); b.Skip(1);
            if (tiles)
            {
                int cols = (int)b.Ue(), rows = (int)b.Ue();
                if (!b.F()) { for (int i = 0; i < cols; i++) b.Ue(); for (int i = 0; i < rows; i++) b.Ue(); }
                b.Skip(1);
            }
            b.Skip(1);
            if (b.F()) { b.Skip(1); if (!b.F()) { b.Se(); b.Se(); } }
            if (b.F()) ScalingList(ref b);
            p.ListsMod = b.F();
            if (b.Ok) _pps[id] = p;
        }

        private void Slice(Bits b, int nal, long size, long pts)
        {
            bool first = b.F();
            if (nal >= 16 && nal <= 23) b.Skip(1);
            int ppsId = (int)b.Ue(); if (ppsId > 63) return;
            var p = _pps[ppsId]; if (p == null) return;
            var s = _sps[p.Sps]; if (s == null) return;
            if (first) PicStart(pts);
            else
            {
                if (p.DepSlices && b.F()) return;   // dependent slice segment: shares the previous segment's header
                b.Skip(CeilLog2(s.PicCtbs));
            }
            b.Skip(p.ExtraBits);
            int st = (int)b.Ue();   // 0 B, 1 P, 2 I
            if (p.OutputFlag) b.Skip(1);
            if (s.SepColour) b.Skip(2);
            bool tmvp = false; int totalCurr = 0;
            if (nal != 19 && nal != 20)
            {
                b.Skip(s.Log2Poc);
                Rps rps = null;
                if (!b.F()) rps = StRps(ref b, s.Sets.Length, s.Sets, true);
                else if (s.Sets.Length > 0) { int idx = s.Sets.Length > 1 ? (int)b.U(CeilLog2(s.Sets.Length)) : 0; if (idx < s.Sets.Length) rps = s.Sets[idx]; }
                if (rps != null) { foreach (var u in rps.U0) if (u) totalCurr++; foreach (var u in rps.U1) if (u) totalCurr++; }
                if (s.Lt)
                {
                    int nSps = s.NumLtSps > 0 ? (int)b.Ue() : 0, nPics = (int)b.Ue();
                    for (int i = 0; i < nSps + nPics && i < 64; i++)
                    {
                        if (i < nSps) { int idx = s.NumLtSps > 1 ? (int)b.U(CeilLog2(s.NumLtSps)) : 0; if (idx < s.LtUsed.Length && s.LtUsed[idx]) totalCurr++; }
                        else { b.Skip(s.Log2Poc); if (b.F()) totalCurr++; }
                        if (b.F()) b.Ue();
                    }
                }
                if (s.Tmvp) tmvp = b.F();
            }
            if (s.Sao) { b.Skip(1); if (s.ChromaArray != 0) b.Skip(1); }
            if (st == 0 || st == 1)
            {
                bool isB = st == 0;
                int l0 = p.L0, l1 = p.L1;
                if (b.F()) { l0 = (int)b.Ue() + 1; if (isB) l1 = (int)b.Ue() + 1; }
                if (p.ListsMod && totalCurr > 1)
                {
                    int bits = CeilLog2(totalCurr);
                    if (b.F()) b.Skip(bits * l0);
                    if (isB && b.F()) b.Skip(bits * l1);
                }
                if (isB) b.Skip(1);
                if (p.CabacInit) b.Skip(1);
                if (tmvp)
                {
                    bool fromL0 = !isB || b.F();
                    if ((fromL0 && l0 > 1) || (!fromL0 && l1 > 1)) b.Ue();
                }
                if ((p.WPred && !isB) || (p.WBi && isB))
                {
                    b.Ue(); if (s.ChromaArray != 0) b.Se();
                    for (int list = 0; list < (isB ? 2 : 1); list++)
                    {
                        int n = list == 0 ? l0 : l1;
                        var lf = new bool[n]; var cfl = new bool[n];
                        for (int i = 0; i < n; i++) lf[i] = b.F();
                        if (s.ChromaArray != 0) for (int i = 0; i < n; i++) cfl[i] = b.F();
                        for (int i = 0; i < n; i++) { if (lf[i]) { b.Se(); b.Se(); } if (cfl[i]) { b.Se(); b.Se(); b.Se(); b.Se(); } }
                    }
                }
                b.Ue();
            }
            int qp = p.InitQp + b.Se();
            if (!b.Ok || qp < -24 || qp > 51) return;
            PicSlice(qp, st == 2 ? 'I' : st == 0 ? 'B' : 'P', size);
        }
    }

    // ------------------------------------------------------------------ MPEG-2 video
    private sealed class Mpeg2 : EsParser
    {
        private static readonly int[] NonLinear = { 0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 18, 20, 22, 24, 28, 32, 36, 40, 44, 48, 52, 56, 64, 72, 80, 88, 96, 104, 112 };
        private bool _qNonLinear; private char _type = 'P';

        protected override void Unit(byte[] d, int len, long fullLen, long pts)
        {
            if (len < 2) return;
            int code = d[0];
            if (code == 0x00)            // picture header: temporal_reference(10) picture_coding_type(3)
            {
                PicStart(pts);
                int t = (d[2] >> 3) & 7;
                _type = t == 1 ? 'I' : t == 3 ? 'B' : 'P';
                _qNonLinear = false;
            }
            else if (code == 0xB5 && len >= 5 && (d[1] >> 4) == 8)   // picture coding extension: q_scale_type
                _qNonLinear = (d[4] & 0x10) != 0;
            else if (code >= 0x01 && code <= 0xAF)
            {
                int qc = d[1] >> 3;
                if (qc == 0) return;
                PicSlice(_qNonLinear ? NonLinear[qc] : 2 * qc, _type, fullLen);
            }
            else if (code == 0xB3 || code == 0xB8)
            {
                PicEnd();
                if (code == 0xB3 && len >= 4) Owner.SetFormat(((d[2] & 0x0F) << 8) | d[3], 8);   // sequence header: vertical_size
            }
        }
    }
}
