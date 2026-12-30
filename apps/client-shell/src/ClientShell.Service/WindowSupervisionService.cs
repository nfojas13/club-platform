using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace ClientShell.Service;

/// <summary>Runs the window supervisor, when a window account is configured.</summary>
internal sealed partial class WindowSupervisionService : BackgroundService
{
    private readonly ILogger _logger;
    private readonly StopRequest? _stop;

    /// <param name="settings">Which window to start.</param>
    /// <param name="logger">Where to log.</param>
    /// <param name="stop">Tells a requested stop from a fault. Without it every stop counts as requested.</param>
    /// <param name="runtime">Says whether the lock is on. Without it the setting of this PC does.</param>
    public WindowSupervisionService(
        ServiceSettings settings,
        ILogger<WindowSupervisionService> logger,
        StopRequest? stop = null,
        ClientRuntime? runtime = null)
    {
        _logger = logger;
        _stop = stop;
        if (settings.Window is not { } window)
        {
            return;
        }
        var account = settings.Pipe.ClientAccount;
        ISessionSystem system = new WindowsSessions();
#if DEBUG
        if (window.Development)
        {
            system = new DevelopmentSessions(account, settings.Pipe.PipeName);
        }
#endif
        Supervisor = new WindowSupervisor(
            system, account, window.Program, WindowsNative.ClientProcessId, TimeProvider.System, logger,
            () => runtime?.Agent.LockEnabled ?? settings.LockByDefault,
            () => runtime?.Agent.LockKnown ?? settings.LockByDefault);
    }

    internal WindowSupervisionService(WindowSupervisor supervisor, ILogger logger, StopRequest stop)
    {
        _logger = logger;
        _stop = stop;
        Supervisor = supervisor;
    }

    /// <summary>Null when no window is started. The pipe then has no caller check and only pings.</summary>
    public WindowSupervisor? Supervisor { get; }

    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        await base.StopAsync(cancellationToken);
        // ADR 0026: a stop on purpose closes the window. A fault of the service must not unlock the PC.
        if (_stop?.Requested != false)
        {
            Supervisor?.Stop();
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (Supervisor is null)
        {
            LogNoWindow(_logger);
            return;
        }
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        do
        {
            Supervisor.Tick();
        }
        while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    [LoggerMessage(Level = LogLevel.Information, Message = "No window account is set, so no window is started.")]
    private static partial void LogNoWindow(ILogger logger);
}
