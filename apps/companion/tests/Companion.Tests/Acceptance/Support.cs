using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using Companion.Service;
using Microsoft.AspNetCore.Builder;
using Xunit;

namespace Companion.Tests.Acceptance;

internal static class Support
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    public static async Task<WebApplication> StartApp(params string[] args)
    {
        var app = CompanionApp.Create(["--LocalUi:Port=0", .. args], AppContext.BaseDirectory);
        await CompanionApp.StartAsync(app, Token);
        return app;
    }

    public static int PortOf(WebApplication app, string address) =>
        new Uri(app.Urls.Single(url => url.Contains(address, StringComparison.Ordinal))).Port;

    public static int FreePort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }

    public static HttpClient Http() =>
        new(new SocketsHttpHandler { UseProxy = false }) { Timeout = TimeSpan.FromSeconds(10) };

    /// <summary>Sends bytes exactly as written, for requests that HttpClient would tidy up.</summary>
    public static async Task<string> Raw(IPAddress address, int port, string request)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(Token);
        limit.CancelAfter(TimeSpan.FromSeconds(10));
        using var client = new TcpClient(address.AddressFamily);
        await client.ConnectAsync(address, port, limit.Token);
        var stream = client.GetStream();
        await stream.WriteAsync(Encoding.ASCII.GetBytes(request), limit.Token);
        using var reader = new StreamReader(stream, Encoding.UTF8);
        return await reader.ReadToEndAsync(limit.Token);
    }

    /// <summary>This computer's addresses that other computers could use.</summary>
    public static IReadOnlyList<IPAddress> NetworkAddresses() =>
    [
        .. NetworkInterface.GetAllNetworkInterfaces()
            .Where(adapter => adapter.OperationalStatus == OperationalStatus.Up
                && adapter.NetworkInterfaceType != NetworkInterfaceType.Loopback)
            .SelectMany(adapter => adapter.GetIPProperties().UnicastAddresses)
            .Select(unicast => unicast.Address)
            .Where(address => !IPAddress.IsLoopback(address)),
    ];

    public static async Task<bool> CanConnect(IPAddress address, int port)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(Token);
        limit.CancelAfter(TimeSpan.FromSeconds(3));
        using var client = new TcpClient(address.AddressFamily);
        try
        {
            await client.ConnectAsync(address, port, limit.Token);
            return true;
        }
        catch (SocketException)
        {
            return false;
        }
        catch (OperationCanceledException) when (!Token.IsCancellationRequested)
        {
            return false;
        }
    }

    /// <summary>Reads the page until it holds the text. Fails after 30 seconds.</summary>
    public static async Task<string> WaitForPage(int port, string text)
    {
        using var http = Http();
        var clock = Stopwatch.StartNew();
        var page = "";
        while (clock.Elapsed < TimeSpan.FromSeconds(30))
        {
            try
            {
                page = await http.GetStringAsync(new Uri($"http://127.0.0.1:{port}/?lang=en"), Token);
                if (page.Contains(text, StringComparison.Ordinal))
                {
                    return page;
                }
            }
            catch (HttpRequestException)
            {
                // Not listening yet.
            }
            await Task.Delay(100, Token);
        }
        Assert.Fail($"The page never showed '{text}'. Last page: {page}");
        return page;
    }

    public static string CompanionFolder()
    {
        var folder = new DirectoryInfo(AppContext.BaseDirectory);
        while (folder is not null && !File.Exists(Path.Combine(folder.FullName, "Companion.slnx")))
        {
            folder = folder.Parent;
        }
        Assert.NotNull(folder);
        return folder.FullName;
    }

    /// <summary>The real program. Disposing stops only the process it started.</summary>
    public sealed class Program : IDisposable
    {
        public Program(params string[] args)
        {
            var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "Companion.Service.exe"))
            {
                RedirectStandardOutput = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            foreach (var arg in args)
            {
                start.ArgumentList.Add(arg);
            }
            Process = Process.Start(start)!;
            Process.OutputDataReceived += (_, e) =>
            {
                if (e.Data is not null)
                {
                    Output.Enqueue(e.Data);
                }
            };
            Process.BeginOutputReadLine();
        }

        public Process Process { get; }

        public ConcurrentQueue<string> Output { get; } = new();

        public void Dispose()
        {
            if (!Process.HasExited)
            {
                Process.Kill(entireProcessTree: true);
                Process.WaitForExit(10_000);
            }
            Process.Dispose();
        }
    }

    /// <summary>A stand-in server on loopback that gives every request the same answer.</summary>
    public sealed class FakeServer : IDisposable
    {
        private readonly TcpListener _listener;
        private readonly CancellationTokenSource _stop = new();

        /// <param name="port">0 for any free port.</param>
        /// <param name="response">The whole answer, or null to accept and never answer.</param>
        public FakeServer(int port, string? response)
        {
            _listener = new TcpListener(IPAddress.Loopback, port);
            _listener.Start();
            _ = Serve(response, _stop.Token);
        }

        public int Port => ((IPEndPoint)_listener.LocalEndpoint).Port;

        public string Url => $"http://127.0.0.1:{Port}";

        public ConcurrentQueue<string> Requests { get; } = new();

        public static string Answer(string status, string body) =>
            $"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {Encoding.UTF8.GetByteCount(body)}\r\nConnection: close\r\n\r\n{body}";

        private async Task Serve(string? response, CancellationToken stop)
        {
            var held = new List<TcpClient>();
            try
            {
                while (true)
                {
                    var client = await _listener.AcceptTcpClientAsync(stop);
                    held.Add(client);
                    var buffer = new byte[4096];
                    var read = await client.GetStream().ReadAsync(buffer, stop);
                    Requests.Enqueue(Encoding.ASCII.GetString(buffer, 0, read));
                    if (response is not null)
                    {
                        await client.GetStream().WriteAsync(Encoding.UTF8.GetBytes(response), stop);
                        client.Close();
                    }
                }
            }
            catch (Exception error) when (error is OperationCanceledException or IOException or SocketException or ObjectDisposedException)
            {
                // The test is over, or the Companion hung up.
            }
            finally
            {
                held.ForEach(client => client.Dispose());
            }
        }

        public void Dispose()
        {
            _stop.Cancel();
            _listener.Dispose();
            _stop.Dispose();
        }
    }
}
