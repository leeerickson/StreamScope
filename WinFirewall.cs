using System.Collections;
using System.Reflection;

namespace StreamScope;

/// <summary>
/// What Windows Firewall does with incoming UDP for a program, and (elevated, only when the user asks for it) an allow
/// rule. Reading the rules needs no administrator rights. Other security software with its own firewall isn't visible here.
/// </summary>
public static class WinFirewall
{
    public enum State { Unknown, Off, Allowed, Blocked, NoRule }
    /// <summary><see cref="Managed"/>: an organisation's policy decides, so a rule added on this PC may have no effect.</summary>
    public sealed record Verdict(State State, bool Managed);

    private const int Inbound = 1, Udp = 17, AnyProtocol = 256, ActionBlock = 0, ActionAllow = 1;
    public const string AllowSwitch = "--allow-udp";
    private const string RuleName = "SI StreamScope (incoming UDP streams)";

    public static Verdict Check(string exe, int port)
    {
        try
        {
            dynamic policy = Policy();
            int profiles = policy.CurrentProfileTypes;
            bool on = false;
            foreach (int p in new[] { 1, 2, 4 })   // domain, private, public
                if ((profiles & p) != 0) on |= (bool)((object)policy).GetType().InvokeMember("FirewallEnabled", BindingFlags.GetProperty, null, policy, new object[] { p });
            bool managed = (int)policy.LocalPolicyModifyState != 0;
            if (!on) return new Verdict(State.Off, managed);
            bool allowed = false;
            foreach (dynamic r in (IEnumerable)policy.Rules)
            {
                if (!Matches(r, exe, profiles) || !PortMatches((string)r.LocalPorts, port)) continue;
                if ((int)r.Action == ActionBlock) return new Verdict(State.Blocked, managed);   // a block wins over any allow
                allowed = true;
            }
            return new Verdict(allowed ? State.Allowed : State.NoRule, managed);
        }
        catch (Exception) { return new Verdict(State.Unknown, false); }
    }

    /// <summary>Runs elevated ("StreamScope.exe --allow-udp program…"): turns off rules that block incoming UDP for these programs and adds one that allows it.</summary>
    public static int AllowElevated(IEnumerable<string> programs)
    {
        try
        {
            dynamic policy = Policy();
            int profiles = policy.CurrentProfileTypes;
            foreach (string exe in programs.Where(File.Exists))
            {
                bool allowed = false;
                foreach (dynamic r in (IEnumerable)policy.Rules)
                {
                    if (!Matches(r, exe, profiles)) continue;
                    if ((int)r.Action == ActionBlock) r.Enabled = false;   // off, not deleted: it can be turned back on in Windows' settings
                    else if (PortMatches((string)r.LocalPorts, -1)) allowed = true;
                }
                if (allowed) continue;
                dynamic rule = Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FWRule", true));
                rule.Name = RuleName;
                rule.Description = "Lets StreamScope receive UDP and RTP streams. Added from StreamScope.";
                rule.ApplicationName = exe;
                rule.Protocol = Udp;
                rule.Direction = Inbound;
                rule.Action = ActionAllow;
                rule.Profiles = profiles;
                rule.Enabled = true;
                policy.Rules.Add(rule);
            }
            return 0;
        }
        catch (Exception) { return 1; }
    }

    private static object Policy() => Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FwPolicy2", true));

    private static bool Matches(dynamic r, string exe, int profiles)
    {
        string app = r.ApplicationName;
        if (string.IsNullOrEmpty(app) || !string.Equals(Environment.ExpandEnvironmentVariables(app), exe, StringComparison.OrdinalIgnoreCase)) return false;
        return (bool)r.Enabled && (int)r.Direction == Inbound && ((int)r.Profiles & profiles) != 0 && (int)r.Protocol is Udp or AnyProtocol;
    }

    // "*", "5000", "5000-5010,6000"; port -1 = only a rule for every port matches
    private static bool PortMatches(string ports, int port)
    {
        if (string.IsNullOrEmpty(ports) || ports == "*") return true;
        foreach (var part in ports.Split(','))
        {
            var ab = part.Trim().Split('-');
            if (int.TryParse(ab[0], out int a) && port >= a && port <= (ab.Length > 1 && int.TryParse(ab[1], out int b) ? b : a)) return true;
        }
        return false;
    }
}
