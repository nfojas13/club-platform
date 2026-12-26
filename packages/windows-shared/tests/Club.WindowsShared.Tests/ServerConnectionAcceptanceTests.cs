// Acceptance tests for P1-30: packages/windows-shared connects to a server using the
// generated contract types. A real socket on this computer stands in for the server.
using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using Club.Contracts;
using Xunit;

namespace Club.WindowsShared.Tests;

public class ServerConnectionAcceptanceTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static readonly string OkBody =
        JsonSerializer.Serialize(new PublicStatus { Status = PublicStatusStatus.Ok }, ContractJson.Options);

    private static string Response(string status, string body, string headers = "") =>
        $"HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {Encoding.UTF8.GetByteCount(body)}\r\n{headers}Connection: close\r\n\r\n{body}";

    private sealed class FakeServer : IAsyncDisposable
    {
        private readonly TcpListener _listener;
        private readonly CancellationTokenSource _stop = new();
        private readonly Func<NetworkStream, CancellationToken, Task> _answer;
        private readonly Task _loop;

        public ConcurrentQueue<string> Requests { get; } = new();

        public int Port { get; }

        public Uri Url => new($"http://127.0.0.1:{Port}/");

        public FakeServer(Func<NetworkStream, CancellationToken, Task> answer, int port = 0)
        {
            _answer = answer;
            _listener = new TcpListener(IPAddress.Loopback, port);
            _listener.Start();
            Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
            _loop = Task.Run(Run);
        }

        public static FakeServer Sending(string response) =>
            new((stream, stop) => stream.WriteAsync(Encoding.UTF8.GetBytes(response), stop).AsTask());

        private async Task Run()
        {
            var open = new List<Task>();
            try
            {
                while (true)
                {
                    var client = await _listener.AcceptTcpClientAsync(_stop.Token);
                    open.Add(Serve(client));
                }
            }
            catch (OperationCanceledException)
            {
            }
            await Task.WhenAll(open);
        }

        private async Task Serve(TcpClient client)
        {
            using (client)
            {
                try
                {
                    var stream = client.GetStream();
                    var buffer = new byte[8192];
                    var length = 0;
                    while (!Encoding.ASCII.GetString(buffer, 0, length).Contains("\r\n\r\n", StringComparison.Ordinal))
                    {
                        var read = await stream.ReadAsync(buffer.AsMemory(length), _stop.Token);
                        if (read == 0)
                        {
                            return;
                        }
                        length += read;
                    }
                    Requests.Enqueue(Encoding.ASCII.GetString(buffer, 0, length));
                    await _answer(stream, _stop.Token);
                }
                catch (Exception error) when (error is IOException or OperationCanceledException or SocketException)
                {
                    // The caller left, or the test is over.
                }
            }
        }

        public async ValueTask DisposeAsync()
        {
            await _stop.CancelAsync();
            await _loop;
            _listener.Stop();
            _stop.Dispose();
        }
    }

    private static async Task<ServerStatusResult> Status(Uri url)
    {
        using var connection = new ServerConnection(url);
        return await connection.GetStatusAsync(Token).WaitAsync(TimeSpan.FromSeconds(30), Token);
    }

    [Fact]
    public void P1_30_the_connection_is_built_on_the_generated_contract_types() =>
        Assert.Contains(
            typeof(ServerConnection).Assembly.GetReferencedAssemblies(),
            assembly => assembly.Name == typeof(PublicStatus).Assembly.GetName().Name);

    [Fact]
    public async Task P1_30_the_contract_answer_is_read_from_the_public_status_path_without_credentials()
    {
        await using var server = FakeServer.Sending(Response("200 OK", OkBody));

        Assert.Equal(ServerStatusResult.Ok, await Status(server.Url));

        var request = Assert.Single(server.Requests);
        Assert.StartsWith("GET /api/v1/status HTTP/1.1\r\n", request);
        Assert.DoesNotContain("Authorization:", request, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Cookie:", request, StringComparison.OrdinalIgnoreCase);
    }

    [Theory]
    [InlineData("503 Service Unavailable", ServerStatusResult.NotReady)]
    [InlineData("500 Internal Server Error", ServerStatusResult.UnexpectedAnswer)]
    [InlineData("404 Not Found", ServerStatusResult.UnexpectedAnswer)]
    [InlineData("401 Unauthorized", ServerStatusResult.UnexpectedAnswer)]
    [InlineData("201 Created", ServerStatusResult.UnexpectedAnswer)]
    public async Task P1_30_only_200_counts_as_ok_whatever_the_body_says(string status, ServerStatusResult expected)
    {
        await using var server = FakeServer.Sending(Response(status, OkBody));

        Assert.Equal(expected, await Status(server.Url));
    }

    [Theory]
    [InlineData("301 Moved Permanently")]
    [InlineData("302 Found")]
    [InlineData("307 Temporary Redirect")]
    [InlineData("308 Permanent Redirect")]
    public async Task P1_30_a_redirect_is_not_followed(string status)
    {
        await using var other = FakeServer.Sending(Response("200 OK", OkBody));
        await using var server = FakeServer.Sending(Response(status, "", $"Location: {other.Url}api/v1/status\r\n"));

        Assert.Equal(ServerStatusResult.UnexpectedAnswer, await Status(server.Url));
        Assert.Empty(other.Requests);
    }

    [Fact]
    public async Task P1_30_a_cookie_from_the_server_is_not_sent_back()
    {
        await using var server = FakeServer.Sending(Response("200 OK", OkBody, "Set-Cookie: session=abc; Path=/\r\n"));
        using var connection = new ServerConnection(server.Url);

        await connection.GetStatusAsync(Token);
        await connection.GetStatusAsync(Token);

        Assert.Equal(2, server.Requests.Count);
        Assert.All(server.Requests, request => Assert.DoesNotContain("Cookie:", request, StringComparison.OrdinalIgnoreCase));
    }

    [Theory]
    [InlineData("")]
    [InlineData("<html>portal login</html>")]
    [InlineData("{\"status\":\"degraded\"}")]
    [InlineData("{\"Status\":1}")]
    [InlineData("[]")]
    [InlineData("{\"status\":")]
    public async Task P1_30_a_body_that_is_not_the_contract_is_unexpected(string body)
    {
        await using var server = FakeServer.Sending(Response("200 OK", body));

        Assert.Equal(ServerStatusResult.UnexpectedAnswer, await Status(server.Url));
    }

    [Fact]
    public async Task P1_30_a_huge_body_with_a_length_is_not_accepted()
    {
        await using var server = FakeServer.Sending(Response("200 OK", OkBody + new string(' ', 5_000_000)));

        Assert.Equal(ServerStatusResult.UnexpectedAnswer, await Status(server.Url));
    }

    [Fact]
    public async Task P1_30_a_body_that_never_ends_is_given_up_on()
    {
        await using var server = new FakeServer(async (stream, stop) =>
        {
            await stream.WriteAsync("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n"u8.ToArray(), stop);
            var block = Encoding.ASCII.GetBytes(new string(' ', 65536));
            while (true)
            {
                await stream.WriteAsync(block, stop);
            }
        });

        Assert.Equal(ServerStatusResult.UnexpectedAnswer, await Status(server.Url));
    }

    [Theory]
    [InlineData("")]
    [InlineData("SSH-2.0-OpenSSH_9.0\r\n")]
    public async Task P1_30_something_that_is_not_http_is_reported_not_thrown(string answer)
    {
        await using var server = FakeServer.Sending(answer);

        Assert.Equal(ServerStatusResult.Unreachable, await Status(server.Url));
    }

    [Theory]
    [InlineData("")]
    [InlineData("HTTP/1.1 200 OK\r\nContent-Length: 15\r\n\r\n{\"sta")]
    public async Task P1_30_a_server_that_stops_answering_is_unreachable_within_the_time_limit(string before)
    {
        await using var server = new FakeServer(async (stream, stop) =>
        {
            await stream.WriteAsync(Encoding.ASCII.GetBytes(before), stop);
            await Task.Delay(Timeout.Infinite, stop);
        });

        Assert.Equal(ServerStatusResult.Unreachable, await Status(server.Url));
    }

    [Fact]
    public async Task P1_30_the_same_connection_recovers_after_the_server_restarts()
    {
        var first = FakeServer.Sending(Response("200 OK", OkBody));
        var port = first.Port;
        using var connection = new ServerConnection(first.Url);
        Assert.Equal(ServerStatusResult.Ok, await connection.GetStatusAsync(Token));

        await first.DisposeAsync();
        Assert.Equal(ServerStatusResult.Unreachable, await connection.GetStatusAsync(Token));

        await using var second = new FakeServer(
            (stream, stop) => stream.WriteAsync(Encoding.UTF8.GetBytes(Response("200 OK", OkBody)), stop).AsTask(), port);
        Assert.Equal(ServerStatusResult.Ok, await connection.GetStatusAsync(Token));
    }

    [Fact]
    public async Task P1_30_a_cancelled_check_is_cancelled_not_reported_as_a_status()
    {
        await using var server = new FakeServer((_, stop) => Task.Delay(Timeout.Infinite, stop));
        using var connection = new ServerConnection(server.Url);
        using var cancel = CancellationTokenSource.CreateLinkedTokenSource(Token);
        cancel.CancelAfter(TimeSpan.FromMilliseconds(200));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => connection.GetStatusAsync(cancel.Token));
    }

    [Theory]
    [InlineData("https://club.example")]
    [InlineData("https://192.168.1.10:8443/club")]
    [InlineData("http://localhost:3000")]
    [InlineData("http://127.0.0.1:3000")]
    [InlineData("http://[::1]:3000")]
    public void P1_30_https_or_this_computer_is_allowed(string url) =>
        ServerConnection.CheckServerUrl(new Uri(url));

    [Theory]
    [InlineData("http://club.example")]
    [InlineData("http://192.168.1.10")]
    [InlineData("http://10.0.0.5:3000")]
    [InlineData("http://0.0.0.0:3000")]
    [InlineData("http://localhost.example.com")]
    [InlineData("http://127.0.0.1.example.com")]
    [InlineData("http://localhost@club.example")]
    [InlineData("https://user:secret@club.example")]
    [InlineData("https://club.example/?token=secret")]
    [InlineData("https://club.example/#secret")]
    [InlineData("ftp://club.example")]
    [InlineData("ws://localhost:3000")]
    [InlineData("file:///c:/status")]
    public void P1_30_any_other_address_is_refused_without_repeating_it(string url)
    {
        var error = Assert.Throws<ArgumentException>(() => ServerConnection.CheckServerUrl(new Uri(url)));
        Assert.DoesNotContain("secret", error.Message, StringComparison.Ordinal);
        Assert.DoesNotContain("example", error.Message, StringComparison.Ordinal);
        Assert.Throws<ArgumentException>(() => new ServerConnection(new Uri(url)));
    }
}
