using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Win32;

namespace StreamScope;

// =====================================================================================================
// Registration: a 30-day trial, then an email-bound registration code from streamingidiot.com
// (the SI License Manager WordPress plugin). C# port of silicense.py — the code format must stay identical:
//
//   data    = [1, tier, uint16 big-endian days since 2020-01-01 UTC (0 = never expires)]
//   message = "SILM1|" + product slug + "|" + email (trimmed, ASCII-lowercased) + "|" + data
//   code    = base32(data + Ed25519 signature), no padding, in dash-separated groups of 5
//
// The app holds only the PUBLIC key, so it can prove a code is genuine for that email offline but can't make one.
// =====================================================================================================

public static class License
{
    public const string ProductSlug = "streamscope";                                       // = product slug in WordPress
    public const string PublicKey = "/vIubaSf4s5Ub2XtUTgae/lWdjx2ADPvCinX6z5yCRg=";      // SI Licenses > Settings & Keys
    public const string ServerUrl = "https://streamingidiot.com/";                         // online revoke check, requests, lost codes
    public const string RegisterPageUrl = "https://streamingidiot.com/register-your-software/";
    public const int TrialDays = 30;
    public const string Vendor = "StreamingIdiot";
    public static readonly Dictionary<int, string> Tiers = new() { [1] = "Standard", [2] = "Pro" };

    private static LicenseManager _current;
    public static LicenseManager Current => _current ??= new LicenseManager(ProductSlug, PublicKey, ServerUrl, TrialDays, Vendor, Tiers);
}

public sealed record LicenseStatus(string State, bool Allowed, int DaysLeft, string Email, int Tier, string TierName, long Expires, string Message)
{
    /// <summary>"licensed" | "trial" | "trial_expired" | "license_expired"</summary>
    public bool Licensed => State == "licensed";
}

public sealed class LicenseManager
{
    public const long Epoch = 1577836800, Day = 86400;
    public string Slug { get; }
    public string ServerUrl { get; }
    public int TrialDays { get; }
    public Dictionary<int, string> Tiers { get; }
    public int RecheckDays { get; set; } = 14;
    private readonly byte[] _pub;
    private readonly LicenseStore _store;
    private readonly object _lock = new();
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(8) };

    public LicenseManager(string slug, string publicKeyB64, string serverUrl, int trialDays, string vendor, Dictionary<int, string> tiers)
    {
        Slug = LicenseCode.NormalizeSlug(slug);
        _pub = Convert.FromBase64String(publicKeyB64);
        if (_pub.Length != 32) throw new ArgumentException("Public key must be 32 bytes (base64).");
        ServerUrl = string.IsNullOrEmpty(serverUrl) ? "" : serverUrl.TrimEnd('/') + "/";
        TrialDays = trialDays;
        Tiers = tiers ?? new();
        _store = new LicenseStore(vendor, Slug);
    }

    public string TierName(int tier) => Tiers.TryGetValue(tier, out var n) ? n : tier > 0 ? $"Edition {tier}" : "";

    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    private static long L(JsonObject r, string k) { try { return r[k] is JsonValue v ? v.GetValue<long>() : 0; } catch { return 0; } }
    private static string S(JsonObject r, string k) { try { return r[k] is JsonValue v ? v.GetValue<string>() : ""; } catch { return ""; } }
    private static bool B(JsonObject r, string k) { try { return r[k] is JsonValue v && v.GetValue<bool>(); } catch { return false; } }

    private (long now, JsonObject rec) NowAndRecord()
    {
        var (rec, tampered) = _store.Load();
        long now = Now, eff = now;
        bool changed = false;
        if (L(rec, "first_run") == 0) { rec["first_run"] = now; changed = true; }
        long last = L(rec, "last_seen");
        if (last != 0 && now < last - Day) { rec["rolled_back"] = true; changed = true; eff = last; }   // clock set back > 1 day
        else if (now > last) { rec["last_seen"] = now; changed = true; }
        if (tampered) { rec["tampered"] = true; changed = true; }
        if (changed) _store.Save(rec);
        return (eff, rec);
    }

    public LicenseStatus Status()
    {
        long now; JsonObject rec;
        lock (_lock) (now, rec) = NowAndRecord();
        string email = S(rec, "email"), code = S(rec, "code");
        if (email != "" && code != "" && !B(rec, "revoked"))
        {
            var info = LicenseCode.Verify(_pub, Slug, email, code);
            if (info != null)
            {
                var (tier, exp) = info.Value;
                string tn = TierName(tier);
                if (exp != 0 && now >= exp + Day)
                    return new("license_expired", false, 0, email, tier, tn, exp, "Your license has expired. Renew to keep using all features.");
                int left = exp == 0 ? -1 : (int)Math.Max(0, (exp + Day - now) / Day);
                string msg = $"Registered to {email}" + (tn != "" ? $" — {tn}" : "")
                             + (exp != 0 ? $" (until {DateTimeOffset.FromUnixTimeSeconds(exp):yyyy-MM-dd})" : "");
                return new("licensed", true, left, email, tier, tn, exp, msg);
            }
        }
        if (B(rec, "tampered") || B(rec, "rolled_back"))
            return new("trial_expired", false, 0, "", 0, "", 0, "The trial has ended. Please register to continue.");
        long used = Math.Max(0, now - L(rec, "first_run"));
        int daysLeft = TrialDays - (int)(used / Day);
        if (daysLeft > 0)
            return new("trial", true, daysLeft, "", 0, "", 0, $"Trial: {daysLeft} day{(daysLeft != 1 ? "s" : "")} left. Register to keep using it.");
        return new("trial_expired", false, 0, "", 0, "", 0,
            TrialDays == 30 ? "The 30-day trial has ended. Please register to continue." : "The trial has ended. Please register to continue.");
    }

    /// <summary>Check and store a code. Works offline; a reachable server can refuse a revoked code.</summary>
    public async Task<(bool ok, string message)> ActivateAsync(string email, string code, bool online = true)
    {
        email = LicenseCode.NormalizeEmail(email);
        var info = LicenseCode.Verify(_pub, Slug, email, code);
        if (info == null)
            return (false, "That code doesn't match this email address. Use the exact email the code was sent to, and copy the whole code.");
        if (info.Value.expires != 0 && Now >= info.Value.expires + Day)
            return (false, "That code has expired. Renew your license to get a new one.");
        if (online && ServerUrl != "")
        {
            var res = await PostAsync("silm/v1/activate", new JsonObject { ["product"] = Slug, ["email"] = email, ["key"] = LicenseCode.Clean(code) });
            if (res != null && res["valid"] is JsonValue v && v.TryGetValue(out bool valid) && !valid)
            {
                string reason = (string)res["reason"] ?? "";
                if (reason == "revoked") return (false, "That code has been revoked.");
                if (reason == "expired") return (false, "That code has expired.");
            }
        }
        lock (_lock)
        {
            var (rec, _) = _store.Load();
            rec["email"] = email;
            rec["code"] = LicenseCode.Format(LicenseCode.Clean(code));
            rec["checked"] = Now;
            rec.Remove("revoked"); rec.Remove("tampered"); rec.Remove("rolled_back");
            if (L(rec, "first_run") == 0) rec["first_run"] = Now;
            _store.Save(rec);
        }
        return (true, "Thank you for registering!");
    }

    public void Deactivate()
    {
        lock (_lock)
        {
            var (rec, _) = _store.Load();
            rec.Remove("email"); rec.Remove("code"); rec.Remove("checked"); rec.Remove("revoked");
            _store.Save(rec);
        }
    }

    /// <summary>Every RecheckDays, quietly ask the server whether the stored code was revoked. Never blocks or fails offline.</summary>
    public void RecheckInBackground()
    {
        if (ServerUrl == "") return;
        JsonObject rec;
        lock (_lock) (rec, _) = _store.Load();
        string code = S(rec, "code"), email = S(rec, "email");
        if (code == "" || Now - L(rec, "checked") < RecheckDays * Day) return;
        _ = Task.Run(async () =>
        {
            var res = await PostAsync("silm/v1/activate", new JsonObject { ["product"] = Slug, ["email"] = email, ["key"] = LicenseCode.Clean(code) });
            if (res == null) return;
            lock (_lock)
            {
                var (r, _) = _store.Load();
                if (S(r, "code") != code) return;
                r["checked"] = Now;
                if (res["valid"] is JsonValue v && v.TryGetValue(out bool valid) && !valid && (string)res["reason"] == "revoked") r["revoked"] = true;
                _store.Save(r);
            }
        });
    }

    public async Task<(bool ok, string message)> RequestLicenseAsync(string name, string email, string message)
    {
        var res = await PostAsync("silm/v1/request", new JsonObject { ["product"] = Slug, ["name"] = name, ["email"] = email, ["message"] = message ?? "" });
        if (res == null) return (false, "Couldn't reach the license server. Check your internet connection, or use the registration page instead.");
        return (res["ok"] is JsonValue v && v.TryGetValue(out bool ok) && ok, (string)res["message"] ?? "");
    }

    public async Task<(bool ok, string message)> ResendCodesAsync(string email)
    {
        var res = await PostAsync("silm/v1/resend", new JsonObject { ["product"] = Slug, ["email"] = email });
        if (res == null) return (false, "Couldn't reach the license server. Check your internet connection, or use the registration page instead.");
        return (res["ok"] is JsonValue v && v.TryGetValue(out bool ok) && ok, (string)res["message"] ?? "");
    }

    /// <summary>JSON POST; the decoded body (also for 4xx answers), or null when offline or the answer isn't JSON (e.g. a Cloudflare challenge).</summary>
    private async Task<JsonObject> PostAsync(string path, JsonObject data)
    {
        if (ServerUrl == "") return null;
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, ServerUrl + "wp-json/" + path)
            { Content = new StringContent(data.ToJsonString(), Encoding.UTF8, "application/json") };
            req.Headers.UserAgent.ParseAdd("silicense-cs/1.0");
            using var resp = await Http.SendAsync(req).ConfigureAwait(false);
            string body = await resp.Content.ReadAsStringAsync().ConfigureAwait(false);
            return JsonNode.Parse(string.IsNullOrWhiteSpace(body) ? "{}" : body) as JsonObject;
        }
        catch { return null; }
    }
}

/// <summary>Code format helpers (normalisation, base32, checking).</summary>
public static class LicenseCode
{
    private const string Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

    private static string AsciiLower(string s)
    {
        var sb = new StringBuilder(s.Length);
        foreach (char c in s) sb.Append(c >= 'A' && c <= 'Z' ? (char)(c + 32) : c);
        return sb.ToString();
    }

    public static string NormalizeEmail(string email) => AsciiLower((email ?? "").Trim(' ', '\t', '\n', '\r', '\0', '\x0b'));

    public static string NormalizeSlug(string slug)
    {
        var sb = new StringBuilder();
        foreach (char c in AsciiLower((slug ?? "").Trim()))
            if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-') sb.Append(c);
        return sb.ToString();
    }

    public static string Clean(string code)
    {
        var sb = new StringBuilder();
        foreach (char ch in code ?? "")
        {
            if (" \t\r\n-_".IndexOf(ch) >= 0) continue;
            char c = char.ToUpperInvariant(ch);
            sb.Append(c == '0' ? 'O' : c == '1' ? 'I' : c == '8' ? 'B' : c);
        }
        return sb.ToString();
    }

    public static string Format(string b32)
    {
        var parts = new List<string>();
        for (int i = 0; i < b32.Length; i += 5) parts.Add(b32.Substring(i, Math.Min(5, b32.Length - i)));
        return string.Join("-", parts);
    }

    private static byte[] Base32Decode(string s)
    {
        var outp = new List<byte>(s.Length * 5 / 8);
        int buf = 0, bits = 0;
        foreach (char ch in s)
        {
            int v = Alphabet.IndexOf(ch);
            if (v < 0) return null;
            buf = (buf << 5) | v; bits += 5;
            if (bits >= 8) { bits -= 8; outp.Add((byte)((buf >> bits) & 255)); }
            buf &= (1 << bits) - 1;
        }
        return outp.ToArray();
    }

    public static byte[] Message(string slug, string email, byte[] data)
    {
        var head = Encoding.UTF8.GetBytes("SILM1|" + NormalizeSlug(slug) + "|" + NormalizeEmail(email) + "|");
        var m = new byte[head.Length + data.Length];
        head.CopyTo(m, 0); data.CopyTo(m, head.Length);
        return m;
    }

    /// <summary>(tier, expires unix time or 0) if the code is genuine for this email + product; doesn't check expiry.</summary>
    public static (int tier, long expires)? Verify(byte[] publicKey, string slug, string email, string code)
    {
        string c = Clean(code);
        if (c.Length == 0 || c.Length > 200) return null;
        var raw = Base32Decode(c);
        if (raw == null || raw.Length != 68) return null;
        var data = raw[..4];
        var sig = raw[4..];
        if (data[0] != 1) return null;
        if (!Ed25519.Verify(publicKey, Message(slug, email, data), sig)) return null;
        int days = (data[2] << 8) | data[3];
        return (data[1], days == 0 ? 0 : LicenseManager.Epoch + days * LicenseManager.Day);
    }
}

/// <summary>Ed25519 signature check (RFC 8032), plain BigInteger arithmetic. Verify only.</summary>
public static class Ed25519
{
    private static readonly BigInteger P = BigInteger.Pow(2, 255) - 19;
    private static readonly BigInteger Q = BigInteger.Pow(2, 252) + BigInteger.Parse("27742317777372353535851937790883648493");
    private static readonly BigInteger D = Mod(-121665 * Inv(121666));
    private static readonly BigInteger SqrtM1 = BigInteger.ModPow(2, (P - 1) / 4, P);
    private static readonly BigInteger[] G;

    static Ed25519()
    {
        BigInteger gy = Mod(4 * Inv(5));
        BigInteger gx = RecoverX(gy, 0).Value;
        G = new[] { gx, gy, BigInteger.One, Mod(gx * gy) };
    }

    private static BigInteger Mod(BigInteger x) { var r = x % P; return r.Sign < 0 ? r + P : r; }
    private static BigInteger Inv(BigInteger x) => BigInteger.ModPow(Mod(x), P - 2, P);

    private static BigInteger[] Add(BigInteger[] a, BigInteger[] b)
    {
        BigInteger A = Mod((a[1] - a[0]) * (b[1] - b[0]));
        BigInteger B = Mod((a[1] + a[0]) * (b[1] + b[0]));
        BigInteger C = Mod(2 * a[3] * b[3] * D);
        BigInteger Dd = Mod(2 * a[2] * b[2]);
        BigInteger E = B - A, F = Dd - C, Gg = Dd + C, H = B + A;
        return new[] { Mod(E * F), Mod(Gg * H), Mod(F * Gg), Mod(E * H) };
    }

    private static BigInteger[] Mul(BigInteger s, BigInteger[] pt)
    {
        var q = new[] { BigInteger.Zero, BigInteger.One, BigInteger.One, BigInteger.Zero };
        while (s.Sign > 0)
        {
            if (!s.IsEven) q = Add(q, pt);
            pt = Add(pt, pt);
            s >>= 1;
        }
        return q;
    }

    private static bool Eq(BigInteger[] a, BigInteger[] b) =>
        Mod(a[0] * b[2] - b[0] * a[2]).IsZero && Mod(a[1] * b[2] - b[1] * a[2]).IsZero;

    private static BigInteger? RecoverX(BigInteger y, int sign)
    {
        if (y >= P) return null;
        BigInteger x2 = Mod((y * y - 1) * Inv(D * y * y + 1));
        if (x2.IsZero) return sign != 0 ? null : BigInteger.Zero;
        BigInteger x = BigInteger.ModPow(x2, (P + 3) / 8, P);
        if (!Mod(x * x - x2).IsZero) x = Mod(x * SqrtM1);
        if (!Mod(x * x - x2).IsZero) return null;
        if ((int)(x & 1) != sign) x = P - x;
        return x;
    }

    private static BigInteger LE(ReadOnlySpan<byte> b) => new(b, isUnsigned: true, isBigEndian: false);

    private static BigInteger[] Decompress(ReadOnlySpan<byte> b)
    {
        if (b.Length != 32) return null;
        BigInteger y = LE(b);
        int sign = (int)(y >> 255);
        y &= (BigInteger.One << 255) - 1;
        var x = RecoverX(y, sign);
        return x == null ? null : new[] { x.Value, y, BigInteger.One, Mod(x.Value * y) };
    }

    public static bool Verify(byte[] publicKey, byte[] msg, byte[] sig)
    {
        if (publicKey == null || sig == null || publicKey.Length != 32 || sig.Length != 64) return false;
        var A = Decompress(publicKey);
        var R = Decompress(sig.AsSpan(0, 32));
        if (A == null || R == null) return false;
        BigInteger s = LE(sig.AsSpan(32, 32));
        if (s >= Q) return false;
        var hin = new byte[32 + 32 + msg.Length];
        Buffer.BlockCopy(sig, 0, hin, 0, 32);
        Buffer.BlockCopy(publicKey, 0, hin, 32, 32);
        Buffer.BlockCopy(msg, 0, hin, 64, msg.Length);
        BigInteger h = LE(SHA512.HashData(hin)) % Q;
        return Eq(Mul(s, G), Add(R, Mul(h, A)));
    }
}

/// <summary>The trial/registration record, kept in the registry and in a hidden file, sealed with a machine-specific HMAC.</summary>
internal sealed class LicenseStore
{
    private readonly byte[] _key;
    private readonly string _file, _regPath, _regName;

    public LicenseStore(string vendor, string slug)
    {
        _key = SHA256.HashData(Encoding.UTF8.GetBytes($"silm|{vendor}|{slug}|{MachineId()}"));
        string tag = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"{vendor}/{slug}")))[..16].ToLowerInvariant();
        string baseDir = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        _file = Path.Combine(baseDir, vendor, $".{tag}.dat");
        _regPath = $@"Software\{vendor}\Licensing";
        _regName = tag;
    }

    private static string MachineId()
    {
        try
        {
            using var k = RegistryKey.OpenBaseKey(RegistryHive.LocalMachine, RegistryView.Registry64).OpenSubKey(@"SOFTWARE\Microsoft\Cryptography");
            if (k?.GetValue("MachineGuid") is string g && g != "") return g;
        }
        catch { }
        return Environment.MachineName;
    }

    private string Seal(JsonObject rec)
    {
        string body = rec.ToJsonString();
        string mac = Convert.ToHexString(HMACSHA256.HashData(_key, Encoding.UTF8.GetBytes(body))).ToLowerInvariant();
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(new JsonObject { ["b"] = body, ["m"] = mac }.ToJsonString()));
    }

    /// <summary>null = nothing stored, false = tampered, else the record.</summary>
    private (JsonObject rec, bool tampered) Open(string blob)
    {
        if (string.IsNullOrEmpty(blob)) return (null, false);
        try
        {
            var env = JsonNode.Parse(Encoding.UTF8.GetString(Convert.FromBase64String(blob)));
            string body = (string)env["b"], mac = (string)env["m"];
            string want = Convert.ToHexString(HMACSHA256.HashData(_key, Encoding.UTF8.GetBytes(body))).ToLowerInvariant();
            if (!CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(want), Encoding.ASCII.GetBytes(mac ?? ""))) return (null, true);
            return (JsonNode.Parse(body) as JsonObject, false);
        }
        catch { return (null, true); }
    }

    private string ReadReg()
    {
        try { using var k = Registry.CurrentUser.OpenSubKey(_regPath); return k?.GetValue(_regName) as string; }
        catch { return null; }
    }

    private string ReadFile()
    {
        try { return File.Exists(_file) ? File.ReadAllText(_file).Trim() : null; }
        catch { return null; }
    }

    public (JsonObject rec, bool tampered) Load()
    {
        var a = Open(ReadReg());
        var b = Open(ReadFile());
        bool tampered = a.tampered || b.tampered;
        var good = new[] { a.rec, b.rec }.Where(r => r != null).ToList();
        if (good.Count == 0) return (new JsonObject(), tampered);
        var rec = (JsonObject)good[0].DeepClone();
        foreach (var r in good.Skip(1))
            foreach (var kv in r)
            {
                // the earliest first run and latest last-seen win, so deleting one copy doesn't help
                if (kv.Key == "first_run" || kv.Key == "last_seen")
                {
                    long mine = rec[kv.Key] is JsonValue mv && mv.TryGetValue(out long x) ? x : 0;
                    long theirs = kv.Value is JsonValue tv && tv.TryGetValue(out long y) ? y : 0;
                    long pick = mine == 0 ? theirs : theirs == 0 ? mine : kv.Key == "first_run" ? Math.Min(mine, theirs) : Math.Max(mine, theirs);
                    rec[kv.Key] = pick;
                }
                else if (!rec.ContainsKey(kv.Key)) rec[kv.Key] = kv.Value?.DeepClone();
            }
        return (rec, tampered);
    }

    public void Save(JsonObject rec)
    {
        string blob = Seal(rec);
        try { using var k = Registry.CurrentUser.CreateSubKey(_regPath); k.SetValue(_regName, blob, RegistryValueKind.String); } catch { }
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_file));
            string tmp = _file + ".tmp";
            File.WriteAllText(tmp, blob);
            File.Move(tmp, _file, overwrite: true);
            File.SetAttributes(_file, FileAttributes.Hidden);
        }
        catch { }
    }
}
