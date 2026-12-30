#if DEBUG
using System.Diagnostics;
using System.Security.Principal;

namespace ClientShell.Service;

/// <summary>
/// For development without LocalSystem, in Debug builds only: the one session is this process's own,
/// and the window is started with its rights. Nonce and caller check work as on a real PC.
/// </summary>
internal sealed class DevelopmentSessions(SecurityIdentifier account, string pipeName) : ISessionSystem
{
    public IReadOnlyList<GuestSession> Sessions()
    {
        using var own = Process.GetCurrentProcess();
        return [new GuestSession(own.SessionId, account, Administrator: false)];
    }

    public IReadOnlyList<IWindowProcess> Running(int sessionId, string program) =>
        RunningPrograms.Find(sessionId, program);

    public IWindowProcess Start(int sessionId, SecurityIdentifier account, LaunchSpec spec)
    {
        // The window expects a LocalSystem service on the default pipe unless told otherwise.
        var variables = new Dictionary<string, string>(spec.Variables)
        {
            ["CLUBSHELL_SERVICE_SID"] = "current",
            ["CLUBSHELL_PIPE_NAME"] = pipeName,
        };
        return WindowsNative.Start(null, spec with { Variables = variables }, WindowsNative.OwnEnvironment());
    }
}
#endif
