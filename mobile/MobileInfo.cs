namespace StreamScope;

public static class MobileInfo
{
    public static string AppVersion => AppInfo.Current.VersionString;
    public static string Platform => DeviceInfo.Current.Platform == DevicePlatform.iOS ? "iOS" : "Android";
}
