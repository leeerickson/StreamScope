using System.Drawing.Drawing2D;
using System.Drawing.Text;

namespace StreamScope;

/// <summary>
/// The startup screen: shown the moment StreamScope starts, it lists what is being opened and ticks each step off,
/// then fades out once the interface reports it is ready. Everything runs on the UI thread; steps that block the
/// thread (unpacking, creating the VLC engine) repaint it synchronously so the list stays current.
/// </summary>
internal sealed class SplashForm : Form
{
    public static SplashForm Current { get; private set; }

    private static readonly (string Key, string Label)[] Steps =
    {
        ("engine",   "Video engine (VLC)"),
        ("settings", "Settings"),
        ("player",   "Video player"),
        ("browser",  "Web engine (WebView2)"),
        ("files",    "Interface files"),
        ("ui",       "Interface"),
        ("session",  "Restoring your session"),
    };

    private static readonly Color Bg = Color.FromArgb(24, 24, 26), Border = Color.FromArgb(52, 52, 56),
        Text1 = Color.FromArgb(240, 239, 236), Text2 = Color.FromArgb(150, 149, 145), Dim = Color.FromArgb(80, 80, 84),
        Accent = Color.FromArgb(57, 135, 229), Ok = Color.FromArgb(62, 189, 120);

    // Sizes are in pixels at 100% display scaling; OnPaint scales the whole drawing by the monitor's DPI, so text and
    // layout grow together (point-sized fonts grew with Windows scaling while the box did not, and the text overflowed).
    private readonly Font _title = new("Segoe UI Semibold", 20f, GraphicsUnit.Pixel), _small = new("Segoe UI", 11f, GraphicsUnit.Pixel),
        _item = new("Segoe UI", 12f, GraphicsUnit.Pixel);
    private const int BaseW = 400;
    private float DpiScale => DeviceDpi / 96f;
    private readonly System.Windows.Forms.Timer _anim = new() { Interval = 33 };
    private readonly DateTime _started = DateTime.UtcNow;
    private int _active = -1;           // index of the step in progress; steps before it are done
    private string _detail = "Starting…";
    private float _shown;               // progress bar position, eased toward the target
    private bool _finishing;
    private float _spin;

    private SplashForm()
    {
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.CenterScreen;
        FitSize();
        BackColor = Bg;
        ShowInTaskbar = true;
        TopMost = true;
        Text = "SI StreamScope";
        if (Program.AppIcon != null) Icon = Program.AppIcon;
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer, true);
        _anim.Tick += (_, _) => Tick();
    }

    private int BaseH => 92 + Steps.Length * 24 + 44;
    private void FitSize() => ClientSize = new Size((int)Math.Round(BaseW * DpiScale), (int)Math.Round(BaseH * DpiScale));
    protected override void OnDpiChanged(DpiChangedEventArgs e) { base.OnDpiChanged(e); FitSize(); Invalidate(); }

    protected override CreateParams CreateParams
    {
        get { var cp = base.CreateParams; cp.ClassStyle |= 0x00020000; return cp; }   // CS_DROPSHADOW
    }

    /// <summary>Shows the startup screen (before the main window exists).</summary>
    public static void Open()
    {
        if (Current != null) return;
        try
        {
            Current = new SplashForm();
            Current.Show();
            Current._anim.Start();
            Current.Refresh();
        }
        catch { Current = null; }
    }

    /// <summary>Marks <paramref name="key"/> as in progress (and every step before it as done).</summary>
    public static void Step(string key, string detail = null)
    {
        var s = Current; if (s == null || s.IsDisposed || s._finishing) return;
        int i = Array.FindIndex(Steps, x => x.Key == key);
        if (i < 0) return;
        if (i > s._active) s._active = i;
        s._detail = detail ?? Steps[i].Label + "…";
        s.Refresh();     // paint now: the caller may block the UI thread next
    }

    /// <summary>Changes the line under the list without moving to another step.</summary>
    public static void Detail(string text)
    {
        var s = Current; if (s == null || s.IsDisposed || s._finishing) return;
        s._detail = text; s.Refresh();
    }

    /// <summary>All steps done: fill the bar and fade out.</summary>
    public static void Finish()
    {
        var s = Current; if (s == null || s.IsDisposed || s._finishing) return;
        s._active = Steps.Length; s._detail = "Ready"; s._finishing = true;
        s.Invalidate();
    }

    /// <summary>Removes the startup screen at once (errors, message boxes).</summary>
    public static void CloseNow()
    {
        var s = Current; Current = null;
        if (s == null || s.IsDisposed) return;
        try { s._anim.Stop(); s.Close(); s.Dispose(); } catch { }
        // hand the focus to the main window, unless it was sent to the tray meanwhile
        try { foreach (Form f in Application.OpenForms) if (f is MainForm && f.Visible && f.WindowState != FormWindowState.Minimized) { f.Activate(); break; } } catch { }
    }

    private void Tick()
    {
        _spin = (_spin + 12f) % 360f;
        float target = Math.Clamp(_active, 0, Steps.Length) / (float)Steps.Length;
        _shown += (target - _shown) * 0.18f;
        if (_finishing)
        {
            if (target - _shown < 0.01f) { Opacity = Math.Max(0, Opacity - 0.12); if (Opacity <= 0.01) { CloseNow(); return; } }
        }
        else if ((DateTime.UtcNow - _started).TotalSeconds > 60) { CloseNow(); return; }   // never outstay a stuck start
        Invalidate();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
        using (var p = new Pen(Border)) g.DrawRectangle(p, 0, 0, ClientSize.Width - 1, ClientSize.Height - 1);
        float sc = DpiScale;
        g.ScaleTransform(sc, sc);   // from here on: 100%-scale pixels
        int w = BaseW, h = BaseH;

        int x = 26, y = 22;
        if (Icon != null) { int px = (int)Math.Round(28 * sc); if (_icon == null || _icon.Width != px) { _icon?.Dispose(); _icon = new Icon(Icon, px, px); } g.DrawIcon(_icon, new Rectangle(x, y + 1, 28, 28)); x += 38; }
        using (var b = new SolidBrush(Text1)) g.DrawString("SI StreamScope", _title, b, x - 2, y - 3);
        using (var b = new SolidBrush(Text2)) g.DrawString("Version " + Updater.CurrentVersion + "  ·  opening", _small, b, x, y + 23);

        y = 84;
        for (int i = 0; i < Steps.Length; i++, y += 24)
        {
            var dot = new RectangleF(28, y + 2, 13, 13);
            bool done = i < _active, active = i == _active;
            if (done)
            {
                using var b = new SolidBrush(Ok); g.FillEllipse(b, dot);
                using var pen = new Pen(Color.White, 1.8f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
                g.DrawLines(pen, new[] { new PointF(dot.X + 3.6f, dot.Y + 7.4f), new PointF(dot.X + 6.2f, dot.Y + 10f), new PointF(dot.X + 10.6f, dot.Y + 4.6f) });
            }
            else if (active)
            {
                using var ring = new Pen(Dim, 2f); g.DrawEllipse(ring, dot);
                using var arc = new Pen(Accent, 2f) { StartCap = LineCap.Round, EndCap = LineCap.Round };
                g.DrawArc(arc, dot, _spin, 100);
            }
            else { using var ring = new Pen(Dim, 1.5f); g.DrawEllipse(ring, dot); }
            using var tb = new SolidBrush(done ? Text2 : active ? Text1 : Dim);
            g.DrawString(Steps[i].Label, _item, tb, 50, y);
        }

        // progress bar + current activity
        int by = h - 38, bw = w - 52;
        using (var b = new SolidBrush(Color.FromArgb(44, 44, 48))) FillRound(g, b, new RectangleF(26, by, bw, 4), 2);
        if (_shown > 0.002f) using (var b = new SolidBrush(Accent)) FillRound(g, b, new RectangleF(26, by, Math.Max(4, bw * _shown), 4), 2);
        using (var b = new SolidBrush(Text2))
        {
            string pct = (int)Math.Round(Math.Clamp(_shown, 0, 1) * 100) + "%";
            var ps = g.MeasureString(pct, _small);
            g.DrawString(_detail, _small, b, new RectangleF(24, by + 8, bw - ps.Width - 8, 16), OneLine);
            g.DrawString(pct, _small, b, 26 + bw - ps.Width + 2, by + 8);
        }
    }

    private static void FillRound(Graphics g, Brush b, RectangleF r, float rad)
    {
        using var path = new GraphicsPath();
        float d = rad * 2;
        path.AddArc(r.X, r.Y, d, d, 180, 90); path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90); path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure(); g.FillPath(b, path);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) { _anim.Dispose(); _title.Dispose(); _small.Dispose(); _item.Dispose(); _icon?.Dispose(); }
        base.Dispose(disposing);
    }
    private Icon _icon;
    private static readonly StringFormat OneLine = new() { Trimming = StringTrimming.EllipsisCharacter, FormatFlags = StringFormatFlags.NoWrap };
}
