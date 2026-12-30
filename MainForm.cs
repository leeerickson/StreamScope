using System.IO.Compression;
using System.Net;
using System.Net.Http.Headers;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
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
    private string _webDir;
    private WallWindow _wall;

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
    private static readonly HttpClient Http = new(new SocketsHttpHandler { AllowAutoRedirect = true, PooledConnectionLifetime = TimeSpan.FromMinutes(5) }) { Timeout = TimeSpan.FromSeconds(15) };   // picks up DNS changes on long runs
    private readonly Dictionary<string, string> _whepResources = new();
    private SystemMonitor _sys;
    private readonly System.Windows.Forms.Timer _sysTimer = new() { Interval = 2000 };
    private NotifyIcon _tray;
    private bool _light;
    private StreamWriter _csv;
    private string _csvPath;
    private FormWindowState _prevWindowState;

    public MainForm(string startUrl)
    {
        _startUrl = startUrl;
        Text = "SI StreamScope " + Application.ProductVersion.Split('+')[0];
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
        SplashForm.Step("player");
        // LibVLC + native video surface (on top of the WebView, hidden until VLC plays)
        _libVlc = new LibVLC("--no-video-title-show");
        _libVlc.Log += OnVlcLog;
        _video = new VideoView { BackColor = Color.Black, Visible = false };
        CreatePlayer(_settings.VlcAudioMeters);
        _video.MouseDoubleClick += (_, _) => Post(new { type = "key", key = "dblclick" });
        Controls.Add(_video);
        _video.BringToFront();

        // WebView2
        SplashForm.Step("browser");
        try
        {
            string userData = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamScope", "WebView2");
            var opts = new CoreWebView2EnvironmentOptions(
                // The page is our own bundled UI only (no third-party content is ever loaded into it), so CORS is
                // disabled to let hls.js read playlists/segments from servers that don't send CORS headers.
                // Monitoring must not slow down when the window is covered or minimized.
                "--autoplay-policy=no-user-gesture-required --disable-web-security " +
                "--disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows" +
                // WebRTC video only: on some GPUs the hardware-decoded WebRTC picture is decoded and "painted" but never
                // appears (audio and stats fine). HLS/FFmpeg keep hardware decoding.
                (_settings.WebRtcSoftwareDecode ? " --disable-webrtc-hw-decoding" : ""));
            _webRtcSwAtStart = _settings.WebRtcSoftwareDecode;
            Diagnostics.Write("WebRTC video decoding: " + (_settings.WebRtcSoftwareDecode ? "software" : "hardware (GPU)"));
            var env = await CoreWebView2Environment.CreateAsync(null, userData, opts);
            await _web.EnsureCoreWebView2Async(env);
        }
        catch (WebView2RuntimeNotFoundException)
        {
            SplashForm.CloseNow();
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
        SplashForm.Step("files");
        string webDir = ExtractWebAssets();
        _webDir = webDir;
        core.SetVirtualHostNameToFolderMapping(HostName, webDir, CoreWebView2HostResourceAccessKind.Allow);
        core.WebMessageReceived += (_, e) => OnWebMessage(e.WebMessageAsJson);
        core.ProcessFailed += (_, e) =>
        {
            Diagnostics.Write($"WebView2 process failed: {e.ProcessFailedKind} reason={e.Reason} exit={e.ExitCode}");
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
            {
                SplashForm.CloseNow();
                MessageBox.Show(this, "The embedded browser (WebView2) stopped unexpectedly. Please restart StreamScope.\n\nLog: " + Diagnostics.SessionLogPath,
                    "StreamScope", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            // Renderer / GPU process crashed: reload the UI (playback state is rebuilt by the page).
            _webReady = false;
            Ui(() => { try { _web.CoreWebView2.Reload(); } catch { } });
        };
        SplashForm.Step("ui", "Loading the interface…");
        core.Navigate($"https://{HostName}/index.html");
        StartSystemMonitor();
        Diagnostics.StartMemoryLog();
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
        string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamScope");
        string dir = Path.Combine(root, "web");
        // A second StreamScope window must not delete the page files the first one is using: it gets its own copy,
        // removed when it closes. The first instance also clears copies left by instances that crashed.
        _webMutex = new Mutex(false, @"Local\StreamScope.WebAssets");
        bool first;
        try { first = _webMutex.WaitOne(0); } catch (AbandonedMutexException) { first = true; }
        if (first)
        {
            try
            {
                foreach (var d in Directory.Exists(root) ? Directory.GetDirectories(root, "web-*") : Array.Empty<string>())
                    if (int.TryParse(Path.GetFileName(d)[4..], out int pid) && !ProcessAlive(pid)) try { Directory.Delete(d, true); } catch { }
            }
            catch { }
        }
        else
        {
            dir = Path.Combine(root, "web-" + Environment.ProcessId);
            string mine = dir;
            AppDomain.CurrentDomain.ProcessExit += (_, _) => { try { Directory.Delete(mine, true); } catch { } };
        }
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

    private static Mutex _webMutex;   // held for the app's life: marks the instance that owns the shared web folder
    private static bool ProcessAlive(int pid)
    {
        try { using var p = System.Diagnostics.Process.GetProcessById(pid); return !p.HasExited; } catch { return false; }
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

    private const string RecChunkHead = "{\"type\":\"recChunk\",\"data\":\"";
    private async void OnWebMessage(string json)
    {
        // Large, frequent messages skip the JSON parse: WebRTC recording chunks (~1 MB of base64 a second) are decoded
        // straight from the text into a pooled buffer, and the wall's data (once a second) is only forwarded.
        if (json.StartsWith(RecChunkHead, StringComparison.Ordinal) && json.EndsWith("\"}", StringComparison.Ordinal))
        {
            RecChunk(json.AsSpan(RecChunkHead.Length, json.Length - RecChunkHead.Length - 2));
            return;
        }
        if (json.StartsWith("{\"type\":\"wallData\"", StringComparison.Ordinal)) { _wall?.Send(json); return; }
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
                    if (firstLoad) SplashForm.Step("session");
                    Post(new { type = "init", settings = _settings, url = firstLoad ? _startUrl : null, appVersion = Application.ProductVersion.Split('+')[0], ui = _uiSource });
                    PostFolder();
                    Post(new { type = "startup", watch = Program.WatchMode && firstLoad, autostart = AutoStartOn(), version = Updater.CurrentVersion, computer = Environment.MachineName });
                    if (firstLoad && _previousCrash != null) ReportPreviousCrash(_previousCrash);
                    if (!firstLoad) PageLog("The UI was reloaded after the embedded browser's page process failed", "warn");
                    if (firstLoad) PageLog($"StreamScope {Application.ProductVersion.Split('+')[0]} · interface: {_uiSource}");
                    if (firstLoad && Updater.CheckPendingUpdate() is { } upd)
                    {
                        PageLog(upd.message, upd.ok ? "" : "err");
                        Post(new { type = "updResult", ok = upd.ok, message = upd.message });
                    }
                    if (firstLoad) RunMemCheck(startup: true);
                    if (firstLoad) PageLog("WebRTC video decoding: " + (_webRtcSwAtStart ? "software" : "hardware (graphics card)"));
                    if (firstLoad) SplashForm.Finish();
                    break;
                case "logLine": Diagnostics.Write("[ui] " + (string)m["msg"]); break;
                case "state":
                    Diagnostics.SetState((string)m["action"], (string)m["engine"], (bool?)m["tap"]);
                    Performance.UpdatePlaying((string)m["action"] != "idle" || _ffs.Count > 0);
                    if (_sys != null) _sys.Playing = (string)m["action"] != "idle" || _ffs.Count > 0;
                    if (Performance.Enabled) { RefreshWebPids(); Performance.ApplyToProcesses(HelperPids()); }
                    break;
                case "saveSettings":
                    var s = m["settings"].Deserialize<AppSettings>(JsonWeb);
                    if (s != null)
                    {
                        // these three are owned by the host (folder dialog / session box); older UIs don't send them
                        if (m["settings"]?["outputFolder"] == null) s.OutputFolder = _settings.OutputFolder;
                        if (m["settings"]?["sessionName"] == null) s.SessionName = _settings.SessionName;
                        if (m["settings"]?["sessionSubfolders"] == null) s.SessionSubfolders = _settings.SessionSubfolders;
                        _settings.CopyFrom(s); _settings.Save();
                    }
                    break;
                case "vlcPlay": _wantCaptions = (bool?)m["captions"] ?? false; _smooth = (bool?)m["smooth"] ?? false; _deint = (bool?)m["deinterlace"] ?? false; VlcPlay((string)m["url"], (int?)m["caching"] ?? 1000, HwMode(m["hw"]), m["srt"], (bool?)m["audioTap"] ?? true); break;
                case "ffPlay": await FfPlay((string)m["id"] ?? "main", (string)m["url"], m["srt"], (bool?)m["transcodeVideo"] ?? false); break;
                case "ffStop": FfStop((string)m["id"] ?? "main"); break;
                case "saveClip": SaveClip((string)m["id"], (string)m["reason"]); break;
                case "recStart": await RecStart(m); break;
                case "tray": _minToTray = (bool?)m["minimize"] ?? false; _closeToTray = (bool?)m["close"] ?? false; if (_minToTray || _closeToTray) EnsureTray(); if ((bool?)m["hideNow"] == true) HideToTray("Started by Windows: monitoring in the background."); break;
                case "autostart": try { SetAutoStart((bool?)m["on"] ?? false); } catch (Exception ex) { PageLog("Start with Windows: " + ex.Message, "err"); } Post(new { type = "autostartState", on = AutoStartOn() }); break;
                case "remote": RemoteSet((bool?)m["on"] ?? false, (int?)m["port"] ?? 8899, (string)m["pin"]); break;
                case "remoteStatus": RemoteStatus(m); break;
                case "updCheck": await UpdCheck((string)m["manifest"], (bool?)m["quiet"] ?? false); break;
                case "updInstall": await UpdInstall((string)m["manifest"], (bool?)m["allowUnsigned"] ?? false); break;
                case "showWindow": ShowFromTray(); break;
                case "recStop": RecStop(null); break;
                case "recChunk": RecChunk(((string)m["data"] ?? "").AsSpan()); break;
                case "perf":
                    Performance.KeepAwake = (bool?)m["keepAwake"] ?? true;
                    Performance.SetEnabled((bool?)m["on"] ?? false, HelperPids());
                    _srtStats = (bool?)m["srtStats"] ?? true;
                    if (_sys != null) _sys.SkipGpu = (bool?)m["light"] ?? false;
                    if (_tap != null) _tap.Light = (bool?)m["light"] ?? false;
                    _light = (bool?)m["light"] ?? false;
                    break;
                case "gpuPref":
                {
                    bool on = (bool?)m["on"] ?? false;
                    string ff = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamScope", "ffmpeg", "9.0.2", "ffmpeg.exe");
                    Performance.SetHighPerformanceGpu(on, Environment.ProcessPath, ff);
                    PageLog(on ? "High-performance GPU preference set (takes effect after restarting StreamScope)" : "GPU preference cleared (Windows decides)");
                    break;
                }
                case "memCheck": RunMemCheck(startup: false); break;
                case "wallWindow": if ((bool?)m["on"] ?? false) OpenWall((string)m["screen"]); else _wall?.Close(); break;
                case "screens": PostScreens(); break;
                case "identifyScreens": IdentifyScreens(); break;
                case "wallData": _wall?.Send(json); break;
                case "netCheck": { string nu = (string)m["url"]; _ = Task.Run(async () => { try { var r = await NetCheck.RunAsync(nu); Ui(() => Post(r)); } catch { } }); break; }
                case "notify": Notify((string)m["title"], (string)m["text"], (string)m["level"]); break;
                case "webhook": _ = Webhook((string)m["url"], m["payload"]); break;
                case "openPath": OpenPath((string)m["path"]); break;
                case "openUrl": OpenProjectUrl((string)m["url"]); break;
                case "pickFolder": PickFolder(); break;
                case "resetFolder": _settings.OutputFolder = ""; _settings.Save(); PostFolder(); PageLog("Files will be saved in " + OutRoot); break;
                case "session":
                    _settings.SessionName = ((string)m["name"] ?? "").Trim();
                    if (m["subfolders"] != null) _settings.SessionSubfolders = (bool)m["subfolders"];
                    _settings.Save();
                    PostFolder();
                    break;
                case "vlcStop": VlcStop(); break;
                case "firewallAllow": await FirewallAllow(); break;
                case "vlcPause": _player.Pause(); break;
                case "volume": _player.Volume = Math.Clamp((int?)m["v"] ?? 80, 0, 100); break;
                case "osd": SetOsd((string)m["text"]); break;
                case "vlcCaptions": _wantCaptions = (bool?)m["on"] ?? false; ApplyVlcCaptions(force: true); break;
                case "saveText": SaveText((string)m["prefix"] ?? "text", (string)m["text"] ?? "", (string)m["ext"] ?? "txt", (bool?)m["open"] ?? false); break;
                case "videoRect": PlaceVideo(m); break;
                case "fullscreen": SetFullscreen((bool?)m["on"] ?? false); break;
                case "openFile": OpenFile(); break;
                case "snapshot": Snapshot((string)m["dataUrl"]); break;
                case "clipboard": Clipboard.SetText((string)m["text"] ?? ""); break;
                case "psnrEst": QpProbe.Enabled = (bool?)m["on"] ?? false; break;
                case "timeSync": { var r = await Ntp.QueryAsync(); Ui(() => Post(new { type = "timeSync", ok = r.Ok, offsetMs = r.OffsetMs, delayMs = r.DelayMs, server = r.Server, error = r.Error })); break; }
                case "copyScreen": await CopyScreen((double?)m["top"] ?? 0, (double?)m["bottom"] ?? 0, (double?)m["dpr"] ?? 1); break;
                case "csvStart": CsvStart(); break;
                case "csvStop": CsvStop(); break;
                case "csvRow": CsvRow(m); break;
                case "whepOffer": await WhepOffer((string)m["id"] ?? "main", (string)m["url"], (string)m["sdp"]); break;
                case "whepStop": WhepStop((string)m["id"] ?? "main"); break;
            }
        }
        catch (Exception ex)
        {
            PageLog($"{type}: {ex.Message}", "err");
        }
    }

    private bool _initSent, _smooth, _deint, _webRtcSwAtStart;

    /// <summary>Memory check (at start and from This PC → Check memory): logs available memory and the biggest users.</summary>
    private void RunMemCheck(bool startup)
    {
        RefreshWebPids();   // StreamScope's own WebView2 processes, so its total is counted
        var pids = HelperPids().ToList();
        Task.Run(() => MemoryCheck.Run(null, pids)).ContinueWith(t => Ui(() =>
        {
            if (t.IsFaulted) { Diagnostics.Write("memory check failed: " + t.Exception?.GetBaseException().Message); return; }
            PageLog(MemoryCheck.Describe(t.Result), t.Result.Low ? "warn" : "");
            Post(new { type = "memCheck", startup, result = t.Result });
        }));
    }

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
                _tap.Light = _light;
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

    private int _vlcPlayGen;
    private void VlcPlay(string url, int caching, string hw, JsonNode srt, bool audioTap)
    {
        FfStop("main");
        VlcStop();
        int gen = ++_vlcPlayGen;
        if (_stopTask.IsCompleted) { VlcPlayNow(url, caching, hw, srt, audioTap); return; }
        // The previous stream's Stop() is still running (an unreachable source can take seconds): wait for it without
        // freezing the window, then play unless something newer happened meanwhile.
        var stopping = _stopTask;
        _ = Task.WhenAny(stopping, Task.Delay(5000)).ContinueWith(_ => Ui(() =>
        {
            if (gen != _vlcPlayGen) return;
            try { VlcPlayNow(url, caching, hw, srt, audioTap); }
            catch (Exception ex) { PageLog("Couldn't start VLC: " + ex.Message, "err"); PostEvent("error"); }
        }));
    }

    private void VlcPlayNow(string url, int caching, string hw, JsonNode srt, bool audioTap)
    {
        _stopTask.Wait(5000);   // normally already finished (see VlcPlay)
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
        if (_udpNic.TryGetValue(url, out var nic)) media.AddOption(":miface=" + nic.VlcName);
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
        if (UdpCheck.IsUdp(url))
            _ = UdpWatch(url, Environment.ProcessPath, () => _media == media, () => media.Statistics.ReadBytes > 0);
    }

    // ================================================================= UDP streams that never arrive
    private readonly Dictionary<string, UdpCheck.Nic> _udpNic = new();   // streams found on another connection than Windows' choice

    /// <summary>UDP has no connection to fail: when nothing arrives the players just wait. After a few seconds without
    /// data, look for the stream on every network connection and check whether Windows Firewall lets it in.</summary>
    private async Task UdpWatch(string url, string exe, Func<bool> current, Func<bool> hasData)
    {
        try
        {
            await Task.Delay(7000);
            if (IsDisposed || !current() || hasData()) return;
            PageLog("No data has arrived in 7 s: checking the network connections and Windows Firewall…", "warn");
            bool multicast = UdpCheck.TryParseMulticast(url, out var group, out int port);
            if (!multicast) port = Uri.TryCreate(url, UriKind.Absolute, out var u) && u.Port > 0 ? u.Port : 1234;
            // unicast isn't listened for: a second reader on the port could take the packets away from the player
            var (net, fw) = await Task.Run(() => (multicast ? UdpCheck.Run(group, port) : null, WinFirewall.Check(exe, port)));
            if (IsDisposed || !current() || hasData()) return;
            if (net?.Error != null) PageLog("The network connections couldn't be checked: " + net.Error, "warn");
            else if (net != null) PageLog($"Listened for {group}:{port} on {string.Join(", ", net.Tried)}: " + (net.Best == null ? "nothing arrived" : $"{net.Packets} packets on {net.Best.Name}"));
            PageLog($"Windows Firewall for {Path.GetFileName(exe)}: {fw.State}{(fw.Managed ? " (managed by your organisation)" : "")}");
            if (net?.Best != null && !net.OnDefault && !(_udpNic.TryGetValue(url, out var used) && used.Index == net.Best.Index))
            {
                _udpNic[url] = net.Best;
                Post(new { type = "udpRetry", url, nic = net.Best.Name });
                return;
            }
            bool blocked = fw.State is WinFirewall.State.Blocked or WinFirewall.State.NoRule;
            // our own test socket got the stream, so for the VLC engine (same program) the firewall isn't the problem
            if (net?.Best != null && (!blocked || exe == Environment.ProcessPath))
            {
                PageLog($"The stream is arriving on {net.Best.Name}, but the player hasn't been able to read it yet", "warn");
                return;
            }
            Post(new { type = "udpHelp", url, firewall = fw.State.ToString(), managed = fw.Managed });
        }
        catch (Exception ex) { PageLog("UDP check: " + ex.Message, "warn"); }
    }

    /// <summary>The page's "Allow" button: Windows asks for an administrator, then a second StreamScope changes the rules and exits.</summary>
    private async Task FirewallAllow()
    {
        try
        {
            string ff = await Task.Run(EnsureFfmpeg);
            var psi = new System.Diagnostics.ProcessStartInfo(Environment.ProcessPath) { UseShellExecute = true, Verb = "runas" };
            psi.ArgumentList.Add(WinFirewall.AllowSwitch);
            psi.ArgumentList.Add(Environment.ProcessPath);
            if (ff != null) psi.ArgumentList.Add(ff);
            using var p = System.Diagnostics.Process.Start(psi);
            await p.WaitForExitAsync();
            bool ok = p.ExitCode == 0;
            PageLog(ok ? "Windows Firewall now lets StreamScope receive UDP streams" : "Windows Firewall couldn't be changed", ok ? "" : "err");
            Post(new { type = "firewallDone", ok });
        }
        catch (System.ComponentModel.Win32Exception ex) when (ex.NativeErrorCode == 1223)   // "No" in the administrator prompt
        {
            PageLog("Windows Firewall wasn't changed: the administrator prompt was declined", "warn");
            Post(new { type = "firewallDone", ok = false });
        }
        catch (Exception ex) { PageLog("Windows Firewall: " + ex.Message, "err"); Post(new { type = "firewallDone", ok = false }); }
    }

    private void VlcStop()
    {
        _vlcPlayGen++;   // a play still waiting for the previous Stop() is cancelled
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

    private void SaveText(string prefix, string text, string ext = "txt", bool open = false)
    {
        string dir = OutDir();
        ext = ext is "html" or "csv" or "json" ? ext : "txt";
        prefix = Regex.Replace(prefix, @"[^A-Za-z0-9_-]+", "_");
        string file = Path.Combine(dir, $"{FilePrefix(prefix)}_{DateTime.Now:yyyyMMdd_HHmmss}.{ext}");
        File.WriteAllText(file, text, new UTF8Encoding(false));
        PageLog($"Saved {file}");
        Post(new { type = "fileSaved", prefix, file });
        if (open) try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(file) { UseShellExecute = true }); } catch { }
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
        if (_video.Bounds != r) _video.Bounds = r;
        bool visible = ((bool?)m["visible"] ?? false) && r.Width > 0 && r.Height > 0;
        if (_video.Visible != visible) { _video.Visible = visible; if (visible) _video.BringToFront(); }
    }

    // VLC timing warnings, counted so the page can explain choppy playback.
    private int _wLate, _wPcrLate, _wDeadlock, _wDisc, _wHw;
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, int> _logRepeat = new();
    private static readonly System.Text.RegularExpressions.Regex RepeatKey = new(@"[-\d.]+", System.Text.RegularExpressions.RegexOptions.Compiled);

    // Called from native VLC threads: an exception escaping here would terminate the process.
    private void OnVlcLog(object sender, LogEventArgs e)
    {
        try
        {
            if (e.Level < LogLevel.Warning) return;
            string text = e.Message ?? "";
            bool Has(string s) => text.Contains(s, StringComparison.OrdinalIgnoreCase);
            if (Has("too late to be displayed") || Has("picture is too late")) Interlocked.Increment(ref _wLate);
            else if (Has("is called too late")) Interlocked.Increment(ref _wPcrLate);
            else if (Has("buffer deadlock")) Interlocked.Increment(ref _wDeadlock);
            else if (Has("discontinuity")) Interlocked.Increment(ref _wDisc);
            else if (Has("not enough decoding slices") || Has("decoder surfaces")) Interlocked.Increment(ref _wHw);
            // VLC repeats some warnings many times a second: log the first, then every 100th with a count.
            string key = e.Module + ":" + RepeatKey.Replace(text, "#");
            if (_logRepeat.Count > 500) _logRepeat.Clear();   // messages with names or ids in them never repeat exactly: don't collect them for days
            int n = _logRepeat.AddOrUpdate(key, 1, (_, c) => c + 1);
            if (n != 1 && n % 100 != 0) return;
            string msg = $"[vlc {e.Module}] {text}{(n > 1 ? $" (×{n})" : "")}";
            string kind = e.Level == LogLevel.Error ? "err" : "warn";
            Ui(() => PageLog(msg, kind));
        }
        catch { }
    }

    // ================================================================= FFmpeg engine (one session per view: "main", "tile1".."tile4")
    private sealed class FfSession
    {
        public string Id;
        public FfmpegEngine Engine;
        public SrtReceiver Srt;
        public NetProbe Probe;
        public string Url;
        public HlsProxy.Session Proxy;
        public volatile bool Stopped;      // set by FfStop: the old FFmpeg may still log while it shuts down
    }
    private readonly Dictionary<string, FfSession> _ffs = new();
    private readonly System.Windows.Forms.Timer _ffTimer = new() { Interval = 1000 };
    private static string _ffVersion;
    private bool _srtStats = true;

    /// <summary>Per view: bumped by every FfPlay/FfStop, so a start that is still awaiting (FFmpeg unpack, SRT connect)
    /// can tell it was superseded and back out instead of leaving a second session running.</summary>
    private readonly Dictionary<string, int> _ffGen = new();
    private int BumpGen(string id) { int g = (_ffGen.TryGetValue(id, out var v) ? v : 0) + 1; _ffGen[id] = g; return g; }
    private bool Stale(string id, int gen) => !_ffGen.TryGetValue(id, out var v) || v != gen;

    private async Task FfPlay(string id, string url, JsonNode srt, bool transcode)
    {
        FfStop(id);
        int gen = BumpGen(id);
        if (id == "main") VlcStop();
        PageLog(id == "main" ? "Starting FFmpeg…" : $"[{id}] starting FFmpeg…");
        string exe = await Task.Run(EnsureFfmpeg);
        if (Stale(id, gen)) return;
        if (exe == null) { Post(new { type = "ffUnavailable", id, reason = "ffmpeg.exe is not available" }); return; }
        _ffVersion ??= await Task.Run(() => FfmpegVersion(exe));
        if (Stale(id, gen)) return;
        var opts = new FfmpegEngine.Options
        {
            TranscodeVideo = transcode,
            SrtLatencyMs = (int?)srt?["latency"],
            SrtPassphrase = (string)srt?["passphrase"],
            SrtKeyLength = (int?)srt?["keyLength"] ?? 0,
            SrtStreamId = (string)srt?["streamId"],
            FfmpegMajor = FfmpegEngine.MajorVersion(_ffVersion),
            Light = id != "main"   // Multiview tiles
        };
        var session = new FfSession { Id = id, Url = url };

        // SRT: receive with libsrt ourselves (link statistics + analysis of the original stream), feeding FFmpeg's stdin.
        // Falls back to FFmpeg's own SRT if the library is missing or the connection can't be made this way.
        if (url.StartsWith("srt://", StringComparison.OrdinalIgnoreCase) && _srtStats)
        {
            string dllDir = await Task.Run(EnsureSrtLibrary);
            if (Stale(id, gen)) return;
            if (dllDir != null && SrtReceiver.TryLoad(dllDir))
            {
                var rx = new SrtReceiver();
                try
                {
                    var so = new SrtReceiver.Options
                    {
                        LatencyMs = opts.SrtLatencyMs ?? 1000, Passphrase = opts.SrtPassphrase, KeyLength = opts.SrtKeyLength, StreamId = opts.SrtStreamId
                    };
                    await Task.Run(() => rx.Connect(url, so));
                    if (Stale(id, gen)) { rx.Dispose(); return; }   // stopped or restarted while connecting
                    session.Srt = rx;
                    opts.InputFromStdin = true;
                    PageLog($"{(id == "main" ? "" : $"[{id}] ")}SRT connected (libsrt): link statistics enabled");
                }
                catch (Exception ex)
                {
                    rx.Dispose();
                    PageLog($"SRT statistics receiver couldn't connect ({ex.Message}); letting FFmpeg receive SRT instead", "warn");
                }
            }
            else PageLog("SRT library unavailable (" + (SrtReceiver.LoadError ?? "not bundled") + "); FFmpeg receives SRT, without link statistics", "warn");
        }

        var eng = new FfmpegEngine();
        eng.Log += (msg, kind) => { if (!session.Stopped) Ui(() => PageLog(id == "main" ? msg : $"[{id}] {msg}", kind)); };
        eng.Exited += code => Ui(() => { if (_ffs.TryGetValue(id, out var cur) && cur.Engine == eng) Post(new { type = "ffExit", id, code }); });
        // HLS goes through the local relay: tokens reach every request, and ad markers / ID3 are read from the original segments
        string input = url;
        if (IsHttpHls(url))
        {
            var (ps, local) = HlsRelay.Open(url);
            // ad markers / ID3 are only shown for the main player; relay requests can run in parallel, so serialise
            if (id == "main")
            {
                ps.CueTag = (tag, _) => { lock (eng.Metadata) eng.Metadata.PlaylistTag(tag); };
                ps.SegmentData = (b, n) => { lock (eng.Metadata) eng.Metadata.Feed(b, n); eng.Qp.FeedTs(b, n); };
                eng.QpExternal = true;   // the original segments, so the estimate works even when the video is re-encoded
            }
            session.Proxy = ps;
            input = local;
        }
        if (_udpNic.TryGetValue(url, out var nic)) input = url + (url.Contains('?') ? "&" : "?") + "localaddr=" + nic.Address;
        try { eng.Start(exe, input, opts); }
        catch (Exception ex) { eng.Dispose(); session.Srt?.Dispose(); if (session.Proxy != null) HlsRelay.Close(session.Proxy); Post(new { type = "ffUnavailable", id, reason = ex.Message }); return; }
        if (session.Proxy != null) _ = Task.Delay(4000).ContinueWith(_ => Ui(() => { if (!session.Stopped && session.Proxy.Variant != null) PageLog($"HLS quality: {session.Proxy.Variant}"); }));
        session.Engine = eng;
        if (session.Srt != null)
        {
            session.Srt.Data += (b, n) => eng.WriteInput(b, n);
            session.Srt.Disconnected += reason => Ui(() =>
            {
                if (_ffs.TryGetValue(id, out var cur) && cur.Srt == session.Srt) { PageLog($"SRT {reason}", "err"); Post(new { type = "ffExit", id, code = -1 }); }
            });
        }
        session.Probe = NetProbe.TryCreate(url);
        if (_ffs.ContainsKey(id)) FfStop(id, keepGen: true);   // never two sessions for one view
        _ffs[id] = session;
        if (id == "main" && UdpCheck.IsUdp(url))
            _ = UdpWatch(url, exe, () => _ffs.TryGetValue(id, out var cur) && cur == session, () => eng.BytesOut > 0);
        RefreshFfPids();
        // a recording that was waiting for this stream to come back carries on in the new session
        if (id == "main" && _recMode == "tee" && _rec != null)
        {
            eng.Recorder = _rec;
            if (_recOrphanSince != null) { _recOrphanSince = null; PageLog("Recording continues after the reconnect"); }
        }
        if (id == "main") Diagnostics.SetState("FFmpeg playing " + url, "ffmpeg", false);
        Performance.UpdatePlaying(true);
        if (Performance.Enabled) Performance.ApplyToProcesses(HelperPids());
        Post(new { type = "ffReady", id, streamUrl = eng.StreamUrl, version = _ffVersion, srtStats = session.Srt != null });
        _ffTimer.Tick -= FfTick; _ffTimer.Tick += FfTick;
        _ffTimer.Start();
    }

    private void FfTick(object sender, EventArgs e)
    {
        if (_ffs.Count == 0) { _ffTimer.Stop(); return; }
        foreach (var s in _ffs.Values.ToList())
        {
            var eng = s.Engine;
            var pr = eng.LastProgress;
            double? speed = null;
            if (pr.TryGetValue("speed", out var sp) && double.TryParse(sp.TrimEnd('x', ' '), System.Globalization.NumberStyles.Float,
                    System.Globalization.CultureInfo.InvariantCulture, out var spd)) speed = spd;
            object probe = null;
            if (s.Probe != null)
            {
                var p = s.Probe.Snapshot();
                probe = new { last = p.last, avg = p.avg, jitter = p.jitter, loss = p.lossPct, samples = p.samples, method = s.Probe.Method };
            }
            Post(new
            {
                type = "ffStats", id = s.Id, bytes = eng.BytesOut, cc = eng.ContinityErrors, corrupt = eng.CorruptPackets, dts = eng.TimestampWarnings,
                speed, client = eng.HasClient, version = _ffVersion, probe,
                srt = s.Srt?.Poll(), ts = eng.Analyzer.Snapshot(), qp = eng.Qp.Summary(), tsSource = eng.AnalyzesInput ? "input" : "output",
                info = eng.Info, inputDrops = eng.InputDrops,
                meta = eng.Metadata.Drain(), metaCounts = new { scte35 = eng.Metadata.Scte35Count, id3 = eng.Metadata.Id3Count, scte35Pid = eng.Metadata.HasScte35Pid, id3Pid = eng.Metadata.HasId3Pid },
                relay = s.Proxy == null ? null : new { requests = s.Proxy.Requests, errors = s.Proxy.Errors, token = s.Proxy.Query.Length > 0 },
                captions = eng.Captions.Drain().Select(c => new { pts = c.Pts, text = c.Text }).ToArray(), capBase = eng.Captions.Base
            });
        }
    }

    private void FfStop(string id = null, bool keepGen = false)
    {
        var ids = id == null ? _ffs.Keys.Union(_ffGen.Keys).ToList() : new List<string> { id };
        foreach (var k in ids)
        {
            if (!keepGen) BumpGen(k);   // cancels a start that is still awaiting
            if (!_ffs.Remove(k, out var s)) continue;
            s.Stopped = true;
            s.Probe?.Dispose();
            if (s.Proxy != null) HlsRelay.Close(s.Proxy);
            if (k == "main" && _recMode == "tee")
            {
                // Usually a reconnect: keep the recording open and hand it to the next session. Pressing Stop sends
                // recStop separately; if no stream comes back within 30 s, the recording is closed.
                if (s.Engine != null) s.Engine.Recorder = null;
                var mark = _recOrphanSince = DateTime.Now;
                _ = Task.Delay(30000).ContinueWith(_ => Ui(() => { if (_recMode == "tee" && _recOrphanSince == mark) RecStop("the stream didn't come back within 30 s"); }));
            }
            var srt = s.Srt; var eng = s.Engine;
            Task.Run(() => { try { srt?.Dispose(); } catch { } try { eng?.Dispose(); } catch { } });
            if (k == "main") Diagnostics.SetState("idle", "", false);
        }
        RefreshFfPids();
        if (_ffs.Count == 0) _ffTimer.Stop();
    }
    private DateTime? _recOrphanSince;

    // ================================================================= HLS relay + recording
    private static HlsProxy _hlsRelay;
    private static HlsProxy HlsRelay => _hlsRelay ??= new HlsProxy();
    private static bool IsHttpHls(string url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var u) && (u.Scheme == "http" || u.Scheme == "https") && u.AbsolutePath.EndsWith(".m3u8", StringComparison.OrdinalIgnoreCase);

    private TsRecorder _rec;           // FFmpeg engine: its output is written as received
    private System.Diagnostics.Process _recProc;   // other engines: a separate FFmpeg copies the source
    private HlsProxy.Session _recProxy;
    private FileStream _recWebm;       // WebRTC: the page records with MediaRecorder and sends chunks
    private string _recMode, _recFile, _recDir;
    private DateTime _recT0;
    private long _recWebmBytes;

    private int _recGen;   // bumped by every RecStart and RecStop: a start still waiting when the user stops is abandoned

    private async Task RecStart(JsonNode m)
    {
        if (_recMode != null) RecStop(null);
        int gen = ++_recGen;
        string engine = (string)m["engine"] ?? "", url = (string)m["url"] ?? "";
        int split = Math.Clamp((int?)m["splitMin"] ?? 0, 0, 24 * 60), keepDays = Math.Clamp((int?)m["keepDays"] ?? 0, 0, 3650);
        if (keepDays > 0) { int n = await Task.Run(() => TsRecorder.Cleanup(OutRoot, keepDays)); if (n > 0) PageLog($"Deleted {n} recording(s) older than {keepDays} days"); if (gen != _recGen) return; }
        _recDir = OutDir("recordings");
        string stamp() => $"{FilePrefix("rec")}_{DateTime.Now:yyyyMMdd_HHmmss}";
        _recT0 = DateTime.Now;
        if (_ffs.TryGetValue("main", out var s) && s.Engine != null)
        {
            _rec = new TsRecorder(() => Path.Combine(_recDir, stamp() + ".ts"), split);
            _rec.FileClosed = f => Ui(() => Post(new { type = "fileSaved", prefix = "recording", file = f }));
            _rec.Failed = err => Ui(() => { if (_recMode == "tee") { PageLog("Recording stopped: couldn't write the file (" + err + ")", "err"); RecStop("write error"); } });
            s.Engine.Recorder = _rec;
            _recMode = "tee"; _recFile = _rec.CurrentFile;
        }
        else if (engine == "whep")
        {
            _recFile = Path.Combine(_recDir, stamp() + ".webm");
            _recWebm = new FileStream(_recFile, FileMode.Create, FileAccess.Write, FileShare.Read, 1 << 20);
            _recWebmBytes = 0; _recMode = "webm";
        }
        else
        {
            string exe = await Task.Run(EnsureFfmpeg);
            if (gen != _recGen) return;
            if (exe == null) { PageLog("Recording needs ffmpeg.exe, which isn't available", "err"); Post(new { type = "recStatus", on = false }); return; }
            string input = url;
            if (IsHttpHls(url)) { var (ps, local) = HlsRelay.Open(url); _recProxy = ps; input = local; }
            else if (url.StartsWith("srt://", StringComparison.OrdinalIgnoreCase))
            {
                var srt = m["srt"];
                input = FfmpegEngine.BuildInputUrl(url, new FfmpegEngine.Options { SrtLatencyMs = (int?)srt?["latency"], SrtPassphrase = (string)srt?["passphrase"], SrtKeyLength = (int?)srt?["keyLength"] ?? 0, SrtStreamId = (string)srt?["streamId"] });
            }
            // each (re)start writes a new file, so a restart after a dropout never overwrites what was recorded
            _recStartProc = () =>
            {
                var psi = new System.Diagnostics.ProcessStartInfo(exe) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true, RedirectStandardError = true };
                foreach (var a in new[] { "-hide_banner", "-loglevel", "error", "-i", input, "-map", "0:v?", "-map", "0:a?", "-c", "copy" }) psi.ArgumentList.Add(a);
                if (split > 0)
                {
                    _recFile = Path.Combine(_recDir, FilePrefix("rec") + "_%Y%m%d_%H%M%S.ts");
                    foreach (var a in new[] { "-f", "segment", "-segment_time", (split * 60).ToString(), "-reset_timestamps", "1", "-strftime", "1", _recFile }) psi.ArgumentList.Add(a);
                }
                else
                {
                    _recFile = Path.Combine(_recDir, stamp() + ".ts");
                    foreach (var a in new[] { "-f", "mpegts", _recFile }) psi.ArgumentList.Add(a);
                }
                var p = System.Diagnostics.Process.Start(psi);
                ChildJob.Track(p);
                p.EnableRaisingEvents = true;
                p.ErrorDataReceived += (_, e) => { if (!string.IsNullOrWhiteSpace(e.Data)) Diagnostics.Write("recorder: " + e.Data); };
                p.BeginErrorReadLine();
                p.Exited += (_, _) => Ui(() =>
                {
                    if (_recProc != p || _recMode != "proc") return;
                    // lost the stream: try again (new file) with a growing pause, for as long as the user is recording
                    _recRetries++;
                    int wait = Math.Min(60, 5 * _recRetries);
                    PageLog($"The recorder lost the stream; trying again in {wait} s (a new file is started)", "warn");
                    _ = Task.Delay(wait * 1000).ContinueWith(_ => Ui(() =>
                    {
                        if (_recMode != "proc" || _recProc != p) return;
                        try { _recProc = _recStartProc(); PageLog("Recording resumed: " + (split > 0 ? _recDir : _recFile)); }
                        catch (Exception ex) { PageLog("Recording couldn't restart: " + ex.Message, "err"); RecStop(null); }
                    }));
                });
                return p;
            };
            try { _recRetries = 0; _recProc = _recStartProc(); }
            catch (Exception ex) { PageLog("Recording failed to start: " + ex.Message, "err"); _recProc = null; Post(new { type = "recStatus", on = false }); return; }
            _recMode = "proc";
        }
        PageLog($"Recording to {(_recMode == "proc" && split > 0 ? _recDir : _recFile)}" + (split > 0 ? $" (new file every {split} min)" : ""));
        PostRecStatus();
    }

    private Func<System.Diagnostics.Process> _recStartProc;
    private DateTime _recSizeAt; private long _recSizeBytes;
    private int _recRetries;

    private void RecChunk(ReadOnlySpan<char> b64)
    {
        if (_recMode != "webm" || _recWebm == null || b64.IsEmpty) return;
        byte[] buf = System.Buffers.ArrayPool<byte>.Shared.Rent(b64.Length / 4 * 3 + 3);
        try { if (Convert.TryFromBase64Chars(b64, buf, out int n)) { _recWebm.Write(buf, 0, n); _recWebmBytes += n; } }
        catch { }
        finally { System.Buffers.ArrayPool<byte>.Shared.Return(buf); }
    }

    private void RecStop(string reason)
    {
        _recGen++;
        if (_recMode == null) return;
        string mode = _recMode, file = _recFile, dir = _recDir;
        _recMode = null;
        try
        {
            if (mode == "tee") { _recOrphanSince = null; foreach (var s in _ffs.Values) if (s.Engine?.Recorder == _rec) s.Engine.Recorder = null;
                var r = _rec; _rec = null; file = r?.CurrentFile ?? file;
                // flushing what's queued can take seconds on a slow share: not on the UI thread, unless the app is closing
                if (r != null) { if (_exiting || reason == "closing") r.Dispose(); else Task.Run(r.Dispose); } }
            else if (mode == "webm") { _recWebm?.Dispose(); _recWebm = null; }
            else if (mode == "proc")
            {
                var p = _recProc; _recProc = null;
                if (_recProxy != null) { var rp = _recProxy; _recProxy = null; Task.Delay(3000).ContinueWith(_ => HlsRelay.Close(rp)); }
                void finish() { try { p.StandardInput.Write('q'); p.StandardInput.Flush(); if (!p.WaitForExit(5000)) p.Kill(); } catch { } try { p.Dispose(); } catch { } }
                if (p != null) { if (_exiting || reason == "closing") finish(); else Task.Run(finish); }
                if (file != null && file.Contains('%')) file = dir;
            }
        }
        catch { }
        PageLog($"Recording stopped{(reason != null ? " (" + reason + ")" : "")}: {file}");
        Post(new { type = "recStatus", on = false });
        if (file != null) Post(new { type = "fileSaved", prefix = "recording", file });
    }

    private void PostRecStatus()
    {
        if (_recMode == null) return;
        long bytes = 0; string file = _recFile;
        try
        {
            if (_recMode == "tee" && _rec != null) { bytes = _rec.Bytes; file = _rec.CurrentFile; }
            else if (_recMode == "webm") bytes = _recWebmBytes;
            else if (_recDir != null)
            {
                // scanning the folder (possibly a network share) every 2 s is costly: refresh the size every 10 s
                if ((DateTime.Now - _recSizeAt).TotalSeconds >= 10)
                {
                    long b = 0;
                    foreach (var f in new DirectoryInfo(_recDir).GetFiles(FilePrefix("rec") + "_*")) if (f.LastWriteTime >= _recT0.AddSeconds(-2)) b += f.Length;
                    _recSizeBytes = b; _recSizeAt = DateTime.Now;
                }
                bytes = _recSizeBytes;
            }
        }
        catch { }
        Post(new { type = "recStatus", on = true, mode = _recMode, file, bytes, seconds = (int)(DateTime.Now - _recT0).TotalSeconds });
    }

    /// <summary>Saves the last 30 s (+10 s after) of a session's TS as a clip.</summary>
    private void SaveClip(string id, string reason)
    {
        if (!_ffs.TryGetValue(id ?? "main", out var s)) { PageLog("Clips need the FFmpeg engine (SRT and others played via FFmpeg)", "warn"); return; }
        string dir = OutDir("clips");
        string safe = Regex.Replace(reason ?? "clip", @"[^A-Za-z0-9_-]+", "_");
        string file = Path.Combine(dir, $"{FilePrefix("clip")}_{DateTime.Now:yyyyMMdd_HHmmss}_{safe}.ts");
        s.Engine.Ring.SaveClip(file, 10);
        _ = Task.Run(() => { int n = TsRecorder.PruneClips(dir); if (n > 0) Ui(() => PageLog($"Deleted {n} old clip(s) to keep the clips folder under 300 files / 3 GB")); });
        Post(new { type = "clipSaved", id, file });
        PageLog("Clip saved (last 30 s + next 10 s): " + file);
    }

    /// <summary>libsrt (SrtSharp's srt_swig_csharp.dll), embedded and unpacked on first use.</summary>
    private static readonly object _unpackLock = new();
    private static string EnsureSrtLibrary()
    {
        lock (_unpackLock) try
        {
            string local = Path.Combine(AppContext.BaseDirectory, "srt_swig_csharp.dll");
            if (File.Exists(local)) return AppContext.BaseDirectory;
            string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "StreamScope", "srt", "1.5.1");
            if (File.Exists(Path.Combine(dir, "srt_swig_csharp.dll"))) return dir;
            using var rs = Assembly.GetExecutingAssembly().GetManifestResourceStream("srt_swig_csharp.dll");
            if (rs == null) return null;
            Directory.CreateDirectory(dir);
            string tmp = Path.Combine(dir, "srt_swig_csharp.dll.tmp");
            using (var f = File.Create(tmp)) rs.CopyTo(f);
            File.Move(tmp, Path.Combine(dir, "srt_swig_csharp.dll"), true);
            return dir;
        }
        catch (Exception ex) { Diagnostics.Write("SRT library extraction failed: " + ex.Message); return null; }
    }

    /// <summary>Process ids of WebView2 and FFmpeg helpers (for Performance mode and CPU stats).</summary>
    private IEnumerable<int> HelperPids()
    {
        // called from the system monitor's thread too: read snapshots, never the live session dictionary
        var list = new List<int>(_ffPids);
        list.AddRange(_webPids);
        return list;
    }
    private volatile int[] _ffPids = Array.Empty<int>();
    /// <summary>UI thread only: publishes the FFmpeg process ids for other threads.</summary>
    private void RefreshFfPids() => _ffPids = _ffs.Values.Select(x => x.Engine?.ProcessId ?? 0).Where(p => p > 0).ToArray();
    private volatile int[] _webPids = Array.Empty<int>();

    private void RefreshWebPids()
    {
        try
        {
            var env = _web.CoreWebView2?.Environment;
            if (env == null) return;
            _webPids = env.GetProcessInfos().Select(p => p.ProcessId).ToArray();
        }
        catch { }
    }

    /// <summary>ffmpeg.exe next to StreamScope.exe wins; otherwise the bundled build, unpacked on first use.</summary>
    private static string EnsureFfmpeg()
    {
        lock (_unpackLock) try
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
    private readonly Dictionary<string, int> _whepGen = new();
    private async Task WhepOffer(string id, string url, string sdp)
    {
        WhepStop(id);
        int gen = _whepGen[id] = (_whepGen.TryGetValue(id, out int g) ? g : 0) + 1;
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
                Post(new { type = "whepError", id, message = $"HTTP {(int)resp.StatusCode} {resp.ReasonPhrase} {detail}".Trim() });
                return;
            }
            string res = resp.Headers.Location != null ? new Uri(uri, resp.Headers.Location).ToString() : null;
            if (_whepGen[id] != gen)
            {
                // a newer offer (or a stop) replaced this one while it waited: close this server session, keep the newer one's
                if (res != null) _ = Task.Run(async () => { try { await Http.DeleteAsync(res); } catch { } });
                return;
            }
            if (res != null) _whepResources[id] = res;
            Post(new { type = "whepAnswer", id, sdp = body });
        }
        catch (Exception ex)
        {
            Post(new { type = "whepError", id, message = ex is TaskCanceledException ? "request timed out" : ex.Message });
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

    private void WhepStop(string id = null)
    {
        foreach (var k in id == null ? _whepGen.Keys.ToList() : new List<string> { id }) _whepGen[k] = (_whepGen.TryGetValue(k, out int g) ? g : 0) + 1;
        var ids = id == null ? _whepResources.Keys.ToList() : new List<string> { id };
        foreach (var k in ids)
        {
            if (!_whepResources.Remove(k, out var res) || res == null) continue;
            _ = Task.Run(async () => { try { await Http.DeleteAsync(res); } catch { } });
        }
    }

    // ================================================================= alerts
    // ================================================================= tray, start with Windows, status page, updates
    private bool _minToTray, _closeToTray, _exiting;
    private StatusServer _status;

    private void EnsureTray()
    {
        if (_tray != null) { _tray.Visible = true; return; }
        _tray = new NotifyIcon { Icon = Program.AppIcon ?? SystemIcons.Application, Text = "SI StreamScope", Visible = true };
        var menu = new ContextMenuStrip();
        menu.Items.Add("Show StreamScope", null, (_, _) => ShowFromTray());
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Exit", null, (_, _) => { _exiting = true; ShowFromTray(); Close(); });
        _tray.ContextMenuStrip = menu;
        _tray.BalloonTipClicked += (_, _) => ShowFromTray();
        _tray.DoubleClick += (_, _) => ShowFromTray();
    }
    private void ShowFromTray()
    {
        Show(); ShowInTaskbar = true;
        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Activate();
    }
    private void HideToTray(string why)
    {
        EnsureTray();
        Hide();
        _tray.Text = "SI StreamScope (running)";
        if (why != null) _tray.ShowBalloonTip(3000, "StreamScope is still running", why, ToolTipIcon.Info);
    }
    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        if (_minToTray && WindowState == FormWindowState.Minimized && Visible) HideToTray(null);
        UpdateWinState();
    }

    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private static bool AutoStartOn()
    {
        try { using var k = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(RunKey); return k?.GetValue("StreamScope") is string v && v.Contains(Environment.ProcessPath ?? "\u0000", StringComparison.OrdinalIgnoreCase); }
        catch { return false; }
    }
    private static void SetAutoStart(bool on)
    {
        using var k = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(RunKey);
        if (on) k.SetValue("StreamScope", $"\"{Environment.ProcessPath}\" --watch"); else k.DeleteValue("StreamScope", false);
    }

    private void RemoteSet(bool on, int port, string pin)
    {
        _status?.Dispose(); _status = null;
        if (!on) { Post(new { type = "remoteState", on = false }); return; }
        try
        {
            _status = new StatusServer(Math.Clamp(port, 1024, 65535), pin);
            var urls = StatusServer.LocalAddresses().Select(a => $"http://{a}:{_status.Port}/").ToArray();
            Post(new { type = "remoteState", on = true, port = _status.Port, urls });
            PageLog("Status page on: " + string.Join("  ", urls) + " (allow StreamScope through Windows Firewall if asked)");
        }
        catch (Exception ex) { Post(new { type = "remoteState", on = false, error = ex.Message }); PageLog("Status page couldn't start: " + ex.Message, "err"); }
    }
    private void RemoteStatus(JsonNode m)
    {
        if (_status == null) return;
        Dictionary<string, byte[]> thumbs = null;
        if (m["thumbs"] is JsonObject th)
        {
            thumbs = new();
            foreach (var kv in th)
            {
                string d = (string)kv.Value; int c = d?.IndexOf(',') ?? -1;
                if (c > 0) try { thumbs[kv.Key] = Convert.FromBase64String(d[(c + 1)..]); } catch { }
            }
        }
        _status.Update(m["status"]?.ToJsonString(), thumbs);
    }

    private Updater.Info _updInfo;
    private async Task UpdCheck(string manifest, bool quiet)
    {
        var info = await Updater.Check(manifest);
        _updInfo = info;
        Post(new { type = "updInfo", info, quiet });
    }
    private async Task UpdInstall(string manifest, bool allowUnsigned)
    {
        try
        {
            if (_updInfo == null || !_updInfo.Newer) await UpdCheck(manifest, true);
            if (_updInfo == null || !_updInfo.Newer || _updInfo.DownloadUrl == null) { Post(new { type = "updError", message = _updInfo?.Error ?? "No newer version found." }); return; }
            string file = await Updater.Download(_updInfo, allowUnsigned, (got, total) => Ui(() => Post(new { type = "updProgress", got, total })));
            PageLog($"Update {_updInfo.Latest} downloaded and verified; restarting StreamScope…");
            Post(new { type = "updReady", version = _updInfo.Latest });
            await Task.Delay(800);
            string why = Updater.ApplyAndRestart(file, _updInfo.Latest);
            if (why != null) { Post(new { type = "updError", message = why }); PageLog("Update failed: " + why, "err"); return; }
            _exiting = true;
            Close();
        }
        catch (Exception ex) { Post(new { type = "updError", message = ex.Message }); PageLog("Update failed: " + ex.Message, "err"); }
    }

    private void Notify(string title, string text, string level)
    {
        try
        {
            EnsureTray();
            var icon = level switch { "err" => ToolTipIcon.Error, "warn" => ToolTipIcon.Warning, _ => ToolTipIcon.Info };
            _tray.ShowBalloonTip(5000, string.IsNullOrEmpty(title) ? "StreamScope" : title, string.IsNullOrEmpty(text) ? " " : text, icon);
        }
        catch (Exception ex) { Diagnostics.Write("Notification failed: " + ex.Message); }
    }

    private async Task Webhook(string url, JsonNode payload)
    {
        if (string.IsNullOrWhiteSpace(url) || !Uri.TryCreate(url, UriKind.Absolute, out var u) || (u.Scheme != "https" && u.Scheme != "http")) return;
        try
        {
            using var content = new StringContent(payload?.ToJsonString() ?? "{}", Encoding.UTF8, "application/json");
            var r = await Http.PostAsync(u, content);
            if (!r.IsSuccessStatusCode) PageLog($"Webhook returned HTTP {(int)r.StatusCode}", "warn");
        }
        catch (Exception ex) { PageLog("Webhook failed: " + ex.Message, "warn"); }
    }

    /// <summary>Opens a file StreamScope saved (report/clip/snapshot) or its folder. Only paths under Documents/Pictures\StreamScope.</summary>
    /// <summary>Opens a page of the StreamScope project (release page, notes) in the default browser; nothing else.</summary>
    private static void OpenProjectUrl(string url)
    {
        if (url == null || !url.StartsWith("https://github.com/" + Updater.Repo + "/", StringComparison.Ordinal) || !Uri.TryCreate(url, UriKind.Absolute, out _)) return;
        try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }

    private void OpenPath(string path)
    {
        try
        {
            string full = string.IsNullOrEmpty(path) || path == "*" ? "" : Path.GetFullPath(path);
            if (string.IsNullOrEmpty(path) || path == "*") full = Path.GetFullPath(CurrentOutPath());   // "*" = this session's folder
            var roots = new[] { DefaultOutRoot, Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyPictures), "StreamScope"), OutRoot };
            if (!roots.Any(r => full.StartsWith(Path.GetFullPath(r), StringComparison.OrdinalIgnoreCase))) return;
            if (!File.Exists(full) && !Directory.Exists(full) && full == Path.GetFullPath(CurrentOutPath())) Directory.CreateDirectory(full);
            if (File.Exists(full)) System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("explorer.exe", $"/select,\"{full}\"") { UseShellExecute = true });
            else if (Directory.Exists(full)) System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("explorer.exe", $"\"{full}\"") { UseShellExecute = true });
        }
        catch { }
    }

    // ================================================================= output folder / sessions
    private static string DefaultOutRoot => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments), "StreamScope");
    private string OutRoot
    {
        get
        {
            string f = _settings.OutputFolder;
            try { if (!string.IsNullOrWhiteSpace(f) && Path.IsPathFullyQualified(f)) return f; } catch { }
            return DefaultOutRoot;
        }
    }
    /// <summary>A session name made safe for a folder or file name ("" when none).</summary>
    private string SafeSession
    {
        get
        {
            string n = (_settings.SessionName ?? "").Trim();
            foreach (char c in Path.GetInvalidFileNameChars()) n = n.Replace(c, '_');
            n = Regex.Replace(n, @"\s+", " ").Trim(' ', '.');
            return n.Length > 80 ? n[..80].Trim() : n;
        }
    }
    /// <summary>Folder for this session's files (created if needed), optionally with a subfolder.</summary>
    private string OutDir(string sub = null)
    {
        string Build(string root)
        {
            string d = root;
            if (_settings.SessionSubfolders && SafeSession.Length > 0) d = Path.Combine(d, SafeSession);
            if (!string.IsNullOrEmpty(sub)) d = Path.Combine(d, sub);
            Directory.CreateDirectory(d);
            return d;
        }
        try { return Build(OutRoot); }
        catch (Exception ex) when (OutRoot != DefaultOutRoot)
        {
            // the chosen folder isn't reachable (unplugged drive, offline share, no permission): don't lose the file
            string d = Build(DefaultOutRoot);
            Ui(() => PageLog($"The save folder {OutRoot} isn't available ({ex.Message}); saved in {d} instead", "warn"));
            return d;
        }
    }
    /// <summary>File name prefix: session name (if any) + kind, e.g. "Morning Show_snapshot".</summary>
    private string FilePrefix(string kind) => SafeSession.Length > 0 ? $"{SafeSession}_{kind}" : kind;

    private void PickFolder()
    {
        using var dlg = new FolderBrowserDialog
        {
            Description = "Folder for StreamScope snapshots, reports, clips and CSV files",
            UseDescriptionForTitle = true, ShowNewFolderButton = true, SelectedPath = OutRoot
        };
        if (dlg.ShowDialog(this) != DialogResult.OK) return;
        _settings.OutputFolder = dlg.SelectedPath;
        _settings.Save();
        PostFolder();
        PageLog("Files will be saved in " + OutRoot);
    }
    private void PostFolder() => Post(new { type = "outFolder", root = OutRoot, isDefault = string.IsNullOrWhiteSpace(_settings.OutputFolder), current = CurrentOutPath() });
    private string CurrentOutPath() => _settings.SessionSubfolders && SafeSession.Length > 0 ? Path.Combine(OutRoot, SafeSession) : OutRoot;

    // ================================================================= This PC
    private void StartSystemMonitor()
    {
        _sys = new SystemMonitor(() => HelperPids()) { SkipGpu = _light };
        int n = 0;
        _sysTimer.Tick += (_, _) =>
        {
            if (++n % 5 == 1) { RefreshWebPids(); if (Performance.Enabled) Performance.ApplyToProcesses(HelperPids()); }
            PostRecStatus();
            // status page pictures are only worth making while someone has the page open
            bool viewers = _status != null && DateTime.UtcNow - _status.LastRequest < TimeSpan.FromSeconds(30);
            if (viewers != _statusViewers) { _statusViewers = viewers; Post(new { type = "remoteViewers", active = viewers }); }
            Post(new
            {
                type = "sysStats", pc = _sys.Last,
                perf = new { on = Performance.Enabled, keepAwake = Performance.KeepAwake, gpuPref = Performance.HighPerformanceGpuSet(Environment.ProcessPath) }
            });
        };
        _sysTimer.Start();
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
        string dir = OutDir("snapshots");
        string file = Path.Combine(dir, $"{FilePrefix("snapshot")}_{DateTime.Now:yyyyMMdd_HHmmss}.png");
        bool ok;
        if (!string.IsNullOrEmpty(dataUrl))
        {
            int comma = dataUrl.IndexOf(',');
            File.WriteAllBytes(file, Convert.FromBase64String(dataUrl[(comma + 1)..]));
            ok = true;
        }
        else ok = _player.TakeSnapshot(0, file, 0, 0);
        PageLog(ok ? $"Snapshot saved: {file}" : "Snapshot failed (no video?)", ok ? "" : "warn");
        if (ok) Post(new { type = "fileSaved", prefix = "snapshot", file });
    }

    /// <summary>
    /// Copy screen: copies what the window shows between the page's URL bar and status line to the clipboard. It is read from the screen,
    /// so the VLC video (a native surface over the page) and GPU-drawn video are in the picture as you see them.
    /// </summary>
    private async Task CopyScreen(double topCss, double bottomCss, double dpr)
    {
        try
        {
            if (WindowState == FormWindowState.Minimized || !Visible) { Post(new { type = "screenCopied", ok = false, error = "the window is minimized" }); return; }
            await Task.Delay(120);   // let the button's pressed look and any tooltip clear
            var client = RectangleToScreen(ClientRectangle);
            double k = dpr > 0 ? dpr : 1;
            int top = (int)Math.Round(Math.Max(0, topCss) * k), bottom = (int)Math.Round(Math.Max(0, bottomCss) * k);   // URL bar, status line
            var area = Rectangle.Intersect(new Rectangle(client.X, client.Y + top, client.Width, client.Height - top - bottom), SystemInformation.VirtualScreen);
            if (area.Width < 2 || area.Height < 2) { Post(new { type = "screenCopied", ok = false, error = "the window is off screen" }); return; }
            using var bmp = new Bitmap(area.Width, area.Height, System.Drawing.Imaging.PixelFormat.Format32bppRgb);
            using (var g = Graphics.FromImage(bmp)) g.CopyFromScreen(area.Location, Point.Empty, area.Size, CopyPixelOperation.SourceCopy);
            Clipboard.SetImage(bmp);
            PageLog($"Screen copied to the clipboard ({area.Width}×{area.Height})");
            Post(new { type = "screenCopied", ok = true, width = area.Width, height = area.Height });
        }
        catch (Exception ex) { Post(new { type = "screenCopied", ok = false, error = ex.Message }); }
    }

    private void CsvStart()
    {
        CsvStop(silent: true);
        string dir = OutDir();
        _csvPath = Path.Combine(dir, $"{FilePrefix("stats")}_{DateTime.Now:yyyyMMdd_HHmmss}.csv");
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

    // Minimised or hidden in the tray: tell the page (it stops drawing meters/scopes/graphs; monitoring and alerts
    // carry on) and let the browser trim its memory.
    private bool _winHidden, _statusViewers;
    private void UpdateWinState()
    {
        bool hidden = WindowState == FormWindowState.Minimized || !Visible;
        if (hidden == _winHidden) return;
        _winHidden = hidden;
        Post(new { type = "winState", hidden });
        try { if (_web.CoreWebView2 != null) _web.CoreWebView2.MemoryUsageTargetLevel = hidden ? CoreWebView2MemoryUsageTargetLevel.Low : CoreWebView2MemoryUsageTargetLevel.Normal; } catch { }
    }
    protected override void OnVisibleChanged(EventArgs e) { base.OnVisibleChanged(e); UpdateWinState(); }

    // ================================================================= wall display (second monitor)
    /// <summary>The other screen than the one StreamScope is on, in order; the main screen when there's only one.</summary>
    private Screen WallScreen(Screen after = null)
    {
        var main = Screen.FromControl(this);
        var others = Screen.AllScreens.Where(s => !s.DeviceName.Equals(main.DeviceName)).ToList();
        if (others.Count == 0) return main;
        if (after == null) return others[0];
        int i = others.FindIndex(s => s.DeviceName == after.DeviceName);
        return i >= 0 && i + 1 < others.Count ? others[i + 1] : (i == others.Count - 1 ? main : others[0]);
    }
    /// <summary>Windows' own display number (\\.\DISPLAY2 → 2), as in Settings → Display; else the position in the list.</summary>
    private static int ScreenNumber(Screen s)
    {
        var m = System.Text.RegularExpressions.Regex.Match(s.DeviceName ?? "", @"(\d+)\s*$");
        return m.Success ? int.Parse(m.Groups[1].Value) : Array.FindIndex(Screen.AllScreens, x => x.DeviceName == s.DeviceName) + 1;
    }
    private static string ScreenName(Screen s, Screen main) => $"display {ScreenNumber(s)} ({s.Bounds.Width}×{s.Bounds.Height}){(s.DeviceName == main.DeviceName ? ", the StreamScope screen" : "")}";
    private void PostScreens()
    {
        var main = Screen.FromControl(this);
        var list = Screen.AllScreens.OrderBy(ScreenNumber).Select(s =>
        {
            string side = s.Bounds.X >= main.Bounds.Right ? "right" : s.Bounds.Right <= main.Bounds.X ? "left" : s.Bounds.Y >= main.Bounds.Bottom ? "below" : s.Bounds.Bottom <= main.Bounds.Y ? "above" : "";
            return new
            {
                id = s.DeviceName, number = ScreenNumber(s), width = s.Bounds.Width, height = s.Bounds.Height, primary = s.Primary,
                here = s.DeviceName == main.DeviceName, side
            };
        }).ToList();
        Post(new { type = "screenList", screens = list });
    }
    /// <summary>Shows each monitor's display number in big type on that monitor for 3 seconds.</summary>
    private void IdentifyScreens()
    {
        foreach (var s in Screen.AllScreens)
        {
            var f = new Form
            {
                FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, ShowInTaskbar = false, TopMost = true,
                BackColor = Color.FromArgb(20, 20, 20), Opacity = 0.92, Size = new Size(320, 240)
            };
            f.Location = new Point(s.Bounds.X + (s.Bounds.Width - f.Width) / 2, s.Bounds.Y + (s.Bounds.Height - f.Height) / 2);
            f.Controls.Add(new Label
            {
                Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, ForeColor = Color.White,
                Font = new Font("Segoe UI", 96, FontStyle.Bold), Text = ScreenNumber(s).ToString()
            });
            f.Controls.Add(new Label { Dock = DockStyle.Bottom, Height = 34, TextAlign = ContentAlignment.MiddleCenter, ForeColor = Color.Silver, Font = new Font("Segoe UI", 11), Text = $"{s.Bounds.Width}×{s.Bounds.Height}{(s.Primary ? " · main display" : "")}" });
            f.Show();
            var t = new System.Windows.Forms.Timer { Interval = 3000 };
            t.Tick += (_, _) => { t.Stop(); t.Dispose(); var fonts = f.Controls.Cast<Control>().Select(c => c.Font).ToList(); f.Close(); foreach (var fo in fonts) fo.Dispose(); };
            t.Start();
        }
    }
    private void OpenWall(string pick = null)
    {
        if (_wall != null && !_wall.IsDisposed) { _wall.Activate(); return; }
        var env = _web.CoreWebView2?.Environment;
        if (env == null || _webDir == null) return;
        var main = Screen.FromControl(this);
        // the monitor picked in Options → Appearance, if it's connected; otherwise the first one StreamScope isn't on
        var chosen = string.IsNullOrEmpty(pick) || pick == "auto" ? null : Screen.AllScreens.FirstOrDefault(s => s.DeviceName == pick);
        var target = chosen ?? WallScreen();
        if (chosen == null && target.DeviceName == main.DeviceName) { Post(new { type = "wallState", open = false, single = true }); return; }   // one monitor: the page shows wall mode in its own window
        if (chosen == null && !string.IsNullOrEmpty(pick) && pick != "auto") PageLog("The monitor chosen for the wall display isn't connected; using another one", "warn");
        Post(new { type = "wallState", open = false, opening = true });
        _wall = new WallWindow(env, HostName, _webDir, OnWallMessage);
        _wall.PlaceOn(target, fullscreen: true);   // full screen on the chosen monitor (Esc closes it)
        _wall.FormClosed += (_, _) => { _wall = null; Post(new { type = "wallState", open = false }); };
        _wall.Show();
        Diagnostics.Write($"Wall display opened on {ScreenName(target, main)}");
    }
    private void OnWallMessage(string json)
    {
        JsonNode m; try { m = JsonNode.Parse(json); } catch { return; }
        switch ((string)m?["type"])
        {
            case "wallReady":
                var main = Screen.FromControl(this);
                Post(new { type = "wallState", open = true, screen = _wall?.Target != null ? ScreenName(_wall.Target, main) : "" });
                break;
            case "wallClose": _wall?.Close(); break;
            case "wallNext":
                if (_wall == null) break;
                var mainS = Screen.FromControl(this);
                var next = WallScreen(_wall.Target);
                _wall.PlaceOn(next, fullscreen: true);
                Post(new { type = "wallState", open = true, screen = ScreenName(next, mainS) });
                break;
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (_closeToTray && !_exiting && e.CloseReason == CloseReason.UserClosing)
        {
            e.Cancel = true;
            HideToTray("Monitoring continues in the background. Right-click the tray icon and choose Exit to quit.");
            return;
        }
        try { _wall?.Close(); } catch { }
        _status?.Dispose();
        _settings.Save();
        RecStop("closing");
        FfStop();
        _sysTimer.Stop();
        _sys?.Dispose();
        Performance.Shutdown();
        if (_tray != null) { _tray.Visible = false; _tray.Dispose(); }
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
