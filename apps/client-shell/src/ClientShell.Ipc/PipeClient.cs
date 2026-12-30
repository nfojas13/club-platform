using System.IO.Pipes;
using System.Security.Principal;
using ClientShell.Core;

namespace ClientShell.Ipc;

public sealed record PipeClientOptions
{
    // The default text of a record would show the nonce.
    public override string ToString() => PipeName;

    public string PipeName { get; init; } = PipeProtocol.DefaultPipeName;

    /// <summary>The account the service runs as. A pipe owned by any other account is not used.</summary>
    public required SecurityIdentifier ExpectedServiceAccount { get; init; }

    /// <summary>The secret of this launch, if the service started this process. Never logged.</summary>
    public string? Nonce { get; init; }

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
    public async Task<ServiceLinkState> PingAsync(CancellationToken cancellationToken = default) =>
        (await ExchangeAsync(
            new PipeRequest(PipeProtocol.Ping),
            options.Timeout,
            ServiceLinkState.Rejected,
            cancellationToken).ConfigureAwait(false)).State;

    /// <summary>One command and its answer. The answer is null unless the state is Connected.</summary>
    /// <remarks>
    /// Running out of time counts as Unavailable, so that Rejected means a service that turned this
    /// caller away.
    /// </remarks>
    public Task<(ServiceLinkState State, PipeMessage? Answer)> RequestAsync(
        PipeRequest request, TimeSpan timeout, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        return ExchangeAsync(request, timeout, ServiceLinkState.Unavailable, cancellationToken);
    }

    private async Task<(ServiceLinkState State, PipeMessage? Answer)> ExchangeAsync(
        PipeRequest request,
        TimeSpan timeout,
        ServiceLinkState whenTimedOut,
        CancellationToken cancellationToken)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        limit.CancelAfter(timeout);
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
                return (ServiceLinkState.Untrusted, null);
            }

            var message = new PipeMessage
            {
                V = PipeProtocol.Version,
                Type = request.Type,
                Id = Guid.NewGuid(),
                Nonce = options.Nonce,
                Username = request.Username,
                Password = request.Password,
                NewPassword = request.NewPassword,
                SessionId = request.SessionId,
                Code = request.Code,
            };
            var bytes = MessageCodec.Encode(message);
            try
            {
                await Framing.WriteAsync(pipe, bytes, limit.Token).ConfigureAwait(false);
            }
            finally
            {
                Array.Clear(bytes);
            }
            var body = await Framing.ReadAsync(pipe, limit.Token, PipeProtocol.MaxAnswerBytes)
                .ConfigureAwait(false);
            if (body is null)
            {
                return (ServiceLinkState.Rejected, null);
            }
            var ping = request.Type == PipeProtocol.Ping;
            return MessageCodec.TryDecode(body, out var answer, out _)
                && answer.Type == (ping ? PipeProtocol.Pong : PipeProtocol.Result)
                && answer.Id == message.Id
                && (ping || (answer.Outcome is not null && answer.View is not null))
                    ? (ServiceLinkState.Connected, answer)
                    : (ServiceLinkState.BadAnswer, null);
        }
        catch (FrameException)
        {
            return (ServiceLinkState.BadAnswer, null);
        }
        catch (UnauthorizedAccessException)
        {
            return (ServiceLinkState.Rejected, null);
        }
        catch (InvalidOperationException) when (connected)
        {
            // The service dropped the connection before the owner of the pipe could be read.
            return (ServiceLinkState.Rejected, null);
        }
        catch (Exception error) when (error is IOException or OperationCanceledException or TimeoutException)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var state = !connected ? ServiceLinkState.Unavailable
                : error is IOException ? ServiceLinkState.Rejected
                : whenTimedOut;
            return (state, null);
        }
    }
}
