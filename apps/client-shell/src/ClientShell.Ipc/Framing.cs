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
    public static async Task<byte[]?> ReadAsync(Stream stream, CancellationToken cancellationToken)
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
        if (length > PipeProtocol.MaxMessageBytes)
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

    public static async Task WriteAsync(Stream stream, ReadOnlyMemory<byte> body, CancellationToken cancellationToken)
    {
        ArgumentOutOfRangeException.ThrowIfZero(body.Length);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(body.Length, PipeProtocol.MaxMessageBytes);
        var frame = new byte[HeaderBytes + body.Length];
        BinaryPrimitives.WriteUInt32LittleEndian(frame, (uint)body.Length);
        body.CopyTo(frame.AsMemory(HeaderBytes));
        await stream.WriteAsync(frame, cancellationToken).ConfigureAwait(false);
    }
}
