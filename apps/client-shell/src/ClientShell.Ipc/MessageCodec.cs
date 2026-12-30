using System.Diagnostics.CodeAnalysis;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace ClientShell.Ipc;

/// <summary>Turns messages into UTF-8 JSON and back, refusing anything it does not know.</summary>
public static class MessageCodec
{
    private static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        RespectNullableAnnotations = true,
        AllowDuplicateProperties = false,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        // A message, and in an answer the view inside it.
        MaxDepth = 3,
    };

    public static byte[] Encode(PipeMessage message) => JsonSerializer.SerializeToUtf8Bytes(message, Options);

    public static bool TryDecode(
        ReadOnlySpan<byte> body,
        [NotNullWhen(true)] out PipeMessage? message,
        out PipeRefusal refusal)
    {
        message = null;
        refusal = PipeRefusal.Malformed;
        PipeMessage? decoded;
        try
        {
            decoded = JsonSerializer.Deserialize<PipeMessage>(body, Options);
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        {
            return false;
        }

        if (decoded is null)
        {
            return false;
        }
        if (decoded.V != PipeProtocol.Version)
        {
            refusal = PipeRefusal.WrongVersion;
            return false;
        }
        if (!PipeProtocol.Commands.Contains(decoded.Type) && decoded.Type is not (PipeProtocol.Pong or PipeProtocol.Result))
        {
            refusal = PipeRefusal.UnknownType;
            return false;
        }
        message = decoded;
        return true;
    }
}
