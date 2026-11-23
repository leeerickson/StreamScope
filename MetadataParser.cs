using System.Text;

namespace StreamScope;

/// <summary>
/// Reads broadcast metadata from MPEG-TS: SCTE-35 splice messages (ad breaks, programme boundaries; PMT stream type
/// 0x86) and timed ID3 tags (stream type 0x15, as used by HLS). Each decoded message becomes an <see cref="Item"/>.
/// </summary>
public sealed class MetadataParser
{
    public sealed class Item
    {
        public string Kind { get; set; }      // "scte35" | "id3" | "playlist"
        public string Text { get; set; }      // one-line summary
        public string Detail { get; set; }    // extra fields
        public long? Pts { get; set; }        // 90 kHz, when known
        public double? DurationS { get; set; }
        public bool? AdStart { get; set; }     // true = break / ad start, false = end
        public DateTime Time { get; set; } = DateTime.Now;
    }

    private readonly object _lock = new();
    private readonly List<Item> _out = new();
    private readonly byte[] _carry = new byte[188];
    private int _carryLen;
    private int _pmtPid = -1;
    private readonly HashSet<int> _scte = new(), _id3 = new();
    private readonly Dictionary<int, List<byte>> _buf = new();
    private readonly Dictionary<int, long> _pesPts = new();
    private string _lastId3 = "";
    public int Scte35Count { get; private set; }
    public int Id3Count { get; private set; }
    public bool HasScte35Pid => _scte.Count > 0;
    public bool HasId3Pid => _id3.Count > 0;

    public List<Item> Drain() { lock (_lock) { var l = new List<Item>(_out); _out.Clear(); return l; } }
    public void Add(Item i) { lock (_lock) { _out.Add(i); if (_out.Count > 200) _out.RemoveAt(0); } }

    public void Feed(byte[] buf, int len)
    {
        try
        {
            int i = 0;
            if (_carryLen > 0)
            {
                int n = Math.Min(188 - _carryLen, len);
                Buffer.BlockCopy(buf, 0, _carry, _carryLen, n); _carryLen += n; i = n;
                if (_carryLen < 188) return;
                if (_carry[0] == 0x47) Packet(_carry, 0);
                _carryLen = 0;
            }
            while (i < len)
            {
                if (buf[i] != 0x47) { i++; continue; }
                if (len - i < 188) { Buffer.BlockCopy(buf, i, _carry, 0, len - i); _carryLen = len - i; return; }
                Packet(buf, i); i += 188;
            }
        }
        catch { }
    }

    private void Packet(byte[] b, int o)
    {
        int pid = ((b[o + 1] & 0x1F) << 8) | b[o + 2];
        bool pusi = (b[o + 1] & 0x40) != 0;
        int afc = (b[o + 3] >> 4) & 3;
        if ((afc & 1) == 0) return;
        int p = o + 4 + ((afc & 2) != 0 ? b[o + 4] + 1 : 0), end = o + 188;
        if (p >= end) return;
        if (pid == 0 && pusi) { p += b[p] + 1; if (p + 12 <= end && b[p] == 0) _pmtPid = ((b[p + 10] & 0x1F) << 8) | b[p + 11]; return; }
        if (pid == _pmtPid && pusi) { Pmt(b, p + b[p] + 1, end); return; }

        if (_scte.Contains(pid))
        {
            // PSI section(s); a section may continue over several packets
            if (pusi)
            {
                Flush(pid, isPes: false);
                int start = p + 1 + b[p];
                _buf[pid] = new List<byte>(); for (int k = start; k < end; k++) _buf[pid].Add(b[k]);
            }
            else if (_buf.TryGetValue(pid, out var l)) for (int k = p; k < end; k++) l.Add(b[k]);
            TrySection(pid);
        }
        else if (_id3.Contains(pid))
        {
            if (pusi)
            {
                Flush(pid, isPes: true);
                if (p + 9 > end || b[p] != 0 || b[p + 1] != 0 || b[p + 2] != 1) return;
                int flags = b[p + 7] >> 6;
                _pesPts[pid] = (flags & 2) != 0 ? ReadTs(b, p + 9) : -1;
                int hdr = p + 9 + b[p + 8];
                _buf[pid] = new List<byte>(); for (int k = hdr; k < end; k++) _buf[pid].Add(b[k]);
            }
            else if (_buf.TryGetValue(pid, out var l)) for (int k = p; k < end; k++) l.Add(b[k]);
        }
    }

    private void Pmt(byte[] b, int p, int limit)
    {
        if (p + 12 > limit || b[p] != 0x02) return;
        int end = Math.Min(p + 3 + (((b[p + 1] & 0x0F) << 8) | b[p + 2]) - 4, limit);
        int q = p + 12 + (((b[p + 10] & 0x0F) << 8) | b[p + 11]);
        while (q + 5 <= end)
        {
            int type = b[q], epid = ((b[q + 1] & 0x1F) << 8) | b[q + 2], esLen = ((b[q + 3] & 0x0F) << 8) | b[q + 4];
            if (type == 0x86) _scte.Add(epid);
            else if (type == 0x15) _id3.Add(epid);
            else if (type == 0x06)
                for (int d = q + 5; d + 2 <= q + 5 + esLen && d + 2 <= end; d += 2 + b[d + 1])
                    if (b[d] == 0x05 && b[d + 1] >= 4 && b[d + 2] == 'I' && b[d + 3] == 'D' && b[d + 4] == '3') _id3.Add(epid);   // registration "ID3 "
            q += 5 + esLen;
        }
    }

    private void Flush(int pid, bool isPes)
    {
        if (!_buf.TryGetValue(pid, out var l) || l.Count == 0) return;
        _buf.Remove(pid);
        if (isPes) Id3(l.ToArray(), _pesPts.TryGetValue(pid, out var pts) && pts >= 0 ? pts : null);
    }

    private void TrySection(int pid)
    {
        if (!_buf.TryGetValue(pid, out var l) || l.Count < 3) return;
        if (l[0] != 0xFC) { _buf.Remove(pid); return; }
        int len = ((l[1] & 0x0F) << 8) | l[2];
        if (l.Count < 3 + len) return;
        var sec = l.GetRange(0, 3 + len).ToArray();
        _buf.Remove(pid);
        Scte35(sec);
    }

    private static long ReadTs(byte[] b, int i) =>
        ((long)(b[i] & 0x0E) << 29) | ((long)b[i + 1] << 22) | ((long)(b[i + 2] & 0xFE) << 14) | ((long)b[i + 3] << 7) | ((long)b[i + 4] >> 1);

    // ---------------- SCTE-35 ----------------
    private sealed class Bits
    {
        private readonly byte[] _d; private int _pos;
        public Bits(byte[] d, int byteOffset) { _d = d; _pos = byteOffset * 8; }
        public long Read(int n) { long v = 0; for (int i = 0; i < n; i++) { v = (v << 1) | (long)((_d[_pos >> 3] >> (7 - (_pos & 7))) & 1); _pos++; } return v; }
        public int BytePos => _pos >> 3;
        public void SkipBytes(int n) => _pos += n * 8;
    }

    private static readonly Dictionary<int, string> SegTypes = new()
    {
        [0x00] = "Not indicated", [0x01] = "Content identification", [0x10] = "Program start", [0x11] = "Program end", [0x12] = "Program early termination",
        [0x13] = "Program breakaway", [0x14] = "Program resumption", [0x17] = "Program overlap start", [0x19] = "Program start (in progress)",
        [0x20] = "Chapter start", [0x21] = "Chapter end", [0x22] = "Break start", [0x23] = "Break end", [0x24] = "Opening credit start", [0x25] = "Opening credit end",
        [0x30] = "Provider ad start", [0x31] = "Provider ad end", [0x32] = "Distributor ad start", [0x33] = "Distributor ad end",
        [0x34] = "Provider placement opportunity start", [0x35] = "Provider placement opportunity end",
        [0x36] = "Distributor placement opportunity start", [0x37] = "Distributor placement opportunity end",
        [0x38] = "Provider overlay start", [0x39] = "Provider overlay end", [0x3A] = "Distributor overlay start", [0x3B] = "Distributor overlay end",
        [0x40] = "Unscheduled event start", [0x41] = "Unscheduled event end", [0x50] = "Network start", [0x51] = "Network end"
    };

    /// <summary>Decodes a splice_info_section (also used for base64 SCTE-35 from HLS playlists).</summary>
    public void Scte35(byte[] s, string source = null)
    {
        try
        {
            if (s.Length < 14 || s[0] != 0xFC) return;
            var r = new Bits(s, 3);
            r.Read(8);                       // protocol_version
            bool encrypted = r.Read(1) == 1; r.Read(6);
            long ptsAdj = r.Read(33);
            r.Read(8); r.Read(12);           // cw_index, tier
            int cmdLen = (int)r.Read(12), cmdType = (int)r.Read(8);
            int cmdStart = r.BytePos;
            var item = new Item { Kind = "scte35" };
            var detail = new StringBuilder();
            if (encrypted) { item.Text = "SCTE-35 (encrypted)"; Emit(item); return; }
            switch (cmdType)
            {
                case 0x00: return;           // splice_null: heartbeat, not worth showing
                case 0x05:
                {
                    long id = r.Read(32); bool cancel = r.Read(1) == 1; r.Read(7);
                    if (cancel) { item.Text = $"Splice insert #{id} cancelled"; break; }
                    bool outOfNetwork = r.Read(1) == 1, program = r.Read(1) == 1, hasDur = r.Read(1) == 1, immediate = r.Read(1) == 1; r.Read(4);
                    long? pts = null;
                    if (program && !immediate) pts = SpliceTime(r, ptsAdj);
                    if (!program) { int n = (int)r.Read(8); for (int i = 0; i < n; i++) { r.Read(8); if (!immediate) SpliceTime(r, ptsAdj); } }
                    double? dur = null;
                    if (hasDur) { bool auto = r.Read(1) == 1; r.Read(6); dur = r.Read(33) / 90000.0; detail.Append(auto ? "auto-return " : ""); }
                    item.Pts = pts; item.DurationS = dur; item.AdStart = outOfNetwork;
                    item.Text = outOfNetwork ? $"Ad break starts (splice insert #{id}){(dur.HasValue ? $", {dur:0.#} s" : "")}{(immediate ? ", immediate" : "")}"
                                             : $"Back to programme (splice insert #{id}){(immediate ? ", immediate" : "")}";
                    break;
                }
                case 0x06:
                    item.Pts = SpliceTime(r, ptsAdj);
                    item.Text = "Time signal";
                    break;
                case 0x07: item.Text = "Bandwidth reservation"; break;
                case 0x04: item.Text = "Splice schedule"; break;
                default: item.Text = $"SCTE-35 command 0x{cmdType:X2}"; break;
            }
            // descriptors: segmentation descriptors tell what a time_signal means
            int afterCmd = cmdLen == 0xFFF ? r.BytePos : cmdStart + cmdLen;
            if (afterCmd + 2 <= s.Length - 4)
            {
                int dl = (s[afterCmd] << 8) | s[afterCmd + 1], d = afterCmd + 2, dend = Math.Min(d + dl, s.Length - 4);
                while (d + 2 <= dend)
                {
                    int tag = s[d], len = s[d + 1];
                    if (tag == 0x02 && len >= 9 && d + 2 + len <= dend) Segmentation(s, d + 2, len, item, detail);
                    d += 2 + len;
                }
            }
            item.Detail = (source != null ? source + " · " : "") + detail.ToString().Trim();
            Emit(item);
        }
        catch { }
    }

    private static long? SpliceTime(Bits r, long ptsAdj)
    {
        if (r.Read(1) == 1) { r.Read(6); return (r.Read(33) + ptsAdj) & ((1L << 33) - 1); }
        r.Read(7); return null;
    }

    private static void Segmentation(byte[] s, int p, int len, Item item, StringBuilder detail)
    {
        var r = new Bits(s, p);
        r.Read(32);                                    // "CUEI"
        long id = r.Read(32); bool cancel = r.Read(1) == 1; r.Read(7);
        if (cancel) { detail.Append($"segmentation #{id} cancelled "); return; }
        bool program = r.Read(1) == 1, hasDur = r.Read(1) == 1; r.Read(6);
        if (!program) { int n = (int)r.Read(8); for (int i = 0; i < n; i++) { r.Read(8); r.Read(7); r.Read(33); } }
        double? dur = null;
        if (hasDur) dur = r.Read(40) / 90000.0;
        int upidType = (int)r.Read(8), upidLen = (int)r.Read(8);
        var upid = new byte[upidLen]; for (int i = 0; i < upidLen; i++) upid[i] = (byte)r.Read(8);
        int segType = (int)r.Read(8);
        string name = SegTypes.TryGetValue(segType, out var n2) ? n2 : $"type 0x{segType:X2}";
        item.Text = name + (dur.HasValue ? $", {dur:0.#} s" : "");
        item.DurationS ??= dur;
        if (segType is 0x22 or 0x30 or 0x32 or 0x34 or 0x36 or 0x38 or 0x3A) item.AdStart = true;
        else if (segType is 0x23 or 0x31 or 0x33 or 0x35 or 0x37 or 0x39 or 0x3B) item.AdStart = false;
        string upidText = upidLen == 0 ? "" : upid.All(c => c >= 0x20 && c < 0x7F) ? Encoding.ASCII.GetString(upid) : Convert.ToHexString(upid);
        detail.Append($"segmentation #{id}{(upidText.Length > 0 ? $" upid {upidText}" : "")} ");
    }

    // ---------------- ID3 ----------------
    private void Id3(byte[] d, long? pts)
    {
        try
        {
            int p = 0;
            var frames = new List<string>();
            while (p + 10 <= d.Length && d[p] == 'I' && d[p + 1] == 'D' && d[p + 2] == '3')
            {
                int ver = d[p + 3];
                int size = (d[p + 6] << 21) | (d[p + 7] << 14) | (d[p + 8] << 7) | d[p + 9];
                int q = p + 10, end = Math.Min(d.Length, p + 10 + size);
                while (q + 10 <= end && d[q] != 0)
                {
                    string id = Encoding.ASCII.GetString(d, q, 4);
                    int fs = ver >= 4 ? (d[q + 4] << 21) | (d[q + 5] << 14) | (d[q + 6] << 7) | d[q + 7] : (d[q + 4] << 24) | (d[q + 5] << 16) | (d[q + 6] << 8) | d[q + 7];
                    int b = q + 10;
                    if (fs <= 0 || b + fs > end) break;
                    frames.Add(Frame(id, d, b, fs));
                    q = b + fs;
                }
                p = end;
            }
            if (frames.Count == 0) return;
            string text = string.Join(" · ", frames);
            Id3Count++;
            if (text == _lastId3) return;              // repeated identical tags (e.g. every segment): show once
            _lastId3 = text;
            Emit(new Item { Kind = "id3", Pts = pts, Text = text.Length > 300 ? text[..300] + "…" : text });
        }
        catch { }
    }

    private static string Frame(string id, byte[] d, int b, int len)
    {
        string Txt(int start, int n, int enc)
        {
            if (n <= 0) return "";
            var e = enc switch { 1 => Encoding.Unicode, 2 => Encoding.BigEndianUnicode, 3 => Encoding.UTF8, _ => Encoding.Latin1 };
            if (enc == 1 && n >= 2 && d[start] == 0xFE && d[start + 1] == 0xFF) { e = Encoding.BigEndianUnicode; start += 2; n -= 2; }
            else if (enc == 1 && n >= 2 && d[start] == 0xFF && d[start + 1] == 0xFE) { start += 2; n -= 2; }
            return e.GetString(d, start, n).Replace("\0", " ").Trim();
        }
        if (id == "PRIV")
        {
            int z = Array.IndexOf(d, (byte)0, b, len); if (z < 0) z = b + len;
            string owner = Encoding.Latin1.GetString(d, b, z - b);
            int dl = b + len - z - 1;
            if (owner == "com.apple.streaming.transportStreamTimestamp" && dl == 8)
            {
                long ts = 0; for (int i = 0; i < 8; i++) ts = (ts << 8) | d[z + 1 + i];
                return $"PRIV {owner} = {ts & ((1L << 33) - 1)}";
            }
            if (dl > 0 && dl <= 200)
            {
                bool printable = true; for (int i = 0; i < dl; i++) { byte c = d[z + 1 + i]; if ((c < 0x20 || c > 0x7E) && c != 0) { printable = false; break; } }
                if (printable) return $"PRIV {owner} = {Encoding.ASCII.GetString(d, z + 1, dl).Trim('\0', ' ')}";
            }
            return $"PRIV {owner} ({dl} bytes)";
        }
        if (id == "TXXX" || id == "WXXX")
        {
            int enc = d[b];
            string all = Txt(b + 1, len - 1, enc);
            return $"{id} {all}";
        }
        if (id[0] == 'T') return $"{id} {Txt(b + 1, len - 1, d[b])}";
        if (id[0] == 'W') return $"{id} {Encoding.Latin1.GetString(d, b, len).Trim('\0')}";
        return $"{id} ({len} bytes)";
    }

    private void Emit(Item i)
    {
        if (i.Kind == "scte35") Scte35Count++;
        Add(i);
    }

    /// <summary>HLS playlist cue tags: EXT-X-CUE-OUT/IN, EXT-X-DATERANGE with SCTE35-OUT/IN/CMD, EXT-OATCLS-SCTE35.</summary>
    public void PlaylistTag(string line)
    {
        try
        {
            var item = new Item { Kind = "playlist", Detail = line.Length > 200 ? line[..200] + "…" : line };
            var b64 = System.Text.RegularExpressions.Regex.Match(line, @"(?:#EXT-OATCLS-SCTE35:|CUE=""?)([A-Za-z0-9+/=]{16,})");
            var hex = System.Text.RegularExpressions.Regex.Match(line, @"SCTE35-(?:OUT|IN|CMD)=0x([0-9A-Fa-f]+)");
            if (hex.Success) { Scte35(Convert.FromHexString(hex.Groups[1].Value), "playlist DATERANGE"); return; }
            if (b64.Success) { try { Scte35(Convert.FromBase64String(b64.Groups[1].Value), "playlist"); return; } catch { } }
            if (line.StartsWith("#EXT-X-CUE-OUT-CONT")) return;   // repeated every segment during a break
            if (line.StartsWith("#EXT-X-CUE-OUT"))
            {
                var dm = System.Text.RegularExpressions.Regex.Match(line, @"(?:DURATION=|CUE-OUT:)([\d.]+)");
                item.AdStart = true; item.DurationS = dm.Success ? double.Parse(dm.Groups[1].Value, System.Globalization.CultureInfo.InvariantCulture) : null;
                item.Text = "Ad break starts (playlist CUE-OUT)" + (item.DurationS.HasValue ? $", {item.DurationS:0.#} s" : "");
            }
            else if (line.StartsWith("#EXT-X-CUE-IN")) { item.AdStart = false; item.Text = "Back to programme (playlist CUE-IN)"; }
            else item.Text = "Playlist marker";
            Emit(item);
        }
        catch { }
    }
}
