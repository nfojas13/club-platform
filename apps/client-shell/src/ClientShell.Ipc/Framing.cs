using System.Buffers.Binary;

namespace ClientShell.Ipc;

public sealed class FrameException(PipeRefusal refusal) : IOException($"Refused frame: {refusal}.")
{
    public PipeRefusal Refusal { get; } = refusal;
}

/// <summary>A message on the pipe is a 4-byte little-endian length followed by that many bytes.</summary>
public static class Framing
{
    private const int HeaderBytes = 4;

    /// <returns>The body, or null if the other side closed without starting a message.</returns>
    /// <exception cref="FrameException">The length is zero or too large, or the message was cut short.</exception>
    /// <param name="stream">The pipe.</param>
    /// <param name="cancellationToken">Stops the wait.</param>
    /// <param name="maxBytes">The longest body taken.</param>
    public static async Task<byte[]?> ReadAsync(
        Stream stream, CancellationToken cancellationToken, int maxBytes = PipeProtocol.MaxMessageBytes)
    {
        var header = new byte[HeaderBytes];
        var read = await stream
            .ReadAtLeastAsync(header, HeaderBytes, throwOnEndOfStream: false, cancellationToken)
            .ConfigureAwait(false);
        if (read == 0)
        {
            return null;
        }
        if (read < HeaderBytes)
        {
            throw new FrameException(PipeRefusal.Malformed);
        }

        var length = BinaryPrimitives.ReadUInt32LittleEndian(header);
        if (length > maxBytes)
        {
            throw new FrameException(PipeRefusal.Oversized);
        }
        if (length == 0)
        {
            throw new FrameException(PipeRefusal.Malformed);
        }

        var body = new byte[length];
        read = await stream
            .ReadAtLeastAsync(body, body.Length, throwOnEndOfStream: false, cancellationToken)
            .ConfigureAwait(false);
        return read == body.Length ? body : throw new FrameException(PipeRefusal.Malformed);
    }

    public static async Task WriteAsync(
        Stream stream,
        ReadOnlyMemory<byte> body,
        CancellationToken cancellationToken,
        int maxBytes = PipeProtocol.MaxMessageBytes)
    {
        ArgumentOutOfRangeException.ThrowIfZero(body.Length);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(body.Length, maxBytes);
        var frame = new byte[HeaderBytes + body.Length];
        BinaryPrimitives.WriteUInt32LittleEndian(frame, (uint)body.Length);
        body.CopyTo(frame.AsMemory(HeaderBytes));
        try
        {
            await stream.WriteAsync(frame, cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            // It may hold a password.
            Array.Clear(frame);
        }
    }
}
