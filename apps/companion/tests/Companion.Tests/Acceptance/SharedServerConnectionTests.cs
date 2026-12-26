using Club.WindowsShared;
using Xunit;

namespace Companion.Tests.Acceptance;

/// <summary>P1-31 criterion 3: the Companion reaches the server through packages/windows-shared.</summary>
public class SharedServerConnectionTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private const string Healthy = "{\"status\":\"ok\"}";

    [Fact]
    public void The_service_is_built_on_the_shared_package_and_has_no_http_client_of_its_own()
    {
        Assert.Contains(
            typeof(Service.CompanionApp).Assembly.GetReferencedAssemblies(),
            assembly => assembly.Name == typeof(ServerConnection).Assembly.GetName().Name);
        var sources = Directory.EnumerateFiles(Path.Combine(Support.CompanionFolder(), "src"), "*.cs", SearchOption.AllDirectories)
            .Where(file => !file.Contains($"{Path.DirectorySeparatorChar}obj{Path.DirectorySeparatorChar}", StringComparison.Ordinal));

        Assert.All(sources, file => Assert.DoesNotMatch(@"\b(HttpClient|TcpClient|WebSocket)\b", File.ReadAllText(file)));
    }

    [Theory]
    [InlineData("200 OK", Healthy, "Connected")]
    [InlineData("503 Service Unavailable", "{}", null)]
    [InlineData("200 OK", "<html>captive portal</html>", null)]
    public async Task The_page_shows_what_the_shared_connection_learns_from_the_server(string status, string body, string? shown)
    {
        using var server = new Support.FakeServer(0, Support.FakeServer.Answer(status, body));
        await using var app = await Support.StartApp($"--Server:Url={server.Url}");
        var port = Support.PortOf(app, "127.0.0.1");

        // What the shared package itself makes of this answer decides what the page must say.
        using var connection = new ServerConnection(new Uri(server.Url));
        var expected = await connection.GetStatusAsync(Token);
        var page = await Support.WaitForPage(port, shown ?? "Running");
        if (shown is null)
        {
            Assert.NotEqual(ServerStatusResult.Ok, expected);
            var clock = System.Diagnostics.Stopwatch.StartNew();
            while (page.Contains("Checking", StringComparison.Ordinal) && clock.Elapsed < TimeSpan.FromSeconds(30))
            {
                await Task.Delay(100, Token);
                page = await Support.WaitForPage(port, "Running");
            }
            Assert.DoesNotContain("Checking", page, StringComparison.Ordinal);
            Assert.DoesNotContain("<td>Connected</td>", page, StringComparison.Ordinal);
        }
        Assert.NotEmpty(server.Requests);
    }

    [Fact]
    public async Task The_check_carries_no_credential()
    {
        using var server = new Support.FakeServer(0, Support.FakeServer.Answer("200 OK", Healthy));
        await using var app = await Support.StartApp($"--Server:Url={server.Url}");

        await Support.WaitForPage(Support.PortOf(app, "127.0.0.1"), "<td>Connected</td>");

        Assert.All(server.Requests, request =>
        {
            Assert.StartsWith("GET ", request, StringComparison.Ordinal);
            Assert.DoesNotMatch("(?im)^(Authorization|Cookie):", request);
        });
    }

    [Fact]
    public async Task A_server_that_comes_up_later_is_found_without_a_restart()
    {
        var serverPort = Support.FreePort();
        await using var app = await Support.StartApp($"--Server:Url=http://127.0.0.1:{serverPort}", "--Server:CheckSeconds=5");
        var port = Support.PortOf(app, "127.0.0.1");
        await Support.WaitForPage(port, "Running");

        using var server = new Support.FakeServer(serverPort, Support.FakeServer.Answer("200 OK", Healthy));

        await Support.WaitForPage(port, "<td>Connected</td>");
    }

    [Fact]
    public async Task A_server_that_never_answers_does_not_stall_the_page_or_stopping()
    {
        using var server = new Support.FakeServer(0, response: null);
        var app = await Support.StartApp($"--Server:Url={server.Url}");
        await using (app)
        {
            var page = await Support.WaitForPage(Support.PortOf(app, "127.0.0.1"), "Running");

            Assert.DoesNotContain("<td>Connected</td>", page, StringComparison.Ordinal);
            await app.StopAsync(Token).WaitAsync(TimeSpan.FromSeconds(10), Token);
        }
    }

    [Theory]
    [InlineData("--Server:Url=http://192.168.1.10:3000")]
    [InlineData("--Server:Url=http://localhost.evil.example")]
    [InlineData("--Server:Url=ftp://club.example")]
    [InlineData("--Server:Url=not an address")]
    public void A_server_address_the_shared_rules_reject_stops_the_start(string argument) =>
        Assert.ThrowsAny<ArgumentException>(() => Service.CompanionApp.Create([argument], AppContext.BaseDirectory));
}
