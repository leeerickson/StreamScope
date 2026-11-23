using System.IO.Compression;
using System.Net;
using System.Net.Http.Headers;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using LibVLCSharp.Shared;
using LibVLCSharp.WinForms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace StreamScope;

/// <summary>
/// Thin native shell. The whole UI (layout, stats engine, graphs, WebRTC/WHEP player) is
/// HTML in web/, hosted in WebView2. This class owns LibVLC (its video surface is a native
/// window positioned over the page's video area) and does work the page can't: HTTP for
/// WHEP signalling (no CORS), file dialogs, CSV files, snapshots, clipboard, settings.
/// </summary>
public sealed class MainForm : Form
{
    private const string HostName = "app.streamscope.local";

    private readonly string _startUrl;
    private readonly AppSettings _settings = AppSettings.Load();
    private readonly WebView2 _web = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(18, 18, 18) };
    private VideoView _video;
    private LibVLC _libVlc;
    private MediaPlayer _player;
    private Media _media;
    private NetProbe _probe;
    private bool _webReady;

    // VLC counters from the previous tick (LibVLC reports cumulative values)
    private MediaStats _prev;
    private bool _havePrev;
    private float _bufferPct = 100;
    private DateTime _lastTick;
    private readonly System.Windows.Forms.Timer _vlcTimer = new() { Interval = 1000 };

    private static readonly JsonSerializerOptions JsonWeb = new(JsonSerializerDefaults.Web);
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = true }) { Timeout = TimeSpan.FromSeconds(15) };
    private string _whepResource;
    private StreamWriter _csv;
    private string _csvPath;
    private FormWindowState _prevWindowState;

    public MainForm(string startUrl)
    {
        _startUrl = startUrl;
        Text = "StreamScope";
        Width = 1440; Height = 880;
        MinimumSize = new Size(820, 540);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Color.FromArgb(18, 18, 18);
        KeyPreview = true;
        if (Program.AppIcon != null) Icon = Program.AppIcon;

        Controls.Add(_web);
        _vlcTimer.Tick += (_, _) => VlcTick();
        Load += async (_, _) => await InitAsync();
    }

    // ================================================================= init
    private Diagnostics.Marker _previousCrash;

    private async Task InitAsync()
    {
        _previousCrash = Diagnostics.PreviousCrash();
        if (_previousCrash != null && _previousCrash.Engine == "vlc" && _previousCrash.VlcAudioTap && _settings.VlcAudioMeters)
        {
            // Last run died during VLC playback with the audio tap on: start with it off.
            _settings.VlcAudioMeters = false;
            _settings.Save();
        }
        Diagnostics.SetState("idle", "", false);
        // LibVLC + native video surface (on top of the WebView, hidden until VLC plays)
        _libVlc = new LibVLC("--no-video-title-show");
        _libVlc.Log += OnVlcLog;
        _video = new VideoView { BackColor = Color.Black, Visible = false };
        CreatePlayer(_settings.VlcAudioMeters);
        _video.MouseDoubleClick += (_, _) => Post(new { type = "key", key = "dblclick" });
        Controls.Add(_video);
        _video.BringToFront();

        // WebView2
        try
        {
            string userData = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamScope", "WebView2");
            var opts = new CoreWebView2EnvironmentOptions(
                // The page is our own bundled UI only (no third-party content is ever loaded into it), so CORS is
                // disabled to let hls.js read playlists/segments from servers that don't send CORS headers.
                "--autoplay-policy=no-user-gesture-required --disable-web-security");
            var env = await CoreWebView2Environment.CreateAsync(null, userData, opts);
            await _web.EnsureCoreWebView2Async(env);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            MessageBox.Show(this,
                "StreamScope needs the Microsoft Edge WebView2 Runtime (included with Windows 10/11 updates).\n\n" +
                "Install it from https://go.microsoft.com/fwlink/p/?LinkId=2124703 and start StreamScope again.",
                "WebView2 Runtime missing", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
            return;
        }

        var core = _web.CoreWebView2;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        core.Settings.AreBrowserAcceleratorKeysEnabled = false;
#if DEBUG
        core.Settings.AreDevToolsEnabled = true;
#else
        core.Settings.AreDevToolsEnabled = false;
#endif
        string webDir = ExtractWebAssets();
        core.SetVirtualHostNameToFolderMapping(HostName, webDir, CoreWebView2HostResourceAccessKind.Allow);
        core.WebMessageReceived += (_, e) => OnWebMessage(e.WebMessageAsJson);
        core.ProcessFailed += (_, e) =>
        {
            Diagnostics.Write($"WebView2 process failed: {e.ProcessFailedKind} reason={e.Reason} exit={e.ExitCode}");
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
            {
                MessageBox.Show(this, "The embedded browser (WebView2) stopped unexpectedly. Please restart StreamScope.\n\nLog: " + Diagnostics.SessionLogPath,
                    "StreamScope", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            // Renderer / GPU process crashed: reload the UI (playback state is rebuilt by the page).
            _webReady = false;
            Ui(() => { try { _web.CoreWebView2.Reload(); } catch { } });
        };
        core.Navigate($"https://{HostName}/index.html");
    }

    /// <summary>Copies the embedded web UI to %LOCALAPPDATA% so WebView2 can serve it.</summary>
    /// <summary>Which interface is in use: "built-in 1.5.3" or "update 1.5.4 (StreamScope-ui.zip)".</summary>
    private static string _uiSource = "built-in";

    /// <summary>
    /// Copies the embedded web UI to %LOCALAPPDATA% so WebView2 can serve it. If a newer interface update
    /// (StreamScope-ui.zip) sits next to the exe, its files are applied on top. Interface fixes can then ship
    /// without a new exe, so Windows doesn't re-evaluate an unsigned executable for every small change.
    /// </summary>
    private static string ExtractWebAssets()
    {
        string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamScope", "web");
        if (Directory.Exists(dir)) { try { Directory.Delete(dir, true); } catch { } }
        Directory.CreateDirectory(dir);
        var asm = Assembly.GetExecutingAssembly();
        foreach (var name in asm.GetManifestResourceNames())
        {
            const string prefix = "web/";
            if (!name.StartsWith(prefix)) continue;
            string target = Path.Combine(dir, name[prefix.Length..]);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            using var s = asm.GetManifestResourceStream(name)!;
            using var f = File.Create(target);
            s.CopyTo(f);
        }
        var builtIn = ReadUiVersion(File.Exists(Path.Combine(dir, "ui-version.txt")) ? File.ReadAllText(Path.Combine(dir, "ui-version.txt")) : "");
        _uiSource = $"built-in {builtIn.version}";
        ApplyUiUpdate(dir, builtIn.version);
        return dir;
    }

    private static (Version version, Version requiresApp) ReadUiVersion(string text)
    {
        Version v = new(0, 0), req = new(0, 0);
        foreach (var line in text.Split('\n'))
        {
            var kv = line.Trim().Split('=', 2);
            if (kv.Length != 2) continue;
            if (kv[0] == "version") Version.TryParse(kv[1], out v);
            else if (kv[0] == "requiresApp") Version.TryParse(kv[1], out req);
        }
        return (v ?? new Version(0, 0), req ?? new Version(0, 0));
    }

    private static void ApplyUiUpdate(string dir, Version builtIn)
    {
        try
        {
            string zipPath = Path.Combine(AppContext.BaseDirectory, "StreamScope-ui.zip");
            if (!File.Exists(zipPath)) return;
            using var zip = ZipFile.OpenRead(zipPath);
            var verEntry = zip.GetEntry("ui-version.txt");
            if (verEntry == null) { Diagnostics.Write("StreamScope-ui.zip ignored: no ui-version.txt"); return; }
            string verText; using (var r = new StreamReader(verEntry.Open())) verText = r.ReadToEnd();
            var (v, req) = ReadUiVersion(verText);
            var app = Assembly.GetExecutingAssembly().GetName().Version ?? new Version(0, 0);
            if (v <= builtIn) { Diagnostics.Write($"StreamScope-ui.zip {v} ignored: not newer than built-in {builtIn}"); return; }
            if (new Version(app.Major, app.Minor, Math.Max(0, app.Build)) < req)
            { Diagnostics.Write($"StreamScope-ui.zip {v} ignored: needs StreamScope {req} or newer (this is {app})"); return; }
            string root = Path.GetFullPath(dir) + Path.DirectorySeparatorChar;
            foreach (var e in zip.Entries)
            {
                if (string.IsNullOrEmpty(e.Name)) continue;                       // directory entry
                string target = Path.GetFullPath(Path.Combine(dir, e.FullName));
                if (!target.StartsWith(root, StringComparison.OrdinalIgnoreCase)) continue;   // no path escapes
                Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                e.ExtractToFile(target, overwrite: true);
            }
            _uiSource = $"update {v} (StreamScope-ui.zip)";
            Diagnostics.Write("Interface update applied: " + _uiSource);
        }
        catch (Exception ex) { Diagnostics.Write("StreamScope-ui.zip could not be applied: " + ex.Message); }
    }

    // ================================================================= page bridge
    private void Post(object msg)
    {
        if (!_webReady || _web.CoreWebView2 == null) return;
        try { _web.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(msg, JsonWeb)); } catch { }
    }

    private void PostEvent(string ev) => Post(new { type = "vlcEvent", ev });
    private void PageLog(string msg, string kind = "")
    {
        Diagnostics.Write($"[app{(kind == "" ? "" : " " + kind)}] {msg}");
        Post(new { type = "log", msg, kind });
    }

    private void Ui(Action a)
    {
        if (IsDisposed || !IsHandleCreated) return;
        try { BeginInvoke(a); } catch { }
    }

    private async void OnWebMessage(string json)
    {
        JsonNode m;
        try { m = JsonNode.Parse(json); } catch { return; }
        if (m == null) return;
        string type = (string)m["type"];
        try
        {
            switch (type)
            {
                case "ready":
                    bool firstLoad = !_initSent;
                    _webReady = true; _initSent = true;
                    Post(new { type = "init", settings = _settings, url = firstLoad ? _startUrl : null });
                    if (firstLoad && _previousCrash != null) ReportPreviousCrash(_previousCrash);
                    if (!firstLoad) PageLog("The UI was reloaded after the embedded browser's page process failed", "warn");
                    if (firstLoad) PageLog($"StreamScope {Application.ProductVersion.Split('+')[0]} · interface: {_uiSource}");
                    break;
                case "logLine": Diagnostics.Write("[ui] " + (string)m["msg"]); break;
                case "state": Diagnostics.SetState((string)m["action"], (string)m["engine"], (bool?)m["tap"]); break;
                case "saveSettings":
                    var s = m["settings"].Deserialize<AppSettings>(JsonWeb);
                    if (s != null) { _settings.CopyFrom(s); _settings.Save(); }
                    break;
                case "vlcPlay": _wantCaptions = (bool?)m["captions"] ?? false; _smooth = (bool?)m["smooth"] ?? false; _deint = (bool?)m["deinterlace"] ?? false; VlcPlay((string)m["url"], (int?)m["caching"] ?? 1000, HwMode(m["hw"]), m["srt"], (bool?)m["audioTap"] ?? true); break;
                case "ffPlay": await FfPlay((string)m["url"], m["srt"], (bool?)m["transcodeVideo"] ?? false); break;
                case "ffStop": FfStop(); break;
                case "vlcStop": VlcStop(); break;
                case "vlcPause": _player.Pause(); break;
                case "volume": _player.Volume = Math.Clamp((int?)m["v"] ?? 80, 0, 100); break;
                case "osd": SetOsd((string)m["text"]); break;
                case "vlcCaptions": _wantCaptions = (bool?)m["on"] ?? false; ApplyVlcCaptions(force: true); break;
                case "saveText": SaveText((string)m["prefix"] ?? "text", (string)m["text"] ?? ""); break;
                case "videoRect": PlaceVideo(m); break;
                case "fullscreen": SetFullscreen((bool?)m["on"] ?? false); break;
                case "openFile": OpenFile(); break;
                case "snapshot": Snapshot((string)m["dataUrl"]); break;
                case "clipboard": Clipboard.SetText((string)m["text"] ?? ""); break;
                case "csvStart": CsvStart(); break;
                case "csvStop": CsvStop(); break;
                case "csvRow": CsvRow(m); break;
                case "whepOffer": await WhepOffer((string)m["url"], (string)m["sdp"]); break;
                case "whepStop": WhepStop(); break;
            }
        }
        catch (Exception ex)
        {
            PageLog($"{type}: {ex.Message}", "err");
        }
    }

    private bool _initSent, _smooth, _deint;

    private void ReportPreviousCrash(Diagnostics.Marker c)
    {
        Task.Run(() => Diagnostics.LastWindowsCrashReport(c.Started)).ContinueWith(t => Ui(() =>
        {
            string report = t.Result, module = Diagnostics.FaultingModule(report);
            PageLog($"StreamScope closed unexpectedly last time (at {c.Started:HH:mm} while: {c.LastAction}).", "err");
            if (module != null) PageLog("Windows reports the crash was in: " + module, "err");
            if (c.Engine == "vlc" && c.VlcAudioTap) PageLog("VLC audio meters were switched off as a precaution (Options → Audio monitoring).", "warn");
            PageLog("Previous session log: " + c.SessionLog);
            string file = Path.Combine(Diagnostics.Dir, $"crash_report_{DateTime.Now:yyyyMMdd_HHmmss}.txt");
            try
            {
                string tail = File.Exists(c.SessionLog) ? string.Join("\r\n", File.ReadLines(c.SessionLog).TakeLast(80)) : "(no session log)";
                File.WriteAllText(file, $"Previous session crashed while: {c.LastAction}\r\nEngine: {c.Engine}, VLC audio tap: {c.VlcAudioTap}\r\n\r\n" +
                    $"Windows event log:\r\n{report ?? "(no entry found)"}\r\n\r\nLast lines of the session log:\r\n{tail}\r\n");
                PageLog("Crash report saved: " + file);
            }
            catch { }
            MessageBox.Show(this,
                $"StreamScope closed unexpectedly last time, while: {c.LastAction}\n\n" +
                (module != null ? $"Windows reports the crash was in: {module}\n\n" : "") +
                (c.Engine == "vlc" && c.VlcAudioTap ? "VLC audio meters have been switched off as a precaution.\n\n" : "") +
                $"A crash report was saved to:\n{file}\n\nPlease send that file if this keeps happening.",
                "StreamScope", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }));
    }

    // ================================================================= VLC
    private VlcAudioTap _tap;
    private bool _forceNoTap;
    private bool _playerHasTap, _tapFailed;
    private Task _stopTask = Task.CompletedTask;

    /// <summary>(Re)creates the MediaPlayer. Audio callbacks can't be removed once set, so toggling the
    /// audio tap means a fresh player.</summary>
    private void CreatePlayer(bool withTap)
    {
        if (_player != null)
        {
            _stopTask.Wait(5000);
            try { _player.Stop(); } catch { }
            _video.MediaPlayer = null;
            _player.Dispose();
            _tap?.Dispose(); _tap = null;
        }
        _player = new MediaPlayer(_libVlc) { EnableMouseInput = false, EnableKeyInput = false };
        _player.Playing += (_, _) => Ui(() => PostEvent("playing"));
        _player.Vout += (_, _) => Ui(() => PostEvent("vout"));
        _player.EncounteredError += (_, _) => Ui(() => PostEvent("error"));
        _player.EndReached += (_, _) => Ui(() => PostEvent("end"));
        _player.Buffering += (_, e) => { try { _bufferPct = e.Cache; } catch { } };
        _playerHasTap = false;
        if (withTap)
        {
            try
            {
                _tap = new VlcAudioTap(_libVlc, block => Ui(() => Post(block)), err => Ui(() =>
                {
                    PageLog("Windows audio output for the VLC meters failed (" + err + "); restarting with VLC's own audio", "err");
                    _tapFailed = true; _forceNoTap = true;
                    Post(new { type = "vlcEvent", ev = "restart" });
                }));
                _tap.Attach(_player);
                _playerHasTap = true;
            }
            catch (Exception ex)
            {
                _tap?.Dispose(); _tap = null; _tapFailed = true;
                Ui(() => PageLog("Audio meters for VLC unavailable (" + ex.Message + "); using VLC's own audio output", "warn"));
            }
        }
        _player.Volume = _settings.Muted ? 0 : Math.Clamp(_settings.Volume, 0, 100);
        _video.MediaPlayer = _player;
    }

    private static string HwMode(JsonNode n)
    {
        try
        {
            if (n == null) return "any";
            if (n.GetValueKind() == JsonValueKind.True) return "any";
            if (n.GetValueKind() == JsonValueKind.False) return "none";
            string v = (string)n;
            return v switch { "d3d11va" => "d3d11va", "dxva2" => "dxva2", "none" => "none", _ => "any" };
        }
        catch { return "any"; }
    }

    private void VlcPlay(string url, int caching, string hw, JsonNode srt, bool audioTap)
    {
        FfStop();
        VlcStop();
        _stopTask.Wait(5000);   // make sure the previous Stop() finished before playing again
        if (_forceNoTap) audioTap = false;
        Diagnostics.SetState("VLC playing " + url, "vlc", audioTap);
        if (audioTap != _playerHasTap && !(audioTap && _tapFailed)) CreatePlayer(audioTap);
        var media = File.Exists(url) ? new Media(_libVlc, url, FromType.FromPath) : new Media(_libVlc, url, FromType.FromLocation);
        media.AddOption($":network-caching={caching}");
        media.AddOption($":live-caching={caching}");
        media.AddOption(":avcodec-hw=" + hw);
        if (_smooth)
        {
            // Favour smooth motion over latency on jittery live links.
            media.AddOption($":network-caching={Math.Max(caching, 1500)}");
            media.AddOption($":live-caching={Math.Max(caching, 1500)}");
            media.AddOption(":clock-jitter=0");
        }
        _wLate = _wPcrLate = _wDeadlock = _wDisc = _wHw = 0;
        _logRepeat.Clear();
        if (srt != null)
        {
            // Options of VLC's SRT access module (caller mode).
            int? lat = (int?)srt["latency"];
            string pass = (string)srt["passphrase"], sid = (string)srt["streamId"];
            int keyLen = (int?)srt["keyLength"] ?? 0;
            if (lat > 0) media.AddOption($":latency={lat}");
            if (!string.IsNullOrEmpty(pass)) media.AddOption($":passphrase={pass}");
            if (keyLen is 16 or 24 or 32) media.AddOption($":key-length={keyLen}");
            if (!string.IsNullOrEmpty(sid)) media.AddOption($":streamid={sid}");
            PageLog($"SRT options: latency {(lat > 0 ? lat + " ms" : "default")}, " +
                    $"{(string.IsNullOrEmpty(pass) ? "no encryption" : "encrypted" + (keyLen > 0 ? $" AES-{keyLen * 8}" : ""))}" +
                    $"{(string.IsNullOrEmpty(sid) ? "" : ", stream ID set")}");
        }
        _media = media;
        _havePrev = false;
        _bufferPct = 100;
        _probe = File.Exists(url) ? null : NetProbe.TryCreate(url);
        try { _player.SetDeinterlace(_deint ? "yadif2x" : null); } catch { }
        _player.Play(media);
        _lastTick = DateTime.UtcNow;
        _vlcTimer.Start();
    }

    private void VlcStop()
    {
        Diagnostics.SetState("idle", "", false);
        _vlcTimer.Stop();
        _probe?.Dispose(); _probe = null;
        _video.Visible = false;
        var old = _media; _media = null;
        // Stop() blocks until the input thread ends; keep the UI responsive.
        var player = _player;
        _stopTask = Task.Run(() => { try { player.Stop(); } catch { } old?.Dispose(); });
    }

    private void VlcTick()
    {
        var media = _media;
        if (media == null) return;
        var now = DateTime.UtcNow;
        double dt = Math.Max(0.2, (now - _lastTick).TotalSeconds);
        _lastTick = now;

        MediaStats cur = media.Statistics;
        if (!_havePrev) { _prev = cur; _havePrev = true; }
        long D(long c, long p) => c >= p ? c - p : c; // counters reset on reconnect

        object video = null, audio = null;
        var text = new List<object>();
        try
        {
            foreach (var t in media.Tracks ?? Array.Empty<MediaTrack>())
            {
                if (t.TrackType == TrackType.Video && video == null)
                {
                    var v = t.Data.Video;
                    double fps = v.FrameRateDen > 0 ? (double)v.FrameRateNum / v.FrameRateDen : _player.Fps;
                    video = new { codec = CodecName(media, TrackType.Video, t.Codec), w = v.Width, h = v.Height, fps = fps > 0 ? fps : (double?)null };
                }
                else if (t.TrackType == TrackType.Text)
                {
                    string fourcc = CodecName(media, TrackType.Text, t.Codec);
                    text.Add(new { name = string.IsNullOrEmpty(t.Description) ? (string.IsNullOrEmpty(t.Language) ? $"Track {t.Id}" : t.Language) : t.Description, codec = fourcc });
                }
                else if (t.TrackType == TrackType.Audio && audio == null)
                {
                    var a = t.Data.Audio;
                    audio = new { codec = CodecName(media, TrackType.Audio, t.Codec), rate = a.Rate, ch = a.Channels, lang = t.Language };
                }
            }
        }
        catch { }

        object probe = null;
        if (_probe != null)
        {
            var p = _probe.Snapshot();
            probe = new { last = p.last, avg = p.avg, jitter = p.jitter, loss = p.lossPct, samples = p.samples, method = _probe.Method };
        }

        Post(new
        {
            type = "vlcSample",
            dt,
            state = _player.State.ToString(),
            readBytes = D(cur.ReadBytes, _prev.ReadBytes),
            demuxBytes = D(cur.DemuxReadBytes, _prev.DemuxReadBytes),
            displayed = D(cur.DisplayedPictures, _prev.DisplayedPictures),
            decoded = D(cur.DecodedVideo, _prev.DecodedVideo),
            lostPictures = D(cur.LostPictures, _prev.LostPictures),
            playedAudio = D(cur.PlayedAudioBuffers, _prev.PlayedAudioBuffers),
            lostAudio = D(cur.LostAudioBuffers, _prev.LostAudioBuffers),
            corrupted = D(cur.DemuxCorrupted, _prev.DemuxCorrupted),
            discontinuity = D(cur.DemuxDiscontinuity, _prev.DemuxDiscontinuity),
            bufferPct = _bufferPct,
            video,
            audio,
            text,
            probe,
            warnings = new { late = _wLate, pcrLate = _wPcrLate, deadlock = _wDeadlock, disc = _wDisc, hwSurfaces = _wHw }
        });
        ApplyVlcCaptions();
        _prev = cur;
    }

    private static string CodecName(Media media, TrackType type, uint codec)
    {
        string fourcc = new string(new[] { (char)(codec & 0xFF), (char)((codec >> 8) & 0xFF), (char)((codec >> 16) & 0xFF), (char)((codec >> 24) & 0xFF) })
            .Replace('\0', ' ').Trim();
        string desc = null;
        try { desc = media.CodecDescription(type, codec); } catch { }
        return string.IsNullOrWhiteSpace(desc) ? fourcc : $"{desc} ({fourcc})";
    }

    private bool _wantCaptions;

    /// <summary>Shows/hides VLC's subtitle/closed-caption rendering. CC tracks appear only once VLC detects
    /// caption data, so this is re-applied every tick.</summary>
    private void ApplyVlcCaptions(bool force = false)
    {
        try
        {
            if (_media == null) return;
            var spus = _player.SpuDescription;
            if (spus == null) return;
            var first = spus.FirstOrDefault(d => d.Id != -1);
            if (_wantCaptions && _player.Spu == -1 && spus.Any(d => d.Id != -1)) _player.SetSpu(first.Id);
            else if (!_wantCaptions && _player.Spu != -1) _player.SetSpu(-1);
        }
        catch { }
    }

    private void SaveText(string prefix, string text)
    {
        string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "StreamScope");
        Directory.CreateDirectory(dir);
        string file = Path.Combine(dir, $"{prefix}_{DateTime.Now:yyyyMMdd_HHmmss}.txt");
        File.WriteAllText(file, text, new UTF8Encoding(false));
        PageLog($"Saved {file}");
    }

    private void SetOsd(string text)
    {
        if (string.IsNullOrEmpty(text)) { _player.SetMarqueeInt(VideoMarqueeOption.Enable, 0); return; }
        _player.SetMarqueeInt(VideoMarqueeOption.Enable, 1);
        _player.SetMarqueeInt(VideoMarqueeOption.Position, 5); // top-left
        _player.SetMarqueeInt(VideoMarqueeOption.Size, 18);
        _player.SetMarqueeInt(VideoMarqueeOption.X, 10);
        _player.SetMarqueeInt(VideoMarqueeOption.Y, 10);
        _player.SetMarqueeInt(VideoMarqueeOption.Timeout, 0);
        _player.SetMarqueeString(VideoMarqueeOption.Text, text);
    }

    /// <summary>Positions the native VLC window exactly over the page's video area.</summary>
    private void PlaceVideo(JsonNode m)
    {
        double dpr = (double?)m["dpr"] ?? 1;
        var r = new Rectangle(
            _web.Left + (int)Math.Round(((double?)m["x"] ?? 0) * dpr),
            _web.Top + (int)Math.Round(((double?)m["y"] ?? 0) * dpr),
            (int)Math.Round(((double?)m["w"] ?? 0) * dpr),
            (int)Math.Round(((double?)m["h"] ?? 0) * dpr));
        _video.Bounds = r;
        bool visible = ((bool?)m["visible"] ?? false) && r.Width > 0 && r.Height > 0;
        if (_video.Visible != visible) _video.Visible = visible;
        if (visible) _video.BringToFront();
    }

    // VLC timing warnings, counted so the page can explain choppy playback.
    private int _wLate, _wPcrLate, _wDeadlock, _wDisc, _wHw;
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, int> _logRepeat = new();

    // Called from native VLC threads: an exception escaping here would terminate the process.
    private void OnVlcLog(object sender, LogEventArgs e)
    {
        try
        {
            if (e.Level < LogLevel.Warning) return;
            string text = e.Message ?? "";
            string low = text.ToLowerInvariant();
            if (low.Contains("too late to be displayed") || low.Contains("picture is too late")) Interlocked.Increment(ref _wLate);
            else if (low.Contains("is called too late")) Interlocked.Increment(ref _wPcrLate);
            else if (low.Contains("buffer deadlock")) Interlocked.Increment(ref _wDeadlock);
            else if (low.Contains("discontinuity")) Interlocked.Increment(ref _wDisc);
            else if (low.Contains("not enough decoding slices") || low.Contains("decoder surfaces")) Interlocked.Increment(ref _wHw);
            // VLC repeats some warnings many times a second: log the first, then every 100th with a count.
            string key = e.Module + ":" + System.Text.RegularExpressions.Regex.Replace(text, @"[-\d.]+", "#");
            int n = _logRepeat.AddOrUpdate(key, 1, (_, c) => c + 1);
            if (n != 1 && n % 100 != 0) return;
            string msg = $"[vlc {e.Module}] {text}{(n > 1 ? $" (×{n})" : "")}";
            string kind = e.Level == LogLevel.Error ? "err" : "warn";
            Ui(() => PageLog(msg, kind));
        }
        catch { }
    }

    // ================================================================= FFmpeg engine
    private FfmpegEngine _ff;
    private NetProbe _ffProbe;
    private readonly System.Windows.Forms.Timer _ffTimer = new() { Interval = 1000 };
    private static string _ffVersion;

    private async Task FfPlay(string url, JsonNode srt, bool transcode)
    {
        FfStop();
        VlcStop();
        PageLog("Starting FFmpeg…");
        string exe = await Task.Run(EnsureFfmpeg);
        if (exe == null) { Post(new { type = "ffUnavailable", reason = "ffmpeg.exe is not available" }); return; }
        _ffVersion ??= await Task.Run(() => FfmpegVersion(exe));
        var opts = new FfmpegEngine.Options
        {
            TranscodeVideo = transcode,
            SrtLatencyMs = (int?)srt?["latency"],
            SrtPassphrase = (string)srt?["passphrase"],
            SrtKeyLength = (int?)srt?["keyLength"] ?? 0,
            SrtStreamId = (string)srt?["streamId"]
        };
        var eng = new FfmpegEngine();
        eng.Log += (msg, kind) => Ui(() => PageLog(msg, kind));
        eng.Exited += code => Ui(() => { if (_ff == eng) Post(new { type = "ffExit", code }); });
        try { eng.Start(exe, url, opts); }
        catch (Exception ex) { eng.Dispose(); Post(new { type = "ffUnavailable", reason = ex.Message }); return; }
        _ff = eng;
        _ffProbe = NetProbe.TryCreate(url);
        Diagnostics.SetState("FFmpeg playing " + url, "ffmpeg", false);
        Post(new { type = "ffReady", streamUrl = eng.StreamUrl, version = _ffVersion });
        _ffTimer.Tick -= FfTick; _ffTimer.Tick += FfTick;
        _ffTimer.Start();
    }

    private void FfTick(object sender, EventArgs e)
    {
        var eng = _ff;
        if (eng == null) { _ffTimer.Stop(); return; }
        var pr = eng.LastProgress;
        double? speed = null;
        if (pr.TryGetValue("speed", out var sp) && double.TryParse(sp.TrimEnd('x', ' '), System.Globalization.NumberStyles.Float,
                System.Globalization.CultureInfo.InvariantCulture, out var spd)) speed = spd;
        object probe = null;
        if (_ffProbe != null)
        {
            var p = _ffProbe.Snapshot();
            probe = new { last = p.last, avg = p.avg, jitter = p.jitter, loss = p.lossPct, samples = p.samples, method = _ffProbe.Method };
        }
        Post(new
        {
            type = "ffStats", bytes = eng.BytesOut, cc = eng.ContinityErrors, corrupt = eng.CorruptPackets, dts = eng.TimestampWarnings,
            speed, client = eng.HasClient, version = _ffVersion, probe
        });
    }

    private void FfStop()
    {
        _ffTimer.Stop();
        var eng = _ff; _ff = null;
        _ffProbe?.Dispose(); _ffProbe = null;
        if (eng != null) { Task.Run(eng.Dispose); Diagnostics.SetState("idle", "", false); }
    }

    /// <summary>ffmpeg.exe next to StreamScope.exe wins; otherwise the bundled build, unpacked on first use.</summary>
    private static string EnsureFfmpeg()
    {
        try
        {
            string local = Path.Combine(AppContext.BaseDirectory, "ffmpeg.exe");
            if (File.Exists(local)) return local;
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamScope", "ffmpeg", "9.0.2");
            string exe = Path.Combine(dir, "ffmpeg.exe");
            if (File.Exists(exe) && File.Exists(Path.Combine(dir, ".complete"))) return exe;
            using var zs = Assembly.GetExecutingAssembly().GetManifestResourceStream("ffmpeg.zip");
            if (zs == null) return null;
            string tmp = dir + ".tmp";
            if (Directory.Exists(tmp)) Directory.Delete(tmp, true);
            using (var zip = new ZipArchive(zs, ZipArchiveMode.Read)) zip.ExtractToDirectory(tmp, overwriteFiles: true);
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
            Directory.Move(tmp, dir);
            File.WriteAllText(Path.Combine(dir, ".complete"), "9.0.2");
            return exe;
        }
        catch (Exception ex) { Diagnostics.Write("FFmpeg extraction failed: " + ex); return null; }
    }

    private static string FfmpegVersion(string exe)
    {
        try
        {
            var p = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(exe, "-hide_banner -version")
            { RedirectStandardOutput = true, UseShellExecute = false, CreateNoWindow = true });
            string first = p.StandardOutput.ReadLine() ?? "";
            p.WaitForExit(3000);
            return first.Trim();
        }
        catch { return "ffmpeg"; }
    }

    // ================================================================= WHEP signalling
    private async Task WhepOffer(string url, string sdp)
    {
        WhepStop();
        try
        {
            var uri = new Uri(url);
            HttpResponseMessage resp = await PostSdp(uri, sdp, bearer: null);
            if (resp.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
            {
                // Some servers want the token as a Bearer header instead of (or as well as) the query string.
                string token = System.Web.HttpUtility.ParseQueryString(uri.Query)["token"];
                if (!string.IsNullOrEmpty(token))
                {
                    PageLog($"HTTP {(int)resp.StatusCode}; retrying with Bearer token header", "warn");
                    resp = await PostSdp(uri, sdp, token);
                }
            }
            string body = await resp.Content.ReadAsStringAsync();
            if (!resp.IsSuccessStatusCode)
            {
                string detail = body.Length > 200 ? body[..200] : body;
                Post(new { type = "whepError", message = $"HTTP {(int)resp.StatusCode} {resp.ReasonPhrase} {detail}".Trim() });
                return;
            }
            if (resp.Headers.Location != null)
                _whepResource = new Uri(uri, resp.Headers.Location).ToString();
            Post(new { type = "whepAnswer", sdp = body });
        }
        catch (Exception ex)
        {
            Post(new { type = "whepError", message = ex is TaskCanceledException ? "request timed out" : ex.Message });
        }
    }

    private static Task<HttpResponseMessage> PostSdp(Uri uri, string sdp, string bearer)
    {
        var req = new HttpRequestMessage(HttpMethod.Post, uri) { Content = new StringContent(sdp, Encoding.UTF8) };
        req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/sdp");
        req.Headers.Accept.ParseAdd("application/sdp");
        if (bearer != null) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", bearer);
        return Http.SendAsync(req);
    }

    private void WhepStop()
    {
        var res = _whepResource;
        _whepResource = null;
        if (res != null)
            _ = Task.Run(async () => { try { await Http.DeleteAsync(res); } catch { } });
    }

    // ================================================================= files
    private void OpenFile()
    {
        using var dlg = new OpenFileDialog
        {
            Filter = "Media files|*.mp4;*.mkv;*.ts;*.m2ts;*.mov;*.avi;*.flv;*.webm;*.mp3;*.aac;*.wav;*.m3u8;*.sdp|All files|*.*"
        };
        if (dlg.ShowDialog(this) == DialogResult.OK) Post(new { type = "fileChosen", path = dlg.FileName });
    }

    private void Snapshot(string dataUrl)
    {
        string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyPictures), "StreamScope");
        Directory.CreateDirectory(dir);
        string file = Path.Combine(dir, $"snapshot_{DateTime.Now:yyyyMMdd_HHmmss}.png");
        bool ok;
        if (!string.IsNullOrEmpty(dataUrl))
        {
            int comma = dataUrl.IndexOf(',');
            File.WriteAllBytes(file, Convert.FromBase64String(dataUrl[(comma + 1)..]));
            ok = true;
        }
        else ok = _player.TakeSnapshot(0, file, 0, 0);
        PageLog(ok ? $"Snapshot saved: {file}" : "Snapshot failed (no video?)", ok ? "" : "warn");
    }

    private void CsvStart()
    {
        CsvStop(silent: true);
        string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "StreamScope");
        Directory.CreateDirectory(dir);
        _csvPath = Path.Combine(dir, $"stats_{DateTime.Now:yyyyMMdd_HHmmss}.csv");
        _csv = new StreamWriter(_csvPath, false, new UTF8Encoding(false)) { AutoFlush = true };
        Post(new { type = "csvStatus", on = true, file = _csvPath });
    }

    private void CsvStop(bool silent = false)
    {
        if (_csv == null) return;
        _csv.Dispose(); _csv = null;
        if (!silent) Post(new { type = "csvStatus", on = false, file = _csvPath });
    }

    private void CsvRow(JsonNode m)
    {
        if (_csv == null) return;
        static string Cell(JsonNode n)
        {
            string s = n == null ? "" : n.GetValueKind() == JsonValueKind.String ? (string)n : n.ToJsonString();
            return s.IndexOfAny(new[] { ',', '"', '\n' }) >= 0 ? "\"" + s.Replace("\"", "\"\"") + "\"" : s;
        }
        if (_csv.BaseStream.Position == 0 && m["header"] is JsonArray h)
            _csv.WriteLine(string.Join(",", h.Select(Cell)));
        if (m["row"] is JsonArray row)
            _csv.WriteLine(string.Join(",", row.Select(Cell)));
    }

    // ================================================================= window
    private void SetFullscreen(bool on)
    {
        if (on == (FormBorderStyle == FormBorderStyle.None)) return;
        if (on)
        {
            _prevWindowState = WindowState;
            FormBorderStyle = FormBorderStyle.None;
            WindowState = FormWindowState.Normal;   // needed so Maximized covers the taskbar
            WindowState = FormWindowState.Maximized;
        }
        else
        {
            FormBorderStyle = FormBorderStyle.Sizable;
            WindowState = _prevWindowState;
        }
    }

    // Keys pressed while the native VLC surface has focus never reach the page; forward them.
    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (_video != null && _video.ContainsFocus)
        {
            string key = keyData switch
            {
                Keys.F11 => "F11", Keys.Escape => "Escape", Keys.Space => "Space",
                Keys.Control | Keys.S => "Snapshot", _ => null
            };
            if (key != null) { Post(new { type = "key", key }); return true; }
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        _settings.Save();
        FfStop();
        Diagnostics.CleanExit();
        _vlcTimer.Stop();
        CsvStop(silent: true);
        WhepStop();
        _probe?.Dispose();
        if (_libVlc != null) _libVlc.Log -= OnVlcLog;
        _stopTask.Wait(3000);
        try { _player?.Stop(); } catch { }
        _tap?.Dispose();
        if (_video != null) _video.MediaPlayer = null;
        _player?.Dispose();
        _media?.Dispose();
        _libVlc?.Dispose();
        base.OnFormClosing(e);
    }
}
