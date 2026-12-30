using System.Collections.Frozen;
using ClientShell.Core;

namespace ClientShell.Ipc;

/// <summary>The protocol between the UI and the service. Internal to the client shell.</summary>
public static class PipeProtocol
{
    public const int Version = 1;

    /// <summary>Largest message body. A longer one is refused before a buffer is made for it.</summary>
    public const int MaxMessageBytes = 4096;

    /// <summary>
    /// The limit of an answer. A staff message of 300 characters outside the basic plane takes 12
    /// bytes each when escaped, beside the rest of the view.
    /// </summary>
    public const int MaxAnswerBytes = 8192;

    public const string DefaultPipeName = "club-client-shell";

    public const string Ping = "ping";

    public const string Pong = "pong";

    /// <summary>What the window shows. Asked every second.</summary>
    public const string State = "state";

    public const string SignIn = "sign-in";

    /// <summary>Replaces a temporary password and signs in.</summary>
    public const string ChangePassword = "change-password";

    public const string Guest = "guest";

    /// <summary>Ends the session it names, and only the running one.</summary>
    public const string SignOut = "sign-out";

    /// <summary>Opens the PC with the staff code, which the server checks.</summary>
    public const string StaffUnlock = "staff-unlock";

    /// <summary>Opens the PC with the recovery code, which the service checks with no server.</summary>
    public const string RecoveryUnlock = "recovery-unlock";

    /// <summary>Ends staff mode.</summary>
    public const string LockAgain = "lock-again";

    /// <summary>The answer to everything but a ping.</summary>
    public const string Result = "result";

    /// <summary>
    /// Everything the UI may ask of the service (ADR 0008). Anything else is refused. None of these
    /// runs something the UI names, and none does more than the person at the PC may do: opening the PC
    /// takes a code. All but the ping need the caller check: only the window the service started gets them.
    /// </summary>
    public static readonly FrozenSet<string> Commands = FrozenSet.Create(
        StringComparer.Ordinal,
        Ping, State, SignIn, ChangePassword, Guest, SignOut, StaffUnlock, RecoveryUnlock, LockAgain);
}

/// <summary>How a command went.</summary>
public enum PipeOutcome
{
    Ok,
    Busy,

    /// <summary>Not something that can be done in the state the PC is in.</summary>
    NotAllowed,

    WrongCredentials,
    PasswordChangeRequired,
    PasswordTooWeak,
    PasswordUnchanged,
    TooManyAttempts,
    StationInUse,
    StationUnavailable,
    MemberInUse,
    GuestSignInOff,
    Offline,
    AskStaff,
    Failed,
    WrongCode,
    NoStaffCode,
    NoRecoveryCode,
}

/// <summary>Everything the window may show. It decides none of it.</summary>
public sealed record PipeView
{
    /// <summary>The screen to show, whether or not the lock is on.</summary>
    public required ClientPhase Situation { get; init; }

    public required bool ScreenLocked { get; init; }

    public required bool LockEnabled { get; init; }

    public bool GuestSignIn { get; init; }

    public Guid? SessionId { get; init; }

    public string? DisplayName { get; init; }

    /// <summary>Time used, counted by the service from server times.</summary>
    public long? ElapsedSeconds { get; init; }

    public RefusalReason? Refusal { get; init; }

    /// <summary>For the "ask staff" screen: it is how staff find this PC.</summary>
    public string? MacAddress { get; init; }

    public Guid? MessageId { get; init; }

    /// <summary>A message from staff.</summary>
    public string? Message { get; init; }

    /// <summary>Set while a locked PC has a trial release: the seconds left, 0 once it is freed.</summary>
    public long? TrialReleaseSeconds { get; init; }
}

/// <summary>What a command answers.</summary>
public sealed record PipeReply(PipeOutcome Outcome, PipeView View);

/// <summary>What the window asks.</summary>
public sealed record PipeRequest(string Type)
{
    public string? Username { get; init; }

    public string? Password { get; init; }

    public string? NewPassword { get; init; }

    public Guid? SessionId { get; init; }

    public string? Code { get; init; }

    // The default text of a record would show the passwords and codes.
    public override string ToString() => Type;
}

public sealed record PipeMessage
{
    public required int V { get; init; }

    public required string Type { get; init; }

    public required Guid Id { get; init; }

    /// <summary>The secret the service gave the window when it started it. Never in an answer.</summary>
    public string? Nonce { get; init; }

    public string? Username { get; init; }

    /// <summary>Held only while the message is handled. Never stored or logged.</summary>
    public string? Password { get; init; }

    public string? NewPassword { get; init; }

    public Guid? SessionId { get; init; }

    /// <summary>A staff or recovery code. As a password: never stored or logged.</summary>
    public string? Code { get; init; }

    public PipeOutcome? Outcome { get; init; }

    public PipeView? View { get; init; }

    /// <returns>Whether it carries what its type needs and nothing else.</returns>
    internal bool IsWellFormedRequest()
    {
        var (name, password, newPassword, session, code) = Type switch
        {
            PipeProtocol.SignIn => (true, true, false, false, false),
            PipeProtocol.ChangePassword => (true, true, true, false, false),
            PipeProtocol.SignOut => (false, false, false, true, false),
            PipeProtocol.StaffUnlock or PipeProtocol.RecoveryUnlock => (false, false, false, false, true),
            _ => (false, false, false, false, false),
        };
        return (Username is not null) == name
            && (Code is not null) == code
            && (Password is not null) == password
            && (NewPassword is not null) == newPassword
            && (SessionId is not null) == session
            && Outcome is null
            && View is null;
    }

    // The default text of a record would put the nonce, passwords and codes into whatever logs a message.
    public override string ToString() => $"{Type} {Id}";
}

/// <summary>Why the server dropped a connection. Safe to log: it holds nothing the caller sent.</summary>
public enum PipeRefusal
{
    Oversized,
    Malformed,
    WrongVersion,
    UnknownType,
    OtherUser,
    NotTheWindow,
    BadNonce,
    TimedOut,
    Disconnected,
    Failed,
}
