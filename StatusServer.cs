using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;

namespace StreamScope;

/// <summary>
/// Read-only status page for phones and other PCs on the local network: health, alarms, recent events and
/// thumbnails of the main stream and multiview tiles. Off by default; optional PIN. Serves only its own page,
/// a JSON snapshot and JPEG thumbnails that the UI pushes to it.
/// </summary>
public sealed class StatusServer : IDisposable
{
    private readonly TcpListener _listener;
    private readonly CancellationTokenSource _cts = new();
    private readonly string _pin;
    private volatile string _json = "{}";
    private readonly Dictionary<string, byte[]> _thumbs = new();
    public int Port { get; }
    /// <summary>When the page (or its picture) was last requested: pictures are only made while someone is looking.</summary>
    public DateTime LastRequest { get; private set; } = DateTime.MinValue;

    public StatusServer(int port, string pin)
    {
        _pin = string.IsNullOrWhiteSpace(pin) ? null : pin.Trim();
        _listener = new TcpListener(IPAddress.Any, port);
        _listener.Start();
        Port = port;
        _ = Task.Run(AcceptLoop);
    }

    public void Update(string json, Dictionary<string, byte[]> thumbs)
    {
        _json = json ?? "{}";
        if (thumbs != null) lock (_thumbs) foreach (var kv in thumbs) _thumbs[kv.Key] = kv.Value;
    }

    /// <summary>Addresses other devices can use (IPv4 of adapters that are up).</summary>
    public static List<string> LocalAddresses()
    {
        var list = new List<string>();
        try
        {
            foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (ni.OperationalStatus != OperationalStatus.Up || ni.NetworkInterfaceType is NetworkInterfaceType.Loopback or NetworkInterfaceType.Tunnel) continue;
                foreach (var a in ni.GetIPProperties().UnicastAddresses)
                    if (a.Address.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(a.Address) && !a.Address.ToString().StartsWith("169.254."))
                        list.Add(a.Address.ToString());
            }
        }
        catch { }
        return list.Distinct().ToList();
    }

    private async Task AcceptLoop()
    {
        while (!_cts.IsCancellationRequested)
        {
            TcpClient c;
            try { c = await _listener.AcceptTcpClientAsync(_cts.Token); } catch { break; }
            _ = Task.Run(() => Handle(c));
        }
    }

    private async Task Handle(TcpClient client)
    {
        using var _ = client;
        try
        {
            client.ReceiveTimeout = 5000;
            var ns = client.GetStream();
            var buf = new byte[8192];
            int n = await ns.ReadAsync(buf).AsTask().WaitAsync(TimeSpan.FromSeconds(5));
            if (n <= 0) return;
            string req = Encoding.ASCII.GetString(buf, 0, n);
            string first = req.Split("\r\n")[0];
            var parts = first.Split(' ');
            if (parts.Length < 2 || parts[0] != "GET") { await Send(ns, 405, "text/plain", "GET only"u8.ToArray()); return; }
            var uri = new Uri("http://x" + parts[1]);
            LastRequest = DateTime.UtcNow;
            string pinGiven = System.Web.HttpUtility.ParseQueryString(uri.Query)["pin"];
            string cookie = req.Split("\r\n").FirstOrDefault(l => l.StartsWith("Cookie:", StringComparison.OrdinalIgnoreCase)) ?? "";
            bool authed = _pin == null || pinGiven == _pin || cookie.Contains("sspin=" + Uri.EscapeDataString(_pin));
            string setCookie = _pin != null && pinGiven == _pin ? $"Set-Cookie: sspin={Uri.EscapeDataString(_pin)}; Path=/; Max-Age=2592000; SameSite=Strict\r\n" : "";
            string path = uri.AbsolutePath;
            if (!authed)
            {
                if (path.StartsWith("/api") || path.StartsWith("/thumb")) { await Send(ns, 401, "text/plain", "PIN required"u8.ToArray()); return; }
                await Send(ns, 200, "text/html; charset=utf-8", Encoding.UTF8.GetBytes(LoginPage(pinGiven != null))); return;
            }
            if (path == "/" || path == "/index.html") await Send(ns, 200, "text/html; charset=utf-8", Encoding.UTF8.GetBytes(Page), setCookie);
            else if (path == "/api/status") await Send(ns, 200, "application/json", Encoding.UTF8.GetBytes(_json), setCookie);
            else if (path.StartsWith("/thumb/"))
            {
                string key = Path.GetFileNameWithoutExtension(path);
                byte[] img; lock (_thumbs) _thumbs.TryGetValue(key, out img);
                if (img == null) await Send(ns, 404, "text/plain", "no picture"u8.ToArray());
                else await Send(ns, 200, "image/jpeg", img);
            }
            else await Send(ns, 404, "text/plain", "not found"u8.ToArray());
        }
        catch { }
    }

    private static async Task Send(NetworkStream ns, int code, string type, byte[] body, string extra = "")
    {
        string head = $"HTTP/1.1 {code} {(code == 200 ? "OK" : "Error")}\r\nContent-Type: {type}\r\nContent-Length: {body.Length}\r\n" +
                      $"Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n{extra}\r\n";
        await ns.WriteAsync(Encoding.ASCII.GetBytes(head));
        await ns.WriteAsync(body);
    }

    private static string LoginPage(bool wrong) => $$"""
<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>StreamScope status</title>
<style>body{font:16px system-ui,sans-serif;background:#121212;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0;padding:16px}
form{background:#1e1e1e;padding:24px;border-radius:12px;width:min(320px,100%)}input,button{font:inherit;width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #444;background:#111;color:#eee;margin-top:10px}
button{background:#2f6fde;border:0;color:#fff}.e{color:#ff8a8a}</style></head><body><form><b>StreamScope status</b>
<input name="pin" type="password" inputmode="numeric" placeholder="PIN" autofocus>{{(wrong ? "<div class=e>Wrong PIN</div>" : "")}}<button>Open</button></form></body></html>
""";

    private const string Page = """
<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>StreamScope status</title>
<style>
:root{--bg:#111;--card:#1c1c1c;--line:#2c2c2c;--text:#eee;--muted:#999;--good:#2fbf4a;--warn:#e6a700;--bad:#ef4444}
@media (prefers-color-scheme: light){:root{--bg:#f4f4f5;--card:#fff;--line:#e4e4e7;--text:#18181b;--muted:#71717a}}
*{box-sizing:border-box}body{margin:0;font:15px/1.4 system-ui,Segoe UI,sans-serif;background:var(--bg);color:var(--text);padding:12px 16px 32px}
h1{font-size:17px;margin:0 0 2px}.sub{color:var(--muted);font-size:13px;margin-bottom:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
.card.bad{border-color:var(--bad);box-shadow:0 0 0 2px var(--bad)}.card.warn{border-color:var(--warn)}
.pic{aspect-ratio:16/9;background:#000;display:block;width:100%;object-fit:contain}.nopic{aspect-ratio:16/9;background:#000;display:grid;place-items:center;color:#666;font-size:13px}
.body{padding:10px 12px}.name{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kv{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;font-size:13px;margin-top:6px}.kv dt{color:var(--muted)}.kv dd{margin:0;text-align:right;font-variant-numeric:tabular-nums}
.health{font-size:26px;font-weight:700}.g{color:var(--good)}.w{color:var(--warn)}.b{color:var(--bad)}
.pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;margin:4px 4px 0 0;background:var(--bad);color:#fff}.pill.warn{background:var(--warn);color:#111}
ol{list-style:none;margin:0;padding:0;font-size:13px}ol li{padding:5px 0;border-top:1px solid var(--line)}ol time{color:var(--muted);margin-right:6px;font-variant-numeric:tabular-nums}
.stale{color:var(--bad);font-weight:600}
</style></head><body>
<h1 id="title">StreamScope</h1><div class="sub" id="sub">Connecting…</div>
<div class="grid" id="grid"></div>
<h2 style="font-size:15px;margin:18px 0 6px">Recent events</h2><div class="card"><div class="body"><ol id="ev"></ol></div></div>
<script>
const $=s=>document.querySelector(s), esc=t=>String(t??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'})[c]);
const cls=h=>h==null?'':h>=75?'g':h>=55?'w':'b';
function card(s,key){
  const sev=s.alarms&&s.alarms.some(a=>a.sev==='bad')?'bad':s.alarms&&s.alarms.length?'warn':'';
  return `<div class="card ${sev}">${s.thumb?`<img class="pic" src="/thumb/${key}.jpg?t=${s.thumb}" alt="">`:`<div class="nopic">${esc(s.state||'no picture')}</div>`}
  <div class="body"><div class="name">${esc(s.name||'—')}</div>
  ${s.health!=null?`<div class="health ${cls(s.health)}">${s.health}<span style="font-size:13px;font-weight:500;color:var(--muted)"> ${esc(s.label||'')}</span></div>`:''}
  ${(s.alarms||[]).map(a=>`<span class="pill ${a.sev==='bad'?'':'warn'}">${esc(a.text)}</span>`).join('')}
  <dl class="kv">${(s.rows||[]).map(r=>`<dt>${esc(r[0])}</dt><dd>${esc(r[1])}</dd>`).join('')}</dl></div></div>`;
}
async function tick(){
  try{
    const r=await fetch('/api/status',{cache:'no-store'}); if(r.status===401){location.reload();return}
    const d=await r.json(); const age=(Date.now()-d.time)/1000;
    $('#title').textContent=(d.session?d.session+' — ':'')+'StreamScope';
    $('#sub').innerHTML=`${esc(d.pc||'')} · updated ${new Date(d.time).toLocaleTimeString()}`+(age>15?` <span class="stale">(no update for ${Math.round(age)} s: is StreamScope still running?)</span>`:'');
    $('#grid').innerHTML=[d.main?card(d.main,'main'):'',...(d.tiles||[]).map((t,i)=>card(t,'tile'+(i+1)))].join('')||'<div class="sub">Nothing playing</div>';
    $('#ev').innerHTML=(d.events||[]).map(e=>`<li><time>${esc(e.t)}</time><span class="${e.sev==='bad'?'b':e.sev==='warn'?'w':e.sev==='good'?'g':''}">${esc(e.text)}</span></li>`).join('')||'<li>No events</li>';
  }catch(e){$('#sub').innerHTML='<span class="stale">StreamScope is not reachable</span>'}
}
tick();setInterval(tick,3000);
</script></body></html>
""";

    public void Dispose() { _cts.Cancel(); try { _listener.Stop(); } catch { } }
}
