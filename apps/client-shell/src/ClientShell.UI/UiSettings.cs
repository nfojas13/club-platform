using System.Globalization;
using System.Security.Principal;
using ClientShell.Ipc;

namespace ClientShell.UI;

/// <summary>The UI's settings, read from environment variables.</summary>
internal sealed record UiSettings(PipeClientOptions Pipe, CultureInfo? Culture)
{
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
        };
        var culture = Value("CLUBSHELL_UI_CULTURE") is { } language ? CultureInfo.GetCultureInfo(language) : null;
        return new UiSettings(pipe, culture);
    }
}
