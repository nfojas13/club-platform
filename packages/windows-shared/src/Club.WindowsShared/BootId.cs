namespace Club.WindowsShared;

/// <summary>
/// The id of one start of the program that owns the PC's connection (ADR 0024): random, kept only in
/// memory, and the same for every connection and token until the process ends. After a reboot, or a
/// crash or restart of the service, the server therefore sees a new one and ends the old session.
/// </summary>
public static class BootId
{
    public static Guid Current { get; } = Guid.NewGuid();
}
