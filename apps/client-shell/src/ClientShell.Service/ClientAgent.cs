using ClientShell.Core;
using ClientShell.Ipc;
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
    TimeProvider? time = null,
    Func<Guid, CommandOutcome, Task>? reportResult = null,
    IPowerControl? power = null) : IHostListener
{
    private static readonly TimeSpan FirstRetry = TimeSpan.FromSeconds(1);
    private static readonly TimeSpan LongestRetry = TimeSpan.FromSeconds(30);

    // A message to a PC where nobody is signed in has nobody to press OK.
    private static readonly TimeSpan IdleMessageTime = TimeSpan.FromSeconds(60);

    // Far more than staff send to one PC while a command can still come twice.
    private const int RememberedCommands = 256;

    private readonly TimeProvider _time = time ?? TimeProvider.System;
    private readonly HashSet<Guid> _seen = [];
    private readonly Queue<Guid> _seenOrder = new();
    private readonly Dictionary<Guid, Retry> _retries = [];
    private readonly Lock _gate = new();
    private bool _connected;
    private ClientPhase? _phase;
    private string? _mac;
    private StaffMessage? _message;

    public ClientSnapshot Snapshot()
    {
        lock (_gate)
        {
            return machine.Snapshot();
        }
    }

    /// <summary>Whether this PC is locked when nobody is signed in.</summary>
    public bool LockEnabled
    {
        get
        {
            lock (_gate)
            {
                return machine.LockEnabled;
            }
        }
    }

    /// <summary>Whether it is known how the lock stands: see <see cref="ClientStateMachine.LockKnown"/>.</summary>
    public bool LockKnown
    {
        get
        {
            lock (_gate)
            {
                return machine.LockKnown;
            }
        }
    }

    public void SignOut()
    {
        lock (_gate)
        {
            machine.SignOut();
        }
    }

    /// <summary>Taken before a code is checked, and handed to <see cref="Unlock"/>.</summary>
    public int Changes
    {
        get
        {
            lock (_gate)
            {
                return machine.Changes;
            }
        }
    }

    /// <summary>Opens the PC for staff. Only after a staff or recovery code was accepted.</summary>
    /// <param name="withRecoveryCode">Which code it was, for the log.</param>
    /// <param name="changes"><see cref="Changes"/> from before the code was checked.</param>
    /// <returns>False when a staff lock or a session came in between: that wins.</returns>
    public bool Unlock(bool withRecoveryCode, int changes)
    {
        lock (_gate)
        {
            if (machine.Changes != changes
                || machine.Snapshot().Situation is ClientPhase.SignedIn or ClientPhase.OfflineGrace)
            {
                return false;
            }
            machine.EnterStaffMode();
        }
        // A warning goes to the server too, when it can: the use of the recovery code is worth knowing.
        if (withRecoveryCode)
        {
            LogRecoveryUsed(logger);
        }
        else
        {
            LogStaffUnlocked(logger);
        }
        return true;
    }

    /// <summary>Ends staff mode.</summary>
    /// <returns>Whether the PC was in it.</returns>
    public bool LockAgain()
    {
        lock (_gate)
        {
            if (machine.Snapshot().Situation != ClientPhase.StaffMode)
            {
                return false;
            }
            machine.LeaveStaffMode();
            return true;
        }
    }

    /// <summary>Ends that session, if it is the running one and the person at the PC can reach it.</summary>
    /// <returns>Whether the sign-out was taken.</returns>
    public bool SignOut(Guid sessionId)
    {
        lock (_gate)
        {
            var snapshot = machine.Snapshot();
            if (snapshot.Situation is not (ClientPhase.SignedIn or ClientPhase.OfflineGrace)
                || snapshot.Session?.SessionId != sessionId)
            {
                return false;
            }
            machine.SignOut();
            return true;
        }
    }

    /// <summary>The address the server knows this PC by.</summary>
    public void NoteMacAddress(string? address)
    {
        lock (_gate)
        {
            _mac = address ?? _mac;
        }
    }

    /// <summary>What the window may show.</summary>
    public PipeView View()
    {
        lock (_gate)
        {
            var snapshot = machine.Snapshot();
            // A message is for whoever was at the PC when it came, and for nobody after.
            if (_message is { } held && (held.SessionId != snapshot.Session?.SessionId
                || (held.SessionId is null && _time.GetElapsedTime(held.Arrived) >= IdleMessageTime)))
            {
                _message = null;
            }
            return new PipeView
            {
                Situation = snapshot.Situation,
                ScreenLocked = snapshot.ScreenLocked,
                LockEnabled = machine.LockEnabled,
                GuestSignIn = machine.GuestSignInEnabled,
                SessionId = snapshot.Session?.SessionId,
                DisplayName = snapshot.Session?.DisplayName,
                ElapsedSeconds = (long?)snapshot.SessionElapsed?.TotalSeconds,
                Refusal = snapshot.Refusal,
                MacAddress = _mac,
                MessageId = _message?.Id,
                Message = _message?.Text,
                TrialReleaseSeconds = snapshot.TrialReleaseIn is { } left ? (long)Math.Ceiling(left.TotalSeconds) : null,
            };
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

    public void SeatChanged(HostSeatStateData state) => Apply(() =>
    {
        machine.SeatState(state);
        if (_message is { } held && held.SessionId != machine.Snapshot().Session?.SessionId)
        {
            _message = null;
        }
    });

    /// <summary>Carries out one command of the server, once, and says how it went.</summary>
    public void CommandReceived(HostCommandData command)
    {
        var outcome = Carry(command);
        // Never the text of a message.
        LogCommand(logger, command.Command, outcome);
        _ = ReportAsync(command.CommandId, outcome);
    }

    private CommandOutcome Carry(HostCommandData command)
    {
        lock (_gate)
        {
            if (!_seen.Add(command.CommandId))
            {
                return CommandOutcome.Duplicate;
            }
            _seenOrder.Enqueue(command.CommandId);
            if (_seenOrder.Count > RememberedCommands)
            {
                _seen.Remove(_seenOrder.Dequeue());
            }
            // What is left of its time when it arrives; the PC clock is not used.
            if (command.ExpiresInSeconds <= 0)
            {
                return CommandOutcome.Expired;
            }
            if (command is { Command: HostCommandType.Message, Message: { Length: > 0 } text })
            {
                _message = new StaffMessage(
                    command.CommandId,
                    Shortened(text),
                    machine.Snapshot().Session?.SessionId,
                    _time.GetTimestamp());
                return CommandOutcome.Done;
            }
        }
        PowerAction? action = command.Command switch
        {
            HostCommandType.Restart => PowerAction.Restart,
            HostCommandType.Shutdown => PowerAction.ShutDown,
            _ => null,
        };
        try
        {
            return action is { } asked && power?.TryStart(asked) == true ? CommandOutcome.Done : CommandOutcome.Failed;
        }
#pragma warning disable CA1031 // Whatever goes wrong is answered as failed; the connection goes on.
        catch (Exception error)
        {
            LogCommandFailed(logger, error.GetType().Name);
            return CommandOutcome.Failed;
        }
#pragma warning restore CA1031
    }

    private async Task ReportAsync(Guid commandId, CommandOutcome outcome)
    {
        try
        {
            await (reportResult?.Invoke(commandId, outcome) ?? Task.CompletedTask);
        }
#pragma warning disable CA1031 // A result that cannot be sent is lost; nothing else may be.
        catch (Exception error)
        {
            LogResultNotSent(logger, error.GetType().Name);
        }
#pragma warning restore CA1031
    }

    // The contract counts characters (code points), and one is never cut in half.
    private static string Shortened(string text)
    {
        var end = 0;
        foreach (var rune in text.EnumerateRunes().Take(MaxMessageText))
        {
            end += rune.Utf16SequenceLength;
        }
        return text[..end];
    }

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

    private const int MaxMessageText = 300;

    private sealed record StaffMessage(Guid Id, string Text, Guid? SessionId, long Arrived);

    private sealed record Retry(Backoff Backoff, long Since, TimeSpan Wait);

    [LoggerMessage(Level = LogLevel.Information, Message = "The PC was opened with the staff code.")]
    private static partial void LogStaffUnlocked(ILogger logger);

    [LoggerMessage(Level = LogLevel.Warning, Message = "The PC was opened with the recovery code.")]
    private static partial void LogRecoveryUsed(ILogger logger);

    [LoggerMessage(Level = LogLevel.Information, Message = "Connected to the server.")]
    private static partial void LogConnected(ILogger logger);

    [LoggerMessage(Level = LogLevel.Information, Message = "Client phase is now {Phase}.")]
    private static partial void LogPhase(ILogger logger, ClientPhase phase);

    [LoggerMessage(Level = LogLevel.Information, Message = "Command {Command}: {Outcome}.")]
    private static partial void LogCommand(ILogger logger, HostCommandType command, CommandOutcome outcome);

    [LoggerMessage(Level = LogLevel.Warning, Message = "A command could not be carried out ({Failure}).")]
    private static partial void LogCommandFailed(ILogger logger, string failure);

    [LoggerMessage(Level = LogLevel.Information, Message = "The result of a command could not be sent ({Failure}).")]
    private static partial void LogResultNotSent(ILogger logger, string failure);

    [LoggerMessage(Level = LogLevel.Information, Message = "The server refuses this PC: {Reason}.")]
    private static partial void LogRefused(ILogger logger, DeviceRefusal reason);

    [LoggerMessage(Level = LogLevel.Warning, Message = "{Problem}")]
    private static partial void LogProblem(ILogger logger, string problem);

    [LoggerMessage(Level = LogLevel.Information, Message = "A sign-out could not be reported yet ({Failure}).")]
    private static partial void LogReportFailed(ILogger logger, string failure);
}
