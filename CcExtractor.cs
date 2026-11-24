namespace StreamScope;

/// <summary>
/// Pulls CEA-608 closed captions (CC1) out of an MPEG-TS stream: H.264 / HEVC SEI "GA94" cc_data (ATSC A/53),
/// put back into display order and decoded to caption text with the presentation time it should appear.
/// Used by the FFmpeg engine, whose browser player (mpegts.js) doesn't read captions embedded in the video.
/// </summary>
public sealed class CcExtractor
{
    public readonly record struct Cue(long Pts, string Text);

    private readonly object _lock = new();
    private readonly List<Cue> _out = new();
    private readonly Cea608 _dec;

    // TS / PES state
    private readonly byte[] _carry = new byte[188];
    private int _carryLen;
    private int _pmtPid = -1, _videoPid = -1, _audioPid = -1;
    private bool _hevc;
    private readonly List<byte> _pes = new();
    private long _pesPts = -1;
    // display-order reordering of per-picture cc data (B-frames send pictures out of order)
    private readonly SortedList<long, byte[]> _reorder = new();

    public long FirstVideoDts { get; private set; } = -1;
    public long FirstAudioDts { get; private set; } = -1;
    /// <summary>mpegts.js puts playback time 0 at the earliest first audio/video DTS.</summary>
    public long Base => FirstVideoDts < 0 ? FirstAudioDts : FirstAudioDts < 0 ? FirstVideoDts : Math.Min(FirstVideoDts, FirstAudioDts);
    public bool HasCaptions { get; private set; }
    public long Pairs { get; private set; }

    public CcExtractor() { _dec = new Cea608((pts, text) => { lock (_lock) { _out.Add(new Cue(pts, text)); if (_out.Count > 500) _out.RemoveAt(0); } }); }

    /// <summary>Caption changes found since the last call.</summary>
    public List<Cue> Drain() { lock (_lock) { var l = new List<Cue>(_out); _out.Clear(); return l; } }

    public void Feed(byte[] buf, int len)
    {
        try
        {
            int i = 0;
            if (_carryLen > 0)
            {
                int need = 188 - _carryLen, n = Math.Min(need, len);
                Buffer.BlockCopy(buf, 0, _carry, _carryLen, n);
                _carryLen += n; i = n;
                if (_carryLen < 188) return;
                if (_carry[0] == 0x47) Packet(_carry, 0);
                _carryLen = 0;
            }
            while (i < len)
            {
                if (buf[i] != 0x47) { i++; continue; }
                if (len - i < 188) { Buffer.BlockCopy(buf, i, _carry, 0, len - i); _carryLen = len - i; return; }
                Packet(buf, i);
                i += 188;
            }
        }
        catch { /* never let caption parsing disturb playback */ }
    }

    private void Packet(byte[] b, int o)
    {
        int pid = ((b[o + 1] & 0x1F) << 8) | b[o + 2];
        bool pusi = (b[o + 1] & 0x40) != 0;
        int afc = (b[o + 3] >> 4) & 3;
        if ((afc & 1) == 0) return;
        int p = o + 4 + ((afc & 2) != 0 ? b[o + 4] + 1 : 0);
        int end = o + 188;
        if (p >= end) return;

        if (pid == 0 && pusi) { p += b[p] + 1; if (b[p] == 0) _pmtPid = ((b[p + 10] & 0x1F) << 8) | b[p + 11]; return; }
        if (pid == _pmtPid && pusi) { ParsePmt(b, p + b[p] + 1); return; }
        if (pid == _audioPid && pusi && FirstAudioDts < 0) { var (pts, dts) = PesTimes(b, p, end); if (pts >= 0) FirstAudioDts = dts >= 0 ? dts : pts; return; }
        if (pid != _videoPid) return;
        if (pusi)
        {
            FlushPes();
            var (pts, dts) = PesTimes(b, p, end);
            _pesPts = pts;
            if (FirstVideoDts < 0 && pts >= 0) FirstVideoDts = dts >= 0 ? dts : pts;
            int hdr = p + 9 + b[p + 8];
            if (hdr < end) _pes.AddRange(new ReadOnlySpan<byte>(b, hdr, end - hdr));   // bulk copy, not byte by byte
        }
        else if (_pesPts >= 0) _pes.AddRange(new ReadOnlySpan<byte>(b, p, end - p));
        if (_pes.Count > 4_000_000) _pes.Clear();
    }

    private void ParsePmt(byte[] b, int p)
    {
        if (b[p] != 0x02) return;
        int secLen = ((b[p + 1] & 0x0F) << 8) | b[p + 2];
        int end = Math.Min(p + 3 + secLen - 4, b.Length);
        int q = p + 12 + (((b[p + 10] & 0x0F) << 8) | b[p + 11]);
        while (q + 5 <= end)
        {
            int type = b[q], epid = ((b[q + 1] & 0x1F) << 8) | b[q + 2], esLen = ((b[q + 3] & 0x0F) << 8) | b[q + 4];
            if ((type == 0x1B || type == 0x24) && _videoPid < 0) { _videoPid = epid; _hevc = type == 0x24; }
            else if ((type == 0x0F || type == 0x11 || type == 0x03 || type == 0x04 || type == 0x81 || type == 0x87 || type == 0x06) && _audioPid < 0) _audioPid = epid;
            q += 5 + esLen;
        }
    }

    private static long ReadTs(byte[] b, int i) =>
        ((long)(b[i] & 0x0E) << 29) | ((long)b[i + 1] << 22) | ((long)(b[i + 2] & 0xFE) << 14) | ((long)b[i + 3] << 7) | ((long)b[i + 4] >> 1);

    private static (long pts, long dts) PesTimes(byte[] b, int p, int end)
    {
        if (p + 14 > end || b[p] != 0 || b[p + 1] != 0 || b[p + 2] != 1) return (-1, -1);
        int flags = b[p + 7] >> 6;
        long pts = (flags & 2) != 0 ? ReadTs(b, p + 9) : -1;
        long dts = flags == 3 && p + 19 <= end ? ReadTs(b, p + 14) : -1;
        return (pts, dts);
    }

    private void FlushPes()
    {
        if (_pesPts < 0 || _pes.Count == 0) { _pes.Clear(); return; }
        var cc = ExtractCc(_pes);
        _pes.Clear();
        if (cc == null) return;
        long key = _pesPts;
        while (_reorder.ContainsKey(key)) key++;
        _reorder.Add(key, cc);
        while (_reorder.Count > 12)            // deeper than any B-frame reordering
        {
            long pts = _reorder.Keys[0]; var data = _reorder.Values[0];
            _reorder.RemoveAt(0);
            for (int i = 0; i + 1 < data.Length; i += 2) { Pairs++; _dec.Pair(pts, data[i], data[i + 1]); }
        }
    }

    /// <summary>CEA-608 field-1 byte pairs from the SEI messages of one access unit (null if none).</summary>
    private byte[] ExtractCc(List<byte> es)
    {
        List<byte> pairs = null;
        int n = es.Count;
        for (int i = 0; i + 4 < n; i++)
        {
            if (es[i] != 0 || es[i + 1] != 0 || es[i + 2] != 1) continue;
            int h = i + 3;
            bool sei = _hevc ? ((es[h] >> 1) & 0x3F) == 39 : (es[h] & 0x1F) == 6;
            if (!sei) continue;
            int start = h + (_hevc ? 2 : 1);
            // NAL payload up to the next start code, without emulation-prevention bytes
            var rb = new List<byte>(64);
            for (int k = start; k < n; k++)
            {
                if (k + 2 < n && es[k] == 0 && es[k + 1] == 0 && (es[k + 2] == 1 || es[k + 2] == 0)) break;
                if (k + 2 < n && es[k] == 0 && es[k + 1] == 0 && es[k + 2] == 3) { rb.Add(0); rb.Add(0); k += 2; continue; }
                rb.Add(es[k]);
            }
            int p = 0;
            while (p + 2 < rb.Count)
            {
                int type = 0, size = 0;
                while (p < rb.Count && rb[p] == 0xFF) { type += 255; p++; }
                if (p >= rb.Count) break; type += rb[p++];
                while (p < rb.Count && rb[p] == 0xFF) { size += 255; p++; }
                if (p >= rb.Count) break; size += rb[p++];
                if (p + size > rb.Count) break;
                // user_data_registered_itu_t_t35: USA (0xB5), ATSC (0x0031), "GA94", cc_data (0x03)
                if (type == 4 && size >= 10 && rb[p] == 0xB5 && rb[p + 1] == 0x00 && rb[p + 2] == 0x31 &&
                    rb[p + 3] == 0x47 && rb[p + 4] == 0x41 && rb[p + 5] == 0x39 && rb[p + 6] == 0x34 && rb[p + 7] == 0x03)
                {
                    int ccCount = rb[p + 8] & 0x1F, d = p + 10;
                    for (int c = 0; c < ccCount && d + 2 < p + size + 1 && d + 2 < rb.Count; c++, d += 3)
                    {
                        bool valid = (rb[d] & 0x04) != 0; int ccType = rb[d] & 0x03;
                        if (valid && ccType == 0) { (pairs ??= new List<byte>()).Add(rb[d + 1]); pairs.Add(rb[d + 2]); }
                    }
                    HasCaptions = true;
                }
                p += size;
                if (p < rb.Count && rb[p] == 0x80) break;   // rbsp trailing bits
            }
        }
        return pairs?.ToArray();
    }

    /// <summary>Minimal CEA-608 decoder for channel CC1: pop-on, roll-up and paint-on captions.</summary>
    private sealed class Cea608
    {
        private const int Rows = 15, Cols = 32;
        private readonly Action<long, string> _emit;
        private char[,] _disp = new char[Rows, Cols], _back = new char[Rows, Cols];
        private int _row = Rows - 1, _col, _rollRows = 3;
        private enum Mode { PopOn, RollUp, PaintOn }
        private Mode _mode = Mode.PopOn;
        private int _chan = 1;
        private byte _lastC1, _lastC2;
        private string _shown = "";
        private bool _dirty; private int _idle;
        private long _changePts;

        public Cea608(Action<long, string> emit) { _emit = emit; Clear(_disp); Clear(_back); }
        private static void Clear(char[,] m) { for (int r = 0; r < Rows; r++) for (int c = 0; c < Cols; c++) m[r, c] = ' '; }
        private char[,] Target => _mode == Mode.PopOn ? _back : _disp;

        public void Pair(long pts, byte a, byte b)
        {
            int c1 = a & 0x7F, c2 = b & 0x7F;
            if (c1 == 0 && c2 == 0)
            {
                // roll-up / paint-on: report a line once it has stopped changing for ~1/3 s
                if (_dirty && ++_idle >= 10) Show(_changePts);
                return;
            }
            if (c1 >= 0x10 && c1 <= 0x1F)
            {
                bool dup = c1 == _lastC1 && c2 == _lastC2;
                _lastC1 = (byte)c1; _lastC2 = (byte)c2;
                if (dup) return;                       // control codes are sent twice
                _chan = (c1 & 0x08) != 0 ? 2 : 1;
                if (_chan != 1) return;
                Control(pts, c1 & 0x17, c2);
                return;
            }
            _lastC1 = _lastC2 = 0;
            if (_chan != 1) return;
            Put(pts, Basic(c1));
            if (c2 >= 0x20) Put(pts, Basic(c2));
        }

        private void Control(long pts, int c1, int c2)
        {
            if ((c1 == 0x14 || c1 == 0x15) && c2 >= 0x20 && c2 <= 0x2F)
            {
                switch (c2)
                {
                    case 0x20: _mode = Mode.PopOn; break;                                       // RCL
                    case 0x21: if (_col > 0) { _col--; Target[_row, _col] = ' '; Touch(pts); } break;   // BS
                    case 0x24: for (int c = _col; c < Cols; c++) Target[_row, c] = ' '; Touch(pts); break; // DER
                    case 0x25: case 0x26: case 0x27:                                             // RU2-4
                        _rollRows = c2 - 0x23;
                        // entering roll-up clears the screen and starts at the bottom row; repeated RU codes only set the depth
                        if (_mode != Mode.RollUp) { Clear(_disp); Clear(_back); Show(pts); _row = Rows - 1; _col = 0; }
                        _mode = Mode.RollUp; break;
                    case 0x29: _mode = Mode.PaintOn; break;                                      // RDC
                    case 0x2C: Clear(_disp); Show(pts); break;                                   // EDM
                    case 0x2D:                                                                   // CR
                        if (_mode == Mode.RollUp)
                        {
                            if (_dirty) Show(_changePts);
                            for (int r = _row - _rollRows + 1; r < _row; r++) if (r >= 0) for (int c = 0; c < Cols; c++) _disp[r, c] = _disp[r + 1, c];
                            for (int c = 0; c < Cols; c++) _disp[_row, c] = ' ';
                            for (int r = 0; r <= _row - _rollRows; r++) for (int c = 0; c < Cols; c++) _disp[r, c] = ' ';
                        }
                        _col = 0; break;
                    case 0x2E: Clear(_back); break;                                              // ENM
                    case 0x2F: (_disp, _back) = (_back, _disp); Show(pts); break;                 // EOC
                }
                return;
            }
            if (c1 == 0x17 && c2 >= 0x21 && c2 <= 0x23) { _col = Math.Min(Cols - 1, _col + c2 - 0x20); return; } // tab offset
            if (c1 == 0x11 && c2 >= 0x30 && c2 <= 0x3F) { Put(pts, Special[c2 - 0x30]); return; }                // special chars
            if ((c1 == 0x12 || c1 == 0x13) && c2 >= 0x20 && c2 <= 0x3F)                                          // extended chars
            {
                if (_col > 0) _col--;
                Put(pts, (c1 == 0x12 ? Ext1 : Ext2)[c2 - 0x20]);
                return;
            }
            if (c1 == 0x11 && c2 >= 0x20 && c2 <= 0x2F) { Put(pts, ' '); return; }                              // mid-row style
            if (c2 >= 0x40 && c2 <= 0x7F)                                                                        // PAC
            {
                int row = PacRow(c1, c2);
                if (row < 0) return;
                if (_mode == Mode.RollUp)
                {
                    if (row != _row)   // move the roll-up window to the new base row
                    {
                        var copy = (char[,])_disp.Clone(); Clear(_disp);
                        for (int k = 0; k < _rollRows; k++)
                        {
                            int from = _row - k, to = row - k;
                            if (from >= 0 && to >= 0) for (int c = 0; c < Cols; c++) _disp[to, c] = copy[from, c];
                        }
                    }
                }
                _row = row;
                _col = (c2 & 0x10) != 0 ? ((c2 & 0x0E) >> 1) * 4 : 0;
            }
        }

        private static int PacRow(int c1, int c2)
        {
            bool second = (c2 & 0x20) != 0;
            return c1 switch
            {
                0x11 => second ? 1 : 0, 0x12 => second ? 3 : 2, 0x15 => second ? 5 : 4, 0x16 => second ? 7 : 6,
                0x17 => second ? 9 : 8, 0x10 => second ? -1 : 10, 0x13 => second ? 12 : 11, 0x14 => second ? 14 : 13, _ => -1
            };
        }

        private void Put(long pts, char ch)
        {
            if (_col >= Cols) _col = Cols - 1;
            Target[_row, _col++] = ch;
            if (_mode != Mode.PopOn) Touch(pts);
        }
        private void Touch(long pts) { if (!_dirty) _changePts = pts; _dirty = true; _idle = 0; }

        private void Show(long pts)
        {
            _dirty = false; _idle = 0;
            var lines = new List<string>();
            for (int r = 0; r < Rows; r++)
            {
                var sb = new System.Text.StringBuilder(Cols);
                for (int c = 0; c < Cols; c++) sb.Append(_disp[r, c]);
                string l = sb.ToString().Trim();
                if (l.Length > 0) lines.Add(l);
            }
            string text = string.Join("\n", lines);
            if (text == _shown) return;
            _shown = text;
            _emit(pts, text);
        }

        private static char Basic(int c) => c switch
        {
            0x2A => 'á', 0x5C => 'é', 0x5E => 'í', 0x5F => 'ó', 0x60 => 'ú', 0x7B => 'ç', 0x7C => '÷', 0x7D => 'Ñ', 0x7E => 'ñ', 0x7F => '█',
            _ => (char)c
        };
        private static readonly char[] Special = "®°½¿™¢£♪à è âêîôû".ToCharArray();
        private static readonly char[] Ext1 = "ÁÉÓÚÜü‘¡*'—©℠•“”ÀÂÇÈÊËëÎÏïÔÙùÛ«»".ToCharArray();
        private static readonly char[] Ext2 = "ÃãÍÌìÒòÕõ{}\\^_|~ÄäÖöß¥¤│ÅåØø┌┐└┘".ToCharArray();
    }
}
