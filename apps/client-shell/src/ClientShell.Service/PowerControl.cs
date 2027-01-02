using System.Runtime.InteropServices;
using Microsoft.Extensions.Hosting.WindowsServices;
using Microsoft.Extensions.Logging;

namespace ClientShell.Service;

/// <summary>What the server may ask of this PC's power. A closed list: nothing in it is text.</summary>
internal enum PowerAction
{
    Restart,
    ShutDown,
}

internal interface IPowerControl
{
    /// <returns>Whether Windows took the request.</returns>
    bool TryStart(PowerAction action);
}

/// <summary>For development: it only logs.</summary>
internal sealed partial class LoggedPowerControl(ILogger<LoggedPowerControl> logger) : IPowerControl
{
    public bool TryStart(PowerAction action)
    {
        LogOnly(logger, action);
        return true;
    }

    [LoggerMessage(Level = LogLevel.Information, Message = "Development: {Action} was asked for and not carried out.")]
    private static partial void LogOnly(ILogger logger, PowerAction action);
}

#if !DEBUG
/// <summary>For a Release build that is not the installed service: it does nothing and says so.</summary>
internal sealed partial class NotInstalledPowerControl(ILogger<NotInstalledPowerControl> logger) : IPowerControl
{
    public bool TryStart(PowerAction action)
    {
        LogNotInstalled(logger, action);
        return false;
    }

    [LoggerMessage(Level = LogLevel.Warning, Message = "{Action} was not carried out: this is not the installed service.")]
    private static partial void LogNotInstalled(ILogger logger, PowerAction action);
}

/// <summary>Really restarts or shuts down. Not part of a Debug build.</summary>
internal sealed partial class WindowsPowerControl(ILogger<WindowsPowerControl> logger) : IPowerControl
{
    // Asked again here, so that no test and no run from a console can ever reach the call.
    public bool TryStart(PowerAction action) =>
        WindowsServiceHelpers.IsWindowsService()
        && WindowsNative.ShutDownComputer(restart: action == PowerAction.Restart)
        || Refused(action);

    // Read at once: it is the error of the call just made.
    private bool Refused(PowerAction action)
    {
        LogRefused(logger, action, Marshal.GetLastPInvokeError());
        return false;
    }

    [LoggerMessage(Level = LogLevel.Warning, Message = "Windows did not take {Action} (error {Error}).")]
    private static partial void LogRefused(ILogger logger, PowerAction action, int error);
}
#endif
