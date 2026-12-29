using System.Collections.Frozen;
using System.Text.Json.Serialization;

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

    /// <summary>
    /// Everything the UI may ask of the service (ADR 0008). Anything else is refused. None of these
    /// runs something the UI names.
    /// </summary>
    public static readonly FrozenSet<string> Commands = FrozenSet.Create(StringComparer.Ordinal, Ping);
}

public sealed record PipeMessage
{
    public required int V { get; init; }

    public required string Type { get; init; }

    public required Guid Id { get; init; }

    /// <summary>The secret the service gave the window when it started it. Never in an answer.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Nonce { get; init; }

    // The default text of a record would put the nonce into whatever logs a message.
    public override string ToString() => $"{Type} {Id}";
}

/// <summary>Why the server dropped a connection. Safe to log: it holds nothing the caller sent.</summary>
public enum PipeRefusal
{
    Oversized,
    Malformed,
    WrongVersion,
    UnknownType,
    OtherUser,
    NotTheWindow,
    BadNonce,
    TimedOut,
    Disconnected,
    Failed,
}
