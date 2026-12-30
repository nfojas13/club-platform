using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;

namespace ClientShell.Ipc;

public sealed record PipeServerOptions
{
    public string PipeName { get; init; } = PipeProtocol.DefaultPipeName;

    /// <summary>The account this server runs as. It owns the pipe and may create instances of it.</summary>
    public required SecurityIdentifier ServiceAccount { get; init; }

    /// <summary>
    /// The only account whose pings are answered: the one the UI runs as. It must be a user account
    /// (S-1-5-21-...), or, in development, the current account when the server runs as it too.
    /// </summary>
    public required SecurityIdentifier ClientAccount { get; init; }

    /// <summary>Time limit for one whole exchange, from connection to close.</summary>
    public TimeSpan ExchangeTimeout { get; init; } = TimeSpan.FromSeconds(5);

    public int MaxConnections { get; init; } = 4;

    /// <summary>
    /// Checks that the caller is the window the service started. Without it any program of the UI
    /// account is answered, which is only acceptable for a ping.
    /// </summary>
    public IPipeCallerCheck? CallerCheck { get; init; }

    /// <summary>
    /// Carries out every command but the ping. Without it, or without <see cref="CallerCheck"/>, they
    /// are all refused.
    /// </summary>
    public Func<PipeMessage, CancellationToken, Task<PipeReply>>? Handler { get; init; }

    /// <summary>Time the handler has. Signing in asks the server.</summary>
    public TimeSpan HandlerTimeout { get; init; } = TimeSpan.FromSeconds(15);
}

/// <summary>
/// The service's end of the pipe: one command and one answer per connection. All instances are created at
/// start and reused, so the name is never free while the server runs.
/// </summary>
public sealed class PipeServer : IAsyncDisposable
{
    private static readonly TimeSpan ReplaceRetryDelay = TimeSpan.FromSeconds(1);

    private readonly PipeServerOptions _options;
    private readonly Action<PipeRefusal> _onRefused;
    private readonly CancellationTokenSource _stop = new();
    private Task[] _loops = [];

    public PipeServer(PipeServerOptions options, Action<PipeRefusal>? onRefused = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(options.MaxConnections);
        if (!IsUserAccount(options.ClientAccount) && !IsOwnAccount(options))
        {
            throw new ArgumentException("The allowed UI account must be a user account, not a group.", nameof(options));
        }
        _options = options;
        _onRefused = onRefused ?? (_ => { });
    }

    /// <summary>Completes when the server stops listening; faults if it can no longer listen.</summary>
    public Task Completion { get; private set; } = Task.CompletedTask;

    /// <summary>
    /// The pipe's access list. Only the two named accounts get in, and network logons are denied.
    /// Unless the UI account is also the service account, it cannot create instances of the pipe.
    /// </summary>
    public static PipeSecurity BuildSecurity(SecurityIdentifier serviceAccount, SecurityIdentifier clientAccount)
    {
        var security = new PipeSecurity();
        security.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
        // An elevated process would otherwise make the Administrators group the owner.
        security.SetOwner(serviceAccount);
        security.AddAccessRule(new PipeAccessRule(
            new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
            PipeAccessRights.FullControl,
            AccessControlType.Deny));
        security.AddAccessRule(new PipeAccessRule(
            serviceAccount, PipeAccessRights.FullControl, AccessControlType.Allow));
        security.AddAccessRule(new PipeAccessRule(
            clientAccount, PipeClient.Rights, AccessControlType.Allow));
        return security;
    }

    /// <summary>Claims the pipe name and starts listening.</summary>
    /// <exception cref="UnauthorizedAccessException">
    /// Another process already holds the name, or this process may not set the pipe's owner.
    /// </exception>
    /// <exception cref="IOException">
    /// Another process already holds the name and allows no further instance of it.
    /// </exception>
    public void Start()
    {
        if (_loops.Length > 0)
        {
            throw new InvalidOperationException("The pipe server has already started.");
        }

        var instances = new List<NamedPipeServerStream> { Create(first: true) };
        try
        {
            while (instances.Count < _options.MaxConnections)
            {
                instances.Add(Create(first: false));
            }
        }
        catch
        {
            // Or a later try would find the name taken by this process itself.
            instances.ForEach(pipe => pipe.Dispose());
            throw;
        }
        _loops = [.. instances.Select(pipe => ListenAsync(pipe, _stop.Token))];
        Completion = Task.WhenAny(_loops).Unwrap();
    }

    public async ValueTask DisposeAsync()
    {
        await _stop.CancelAsync().ConfigureAwait(false);
        try
        {
            await Task.WhenAll(_loops).ConfigureAwait(false);
        }
        finally
        {
            _stop.Dispose();
        }
    }

    private NamedPipeServerStream Create(bool first) => NamedPipeServerStreamAcl.Create(
        _options.PipeName,
        PipeDirection.InOut,
        // No limit here: the number of loops bounds the connections, and a broken instance must be
        // replaceable before it is closed, also when several break at once.
        NamedPipeServerStream.MaxAllowedServerInstances,
        PipeTransmissionMode.Byte,
        first ? PipeOptions.Asynchronous | PipeOptions.FirstPipeInstance : PipeOptions.Asynchronous,
        inBufferSize: PipeProtocol.MaxMessageBytes,
        outBufferSize: PipeProtocol.MaxAnswerBytes,
        BuildSecurity(_options.ServiceAccount, _options.ClientAccount));

    private async Task ListenAsync(NamedPipeServerStream pipe, CancellationToken stop)
    {
        // Leaves the caller's thread, so that Start returns at once.
        await Task.Yield();
        try
        {
            while (!stop.IsCancellationRequested)
            {
                try
                {
                    await pipe.WaitForConnectionAsync(stop).ConfigureAwait(false);
                    await ServeAsync(pipe, stop).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (stop.IsCancellationRequested)
                {
                    break;
                }
                catch (FrameException error)
                {
                    _onRefused(error.Refusal);
                }
                catch (OperationCanceledException)
                {
                    _onRefused(PipeRefusal.TimedOut);
                }
                catch (IOException)
                {
                    _onRefused(PipeRefusal.Disconnected);
                }
#pragma warning disable CA1031 // One bad client must never end the listener.
                catch (Exception)
                {
                    _onRefused(PipeRefusal.Failed);
                }
#pragma warning restore CA1031

                pipe = await ResetAsync(pipe, stop).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested)
        {
            // Stopped while waiting to replace a broken instance.
        }
        finally
        {
            await pipe.DisposeAsync().ConfigureAwait(false);
        }
    }

    /// <returns>An instance that is ready for the next client.</returns>
    private async Task<NamedPipeServerStream> ResetAsync(NamedPipeServerStream pipe, CancellationToken stop)
    {
        try
        {
            pipe.Disconnect();
            return pipe;
        }
        catch (Exception error) when (error is InvalidOperationException or IOException)
        {
            // For example a client that left before the connection was accepted.
        }

        while (true)
        {
            try
            {
                // The broken instance is closed only afterwards, so the name stays taken.
                var replacement = Create(first: false);
                await pipe.DisposeAsync().ConfigureAwait(false);
                return replacement;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                _onRefused(PipeRefusal.Failed);
            }
            await Task.Delay(ReplaceRetryDelay, stop).ConfigureAwait(false);
        }
    }

    private static bool IsUserAccount(SecurityIdentifier account) =>
        account.Value.Split('-') is ["S", "1", "5", "21", _, _, _, var last]
        && uint.TryParse(last, out var id)
        // Below 1000 are the built-in accounts and groups of a machine or domain; these four are accounts.
        && (id >= 1000 || id is 500 or 501 or 503 or 504);

    private static bool IsOwnAccount(PipeServerOptions options)
    {
        using var identity = WindowsIdentity.GetCurrent();
        return identity.User is { } current
            && options.ClientAccount.Equals(options.ServiceAccount)
            && options.ClientAccount.Equals(current);
    }

    private async Task ServeAsync(NamedPipeServerStream pipe, CancellationToken stop)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop);
        limit.CancelAfter(_options.ExchangeTimeout);

        if (_options.CallerCheck?.CheckConnection(pipe) is { } stranger)
        {
            _onRefused(stranger);
            return;
        }
        var body = await Framing.ReadAsync(pipe, limit.Token).ConfigureAwait(false);
        if (body is null)
        {
            _onRefused(PipeRefusal.Disconnected);
            return;
        }
        // Windows only tells who the caller is after something has been read from the pipe.
        if (CallerOf(pipe) is not { } caller || !_options.ClientAccount.Equals(caller))
        {
            _onRefused(PipeRefusal.OtherUser);
            return;
        }
        var decoded = MessageCodec.TryDecode(body, out var message, out var refusal);
        Array.Clear(body);
        if (!decoded || message is null)
        {
            _onRefused(refusal);
            return;
        }
        if (!PipeProtocol.Commands.Contains(message.Type))
        {
            _onRefused(PipeRefusal.UnknownType);
            return;
        }
        if (_options.CallerCheck?.Check(pipe, message.Nonce) is { } rejected)
        {
            _onRefused(rejected);
            return;
        }

        if (!message.IsWellFormedRequest())
        {
            _onRefused(PipeRefusal.Malformed);
            return;
        }

        PipeMessage answer;
        if (message.Type == PipeProtocol.Ping)
        {
            answer = message with { Type = PipeProtocol.Pong, Nonce = null };
        }
        else
        {
            // Without a caller check any program of the account would get these.
            if (_options.CallerCheck is null || _options.Handler is not { } handler)
            {
                _onRefused(PipeRefusal.NotTheWindow);
                return;
            }
            using var working = CancellationTokenSource.CreateLinkedTokenSource(stop);
            working.CancelAfter(_options.HandlerTimeout);
            var reply = await handler(message, working.Token).ConfigureAwait(false);
            answer = new PipeMessage
            {
                V = PipeProtocol.Version,
                Type = PipeProtocol.Result,
                Id = message.Id,
                Outcome = reply.Outcome,
                View = reply.View,
            };
            // The time for writing and for the client to close starts now.
            limit.CancelAfter(Timeout.InfiniteTimeSpan);
        }
        using var writing = CancellationTokenSource.CreateLinkedTokenSource(stop);
        writing.CancelAfter(_options.ExchangeTimeout);
        await Framing
            .WriteAsync(pipe, MessageCodec.Encode(answer), writing.Token, PipeProtocol.MaxAnswerBytes)
            .ConfigureAwait(false);

        // Disconnecting throws away unread data, so wait for the client to close first.
        try
        {
            _ = await pipe.ReadAsync(new byte[1], writing.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!stop.IsCancellationRequested)
        {
            _onRefused(PipeRefusal.TimedOut);
        }
    }

    private static SecurityIdentifier? CallerOf(NamedPipeServerStream pipe)
    {
        SecurityIdentifier? caller = null;
        pipe.RunAsClient(() =>
        {
            using var identity = WindowsIdentity.GetCurrent(TokenAccessLevels.Query);
            caller = identity.User;
        });
        return caller;
    }
}
