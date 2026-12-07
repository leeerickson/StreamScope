using Android.App;
using Android.Content;
using Android.Content.PM;
using Android.OS;

namespace StreamScope;

[Activity(Theme = "@style/Maui.SplashTheme", MainLauncher = true, LaunchMode = LaunchMode.SingleTask, Exported = true,
    ConfigurationChanges = ConfigChanges.ScreenSize | ConfigChanges.Orientation | ConfigChanges.UiMode | ConfigChanges.ScreenLayout | ConfigChanges.SmallestScreenSize | ConfigChanges.Density)]
// stream links from other apps open in StreamScope
[IntentFilter(new[] { Intent.ActionView }, Categories = new[] { Intent.CategoryDefault, Intent.CategoryBrowsable },
    DataSchemes = new[] { "rtsp", "rtsps", "rtmp", "rtmps", "srt", "udp", "rtp" })]
[IntentFilter(new[] { Intent.ActionView }, Categories = new[] { Intent.CategoryDefault, Intent.CategoryBrowsable },
    DataSchemes = new[] { "http", "https" }, DataPathPattern = ".*\\\\.m3u8", DataHost = "*")]
public class MainActivity : MauiAppCompatActivity
{
    protected override void OnCreate(Bundle savedInstanceState)
    {
        base.OnCreate(savedInstanceState);
        // monitoring is watched, not touched: keep the screen on while StreamScope is in front
        Window?.AddFlags(Android.Views.WindowManagerFlags.KeepScreenOn);
        TakeUrl(Intent);
    }

    protected override void OnNewIntent(Intent intent)
    {
        base.OnNewIntent(intent);
        TakeUrl(intent);
    }

    private static void TakeUrl(Intent intent)
    {
        string url = intent?.DataString ?? intent?.GetStringExtra("url");
        MobileInfo.OpenUrl(url);
    }
}
