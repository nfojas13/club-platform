using System.IO.Pipes;
using System.Security.Principal;

namespace ClientShell.Ipc;

/// <summary>Who owns a pipe somebody else made. Nothing is sent on it.</summary>
public static class PipeOwner
{
    // The server may drop a stranger before the owner is read, so it is tried more than once.
    private const int Tries = 10;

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
            catch (TimeoutException)
            {
                return null;
            }
            catch (Exception error) when (error is InvalidOperationException or IOException)
            {
                // Dropped before it could be read.
            }
        }
        return null;
    }
}
