using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace StreamScope;

/// <summary>
/// Wall display: a second window (wall.html) shown full screen on another monitor, or as a normal window when there is
/// only one. It only draws: the main page sends it a snapshot once a second, relayed through <see cref="Send"/>.
/// </summary>
public sealed class WallWindow : Form
{
    private readonly WebView2 _web = new() { Dock = DockStyle.Fill, DefaultBackgroundColor = Color.FromArgb(18, 18, 18) };
    private readonly CoreWebView2Environment _env;
    private readonly string _host, _webDir;
    private readonly Action<string> _onMessage;
    public bool Ready { get; private set; }
    public Screen Target { get; private set; }

    public WallWindow(CoreWebView2Environment env, string host, string webDir, Action<string> onMessage)
    {
        _env = env; _host = host; _webDir = webDir; _onMessage = onMessage;
        Text = "StreamScope wall display";
        if (Program.AppIcon != null) Icon = Program.AppIcon;
        BackColor = Color.FromArgb(18, 18, 18);
        StartPosition = FormStartPosition.Manual;
        KeyPreview = true;
        Controls.Add(_web);
        Load += async (_, _) => await InitWeb();
    }

    /// <summary>Full screen on <paramref name="s"/> when it isn't the main window's screen; otherwise a large normal window.</summary>
    public void PlaceOn(Screen s, bool fullscreen)
    {
        Target = s;
        WindowState = FormWindowState.Normal;
        if (fullscreen)
        {
            FormBorderStyle = FormBorderStyle.None;
            Bounds = s.Bounds;
            TopMost = false;
        }
        else
        {
            FormBorderStyle = FormBorderStyle.Sizable;
            var wa = s.WorkingArea;
            Bounds = new Rectangle(wa.X + wa.Width / 10, wa.Y + wa.Height / 10, wa.Width * 4 / 5, wa.Height * 4 / 5);
        }
    }

    private async Task InitWeb()
    {
        try
        {
            await _web.EnsureCoreWebView2Async(_env);
            var core = _web.CoreWebView2;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.IsZoomControlEnabled = false;
            core.Settings.AreBrowserAcceleratorKeysEnabled = false;
            core.Settings.AreDevToolsEnabled = false;
            core.SetVirtualHostNameToFolderMapping(_host, _webDir, CoreWebView2HostResourceAccessKind.Allow);
            core.WebMessageReceived += (_, e) =>
            {
                string json = e.WebMessageAsJson;
                if (json.Contains("\"wallReady\"")) Ready = true;
                _onMessage(json);
            };
            core.Navigate($"https://{_host}/wall.html");
        }
        catch (Exception ex) { Diagnostics.Write("Wall display could not start: " + ex.Message); BeginInvoke(Close); }
    }

    /// <summary>Relays a message (already JSON) from the main page.</summary>
    public void Send(string json)
    {
        if (!Ready || _web.CoreWebView2 == null) return;
        try { _web.CoreWebView2.PostWebMessageAsJson(json); } catch { }
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        try { _web.Dispose(); } catch { }
        base.OnFormClosed(e);
    }
}
