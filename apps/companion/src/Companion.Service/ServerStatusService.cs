using Club.WindowsShared;
using Companion.LocalUi;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Companion.Service;

/// <summary>Asks the server for its status from time to time, and logs when the answer changes.</summary>
internal sealed partial class ServerStatusService(
    CompanionSettings settings,
    ServerStatusBoard board,
    ILogger<ServerStatusService> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (settings.ServerUrl is null)
        {
            LogNotConfigured(logger);
            return;
        }

        using var connection = new ServerConnection(settings.ServerUrl);
        using var timer = new PeriodicTimer(settings.ServerCheckInterval);
        do
        {
            try
            {
                var state = ToState(await connection.GetStatusAsync(stoppingToken));
                if (board.State != state)
                {
                    board.State = state;
                    LogStatus(logger, state);
                }
            }
#pragma warning disable CA1031 // A failed check must not stop the service; the next one may succeed.
            catch (Exception error) when (!stoppingToken.IsCancellationRequested)
            {
                board.State = ServerState.Checking;
                LogCheckFailed(logger, error);
            }
#pragma warning restore CA1031
        }
        while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    private static ServerState ToState(ServerStatusResult result) => result switch
    {
        ServerStatusResult.Ok => ServerState.Ok,
        ServerStatusResult.NotReady => ServerState.NotReady,
        ServerStatusResult.Unreachable => ServerState.Unreachable,
        _ => ServerState.UnexpectedAnswer,
    };

    [LoggerMessage(Level = LogLevel.Warning, Message = "No server address is configured (Server:Url).")]
    private static partial void LogNotConfigured(ILogger logger);

    [LoggerMessage(Level = LogLevel.Information, Message = "Server status is now {Status}.")]
    private static partial void LogStatus(ILogger logger, ServerState status);

    [LoggerMessage(Level = LogLevel.Error, Message = "The server status check failed unexpectedly.")]
    private static partial void LogCheckFailed(ILogger logger, Exception error);
}
