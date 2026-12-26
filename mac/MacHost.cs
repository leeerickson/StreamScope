using System.Net;
using System.Net.Http.Headers;
using System.Reflection;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Photino.NET;

namespace StreamScope;

/// <summary>
/// macOS shell: the Windows MainForm's job without WinForms, WebView2 or VLC. The interface (web/) runs in a native
/// WebKit window (Photino) and sends the same JSON messages; this class answers them using the shared engine code
/// (FfmpegEngine, HlsProxy, captions, SCTE-35/ID3, recorder, status page).
/// </summary>
public sealed class MacHost
{
    private readonly string _startUrl;
    private readonly bool _watch;
    private readonly AppSettings _settings = AppSettings.Load();
    private PhotinoWindow _win;
    private WebServer _server;
    private MacSystemMonitor _sys;
    private Timer _ffTimer, _sysTimer;
    private bool _webReady, _initSent;
    private readonly object _gate = new();   // all message handling and timer work runs under this lock

    private static readonly JsonSerializerOptions JsonWeb = new(JsonSerializerDefaults.Web);
    private static readonly HttpClient Http = new(new HttpClientHandler { AllowAutoRedirect = true }) { Timeout = TimeSpan.FromSeconds(15) };
    private readonly Dictionary<string, string> _whepResources = new();
    private StreamWriter _csv; private string _csvPath;
    private System.Diagnostics.Process _caffeinate;

    public static string AppVersion => (Assembly.GetExecutingAssembly().GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "1.0").Split('+')[0];
    private static string _uiSource = "built-in";

    public MacHost(string startUrl, bool watch) { _startUrl = startUrl; _watch = watch; }

    public void Run()
    {
        Diagnostics.SetState("idle", "", false);
        string webDir = ExtractWebAssets();
        _server = new WebServer(webDir);
        _win = new PhotinoWindow()
            .SetTitle("SI StreamScope " + AppVersion)
            .SetUseOsDefaultSize(false)
            .SetSize(1440, 880)
            .SetMinSize(820, 540)
            .Center()
            .SetResizable(true)
            .SetContextMenuEnabled(false)
            .SetDevToolsEnabled(Environment.GetEnvironmentVariable("STREAMSCOPE_DEVTOOLS") == "1")
            .SetMediaAutoplayEnabled(true)
            .SetGrantBrowserPermissions(true)
            .SetWebSecurityEnabled(false)
            .RegisterWebMessageReceivedHandler((_, msg) => { lock (_gate) OnWebMessage(msg); })
            .RegisterWindowClosingHandler((_, _) => { Shutdown(); return false; })
            .Load(new Uri(_server.BaseUrl + "index.html"));
        string icon = Path.Combine(AppContext.BaseDirectory, "..", "Resources", "StreamScope.icns");
        if (File.Exists(icon)) _win.SetIconFile(icon);
        new Thread(SendLoop) { IsBackground = true, Name = "page messages" }.Start();
        _sys = new MacSystemMonitor(HelperPids);
        Diagnostics.StartMemoryLog();
        _sysTimer = new Timer(_ => { lock (_gate) SysTick(); }, null, 2000, 2000);
        _ffTimer = new Timer(_ => { lock (_gate) FfTick(); }, null, 1000, 1000);
        _win.WaitForClose();
    }

    // ================================================================= interface files
    private static string ExtractWebAssets()
    {
        string dir = Path.Combine(AppDataDir, "web");
        if (Directory.Exists(dir)) { try { Directory.Delete(dir, true); } catch { } }
        Directory.CreateDirectory(dir);
        var asm = Assembly.GetExecutingAssembly();
        foreach (var name in asm.GetManifestResourceNames())
        {
            if (!name.StartsWith("web/")) continue;
            string target = Path.Combine(dir, name[4..]);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            using var s = asm.GetManifestResourceStream(name)!;
            using var f = File.Create(target);
            s.CopyTo(f);
        }
        try { var v = File.ReadAllLines(Path.Combine(dir, "ui-version.txt")).FirstOrDefault(l => l.StartsWith("version=")); if (v != null) _uiSource = "built-in " + v[8..]; } catch { }
        return dir;
    }

    public static string AppDataDir
    {
        get
        {
            string d = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Library", "Application Support", "StreamScope");
            Directory.CreateDirectory(d);
            return d;
        }
    }

    // ================================================================= page bridge
    // Messages to the page are queued and sent by one thread that never holds _gate. Photino delivers them on the
    // window's thread, which may itself be waiting for _gate (a page message being handled), so sending while
    // holding the lock would deadlock.
    private readonly System.Collections.Concurrent.BlockingCollection<string> _outbox = new(5000);
    private void Post(object msg)
    {
        if (!_webReady || _win == null) return;
        _outbox.TryAdd(JsonSerializer.Serialize(msg, JsonWeb));
    }
    private void SendLoop()
    {
        foreach (var json in _outbox.GetConsumingEnumerable())
            try { _win.SendWebMessage(json); } catch (Exception ex) { Diagnostics.Write("send to page: " + ex.Message); }
    }

    private void PageLog(string msg, string kind = "")
    {
        Diagnostics.Write($"[app{(kind == "" ? "" : " " + kind)}] {msg}");
        Post(new { type = "log", msg, kind });
    }

    /// <summary>Runs work that finishes later (engine callbacks, tasks) back under the host lock.</summary>
    private void Later(Action a) => Task.Run(() => { lock (_gate) { try { a(); } catch (Exception ex) { Diagnostics.Write("host: " + ex); } } });

    private void OnWebMessage(string json)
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
                    Post(new { type = "init", settings = _settings, url = firstLoad ? _startUrl : null, appVersion = AppVersion, ui = _uiSource, platform = "mac" });
                    PostFolder();
                    Post(new { type = "startup", watch = _watch && firstLoad, autostart = AutoStartOn(), version = AppVersion, computer = Environment.MachineName });
                    if (firstLoad) PageLog($"StreamScope {AppVersion} for Mac · interface: {_uiSource}");
                    if (firstLoad) RunMemCheck(true);
                    break;
                case "logLine": Diagnostics.Write("[ui] " + (string)m["msg"]); break;
                case "state": Diagnostics.SetState((string)m["action"], (string)m["engine"], false); break;
                case "saveSettings":
                    var s = m["settings"].Deserialize<AppSettings>(JsonWeb);
                    if (s != null)
                    {
                        if (m["settings"]?["outputFolder"] == null) s.OutputFolder = _settings.OutputFolder;
                        if (m["settings"]?["sessionName"] == null) s.SessionName = _settings.SessionName;
                        if (m["settings"]?["sessionSubfolders"] == null) s.SessionSubfolders = _settings.SessionSubfolders;
                        _settings.CopyFrom(s); _settings.Save();
                    }
                    break;
                case "vlcPlay": PageLog("The Mac version has no VLC engine; choose Auto or FFmpeg in the engine menu", "err"); break;
                case "vlcStop": case "vlcPause": case "volume": case "osd": case "vlcCaptions": case "videoRect": case "gpuPref": break;
                case "ffPlay": FfPlay((string)m["id"] ?? "main", (string)m["url"], m["srt"], (bool?)m["transcodeVideo"] ?? false); break;
                case "ffStop": FfStop((string)m["id"] ?? "main"); break;
                case "saveClip": SaveClip((string)m["id"], (string)m["reason"]); break;
                case "recStart": RecStart(m); break;
                case "recStop": RecStop(null); break;
                case "recChunk": RecChunk((string)m["data"]); break;
                case "tray": break;   // no tray on Mac; the Dock icon stays
                case "autostart": try { SetAutoStart((bool?)m["on"] ?? false); } catch (Exception ex) { PageLog("Start at login: " + ex.Message, "err"); } Post(new { type = "autostartState", on = AutoStartOn() }); break;
                case "remote": RemoteSet((bool?)m["on"] ?? false, (int?)m["port"] ?? 8899, (string)m["pin"]); break;
                case "remoteStatus": RemoteStatus(m); break;
                case "updCheck":
                    Post(new { type = "updInfo", quiet = (bool?)m["quiet"] ?? false, info = new { current = AppVersion, latest = AppVersion, newer = false, error = "The Mac version updates by downloading the new StreamScope.app." } });
                    break;
                case "updInstall": Post(new { type = "updError", message = "Download the new Mac version and replace StreamScope.app." }); break;
                case "showWindow": break;
                case "perf": KeepAwake(((bool?)m["on"] ?? false) && ((bool?)m["keepAwake"] ?? true)); break;
                case "memCheck": RunMemCheck(false); break;
                case "netCheck": { string nu = (string)m["url"]; _ = Task.Run(async () => { try { Post(await NetCheck.RunAsync(nu)); } catch { } }); break; }
                case "notify": Notify((string)m["title"], (string)m["text"]); break;
                case "webhook": _ = Webhook((string)m["url"], m["payload"]); break;
                case "openPath": OpenPath((string)m["path"]); break;
                case "openUrl":
                {
                    string u = (string)m["url"];
                    if (u != null && u.StartsWith("https://github.com/leeerickson/StreamScope/", StringComparison.Ordinal) && Uri.TryCreate(u, UriKind.Absolute, out _))
                        try { var psi = new System.Diagnostics.ProcessStartInfo("/usr/bin/open") { UseShellExecute = false }; psi.ArgumentList.Add(u); System.Diagnostics.Process.Start(psi); } catch { }
                    break;
                }
                case "pickFolder": PickFolder(); break;
                case "resetFolder": _settings.OutputFolder = ""; _settings.Save(); PostFolder(); PageLog("Files will be saved in " + OutRoot); break;
                case "session":
                    _settings.SessionName = ((string)m["name"] ?? "").Trim();
                    if (m["subfolders"] != null) _settings.SessionSubfolders = (bool)m["subfolders"];
                    _settings.Save(); PostFolder();
                    break;
                case "saveText": SaveText((string)m["prefix"] ?? "text", (string)m["text"] ?? "", (string)m["ext"] ?? "txt", (bool?)m["open"] ?? false); break;
                case "fullscreen": { bool on = (bool?)m["on"] ?? false; Task.Run(() => { try { _win.SetFullScreen(on); } catch { } }); break; }
                case "openFile": OpenFile(); break;
                case "snapshot": Snapshot((string)m["dataUrl"]); break;
                case "clipboard": Clipboard((string)m["text"] ?? ""); break;
                case "psnrEst": QpProbe.Enabled = (bool?)m["on"] ?? false; break;
                case "timeSync": Task.Run(async () => { var r = await Ntp.QueryAsync(); Later(() => Post(new { type = "timeSync", ok = r.Ok, offsetMs = r.OffsetMs, delayMs = r.DelayMs, server = r.Server, error = r.Error })); }); break;
                case "copyScreen": CopyScreen((double?)m["top"] ?? 0, (double?)m["bottom"] ?? 0, (double?)m["innerHeight"] ?? 0); break;
                case "csvStart": CsvStart(); break;
                case "csvStop": CsvStop(); break;
                case "csvRow": CsvRow(m); break;
                case "whepOffer": _ = WhepOffer((string)m["id"] ?? "main", (string)m["url"], (string)m["sdp"]); break;
                case "whepStop": WhepStop((string)m["id"] ?? "main"); break;
            }
        }
        catch (Exception ex) { PageLog($"{type}: {ex.Message}", "err"); }
    }

    // ================================================================= FFmpeg engine
    private sealed class FfSession { public string Id, Url; public FfmpegEngine Engine; public NetProbe Probe; public HlsProxy.Session Proxy; public volatile bool Stopped; }
    private readonly Dictionary<string, FfSession> _ffs = new();
    private static string _ffVersion;

    private void FfPlay(string id, string url, JsonNode srt, bool transcode)
    {
        FfStop(id);
        if (string.IsNullOrWhiteSpace(url)) return;
        PageLog(id == "main" ? "Starting FFmpeg…" : $"[{id}] starting FFmpeg…");
        string exe = FfmpegPath();
        if (exe == null) { Post(new { type = "ffUnavailable", id, reason = "ffmpeg is missing from StreamScope.app" }); return; }
        _ffVersion ??= FfmpegVersion(exe);
        var opts = new FfmpegEngine.Options
        {
            TranscodeVideo = transcode,
            SrtLatencyMs = (int?)srt?["latency"], SrtPassphrase = (string)srt?["passphrase"], SrtKeyLength = (int?)srt?["keyLength"] ?? 0, SrtStreamId = (string)srt?["streamId"],
            FfmpegMajor = FfmpegEngine.MajorVersion(_ffVersion),
            Light = id != "main"
        };
        if (url.StartsWith("srt://", StringComparison.OrdinalIgnoreCase))
            PageLog("SRT link statistics need libsrt, which the Mac version doesn't include yet; FFmpeg receives SRT if its build supports it", "warn");
        var session = new FfSession { Id = id, Url = url };
        var eng = new FfmpegEngine();
        eng.Log += (msg, kind) => { if (!session.Stopped) Later(() => PageLog(id == "main" ? msg : $"[{id}] {msg}", kind)); };
        eng.Exited += code => Later(() => { if (_ffs.TryGetValue(id, out var cur) && cur.Engine == eng) Post(new { type = "ffExit", id, code }); });
        string input = url;
        if (IsHttpHls(url))
        {
            var (ps, local) = HlsRelay.Open(url);
            ps.CueTag = (tag, _) => eng.Metadata.PlaylistTag(tag);
            ps.SegmentData = (b, n) => { eng.Metadata.Feed(b, n); eng.Qp.FeedTs(b, n); };
            eng.QpExternal = true;
            session.Proxy = ps; input = local;
        }
        try { eng.Start(exe, input, opts); }
        catch (Exception ex) { eng.Dispose(); Post(new { type = "ffUnavailable", id, reason = ex.Message }); return; }
        if (session.Proxy != null) _ = Task.Delay(4000).ContinueWith(_ => Later(() => { if (!session.Stopped && session.Proxy.Variant != null) PageLog($"HLS quality: {session.Proxy.Variant}"); }));
        session.Engine = eng;
        session.Probe = NetProbe.TryCreate(url);
        _ffs[id] = session;
        if (id == "main") Diagnostics.SetState("FFmpeg playing " + url, "ffmpeg", false);
        Post(new { type = "ffReady", id, streamUrl = eng.StreamUrl, version = _ffVersion, srtStats = false });
    }

    private void FfTick()
    {
        foreach (var s in _ffs.Values.ToList())
        {
            var eng = s.Engine;
            var pr = eng.LastProgress;
            double? speed = null;
            if (pr.TryGetValue("speed", out var sp) && double.TryParse(sp.TrimEnd('x', ' '), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var spd)) speed = spd;
            object probe = null;
            if (s.Probe != null) { var p = s.Probe.Snapshot(); probe = new { last = p.last, avg = p.avg, jitter = p.jitter, loss = p.lossPct, samples = p.samples, method = s.Probe.Method }; }
            Post(new
            {
                type = "ffStats", id = s.Id, bytes = eng.BytesOut, cc = eng.ContinityErrors, corrupt = eng.CorruptPackets, dts = eng.TimestampWarnings,
                speed, client = eng.HasClient, version = _ffVersion, probe, srt = (object)null, ts = eng.Analyzer.Snapshot(), qp = eng.Qp.Summary(), tsSource = eng.AnalyzesInput ? "input" : "output",
                info = eng.Info, inputDrops = eng.InputDrops,
                meta = eng.Metadata.Drain(), metaCounts = new { scte35 = eng.Metadata.Scte35Count, id3 = eng.Metadata.Id3Count, scte35Pid = eng.Metadata.HasScte35Pid, id3Pid = eng.Metadata.HasId3Pid },
                relay = s.Proxy == null ? null : new { requests = s.Proxy.Requests, errors = s.Proxy.Errors, token = s.Proxy.Query.Length > 0 },
                captions = eng.Captions.Drain().Select(c => new { pts = c.Pts, text = c.Text }).ToArray(), capBase = eng.Captions.Base
            });
        }
    }

    private void FfStop(string id = null)
    {
        var ids = id == null ? _ffs.Keys.ToList() : new List<string> { id };
        foreach (var k in ids)
        {
            if (!_ffs.Remove(k, out var s)) continue;
            s.Stopped = true;
            s.Probe?.Dispose();
            if (s.Proxy != null) HlsRelay.Close(s.Proxy);
            if (k == "main" && _recMode == "tee") RecStop("the stream stopped");
            var eng = s.Engine;
            Task.Run(() => { try { eng?.Dispose(); } catch { } });
            if (k == "main") Diagnostics.SetState("idle", "", false);
        }
    }

    private IEnumerable<int> HelperPids() { lock (_gate) return _ffs.Values.Select(s => s.Engine?.ProcessId ?? 0).Where(p => p > 0).ToList(); }

    private static HlsProxy _hlsRelay;
    private static HlsProxy HlsRelay => _hlsRelay ??= new HlsProxy();
    private static bool IsHttpHls(string url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var u) && (u.Scheme == "http" || u.Scheme == "https") && u.AbsolutePath.EndsWith(".m3u8", StringComparison.OrdinalIgnoreCase);

    /// <summary>ffmpeg inside the app bundle (Contents/Resources/ffmpeg), or next to the program for development.</summary>
    private static string FfmpegPath()
    {
        foreach (var p in new[] { Path.Combine(AppContext.BaseDirectory, "..", "Resources", "ffmpeg"), Path.Combine(AppContext.BaseDirectory, "ffmpeg") })
            if (File.Exists(p)) return Path.GetFullPath(p);
        return null;
    }

    private static string FfmpegVersion(string exe)
    {
        try
        {
            var p = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(exe, "-hide_banner -version") { RedirectStandardOutput = true, UseShellExecute = false });
            string first = p.StandardOutput.ReadLine() ?? ""; p.WaitForExit(3000); return first.Trim();
        }
        catch { return "ffmpeg"; }
    }

    // ================================================================= recording, clips
    private TsRecorder _rec;
    private System.Diagnostics.Process _recProc;
    private HlsProxy.Session _recProxy;
    private FileStream _recWebm;
    private string _recMode, _recFile, _recDir;
    private DateTime _recT0;
    private long _recWebmBytes;

    private void RecStart(JsonNode m)
    {
        if (_recMode != null) RecStop(null);
        string engine = (string)m["engine"] ?? "", url = (string)m["url"] ?? "";
        int split = Math.Clamp((int?)m["splitMin"] ?? 0, 0, 24 * 60), keepDays = Math.Clamp((int?)m["keepDays"] ?? 0, 0, 3650);
        if (keepDays > 0) { int n = TsRecorder.Cleanup(OutRoot, keepDays); if (n > 0) PageLog($"Deleted {n} recording(s) older than {keepDays} days"); }
        _recDir = OutDir("recordings");
        string stamp() => $"{FilePrefix("rec")}_{DateTime.Now:yyyyMMdd_HHmmss}";
        _recT0 = DateTime.Now;
        if (_ffs.TryGetValue("main", out var s) && s.Engine != null)
        {
            _rec = new TsRecorder(() => Path.Combine(_recDir, stamp() + ".ts"), split);
            _rec.FileClosed = f => Later(() => Post(new { type = "fileSaved", prefix = "recording", file = f }));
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
            string exe = FfmpegPath();
            if (exe == null) { PageLog("Recording needs ffmpeg, which isn't available", "err"); Post(new { type = "recStatus", on = false }); return; }
            string input = url;
            if (IsHttpHls(url)) { var (ps, local) = HlsRelay.Open(url); _recProxy = ps; input = local; }
            var psi = new System.Diagnostics.ProcessStartInfo(exe) { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardError = true };
            foreach (var a in new[] { "-hide_banner", "-loglevel", "error", "-i", input, "-map", "0:v?", "-map", "0:a?", "-c", "copy" }) psi.ArgumentList.Add(a);
            if (split > 0)
            {
                _recFile = Path.Combine(_recDir, FilePrefix("rec") + "_%Y%m%d_%H%M%S.ts");
                foreach (var a in new[] { "-f", "segment", "-segment_time", (split * 60).ToString(), "-reset_timestamps", "1", "-strftime", "1", _recFile }) psi.ArgumentList.Add(a);
            }
            else { _recFile = Path.Combine(_recDir, stamp() + ".ts"); foreach (var a in new[] { "-f", "mpegts", _recFile }) psi.ArgumentList.Add(a); }
            try
            {
                _recProc = System.Diagnostics.Process.Start(psi);
                _recProc.EnableRaisingEvents = true;
                var p = _recProc;
                _recProc.ErrorDataReceived += (_, e) => { if (!string.IsNullOrWhiteSpace(e.Data)) Diagnostics.Write("recorder: " + e.Data); };
                _recProc.BeginErrorReadLine();
                _recProc.Exited += (_, _) => Later(() => { if (_recProc == p && _recMode == "proc") { PageLog("Recording stopped: the recorder lost the stream", "warn"); RecStop(null); } });
            }
            catch (Exception ex) { PageLog("Recording failed to start: " + ex.Message, "err"); _recProc = null; Post(new { type = "recStatus", on = false }); return; }
            _recMode = "proc";
        }
        PageLog($"Recording to {(_recMode == "proc" && split > 0 ? _recDir : _recFile)}" + (split > 0 ? $" (new file every {split} min)" : ""));
        PostRecStatus();
    }

    private void RecChunk(string b64)
    {
        if (_recMode != "webm" || _recWebm == null || string.IsNullOrEmpty(b64)) return;
        try { var d = Convert.FromBase64String(b64); _recWebm.Write(d); _recWebmBytes += d.Length; } catch { }
    }

    private void RecStop(string reason)
    {
        if (_recMode == null) return;
        string mode = _recMode, file = _recFile, dir = _recDir;
        _recMode = null;
        try
        {
            if (mode == "tee") { foreach (var s in _ffs.Values) if (s.Engine?.Recorder == _rec) s.Engine.Recorder = null; _rec?.Dispose(); file = _rec?.CurrentFile ?? file; _rec = null; }
            else if (mode == "webm") { _recWebm?.Dispose(); _recWebm = null; }
            else if (mode == "proc")
            {
                var p = _recProc; _recProc = null;
                if (_recProxy != null) { var rp = _recProxy; _recProxy = null; Task.Delay(3000).ContinueWith(_ => HlsRelay.Close(rp)); }
                Task.Run(() => { try { p.StandardInput.Write('q'); p.StandardInput.Flush(); if (!p.WaitForExit(5000)) p.Kill(); } catch { } try { p.Dispose(); } catch { } });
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
            else if (_recDir != null) foreach (var f in new DirectoryInfo(_recDir).GetFiles(FilePrefix("rec") + "_*")) if (f.LastWriteTime >= _recT0.AddSeconds(-2)) bytes += f.Length;
        }
        catch { }
        Post(new { type = "recStatus", on = true, mode = _recMode, file, bytes, seconds = (int)(DateTime.Now - _recT0).TotalSeconds });
    }

    private void SaveClip(string id, string reason)
    {
        if (!_ffs.TryGetValue(id ?? "main", out var s)) { PageLog("Clips need the FFmpeg engine", "warn"); return; }
        string dir = OutDir("clips");
        string safe = Regex.Replace(reason ?? "clip", @"[^A-Za-z0-9_-]+", "_");
        string file = Path.Combine(dir, $"{FilePrefix("clip")}_{DateTime.Now:yyyyMMdd_HHmmss}_{safe}.ts");
        s.Engine.Ring.SaveClip(file, 10);
        _ = Task.Run(() => TsRecorder.PruneClips(dir));
        Post(new { type = "clipSaved", id, file });
        PageLog("Clip saved (last 30 s + next 10 s): " + file);
    }

    // ================================================================= WHEP signalling
    private async Task WhepOffer(string id, string url, string sdp)
    {
        lock (_gate) WhepStop(id);
        object reply;
        string location = null;
        try
        {
            var uri = new Uri(url);
            var resp = await PostSdp(uri, sdp, null);
            if (resp.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
            {
                string token = System.Web.HttpUtility.ParseQueryString(uri.Query)["token"];
                if (!string.IsNullOrEmpty(token)) resp = await PostSdp(uri, sdp, token);
            }
            string body = await resp.Content.ReadAsStringAsync();
            if (!resp.IsSuccessStatusCode)
                reply = new { type = "whepError", id, message = $"HTTP {(int)resp.StatusCode} {resp.ReasonPhrase} {(body.Length > 200 ? body[..200] : body)}".Trim() };
            else
            {
                if (resp.Headers.Location != null) location = new Uri(uri, resp.Headers.Location).ToString();
                reply = new { type = "whepAnswer", id, sdp = body };
            }
        }
        catch (Exception ex) { reply = new { type = "whepError", id, message = ex is TaskCanceledException ? "request timed out" : ex.Message }; }
        lock (_gate) { if (location != null) _whepResources[id] = location; Post(reply); }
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
        var ids = id == null ? _whepResources.Keys.ToList() : new List<string> { id };
        foreach (var k in ids)
        {
            if (!_whepResources.Remove(k, out var res) || res == null) continue;
            _ = Task.Run(async () => { try { await Http.DeleteAsync(res); } catch { } });
        }
    }

    // ================================================================= status page, login item, notifications, keep awake
    private StatusServer _status;

    private void RemoteSet(bool on, int port, string pin)
    {
        _status?.Dispose(); _status = null;
        if (!on) { Post(new { type = "remoteState", on = false }); return; }
        try
        {
            _status = new StatusServer(Math.Clamp(port, 1024, 65535), pin);
            var urls = StatusServer.LocalAddresses().Select(a => $"http://{a}:{_status.Port}/").ToArray();
            Post(new { type = "remoteState", on = true, port = _status.Port, urls });
            PageLog("Status page on: " + string.Join("  ", urls) + " (allow incoming connections if macOS asks)");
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
            foreach (var kv in th) { string d = (string)kv.Value; int c = d?.IndexOf(',') ?? -1; if (c > 0) try { thumbs[kv.Key] = Convert.FromBase64String(d[(c + 1)..]); } catch { } }
        }
        _status.Update(m["status"]?.ToJsonString(), thumbs);
    }

    private static string LaunchAgent => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Library", "LaunchAgents", "com.streamscope.app.plist");
    private static bool AutoStartOn() => File.Exists(LaunchAgent);
    private static void SetAutoStart(bool on)
    {
        if (!on) { if (File.Exists(LaunchAgent)) File.Delete(LaunchAgent); return; }
        Directory.CreateDirectory(Path.GetDirectoryName(LaunchAgent)!);
        string exe = System.Security.SecurityElement.Escape(Environment.ProcessPath ?? "");
        File.WriteAllText(LaunchAgent, $"""
            <?xml version="1.0" encoding="UTF-8"?>
            <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
            <plist version="1.0"><dict>
              <key>Label</key><string>com.streamscope.app</string>
              <key>ProgramArguments</key><array><string>{exe}</string><string>--watch</string></array>
              <key>RunAtLoad</key><true/>
            </dict></plist>
            """);
    }

    private void Notify(string title, string text)
    {
        static string Q(string s) => (s ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"");
        try
        {
            var psi = new System.Diagnostics.ProcessStartInfo("/usr/bin/osascript") { UseShellExecute = false };
            psi.ArgumentList.Add("-e");
            psi.ArgumentList.Add($"display notification \"{Q(text)}\" with title \"{Q(string.IsNullOrEmpty(title) ? "StreamScope" : title)}\"");
            System.Diagnostics.Process.Start(psi)?.Dispose();
        }
        catch (Exception ex) { Diagnostics.Write("Notification failed: " + ex.Message); }
    }

    /// <summary>Performance mode's "keep the Mac awake": macOS's caffeinate, tied to this process.</summary>
    private void KeepAwake(bool on)
    {
        if (on && _caffeinate == null)
        {
            try
            {
                var psi = new System.Diagnostics.ProcessStartInfo("/usr/bin/caffeinate") { UseShellExecute = false };
                foreach (var a in new[] { "-d", "-i", "-w", Environment.ProcessId.ToString() }) psi.ArgumentList.Add(a);
                _caffeinate = System.Diagnostics.Process.Start(psi);
            }
            catch (Exception ex) { Diagnostics.Write("caffeinate: " + ex.Message); }
        }
        else if (!on && _caffeinate != null) { try { _caffeinate.Kill(); _caffeinate.Dispose(); } catch { } _caffeinate = null; }
    }

    private async Task Webhook(string url, JsonNode payload)
    {
        if (string.IsNullOrWhiteSpace(url) || !Uri.TryCreate(url, UriKind.Absolute, out var u) || (u.Scheme != "https" && u.Scheme != "http")) return;
        try
        {
            using var content = new StringContent(payload?.ToJsonString() ?? "{}", Encoding.UTF8, "application/json");
            var r = await Http.PostAsync(u, content);
            if (!r.IsSuccessStatusCode) Later(() => PageLog($"Webhook returned HTTP {(int)r.StatusCode}", "warn"));
        }
        catch (Exception ex) { Later(() => PageLog("Webhook failed: " + ex.Message, "warn")); }
    }

    /// <summary>
    /// Copy screen: macOS's screencapture copies the window area below the page's URL bar straight to the clipboard.
    /// The first time, macOS asks to allow Screen Recording for StreamScope.
    /// </summary>
    private void CopyScreen(double topCss, double bottomCss, double innerHeight)
    {
        Task.Run(() =>
        {
            try
            {
                var loc = _win.Location; var size = _win.Size;          // window frame, in points
                double titleBar = innerHeight > 0 ? Math.Max(0, size.Height - innerHeight) : 28;
                int x = loc.X, y = (int)Math.Round(loc.Y + titleBar + topCss), w = size.Width, h = (int)Math.Round(size.Height - titleBar - topCss - Math.Max(0, bottomCss));
                if (w < 2 || h < 2) { Later(() => Post(new { type = "screenCopied", ok = false, error = "nothing to copy" })); return; }
                Thread.Sleep(120);
                var psi = new System.Diagnostics.ProcessStartInfo("/usr/sbin/screencapture") { UseShellExecute = false };
                foreach (var a in new[] { "-c", "-x", "-R", $"{x},{y},{w},{h}" }) psi.ArgumentList.Add(a);
                using var p = System.Diagnostics.Process.Start(psi);
                bool ok = p != null && p.WaitForExit(10000) && p.ExitCode == 0;
                Later(() => Post(ok ? new { type = "screenCopied", ok = true, error = (string)null } : new { type = "screenCopied", ok = false, error = "screencapture failed (allow Screen Recording for StreamScope in System Settings › Privacy & Security)" }));
            }
            catch (Exception ex) { Later(() => Post(new { type = "screenCopied", ok = false, error = ex.Message })); }
        });
    }

    private static void Clipboard(string text)
    {
        try
        {
            var p = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("/usr/bin/pbcopy") { UseShellExecute = false, RedirectStandardInput = true });
            p.StandardInput.Write(text); p.StandardInput.Close(); p.WaitForExit(2000); p.Dispose();
        }
        catch { }
    }

    // ================================================================= files and folders
    private static string DefaultOutRoot => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "Documents", "StreamScope");
    private string OutRoot
    {
        get { string f = _settings.OutputFolder; try { if (!string.IsNullOrWhiteSpace(f) && Path.IsPathFullyQualified(f)) return f; } catch { } return DefaultOutRoot; }
    }
    private string SafeSession
    {
        get
        {
            string n = (_settings.SessionName ?? "").Trim();
            foreach (char c in Path.GetInvalidFileNameChars().Concat(new[] { ':' })) n = n.Replace(c, '_');
            n = Regex.Replace(n, @"\s+", " ").Trim(' ', '.');
            return n.Length > 80 ? n[..80].Trim() : n;
        }
    }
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
            string d = Build(DefaultOutRoot);
            PageLog($"The save folder {OutRoot} isn't available ({ex.Message}); saved in {d} instead", "warn");
            return d;
        }
    }
    private string FilePrefix(string kind) => SafeSession.Length > 0 ? $"{SafeSession}_{kind}" : kind;
    private void PostFolder() => Post(new { type = "outFolder", root = OutRoot, isDefault = string.IsNullOrWhiteSpace(_settings.OutputFolder), current = CurrentOutPath() });
    private string CurrentOutPath() => _settings.SessionSubfolders && SafeSession.Length > 0 ? Path.Combine(OutRoot, SafeSession) : OutRoot;

    private void PickFolder()
    {
        string start = OutRoot;
        Task.Run(async () =>
        {
            string[] r = null;
            try { r = await _win.ShowOpenFolderAsync("Folder for StreamScope snapshots, reports, clips and recordings", start, false); } catch (Exception ex) { Diagnostics.Write("folder dialog: " + ex.Message); }
            if (r == null || r.Length == 0 || string.IsNullOrEmpty(r[0])) return;
            lock (_gate) { _settings.OutputFolder = r[0]; _settings.Save(); PostFolder(); PageLog("Files will be saved in " + OutRoot); }
        });
    }

    private void OpenFile()
    {
        Task.Run(async () =>
        {
            string[] r = null;
            try { r = await _win.ShowOpenFileAsync("Open a media file", null, false, null); } catch (Exception ex) { Diagnostics.Write("file dialog: " + ex.Message); }
            if (r == null || r.Length == 0 || string.IsNullOrEmpty(r[0])) return;
            lock (_gate) Post(new { type = "fileChosen", path = r[0] });
        });
    }

    /// <summary>Shows a saved file in Finder (or opens the session folder). Only paths under the save folders.</summary>
    private void OpenPath(string path)
    {
        try
        {
            string full = string.IsNullOrEmpty(path) || path == "*" ? Path.GetFullPath(CurrentOutPath()) : Path.GetFullPath(path);
            var roots = new[] { DefaultOutRoot, OutRoot };
            if (!roots.Any(r => full.StartsWith(Path.GetFullPath(r), StringComparison.Ordinal))) return;
            if (!File.Exists(full) && !Directory.Exists(full) && full == Path.GetFullPath(CurrentOutPath())) Directory.CreateDirectory(full);
            var psi = new System.Diagnostics.ProcessStartInfo("/usr/bin/open") { UseShellExecute = false };
            if (File.Exists(full)) { psi.ArgumentList.Add("-R"); psi.ArgumentList.Add(full); }
            else if (Directory.Exists(full)) psi.ArgumentList.Add(full);
            else return;
            System.Diagnostics.Process.Start(psi)?.Dispose();
        }
        catch { }
    }

    private void SaveText(string prefix, string text, string ext, bool open)
    {
        string dir = OutDir();
        ext = ext is "html" or "csv" or "json" ? ext : "txt";
        prefix = Regex.Replace(prefix, @"[^A-Za-z0-9_-]+", "_");
        string file = Path.Combine(dir, $"{FilePrefix(prefix)}_{DateTime.Now:yyyyMMdd_HHmmss}.{ext}");
        File.WriteAllText(file, text, new UTF8Encoding(false));
        PageLog($"Saved {file}");
        Post(new { type = "fileSaved", prefix, file });
        if (open)
        {
            try { var psi = new System.Diagnostics.ProcessStartInfo("/usr/bin/open") { UseShellExecute = false }; psi.ArgumentList.Add(file); System.Diagnostics.Process.Start(psi)?.Dispose(); } catch { }
        }
    }

    private void Snapshot(string dataUrl)
    {
        if (string.IsNullOrEmpty(dataUrl)) { PageLog("Snapshot failed (no video?)", "warn"); return; }
        string file = Path.Combine(OutDir("snapshots"), $"{FilePrefix("snapshot")}_{DateTime.Now:yyyyMMdd_HHmmss}.png");
        File.WriteAllBytes(file, Convert.FromBase64String(dataUrl[(dataUrl.IndexOf(',') + 1)..]));
        PageLog($"Snapshot saved: {file}");
        Post(new { type = "fileSaved", prefix = "snapshot", file });
    }

    private void CsvStart()
    {
        CsvStop(silent: true);
        _csvPath = Path.Combine(OutDir(), $"{FilePrefix("stats")}_{DateTime.Now:yyyyMMdd_HHmmss}.csv");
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
        if (_csv.BaseStream.Position == 0 && m["header"] is JsonArray h) _csv.WriteLine(string.Join(",", h.Select(Cell)));
        if (m["row"] is JsonArray row) _csv.WriteLine(string.Join(",", row.Select(Cell)));
    }

    /// <summary>Memory check; the Mac's figures come from the system monitor (its first sample needs a moment at start).</summary>
    private void RunMemCheck(bool startup)
    {
        var pids = HelperPids().ToList();
        Task.Run(async () =>
        {
            if (startup) await Task.Delay(3000);
            var r = MemoryCheck.Run(() => { var s = _sys?.Last; return s == null || s.MemTotalGb <= 0 ? (0, 0) : (s.MemTotalGb, s.MemTotalGb * (100 - s.MemLoad) / 100); }, pids);
            Later(() => { PageLog(MemoryCheck.Describe(r), r.Low ? "warn" : ""); Post(new { type = "memCheck", startup, result = r }); });
        });
    }

    // ================================================================= timers, shutdown
    private void SysTick()
    {
        PostRecStatus();
        Post(new { type = "sysStats", pc = _sys?.Last, perf = new { on = _caffeinate != null, keepAwake = _caffeinate != null, gpuPref = false } });
    }

    private bool _shutDown;
    private void Shutdown()
    {
        lock (_gate)
        {
            if (_shutDown) return; _shutDown = true;
            _webReady = false;
            _ffTimer?.Dispose(); _sysTimer?.Dispose();
            _status?.Dispose();
            _settings.Save();
            RecStop("closing");
            foreach (var s in _ffs.Values.ToList()) { try { s.Probe?.Dispose(); s.Engine?.Dispose(); } catch { } }
            _ffs.Clear();
            CsvStop(silent: true);
            WhepStop();
            KeepAwake(false);
            _sys?.Dispose();
            _server?.Dispose();
            _outbox.CompleteAdding();
            Diagnostics.CleanExit();
        }
    }
}
