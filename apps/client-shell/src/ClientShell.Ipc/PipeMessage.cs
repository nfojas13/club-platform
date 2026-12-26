namespace ClientShell.Ipc;

/// <summary>The protocol between the UI and the service. Internal to the client shell.</summary>
public static class PipeProtocol
{
    public const int Version = 1;

    /// <summary>Largest message body. A longer one is refused before a buffer is made for it.</summary>
    public const int MaxMessageBytes = 4096;

    public const string DefaultPipeName = "club-client-shell";

    public const string Ping = "ping";

    public const string Pong = "pong";
}

public sealed record PipeMessage
{
    public required int V { get; init; }

    public required string Type { get; init; }

    public required Guid Id { get; init; }
}

/// <summary>Why the server dropped a connection. Safe to log: it holds nothing the caller sent.</summary>
public enum PipeRefusal
{
    Oversized,
    Malformed,
    WrongVersion,
    UnknownType,
    OtherUser,
    TimedOut,
    Disconnected,
    Failed,
}
