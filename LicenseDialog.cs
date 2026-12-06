using System.Diagnostics;

namespace StreamScope;

/// <summary>The Register window (dark, like the rest of StreamScope). Also hosts the startup gate.</summary>
public sealed class LicenseDialog : Form
{
    internal static readonly Color Bg = Color.FromArgb(26, 26, 25), Field = Color.FromArgb(18, 18, 18), Edge = Color.FromArgb(51, 51, 47),
        Text1 = Color.FromArgb(240, 239, 236), Muted = Color.FromArgb(195, 194, 183), Accent = Color.FromArgb(57, 135, 229), Btn = Color.FromArgb(44, 44, 41);

    private readonly LicenseManager _lic;
    private readonly TextBox _email, _code;
    private readonly Label _state;

    /// <summary>Call once before the main window. Returns false when the app should quit.</summary>
    /// <param name="quietTrial">true for unattended starts (--watch): no reminder while the trial still runs.</param>
    public static bool Enforce(bool quietTrial)
    {
        var lic = License.Current;
        lic.RecheckInBackground();
        var st = lic.Status();
        if (st.Licensed) return true;
        if (st.State == "trial")
        {
            if (!quietTrial) using (var d = new LicenseDialog(lic)) d.ShowDialog();
            return true;
        }
        while (true)   // trial over or license expired: registering is the only way on
        {
            using var d = new LicenseDialog(lic);
            if (d.ShowDialog() != DialogResult.OK) return false;
            if (lic.Status().Allowed) return true;
        }
    }

    public LicenseDialog(LicenseManager lic)
    {
        _lic = lic;
        var st = lic.Status();
        Text = "Register StreamScope";
        Icon = Program.AppIcon;
        BackColor = Bg; ForeColor = Text1;
        Font = new Font("Segoe UI", 9.5f);
        FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false; MinimizeBox = false;
        StartPosition = FormStartPosition.CenterScreen; ShowInTaskbar = true;
        AutoScaleMode = AutoScaleMode.Dpi; AutoScaleDimensions = new SizeF(96f, 96f);
        AutoSize = true; AutoSizeMode = AutoSizeMode.GrowAndShrink;
        Padding = new Padding(18);

        var root = new TableLayoutPanel { ColumnCount = 2, AutoSize = true, Dock = DockStyle.Fill, BackColor = Bg };
        root.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 84));
        root.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 600));

        var title = new Label { Text = "StreamScope", AutoSize = true, Font = new Font("Segoe UI Semibold", 15f), ForeColor = Text1, Margin = new Padding(0, 0, 0, 4) };
        root.Controls.Add(title, 0, 0); root.SetColumnSpan(title, 2);
        _state = new Label { Text = st.Message, AutoSize = true, MaximumSize = new Size(560, 0), ForeColor = st.Licensed ? Text1 : Muted, Margin = new Padding(0, 0, 0, 12) };
        root.Controls.Add(_state, 0, 1); root.SetColumnSpan(_state, 2);

        root.Controls.Add(FieldLabel("Email"), 0, 2);
        _email = new TextBox { Text = st.Email, PlaceholderText = "The email address your code was sent to", Dock = DockStyle.Fill, BackColor = Field, ForeColor = Text1, BorderStyle = BorderStyle.FixedSingle, Margin = new Padding(0, 0, 0, 8) };
        root.Controls.Add(_email, 1, 2);
        root.Controls.Add(FieldLabel("Code"), 0, 3);
        _code = new TextBox { Multiline = true, Height = 64, PlaceholderText = "Paste your registration code", Dock = DockStyle.Fill, BackColor = Field, ForeColor = Text1,
            BorderStyle = BorderStyle.FixedSingle, Font = new Font("Cascadia Mono", 9f), Margin = new Padding(0, 0, 0, 10) };
        if (_code.Font.Name != "Cascadia Mono") _code.Font = new Font("Consolas", 9.5f);
        root.Controls.Add(_code, 1, 3);

        var links = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, WrapContents = true, Margin = new Padding(0, 0, 0, 10), BackColor = Bg };
        links.Controls.Add(MakeButton("Registration page", false, (_, _) => Open(License.RegisterPageUrl)));
        if (lic.ServerUrl != "")
        {
            links.Controls.Add(MakeButton("Request a code…", false, (_, _) => { using var r = new RequestCodeDialog(lic); r.ShowDialog(this); }));
            links.Controls.Add(MakeButton("Lost your code?", false, async (_, _) => await Lost()));
        }
        links.Controls.Add(MakeButton("Paste", false, (_, _) => { if (Clipboard.ContainsText()) _code.Text = Clipboard.GetText().Trim(); }));
        root.Controls.Add(links, 0, 4); root.SetColumnSpan(links, 2);

        var bottom = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft, BackColor = Bg };
        string closeText = st.State == "trial" ? $"Continue trial ({st.DaysLeft} day{(st.DaysLeft != 1 ? "s" : "")} left)" : st.Licensed ? "Close" : "Quit";
        var close = MakeButton(closeText, false, (_, _) => { DialogResult = DialogResult.Cancel; Close(); });
        var reg = MakeButton("Register", true, async (_, _) => await Register());
        bottom.Controls.Add(close);
        bottom.Controls.Add(reg);
        if (st.Licensed) bottom.Controls.Add(MakeButton("Remove registration", false, (_, _) =>
        {
            if (MessageBox.Show(this, "Remove the registration from this computer?", Text, MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes)
            { _lic.Deactivate(); DialogResult = DialogResult.Cancel; Close(); }
        }));
        root.Controls.Add(bottom, 0, 5); root.SetColumnSpan(bottom, 2);

        Controls.Add(root);
        AcceptButton = reg; CancelButton = close;
    }

    private static Label FieldLabel(string t) => new() { Text = t, AutoSize = true, ForeColor = Muted, Margin = new Padding(0, 4, 12, 0) };

    internal static Button MakeButton(string text, bool primary, EventHandler click)
    {
        var b = new Button
        {
            Text = text, AutoSize = true, FlatStyle = FlatStyle.Flat, BackColor = primary ? Accent : Btn, ForeColor = primary ? Color.White : Text1,
            Padding = new Padding(10, 3, 10, 3), Margin = new Padding(0, 0, 8, 0), Cursor = Cursors.Hand, UseVisualStyleBackColor = false
        };
        b.FlatAppearance.BorderColor = primary ? Accent : Edge;
        if (primary) b.Font = new Font("Segoe UI Semibold", 9.5f);
        b.Click += click;
        return b;
    }

    private static void Open(string url)
    {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }

    private async Task Register()
    {
        UseWaitCursor = true; Enabled = false;
        (bool ok, string msg) r;
        try { r = await _lic.ActivateAsync(_email.Text, _code.Text); }
        finally { UseWaitCursor = false; Enabled = true; }
        if (r.ok)
        {
            MessageBox.Show(this, r.msg + "\n\n" + _lic.Status().Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Information);
            DialogResult = DialogResult.OK; Close();
        }
        else MessageBox.Show(this, r.msg, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
    }

    private async Task Lost()
    {
        string email = _email.Text.Trim();
        if (!email.Contains('@')) { MessageBox.Show(this, "Type your email address in the Email box first.", Text); return; }
        UseWaitCursor = true;
        var (ok, msg) = await _lic.ResendCodesAsync(email);
        UseWaitCursor = false;
        MessageBox.Show(this, msg, Text, MessageBoxButtons.OK, ok ? MessageBoxIcon.Information : MessageBoxIcon.Warning);
    }
}

/// <summary>Ask streamingidiot.com for a registration code.</summary>
internal sealed class RequestCodeDialog : Form
{
    private readonly LicenseManager _lic;
    private readonly TextBox _name, _email, _msg;

    public RequestCodeDialog(LicenseManager lic)
    {
        _lic = lic;
        Text = "Request a registration code";
        Icon = Program.AppIcon;
        BackColor = LicenseDialog.Bg; ForeColor = LicenseDialog.Text1; Font = new Font("Segoe UI", 9.5f);
        FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false; MinimizeBox = false; StartPosition = FormStartPosition.CenterParent;
        AutoScaleMode = AutoScaleMode.Dpi; AutoScaleDimensions = new SizeF(96f, 96f);
        AutoSize = true; AutoSizeMode = AutoSizeMode.GrowAndShrink; Padding = new Padding(18);

        var t = new TableLayoutPanel { ColumnCount = 2, AutoSize = true, Dock = DockStyle.Fill };
        t.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 80));
        t.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 380));
        var intro = new Label { Text = "Your code will be emailed to you and will only work with this email address.", AutoSize = true, MaximumSize = new Size(460, 0), ForeColor = LicenseDialog.Muted, Margin = new Padding(0, 0, 0, 10) };
        t.Controls.Add(intro, 0, 0); t.SetColumnSpan(intro, 2);
        _name = Box(); _email = Box(); _msg = Box(); _msg.Multiline = true; _msg.Height = 70; _msg.PlaceholderText = "Optional: how you'll use it";
        AddRow(t, 1, "Name", _name); AddRow(t, 2, "Email", _email); AddRow(t, 3, "Message", _msg);
        var bar = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft };
        var cancel = LicenseDialog.MakeButton("Cancel", false, (_, _) => Close());
        var send = LicenseDialog.MakeButton("Send request", true, async (_, _) => await Send());
        bar.Controls.Add(cancel); bar.Controls.Add(send);
        t.Controls.Add(bar, 0, 4); t.SetColumnSpan(bar, 2);
        Controls.Add(t);
        AcceptButton = send; CancelButton = cancel;
    }

    private static TextBox Box() => new() { Dock = DockStyle.Fill, BackColor = LicenseDialog.Field, ForeColor = LicenseDialog.Text1, BorderStyle = BorderStyle.FixedSingle, Margin = new Padding(0, 0, 0, 8) };

    private static void AddRow(TableLayoutPanel t, int row, string label, Control c)
    {
        t.Controls.Add(new Label { Text = label, AutoSize = true, ForeColor = LicenseDialog.Muted, Margin = new Padding(0, 4, 12, 0) }, 0, row);
        t.Controls.Add(c, 1, row);
    }

    private async Task Send()
    {
        if (_name.Text.Trim() == "" || !_email.Text.Contains('@'))
        { MessageBox.Show(this, "Please enter your name and a valid email address.", Text); return; }
        UseWaitCursor = true; Enabled = false;
        var (ok, msg) = await _lic.RequestLicenseAsync(_name.Text.Trim(), _email.Text.Trim(), _msg.Text);
        UseWaitCursor = false; Enabled = true;
        MessageBox.Show(this, msg, Text, MessageBoxButtons.OK, ok ? MessageBoxIcon.Information : MessageBoxIcon.Warning);
        if (ok) Close();
    }
}
