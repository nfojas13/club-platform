using System.Globalization;
using System.Security.Claims;
using System.Security.Principal;
using ClientShell.Ipc;

namespace ClientShell.UI;

/// <summary>The UI's settings, read from environment variables.</summary>
internal sealed record UiSettings(PipeClientOptions Pipe, CultureInfo? Culture)
{
    /// <summary>The service puts the secret of this launch here when it starts the window.</summary>
    public const string NonceVariable = "CLUBSHELL_LAUNCH_NONCE";

    /// <summary>Beside it, <c>0</c> if the lock is off at that moment and <c>1</c> if it is on.</summary>
    public const string LockVariable = "CLUBSHELL_LAUNCH_LOCK";

    /// <summary>
    /// Whether the service started this window with the lock on. Only a <c>0</c> says it is off.
    /// </summary>
    public bool LockOn { get; init; }

    /// <param name="variable">Reads an environment variable.</param>
    /// <param name="currentAccount">What the value <c>current</c> of CLUBSHELL_SERVICE_SID stands for.</param>
    /// <param name="allowDevelopmentOverrides">
    /// Whether the pipe name and the expected service account may be changed. The guest controls the
    /// UI's environment, so only Debug builds allow it; otherwise the service must be LocalSystem.
    /// </param>
    /// <exception cref="ArgumentException">A setting is not usable.</exception>
    public static UiSettings Read(
        Func<string, string?> variable,
        SecurityIdentifier currentAccount,
        bool allowDevelopmentOverrides)
    {
        string? Value(string name) => variable(name) is { } text && !string.IsNullOrWhiteSpace(text) ? text : null;
        string? Override(string name) => allowDevelopmentOverrides ? Value(name) : null;

        var pipe = new PipeClientOptions
        {
            PipeName = Override("CLUBSHELL_PIPE_NAME") ?? PipeProtocol.DefaultPipeName,
            ExpectedServiceAccount = Override("CLUBSHELL_SERVICE_SID") switch
            {
                null => new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                "current" => currentAccount,
                var sid => new SecurityIdentifier(sid),
            },
            Nonce = Value(NonceVariable),
        };
        return new UiSettings(pipe, Language(Value("CLUBSHELL_UI_CULTURE")))
        {
            LockOn = pipe.Nonce is not null && Value(LockVariable) != "0",
        };
    }

    /// <summary>
    /// Whether the account is an administrator, also one that UAC limits. The window of such an account
    /// never covers the screen, so maintenance of the image cannot be locked out (ADR 0026).
    /// </summary>
    public static bool IsAdministrator(IEnumerable<Claim> claims)
    {
        var administrators = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null).Value;
        // A limited token holds the group only to deny with it.
        return claims.Any(claim => claim.Type is ClaimTypes.GroupSid or ClaimTypes.DenyOnlySid
            && claim.Value == administrators);
    }

    // A wrong language must not keep the window from opening: it then has that of Windows.
    private static CultureInfo? Language(string? name)
    {
        try
        {
            return name is null ? null : CultureInfo.GetCultureInfo(name);
        }
        catch (CultureNotFoundException)
        {
            return null;
        }
    }
}
