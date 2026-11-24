using System.Text.Json;

namespace StreamScope;

public sealed class AppSettings
{
    public List<string> RecentUrls { get; set; } = new();
    public int NetworkCachingMs { get; set; } = 1000;
    public bool AutoReconnect { get; set; } = true;
    public bool ShowOsd { get; set; } = false;
    public bool HardwareDecoding { get; set; } = true;
    public int Volume { get; set; } = 80;
    public bool Muted { get; set; }
    public string Stun { get; set; } = "stun:stun.l.google.com:19302";
    /// <summary>Decode WebRTC video in software (Chromium --disable-webrtc-hw-decoding). Some GPUs decode WebRTC H.264 but never show it. Takes effect at next start.</summary>
    public bool WebRtcSoftwareDecode { get; set; } = true;
    public string Engine { get; set; } = "auto";
    public string HlsEngine { get; set; } = "ffmpeg";
    public int LoudTarget { get; set; } = -23;
    public int SilenceDb { get; set; } = -60;
    public bool VlcAudioMeters { get; set; } = true;
    public string SrtEngine { get; set; } = "ffmpeg";
    public bool FfTranscode { get; set; }
    public string HwDecoder { get; set; } = "auto";
    public string Theme { get; set; } = "standard";
    /// <summary>Where snapshots, reports, clips, CSV and transcripts go ("" = Documents\StreamScope).</summary>
    public string OutputFolder { get; set; } = "";
    /// <summary>Put each session's files in a subfolder named after the session.</summary>
    public bool SessionSubfolders { get; set; } = true;
    public string SessionName { get; set; } = "";
    public SrtSettings Srt { get; set; } = new();

    public sealed class SrtSettings
    {
        public int? Latency { get; set; }
        public string Passphrase { get; set; } = "";
        public int KeyLength { get; set; }
        public string StreamId { get; set; } = "";
    }

    public void CopyFrom(AppSettings o)
    {
        RecentUrls = o.RecentUrls ?? new();
        NetworkCachingMs = Math.Clamp(o.NetworkCachingMs, 0, 60000);
        AutoReconnect = o.AutoReconnect; ShowOsd = o.ShowOsd; HardwareDecoding = o.HardwareDecoding;
        Volume = Math.Clamp(o.Volume, 0, 100); Muted = o.Muted; Stun = o.Stun ?? ""; WebRtcSoftwareDecode = o.WebRtcSoftwareDecode;
        Engine = o.Engine ?? "auto"; HlsEngine = o.HlsEngine ?? "ffmpeg"; LoudTarget = o.LoudTarget; SilenceDb = o.SilenceDb;
        VlcAudioMeters = o.VlcAudioMeters; Srt = o.Srt ?? new();
        SrtEngine = o.SrtEngine ?? "ffmpeg"; FfTranscode = o.FfTranscode; HwDecoder = o.HwDecoder ?? "auto"; Theme = o.Theme ?? "standard";
        OutputFolder = o.OutputFolder ?? ""; SessionSubfolders = o.SessionSubfolders; SessionName = (o.SessionName ?? "").Trim();
    }

    public static string Dir => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "StreamScope");
    private static string FilePath => Path.Combine(Dir, "settings.json");

    public static AppSettings Load()
    {
        try
        {
            if (File.Exists(FilePath))
                return JsonSerializer.Deserialize<AppSettings>(File.ReadAllText(FilePath)) ?? new AppSettings();
        }
        catch { }
        return new AppSettings();
    }

    public void Save()
    {
        try
        {
            Directory.CreateDirectory(Dir);
            // write a temp file and swap it in, so a crash mid-save can't leave a half-written (reset) settings file
            string tmp = FilePath + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(this, new JsonSerializerOptions { WriteIndented = true }));
            File.Move(tmp, FilePath, overwrite: true);
        }
        catch { }
    }

}
