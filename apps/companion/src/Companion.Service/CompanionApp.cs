using Companion.Drivers;
using Companion.Drivers.Fakes;
using Companion.LocalUi;
using Microsoft.AspNetCore.Builder;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Companion.Service;

internal static class CompanionApp
{
    /// <summary>
    /// Builds the Companion. Settings are read into their own configuration, which the web server
    /// never sees, so no setting can change where it listens except LocalUi:Port.
    /// </summary>
    /// <param name="args">The command line.</param>
    /// <param name="folder">Where appsettings.json is: next to the program, not the folder it was started in.</param>
    /// <exception cref="ArgumentException">A setting is not usable.</exception>
    public static WebApplication Create(string[] args, string folder)
    {
        var settings = CompanionSettings.Read(new ConfigurationBuilder()
            .SetBasePath(folder)
            .AddJsonFile("appsettings.json", optional: true)
            .AddEnvironmentVariables()
            .AddCommandLine(args)
            .Build());

        var builder = WebApplication.CreateEmptyBuilder(new WebApplicationOptions { ContentRootPath = folder });

        builder.Logging.AddFilter("Microsoft.AspNetCore", LogLevel.Warning);
        AddJsonLog(builder.Logging);

        // Does nothing when run from a console. Nothing here installs a service.
        builder.Services.AddWindowsService(options => options.ServiceName = "ClubCompanion");

        builder.AddLocalUi(settings.Port);
        builder.Services.AddSingleton(settings);
        builder.Services.AddHostedService<ServerStatusService>();

        // Only fakes exist so far. Real drivers replace these lines.
        builder.Services.AddSingleton<IReceiptPrinter, FakeReceiptPrinter>();
        builder.Services.AddSingleton<ICashDrawer, FakeCashDrawer>();
        builder.Services.AddSingleton<IBarcodeScanner, FakeBarcodeScanner>();
        builder.Services.AddSingleton<IPaymentTerminal, FakePaymentTerminal>();

        var app = builder.Build();
        app.Services.GetRequiredService<ServerStatusBoard>().State =
            settings.ServerUrl is null ? ServerState.NotConfigured : ServerState.Checking;
        app.UseLocalUi(settings.Culture);
        return app;
    }

    public static void AddJsonLog(ILoggingBuilder logging) => logging.AddJsonConsole(options =>
    {
        options.UseUtcTimestamp = true;
        options.TimestampFormat = "yyyy-MM-dd'T'HH:mm:ss.fff'Z'";
    });

    /// <summary>Starts, and refuses to run if the server ended up listening beyond this computer.</summary>
    public static async Task StartAsync(WebApplication app, CancellationToken cancellationToken = default)
    {
        await app.StartAsync(cancellationToken);
        if (app.Urls.Count == 0 || !app.Urls.All(url => new Uri(url).IsLoopback))
        {
            await app.StopAsync(cancellationToken);
            throw new InvalidOperationException("The local page is not limited to this computer.");
        }
    }
}
