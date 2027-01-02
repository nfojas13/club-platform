using System.Globalization;
using ClientShell.Core;
using ClientShell.Ipc;

namespace ClientShell.UI;

/// <summary>Which screen the window shows.</summary>
internal enum ShellScreen
{
    Connecting,
    NoService,
    Searching,
    Refused,
    SignIn,
    NewPassword,
    Session,
    StaffLocked,
    Maintenance,
    StaffMode,
}

/// <summary>
/// What the window shows and does, without any window. It shows the service's state and sends
/// requests; it decides nothing. It never holds a password: they pass through to the request. Used
/// from one thread.
/// </summary>
/// <param name="send">Sends one command to the service.</param>
/// <param name="startedByService">Whether the service started this window.</param>
/// <param name="time">Only its monotonic timestamp is used.</param>
/// <param name="lockOn">
/// What the service said when it started the window. A window it started with the lock on covers from
/// the start, until a state says otherwise.
/// </param>
/// <param name="neverCover">For an administrator's account, which is never locked.</param>
/// <remarks>
/// Nothing here ever closes the window. A service that turns it away, or a silent or strange pipe,
/// proves nothing: a window left over is ended by the service, once its own new one works.
/// </remarks>
internal sealed class ShellModel(
    Func<PipeRequest, TimeSpan, CancellationToken, Task<(ServiceLinkState State, PipeMessage? Answer)>> send,
    bool startedByService,
    TimeProvider time,
    bool lockOn = false,
    bool neverCover = false)
{
    public const int MinPasswordLength = 8;

    /// <summary>Lost polls in a row before a PC with the lock on is covered again.</summary>
    private const int FailuresBeforeCover = 3;

    private static readonly TimeSpan StateTimeout = TimeSpan.FromSeconds(2);
    private static readonly TimeSpan CommandTimeout = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan SessionWait = TimeSpan.FromSeconds(10);

    private PipeView? _view;
    private string? _username;
    private Guid? _dismissed;
    private bool _sending;
    private bool _lockEnabled = startedByService && lockOn && !neverCover;
    private bool _enteringCode;
    private Guid? _signingOut;
    private long? _signedInAt;
    private int _failures;

    // Goes up whenever the pipe is lost, so that an answer asked for before cannot bring back what
    // was dropped then.
    private int _generation;

    public event Action? Changed;

    public ServiceLinkState? Link { get; private set; }

    /// <summary>Whether the screen is to be covered.</summary>
    public bool Cover { get; private set; } = startedByService && lockOn && !neverCover;

    /// <summary>A text key for what went wrong with the last thing asked.</summary>
    public string? Error { get; private set; }

    public ShellScreen Screen => _view?.Situation switch
    {
        null => Link is null ? ShellScreen.Connecting : ShellScreen.NoService,
        ClientPhase.SearchingForServer => ShellScreen.Searching,
        ClientPhase.Refused => ShellScreen.Refused,
        ClientPhase.SignedIn or ClientPhase.OfflineGrace => ShellScreen.Session,
        ClientPhase.StaffLocked => ShellScreen.StaffLocked,
        ClientPhase.Maintenance => ShellScreen.Maintenance,
        ClientPhase.StaffMode => ShellScreen.StaffMode,
        _ => _username is null ? ShellScreen.SignIn : ShellScreen.NewPassword,
    };

    public bool Busy => _sending
        || (Screen is ShellScreen.SignIn or ShellScreen.NewPassword
            && _signedInAt is { } at && time.GetElapsedTime(at) < SessionWait);

    public bool ShowGuest => Screen == ShellScreen.SignIn && !EnteringCode && _view!.GuestSignIn;

    // Where the PC is closed to the person in front of it, lock on or off.
    private bool CanEnterCode => Screen is ShellScreen.Searching or ShellScreen.Refused or ShellScreen.SignIn
        or ShellScreen.NewPassword or ShellScreen.StaffLocked or ShellScreen.Maintenance;

    /// <summary>Whether the way in for staff is offered.</summary>
    public bool ShowStaff => CanEnterCode && !_enteringCode;

    /// <summary>Whether a staff or recovery code is being typed, in place of the sign-in.</summary>
    public bool EnteringCode => CanEnterCode && _enteringCode;

    /// <summary>Also with the lock off: nobody can sign in until staff mode is left.</summary>
    public bool ShowLockAgain => Screen == ShellScreen.StaffMode;

    /// <summary>The seconds until a trial release frees this PC, 0 once it has, or null.</summary>
    public long? TrialReleaseSeconds => _view?.TrialReleaseSeconds;

    public bool ServerLost => _view?.Situation == ClientPhase.OfflineGrace;

    public string? DisplayName => Screen == ShellScreen.Session ? _view!.DisplayName : null;

    public string? TimeUsed => Screen == ShellScreen.Session && _view!.ElapsedSeconds is { } seconds
        ? string.Create(
            CultureInfo.InvariantCulture, $"{seconds / 3600}:{seconds / 60 % 60:00}:{seconds % 60:00}")
        : null;

    public RefusalReason? Refusal => _view?.Refusal;

    public string? MacAddress => Screen == ShellScreen.Refused ? _view!.MacAddress : null;

    public string? Message => _view?.MessageId == _dismissed ? null : _view?.Message;

    /// <summary>Which message is on the screen, or null.</summary>
    public Guid? MessageId => Message is null ? null : _view!.MessageId;

    public async Task PollAsync(CancellationToken cancellationToken)
    {
        var generation = _generation;
        var (state, answer) = await AskAsync(new PipeRequest(PipeProtocol.State), StateTimeout, cancellationToken);
        if (generation != _generation)
        {
            return;
        }
        if (state == ServiceLinkState.Connected && answer?.View is { } view)
        {
            Take(state, view);
        }
        else
        {
            Lost(state);
        }
        Changed?.Invoke();
    }

    public Task SignInAsync(string username, string password, CancellationToken cancellationToken = default)
    {
        if (Screen != ShellScreen.SignIn || EnteringCode || Busy)
        {
            return Task.CompletedTask;
        }
        username = username.Trim();
        return username.Length == 0 || password.Length == 0
            ? Fail("ErrorMissing")
            : SendAsync(
                new PipeRequest(PipeProtocol.SignIn) { Username = username, Password = password },
                cancellationToken);
    }

    public Task ChangePasswordAsync(
        string current, string next, string again, CancellationToken cancellationToken = default)
    {
        if (Screen != ShellScreen.NewPassword || EnteringCode || Busy)
        {
            return Task.CompletedTask;
        }
        if (current.Length == 0 || next.Length == 0)
        {
            return Fail("ErrorMissing");
        }
        if (next != again)
        {
            return Fail("ErrorPasswordMismatch");
        }
        if (next.Length < MinPasswordLength)
        {
            return Fail("ErrorPasswordTooWeak");
        }
        return next == current
            ? Fail("ErrorPasswordUnchanged")
            : SendAsync(
                new PipeRequest(PipeProtocol.ChangePassword)
                {
                    Username = _username,
                    Password = current,
                    NewPassword = next,
                },
                cancellationToken);
    }

    public void CancelPasswordChange()
    {
        _username = null;
        Error = null;
        Changed?.Invoke();
    }

    public Task GuestAsync(CancellationToken cancellationToken = default) => !ShowGuest || Busy
        ? Task.CompletedTask
        : SendAsync(new PipeRequest(PipeProtocol.Guest), cancellationToken);

    /// <summary>Asks to end the session. The screen changes only when the service says it has ended.</summary>
    public Task SignOutAsync(CancellationToken cancellationToken = default) =>
        Screen != ShellScreen.Session || _sending || _view!.SessionId is not { } session
            ? Task.CompletedTask
            : SendAsync(new PipeRequest(PipeProtocol.SignOut) { SessionId = session }, cancellationToken);

    public void EnterCode()
    {
        if (ShowStaff)
        {
            _enteringCode = true;
            Error = null;
            Changed?.Invoke();
        }
    }

    public void CancelCode()
    {
        _enteringCode = false;
        Error = null;
        Changed?.Invoke();
    }

    /// <summary>Asks the service to open the PC. It decides, or the server does.</summary>
    /// <param name="code">Passed on and kept nowhere.</param>
    /// <param name="recovery">Whether it is the recovery code rather than the staff code.</param>
    public Task UnlockAsync(string code, bool recovery, CancellationToken cancellationToken = default)
    {
        if (!EnteringCode || _sending)
        {
            return Task.CompletedTask;
        }
        code = code.Trim();
        return code.Length == 0
            ? Fail("ErrorMissing")
            : SendAsync(
                new PipeRequest(recovery ? PipeProtocol.RecoveryUnlock : PipeProtocol.StaffUnlock) { Code = code },
                cancellationToken);
    }

    public Task LockAgainAsync(CancellationToken cancellationToken = default) => !ShowLockAgain || _sending
        ? Task.CompletedTask
        : SendAsync(new PipeRequest(PipeProtocol.LockAgain), cancellationToken);

    public void DismissMessage()
    {
        _dismissed = _view?.MessageId;
        Changed?.Invoke();
    }

    private Task Fail(string error)
    {
        Error = error;
        Changed?.Invoke();
        return Task.CompletedTask;
    }

    // Whatever goes wrong on the pipe counts as losing it: nothing of the session may stay on screen.
    private async Task<(ServiceLinkState State, PipeMessage? Answer)> AskAsync(
        PipeRequest request, TimeSpan timeout, CancellationToken cancellationToken)
    {
        try
        {
            return await send(request, timeout, cancellationToken);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            return (ServiceLinkState.Unavailable, null);
        }
    }

    private async Task SendAsync(PipeRequest request, CancellationToken cancellationToken)
    {
        var generation = _generation;
        var signOut = request.Type == PipeProtocol.SignOut;
        _sending = true;
        _signingOut = signOut ? request.SessionId : null;
        Error = null;
        Changed?.Invoke();
        ServiceLinkState state;
        PipeMessage? answer;
        try
        {
            (state, answer) = await AskAsync(request, CommandTimeout, cancellationToken);
        }
        finally
        {
            _sending = false;
        }

        if (state != ServiceLinkState.Connected || answer is not { View: { } view, Outcome: { } outcome })
        {
            if (generation == _generation)
            {
                Lost(state);
            }
            // Never as if it were done.
            Error = signOut ? "ErrorSignOut" : "ErrorNoAnswer";
        }
        else if (generation == _generation)
        {
            Take(state, view);
            if (outcome == PipeOutcome.Ok)
            {
                // A sign-in waits for the session to show. Nothing else does.
                if (request.Type is PipeProtocol.SignIn or PipeProtocol.ChangePassword or PipeProtocol.Guest)
                {
                    _signedInAt = time.GetTimestamp();
                }
            }
            else
            {
                if (outcome == PipeOutcome.PasswordChangeRequired)
                {
                    // The name only. The password is typed again.
                    _username = request.Username;
                }
                Error = signOut ? "ErrorSignOut" : "Error" + outcome;
            }
        }
        if (_view is not null)
        {
            DropSignOutErrorOfAnother(_view);
        }
        Changed?.Invoke();
    }

    // That a sign-out failed is for the screen of that session, not for whoever is there now.
    private void DropSignOutErrorOfAnother(PipeView view)
    {
        if (Error == "ErrorSignOut" && view.SessionId != _signingOut)
        {
            Error = null;
        }
    }

    private void Take(ServiceLinkState state, PipeView view)
    {
        var before = _view;
        Link = state;
        _view = view;
        // Once a trial release has freed the PC, a lost service does not cover it again.
        _lockEnabled = !neverCover && view.LockEnabled && view.TrialReleaseSeconds != 0;
        _failures = 0;
        Cover = !neverCover && view.ScreenLocked;
        if (!CanEnterCode)
        {
            _enteringCode = false;
        }
        if (view.Situation != ClientPhase.Locked)
        {
            // The next person at the sign-in screen starts from nothing.
            _username = null;
            _signedInAt = null;
        }
        // An error belongs to the screen and session it happened on.
        if (before is not null && (before.Situation != view.Situation || before.SessionId != view.SessionId)
            || (before is null && view.SessionId is null))
        {
            Error = null;
        }
        DropSignOutErrorOfAnother(view);
    }

    private void Lost(ServiceLinkState state)
    {
        _generation++;
        Link = state;
        // Everything about the session goes at once (ADR 0024).
        _view = null;
        _username = null;
        _signedInAt = null;
        _enteringCode = false;
        // That a sign-out was not taken stays said until a state shows how things are.
        if (Error != "ErrorSignOut")
        {
            Error = null;
        }

        // One lost answer does not cover the screen under somebody playing.
        if (++_failures >= FailuresBeforeCover && _lockEnabled)
        {
            Cover = true;
        }
    }
}
