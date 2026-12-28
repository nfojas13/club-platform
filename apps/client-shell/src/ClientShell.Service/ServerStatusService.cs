using ClientShell.Core;
using Club.WindowsShared;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace ClientShell.Service;

/// <summary>Asks the server for its status from time to time and logs when the answer changes.</summary>
internal sealed partial class ServerStatusService(
    ServiceSettings settings,
    ILogger<ServerStatusService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (settings.ServerUrl is null)
        {
            // With a setup code the client finds the server itself.
            if (settings.SetupCode is null)
            {
                LogNotConfigured(logger);
            }
            return;
        }

        using var connection = new ServerConnection(settings.ServerUrl);
        using var timer = new PeriodicTimer(settings.ServerCheckInterval);
        var status = new ChangeTracker<ServerStatusResult>();
        do
        {
            try
            {
                var result = await connection.GetStatusAsync(stoppingToken);
                if (status.Changed(result))
                {
                    LogStatus(logger, result);
                }
            }
#pragma warning disable CA1031 // A failed check must not stop the service; the next one may succeed.
            catch (Exception error) when (!stoppingToken.IsCancellationRequested)
            {
                LogCheckFailed(logger, error);
            }
#pragma warning restore CA1031
        }
        while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    [LoggerMessage(Level = LogLevel.Warning, Message = "No server address is configured (Server:Url).")]
    private static partial void LogNotConfigured(ILogger logger);

    [LoggerMessage(Level = LogLevel.Information, Message = "Server status is now {Status}.")]
    private static partial void LogStatus(ILogger logger, ServerStatusResult status);

    [LoggerMessage(Level = LogLevel.Error, Message = "The server status check failed unexpectedly.")]
    private static partial void LogCheckFailed(ILogger logger, Exception error);
}
