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

    // One sign-in at a time: a second click does not become a second attempt.
    private int _signingIn;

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
        if (Interlocked.Exchange(ref _signingIn, 1) != 0)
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
            await runtime.PostAsync(path, body, cancellationToken).ConfigureAwait(false);
            return PipeOutcome.Ok;
        }
        catch (ServerRefusedException error)
        {
            return Outcome(error, message.Type);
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
        finally
        {
            Volatile.Write(ref _signingIn, 0);
        }
    }

    private static PipeOutcome Outcome(ServerRefusedException error, string command) => error.Code switch
    {
        "invalid_credentials" => PipeOutcome.WrongCredentials,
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
