using System.ComponentModel;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;

namespace Club.WindowsShared;

/// <summary>
/// An id that is the same until Windows restarts (ADR 0024). Nothing can be saved on a diskless PC,
/// and a file would also survive a restart in maintenance mode, so it comes from the moment the
/// Windows "System" process started: fixed for the whole boot, and not moved by changing the clock.
/// </summary>
public static class BootId
{
    private const int SystemProcess = 4;

    /// <returns>
    /// The id, and whether it is stable. LocalSystem can read the start time; an ordinary user
    /// cannot, and then the id is new for every process, which only ever ends a session early.
    /// </returns>
    public static (Guid Id, bool Stable) Read()
    {
        try
        {
            using var system = Process.GetProcessById(SystemProcess);
            return (From(Environment.MachineName, system.StartTime.ToUniversalTime()), true);
        }
        catch (Exception error) when (error is Win32Exception or InvalidOperationException or ArgumentException)
        {
            return (Guid.NewGuid(), false);
        }
    }

    internal static Guid From(string machineName, DateTime bootedUtc)
    {
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes($"club-boot-v1\n{machineName}\n{bootedUtc.Ticks}"));
        return new Guid(hash.AsSpan(0, 16), bigEndian: true);
    }
}
