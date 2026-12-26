using System.Collections;
using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.NetworkInformation;
using Companion.Drivers;
using Companion.Drivers.Fakes;
using Companion.LocalUi;
using Companion.Service;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace Companion.Tests;

public class LocalUiTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    private static async Task<WebApplication> Start(string? folder = null, params string[] args)
    {
        var app = CompanionApp.Create(["--LocalUi:Port=0", "--Server:Url=", .. args], folder ?? AppContext.BaseDirectory);
        await CompanionApp.StartAsync(app, Token);
        return app;
    }

    private static Uri Ipv4(WebApplication app) => new(app.Urls.Single(url => url.Contains("127.0.0.1", StringComparison.Ordinal)));

    private static async Task<HttpResponseMessage> Send(
        Uri url, HttpMethod? method = null, string? host = null)
    {
        using var client = new HttpClient(new SocketsHttpHandler { UseProxy = false });
        using var request = new HttpRequestMessage(method ?? HttpMethod.Get, url);
        request.Headers.Host = host;
        request.Headers.Add("Origin", "http://evil.example");
        return await client.SendAsync(request, Token);
    }

    [Fact]
    public async Task The_page_shows_the_state_of_each_device_and_that_it_is_simulated()
    {
        await using var app = await Start();
        ((FakeReceiptPrinter)app.Services.GetRequiredService<IReceiptPrinter>()).Fault = DeviceResult.NotConnected;

        foreach (var url in app.Urls)
        {
            var html = await (await Send(new Uri(url))).Content.ReadAsStringAsync(Token);

            Assert.Contains("Receipt printer</th><td>Not connected (Simulated", html, StringComparison.Ordinal);
            Assert.Contains("Cash drawer</th><td>Ready", html, StringComparison.Ordinal);
            Assert.Contains("No server address is set", html, StringComparison.Ordinal);
            Assert.DoesNotContain("<script", html, StringComparison.OrdinalIgnoreCase);
        }
    }

    [Fact]
    public async Task The_language_can_be_set_and_asked_for()
    {
        await using var app = await Start(null, "--LocalUi:Language=fil");

        Assert.Contains("Printer ng resibo", await (await Send(Ipv4(app))).Content.ReadAsStringAsync(Token), StringComparison.Ordinal);
        Assert.Contains("Receipt printer", await (await Send(new Uri(Ipv4(app), "/?lang=en"))).Content.ReadAsStringAsync(Token), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("/", null, 200)]
    [InlineData("/style.css", null, 200)]
    [InlineData("/nothing", null, 404)]
    [InlineData("/", "evil.example", 400)]
    [InlineData("/", "localhost.evil.example:{port}", 400)]
    [InlineData("/", "127.0.0.1:1", 400)]
    [InlineData("/", "localhost:{port}", 200)]
    public async Task Every_answer_has_the_security_headers_and_no_cors(string path, string? host, int status)
    {
        await using var app = await Start();
        var url = new Uri(Ipv4(app), path);

        using var response = await Send(url, host: host?.Replace("{port}", url.Port.ToString(CultureInfo.InvariantCulture), StringComparison.Ordinal));

        Assert.Equal(status, (int)response.StatusCode);
        Assert.StartsWith("default-src 'none'", response.Headers.GetValues("Content-Security-Policy").Single(), StringComparison.Ordinal);
        Assert.Equal("nosniff", response.Headers.GetValues("X-Content-Type-Options").Single());
        Assert.DoesNotContain(response.Headers, h => h.Key.StartsWith("Access-Control-", StringComparison.OrdinalIgnoreCase));
    }

    [Theory]
    [InlineData("POST")]
    [InlineData("PUT")]
    [InlineData("DELETE")]
    [InlineData("OPTIONS")]
    public async Task Only_reads_are_answered(string method)
    {
        await using var app = await Start();

        using var response = await Send(Ipv4(app), new HttpMethod(method));

        Assert.Equal(HttpStatusCode.MethodNotAllowed, response.StatusCode);
    }

    [Fact]
    public async Task Settings_cannot_make_it_listen_beyond_this_computer()
    {
        var folder = Directory.CreateTempSubdirectory("club-companion-").FullName;
        try
        {
            await File.WriteAllTextAsync(
                Path.Combine(folder, "appsettings.json"),
                """{"urls":"http://0.0.0.0:0","preferHostingUrls":true,"HTTP_PORTS":"0","Kestrel":{"Endpoints":{"Wide":{"Url":"http://0.0.0.0:0"}}}}""",
                Token);
            await using var app = await Start(
                folder, "--urls=http://0.0.0.0:0", "--preferHostingUrls=true", "--Kestrel:Endpoints:Other:Url=http://[::]:0");

            var ports = app.Urls.Select(url => new Uri(url).Port).ToList();
            var listeners = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners()
                .Where(listener => ports.Contains(listener.Port));

            Assert.Equal(2, app.Urls.Count);
            Assert.All(app.Urls, url => Assert.True(new Uri(url).IsLoopback, url));
            Assert.All(listeners, listener => Assert.True(IPAddress.IsLoopback(listener.Address), listener.ToString()));
        }
        finally
        {
            Directory.Delete(folder, recursive: true);
        }
    }

    [Theory]
    [InlineData("--LocalUi:Port=70000")]
    [InlineData("--LocalUi:Port=-1")]
    [InlineData("--LocalUi:Language=de")]
    [InlineData("--Server:Url=http://club.example")]
    [InlineData("--Server:CheckSeconds=1")]
    public void Bad_settings_are_refused(string argument) =>
        Assert.ThrowsAny<ArgumentException>(() => CompanionApp.Create([argument], AppContext.BaseDirectory));

    [Fact]
    public async Task A_device_that_fails_to_tell_its_state_is_logged_once_per_change()
    {
        var log = new ListLog();
        var builder = WebApplication.CreateEmptyBuilder(new WebApplicationOptions());
        builder.Logging.AddProvider(log);
        builder.AddLocalUi(0);
        var printer = new FlakyPrinter();
        builder.Services.AddSingleton<IReceiptPrinter>(printer);
        builder.Services.AddSingleton<ICashDrawer, FakeCashDrawer>();
        builder.Services.AddSingleton<IBarcodeScanner, FakeBarcodeScanner>();
        builder.Services.AddSingleton<IPaymentTerminal, FakePaymentTerminal>();
        await using var app = builder.Build();
        app.UseLocalUi(CultureInfo.GetCultureInfo("en"));
        await app.StartAsync(Token);

        foreach (var broken in new[] { true, true, false, false, true })
        {
            printer.Broken = broken;
            using var response = await Send(Ipv4(app));
        }

        Assert.Equal(
            [LogLevel.Warning, LogLevel.Information, LogLevel.Warning],
            log.Entries.Where(e => e.Category.EndsWith("StatusPage", StringComparison.Ordinal)).Select(e => e.Level));
    }

    private sealed class FlakyPrinter : IReceiptPrinter
    {
        public bool Broken { get; set; }

        public bool IsSimulated => true;

        public Task<DeviceState> GetStateAsync(CancellationToken cancellationToken = default) =>
            Broken ? throw new IOException("Port is gone.") : Task.FromResult(DeviceState.Ready);

        public Task<DeviceResult> PrintAsync(Receipt receipt, CancellationToken cancellationToken = default) =>
            Task.FromResult(DeviceResult.Failed);
    }

    private sealed class ListLog : ILoggerProvider, ILogger
    {
        private string _category = "";

        public ConcurrentQueue<(string Category, LogLevel Level)> Entries { get; } = new();

        public ILogger CreateLogger(string categoryName) => new ListLog(Entries) { _category = categoryName };

        public ListLog()
        {
        }

        private ListLog(ConcurrentQueue<(string, LogLevel)> entries) => Entries = entries;

        public IDisposable? BeginScope<TState>(TState state)
            where TState : notnull => null;

        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter) =>
            Entries.Enqueue((_category, logLevel));

        public void Dispose()
        {
        }
    }

    [Fact]
    public void English_and_filipino_have_every_text()
    {
        static SortedSet<string> Keys(CultureInfo culture) => new(
            Strings.Resources.GetResourceSet(culture, createIfNotExists: true, tryParents: false)!
                .Cast<DictionaryEntry>()
                .Select(entry => (string)entry.Key),
            StringComparer.Ordinal);

        var english = Keys(CultureInfo.InvariantCulture);

        Assert.Equal(english, Keys(CultureInfo.GetCultureInfo("fil")));
        Assert.All(Enum.GetNames<ServerState>(), state => Assert.Contains("Server" + state, english));
        Assert.All(Enum.GetNames<DeviceState>(), state => Assert.Contains("State" + state, english));
    }
}
