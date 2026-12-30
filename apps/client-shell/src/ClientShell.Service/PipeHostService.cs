using System.Security.Principal;
using ClientShell.Ipc;
using Club.WindowsShared;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace ClientShell.Service;

/// <summary>
/// Runs the pipe server. While the pipe name is taken, or after the server fails, the service goes on
/// and tries again: ending would leave the PC without its service. It tells the window supervisor who
/// has the pipe.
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
        // Before the window supervisor starts: it starts nothing until the pipe is this process's.
        Report(PipeClaim.Pending);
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
                Report(PipeClaim.Held);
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
            // Closed first, so that only somebody else's pipe can be found.
            await CloseAsync();
            Report(WhoHasThePipe());
            await Task.Delay(backoff.Next(), stoppingToken);
        }
    }

    private void Report(PipeClaim claim)
    {
        if (windows.Supervisor is { } supervisor)
        {
            supervisor.Pipe = claim;
        }
    }

    // Only a pipe of LocalSystem, or of the account this service runs as (the same when installed, the
    // developer's in development), is another copy of the service. A guest can make neither. A lock of
    // another kind, such as a named mutex, a guest could take.
    private PipeClaim WhoHasThePipe()
    {
        var owner = PipeOwner.Read(settings.Pipe.PipeName);
        if (owner is not null
            && (owner.IsWellKnown(WellKnownSidType.LocalSystemSid) || owner.Equals(settings.Pipe.ServiceAccount)))
        {
            return PipeClaim.OtherService;
        }
        if (Warn("stranger"))
        {
            LogStranger(logger);
        }
        return PipeClaim.Stranger;
    }

    [LoggerMessage(
        Level = LogLevel.Error,
        Message = "The pipe is not held by a service. Windows are started all the same, so that the PC stays locked.")]
    private static partial void LogStranger(ILogger logger);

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
