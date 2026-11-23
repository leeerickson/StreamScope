using System.Net;
using System.Net.Sockets;

namespace StreamScope;

/// <summary>
/// Serves the interface files to the window on http://127.0.0.1:&lt;random port&gt;/. (On Windows WebView2 maps a
/// virtual host name to the folder; WebKit has no equivalent that also allows media streaming, so a tiny local
/// server does it.) Only the loopback address is bound and requests for paths outside the folder are refused.
/// </summary>
public sealed class WebServer : IDisposable
{
    private readonly HttpListener _http = new();
    private readonly string _root;
    public int Port { get; }
    public string BaseUrl => $"http://127.0.0.1:{Port}/";

    private static readonly Dictionary<string, string> Mime = new(StringComparer.OrdinalIgnoreCase)
    {
        [".html"] = "text/html; charset=utf-8", [".js"] = "text/javascript; charset=utf-8", [".css"] = "text/css; charset=utf-8",
        [".json"] = "application/json", [".svg"] = "image/svg+xml", [".png"] = "image/png", [".jpg"] = "image/jpeg",
        [".ico"] = "image/x-icon", [".woff2"] = "font/woff2", [".txt"] = "text/plain; charset=utf-8", [".wasm"] = "application/wasm"
    };

    public WebServer(string root)
    {
        _root = Path.GetFullPath(root) + Path.DirectorySeparatorChar;
        var probe = new TcpListener(IPAddress.Loopback, 0); probe.Start();
        Port = ((IPEndPoint)probe.LocalEndpoint).Port; probe.Stop();
        _http.Prefixes.Add(BaseUrl);
        _http.Start();
        _ = Task.Run(Loop);
    }

    private async Task Loop()
    {
        while (_http.IsListening)
        {
            HttpListenerContext ctx;
            try { ctx = await _http.GetContextAsync(); } catch { return; }
            _ = Task.Run(() => Serve(ctx));
        }
    }

    private void Serve(HttpListenerContext ctx)
    {
        try
        {
            string rel = Uri.UnescapeDataString(ctx.Request.Url!.AbsolutePath.TrimStart('/'));
            if (rel.Length == 0) rel = "index.html";
            string full = Path.GetFullPath(Path.Combine(_root, rel));
            if (!full.StartsWith(_root, StringComparison.Ordinal) || !File.Exists(full)) { ctx.Response.StatusCode = 404; ctx.Response.Close(); return; }
            byte[] body = File.ReadAllBytes(full);
            ctx.Response.ContentType = Mime.TryGetValue(Path.GetExtension(full), out var t) ? t : "application/octet-stream";
            ctx.Response.Headers["Cache-Control"] = "no-store";
            ctx.Response.ContentLength64 = body.Length;
            ctx.Response.OutputStream.Write(body);
            ctx.Response.Close();
        }
        catch { try { ctx.Response.Abort(); } catch { } }
    }

    public void Dispose() { try { _http.Stop(); _http.Close(); } catch { } }
}
