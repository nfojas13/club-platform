using System.Globalization;
using System.Net;
using System.Net.Sockets;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.DependencyInjection;

namespace Companion.LocalUi;

/// <summary>
/// The local web page. It listens on this computer only and only answers reads. Nothing here may
/// change a device or a setting over HTTP until the page has authentication: any web page open in the
/// cashier's browser can send requests to localhost.
/// </summary>
public static class LocalUiWeb
{
    private const string ContentSecurityPolicy =
        "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

    /// <summary>
    /// Sets up Kestrel on the loopback addresses. The builder must be an empty one
    /// (<see cref="WebApplication.CreateEmptyBuilder"/>), which reads no Kestrel endpoints from configuration.
    /// </summary>
    public static void AddLocalUi(this WebApplicationBuilder builder, int port)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentOutOfRangeException.ThrowIfNegative(port);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(port, IPEndPoint.MaxPort);

        // Addresses given by ASPNETCORE_URLS and the like would otherwise be able to replace these.
        builder.WebHost.UseSetting(WebHostDefaults.PreferHostingUrlsKey, "false");
        builder.WebHost.UseSetting(WebHostDefaults.ServerUrlsKey, string.Empty);
        builder.WebHost.UseSetting(WebHostDefaults.HttpPortsKey, string.Empty);
        builder.WebHost.UseSetting(WebHostDefaults.HttpsPortsKey, string.Empty);
        builder.WebHost.UseSetting(WebHostDefaults.PreventHostingStartupKey, "true");

        builder.WebHost.UseKestrelCore();
        builder.WebHost.ConfigureKestrel(options =>
        {
            options.AddServerHeader = false;
            options.Limits.MaxRequestBodySize = 0;
            options.Listen(IPAddress.Loopback, port);
            if (Socket.OSSupportsIPv6)
            {
                options.Listen(IPAddress.IPv6Loopback, port);
            }
        });

        builder.Services.AddLogging();
        builder.Services.AddSingleton<ServerStatusBoard>();
        builder.Services.AddSingleton<StatusPage>();
    }

    /// <param name="app">The application.</param>
    /// <param name="defaultCulture">The page's language when the address does not ask for one.</param>
    public static void UseLocalUi(this WebApplication app, CultureInfo defaultCulture)
    {
        ArgumentNullException.ThrowIfNull(app);
        ArgumentNullException.ThrowIfNull(defaultCulture);
        var page = app.Services.GetRequiredService<StatusPage>();
        app.Run(context => HandleAsync(context, page, defaultCulture));
    }

    /// <summary>
    /// True for a Host header that names this computer and this port. Anything else may be a web
    /// site whose name was pointed at 127.0.0.1 to read this page (DNS rebinding).
    /// </summary>
    internal static bool IsLocalHost(HostString host, int localPort) =>
        (host.Host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || host.Host is "127.0.0.1" or "[::1]")
        && (host.Port ?? 80) == localPort;

    private static async Task HandleAsync(HttpContext context, StatusPage page, CultureInfo defaultCulture)
    {
        var request = context.Request;
        var response = context.Response;
        var headers = response.Headers;
        headers.ContentSecurityPolicy = ContentSecurityPolicy;
        headers.XContentTypeOptions = "nosniff";
        headers.XFrameOptions = "DENY";
        headers.CacheControl = "no-store";
        headers["Referrer-Policy"] = "no-referrer";
        headers["Cross-Origin-Resource-Policy"] = "same-origin";

        if (!IsLocalHost(request.Host, context.Connection.LocalPort))
        {
            response.StatusCode = StatusCodes.Status400BadRequest;
            return;
        }
        if (!HttpMethods.IsGet(request.Method) && !HttpMethods.IsHead(request.Method))
        {
            response.StatusCode = StatusCodes.Status405MethodNotAllowed;
            headers.Allow = "GET, HEAD";
            return;
        }

        string body;
        if (request.Path == "/")
        {
            var culture = request.Query["lang"].ToString() switch
            {
                "en" => CultureInfo.GetCultureInfo("en"),
                "fil" => CultureInfo.GetCultureInfo("fil"),
                _ => defaultCulture,
            };
            response.ContentType = "text/html; charset=utf-8";
            body = await page.RenderAsync(culture, context.RequestAborted).ConfigureAwait(false);
        }
        else if (request.Path == "/style.css")
        {
            response.ContentType = "text/css; charset=utf-8";
            body = StatusPage.Stylesheet;
        }
        else
        {
            response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        if (HttpMethods.IsGet(request.Method))
        {
            await response.WriteAsync(body, context.RequestAborted).ConfigureAwait(false);
        }
    }
}
