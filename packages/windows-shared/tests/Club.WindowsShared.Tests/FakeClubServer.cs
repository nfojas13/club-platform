using System.Buffers.Text;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using Club.Contracts;

namespace Club.WindowsShared.Tests;

/// <summary>A certificate authority of the test's own. Nothing is added to the Windows store.</summary>
internal sealed class TestAuthority : IDisposable
{
    private readonly RSA _key = RSA.Create(2048);
    private readonly X509Certificate2 _root;

    public TestAuthority()
    {
        var request = new CertificateRequest("CN=Test root", _key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        request.CertificateExtensions.Add(new X509BasicConstraintsExtension(true, false, 0, true));
        _root = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(2));
    }

    /// <summary>What the client trusts in a test: this authority and no other.</summary>
    public X509ChainPolicy Trust()
    {
        var policy = new X509ChainPolicy
        {
            TrustMode = X509ChainTrustMode.CustomRootTrust,
            RevocationMode = X509RevocationMode.NoCheck,
        };
        policy.CustomTrustStore.Add(_root);
        return policy;
    }

    public X509Certificate2 For(string name)
    {
        using var key = RSA.Create(2048);
        var request = new CertificateRequest($"CN={name}", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var names = new SubjectAlternativeNameBuilder();
        names.AddDnsName(name);
        request.CertificateExtensions.Add(names.Build());
        using var signed = request.Create(
            _root, DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(1), RandomNumberGenerator.GetBytes(8));
        using var withKey = signed.CopyWithPrivateKey(key);
        // Windows cannot serve TLS with a key that exists only in memory.
        return X509CertificateLoader.LoadPkcs12(withKey.Export(X509ContentType.Pkcs12), null);
    }

    public void Dispose()
    {
        _root.Dispose();
        _key.Dispose();
    }
}

/// <param name="Connection">Which TCP connection carried it.</param>
internal sealed record SeenRequest(int Connection, string Method, string Path, string Body, string? Authorization);

/// <summary>An HTTPS server and host socket on this computer that records all it receives.</summary>
internal sealed class FakeClubServer : IAsyncDisposable
{
    public static readonly string Key = Base64Url.EncodeToString([.. Enumerable.Range(0, 32).Select(i => (byte)i)]);

    private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
    private readonly CancellationTokenSource _stop = new();
    private readonly X509Certificate2 _certificate;
    private readonly ConcurrentBag<Task> _connections = [];
    private readonly Task _loop;
    private int _count;
    private int _tokens;

    public FakeClubServer(TestAuthority authority, string name = "club.test")
    {
        _certificate = authority.For(name);
        _listener.Start();
        Port = ((IPEndPoint)_listener.LocalEndpoint).Port;
        _loop = Task.Run(AcceptAsync);
    }

    public int Port { get; }

    public IPEndPoint Endpoint => new(IPAddress.Loopback, Port);

    public ConcurrentQueue<SeenRequest> Requests { get; } = new();

    /// <summary>Socket messages from PCs, with their connection.</summary>
    public ConcurrentQueue<(int Connection, JsonElement Message)> Messages { get; } = new();

    public SetupCode KnownCode { get; set; } = SetupCode.Parse($"CLUB1:club.test:{Key}");

    /// <summary>False for a server that answers the proof question wrongly.</summary>
    public bool KnowsKey { get; set; } = true;

    /// <summary>Replaces the answer to a path, for example to refuse it or to redirect.</summary>
    public Func<SeenRequest, (int Status, string Headers, string Body)?>? Override { get; set; }

    public int ExpiresInSeconds { get; set; } = 600;

    public int HeartbeatIntervalSeconds { get; set; } = 1;

    public int LockTimeout { get; set; } = 180;

    public SeatSession? Session { get; set; }

    /// <summary>What the server does right after host.authenticated instead of sending the seat.</summary>
    public (int Close, string Code)? RefuseSocket { get; set; }

    private WebSocket? _socket;

    public IEnumerable<string> Paths => Requests.Select(request => request.Path.Split('?')[0]);

    /// <summary>Sends one event on the host socket that is open now.</summary>
    public Task PushAsync<T>(string type, T data) => SendAsync(_socket!, type, data);

    public async Task DropSocketAsync()
    {
        if (_socket is { } socket)
        {
            socket.Abort();
        }
        await Task.CompletedTask;
    }

    private async Task AcceptAsync()
    {
        try
        {
            while (true)
            {
                var client = await _listener.AcceptTcpClientAsync(_stop.Token);
                _connections.Add(ServeAsync(client, Interlocked.Increment(ref _count)));
            }
        }
        catch (Exception error) when (error is OperationCanceledException or SocketException || _stop.IsCancellationRequested)
        {
        }
    }

    private async Task ServeAsync(TcpClient client, int connection)
    {
        using (client)
        {
            try
            {
                await using var tls = new SslStream(client.GetStream());
                await tls.AuthenticateAsServerAsync(
                    new SslServerAuthenticationOptions { ServerCertificate = _certificate }, _stop.Token);
                while (await ReadRequestAsync(tls, connection) is { } request)
                {
                    Requests.Enqueue(request.Seen);
                    if (request.WebSocketKey is { } key)
                    {
                        await SocketAsync(tls, key, connection);
                        return;
                    }
                    var (status, headers, body) = Override?.Invoke(request.Seen) ?? Answer(request.Seen);
                    var bytes = Encoding.UTF8.GetBytes(body);
                    var head = $"HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {bytes.Length}\r\n{headers}\r\n";
                    await tls.WriteAsync((byte[])[.. Encoding.ASCII.GetBytes(head), .. bytes], _stop.Token);
                }
            }
            catch (Exception error) when (error is IOException or OperationCanceledException or WebSocketException
                or System.Security.Authentication.AuthenticationException or ObjectDisposedException)
            {
            }
        }
    }

    private async Task<(SeenRequest Seen, string? WebSocketKey)?> ReadRequestAsync(Stream stream, int connection)
    {
        var head = new List<byte>();
        var one = new byte[1];
        while (head.Count < 4 || !(head[^4] == '\r' && head[^3] == '\n' && head[^2] == '\r' && head[^1] == '\n'))
        {
            if (await stream.ReadAsync(one, _stop.Token) == 0)
            {
                return null;
            }
            head.Add(one[0]);
        }
        var lines = Encoding.ASCII.GetString([.. head]).Split("\r\n", StringSplitOptions.RemoveEmptyEntries);
        var start = lines[0].Split(' ');
        var headers = lines.Skip(1).Select(line => line.Split(':', 2))
            .ToDictionary(pair => pair[0], pair => pair[1].Trim(), StringComparer.OrdinalIgnoreCase);
        var body = new byte[headers.TryGetValue("Content-Length", out var length) ? int.Parse(length, null) : 0];
        await stream.ReadExactlyAsync(body, _stop.Token);
        var seen = new SeenRequest(
            connection, start[0], start[1], Encoding.UTF8.GetString(body), headers.GetValueOrDefault("Authorization"));
        return (seen, headers.GetValueOrDefault("Sec-WebSocket-Key"));
    }

    private (int, string, string) Answer(SeenRequest request)
    {
        var path = request.Path.Split('?')[0];
        switch (path)
        {
            case "/api/v1/devices/proof":
                var query = request.Path.Split('?')[1].Split('&').Select(part => part.Split('='))
                    .ToDictionary(pair => pair[0], pair => pair[1]);
                if (query["keyId"] != KnownCode.KeyId)
                {
                    return Problem(401, "setup_key_invalid");
                }
                var proof = KnowsKey ? KnownCode.ProofFor(query["nonce"]) : new string('A', 43);
                return Json(new ServerProof { Proof = proof });
            case "/api/v1/devices/hello":
                return Json(Identity);
            case "/api/v1/devices/token":
                return Json(new DeviceTokenResponse
                {
                    AccessToken = $"device.token.{Interlocked.Increment(ref _tokens)}",
                    AccessTokenExpiresAt = DateTimeOffset.UnixEpoch,
                    ExpiresInSeconds = ExpiresInSeconds,
                    Device = Identity,
                });
            case "/api/v1/client/logout":
                return (204, "", "");
            default:
                return Problem(404, "not_found");
        }
    }

    private static readonly DeviceIdentity Identity = new()
    {
        DeviceId = Guid.NewGuid(),
        BranchId = Guid.NewGuid(),
        StationId = Guid.NewGuid(),
        StationNumber = 7,
        StationName = "PC-07",
    };

    private static (int, string, string) Json<T>(T value) => (200, "", JsonSerializer.Serialize(value, ContractJson.Options));

    public static (int, string, string) Problem(int status, string code) =>
        (status, "", JsonSerializer.Serialize(new Problem { Title = code, Status = status, Code = code }, ContractJson.Options));

    private async Task SocketAsync(Stream stream, string key, int connection)
    {
        var accept = Convert.ToBase64String(SHA1.HashData(Encoding.ASCII.GetBytes(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")));
        await stream.WriteAsync(
            Encoding.ASCII.GetBytes($"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"),
            _stop.Token);
        using var socket = WebSocket.CreateFromStream(stream, new WebSocketCreationOptions { IsServer = true });
        _socket = socket;
        var buffer = new byte[DeviceProtocol.MaxMessageBytes];
        var accepted = false;
        while (true)
        {
            var result = await socket.ReceiveAsync(buffer.AsMemory(), _stop.Token);
            if (result.MessageType == WebSocketMessageType.Close)
            {
                return;
            }
            var message = JsonDocument.Parse(buffer.AsMemory(0, result.Count)).RootElement.Clone();
            Messages.Enqueue((connection, message));
            switch (message.GetProperty("type").GetString())
            {
                case "authenticate":
                    if (RefuseSocket is { } refusal)
                    {
                        await SendAsync(socket, "connection.error", new ConnectionErrorData { Code = refusal.Code });
                        await socket.CloseOutputAsync((WebSocketCloseStatus)refusal.Close, null, _stop.Token);
                        return;
                    }
                    await SendAsync(socket, EventTypes.HostAuthenticated, new HostAuthenticatedData
                    {
                        ExpiresInSeconds = ExpiresInSeconds,
                        HeartbeatIntervalSeconds = HeartbeatIntervalSeconds,
                        ServerTime = DateTimeOffset.UtcNow,
                    });
                    if (!accepted)
                    {
                        accepted = true;
                        await SendAsync(socket, EventTypes.HostConfig, new HostConfigData
                        {
                            StationId = Identity.StationId,
                            StationNumber = 7,
                            StationName = "PC-07",
                            LockMode = StationLockMode.Lock_on,
                            GuestSignInEnabled = true,
                            OfflineTimeoutSeconds = LockTimeout,
                        });
                        // A type from a newer server, which the PC skips.
                        await SendAsync(socket, "host.something_new", new { x = 1 });
                        await SendAsync(socket, EventTypes.HostSeatState, new HostSeatStateData
                        {
                            ServerTime = DateTimeOffset.UtcNow,
                            Session = Session,
                            StaffLocked = false,
                            Maintenance = false,
                        });
                    }
                    break;
                case "heartbeat":
                    await SendAsync(socket, EventTypes.ConnectionHeartbeat, new ConnectionHeartbeatData { ExpiresInSeconds = 500 });
                    break;
            }
        }
    }

    private async Task SendAsync<T>(WebSocket socket, string type, T data)
    {
        var envelope = new EventEnvelope
        {
            Id = Guid.NewGuid(),
            Type = type,
            V = 1,
            OccurredAt = DateTimeOffset.UtcNow,
            Data = JsonSerializer.SerializeToElement(data, ContractJson.Options),
        };
        await socket.SendAsync(
            JsonSerializer.SerializeToUtf8Bytes(envelope, ContractJson.Options), WebSocketMessageType.Text, true, _stop.Token);
    }

    public async ValueTask DisposeAsync()
    {
        await _stop.CancelAsync();
        _listener.Stop();
        await _loop;
        await Task.WhenAll(_connections);
        _certificate.Dispose();
        _stop.Dispose();
    }
}
