using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using Xunit;

namespace Companion.Tests;

/// <summary>Runs the real program, and stops only the process it started.</summary>
public class ProgramTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static int FreePort()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        return ((IPEndPoint)listener.LocalEndpoint).Port;
    }

    [Fact]
    public async Task The_program_listens_on_loopback_only_whatever_the_environment_says_and_reads_the_server_status()
    {
        using var server = new TcpListener(IPAddress.Loopback, 0);
        server.Start();
        var serving = Task.Run(
            async () =>
            {
                using var client = await server.AcceptTcpClientAsync(Token);
                var stream = client.GetStream();
                _ = await stream.ReadAsync(new byte[4096], Token);
                await stream.WriteAsync(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{\"status\":\"ok\"}"u8.ToArray(),
                    Token);
            },
            Token);
        var port = FreePort();
        var wide = FreePort();
        var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "Companion.Service.exe"))
        {
            RedirectStandardOutput = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };
        start.ArgumentList.Add($"--LocalUi:Port={port}");
        start.ArgumentList.Add($"--Server:Url=http://127.0.0.1:{((IPEndPoint)server.LocalEndpoint).Port}");
        start.ArgumentList.Add($"--urls=http://0.0.0.0:{wide}");
        foreach (var (name, value) in new[]
        {
            ("ASPNETCORE_URLS", $"http://0.0.0.0:{wide}"),
            ("ASPNETCORE_PREFERHOSTINGURLS", "true"),
            ("ASPNETCORE_HTTP_PORTS", $"{wide}"),
            ("DOTNET_URLS", $"http://0.0.0.0:{wide}"),
            ("HTTP_PORTS", $"{wide}"),
            ("URLS", $"http://0.0.0.0:{wide}"),
            ("Kestrel__Endpoints__Wide__Url", $"http://0.0.0.0:{wide}"),
            ("ASPNETCORE_Kestrel__Endpoints__Wide__Url", $"http://0.0.0.0:{wide}"),
        })
        {
            start.Environment[name] = value;
        }
        var output = new ConcurrentQueue<string>();
        using var process = Process.Start(start)!;
        process.OutputDataReceived += (_, e) => { if (e.Data is not null) output.Enqueue(e.Data); };
        process.BeginOutputReadLine();
        try
        {
            using var http = new HttpClient(new SocketsHttpHandler { UseProxy = false });
            var clock = Stopwatch.StartNew();
            var page = new StringBuilder();
            while (!page.ToString().Contains("<td>Connected</td>", StringComparison.Ordinal))
            {
                Assert.True(clock.Elapsed < TimeSpan.FromSeconds(30) && !process.HasExited, string.Join('\n', output));
                await Task.Delay(100, Token);
                try
                {
                    page.Clear().Append(await http.GetStringAsync(new Uri($"http://127.0.0.1:{port}/"), Token));
                }
                catch (HttpRequestException)
                {
                    // Not listening yet.
                }
            }

            var listeners = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners();
            Assert.DoesNotContain(listeners, listener => listener.Port == wide);
            Assert.All(listeners.Where(l => l.Port == port), l => Assert.True(IPAddress.IsLoopback(l.Address), l.ToString()));
            Assert.NotEmpty(output);
            Assert.All(output, line => Assert.StartsWith("{", line, StringComparison.Ordinal));
        }
        finally
        {
            process.Kill(entireProcessTree: true);
            await process.WaitForExitAsync(CancellationToken.None);
        }
        await serving;
    }
}
