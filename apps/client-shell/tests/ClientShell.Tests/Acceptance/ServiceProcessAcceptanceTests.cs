// Acceptance tests for P1-30: the real service program, run as an ordinary console process.
// Each test uses its own pipe name and stops only the process it started.
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using ClientShell.Core;
using ClientShell.Ipc;
using Xunit;

namespace ClientShell.Tests.Acceptance;

public class ServiceProcessAcceptanceTests
{
    private static readonly SecurityIdentifier Me = WindowsIdentity.GetCurrent().User!;

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static string NewName() => "club-accept-exe-" + Guid.NewGuid().ToString("N");

    private sealed class Service : IDisposable
    {
        private readonly Process _process;

        public ConcurrentQueue<string> Output { get; } = new();

        public Service(params string[] arguments)
        {
            var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "ClientShell.Service.exe"))
            {
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            foreach (var argument in arguments)
            {
                start.ArgumentList.Add(argument);
            }
            // Settings on the developer's machine must not leak into the test.
            foreach (var key in start.Environment.Keys.Where(k => k.StartsWith("Pipe__", StringComparison.OrdinalIgnoreCase)
                || k.StartsWith("Server__", StringComparison.OrdinalIgnoreCase)).ToList())
            {
                start.Environment.Remove(key);
            }
            _process = Process.Start(start)!;
            _process.OutputDataReceived += (_, e) => { if (e.Data is not null) Output.Enqueue(e.Data); };
            _process.ErrorDataReceived += (_, e) => { if (e.Data is not null) Output.Enqueue(e.Data); };
            _process.BeginOutputReadLine();
            _process.BeginErrorReadLine();
        }

        public bool Running => !_process.HasExited;

        public string Log => string.Join('\n', Output);

        public async Task WaitForLog(string text)
        {
            var clock = Stopwatch.StartNew();
            while (!Log.Contains(text, StringComparison.Ordinal))
            {
                Assert.True(clock.Elapsed < TimeSpan.FromSeconds(30) && Running, $"'{text}' was not logged:\n{Log}");
                await Task.Delay(50, Token);
            }
        }

        public async Task<int> ExitCode()
        {
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(Token);
            limit.CancelAfter(TimeSpan.FromSeconds(30));
            await _process.WaitForExitAsync(limit.Token);
            return _process.ExitCode;
        }

        public void Dispose()
        {
            if (!_process.HasExited)
            {
                _process.Kill(entireProcessTree: true);
                _process.WaitForExit(10000);
            }
            _process.Dispose();
        }
    }

    private static Task<ServiceLinkState> Ping(string name) =>
        new PipeClient(new PipeClientOptions { PipeName = name, ExpectedServiceAccount = Me, Timeout = TimeSpan.FromSeconds(10) })
            .PingAsync(Token);

    [Fact]
    public async Task P1_30_the_service_runs_as_a_console_program_answers_a_ping_and_reads_the_server_status()
    {
        using var server = new TcpListener(IPAddress.Loopback, 0);
        server.Start();
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(Token);
        var request = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var serving = Task.Run(
            async () =>
            {
                using var client = await server.AcceptTcpClientAsync(stop.Token);
                var stream = client.GetStream();
                var buffer = new byte[4096];
                var read = await stream.ReadAsync(buffer, stop.Token);
                request.TrySetResult(Encoding.ASCII.GetString(buffer, 0, read));
                await stream.WriteAsync(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{\"status\":\"ok\"}"u8.ToArray(),
                    stop.Token);
            },
            stop.Token);
        var name = NewName();
        var port = ((IPEndPoint)server.LocalEndpoint).Port;

        using var service = new Service($"--Pipe:Name={name}", $"--Server:Url=http://127.0.0.1:{port}");
        await service.WaitForLog("Listening on pipe");

        Assert.Equal(ServiceLinkState.Connected, await Ping(name));
        Assert.StartsWith("GET /api/v1/status HTTP/1.1", await request.Task.WaitAsync(TimeSpan.FromSeconds(30), Token));
        await service.WaitForLog("Server status is now Ok");
        await serving;
        Assert.True(service.Running);
        Assert.All(service.Output, line => JsonDocument.Parse(line).Dispose()); // Structured JSON logs.
    }

    // P2-18 replaced the P1-30 behaviour, where the second copy exited.
    [Fact]
    public async Task P2_18_a_service_that_finds_the_pipe_name_taken_keeps_running_and_takes_it_when_free()
    {
        var name = NewName();
        Service? second = null;
        try
        {
            using (var first = new Service($"--Pipe:Name={name}"))
            {
                await first.WaitForLog("Listening on pipe");

                second = new Service($"--Pipe:Name={name}");
                await second.WaitForLog("The pipe cannot be listened on");

                Assert.True(second.Running);
                Assert.DoesNotContain("Listening on pipe", second.Log);
                Assert.Equal(ServiceLinkState.Connected, await Ping(name));
            }

            await second.WaitForLog("Listening on pipe");
            Assert.Equal(ServiceLinkState.Connected, await Ping(name));
            // One warning, however many tries it took until the name was free.
            Assert.Single(second.Output, line => line.Contains("The pipe cannot be listened on", StringComparison.Ordinal));
        }
        finally
        {
            second?.Dispose();
        }
    }

    [Theory]
    [InlineData("--Pipe:ClientSid=S-1-1-0")]
    [InlineData("--Pipe:ClientSid=S-1-5-32-545")]
    [InlineData("--Pipe:ClientSid=nonsense")]
    [InlineData("--Pipe:ServiceSid=S-1-5-21-2000000001-2000000002-2000000003-1107")]
    [InlineData("--Server:Url=http://club.example")]
    [InlineData("--Server:Url=club.example")]
    [InlineData("--Server:CheckSeconds=0")]
    public async Task P1_30_the_service_does_not_start_with_an_unsafe_setting(string setting)
    {
        var name = NewName();
        using var service = new Service($"--Pipe:Name={name}", setting);

        Assert.NotEqual(0, await service.ExitCode());
        Assert.DoesNotContain("Listening on pipe", service.Log);
    }
}
