using Club.Contracts;

namespace ClientShell.Core;

/// <summary>What the client is doing. The window chooses its screen from this.</summary>
public enum ClientPhase
{
    /// <summary>No server, and nothing that may keep running.</summary>
    SearchingForServer,

    /// <summary>The server refuses this PC: see <see cref="ClientSnapshot.Refusal"/>.</summary>
    Refused,

    /// <summary>Nobody is signed in.</summary>
    Locked,

    SignedIn,

    /// <summary>Staff locked the screen.</summary>
    StaffLocked,

    /// <summary>A session runs on although the server is not answering, until the offline timeout.</summary>
    OfflineGrace,

    Maintenance,

    /// <summary>Opened with the staff or recovery code.</summary>
    StaffMode,

    /// <summary>The lock is switched off for this PC: the screens run in an ordinary window.</summary>
    LockOff,
}

public enum RefusalReason
{
    Blocked,
    Removed,
    OtherBranch,
    ClientTooOld,
}

/// <param name="Phase">What the window shows.</param>
/// <param name="Situation">The same, but never <see cref="ClientPhase.LockOff"/>: what would be shown with the lock on.</param>
/// <param name="ScreenLocked">Whether the screen must be covered.</param>
/// <param name="Session">The running session, or null.</param>
/// <param name="SessionElapsed">Time used, counted from server times with the monotonic clock.</param>
/// <param name="Refusal">Set while the server refuses this PC.</param>
/// <param name="TrialReleaseIn">Set while a locked PC has a trial release: the time left, zero once it is freed.</param>
public sealed record ClientSnapshot(
    ClientPhase Phase,
    ClientPhase Situation,
    bool ScreenLocked,
    SeatSession? Session,
    TimeSpan? SessionElapsed,
    RefusalReason? Refusal,
    TimeSpan? TrialReleaseIn = null);
