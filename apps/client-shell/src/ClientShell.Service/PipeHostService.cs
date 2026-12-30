using ClientShell.Ipc;
using Club.WindowsShared;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace ClientShell.Service;

/// <summary>
/// Runs the pipe server. While the pipe name is taken, or after the server fails, the service goes on
/// and tries again: ending would leave the PC without its service.
/// </summary>
internal sealed partial class PipeHostService(
    ServiceSettings settings,
    WindowSupervisionService windows,
    PipeCommandHandler commands,
    ILogger<PipeHostService> logger,
    TimeProvider? time = null) : BackgroundService
{
    private static readonly TimeSpan FirstRetry = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan LongestRetry = TimeSpan.FromSeconds(5);

    private readonly Throttle _warnings = new(time ?? TimeProvider.System, TimeSpan.FromMinutes(1));
    private PipeServer? _server;

    public override Task StartAsync(CancellationToken cancellationToken)
    {
        // Made here so that unusable settings still stop the start. It claims nothing yet.
        _server = Create();
        return base.StartAsync(cancellationToken);
    }

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        await base.StopAsync(cancellationToken);
        await CloseAsync();
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var backoff = new Backoff(FirstRetry, LongestRetry);
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                _server ??= Create();
                _server.Start();
                LogListening(logger, settings.Pipe.PipeName);
                backoff.Reset();
                await _server.Completion.WaitAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
#pragma warning disable CA1031 // Whatever it was, it is tried again.
            catch (Exception error)
            {
                if (Warn("listen"))
                {
                    LogFailed(logger, error.GetType().Name);
                }
            }
#pragma warning restore CA1031
            await CloseAsync();
            await Task.Delay(backoff.Next(), stoppingToken);
        }
    }

    private PipeServer Create() => new(
        settings.Pipe with { CallerCheck = windows.Supervisor, Handler = commands.HandleAsync },
        refusal =>
        {
            if (Warn(refusal.ToString()))
            {
                LogRefused(logger, refusal);
            }
        });

    // As in the supervisor: the warning's text stays the same, so repeats take one place in the
    // buffer for the server, whoever causes them.
    private bool Warn(string kind)
    {
        if (!_warnings.Allow(kind, out var held))
        {
            return false;
        }
        if (held > 0)
        {
            LogHeld(logger, held, kind);
        }
        return true;
    }

    private async Task CloseAsync()
    {
        if (Interlocked.Exchange(ref _server, null) is not { } server)
        {
            return;
        }
        try
        {
            await server.DisposeAsync();
        }
#pragma warning disable CA1031 // A failed listener reports its failure again here; it is logged above.
        catch (Exception)
        {
        }
#pragma warning restore CA1031
    }

    [LoggerMessage(Level = LogLevel.Information, Message = "Listening on pipe {PipeName}.")]
    private static partial void LogListening(ILogger logger, string pipeName);

    [LoggerMessage(Level = LogLevel.Warning, Message = "Dropped a pipe connection: {Refusal}.")]
    private static partial void LogRefused(ILogger logger, PipeRefusal refusal);

    [LoggerMessage(
        Level = LogLevel.Warning,
        Message = "The pipe cannot be listened on, trying again: {Failure}.")]
    private static partial void LogFailed(ILogger logger, string failure);

    [LoggerMessage(Level = LogLevel.Information, Message = "{Held} more warnings of kind {Kind} were not logged.")]
    private static partial void LogHeld(ILogger logger, int held, string kind);
}
