using System.Net;
using System.Net.WebSockets;
using System.Text.Json;
using Club.Contracts;

namespace Club.WindowsShared;

/// <summary>Why the server refuses this PC.</summary>
public enum DeviceRefusal
{
    Blocked,
    Removed,
    OtherBranch,
    ClientTooOld,
}

/// <summary>
/// What a <see cref="DeviceConnection"/> tells the program. Calls come one at a time, except
/// <see cref="Warning"/>, which can come from another thread.
/// </summary>
public interface IHostListener
{
    /// <summary>The server accepted this PC's socket.</summary>
    void Connected();

    /// <summary>Any message from the server, known or not.</summary>
    void Contact();

    void Configured(HostConfigData config);

    void SeatChanged(HostSeatStateData state);

    void CommandReceived(HostCommandData command);

    void Disconnected();

    void Refused(DeviceRefusal reason);

    /// <summary>Text for the log. It never holds a key, token or password.</summary>
    void Warning(string message);
}

/// <param name="MacAddress">Null when the connection is not carried by an adapter with a usable address.</param>
/// <param name="BootId">New at every start of the program, the same until it ends (ADR 0024).</param>
/// <param name="ClientVersion">major.minor.patch.</param>
/// <param name="ComputerName">Sent only when the contract allows it.</param>
public sealed record DeviceOptions(Func<IPAddress, string?> MacAddress, Guid BootId, string ClientVersion, string? ComputerName);

/// <summary>
/// This PC's connection to the server: finds it, says hello, gets a token, holds the host socket and
/// starts again when anything ends. Everything is in memory; a restart of the program starts from
/// nothing.
/// </summary>
public sealed class DeviceConnection : IDisposable
{
    private static readonly TimeSpan LongestWait = TimeSpan.FromSeconds(30);

    // A PC that rebooted quickly is refused until the server drops the old socket, about 30 s.
    private static readonly TimeSpan LongestDuplicateWait = TimeSpan.FromSeconds(10);

    // An idle API connection may have been closed by the server; a new one is checked again.
    private static readonly TimeSpan ReuseApiConnectionFor = TimeSpan.FromSeconds(20);

    private readonly ServerFinder _finder;
    private readonly DeviceOptions _options;
    private readonly IHostListener _listener;
    private readonly HostLogBuffer _log;
    private readonly TimeProvider _time;
    private readonly Func<TimeSpan, CancellationToken, Task> _delay;
    private readonly Backoff _backoff = new(TimeSpan.FromSeconds(1), LongestWait);
    private readonly SemaphoreSlim _api = new(1, 1);
    private readonly SemaphoreSlim _sending = new(1, 1);

    private volatile Session? _session;
    private VerifiedConnection? _apiConnection;
    private long _apiUsed;

    public DeviceConnection(
        ServerFinder finder, DeviceOptions options, IHostListener listener, HostLogBuffer log, TimeProvider time)
        : this(finder, options, listener, log, time, (wait, token) => Task.Delay(wait, time, token))
    {
    }

    internal DeviceConnection(
        ServerFinder finder,
        DeviceOptions options,
        IHostListener listener,
        HostLogBuffer log,
        TimeProvider time,
        Func<TimeSpan, CancellationToken, Task> delay)
    {
        _finder = finder;
        _options = options;
        _listener = listener;
        _log = log;
        _time = time;
        _delay = delay;
    }

    /// <summary>How often the server is pinged; the server's own figure replaces it.</summary>
    internal TimeSpan? HeartbeatOverride { get; init; }

    /// <summary>Connects and reconnects until cancelled.</summary>
    public async Task RunAsync(CancellationToken cancellationToken)
    {
        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                var wait = await ConnectOnceAsync(cancellationToken).ConfigureAwait(false);
                await _delay(wait, cancellationToken).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
        }
    }

    /// <summary>
    /// A device route such as client/logout, on a connection checked like the first, with the current
    /// token. It is not repeated: the caller decides.
    /// </summary>
    /// <exception cref="ServerRefusedException">The server said no.</exception>
    /// <exception cref="HttpRequestException">There is no server.</exception>
    public async Task<T> CallAsync<T>(HttpMethod method, string path, object? body, CancellationToken cancellationToken)
    {
        await _api.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            // Read only now: the socket may have been lost or replaced while this waited.
            var session = _session ?? throw new HttpRequestException("Not connected to the server.");
            var connection = await ApiConnectionAsync(session, cancellationToken).ConfigureAwait(false);
            var answer = await connection.SendAsync<T>(method, path, body, session.Token, cancellationToken)
                .ConfigureAwait(false);
            _apiUsed = _time.GetTimestamp();
            return answer;
        }
        catch (Exception error) when (error is not (ServerRefusedException or HttpRequestException))
        {
            DropApiConnection();
            if (error is ServerRejectedException or IOException
                || (error is OperationCanceledException && !cancellationToken.IsCancellationRequested))
            {
                throw new HttpRequestException("The server could not be reached.", error);
            }
            throw;
        }
        catch (HttpRequestException)
        {
            DropApiConnection();
            throw;
        }
        finally
        {
            _api.Release();
        }
    }

    /// <summary>
    /// Says on the host socket what became of a command. It is sent once: without an accepted socket, or
    /// when sending fails, the result is lost and nothing is thrown.
    /// </summary>
    public async Task SendCommandResultAsync(Guid commandId, CommandOutcome outcome)
    {
        if (_session is not { } session)
        {
            return;
        }
        try
        {
            // A socket that takes nothing is dropped by this, and connected again.
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await SendAsync(
                session,
                new HostCommandResultRequest { Type = "command_result", CommandId = commandId, Outcome = outcome },
                limit.Token).ConfigureAwait(false);
        }
        catch (Exception error) when (error is WebSocketException or IOException or OperationCanceledException
            or ObjectDisposedException or InvalidOperationException)
        {
            _listener.Warning($"The result of a command could not be sent ({error.GetType().Name}).");
        }
    }

    public void Dispose()
    {
        DropApiConnection();
        _api.Dispose();
        _sending.Dispose();
    }

    /// <returns>How long to wait before the next try.</returns>
    private async Task<TimeSpan> ConnectOnceAsync(CancellationToken cancellationToken)
    {
        VerifiedConnection? connection = null;
        try
        {
            var search = await _finder.FindAsync(cancellationToken).ConfigureAwait(false);
            connection = search.Connection;
            if (connection is null)
            {
                _listener.Warning(Describe(search.Rejections));
                return _backoff.Next();
            }

            // Chosen again for every connection: a PC may have several adapters.
            var mac = _options.MacAddress(connection.LocalAddress);
            if (mac is null)
            {
                _listener.Warning("The adapter carrying the connection has no usable MAC address.");
                return _backoff.Next();
            }

            await connection.HelloAsync(mac, _options.ClientVersion, _options.ComputerName, cancellationToken)
                .ConfigureAwait(false);
            var token = await connection
                .CreateTokenAsync(mac, _options.BootId, _options.ClientVersion, cancellationToken)
                .ConfigureAwait(false);
            var socket = await connection.OpenHostSocketAsync(cancellationToken).ConfigureAwait(false);
            using (socket)
            {
                return await HoldAsync(new Session(connection.Server, mac, socket, token, _time.GetTimestamp()), cancellationToken)
                    .ConfigureAwait(false);
            }
        }
        catch (ServerRefusedException error)
        {
            return Refused(error.Code);
        }
        catch (Exception error) when (!cancellationToken.IsCancellationRequested)
        {
            // Only the kind of failure: a message could repeat something that was sent.
            _listener.Warning($"The connection to the server failed ({error.GetType().Name}).");
            return _backoff.Next();
        }
        finally
        {
            connection?.Dispose();
        }
    }

    private async Task<TimeSpan> HoldAsync(Session session, CancellationToken cancellationToken)
    {
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var heartbeats = Task.CompletedTask;
        var renewals = Task.CompletedTask;
        var authenticated = 0L;
        string? errorCode = null;
        try
        {
            await AuthenticateAsync(session, stop.Token).ConfigureAwait(false);
            var buffer = new byte[DeviceProtocol.MaxMessageBytes];
            // From the upgrade to the first accepted authenticate the server allows 5 s.
            var silence = TimeSpan.FromSeconds(10);
            while (true)
            {
                using var quiet = CancellationTokenSource.CreateLinkedTokenSource(stop.Token);
                quiet.CancelAfter(silence);
                var envelope = await ReceiveAsync(session.Socket, buffer, quiet.Token).ConfigureAwait(false);
                if (envelope is null)
                {
                    break;
                }

                if (envelope.IsKnown && envelope.Type == EventTypes.ConnectionError)
                {
                    errorCode = Data<ConnectionErrorData>(envelope)?.Code;
                }
                else if (envelope.IsKnown && envelope.Type == EventTypes.HostAuthenticated
                    && Data<HostAuthenticatedData>(envelope) is { } accepted)
                {
                    var interval = HeartbeatOverride
                        ?? TimeSpan.FromSeconds(Math.Clamp(accepted.HeartbeatIntervalSeconds, 1, 60));
                    silence = TimeSpan.FromSeconds(Math.Max(30, interval.TotalSeconds * 3));
                    if (authenticated == 0)
                    {
                        authenticated = _time.GetTimestamp();
                        _session = session;
                        _listener.Connected();
                        heartbeats = KeepAliveAsync(session, interval, stop.Token);
                        // Its own task: a slow token request must not stop the heartbeats.
                        renewals = RenewAsync(session, interval, stop.Token);
                    }
                }

                // Nothing counts as the server before it has accepted the token.
                if (authenticated != 0)
                {
                    _listener.Contact();
                    Dispatch(envelope);
                }
            }
        }
        catch (Exception error) when (error is WebSocketException or IOException or OperationCanceledException
            or ObjectDisposedException)
        {
            cancellationToken.ThrowIfCancellationRequested();
        }
        finally
        {
            _session = null;
            await stop.CancelAsync().ConfigureAwait(false);
            await Task.WhenAll(heartbeats, renewals).ConfigureAwait(false);
            await _api.WaitAsync(CancellationToken.None).ConfigureAwait(false);
            DropApiConnection();
            _api.Release();
            if (authenticated != 0)
            {
                _listener.Disconnected();
            }
        }

        // Only a connection that lasted starts the waits from the beginning again.
        if (authenticated != 0 && _time.GetElapsedTime(authenticated) >= LongestWait)
        {
            _backoff.Reset();
        }
        return Closed((int?)session.Socket.CloseStatus, errorCode);
    }

    private TimeSpan Closed(int? close, string? code) => close switch
    {
        DeviceProtocol.CloseDuplicateDevice => Refused("duplicate_device"),
        DeviceProtocol.CloseClientTooOld => Refused("client_too_old"),
        DeviceProtocol.CloseDeviceRefused => Refused(code ?? "device_blocked"),
        _ => code is "duplicate_device" or "device_blocked" or "device_removed" or "client_too_old"
            ? Refused(code)
            : _backoff.Next(),
    };

    private TimeSpan Refused(string code)
    {
        DeviceRefusal? reason = code switch
        {
            "device_blocked" => DeviceRefusal.Blocked,
            "device_removed" => DeviceRefusal.Removed,
            "device_other_branch" => DeviceRefusal.OtherBranch,
            "client_too_old" => DeviceRefusal.ClientTooOld,
            _ => null,
        };
        if (reason is { } refused)
        {
            _listener.Refused(refused);
            // Only staff can change this, so there is no hurry to ask again.
            return _backoff.Next();
        }
        _listener.Warning($"The server refused this PC for now ({Named(code)}).");
        return _backoff.Next(code == "duplicate_device" ? LongestDuplicateWait : null);
    }

    // The code is the server's text: only something shaped like a problem code goes to the log.
    private static string Named(string code) =>
        code.Length is > 0 and <= 40 && code.All(c => char.IsAsciiLetterLower(c) || c == '_') ? code : "no code";

    /// <summary>Heartbeats and buffered warnings.</summary>
    private async Task KeepAliveAsync(Session session, TimeSpan interval, CancellationToken cancellationToken)
    {
        try
        {
            while (true)
            {
                await SendAsync(
                    session,
                    new HostHeartbeatRequest
                    {
                        Type = "heartbeat",
                        BootId = _options.BootId,
                        ClientVersion = _options.ClientVersion,
                        ComputerName = _options.ComputerName,
                    },
                    cancellationToken).ConfigureAwait(false);
                var batch = _log.Peek();
                if (batch.Entries.Count > 0)
                {
                    await SendAsync(session, new HostLogRequest { Type = "log", Entries = [.. batch.Entries] }, cancellationToken)
                        .ConfigureAwait(false);
                    // Only now: what could not be sent goes with the next connection.
                    _log.Remove(batch);
                }
                await Task.Delay(interval, _time, cancellationToken).ConfigureAwait(false);
            }
        }
        catch (Exception error) when (error is WebSocketException or IOException or OperationCanceledException
            or ObjectDisposedException or InvalidOperationException)
        {
            // The receive side notices the same and starts again.
        }
    }

    /// <summary>A new token before the old one runs out.</summary>
    private async Task RenewAsync(Session session, TimeSpan retryAfter, CancellationToken cancellationToken)
    {
        try
        {
            while (true)
            {
                var due = session.RenewAfter - _time.GetElapsedTime(session.TokenReceivedAt);
                await Task.Delay(due > retryAfter ? due : retryAfter, _time, cancellationToken).ConfigureAwait(false);
                if (_time.GetElapsedTime(session.TokenReceivedAt) >= session.RenewAfter)
                {
                    await RenewTokenAsync(session, cancellationToken).ConfigureAwait(false);
                }
            }
        }
        catch (Exception error) when (error is WebSocketException or IOException or OperationCanceledException
            or ObjectDisposedException or InvalidOperationException)
        {
            // The receive side notices the same and starts again.
        }
    }

    private async Task RenewTokenAsync(Session session, CancellationToken cancellationToken)
    {
        await _api.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            var connection = await ApiConnectionAsync(session, cancellationToken).ConfigureAwait(false);
            session.Use(
                await connection
                    .CreateTokenAsync(session.Mac, _options.BootId, _options.ClientVersion, cancellationToken)
                    .ConfigureAwait(false),
                _time.GetTimestamp());
            _apiUsed = _time.GetTimestamp();
        }
        catch (Exception error) when (!cancellationToken.IsCancellationRequested)
        {
            // Tried again shortly. When the old token runs out the server closes.
            var why = error is ServerRefusedException refused ? Named(refused.Code) : error.GetType().Name;
            _listener.Warning($"The token could not be renewed ({why}).");
            DropApiConnection();
            return;
        }
        finally
        {
            _api.Release();
        }
        await AuthenticateAsync(session, cancellationToken).ConfigureAwait(false);
    }

    // Callers hold _api.
    private async Task<VerifiedConnection> ApiConnectionAsync(Session session, CancellationToken cancellationToken)
    {
        if (_apiConnection is not null && _apiConnection.Server.Equals(session.Server)
            && _time.GetElapsedTime(_apiUsed) < ReuseApiConnectionFor)
        {
            return _apiConnection;
        }
        DropApiConnection();
        var connection = await _finder.OpenAsync(session.Server, cancellationToken).ConfigureAwait(false);
        // The server knows this PC by the adapter of its socket.
        if (_options.MacAddress(connection.LocalAddress) != session.Mac)
        {
            connection.Dispose();
            session.Socket.Abort();
            throw new IOException("The network adapter changed.");
        }
        _apiUsed = _time.GetTimestamp();
        return _apiConnection = connection;
    }

    private void DropApiConnection()
    {
        _apiConnection?.Dispose();
        _apiConnection = null;
    }

    private Task AuthenticateAsync(Session session, CancellationToken cancellationToken) => SendAsync(
        session,
        new HostAuthenticateRequest
        {
            Type = "authenticate",
            AccessToken = session.Token,
            BootId = _options.BootId,
            ClientVersion = _options.ClientVersion,
        },
        cancellationToken);

    private async Task SendAsync<T>(Session session, T message, CancellationToken cancellationToken)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(message, ContractJson.Options);
        await _sending.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            await session.Socket.SendAsync(bytes, WebSocketMessageType.Text, endOfMessage: true, cancellationToken)
                .ConfigureAwait(false);
        }
        finally
        {
            _sending.Release();
        }
    }

    /// <returns>The next event, or null when the server closes or sends something too long.</returns>
    private static async Task<EventEnvelope?> ReceiveAsync(
        WebSocket socket, byte[] buffer, CancellationToken cancellationToken)
    {
        while (true)
        {
            var length = 0;
            ValueWebSocketReceiveResult result;
            do
            {
                if (length == buffer.Length)
                {
                    return null;
                }
                result = await socket.ReceiveAsync(buffer.AsMemory(length), cancellationToken).ConfigureAwait(false);
                if (result.MessageType == WebSocketMessageType.Close)
                {
                    return null;
                }
                length += result.Count;
            }
            while (!result.EndOfMessage);

            try
            {
                if (JsonSerializer.Deserialize<EventEnvelope>(buffer.AsSpan(0, length), ContractJson.Options) is { } envelope)
                {
                    return envelope;
                }
            }
            catch (Exception error) when (error is JsonException or InvalidOperationException)
            {
                // Not an event: skip it.
            }
        }
    }

    private void Dispatch(EventEnvelope envelope)
    {
        if (!envelope.IsKnown)
        {
            return;
        }
        switch (envelope.Type)
        {
            case EventTypes.HostConfig when Data<HostConfigData>(envelope) is { } config:
                _listener.Configured(config);
                break;
            case EventTypes.HostSeatState when Data<HostSeatStateData>(envelope) is { } state:
                _listener.SeatChanged(state);
                break;
            case EventTypes.HostCommand when Data<HostCommandData>(envelope) is { } command:
                _listener.CommandReceived(command);
                break;
        }
    }

    private T? Data<T>(EventEnvelope envelope)
        where T : class
    {
        try
        {
            return envelope.Data.Deserialize<T>(ContractJson.Options);
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        {
            _listener.Warning($"A {envelope.Type} message could not be read.");
            return null;
        }
    }

    private static string Describe(IReadOnlyList<ServerRejection> rejections) => rejections switch
    {
        _ when rejections.Contains(ServerRejection.SetupKeyRefused) =>
            "The server does not accept the setup code of this image.",
        _ when rejections.Contains(ServerRejection.Certificate) =>
            "A server answered with a certificate that is not valid for the name in the setup code.",
        _ when rejections.Contains(ServerRejection.Proof) =>
            "A server answered but did not prove that it knows the setup key.",
        _ => "The server was not found.",
    };

    /// <summary>One accepted socket and its token, in memory only.</summary>
    private sealed class Session(
        IPEndPoint server, string mac, WebSocket socket, DeviceTokenResponse token, long tokenReceivedAt)
    {
        private volatile string _token = token.AccessToken;

        public IPEndPoint Server { get; } = server;

        public string Mac { get; } = mac;

        public WebSocket Socket { get; } = socket;

        public string Token => _token;

        public long TokenReceivedAt { get; private set; } = tokenReceivedAt;

        // From expiresInSeconds, never from the expiry time: the PC clock may be wrong.
        public TimeSpan RenewAfter { get; private set; } = Renewal(token.ExpiresInSeconds);

        public void Use(DeviceTokenResponse next, long receivedAt)
        {
            _token = next.AccessToken;
            TokenReceivedAt = receivedAt;
            RenewAfter = Renewal(next.ExpiresInSeconds);
        }

        private static TimeSpan Renewal(int expiresInSeconds) =>
            TimeSpan.FromSeconds(Math.Clamp(expiresInSeconds, 0, 600) * 0.6);
    }
}
