using System.Net;
using System.Net.Sockets;
using System.Text;
using Xunit;

namespace Club.WindowsShared.Tests;

public class ServerConnectionTests
{
    private static readonly Uri Server = new("https://club.example/");

    private static ServerConnection Answering(HttpStatusCode code, string body, TimeSpan? timeout = null) =>
        new(Server, new StubHandler((_, _) => Task.FromResult(
            new HttpResponseMessage(code) { Content = new StringContent(body) })), timeout ?? TimeSpan.FromSeconds(5));

    [Theory]
    [InlineData(200, """{"status":"ok"}""", ServerStatusResult.Ok)]
    [InlineData(503, "", ServerStatusResult.NotReady)]
    [InlineData(200, """{"status":"down"}""", ServerStatusResult.UnexpectedAnswer)]
    [InlineData(200, "{}", ServerStatusResult.UnexpectedAnswer)]
    [InlineData(200, "null", ServerStatusResult.UnexpectedAnswer)]
    [InlineData(200, "<html>", ServerStatusResult.UnexpectedAnswer)]
    [InlineData(302, "", ServerStatusResult.UnexpectedAnswer)]
    [InlineData(502, "", ServerStatusResult.UnexpectedAnswer)]
    public async Task Maps_the_answer(int code, string body, ServerStatusResult expected)
    {
        using var connection = Answering((HttpStatusCode)code, body);

        Assert.Equal(expected, await connection.GetStatusAsync(TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task Refuses_an_oversized_body()
    {
        var body = """{"status":"ok"}""" + new string(' ', ServerConnection.MaxResponseBytes);
        using var connection = Answering(HttpStatusCode.OK, body);

        Assert.Equal(
            ServerStatusResult.UnexpectedAnswer,
            await connection.GetStatusAsync(TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task Calls_the_public_status_path_under_the_server_address()
    {
        Uri? called = null;
        using var connection = new ServerConnection(
            new Uri("https://club.example/club"),
            new StubHandler((request, _) =>
            {
                called = request.RequestUri;
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.ServiceUnavailable));
            }),
            TimeSpan.FromSeconds(5));

        await connection.GetStatusAsync(TestContext.Current.CancellationToken);

        Assert.Equal("https://club.example/club/api/v1/status", called?.AbsoluteUri);
    }

    [Fact]
    public async Task A_server_that_does_not_answer_in_time_is_unreachable()
    {
        using var connection = new ServerConnection(
            Server,
            new StubHandler(async (_, token) =>
            {
                await Task.Delay(Timeout.Infinite, token);
                return new HttpResponseMessage();
            }),
            TimeSpan.FromMilliseconds(100));

        Assert.Equal(
            ServerStatusResult.Unreachable,
            await connection.GetStatusAsync(TestContext.Current.CancellationToken));
    }

    [Fact]
    public async Task Cancelling_is_not_reported_as_unreachable()
    {
        using var connection = Answering(HttpStatusCode.OK, "");
        using var cancelled = new CancellationTokenSource();
        await cancelled.CancelAsync();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => connection.GetStatusAsync(cancelled.Token));
    }

    [Fact]
    public async Task Does_not_follow_a_redirect()
    {
        var token = TestContext.Current.CancellationToken;
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        var url = new Uri($"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}/");
        var requests = 0;
        var serving = Task.Run(
            async () =>
            {
                while (true)
                {
                    using var client = await listener.AcceptTcpClientAsync(token);
                    requests++;
                    await using var stream = client.GetStream();
                    _ = await stream.ReadAsync(new byte[4096], token);
                    await stream.WriteAsync(
                        Encoding.ASCII.GetBytes(
                            $"HTTP/1.1 302 Found\r\nLocation: {url}elsewhere\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"),
                        token);
                }
            },
            token);

        using var connection = new ServerConnection(url);

        Assert.Equal(ServerStatusResult.UnexpectedAnswer, await connection.GetStatusAsync(token));
        Assert.Equal(1, requests);
        listener.Stop();
    }

    [Theory]
    [InlineData("http://localhost:3000", false)]
    [InlineData("http://127.0.0.1:3000", false)]
    [InlineData("https://club.example", true)]
    public void Plain_http_never_goes_to_a_proxy(string url, bool usesProxy)
    {
        using var handler = ServerConnection.CreateHandler(new Uri(url));

        Assert.Equal(usesProxy, handler.UseProxy);
    }

    [Fact]
    public async Task A_body_with_text_that_is_not_valid_unicode_is_unexpected()
    {
        using var connection = Answering(HttpStatusCode.OK, """{"status":"\uD800"}""");

        Assert.Equal(
            ServerStatusResult.UnexpectedAnswer,
            await connection.GetStatusAsync(TestContext.Current.CancellationToken));
    }

    [Theory]
    [InlineData("https://club.example")]
    [InlineData("https://192.168.1.10:8443/")]
    [InlineData("http://localhost:3000")]
    [InlineData("http://127.0.0.1:3000")]
    [InlineData("http://[::1]:3000")]
    public void Accepts_https_and_loopback(string url) => ServerConnection.CheckServerUrl(new Uri(url));

    [Theory]
    [InlineData("http://club.example")]
    [InlineData("http://192.168.1.10:3000")]
    [InlineData("ftp://localhost/")]
    [InlineData("https://user:secret@club.example")]
    [InlineData("https://club.example/?key=1")]
    [InlineData("https://club.example/#part")]
    public void Refuses_other_addresses(string url) =>
        Assert.Throws<ArgumentException>(() => ServerConnection.CheckServerUrl(new Uri(url)));

    [Fact]
    public void The_public_constructor_refuses_a_relative_or_missing_address()
    {
        Assert.Throws<ArgumentException>(() => new ServerConnection(new Uri("club", UriKind.Relative)));
        Assert.Throws<ArgumentNullException>(() => new ServerConnection(null!));
    }

    private sealed class StubHandler(
        Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> answer) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            return answer(request, cancellationToken);
        }
    }
}
