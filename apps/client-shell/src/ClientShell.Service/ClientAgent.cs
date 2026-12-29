using ClientShell.Core;
using Club.Contracts;
using Club.WindowsShared;
using Microsoft.Extensions.Logging;

namespace ClientShell.Service;

/// <summary>
/// Feeds what the server says into the state machine, and reports sign-outs made while it was not
/// there. Thread safe.
/// </summary>
internal sealed partial class ClientAgent(
    ClientStateMachine machine,
    Func<Guid, CancellationToken, Task> reportSignOut,
    ILogger logger,
    TimeProvider? time = null) : IHostListener
{
    private static readonly TimeSpan FirstRetry = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan LongestRetry = TimeSpan.FromSeconds(30);

    private readonly TimeProvider _time = time ?? TimeProvider.System;
    private readonly Dictionary<Guid, Retry> _retries = [];
    private readonly Lock _gate = new();
    private bool _connected;
    private ClientPhase? _phase;

    public ClientSnapshot Snapshot()
    {
        lock (_gate)
        {
            return machine.Snapshot();
        }
    }

    public void SignOut()
    {
        lock (_gate)
        {
            machine.SignOut();
        }
    }

    public void Connected()
    {
        lock (_gate)
        {
            _connected = true;
            // A new connection: try what is waiting at once.
            _retries.Clear();
        }
        LogConnected(logger);
    }

    public void Contact() => Apply(machine.ServerContact);

    public void Configured(HostConfigData config) => Apply(() => machine.Configure(config));

    public void SeatChanged(HostSeatStateData state) => Apply(() => machine.SeatState(state));

    // Message, restart and shut down are carried out from P2-21.
    public void CommandReceived(HostCommandData command) => LogCommandIgnored(logger, command.Command);

    public void Disconnected() => Apply(() =>
    {
        _connected = false;
        machine.Disconnected();
    });

    public void Refused(DeviceRefusal reason)
    {
        Apply(() => machine.Refuse(reason switch
        {
            DeviceRefusal.Removed => RefusalReason.Removed,
            DeviceRefusal.OtherBranch => RefusalReason.OtherBranch,
            DeviceRefusal.ClientTooOld => RefusalReason.ClientTooOld,
            _ => RefusalReason.Blocked,
        }));
        LogRefused(logger, reason);
    }

    public void Warning(string message) => LogProblem(logger, message);

    /// <summary>What is sent to client/logout for a sign-out made here.</summary>
    public ClientLogoutRequest LogoutRequest(Guid sessionId)
    {
        lock (_gate)
        {
            return new ClientLogoutRequest
            {
                SessionId = sessionId,
                SignedOutOffline = machine.SignedOutOffline(sessionId) ? true : null,
            };
        }
    }

    /// <summary>Called every second: logs a change of phase and sends what is still to be reported.</summary>
    public async Task TickAsync(CancellationToken cancellationToken)
    {
        IReadOnlyList<Guid> pending;
        ClientPhase phase;
        bool changed;
        lock (_gate)
        {
            phase = machine.Snapshot().Phase;
            changed = phase != _phase;
            _phase = phase;
            pending = _connected ? machine.UnreportedSignOuts : [];
        }
        if (changed)
        {
            LogPhase(logger, phase);
        }

        foreach (var sessionId in pending)
        {
            if (Waiting(sessionId))
            {
                continue;
            }
            try
            {
                await reportSignOut(sessionId, cancellationToken);
            }
            catch (ServerRefusedException error)
            {
                // Only this one: the others may well be accepted.
                Postpone(sessionId);
                LogReportFailed(logger, error.GetType().Name);
                continue;
            }
#pragma warning disable CA1031 // Nothing here may stop the ticks; it is kept and tried again.
            catch (Exception error) when (!cancellationToken.IsCancellationRequested)
            {
                Apply(() => machine.SignOutNotDelivered(sessionId));
                Postpone(sessionId);
                LogReportFailed(logger, error.GetType().Name);
                return;
            }
#pragma warning restore CA1031
            Apply(() =>
            {
                machine.SignOutReported(sessionId);
                _retries.Remove(sessionId);
            });
        }
    }

    private bool Waiting(Guid sessionId)
    {
        lock (_gate)
        {
            return _retries.TryGetValue(sessionId, out var retry) && _time.GetElapsedTime(retry.Since) < retry.Wait;
        }
    }

    private void Postpone(Guid sessionId)
    {
        lock (_gate)
        {
            var backoff = _retries.TryGetValue(sessionId, out var retry)
                ? retry.Backoff
                : new Backoff(FirstRetry, LongestRetry);
            _retries[sessionId] = new Retry(backoff, _time.GetTimestamp(), backoff.Next());
        }
    }

    private void Apply(Action change)
    {
        lock (_gate)
        {
            change();
        }
    }

    private sealed record Retry(Backoff Backoff, long Since, TimeSpan Wait);

    [LoggerMessage(Level = LogLevel.Information, Message = "Connected to the server.")]
    private static partial void LogConnected(ILogger logger);

    [LoggerMessage(Level = LogLevel.Information, Message = "Client phase is now {Phase}.")]
    private static partial void LogPhase(ILogger logger, ClientPhase phase);

    [LoggerMessage(Level = LogLevel.Information, Message = "A command was ignored: {Command} is not built yet.")]
    private static partial void LogCommandIgnored(ILogger logger, HostCommandType command);

    [LoggerMessage(Level = LogLevel.Information, Message = "The server refuses this PC: {Reason}.")]
    private static partial void LogRefused(ILogger logger, DeviceRefusal reason);

    [LoggerMessage(Level = LogLevel.Warning, Message = "{Problem}")]
    private static partial void LogProblem(ILogger logger, string problem);

    [LoggerMessage(Level = LogLevel.Information, Message = "A sign-out could not be reported yet ({Failure}).")]
    private static partial void LogReportFailed(ILogger logger, string failure);
}
