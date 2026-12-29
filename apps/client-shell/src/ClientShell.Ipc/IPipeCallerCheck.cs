using System.IO.Pipes;

namespace ClientShell.Ipc;

/// <summary>Decides whether a caller that is already known to be the UI account is the window.</summary>
public interface IPipeCallerCheck
{
    /// <summary>
    /// Asked as soon as somebody connects, before anything is read, so that a stranger that stays
    /// silent does not hold an instance of the pipe that the window needs.
    /// </summary>
    /// <returns>Why the connection is dropped, or null to read from it.</returns>
    PipeRefusal? CheckConnection(NamedPipeServerStream pipe);

    /// <param name="pipe">A connected instance, to ask Windows about the other end.</param>
    /// <param name="nonce">What the message carried. Secret, so it is never logged.</param>
    /// <returns>Why the caller is refused, or null to answer it.</returns>
    PipeRefusal? Check(NamedPipeServerStream pipe, string? nonce);
}
