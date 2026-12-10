using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using LibVLCSharp.Shared;
using LibVLCSharp.MAUI;

namespace StreamScope;

/// <summary>
/// The phone host. The StreamScope web interface runs in a HybridWebView and talks to this page with the same JSON
/// messages it sends the desktop hosts (web/mobile-bridge.js gives it the window.chrome.webview shape). VLC draws its
/// picture in a native view laid over the web view at the rectangle the page reports (videoRect), as on Windows.
/// </summary>
public sealed class MainPage : ContentPage
{
    private static readonly JsonSerializerOptions JsonWeb = new(JsonSerializerDefaults.Web);
    private readonly HybridWebView _web;
    private readonly AbsoluteLayout _overlay;
    private readonly VideoView _video;
    private readonly AppSettings _settings = AppSettings.Load();
    private bool _webReady, _initSent;

    private LibVLC _libVlc;
    private MediaPlayer _player;
    private Media _media;
    private MediaStats _prev;
    private bool _havePrev;
    private float _bufferPct = 100;
    private DateTime _lastTick;
    private NetProbe _probe;
    private IDispatcherTimer _vlcTimer;
    private bool _wantCaptions;
    private int _wLate, _wPcrLate, _wDisc, _vlcWarnLogged;
    private Task _stopTask = Task.CompletedTask;
    // SRT: LibVLC for Android/iOS has no SRT module, so libsrt receives it and VLC reads the TS from a pipe
    private SrtReceiver _srt;
    private SrtPipe _srtPipe;
    private StreamMediaInput _srtInput;
    private long _srtPrevBytes;
    private int _playGen;

    private StreamWriter _csv;
    private string _csvPath;

    public MainPage()
    {
        Diagnostics.Start();
        BackgroundColor = Color.FromArgb("#23213D");
        _web = new HybridWebView { HybridRoot = "web", DefaultFile = "index.html" };
        // Android delivers page messages on a background thread: handle them all on the UI thread, since they move and
        // show/hide the video view (a SurfaceView changed from another thread may never get its surface: no picture)
        _web.RawMessageReceived += (_, e) => MainThread.BeginInvokeOnMainThread(() => OnWebMessage(e.Message));
        // no BackgroundColor: on Android the video is a SurfaceView and a background would paint over the picture
        _video = new VideoView { InputTransparent = true, TranslationX = -100000 };   // parked off screen until a stream plays
#if ANDROID
        // VLC's surface lives behind the window; lift it into the media-overlay layer so it shows above the WebView
        _video.HandlerChanged += (_, _) => { if (_video.Handler?.PlatformView is Android.Views.View v) LiftSurfaces(v); };
#endif
        _overlay = new AbsoluteLayout { InputTransparent = true, CascadeInputTransparent = true };
        _overlay.Children.Add(_video);
        var grid = new Grid();
        grid.Children.Add(_web);
        grid.Children.Add(_overlay);
        Content = grid;
        MobileInfo.UrlOpened += url => { if (_webReady) Post(new { type = "fileChosen", path = url }); };
        // keep the page clear of the status bar and the home indicator
        Padding = new Thickness(0);
    }

#if ANDROID
    private static void LiftSurfaces(Android.Views.View v)
    {
        if (v is Android.Views.SurfaceView sv) sv.SetZOrderMediaOverlay(true);
        if (v is Android.Views.ViewGroup g) for (int i = 0; i < g.ChildCount; i++) LiftSurfaces(g.GetChildAt(i));
    }
#endif

    // ================================================================= page bridge
    private void Post(object msg)
    {
        if (!_webReady) return;
        string json = JsonSerializer.Serialize(msg, JsonWeb);
        MainThread.BeginInvokeOnMainThread(() => { try { _web.SendRawMessage(json); } catch { } });
    }
    private void PostEvent(string ev) => Post(new { type = "vlcEvent", ev });
    private void PageLog(string msg, string kind = "")
    {
        Diagnostics.Write($"[app{(kind == "" ? "" : " " + kind)}] {msg}");
        Post(new { type = "log", msg, kind });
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
                    Post(new { type = "init", settings = _settings, url = MobileInfo.TakePendingUrl(), appVersion = MobileInfo.AppVersion, ui = "built-in", platform = "mobile" });
                    Post(new { type = "outFolder", root = OutRoot, isDefault = true, current = OutRoot });
                    Post(new { type = "startup", watch = false, autostart = false, version = MobileInfo.AppVersion, computer = DeviceInfo.Current.Name });
                    if (firstLoad) PageLog($"StreamScope {MobileInfo.AppVersion} for {MobileInfo.Platform} · {DeviceInfo.Current.Manufacturer} {DeviceInfo.Current.Model}, {MobileInfo.Platform} {DeviceInfo.Current.VersionString}");
                    break;
                case "logLine": Diagnostics.Write("[ui] " + (string)m["msg"]); break;
                case "state": Diagnostics.SetState((string)m["action"], (string)m["engine"], false); break;
                case "saveSettings":
                    var s = m["settings"].Deserialize<AppSettings>(JsonWeb);
                    if (s != null)
                    {
                        if (m["settings"]?["sessionName"] == null) s.SessionName = _settings.SessionName;
                        if (m["settings"]?["sessionSubfolders"] == null) s.SessionSubfolders = _settings.SessionSubfolders;
                        s.OutputFolder = "";
                        _settings.CopyFrom(s); _settings.Save();
                    }
                    break;
                case "session":
                    _settings.SessionName = ((string)m["name"] ?? "").Trim();
                    if (m["subfolders"] != null) _settings.SessionSubfolders = (bool?)m["subfolders"] ?? true;
                    _settings.Save();
                    break;
                case "vlcPlay":
                    _wantCaptions = (bool?)m["captions"] ?? false;
                    await VlcPlay((string)m["url"], (int?)m["caching"] ?? 1000, HwAllowed(m["hw"]), m["srt"], (bool?)m["audioTap"] ?? true, (bool?)m["hls"] ?? false);
                    break;
                case "vlcStop": VlcStop(); break;
                case "vlcFrameReq": VlcFrame(); break;
                case "hlsRelay": HlsRelayOpen((string)m["url"]); break;
                case "httpFetch": _ = HttpFetch(m); break;
                case "vlcPause": _player?.Pause(); break;
                case "volume": if (_player != null) _player.Volume = Math.Clamp((int?)m["v"] ?? 80, 0, 100); break;
                case "vlcCaptions": _wantCaptions = (bool?)m["on"] ?? false; ApplyVlcCaptions(); break;
                case "videoRect": PlaceVideo(m); break;
                case "osd": break;
                case "ffPlay": Post(new { type = "ffUnavailable", id = (string)m["id"] ?? "main", reason = "not in the phone version" }); break;
                case "ffStop": break;
                case "psnrEst": QpProbe.Enabled = (bool?)m["on"] ?? false; break;
                case "netCheck": { string nu = (string)m["url"]; _ = Task.Run(async () => { try { Post(await NetCheck.RunAsync(nu)); } catch { } }); break; }
                case "notify": PageLog(((string)m["title"] ?? "") + ": " + ((string)m["text"] ?? ""), (string)m["level"] == "bad" ? "err" : "warn"); break;
                case "webhook": _ = Webhook((string)m["url"], m["payload"]); break;
                case "clipboard": await Clipboard.Default.SetTextAsync((string)m["text"] ?? ""); break;
                case "snapshot": await Snapshot((string)m["dataUrl"]); break;
                case "saveText": await SaveText((string)m["prefix"] ?? "text", (string)m["text"] ?? "", (string)m["ext"] ?? "txt", (bool?)m["open"] ?? false); break;
                case "openPath": await ShareFile((string)m["path"]); break;
                case "openUrl":
                {
                    string u = (string)m["url"];
                    if (u != null && u.StartsWith("https://github.com/leeerickson/StreamScope/", StringComparison.Ordinal) && Uri.TryCreate(u, UriKind.Absolute, out var uri))
                        try { await Launcher.Default.OpenAsync(uri); } catch { }
                    break;
                }
                case "csvStart": CsvStart(); break;
                case "csvStop": await CsvStop(); break;
                case "csvRow": CsvRow(m); break;
                case "fullscreen": break;     // the web view already fills the screen
                case "whepOffer": Post(new { type = "whepError", message = "Use the browser WebRTC engine on phones" }); break;
                // desktop-only features: nothing to do on a phone
                case "tray": case "autostart": case "remote": case "remoteStatus": case "updCheck": case "updInstall": case "showWindow":
                case "perf": case "gpuPref": case "memCheck": case "wallWindow": case "screens": case "identifyScreens": case "wallData":
                case "pickFolder": case "resetFolder": case "saveClip": case "recStart": case "recStop": case "recChunk": case "openFile": case "whepStop":
                    break;
            }
        }
        catch (Exception ex) { PageLog($"{type}: {ex.Message}", "err"); }
    }

    // ================================================================= VLC
    private void EnsureVlc(bool tap)
    {
        if (_libVlc != null) return;
        // no on-screen messages: the picture checks take a snapshot each second, and VLC would show its path and a preview
        _libVlc = new LibVLC("--no-video-title-show", "--no-snapshot-preview", "--no-osd");
        _libVlc.Log += OnVlcLog;
        _vlcTimer = Dispatcher.CreateTimer();
        _vlcTimer.Interval = TimeSpan.FromSeconds(1);
        _vlcTimer.Tick += (_, _) => VlcTick();
        CreatePlayer(tap);
    }

#if ANDROID
    private AndroidAudioTap _tap;
#endif
    private bool _playerHasTap;

    /// <summary>
    /// (Re)creates the media player. With the audio tap (Android), StreamScope receives VLC's decoded audio for the
    /// page's meters and plays it itself; audio callbacks can't be removed from a player, so switching makes a new one.
    /// Call only while nothing plays.
    /// </summary>
    private void CreatePlayer(bool tap)
    {
#if !ANDROID
        tap = false;
#endif
        if (_player != null && _playerHasTap == tap) return;
        var old = _player;
        _player = new MediaPlayer(_libVlc);
        _player.Playing += (_, _) => { Diagnostics.Write("[vlc] playing"); PostEvent("playing"); RefitVideo(); };
        _player.Vout += (_, _) => { Diagnostics.Write("[vlc] video out"); PostEvent("vout"); RefitVideo(); };
        _player.EncounteredError += (_, _) => { Diagnostics.Write("[vlc] error"); PostEvent("error"); };
        _player.EndReached += (_, _) => PostEvent("end");
        _player.Buffering += (_, e) => { try { _bufferPct = e.Cache; } catch { } };
#if ANDROID
        var oldTap = _tap; _tap = null;
        if (tap)
        {
            try { _tap = new AndroidAudioTap(_libVlc, Post); _tap.Attach(_player); }
            catch (Exception ex) { _tap?.Dispose(); _tap = null; tap = false; PageLog("Audio meters unavailable: " + ex.Message, "warn"); }
        }
#endif
        _playerHasTap = tap;
        _player.Volume = _settings.Muted ? 0 : Math.Clamp(_settings.Volume, 0, 100);
        _video.MediaPlayer = _player;
        if (old != null) Task.Run(() =>
        {
            try { old.Dispose(); } catch { }
#if ANDROID
            oldTap?.Dispose();
#endif
        });
    }

    // The page sends true/false or a desktop decoder name ("any", "d3d11va", "none"); only "none"/false turns it off.
    private static bool HwAllowed(JsonNode n)
    {
        try
        {
            if (n == null) return true;
            var k = n.GetValueKind();
            if (k == System.Text.Json.JsonValueKind.False) return false;
            if (k == System.Text.Json.JsonValueKind.String) return (string)n != "none";
            return true;
        }
        catch { return true; }
    }

    private async Task VlcPlay(string url, int caching, bool hw, JsonNode srt, bool audioTap, bool hls)
    {
        EnsureVlc(audioTap);
        VlcStop();
        int mine = _playGen;
        await Task.WhenAny(_stopTask, Task.Delay(5000));   // the old player stops off the UI thread
        if (mine != _playGen) return;                      // another play or stop arrived meanwhile
        CreatePlayer(audioTap);                            // audio meters on or off (Options → Audio monitoring)
        Diagnostics.SetState("VLC playing " + url, "vlc", false);
        // the stream's own structure (GOP, A/V offset, continuity...) where the app sees the TS: HLS via the relay, SRT
        _ts = hls || url.StartsWith("srt://", StringComparison.OrdinalIgnoreCase) ? new TsAnalyzer() : null;
        _qp = _ts != null ? new QpProbe() : null;
        string playUrl = url;
        if (hls) playUrl = RelayForVlc(url);   // HLS: VLC reads through the app's relay, which analyses every segment
        var media = new Media(_libVlc, playUrl, FromType.FromLocation);
        media.AddOption($":network-caching={caching}");
        media.AddOption($":live-caching={caching}");
        if (!hw) media.AddOption(":codec=avcodec,none");   // software decoding instead of the phone's MediaCodec
        // phones are nearly always behind NAT (mobile carriers, guest Wi-Fi), which drops RTP over UDP: use TCP
        if (url.StartsWith("rtsp", StringComparison.OrdinalIgnoreCase)) media.AddOption(":rtsp-tcp");
        Diagnostics.Write($"[vlc] play {url} (caching {caching} ms, hw {hw})");
        if (srt != null)
        {
            int? lat = (int?)srt["latency"];
            string pass = (string)srt["passphrase"], sid = (string)srt["streamId"];
            int keyLen = (int?)srt["keyLength"] ?? 0;
            if (lat > 0) media.AddOption($":latency={lat}");
            if (!string.IsNullOrEmpty(pass)) media.AddOption($":passphrase={pass}");
            if (keyLen is 16 or 24 or 32) media.AddOption($":key-length={keyLen}");
            if (!string.IsNullOrEmpty(sid)) media.AddOption($":streamid={sid}");
        }
        _wLate = _wPcrLate = _wDisc = 0;
        int gen = ++_playGen;
        if (url.StartsWith("srt://", StringComparison.OrdinalIgnoreCase)) { media.Dispose(); StartSrt(url, caching, hw, srt, gen); return; }
        _media = media;
        _havePrev = false;
        _bufferPct = 100;
        _probe = NetProbe.TryCreate(url);
        ApplyVideoVisibility();
        _player.Play(media);
        _lastTick = DateTime.UtcNow;
        _vlcTimer.Start();
    }

    private void StartSrt(string url, int caching, bool hw, JsonNode srt, int gen)
    {
        if (!SrtReceiver.TryLoad())
        {
            PageLog("SRT isn't available in this build (" + (SrtReceiver.LoadError ?? "libsrt missing") + ")", "err");
            PostEvent("error");
            return;
        }
        var o = new SrtReceiver.Options
        {
            LatencyMs = (int?)srt?["latency"] is int l && l > 0 ? l : 1000,
            Passphrase = (string)srt?["passphrase"],
            KeyLength = (int?)srt?["keyLength"] ?? 0,
            StreamId = (string)srt?["streamId"]
        };
        var rx = new SrtReceiver();
        var pipe = new SrtPipe();
        rx.Data += pipe.Write;
        var ts = _ts; var qpp = _qp; rx.Data += (b, n) => { ts?.Feed(b, n); qpp?.FeedTs(b, n); };   // analyse the TS as received (before VLC)
        rx.Disconnected += reason => MainThread.BeginInvokeOnMainThread(() =>
        {
            pipe.Complete();   // VLC reaches the end of input and reports "end"; the page reconnects
            if (_srt == rx) PageLog("SRT " + reason, "err");
        });
        _ = Task.Run(() =>
        {
            try { rx.Connect(url, o); }
            catch (Exception ex)
            {
                rx.Dispose();
                MainThread.BeginInvokeOnMainThread(() => { if (gen == _playGen) { PageLog(ex.Message, "err"); PostEvent("error"); } });
                return;
            }
            MainThread.BeginInvokeOnMainThread(() =>
            {
                if (gen != _playGen) { rx.Dispose(); pipe.Complete(); return; }   // stopped or restarted while connecting
                _srt = rx; _srtPipe = pipe; _srtPrevBytes = 0;
                _srtInput = new StreamMediaInput(pipe);
                var media = new Media(_libVlc, _srtInput);
                media.AddOption(":demux=ts");
                media.AddOption($":network-caching={caching}");
                media.AddOption($":live-caching={caching}");
                if (!hw) media.AddOption(":codec=avcodec,none");
                PageLog($"SRT connected (libsrt, latency {o.LatencyMs} ms): link statistics enabled");
                _media = media;
                _havePrev = false;
                _bufferPct = 100;
                _probe = NetProbe.TryCreate(url);
                ApplyVideoVisibility();
                _player.Play(media);
                _lastTick = DateTime.UtcNow;
                _vlcTimer.Start();
            });
        });
    }

    private void VlcStop()
    {
        if (_player == null) return;
        _playGen++;
        var srt = _srt; var pipe = _srtPipe; var input = _srtInput;
        _srt = null; _srtPipe = null; _srtInput = null;
        pipe?.Complete();
        Diagnostics.SetState("idle", "", false);
        _vlcTimer?.Stop();
        _probe?.Dispose(); _probe = null;
        _relay?.Close(_vlcRelaySession); _vlcRelaySession = null;
        _ts = null;
        _qp = null;
        var old = _media; _media = null;
        ApplyVideoVisibility();   // _media is null now: parks the view off screen
        var player = _player;
        _stopTask = Task.Run(() => { try { player.Stop(); } catch { } old?.Dispose(); srt?.Dispose(); input?.Dispose(); pipe?.Dispose(); });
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
        long D(long c, long p) => c >= p ? c - p : c;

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
                    text.Add(new { name = string.IsNullOrEmpty(t.Description) ? (string.IsNullOrEmpty(t.Language) ? $"Track {t.Id}" : t.Language) : t.Description, codec = CodecName(media, TrackType.Text, t.Codec) });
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
        object ts = null;
        try { ts = _ts?.Snapshot(); } catch { }
        object qpSum = null;
        try { qpSum = _qp?.Summary(); } catch { }
        object srtStats = null;
        long readBytes = D(cur.ReadBytes, _prev.ReadBytes);
        if (_srt != null)
        {
            try { srtStats = _srt.Poll(); } catch { }
            long b = _srtPipe?.BytesIn ?? 0;
            readBytes = Math.Max(0, b - _srtPrevBytes); _srtPrevBytes = b;   // the real network bytes, from libsrt
        }
        long demuxBytes = D(cur.DemuxReadBytes, _prev.DemuxReadBytes);
        // LibVLC for Android often leaves the input byte counter at 0 (HTTP, RTSP): fall back to what the demuxer read
        if (readBytes == 0 && demuxBytes > 0) readBytes = demuxBytes;
        Post(new
        {
            type = "vlcSample",
            dt,
            state = _player.State.ToString(),
            srt = srtStats,
            readBytes,
            demuxBytes,
            displayed = D(cur.DisplayedPictures, _prev.DisplayedPictures),
            decoded = D(cur.DecodedVideo, _prev.DecodedVideo),
            lostPictures = D(cur.LostPictures, _prev.LostPictures),
            playedAudio = D(cur.PlayedAudioBuffers, _prev.PlayedAudioBuffers),
            lostAudio = D(cur.LostAudioBuffers, _prev.LostAudioBuffers),
            corrupted = D(cur.DemuxCorrupted, _prev.DemuxCorrupted),
            discontinuity = D(cur.DemuxDiscontinuity, _prev.DemuxDiscontinuity),
            bufferPct = _bufferPct,
            video, audio, text, probe,
            ts = ts,
            qp = qpSum,
            warnings = new { late = _wLate, pcrLate = _wPcrLate, deadlock = 0, disc = _wDisc, hwSurfaces = 0 }
        });
        ApplyVlcCaptions();
        _prev = cur;
    }

    // ---- HTTP for the page's playlist checks: the page can't read servers without CORS headers, so the app fetches
    private static readonly HttpClient PageHttp = new(new SocketsHttpHandler
    {
        AllowAutoRedirect = true, AutomaticDecompression = System.Net.DecompressionMethods.All, PooledConnectionLifetime = TimeSpan.FromMinutes(5)
    });

    private async Task HttpFetch(JsonNode m)
    {
        int id = (int?)m["id"] ?? 0, head = (int?)m["head"] ?? 0, timeout = Math.Clamp((int?)m["timeout"] ?? 8000, 1000, 30000);
        var sw = System.Diagnostics.Stopwatch.StartNew();
        try
        {
            using var cts = new CancellationTokenSource(timeout);
            var req = new HttpRequestMessage(HttpMethod.Get, (string)m["url"]);
            if (m["headers"] is JsonObject hs)
                foreach (var kv in hs) req.Headers.TryAddWithoutValidation(kv.Key, (string)kv.Value);
            using var resp = await PageHttp.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
            var headers = new Dictionary<string, string>();
            foreach (var h in resp.Headers) headers[h.Key.ToLowerInvariant()] = string.Join(", ", h.Value);
            foreach (var h in resp.Content.Headers) headers[h.Key.ToLowerInvariant()] = string.Join(", ", h.Value);
            using var src = await resp.Content.ReadAsStreamAsync(cts.Token);
            int max = head > 0 ? head : 4 * 1024 * 1024;   // playlists are small; never pull a whole segment for a check
            var buf = new byte[Math.Min(max, 256 * 1024)];
            using var ms = new MemoryStream();
            int n;
            while (ms.Length < max && (n = await src.ReadAsync(buf.AsMemory(0, (int)Math.Min(buf.Length, max - ms.Length)), cts.Token)) > 0) ms.Write(buf, 0, n);
            long took = sw.ElapsedMilliseconds;
            if (head > 0) Post(new { type = "httpFetchResult", id, ok = resp.IsSuccessStatusCode, status = (int)resp.StatusCode, headers, b64 = Convert.ToBase64String(ms.ToArray()), ms = took });
            else Post(new { type = "httpFetchResult", id, ok = resp.IsSuccessStatusCode, status = (int)resp.StatusCode, headers, text = Encoding.UTF8.GetString(ms.ToArray()), ms = took });
        }
        catch (Exception ex)
        {
            Post(new { type = "httpFetchResult", id, ok = false, status = 0, error = ex is OperationCanceledException ? "timed out" : ex.Message, ms = sw.ElapsedMilliseconds });
        }
    }

    // ---- HLS relay: many HLS servers send no CORS headers, so the page's browser engine (hls.js) can't load them
    // directly. The relay (127.0.0.1 only) fetches them for the page and adds the headers, so the stream plays in the
    // browser engine with all of its measurements (segments, GOP, A/V timing, picture checks) instead of VLC.
    private HlsProxy _relay;
    private HlsProxy.Session _relaySession, _vlcRelaySession;
    private QpProbe _qp;   // encoder QP / PSNR estimate on the same bytes
    private TsAnalyzer _ts;   // the stream as it arrives (HLS segments through the relay, or SRT), like the desktop's FFmpeg engine

    /// <summary>
    /// HLS for VLC: played through the relay (best quality only, as the desktop's FFmpeg engine does, so the analysis
    /// sees one continuous stream), and every media segment goes through the TS analyser on the way.
    /// </summary>
    private string RelayForVlc(string url)
    {
        try
        {
            _relay ??= new HlsProxy();
            _relay.Close(_vlcRelaySession);
            var (session, local) = _relay.Open(url);
            var ts = _ts; var qpp = _qp;
            if (ts != null) ts.Segmented = true;
            session.SegmentData = (b, n) => { ts?.Feed(b, n); qpp?.FeedTs(b, n); };
            _vlcRelaySession = session;
            Diagnostics.Write($"[hls] VLC through the relay: {url}");
            return local;
        }
        catch (Exception ex) { Diagnostics.Write("[hls] relay unavailable: " + ex.Message); return url; }
    }

    private void HlsRelayOpen(string url)
    {
        try
        {
            _relay ??= new HlsProxy();
            _relay.Close(_relaySession);
            var (session, local) = _relay.Open(url);
            session.AllVariants = true;
            _relaySession = session;
            Diagnostics.Write($"[hls] relay for {url}");
            Post(new { type = "hlsRelayUrl", url, local });
        }
        catch (Exception ex) { Post(new { type = "hlsRelayUrl", url, error = ex.Message }); }
    }

    // ---- picture checks: the page can't read pixels from VLC's native view, so it asks for a snapshot each second
    private int _frameBusy;
    private long _frameLast;
    private bool _frameWarned, _frameOk;

    private void VlcFrame()
    {
#if ANDROID
        var player = _player;
        if (_media == null || player == null || !player.IsPlaying) return;
        if (Environment.TickCount64 - _frameLast < 3000) return;   // one every 3 s: a snapshot costs the player some work
        if (Interlocked.Exchange(ref _frameBusy, 1) == 1) return;
        _frameLast = Environment.TickCount64;
        int gen = _playGen;
        long t = player.Time;
        _ = Task.Run(() =>
        {
            try
            {
                string file = Path.Combine(FileSystem.CacheDirectory, "frame.png");
                File.Delete(file);
                bool ok = player.TakeSnapshot(0, file, 640, 0) && File.Exists(file);   // 640 px wide (height keeps the aspect)
                using var bmp = ok ? Android.Graphics.BitmapFactory.DecodeFile(file) : null;
                if (bmp == null)
                {
                    if (!_frameWarned) { _frameWarned = true; Diagnostics.Write("[vlc] snapshot for picture checks failed"); }
                    return;
                }
                int w = bmp.Width, h = bmp.Height;
                int sx = Math.Max(0, (w / 2 - 64) / 16 * 16), sy = Math.Max(0, (h / 2 - 64) / 16 * 16);
                using var small = Android.Graphics.Bitmap.CreateScaledBitmap(bmp, 160, 90, true);
                using var crop = Android.Graphics.Bitmap.CreateBitmap(bmp, sx, sy, Math.Min(128, w - sx), Math.Min(128, h - sy));
                static string Png(Android.Graphics.Bitmap b)
                {
                    using var ms = new MemoryStream();
                    b.Compress(Android.Graphics.Bitmap.CompressFormat.Png, 100, ms);
                    return "data:image/png;base64," + Convert.ToBase64String(ms.ToArray());
                }
                string s = Png(small), c = Png(crop);
                if (gen == _playGen) Post(new { type = "vlcFrame", small = s, crop = c, w, h, t });
                if (!_frameOk) { _frameOk = true; Diagnostics.Write($"[vlc] picture snapshots for the picture checks: {w}x{h}"); }
            }
            catch (Exception ex) { if (!_frameWarned) { _frameWarned = true; Diagnostics.Write("[vlc] picture snapshot: " + ex.Message); } }
            finally { Interlocked.Exchange(ref _frameBusy, 0); }
        });
#endif
    }

    private static string CodecName(Media media, TrackType type, uint codec)
    {
        string fourcc = new string(new[] { (char)(codec & 0xFF), (char)((codec >> 8) & 0xFF), (char)((codec >> 16) & 0xFF), (char)((codec >> 24) & 0xFF) })
            .Replace('\0', ' ').Trim();
        string desc = null;
        try { desc = media.CodecDescription(type, codec); } catch { }
        return string.IsNullOrWhiteSpace(desc) ? fourcc : $"{desc} ({fourcc})";
    }

    private void ApplyVlcCaptions()
    {
        try
        {
            if (_media == null || _player == null) return;
            var spus = _player.SpuDescription;
            if (spus == null) return;
            var first = spus.FirstOrDefault(d => d.Id != -1);
            if (_wantCaptions && _player.Spu == -1 && spus.Any(d => d.Id != -1)) _player.SetSpu(first.Id);
            else if (!_wantCaptions && _player.Spu != -1) _player.SetSpu(-1);
        }
        catch { }
    }

    // Called from native VLC threads: nothing may escape.
    private void OnVlcLog(object sender, LogEventArgs e)
    {
        try
        {
            if (e.Level < LogLevel.Warning) return;
            string low = (e.Message ?? "").ToLowerInvariant();
            if (low.Contains("too late to be displayed") || low.Contains("picture is too late")) Interlocked.Increment(ref _wLate);
            else if (low.Contains("is called too late")) Interlocked.Increment(ref _wPcrLate);
            else if (low.Contains("discontinuity")) Interlocked.Increment(ref _wDisc);
            if (e.Level == LogLevel.Error || _vlcWarnLogged++ < 40) Diagnostics.Write($"[vlc {e.Module}] {e.Message}");
        }
        catch { }
    }

    /// <summary>The page reports where the video belongs (CSS pixels, which equal MAUI's device-independent units).</summary>
    private void PlaceVideo(JsonNode m)
    {
        double x = (double?)m["x"] ?? 0, y = (double?)m["y"] ?? 0, w = (double?)m["w"] ?? 0, h = (double?)m["h"] ?? 0;
        _videoWanted = ((bool?)m["visible"] ?? false) && w > 0 && h > 0;
        MainThread.BeginInvokeOnMainThread(() =>
        {
            AbsoluteLayout.SetLayoutBounds(_video, new Rect(x, y, w, h));
            ApplyVideoVisibility();
        });
    }

    /// <summary>
    /// VLC learns the picture area's size only when the view's layout changes. The page places the view before VLC's
    /// video output exists, so VLC can miss it and draw the picture at the stream's own size (too big, cropped).
    /// Once the video output starts, change the view's size by one unit and back so VLC gets the real size again.
    /// </summary>
    private void RefitVideo()
    {
        MainThread.BeginInvokeOnMainThread(async () =>
        {
            try
            {
                if (_player != null) _player.Scale = 0;   // fit the picture inside the view
                for (int i = 0; i < 2; i++)                // again a little later: the surface may attach after the event
                {
                    await Task.Delay(i == 0 ? 150 : 900);
                    var b = AbsoluteLayout.GetLayoutBounds(_video);
                    if (b.Width <= 2 || b.Height <= 2) continue;
                    AbsoluteLayout.SetLayoutBounds(_video, new Rect(b.X, b.Y, b.Width - 1, b.Height));
                    await Task.Delay(50);
                    var now = AbsoluteLayout.GetLayoutBounds(_video);   // the page may have moved it meanwhile
                    if (now.Width == b.Width - 1 && now.X == b.X && now.Y == b.Y) AbsoluteLayout.SetLayoutBounds(_video, b);
                }
            }
            catch { }
        });
    }

    // The view is never hidden, only moved off screen (no stream, scrolled away, menu open). Hiding it destroys the
    // Android surface, and LibVLCSharp doesn't hand the re-created surface to VLC: the next stream then decodes but has
    // nowhere to draw ("video output creation failed", black picture). Keeping one surface for the app's life avoids that.
    private bool _videoWanted;
    private void ApplyVideoVisibility()
    {
        _video.TranslationX = _media != null && _videoWanted ? 0 : -100000;
    }

    // ================================================================= files: saved in the app's folder, then offered to the share sheet
    private static string OutRoot => Path.Combine(FileSystem.AppDataDirectory, "StreamScope");
    private string OutDir(string sub = null)
    {
        string dir = OutRoot;
        if (_settings.SessionSubfolders && !string.IsNullOrWhiteSpace(_settings.SessionName))
            dir = Path.Combine(dir, Regex.Replace(_settings.SessionName, @"[^A-Za-z0-9 _-]+", "_").Trim());
        if (sub != null) dir = Path.Combine(dir, sub);
        Directory.CreateDirectory(dir);
        return dir;
    }
    private string FilePrefix(string what) => string.IsNullOrWhiteSpace(_settings.SessionName) ? what : Regex.Replace(_settings.SessionName, @"[^A-Za-z0-9_-]+", "_") + "_" + what;

    private async Task Snapshot(string dataUrl)
    {
        if (string.IsNullOrEmpty(dataUrl)) { PageLog("Snapshot failed (no video?)", "warn"); return; }
        string file = Path.Combine(OutDir("snapshots"), $"{FilePrefix("snapshot")}_{DateTime.Now:yyyyMMdd_HHmmss}.png");
        File.WriteAllBytes(file, Convert.FromBase64String(dataUrl[(dataUrl.IndexOf(',') + 1)..]));
        PageLog($"Snapshot saved: {Path.GetFileName(file)}");
        Post(new { type = "fileSaved", prefix = "snapshot", file });
        await ShareFile(file);
    }

    private async Task SaveText(string prefix, string text, string ext, bool open)
    {
        ext = ext is "html" or "csv" or "json" ? ext : "txt";
        prefix = Regex.Replace(prefix, @"[^A-Za-z0-9_-]+", "_");
        string file = Path.Combine(OutDir(), $"{FilePrefix(prefix)}_{DateTime.Now:yyyyMMdd_HHmmss}.{ext}");
        File.WriteAllText(file, text, new UTF8Encoding(false));
        PageLog($"Saved {Path.GetFileName(file)}");
        Post(new { type = "fileSaved", prefix, file });
        if (open) await ShareFile(file);
    }

    private static async Task ShareFile(string file)
    {
        if (string.IsNullOrEmpty(file) || !File.Exists(file)) return;
        await MainThread.InvokeOnMainThreadAsync(() => Share.Default.RequestAsync(new ShareFileRequest { Title = Path.GetFileName(file), File = new ShareFile(file) }));
    }

    private void CsvStart()
    {
        _csv?.Dispose();
        _csvPath = Path.Combine(OutDir(), $"{FilePrefix("stats")}_{DateTime.Now:yyyyMMdd_HHmmss}.csv");
        _csv = new StreamWriter(_csvPath, false, new UTF8Encoding(false)) { AutoFlush = true };
        Post(new { type = "csvStatus", on = true, file = _csvPath });
    }
    private async Task CsvStop()
    {
        if (_csv == null) return;
        _csv.Dispose(); _csv = null;
        Post(new { type = "csvStatus", on = false, file = _csvPath });
        await ShareFile(_csvPath);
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

    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(10) };
    private async Task Webhook(string url, JsonNode payload)
    {
        if (string.IsNullOrWhiteSpace(url) || !Uri.TryCreate(url, UriKind.Absolute, out var u) || (u.Scheme != "https" && u.Scheme != "http")) return;
        try { using var r = await Http.PostAsync(u, new StringContent(payload?.ToJsonString() ?? "{}", Encoding.UTF8, "application/json")); }
        catch (Exception ex) { PageLog("Webhook failed: " + ex.Message, "warn"); }
    }

    protected override void OnDisappearing()
    {
        base.OnDisappearing();
        try { _csv?.Dispose(); } catch { }
    }
}
