namespace ClientShell.Core;

/// <summary>How long the UI waits before it asks the service again.</summary>
public static class RetrySchedule
{
    public static TimeSpan DelayAfter(ServiceLinkState state) => state == ServiceLinkState.Connected
        ? TimeSpan.FromSeconds(10)
        : TimeSpan.FromSeconds(3);
}
