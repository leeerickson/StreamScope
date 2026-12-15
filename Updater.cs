using System.Diagnostics;
using System.Net.Http.Headers;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json.Nodes;

namespace StreamScope;

/// <summary>
/// In-app updates. Looks for a newer version in the GitHub releases of the StreamScope repository (or a custom
/// manifest URL), downloads StreamScope.exe, and installs it only if Windows confirms its Authenticode signature is
/// valid AND it is signed by the same certificate as the running StreamScope.exe (or matches the manifest's SHA-256
/// when the user allowed unsigned updates). The swap happens after StreamScope exits, then it restarts.
/// </summary>
public static class Updater
{
    public const string Repo = "leeerickson/StreamScope";
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromMinutes(10) };

    public sealed class Info
    {
        public string Current { get; set; }
        public string Latest { get; set; }
        public bool Newer { get; set; }
        public string Notes { get; set; }
        public string DownloadUrl { get; set; }
        public long Size { get; set; }
        public string Sha256 { get; set; }
        public string Error { get; set; }
        public string Source { get; set; }
        public string ReleaseUrl { get; set; }
        public string Published { get; set; }
    }

    public static string CurrentVersion => System.Windows.Forms.Application.ProductVersion.Split('+')[0];

    public static async Task<Info> Check(string manifestUrl)
    {
        var info = new Info { Current = CurrentVersion };
        try
        {
            if (!string.IsNullOrWhiteSpace(manifestUrl))
            {
                info.Source = manifestUrl;
                var j = JsonNode.Parse(await Http.GetStringAsync(manifestUrl));
                info.Latest = ((string)j?["version"] ?? "").TrimStart('v');
                info.DownloadUrl = (string)j?["url"];
                info.Notes = (string)j?["notes"];
                info.Sha256 = (string)j?["sha256"];
                info.Size = (long?)j?["size"] ?? 0;
            }
            else
            {
                info.Source = "GitHub releases (" + Repo + ")";
                var req = new HttpRequestMessage(HttpMethod.Get, $"https://api.github.com/repos/{Repo}/releases/latest");
                req.Headers.UserAgent.Add(new ProductInfoHeaderValue("StreamScope", info.Current));
                req.Headers.Accept.ParseAdd("application/vnd.github+json");
                var resp = await Http.SendAsync(req);
                if (resp.StatusCode == System.Net.HttpStatusCode.NotFound)
                { info.Error = "No published release found (the repository may be private, or no release has been published yet)."; return info; }
                resp.EnsureSuccessStatusCode();
                var j = JsonNode.Parse(await resp.Content.ReadAsStringAsync());
                info.Latest = ((string)j?["tag_name"] ?? "").TrimStart('v', 'V');
                info.Notes = (string)j?["body"];
                info.ReleaseUrl = (string)j?["html_url"];
                info.Published = (string)j?["published_at"];
                foreach (var a in j?["assets"]?.AsArray() ?? new JsonArray())
                {
                    string name = (string)a?["name"] ?? "";
                    if (name.Equals("StreamScope.exe", StringComparison.OrdinalIgnoreCase))
                    { info.DownloadUrl = (string)a["browser_download_url"]; info.Size = (long?)a["size"] ?? 0; }
                }
                var sha = System.Text.RegularExpressions.Regex.Match(info.Notes ?? "", @"SHA-?256[^0-9a-fA-F]*([0-9a-fA-F]{64})");
                if (sha.Success) info.Sha256 = sha.Groups[1].Value;
            }
            info.Newer = Version.TryParse(Pad(info.Latest), out var l) && Version.TryParse(Pad(info.Current), out var c) && l > c;
            // only a problem when there is something newer to install
            if (info.Newer && info.DownloadUrl == null) info.Error = "The latest release has no StreamScope.exe attached.";
        }
        catch (Exception ex) { info.Error = ex.Message; }
        return info;
    }

    private static string Pad(string v) { if (string.IsNullOrEmpty(v)) return "0.0"; var p = v.Split('.'); return p.Length == 1 ? v + ".0" : v; }

    /// <summary>Downloads the update, checks it, and returns the path of the verified file.</summary>
    public static async Task<string> Download(Info info, bool allowUnsigned, Action<long, long> progress)
    {
        string dir = UpdateDir;
        Directory.CreateDirectory(dir);
        string file = Path.Combine(dir, "StreamScope.exe");
        string tmp = file + ".part";
        using (var resp = await Http.GetAsync(info.DownloadUrl, HttpCompletionOption.ResponseHeadersRead))
        {
            resp.EnsureSuccessStatusCode();
            long total = resp.Content.Headers.ContentLength ?? info.Size;
            await using var src = await resp.Content.ReadAsStreamAsync();
            await using var dst = File.Create(tmp);
            var buf = new byte[1 << 16]; long got = 0; int n; var last = DateTime.MinValue;
            while ((n = await src.ReadAsync(buf)) > 0)
            {
                await dst.WriteAsync(buf.AsMemory(0, n)); got += n;
                if ((DateTime.Now - last).TotalMilliseconds > 400) { last = DateTime.Now; progress?.Invoke(got, total); }
            }
            progress?.Invoke(got, total);
        }
        if (!string.IsNullOrEmpty(info.Sha256))
        {
            string h;
            await using (var fs = File.OpenRead(tmp)) h = Convert.ToHexString(await SHA256.HashDataAsync(fs));
            if (!h.Equals(info.Sha256, StringComparison.OrdinalIgnoreCase)) { File.Delete(tmp); throw new Exception("The download is damaged (SHA-256 doesn't match)."); }
        }
        string why = VerifySameSigner(tmp);
        if (why != null && !(allowUnsigned && !string.IsNullOrEmpty(info.Sha256)))
        { File.Delete(tmp); throw new Exception("Update refused: " + why); }
        File.Move(tmp, file, true);
        return file;
    }

    // Azure Artifact Signing renews its certificates every few days, so the thumbprint changes from build to build. Its
    // certificates keep the same subject and carry an extra key usage unique to the publisher's validated identity
    // (1.3.6.1.4.1.311.97.*), issued by Microsoft's "Microsoft ID Verified" CAs: that pair identifies the publisher.
    private const string ArtifactEkuPrefix = "1.3.6.1.4.1.311.97.";
    private const string ArtifactCommonEku = "1.3.6.1.4.1.311.97.1.0";   // on every Artifact Signing certificate: not an identity
    /// <summary>The identity key usage of the StreamScope publisher's validated identity (certificate profile
    /// "recital-show-player").</summary>
    private const string PublisherEku = "1.3.6.1.4.1.311.97.560187929.203009063.688173935.289411329";
    /// <summary>The self-signed certificate used before Azure signing (builds up to 1.13).</summary>
    private const string LegacyThumbprint = "26C9A0110F7D7741FB5924BAC53BA1000C2F46FF";
    /// <summary>Organisation (O=) on the Azure certificate. Lets builds signed with the old certificate update to the first
    /// Azure-signed build; empty until known.</summary>
    private const string AzurePublisher = "Kenneth Erickson";

    private static HashSet<string> IdentityEkus(X509Certificate2 c) => c.Extensions.OfType<X509EnhancedKeyUsageExtension>()
        .SelectMany(e => e.EnhancedKeyUsages.Cast<System.Security.Cryptography.Oid>()).Select(o => o.Value ?? "")
        .Where(v => v.StartsWith(ArtifactEkuPrefix) && v != ArtifactCommonEku).ToHashSet();
    private static bool IsArtifactSigning(X509Certificate2 c) =>
        c.Issuer.Contains("Microsoft ID Verified", StringComparison.OrdinalIgnoreCase) && IdentityEkus(c).Count > 0;
    private static string Org(X509Certificate2 c) =>
        c.Subject.Split(',').Select(p => p.Trim()).FirstOrDefault(p => p.StartsWith("O="))?.Substring(2).Trim('"') ?? "";

    /// <summary>True when both certificates belong to the same publisher (see above).</summary>
    public static bool SamePublisher(X509Certificate2 mine, X509Certificate2 theirs)
    {
        if (mine.Thumbprint == theirs.Thumbprint) return true;
        if (IsArtifactSigning(mine) && IsArtifactSigning(theirs))
            return mine.Subject == theirs.Subject && IdentityEkus(mine).Overlaps(IdentityEkus(theirs));
        // one-time move from the old self-signed certificate to Azure signing
        return mine.Thumbprint.Equals(LegacyThumbprint, StringComparison.OrdinalIgnoreCase) && AzurePublisher.Length > 0
            && IsArtifactSigning(theirs) && Org(theirs) == AzurePublisher && IdentityEkus(theirs).Contains(PublisherEku);
    }

    /// <summary>null if <paramref name="file"/> has a valid signature by the same publisher as the running exe; otherwise why not.</summary>
    public static string VerifySameSigner(string file)
    {
        try
        {
            string trust = WinVerifyTrustFile(file);
            if (trust != null) return trust;
            var mine = new X509Certificate2(X509Certificate.CreateFromSignedFile(Environment.ProcessPath));
            var theirs = new X509Certificate2(X509Certificate.CreateFromSignedFile(file));
            return SamePublisher(mine, theirs) ? null : $"it is signed by \"{theirs.GetNameInfo(X509NameType.SimpleName, false)}\", not by the same publisher as this StreamScope.";
        }
        catch (CryptographicException) { return "it is not signed (or this StreamScope isn't signed)."; }
        catch (Exception ex) { return ex.Message; }
    }

    private static string UpdateDir => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamScope", "update");
    private static string PendingPath => Path.Combine(UpdateDir, "pending.txt");
    private static string ResultPath => Path.Combine(UpdateDir, "result.txt");

    /// <summary>
    /// Replaces the running exe with the downloaded one and restarts. Windows lets a running exe be renamed, so the
    /// swap is done here, before exiting (old file → StreamScope.exe.previous, new file → StreamScope.exe), and any
    /// failure is reported instead of silently restarting the old version. Only when that isn't possible (a folder
    /// that needs administrator rights, such as Program Files) does a script do the copy after exit, elevated.
    /// </summary>
    /// <returns>null when the restart is under way, otherwise why the update couldn't be installed.</returns>
    public static string ApplyAndRestart(string newExe, string version)
    {
        string target = Environment.ProcessPath!;
        string prev = target + ".previous";
        Directory.CreateDirectory(UpdateDir);
        try { File.Delete(ResultPath); } catch { }
        File.WriteAllText(PendingPath, version + "\n" + target);

        bool swapped = false, needAdmin = false; string why = null;
        for (int i = 0; i < 10 && !swapped && !needAdmin; i++)
        {
            try
            {
                if (File.Exists(prev)) File.Delete(prev);
                File.Move(target, prev);
                try { File.Copy(newExe, target, false); swapped = true; }
                catch { try { File.Move(prev, target); } catch { } throw; }
            }
            catch (UnauthorizedAccessException ex) { why = ex.Message; needAdmin = !CanWrite(Path.GetDirectoryName(target)!); if (!needAdmin) Thread.Sleep(500); }
            catch (Exception ex) { why = ex.Message; Thread.Sleep(500); }   // e.g. briefly locked by antivirus
        }

        string script = Path.Combine(UpdateDir, "apply-update.cmd");
        string wait = "@echo off\r\n" + $"set PID={Environment.ProcessId}\r\n" +
            ":wait\r\ntasklist /FI \"PID eq %PID%\" | find \"%PID%\" >nul && (timeout /t 1 /nobreak >nul & goto wait)\r\n";
        if (swapped)
        {
            File.WriteAllText(script, wait + $"start \"\" \"{target}\"\r\n" + "del \"%~f0\"\r\n");
            Process.Start(new ProcessStartInfo("cmd.exe", $"/c \"{script}\"") { CreateNoWindow = true, UseShellExecute = false, WindowStyle = ProcessWindowStyle.Hidden });
            return null;
        }
        if (!needAdmin) { try { File.Delete(PendingPath); } catch { } return $"couldn't replace {target} ({why})"; }

        // Needs administrator rights: copy after exit (retrying for ~30 s), record the outcome, then start StreamScope
        // through Explorer so it runs as the signed-in user rather than as administrator.
        File.WriteAllText(script, wait +
            "set N=0\r\n" +
            ":copy\r\n" +
            $"copy /y \"{target}\" \"{prev}\" >nul 2>&1\r\n" +
            $"copy /y \"{newExe}\" \"{target}\" >nul 2>&1 && (echo ok> \"{ResultPath}\" & goto run)\r\n" +
            "set /a N+=1\r\nif %N% lss 30 (timeout /t 1 /nobreak >nul & goto copy)\r\n" +
            $"echo failed> \"{ResultPath}\"\r\n" +
            ":run\r\n" +
            $"explorer.exe \"{target}\"\r\n" +
            "del \"%~f0\"\r\n");
        try
        {
            Process.Start(new ProcessStartInfo("cmd.exe", $"/c \"{script}\"") { UseShellExecute = true, Verb = "runas", WindowStyle = ProcessWindowStyle.Hidden });
            return null;
        }
        catch (System.ComponentModel.Win32Exception)
        {
            try { File.Delete(PendingPath); } catch { }
            return $"StreamScope is in a folder that needs administrator rights ({Path.GetDirectoryName(target)}) and the permission prompt was declined.";
        }
    }

    private static bool CanWrite(string dir)
    {
        try { string f = Path.Combine(dir, ".ss-write-test-" + Environment.ProcessId); File.WriteAllText(f, ""); File.Delete(f); return true; }
        catch { return false; }
    }

    /// <summary>After a restart from an update: null if there was none, otherwise (ok, message) describing how it went.</summary>
    public static (bool ok, string message)? CheckPendingUpdate()
    {
        try
        {
            if (!File.Exists(PendingPath)) return null;
            var lines = File.ReadAllLines(PendingPath);
            string result = File.Exists(ResultPath) ? File.ReadAllText(ResultPath).Trim() : "";
            File.Delete(PendingPath); try { File.Delete(ResultPath); } catch { }
            string want = lines.Length > 0 ? lines[0].Trim() : "", path = lines.Length > 1 ? lines[1].Trim() : "";
            string me = Environment.ProcessPath ?? "";
            if (Version.TryParse(Pad(want), out var w) && Version.TryParse(Pad(CurrentVersion), out var c) && c >= w)
                return (true, $"Updated to StreamScope {CurrentVersion}");
            if (path.Length > 0 && !string.Equals(Path.GetFullPath(path), Path.GetFullPath(me), StringComparison.OrdinalIgnoreCase))
                return (false, $"StreamScope {want} was installed to {path}, but this is a different copy ({me}, version {CurrentVersion}). Open the updated copy, or point your shortcut at it.");
            return (false, $"The update to {want} wasn't installed{(result == "failed" ? $": {path} couldn't be replaced" : "")}. Still on {CurrentVersion}. Try again from Options → Updates, or download it from the release page.");
        }
        catch { return null; }
    }

    // ---------------- WinVerifyTrust ----------------
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct WINTRUST_FILE_INFO { public uint cbStruct; public string pcwszFilePath; public IntPtr hFile; public IntPtr pgKnownSubject; }
    [StructLayout(LayoutKind.Sequential)]
    private struct WINTRUST_DATA
    {
        public uint cbStruct; public IntPtr pPolicyCallbackData; public IntPtr pSIPClientData; public uint dwUIChoice; public uint fdwRevocationChecks;
        public uint dwUnionChoice; public IntPtr pFile; public uint dwStateAction; public IntPtr hWVTStateData; public IntPtr pwszURLReference;
        public uint dwProvFlags; public uint dwUIContext; public IntPtr pSignatureSettings;
    }
    [DllImport("wintrust.dll", CharSet = CharSet.Unicode)]
    private static extern int WinVerifyTrust(IntPtr hwnd, [MarshalAs(UnmanagedType.LPStruct)] Guid action, ref WINTRUST_DATA data);
    private static readonly Guid GenericVerifyV2 = new("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");

    private static string WinVerifyTrustFile(string path)
    {
        var fi = new WINTRUST_FILE_INFO { cbStruct = (uint)Marshal.SizeOf<WINTRUST_FILE_INFO>(), pcwszFilePath = path };
        IntPtr pFile = Marshal.AllocHGlobal(Marshal.SizeOf<WINTRUST_FILE_INFO>());
        try
        {
            Marshal.StructureToPtr(fi, pFile, false);
            var wd = new WINTRUST_DATA
            {
                cbStruct = (uint)Marshal.SizeOf<WINTRUST_DATA>(), dwUIChoice = 2 /* none */, fdwRevocationChecks = 0, dwUnionChoice = 1 /* file */,
                pFile = pFile, dwStateAction = 0, dwProvFlags = 0x1000 /* WTD_SAFER_FLAG */ | 0x80 /* cache only url retrieval */
            };
            int r = WinVerifyTrust(IntPtr.Zero, GenericVerifyV2, ref wd);
            return r == 0 ? null : r switch
            {
                unchecked((int)0x800B0100) => "it is not signed.",
                unchecked((int)0x80096010) => "its signature is invalid (the file was changed after signing).",
                unchecked((int)0x800B0109) => "it is signed by a certificate this PC doesn't trust.",
                unchecked((int)0x800B0101) => "its signing certificate has expired.",
                _ => $"Windows rejected its signature (0x{r:X8})."
            };
        }
        finally { Marshal.FreeHGlobal(pFile); }
    }
}
