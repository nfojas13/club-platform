using ClientShell.Ipc;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace ClientShell.Service;

/// <summary>Runs the pipe server. Startup fails if the pipe name is already taken.</summary>
internal sealed partial class PipeHostService(
    ServiceSettings settings,
    IHostApplicationLifetime lifetime,
    ILogger<PipeHostService> logger) : BackgroundService
{
    private PipeServer? _server;

    public override Task StartAsync(CancellationToken cancellationToken)
    {
        _server = new PipeServer(settings.Pipe, refusal => LogRefused(logger, refusal));
        _server.Start();
        LogListening(logger, settings.Pipe.PipeName);
        return base.StartAsync(cancellationToken);
    }

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        await base.StopAsync(cancellationToken);
        if (_server is not null)
        {
            await _server.DisposeAsync();
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            await _server!.Completion.WaitAsync(stoppingToken);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
        catch (Exception error)
        {
            LogFailed(logger, error);
            // Report the failure to whoever started the process. A restart would need service
            // recovery settings, which nothing sets up yet.
            Environment.ExitCode = 1;
            lifetime.StopApplication();
        }
    }

    [LoggerMessage(Level = LogLevel.Information, Message = "Listening on pipe {PipeName}.")]
    private static partial void LogListening(ILogger logger, string pipeName);

    [LoggerMessage(Level = LogLevel.Warning, Message = "Dropped a pipe connection: {Refusal}.")]
    private static partial void LogRefused(ILogger logger, PipeRefusal refusal);

    [LoggerMessage(Level = LogLevel.Critical, Message = "The pipe server stopped listening.")]
    private static partial void LogFailed(ILogger logger, Exception error);
}
