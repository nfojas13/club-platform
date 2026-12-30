using System.Net;
using System.Net.Http.Json;
using System.Net.Security;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Club.Contracts;

namespace Club.WindowsShared;

/// <summary>Why a candidate address was not accepted as the server.</summary>
public enum ServerRejection
{
    Unreachable,

    /// <summary>The certificate is not trusted or is not for the name in the setup code.</summary>
    Certificate,

    /// <summary>The server does not know this setup key: unknown here or revoked.</summary>
    SetupKeyRefused,

    /// <summary>The answer did not prove knowledge of the key, or was not an answer at all.</summary>
    Proof,
}

public sealed class ServerRejectedException : Exception
{
    public ServerRejectedException()
        : this(ServerRejection.Unreachable)
    {
    }

    public ServerRejectedException(string message)
        : base(message)
    {
    }

    public ServerRejectedException(string message, Exception inner)
        : base(message, inner)
    {
    }

    public ServerRejectedException(ServerRejection reason)
        : base($"The server was not accepted: {reason}.") => Reason = reason;

    public ServerRejection Reason { get; }
}

/// <summary>A device call the server answered with something other than success.</summary>
public sealed class ServerRefusedException : Exception
{
    public ServerRefusedException()
        : this(0, "")
    {
    }

    public ServerRefusedException(string message)
        : base(message) => Code = "";

    public ServerRefusedException(string message, Exception inner)
        : base(message, inner) => Code = "";

    public ServerRefusedException(int status, string code)
        : base($"The server answered {status} {code}.")
    {
        Status = status;
        Code = code;
    }

    public int Status { get; }

    /// <summary>The codes of the invalid fields, for example password_too_weak.</summary>
    public IReadOnlyList<string> FieldCodes { get; init; } = [];

    /// <summary>The problem code of the contract, for example device_blocked. Empty if there was none.</summary>
    public string Code { get; }
}

/// <summary>
/// One TCP connection to a server that showed a certificate for the name in the setup code and then
/// proved on that same connection that it knows the setup key. It never opens a second one, so
/// nothing sent through it can reach an endpoint that was not checked; to go on after it closes,
/// connect again, which checks again. It follows no redirect and uses no proxy.
/// </summary>
public sealed class VerifiedConnection : IDisposable
{
    private const int MaxResponseBytes = 64 * 1024;

    private static readonly TimeSpan CallTimeout = TimeSpan.FromSeconds(5);

    private readonly SetupCode _code;
    private readonly HttpClient _http;
    private int _connections;
    private IPAddress? _localAddress;

    private VerifiedConnection(SetupCode code, IPEndPoint server, X509ChainPolicy? trust)
    {
        _code = code;
        Server = server;
        var handler = new SocketsHttpHandler
        {
            UseProxy = false,
            AllowAutoRedirect = false,
            UseCookies = false,
            MaxConnectionsPerServer = 1,
            ConnectTimeout = CallTimeout,
            PooledConnectionIdleTimeout = Timeout.InfiniteTimeSpan,
            PooledConnectionLifetime = Timeout.InfiniteTimeSpan,
            ConnectCallback = ConnectOnce,
            // No validation callback, ever: Windows decides whether the certificate is good.
            SslOptions = new SslClientAuthenticationOptions { CertificateChainPolicy = trust },
        };
        _http = new HttpClient(handler)
        {
            Timeout = Timeout.InfiniteTimeSpan,
            MaxResponseContentBufferSize = MaxResponseBytes,
        };
    }

    public IPEndPoint Server { get; }

    /// <summary>This computer's end of the connection.</summary>
    public IPAddress LocalAddress => _localAddress ?? throw new InvalidOperationException("Not connected.");

    /// <param name="code">The setup code of the image.</param>
    /// <param name="server">The address to try. The name checked is always the one in the code.</param>
    /// <param name="trust">Only for tests, which have their own authority. Null uses the Windows store.</param>
    /// <param name="cancellationToken">Gives up.</param>
    /// <exception cref="ServerRejectedException">The address is not the server.</exception>
    internal static async Task<VerifiedConnection> OpenAsync(
        SetupCode code, IPEndPoint server, X509ChainPolicy? trust, CancellationToken cancellationToken)
    {
        var connection = new VerifiedConnection(code, server, trust);
        try
        {
            await connection.CheckProofAsync(cancellationToken).ConfigureAwait(false);
            return connection;
        }
        catch
        {
            connection.Dispose();
            throw;
        }
    }

    public Task<DeviceIdentity> HelloAsync(
        string macAddress, string clientVersion, string? computerName, CancellationToken cancellationToken) =>
        SendAsync<DeviceIdentity>(
            HttpMethod.Post,
            "devices/hello",
            new DeviceHelloRequest
            {
                SetupKey = _code.Key,
                MacAddress = macAddress,
                ClientVersion = clientVersion,
                ComputerName = computerName,
            },
            token: null,
            cancellationToken);

    public Task<DeviceTokenResponse> CreateTokenAsync(
        string macAddress, Guid bootId, string clientVersion, CancellationToken cancellationToken) =>
        SendAsync<DeviceTokenResponse>(
            HttpMethod.Post,
            "devices/token",
            new DeviceTokenRequest
            {
                SetupKey = _code.Key,
                MacAddress = macAddress,
                BootId = bootId,
                ClientVersion = clientVersion,
            },
            token: null,
            cancellationToken);

    /// <summary>A device route, such as /client/login, with the PC's token.</summary>
    /// <param name="method">The HTTP method.</param>
    /// <param name="path">The path below /api/v1/, without a leading slash.</param>
    /// <param name="body">A contract type, or null.</param>
    /// <param name="token">The device token, or null.</param>
    /// <param name="cancellationToken">Gives up.</param>
    /// <returns>The answer, or default for 204.</returns>
    internal async Task<T> SendAsync<T>(
        HttpMethod method, string path, object? body, string? token, CancellationToken cancellationToken)
    {
        using var limit = Limit(cancellationToken);
        using var request = new HttpRequestMessage(method, Address("https", "api/v1/" + path));
        if (body is not null)
        {
            // Buffered, so that the request carries its length.
            request.Content = JsonContent.Create(body, body.GetType(), options: ContractJson.Options);
            await request.Content.LoadIntoBufferAsync(limit.Token).ConfigureAwait(false);
        }
        if (token is not null)
        {
            request.Headers.Authorization = new("Bearer", token);
        }
        using var response = await _http.SendAsync(request, limit.Token).ConfigureAwait(false);
        var bytes = await response.Content.ReadAsByteArrayAsync(limit.Token).ConfigureAwait(false);
        var status = (int)response.StatusCode;
        if (!response.IsSuccessStatusCode)
        {
            var problem = Read<Problem>(bytes);
            throw new ServerRefusedException(status, problem?.Code ?? "")
            {
                FieldCodes = [.. problem?.Errors?.Select(field => field.Code) ?? []],
            };
        }
        if (status == 204)
        {
            return default!;
        }
        return Read<T>(bytes) ?? throw new ServerRefusedException(status, "");
    }

    /// <summary>Upgrades this very connection to the host socket.</summary>
    internal async Task<WebSocket> OpenHostSocketAsync(CancellationToken cancellationToken)
    {
        using var limit = Limit(cancellationToken);
        var socket = new ClientWebSocket();
        try
        {
            await socket.ConnectAsync(Address("wss", DeviceProtocol.HostSocketPath.TrimStart('/')), _http, limit.Token)
                .ConfigureAwait(false);
            return socket;
        }
        catch
        {
            socket.Dispose();
            throw;
        }
    }

    public void Dispose() => _http.Dispose();

    private async Task CheckProofAsync(CancellationToken cancellationToken)
    {
        var nonce = SetupCode.NewNonce();
        ServerProof answer;
        try
        {
            answer = await SendAsync<ServerProof>(
                HttpMethod.Get,
                $"devices/proof?keyId={_code.KeyId}&nonce={nonce}",
                body: null,
                token: null,
                cancellationToken).ConfigureAwait(false);
        }
        catch (ServerRefusedException error)
        {
            throw new ServerRejectedException(error switch
            {
                { Status: 401, Code: "setup_key_invalid" } => ServerRejection.SetupKeyRefused,
                // Busy or starting: nothing is wrong with the server, so try again later.
                { Status: 429 or 502 or 503 or 504 } => ServerRejection.Unreachable,
                _ => ServerRejection.Proof,
            });
        }
        catch (HttpRequestException error)
        {
            throw new ServerRejectedException(
                error.HttpRequestError == HttpRequestError.SecureConnectionError
                    || error.InnerException is AuthenticationException
                    ? ServerRejection.Certificate
                    : ServerRejection.Unreachable);
        }
        catch (Exception error) when (error is IOException or OperationCanceledException)
        {
            cancellationToken.ThrowIfCancellationRequested();
            throw new ServerRejectedException(ServerRejection.Unreachable);
        }
        // 204 and the like give no answer at all.
        if (answer?.Proof is not { } proof || !_code.IsProof(nonce, proof))
        {
            throw new ServerRejectedException(ServerRejection.Proof);
        }
    }

    private async ValueTask<Stream> ConnectOnce(SocketsHttpConnectionContext context, CancellationToken cancellationToken)
    {
        if (Interlocked.Increment(ref _connections) != 1)
        {
            throw new IOException("The checked connection closed. A new one must be checked first.");
        }
        var socket = new Socket(Server.AddressFamily, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
        try
        {
            await socket.ConnectAsync(Server, cancellationToken).ConfigureAwait(false);
            _localAddress = ((IPEndPoint)socket.LocalEndPoint!).Address;
            return new NetworkStream(socket, ownsSocket: true);
        }
        catch
        {
            socket.Dispose();
            throw;
        }
    }

    // The name, not the address: it is what the certificate is checked against.
    // The port is that of the address tried: discovery says which one the server listens on.
    private Uri Address(string scheme, string path) => new($"{scheme}://{_code.ServerName}:{Server.Port}/{path}");

    private static CancellationTokenSource Limit(CancellationToken cancellationToken)
    {
        var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        limit.CancelAfter(CallTimeout);
        return limit;
    }

    private static T? Read<T>(byte[] body)
    {
        try
        {
            return JsonSerializer.Deserialize<T>(body, ContractJson.Options);
        }
        catch (Exception error) when (error is JsonException or InvalidOperationException)
        {
            return default;
        }
    }
}
