namespace StreamScope;

public static class MobileInfo
{
    public static string AppVersion => AppInfo.Current.VersionString;
    public static string Platform => DeviceInfo.Current.Platform == DevicePlatform.iOS ? "iOS" : "Android";

    // A stream link opened from another app (or "adb shell am start -d <url>"): played when the page is ready,
    // or straight away if StreamScope is already open.
    private static string _pendingUrl;
    public static event Action<string> UrlOpened;
    public static void OpenUrl(string url)
    {
        if (string.IsNullOrWhiteSpace(url)) return;
        if (UrlOpened != null) UrlOpened(url); else _pendingUrl = url;
    }
    public static string TakePendingUrl() { var u = _pendingUrl; _pendingUrl = null; return u; }
}
