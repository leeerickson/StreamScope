using LibVLCSharp.MAUI;

namespace StreamScope;

public static class MauiProgram
{
    public static MauiApp CreateMauiApp()
    {
        var builder = MauiApp.CreateBuilder();
        builder.UseMauiApp<App>().UseLibVLCSharp();
#if ANDROID
        // The page is served from https://0.0.0.1, and most test and LAN streams are plain http: allow them,
        // like the desktop apps do (otherwise the WebView blocks them as "mixed content").
        Microsoft.Maui.Handlers.HybridWebViewHandler.Mapper.AppendToMapping("StreamScopeMixedContent", (handler, view) =>
        {
            handler.PlatformView.Settings.MixedContentMode = Android.Webkit.MixedContentHandling.AlwaysAllow;
            // a monitor plays what it is told to: no tap needed before sound (otherwise audio checks read "silent")
            handler.PlatformView.Settings.MediaPlaybackRequiresUserGesture = false;
        });
#endif
        return builder.Build();
    }
}
