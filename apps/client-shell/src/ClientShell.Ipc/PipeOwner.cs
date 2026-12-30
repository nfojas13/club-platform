using System.IO.Pipes;
using System.Security.Principal;

namespace ClientShell.Ipc;

/// <summary>Who owns a pipe somebody else made. Nothing is sent on it.</summary>
public static class PipeOwner
{
    // The server may be busy, or drop a stranger before the owner is read, so it is tried more than once.
    private const int Tries = 10;

    // Back to back, ten tries are over in a few milliseconds, and a server that drops the caller can win
    // every one of them while this thread keeps it off the processor.
    private static readonly TimeSpan Pause = TimeSpan.FromMilliseconds(20);

    private static readonly TimeSpan ConnectTimeout = TimeSpan.FromMilliseconds(200);

    /// <returns>The owner, or null if there is no such pipe or it cannot be told.</returns>
    public static SecurityIdentifier? Read(string pipeName)
    {
        for (var attempt = 0; attempt < Tries; attempt++)
        {
            try
            {
                // Anonymous: whoever made the pipe learns nothing about the caller and cannot act as it.
                using var pipe = new NamedPipeClientStream(
                    ".",
                    pipeName,
                    PipeClient.Rights,
                    PipeOptions.None,
                    TokenImpersonationLevel.Anonymous,
                    HandleInheritability.None);
                pipe.Connect(ConnectTimeout);
                return pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier)) as SecurityIdentifier;
            }
            catch (UnauthorizedAccessException)
            {
                return null;
            }
            catch (Exception error) when (error is TimeoutException or InvalidOperationException or IOException)
            {
                // Busy for longer than one wait, or dropped before it could be read. A pipe that does not
                // exist also times out, so it takes all the tries to tell that there is none.
                Thread.Sleep(Pause);
            }
        }
        return null;
    }
}
