using System.Globalization;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.RegularExpressions;
using Companion.Drivers;
using Companion.Drivers.Fakes;
using Companion.LocalUi;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Companion.Tests.Acceptance;

/// <summary>P1-31 criterion 1: the service and local web page run, listening on localhost only.</summary>
public class LocalOnlyPageTests
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    [Fact]
    public async Task The_real_program_serves_on_the_chosen_port_and_cannot_be_reached_over_the_network()
    {
        var port = Support.FreePort();
        using var program = new Support.Program($"--LocalUi:Port={port}");

        await Support.WaitForPage(port, "<h1>");

        using (var http = Support.Http())
        {
            Assert.Contains("<h1>", await http.GetStringAsync(new Uri($"http://localhost:{port}/"), Token), StringComparison.Ordinal);
            if (Socket.OSSupportsIPv6)
            {
                Assert.Contains("<h1>", await http.GetStringAsync(new Uri($"http://[::1]:{port}/"), Token), StringComparison.Ordinal);
            }
        }
        var listeners = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners()
            .Where(listener => listener.Port == port).ToList();
        Assert.NotEmpty(listeners);
        Assert.All(listeners, listener => Assert.True(IPAddress.IsLoopback(listener.Address), listener.ToString()));
        var addresses = Support.NetworkAddresses();
        Assert.SkipWhen(addresses.Count == 0, "This computer has no network address to try.");
        foreach (var address in addresses)
        {
            Assert.False(await Support.CanConnect(address, port), $"Reachable on {address}:{port}");
        }
        Assert.False(program.Process.HasExited);
    }

    [Fact]
    public async Task The_program_fails_with_a_logged_error_when_its_port_is_taken()
    {
        using var other = new TcpListener(IPAddress.Loopback, 0);
        other.Start();
        var port = ((IPEndPoint)other.LocalEndpoint).Port;

        using var program = new Support.Program($"--LocalUi:Port={port}");
        await program.Process.WaitForExitAsync(Token).WaitAsync(TimeSpan.FromSeconds(30), Token);
        program.Process.WaitForExit();

        Assert.NotEqual(0, program.Process.ExitCode);
        Assert.Contains(program.Output, line => line.Contains("\"Critical\"", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_stopped_companion_frees_its_port_and_can_start_on_it_again()
    {
        var port = Support.FreePort();
        for (var run = 0; run < 2; run++)
        {
            await using var app = Service.CompanionApp.Create([$"--LocalUi:Port={port}"], AppContext.BaseDirectory);
            await Service.CompanionApp.StartAsync(app, Token);
            await Support.WaitForPage(port, "<h1>");
            await app.StopAsync(Token);
            Assert.False(await Support.CanConnect(IPAddress.Loopback, port));
        }
    }

    [Theory]
    [InlineData("LOCALHOST:{port}")]
    [InlineData("127.0.0.1:{port}")]
    [InlineData("[::1]:{port}")]
    public async Task A_host_header_naming_this_computer_is_answered(string host)
    {
        await using var app = await Support.StartApp();
        var port = Support.PortOf(app, "127.0.0.1");

        var response = await Support.Raw(IPAddress.Loopback, port, Get("/", Fill(host, port)));

        Assert.StartsWith("HTTP/1.1 200", response, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("")]
    [InlineData("evil.example:{port}")]
    [InlineData("127.0.0.1.evil.example:{port}")]
    [InlineData("localhost.:{port}")]
    [InlineData("0.0.0.0:{port}")]
    [InlineData("127.1:{port}")]
    [InlineData("2130706433:{port}")]
    [InlineData("192.168.1.10:{port}")]
    [InlineData("[::]:{port}")]
    [InlineData("evil.example@localhost:{port}")]
    [InlineData("localhost")]
    [InlineData("localhost:{port}0")]
    public async Task A_host_header_naming_anything_else_gets_no_page(string host)
    {
        await using var app = await Support.StartApp();
        var port = Support.PortOf(app, "127.0.0.1");

        var response = await Support.Raw(IPAddress.Loopback, port, Get("/", Fill(host, port)));

        Assert.StartsWith("HTTP/1.1 400", response, StringComparison.Ordinal);
        Assert.DoesNotContain("<html", response, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task A_missing_second_or_overriding_host_gets_no_page()
    {
        await using var app = await Support.StartApp();
        var port = Support.PortOf(app, "127.0.0.1");
        string[] requests =
        [
            "GET / HTTP/1.0\r\n\r\n",
            "GET / HTTP/1.1\r\nConnection: close\r\n\r\n",
            $"GET / HTTP/1.1\r\nHost: localhost:{port}\r\nHost: evil.example\r\nConnection: close\r\n\r\n",
            $"GET http://evil.example/ HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n",
            $"GET / HTTP/1.1\r\nHost: evil.example\r\nX-Forwarded-Host: localhost:{port}\r\nConnection: close\r\n\r\n",
        ];

        foreach (var request in requests)
        {
            var response = await Support.Raw(IPAddress.Loopback, port, request);

            Assert.DoesNotContain("<html", response, StringComparison.OrdinalIgnoreCase);
        }
    }

    [Fact]
    public async Task No_request_over_http_uses_a_device_or_takes_a_payment()
    {
        await using var app = await Support.StartApp();
        var printer = (FakeReceiptPrinter)app.Services.GetRequiredService<IReceiptPrinter>();
        var drawer = (FakeCashDrawer)app.Services.GetRequiredService<ICashDrawer>();
        var scanner = (FakeBarcodeScanner)app.Services.GetRequiredService<IBarcodeScanner>();
        var terminal = (FakePaymentTerminal)app.Services.GetRequiredService<IPaymentTerminal>();
        scanner.Scan("waiting-code");
        var root = new Uri($"http://127.0.0.1:{Support.PortOf(app, "127.0.0.1")}");
        string[] paths =
        [
            "/", "/style.css", "/print", "/test-print", "/printer/print", "/drawer", "/drawer/open", "/scan",
            "/charge", "/terminal/charge", "/settings", "/api/print", "/api/drawer/open", "/pair",
            "/?action=open-drawer", "/?print=1&drawer=open&charge=100",
        ];
        string[] methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "PROPFIND"];
        using var http = Support.Http();

        foreach (var path in paths)
        {
            foreach (var method in methods)
            {
                using var request = new HttpRequestMessage(new HttpMethod(method), new Uri(root, path));
                request.Headers.Add("X-HTTP-Method-Override", "POST");
                using var response = await http.SendAsync(request, Token);
                if (method is not ("GET" or "HEAD"))
                {
                    Assert.False(response.IsSuccessStatusCode, $"{method} {path} gave {(int)response.StatusCode}");
                }
            }
        }

        Assert.Empty(printer.Printed);
        Assert.Equal(0, drawer.TimesOpened);
        Assert.Equal(0, terminal.ChargesSent);
        Assert.Equal("waiting-code", (await scanner.ReadAsync(Token)).Code);
    }

    [Fact]
    public async Task A_cross_origin_preflight_is_given_no_permission()
    {
        await using var app = await Support.StartApp();
        var port = Support.PortOf(app, "127.0.0.1");

        var response = await Support.Raw(
            IPAddress.Loopback,
            port,
            $"OPTIONS / HTTP/1.1\r\nHost: localhost:{port}\r\nOrigin: http://evil.example\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Private-Network: true\r\nConnection: close\r\n\r\n");

        Assert.StartsWith("HTTP/1.1 405", response, StringComparison.Ordinal);
        Assert.DoesNotContain("Access-Control-", response, StringComparison.OrdinalIgnoreCase);
    }

    [Theory]
    [InlineData("/")]
    [InlineData("/?lang=fil")]
    [InlineData("/style.css")]
    [InlineData("/missing")]
    public async Task The_content_security_policy_allows_no_script_frame_or_outside_content(string path)
    {
        await using var app = await Support.StartApp();
        using var http = Support.Http();

        using var response = await http.GetAsync(new Uri($"http://127.0.0.1:{Support.PortOf(app, "127.0.0.1")}{path}"), Token);

        var policy = Assert.Single(response.Headers.GetValues("Content-Security-Policy"))
            .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        Assert.Contains("default-src 'none'", policy);
        Assert.Contains("frame-ancestors 'none'", policy);
        Assert.Contains("form-action 'none'", policy);
        Assert.Contains("base-uri 'none'", policy);
        Assert.All(policy, directive => Assert.DoesNotMatch(@"unsafe-|\*|https?:|data:|blob:", directive));
        Assert.False(response.Headers.Contains("Server"));
        Assert.False(response.Headers.Contains("Set-Cookie"));
    }

    [Theory]
    [InlineData("en")]
    [InlineData("fil")]
    public async Task The_page_has_no_script_form_inline_code_or_outside_link(string language)
    {
        await using var app = await Support.StartApp();
        using var http = Support.Http();

        var page = await http.GetStringAsync(
            new Uri($"http://127.0.0.1:{Support.PortOf(app, "127.0.0.1")}/?lang={language}"), Token);

        Assert.Contains($"<html lang=\"{language}\">", page, StringComparison.Ordinal);
        Assert.DoesNotMatch(new Regex(@"<(script|form|input|button|iframe|object|embed|style)\b|\sstyle=|\son\w+=|javascript:|(href|src)=""(https?:)?//", RegexOptions.IgnoreCase), page);
    }

    [Fact]
    public async Task Text_from_the_address_is_never_written_into_the_page()
    {
        await using var app = await Support.StartApp();
        using var http = Support.Http();
        var root = $"http://127.0.0.1:{Support.PortOf(app, "127.0.0.1")}";

        var page = await http.GetStringAsync(new Uri(root + "/?lang=%22%3E%3Cscript%3Ezzz%3C/script%3E&q=zzz"), Token);
        using var missing = await http.GetAsync(new Uri(root + "/%3Cscript%3Ezzz"), Token);

        Assert.DoesNotContain("zzz", page, StringComparison.Ordinal);
        Assert.Equal(HttpStatusCode.NotFound, missing.StatusCode);
        Assert.DoesNotContain("zzz", await missing.Content.ReadAsStringAsync(Token), StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_head_request_returns_no_body()
    {
        await using var app = await Support.StartApp();
        var port = Support.PortOf(app, "127.0.0.1");

        var response = await Support.Raw(
            IPAddress.Loopback, port, $"HEAD / HTTP/1.1\r\nHost: localhost:{port}\r\nConnection: close\r\n\r\n");

        Assert.StartsWith("HTTP/1.1 200", response, StringComparison.Ordinal);
        Assert.EndsWith("\r\n\r\n", response, StringComparison.Ordinal);
    }

    [Fact]
    public async Task A_device_that_hangs_or_throws_does_not_take_the_page_down()
    {
        var builder = WebApplication.CreateEmptyBuilder(new WebApplicationOptions());
        builder.AddLocalUi(0);
        builder.Services.AddSingleton<IReceiptPrinter, ThrowingPrinter>();
        builder.Services.AddSingleton<ICashDrawer, HangingDrawer>();
        builder.Services.AddSingleton<IBarcodeScanner, FakeBarcodeScanner>();
        builder.Services.AddSingleton<IPaymentTerminal, FakePaymentTerminal>();
        await using var app = builder.Build();
        app.UseLocalUi(CultureInfo.GetCultureInfo("en"));
        await app.StartAsync(Token);
        using var http = Support.Http();

        var page = await http.GetStringAsync(new Uri($"http://127.0.0.1:{Support.PortOf(app, "127.0.0.1")}/"), Token);

        Assert.Contains("Receipt printer</th><td>State unknown", page, StringComparison.Ordinal);
        Assert.Contains("Cash drawer</th><td>State unknown", page, StringComparison.Ordinal);
        Assert.Contains("Barcode scanner</th><td>Ready", page, StringComparison.Ordinal);
    }

    private static string Fill(string host, int port) =>
        host.Replace("{port}", port.ToString(CultureInfo.InvariantCulture), StringComparison.Ordinal);

    private static string Get(string path, string host) =>
        $"GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n";

    private sealed class ThrowingPrinter : IReceiptPrinter
    {
        public bool IsSimulated => false;

        public Task<DeviceState> GetStateAsync(CancellationToken cancellationToken = default) =>
            throw new IOException("Port is gone.");

        public Task<DeviceResult> PrintAsync(Receipt receipt, CancellationToken cancellationToken = default) =>
            Task.FromResult(DeviceResult.Failed);
    }

    private sealed class HangingDrawer : ICashDrawer
    {
        public bool IsSimulated => false;

        public Task<DeviceState> GetStateAsync(CancellationToken cancellationToken = default) =>
            new TaskCompletionSource<DeviceState>().Task;

        public Task<DeviceResult> OpenAsync(CancellationToken cancellationToken = default) =>
            Task.FromResult(DeviceResult.Failed);
    }
}
