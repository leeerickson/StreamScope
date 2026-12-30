// CI test (Windows, administrator): udp-test.exe <ffmpeg.exe>
// Sends a multicast stream and checks that UdpCheck finds it, and that VLC and FFmpeg play it with the option StreamScope
// passes to pick a network connection. Windows hands multicast sent on the same PC to every connection that joined, so a
// single machine can't show a stream that is on one connection only; this checks that VLC uses the number we give it.
// Then checks
// WinFirewall's verdicts against real firewall rules, and that the elevated fix turns a block into an allow.
using System.Diagnostics;
using System.Net;
using LibVLCSharp.Shared;
using StreamScope;

const string Url = "udp://@233.3.3.213:30120";
string ffmpeg = args[0], me = Environment.ProcessPath;
if (args.Length > 1 && args[0] == WinFirewall.AllowSwitch) return WinFirewall.AllowElevated(args.Skip(1));
int failed = 0;
void Check(bool ok, string what) { Console.WriteLine((ok ? "ok    " : "FAIL  ") + what); if (!ok) failed++; }

Check(UdpCheck.TryParseMulticast(Url, out var group, out int port) && group.Equals(IPAddress.Parse("233.3.3.213")) && port == 30120, "reads group and port");
Check(UdpCheck.TryParseMulticast("rtp://239.1.1.1", out _, out int p2) && p2 == 1234, "no @ and no port");
Check(!UdpCheck.TryParseMulticast("udp://@:1234", out _, out _) && !UdpCheck.TryParseMulticast("udp://@10.0.0.5:1234", out _, out _), "unicast isn't multicast");

var none = UdpCheck.Run(group, port, 1000);
Check(none.Best == null && none.Error == null && none.Tried.Count > 0, "silence: nothing found on " + string.Join(", ", none.Tried) + none.Error);

var def = UdpCheck.DefaultAddress(group, port);
foreach (var n in UdpCheck.Nics()) Console.WriteLine($"      {n}{(n.Address.Equals(def) ? "  <- Windows' choice" : "")}");
var target = UdpCheck.Nics().FirstOrDefault(n => !IPAddress.IsLoopback(n.Address) && !n.Address.Equals(def));
if (target == null) { Console.WriteLine("FAIL  this machine has no second network connection to test with"); return 1; }
Console.WriteLine("      sending on " + target.Name);

using var sender = Process.Start(new ProcessStartInfo(ffmpeg, $"-nostdin -loglevel error -re -f lavfi -i testsrc2=size=640x360:rate=25 -c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 25 -t 90 -f mpegts \"udp://233.3.3.213:30120?pkt_size=1316&localaddr={target.Address}&ttl=1\"") { UseShellExecute = false });
try
{
    Thread.Sleep(2000);
    var r = UdpCheck.Run(group, port);
    Check(r.Best != null, $"stream found: {r.Best} · {r.Packets} packets {r.Error}");
    if (r.Best == null) return 1;

    Core.Initialize();
    using var vlc = new LibVLC();
    int Read(string option)
    {
        using var media = new Media(vlc, Url, FromType.FromLocation);
        if (option != null) media.AddOption(option);
        using var player = new MediaPlayer(vlc);
        player.Play(media);
        Thread.Sleep(4000);
        int n = media.Statistics.ReadBytes;
        player.Stop();
        return n;
    }
    bool refused = false;
    vlc.Log += (_, e) => { if (e.Message?.Contains("multicast") == true) { Console.WriteLine("      vlc: " + e.Message); refused = true; } };
    int nic = Read(":miface=" + target.VlcName);
    Check(nic > 0 && !refused, $"VLC with miface={target.VlcName} gets the stream ({nic} bytes)");
    int bogus = Read(":miface=9999");
    Check(refused, $"VLC refuses a connection number that doesn't exist, so the option is really used ({bogus} bytes)");

    using var rx = Process.Start(new ProcessStartInfo(ffmpeg, $"-nostdin -loglevel error -i \"{Url}?localaddr={target.Address}\" -t 1 -c copy -f null -") { UseShellExecute = false });
    bool done = rx.WaitForExit(15000); if (!done) rx.Kill();
    Check(done && rx.ExitCode == 0, "FFmpeg with localaddr gets the stream");
}
finally { try { sender.Kill(); } catch { } }

// ---- Windows Firewall
static void Netsh(string a) { using var p = Process.Start(new ProcessStartInfo("netsh", "advfirewall " + a) { UseShellExecute = false, RedirectStandardOutput = true }); p.StandardOutput.ReadToEnd(); p.WaitForExit(); }
Netsh("set allprofiles state on");
Netsh($"firewall delete rule name=all program=\"{me}\"");
Check(WinFirewall.Check(me, port).State == WinFirewall.State.NoRule, "no rule: " + WinFirewall.Check(me, port));
Netsh($"firewall add rule name=udptest dir=in action=block protocol=UDP program=\"{me}\"");
Check(WinFirewall.Check(me, port).State == WinFirewall.State.Blocked, "block rule: " + WinFirewall.Check(me, port));
using (var fix = Process.Start(new ProcessStartInfo(me, $"{WinFirewall.AllowSwitch} \"{me}\"") { UseShellExecute = false })) { fix.WaitForExit(); Check(fix.ExitCode == 0, "--allow-udp exit code"); }
Check(WinFirewall.Check(me, port).State == WinFirewall.State.Allowed, "after --allow-udp: " + WinFirewall.Check(me, port));
Netsh($"firewall delete rule name=all program=\"{me}\"");
Netsh("set allprofiles state off");
Check(WinFirewall.Check(me, port).State == WinFirewall.State.Off, "firewall off: " + WinFirewall.Check(me, port));

Console.WriteLine(failed == 0 ? "all passed" : failed + " failed");
return failed == 0 ? 0 : 1;
