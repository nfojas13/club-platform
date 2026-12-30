using System.Text;
using ClientShell.Core;
using ClientShell.Ipc;
using Club.Contracts;
using Club.WindowsShared;

namespace ClientShell.Service;

/// <summary>
/// Carries out what the window asks. It passes a sign-in on to the server and decides nothing about
/// it: who is signed in comes only from the server's seat state. Passwords are passed on and kept
/// nowhere. The pipe calls this only for the window the service started. Thread safe.
/// </summary>
internal sealed class PipeCommandHandler(ClientRuntime runtime)
{
    // The contract's limits. Anything longer cannot be right, and is not sent.
    private const int MaxUsername = 64;
    private const int MaxPassword = 128;
    private const int MaxCode = 64;
    private const int MinStaffCode = 8;

    // One sign-in or code at a time: a second click does not become a second attempt.
    private int _working;

    public async Task<PipeReply> HandleAsync(PipeMessage message, CancellationToken cancellationToken)
    {
        var outcome = message.Type switch
        {
            PipeProtocol.State => PipeOutcome.Ok,
            PipeProtocol.SignOut => runtime.Agent.SignOut(message.SessionId!.Value)
                ? PipeOutcome.Ok
                : PipeOutcome.NotAllowed,
            PipeProtocol.SignIn => await SignInAsync(message, cancellationToken).ConfigureAwait(false),
            PipeProtocol.ChangePassword => await SignInAsync(message, cancellationToken).ConfigureAwait(false),
            PipeProtocol.Guest => await SignInAsync(message, cancellationToken).ConfigureAwait(false),
            PipeProtocol.StaffUnlock => await UnlockAsync(message, cancellationToken).ConfigureAwait(false),
            PipeProtocol.RecoveryUnlock => await UnlockAsync(message, cancellationToken).ConfigureAwait(false),
            PipeProtocol.LockAgain => runtime.Agent.LockAgain() ? PipeOutcome.Ok : PipeOutcome.NotAllowed,
            _ => PipeOutcome.NotAllowed,
        };
        return new PipeReply(outcome, runtime.Agent.View());
    }

    private async Task<PipeOutcome> SignInAsync(PipeMessage message, CancellationToken cancellationToken)
    {
        var view = runtime.Agent.View();
        // Only the sign-in screen offers these.
        if (view.Situation != ClientPhase.Locked)
        {
            return PipeOutcome.NotAllowed;
        }
        if (message.Type == PipeProtocol.Guest && !view.GuestSignIn)
        {
            return PipeOutcome.GuestSignInOff;
        }
        if (message.Username?.Length > MaxUsername || message.Password?.Length > MaxPassword)
        {
            return PipeOutcome.WrongCredentials;
        }
        if (message.NewPassword?.Length > MaxPassword)
        {
            return PipeOutcome.PasswordTooWeak;
        }
        if (Interlocked.Exchange(ref _working, 1) != 0)
        {
            return PipeOutcome.Busy;
        }
        try
        {
            var (path, body) = message.Type switch
            {
                PipeProtocol.SignIn => ("client/login", (object?)new ClientLoginRequest
                {
                    Username = message.Username!,
                    Password = message.Password!,
                }),
                PipeProtocol.ChangePassword => ("client/change-password", new ClientChangePasswordRequest
                {
                    Username = message.Username!,
                    CurrentPassword = message.Password!,
                    NewPassword = message.NewPassword!,
                }),
                _ => ("client/guest", null),
            };
            return await SendAsync(path, body, message.Type, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            Volatile.Write(ref _working, 0);
        }
    }

    // The staff code is checked by the server, the recovery code here. A recovery code is never sent.
    private async Task<PipeOutcome> UnlockAsync(PipeMessage message, CancellationToken cancellationToken)
    {
        // Somebody playing has nothing to unlock, and in staff mode it is done.
        if (runtime.Agent.View().Situation is ClientPhase.SignedIn or ClientPhase.OfflineGrace or ClientPhase.StaffMode)
        {
            return PipeOutcome.NotAllowed;
        }
        var code = message.Code!;
        if (code.Length is 0 or > MaxCode)
        {
            return PipeOutcome.WrongCode;
        }
        if (Interlocked.Exchange(ref _working, 1) != 0)
        {
            return PipeOutcome.Busy;
        }
        try
        {
            var recovery = message.Type == PipeProtocol.RecoveryUnlock;
            // Not sent: one that is too short cannot be right, and one written like a recovery code
            // may be it, which never leaves the PC.
            if (!recovery && (Characters(code) < MinStaffCode || RecoveryCodeHash.IsCodeShaped(code)))
            {
                return PipeOutcome.WrongCode;
            }
            var changes = runtime.Agent.Changes;
            var outcome = recovery
                ? runtime.Recovery.Check(code) switch
                {
                    RecoveryResult.Accepted => PipeOutcome.Ok,
                    RecoveryResult.Wrong => PipeOutcome.WrongCode,
                    RecoveryResult.Wait => PipeOutcome.TooManyAttempts,
                    _ => PipeOutcome.NoRecoveryCode,
                }
                : await SendAsync(
                    "client/staff-unlock",
                    new StaffUnlockRequest { StaffCode = code },
                    message.Type,
                    cancellationToken).ConfigureAwait(false);
            return outcome == PipeOutcome.Ok && !runtime.Agent.Unlock(recovery, changes)
                ? PipeOutcome.NotAllowed
                : outcome;
        }
        finally
        {
            Volatile.Write(ref _working, 0);
        }
    }

    // Counted as the server counts them: code points after NFKC.
    private static int Characters(string code) => code.Normalize(NormalizationForm.FormKC).EnumerateRunes().Count();

    private async Task<PipeOutcome> SendAsync(
        string path, object? body, string command, CancellationToken cancellationToken)
    {
        try
        {
            await runtime.PostAsync(path, body, cancellationToken).ConfigureAwait(false);
            return PipeOutcome.Ok;
        }
        catch (ServerRefusedException error)
        {
            return Outcome(error, command);
        }
        catch (Exception error) when (error is HttpRequestException or OperationCanceledException)
        {
            return PipeOutcome.Offline;
        }
#pragma warning disable CA1031 // The window gets an answer whatever happened. Nothing of the request is logged.
        catch (Exception)
        {
            return PipeOutcome.Failed;
        }
#pragma warning restore CA1031
    }

    private static PipeOutcome Outcome(ServerRefusedException error, string command) => error.Code switch
    {
        "invalid_credentials" => PipeOutcome.WrongCredentials,
        "invalid_staff_code" => PipeOutcome.WrongCode,
        "staff_code_not_set" => PipeOutcome.NoStaffCode,
        "password_change_required" => PipeOutcome.PasswordChangeRequired,
        "station_in_use" => PipeOutcome.StationInUse,
        "station_unavailable" => PipeOutcome.StationUnavailable,
        "member_in_use" => PipeOutcome.MemberInUse,
        "guest_sign_in_off" => PipeOutcome.GuestSignInOff,
        "station_offline" => PipeOutcome.Offline,
        "duplicate_device" or "device_blocked" or "device_removed" or "device_other_branch" or "client_too_old" =>
            PipeOutcome.AskStaff,
        _ when error.Status == 429 => PipeOutcome.TooManyAttempts,
        _ when error.FieldCodes.Contains("password_too_weak") => PipeOutcome.PasswordTooWeak,
        _ when error.FieldCodes.Contains("password_unchanged") => PipeOutcome.PasswordUnchanged,
        // A name or password the contract does not take is a wrong one; the guest button sends neither.
        _ when error.Status == 400 && command != PipeProtocol.Guest => PipeOutcome.WrongCredentials,
        _ => PipeOutcome.Failed,
    };
}
