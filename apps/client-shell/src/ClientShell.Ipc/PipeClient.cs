using System.IO.Pipes;
using System.Security.Principal;
using ClientShell.Core;

namespace ClientShell.Ipc;

public sealed record PipeClientOptions
{
    public string PipeName { get; init; } = PipeProtocol.DefaultPipeName;

    /// <summary>The account the service runs as. A pipe owned by any other account is not used.</summary>
    public required SecurityIdentifier ExpectedServiceAccount { get; init; }

    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(2);
}

/// <summary>The UI's end of the pipe.</summary>
public sealed class PipeClient(PipeClientOptions options)
{
    /// <summary>What the UI account is allowed on the pipe. It leaves out creating instances.</summary>
    internal const PipeAccessRights Rights =
        PipeAccessRights.ReadData
        | PipeAccessRights.WriteData
        | PipeAccessRights.ReadAttributes
        | PipeAccessRights.WriteAttributes
        | PipeAccessRights.ReadPermissions
        | PipeAccessRights.Synchronize;

    /// <summary>Opens a connection, sends one ping and waits for the pong.</summary>
    public async Task<ServiceLinkState> PingAsync(CancellationToken cancellationToken = default)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        limit.CancelAfter(options.Timeout);
        var connected = false;
        try
        {
            // Identification: the server can learn who is calling but cannot act as this user.
            await using var pipe = new NamedPipeClientStream(
                ".",
                options.PipeName,
                Rights,
                PipeOptions.Asynchronous,
                TokenImpersonationLevel.Identification,
                HandleInheritability.None);
            await pipe.ConnectAsync(limit.Token).ConfigureAwait(false);
            connected = true;

            var owner = pipe.GetAccessControl().GetOwner(typeof(SecurityIdentifier));
            if (!options.ExpectedServiceAccount.Equals(owner))
            {
                return ServiceLinkState.Untrusted;
            }

            var ping = new PipeMessage { V = PipeProtocol.Version, Type = PipeProtocol.Ping, Id = Guid.NewGuid() };
            await Framing.WriteAsync(pipe, MessageCodec.Encode(ping), limit.Token).ConfigureAwait(false);
            var body = await Framing.ReadAsync(pipe, limit.Token).ConfigureAwait(false);
            if (body is null)
            {
                return ServiceLinkState.Rejected;
            }
            return MessageCodec.TryDecode(body, out var answer, out _)
                && answer.Type == PipeProtocol.Pong
                && answer.Id == ping.Id
                    ? ServiceLinkState.Connected
                    : ServiceLinkState.BadAnswer;
        }
        catch (FrameException)
        {
            return ServiceLinkState.BadAnswer;
        }
        catch (UnauthorizedAccessException)
        {
            return ServiceLinkState.Rejected;
        }
        catch (Exception error) when (error is IOException or OperationCanceledException or TimeoutException)
        {
            cancellationToken.ThrowIfCancellationRequested();
            return connected ? ServiceLinkState.Rejected : ServiceLinkState.Unavailable;
        }
    }
}
